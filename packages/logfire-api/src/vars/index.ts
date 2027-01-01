import type { Span } from '@opentelemetry/api'
import { context as ContextAPI, createContextKey, propagation, trace as TraceAPI } from '@opentelemetry/api'

import type { ScrubbedNote } from '../AttributeScrubber'
import { recordScrubbedNotes, scrubOrFail } from '../exportScrubbing'
import { murmurhash3x64128 } from '../murmurhash'
import { getOwn, setOwn } from '../ownRecord'
import { toAttributeRecord } from '../attributeRecord'
import { startSpan } from '../index'
import { logfireApiConfig } from '../logfireApiConfig'
import { PlatformAPIClient, encodePathSegment } from '../platform/http'
import { PlatformHTTPError } from '../platform/errors'
import { recordExceptionSafely, safeSetSpanAttribute } from '../spanException'
import { expandReferences, findReferences, findReferencesAndErrors, firstCompositionError, MAX_COMPOSITION_DEPTH } from './composition'
import type { ComposedReference, ExpandReferencesResult, ResolvedReference, TemplateSource } from './composition'
import { VariableCompositionError, VariableRenderError } from './errors'
import { copyValue } from './copyValue'
import { hasChangedSinceExposed, rememberExposed } from './exposedInstances'
import { parseSerializedValue } from './json'
import { compilePattern, MAX_VALUE_LENGTH } from './linearPattern'
import type { PatternTest } from './linearPattern'
import { LiteralTexts } from './literalText'
import { renderSerializedTemplate } from './template'
import { TemplateEngineError } from './templateEngine'
import { validateTemplateInputs } from './templateValidation'
import type { TemplateFieldIssue } from './templateValidation'

export { findReferences, findReferencesAndErrors, hasReferences, MAX_COMPOSITION_DEPTH, type ComposedReference } from './composition'
export { VariableCompositionCycleError, VariableCompositionDepthError, VariableCompositionError, VariableRenderError } from './errors'
export { renderOnce } from './referenceSyntax'
export type { TemplateFieldIssue } from './templateValidation'

export type JsonSchema = Record<string, unknown>

export type ResolveFunction<T> = (targetingKey: string | undefined, attributes: Record<string, unknown>) => Promise<T> | T

export interface VariableCodec<T> {
  jsonSchema?: JsonSchema
  parse(value: unknown): T
  serialize?: (value: T) => string
  typeName?: string
}

export interface VariableOptions<T> {
  codec?: VariableCodec<T>
  default: ResolveFunction<T> | T
  description?: string
  templateInputsSchema?: JsonSchema
}

export type TemplateMismatchPolicy = 'error' | 'ignore' | 'warn'

export class TemplateInputsMismatchError extends Error {
  override name: string = 'TemplateInputsMismatchError'
}

export interface VariableDefinition {
  codec: Pick<VariableCodec<unknown>, 'parse'>
  description: string | undefined
  name: string
  templateInputsSchema?: JsonSchema
  toConfig(): VariableConfig
}

export interface VariableNameLike {
  name: string
}

export interface VariableGetOptions {
  attributes?: Record<string, unknown>
  label?: string
  targetingKey?: string
}

export interface ResolvedVariableInit<T> {
  composedFrom?: ComposedReference[]
  deserializer?: (serializedValue: string) => T
  exception?: unknown
  label?: string
  name: string
  reason: VariableResolutionReason
  serializedValue?: string
  value: T
  version?: number
}

export type VariableResolutionReason =
  | 'code_default'
  | 'context_override'
  | 'missing_config'
  | 'no_provider'
  | 'other_error'
  | 'resolved'
  | 'unrecognized_variable'
  | 'validation_error'

export class ResolvedVariable<T> {
  composedFrom: ComposedReference[]
  private readonly deserializer: ((serializedValue: string) => T) | undefined
  exception: unknown
  label: string | undefined
  name: string
  reason: VariableResolutionReason
  serializedValue: string | undefined
  value: T
  version: number | undefined

  constructor(init: ResolvedVariableInit<T>) {
    this.composedFrom = init.composedFrom ?? []
    this.deserializer = init.deserializer
    this.exception = init.exception
    this.label = init.label
    this.name = init.name
    this.reason = init.reason
    this.serializedValue = init.serializedValue
    this.value = init.value
    this.version = init.version
  }

  render(inputs: Record<string, unknown> = {}): T {
    if (this.serializedValue === undefined || this.deserializer === undefined) {
      throw new VariableRenderError(`Resolved variable '${this.name}' does not have a serialized value to render`)
    }
    return this.deserializer(renderResolved(this, this.serializedValue, inputs))
  }

  async withContext<R>(callback: () => Promise<R> | R): Promise<R> {
    const active = ContextAPI.active()
    const baggage = propagation.getBaggage(active) ?? propagation.createBaggage()
    const nextBaggage = baggage.setEntry(`logfire.variables.${this.name}`, { value: this.label ?? '<code_default>' })
    return ContextAPI.with(propagation.setBaggage(active, nextBaggage), callback)
  }
}

/** What `render()` evaluates when it is not simply `serializedValue`: nothing, or a template with tokens. */
type RenderSource = 'literal' | TemplateSource | undefined

// Kept outside `ResolvedVariable`, which is public: a source holds the raw function results.
const renderSources = new WeakMap<ResolvedVariable<unknown>, RenderSource>()

function withRenderSource<R extends ResolvedVariable<unknown>>(resolved: R, source: RenderSource): R {
  renderSources.set(resolved, source)
  return resolved
}

function isLiteral(resolved: ResolvedVariable<unknown>): boolean {
  return renderSources.get(resolved) === 'literal'
}

function renderResolved(resolved: ResolvedVariable<unknown>, serializedValue: string, inputs: Record<string, unknown>): string {
  const source = renderSources.get(resolved)
  if (source === 'literal') {
    return serializedValue
  }
  return source === undefined
    ? renderSerializedTemplate(serializedValue, inputs)
    : renderSerializedTemplate(source.serializedValue, inputs, source.literals)
}

export interface SerializedResolvedVariableInit {
  label?: string
  name: string
  reason: VariableResolutionReason
  value: string | undefined
  version?: number
}

export class SerializedResolvedVariable extends ResolvedVariable<string | undefined> {}

export interface LabeledValue {
  serialized_value: string
  version: number
}

export interface LabelRef {
  ref: string
  version?: number | null
}

export interface LatestVersion {
  serialized_value: string
  version: number
}

export interface Rollout {
  labels: Record<string, number>
}

export type Condition =
  | KeyIsNotPresent
  | KeyIsPresent
  | ValueDoesNotEqual
  | ValueDoesNotMatchRegex
  | ValueEquals
  | ValueIsIn
  | ValueIsNotIn
  | ValueMatchesRegex

export interface ValueEquals {
  attribute: string
  kind: 'value-equals'
  value: unknown
}

export interface ValueDoesNotEqual {
  attribute: string
  kind: 'value-does-not-equal'
  value: unknown
}

export interface ValueIsIn {
  attribute: string
  kind: 'value-is-in'
  values: unknown[]
}

export interface ValueIsNotIn {
  attribute: string
  kind: 'value-is-not-in'
  values: unknown[]
}

export interface ValueMatchesRegex {
  attribute: string
  kind: 'value-matches-regex'
  pattern: string
}

export interface ValueDoesNotMatchRegex {
  attribute: string
  kind: 'value-does-not-match-regex'
  pattern: string
}

export interface KeyIsPresent {
  attribute: string
  kind: 'key-is-present'
}

export interface KeyIsNotPresent {
  attribute: string
  kind: 'key-is-not-present'
}

export interface RolloutOverride {
  conditions: Condition[]
  rollout: Rollout
}

export interface VariableConfig {
  aliases?: string[] | null
  description?: string | null
  example?: string | null
  json_schema?: JsonSchema | null
  labels: Record<string, LabelRef | LabeledValue>
  latest_version?: LatestVersion | null
  name: string
  overrides: RolloutOverride[]
  rollout: Rollout
  template_inputs_schema?: JsonSchema | null
  type_name?: string | null
}

export interface VariablesConfig {
  variables: Record<string, VariableConfig>
}

export interface VariableTypeConfig {
  description?: string | null
  json_schema: JsonSchema
  name: string
  source_hint?: string | null
}

export interface LabelValidationError {
  error: unknown
  label: string | undefined
  variableName: string
}

export interface DescriptionDifference {
  localDescription: string | undefined
  serverDescription: string | undefined
  variableName: string
}

export interface ValidationReport {
  descriptionDifferences: DescriptionDifference[]
  errors: LabelValidationError[]
  isValid: boolean
  referenceCycles: string[]
  referenceErrors: string[]
  templateFieldIssues: TemplateFieldIssue[]
  variablesChecked: number
  variablesNotOnServer: string[]
}

export type VariablePushBlockReason =
  | 'incompatible_labels'
  | 'incompatible_type_labels'
  | 'reference_cycles'
  | 'reference_errors'
  | 'template_field_issues'

export type MaybePromise<T> = T | Promise<T>

export interface VariableProvider {
  batchUpdate?(updates: Record<string, VariableConfig | undefined>): MaybePromise<void>
  createVariable?(config: VariableConfig): MaybePromise<VariableConfig>
  deleteVariable?(name: string): MaybePromise<void>
  getAllVariablesConfig?(): MaybePromise<VariablesConfig>
  getSerializedValue(
    variableName: string,
    targetingKey?: string,
    attributes?: Record<string, unknown>
  ): MaybePromise<SerializedResolvedVariable>
  getSerializedValueForLabel?(variableName: string, label: string): MaybePromise<SerializedResolvedVariable>
  getVariableConfig?(name: string): MaybePromise<VariableConfig | undefined>
  listVariableTypes?(): MaybePromise<Record<string, VariableTypeConfig>>
  refresh?(force?: boolean): MaybePromise<void>
  shutdown?(): MaybePromise<void>
  start?(): void
  updateVariable?(name: string, config: VariableConfig): MaybePromise<VariableConfig>
  upsertVariableType?(config: VariableTypeConfig): MaybePromise<VariableTypeConfig>
}

export interface VariablesOptions {
  apiKey?: string
  baseUrl?: string
  blockBeforeFirstResolve?: boolean
  fetch?: typeof fetch
  includeBaggageInContext?: boolean
  includeResourceAttributesInContext?: boolean
  instrument?: boolean
  polling?: boolean
  pollingInterval?: number
  sse?: boolean
  timeoutMs?: number
  templateMismatchPolicy?: TemplateMismatchPolicy
}

export interface LocalVariablesOptions {
  config: VariablesConfig
  includeBaggageInContext?: boolean
  includeResourceAttributesInContext?: boolean
  instrument?: boolean
  templateMismatchPolicy?: TemplateMismatchPolicy
}

export type VariablesConfigOptions = false | LocalVariablesOptions | VariablesOptions | undefined

export interface ConfigureVariablesRuntimeOptions {
  apiKey?: string
  baseUrl?: string
  resourceAttributes?: Record<string, unknown>
}

export interface VariablePushResult {
  blocked: boolean
  blockedBy: VariablePushBlockReason[]
  changes: VariablePushChange[]
  dryRun: boolean
}

export interface VariablePushChange {
  action: 'create' | 'delete' | 'update'
  name: string
}

export class VariableWriteError extends Error {
  override name: string = 'VariableWriteError'
}

export class VariableNotFoundError extends VariableWriteError {
  override name: string = 'VariableNotFoundError'
}

export class VariableAlreadyExistsError extends VariableWriteError {
  override name: string = 'VariableAlreadyExistsError'
}

export class NoOpVariableProvider implements VariableProvider {
  getSerializedValue(variableName: string): SerializedResolvedVariable {
    return new SerializedResolvedVariable({ name: variableName, reason: 'no_provider', value: undefined })
  }

  getVariableConfig(): VariableConfig | undefined {
    return undefined
  }

  getAllVariablesConfig(): VariablesConfig {
    return { variables: {} }
  }
}

export class LocalVariableProvider implements VariableProvider {
  private config: VariablesConfig

  constructor(config: VariablesConfig) {
    this.config = normalizeVariablesConfig(config)
  }

  getSerializedValue(variableName: string, targetingKey?: string, attributes?: Record<string, unknown>): SerializedResolvedVariable {
    return resolveSerializedValue(this.config, variableName, targetingKey, attributes)
  }

  getSerializedValueForLabel(variableName: string, label: string): SerializedResolvedVariable {
    return resolveSerializedValueForLabel(this.config, variableName, label)
  }

  getVariableConfig(name: string): VariableConfig | undefined {
    return getVariableConfig(this.config, name)
  }

  getAllVariablesConfig(): VariablesConfig {
    return cloneVariablesConfig(this.config)
  }

  createVariable(config: VariableConfig): VariableConfig {
    const normalized = normalizeVariableConfig(config)
    if (Object.hasOwn(this.config.variables, normalized.name)) {
      throw new VariableAlreadyExistsError(`Variable '${normalized.name}' already exists`)
    }
    this.config = { variables: { ...this.config.variables, [normalized.name]: normalized } }
    return normalized
  }

  updateVariable(name: string, config: VariableConfig): VariableConfig {
    if (!Object.hasOwn(this.config.variables, name)) {
      throw new VariableNotFoundError(`Variable '${name}' not found`)
    }
    const normalized = normalizeVariableConfig(config)
    const variables = withoutKey(this.config.variables, name)
    setOwn(variables, normalized.name, normalized)
    this.config = { variables }
    return normalized
  }

  deleteVariable(name: string): void {
    if (!Object.hasOwn(this.config.variables, name)) {
      throw new VariableNotFoundError(`Variable '${name}' not found`)
    }
    const variables = withoutKey(this.config.variables, name)
    this.config = { variables }
  }

  batchUpdate(updates: Record<string, VariableConfig | undefined>): void {
    let variables = { ...this.config.variables }
    for (const [name, config] of Object.entries(updates)) {
      if (config === undefined) {
        variables = withoutKey(variables, name)
      } else {
        const normalized = normalizeVariableConfig(config)
        variables = withoutKey(variables, name)
        setOwn(variables, normalized.name, normalized)
      }
    }
    this.config = { variables }
  }
}

export interface RemoteVariableProviderOptions extends VariablesOptions {
  apiKey: string
  baseUrl: string
}

export class LogfireRemoteVariableProvider implements VariableProvider {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly blockBeforeFirstResolve: boolean
  private readonly fetchImpl: typeof fetch
  private readonly pollingEnabled: boolean
  private readonly pollingIntervalMs: number
  private readonly sseEnabled: boolean
  private readonly timeoutMs: number
  private readonly transport: PlatformAPIClient

  private config: VariablesConfig | undefined
  private hasAttemptedFetch: boolean = false
  private lastEtag: string | undefined
  private lastFetchedAt: number | undefined
  private pendingDebounceTimer: ReturnType<typeof setTimeout> | undefined
  private pollingTimer: ReturnType<typeof setTimeout> | undefined
  private queuedForcedRefreshPromise: Promise<void> | undefined
  private refreshPromise: Promise<void> | undefined
  private sseController: AbortController | undefined
  private sseHadConnected: boolean = false
  private shutdownRequested: boolean = false
  private started: boolean = false

  constructor(options: RemoteVariableProviderOptions) {
    this.apiKey = options.apiKey
    this.baseUrl = trimTrailingSlash(options.baseUrl)
    this.blockBeforeFirstResolve = options.blockBeforeFirstResolve ?? true
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.pollingEnabled = options.polling ?? true
    this.pollingIntervalMs = Math.max(options.pollingInterval ?? 60, 10) * 1000
    this.sseEnabled = options.sse ?? true
    this.timeoutMs = options.timeoutMs ?? 10_000
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Managed variables require a fetch implementation')
    }
    this.transport = new PlatformAPIClient({
      apiKey: this.apiKey,
      baseUrl: this.baseUrl,
      fetch: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
  }

  start(): void {
    if (this.started) {
      return
    }
    this.started = true
    if (this.pollingEnabled) {
      const scheduleNextPoll = (): void => {
        if (this.shutdownRequested) {
          return
        }
        const jitter = (Math.random() * 0.2 - 0.1) * this.pollingIntervalMs
        this.pollingTimer = setTimeout(() => {
          this.refresh().catch(ignoreBackgroundError)
          scheduleNextPoll()
        }, this.pollingIntervalMs + jitter)
        const maybeTimer = this.pollingTimer as { unref?: () => void }
        if (typeof maybeTimer.unref === 'function') {
          maybeTimer.unref()
        }
      }
      scheduleNextPoll()
    }
    if (this.sseEnabled) {
      this.runSseLoop().catch(ignoreBackgroundError)
    }
  }

  shutdown(): void {
    this.shutdownRequested = true
    this.sseController?.abort()
    this.sseController = undefined
    if (this.pollingTimer !== undefined) {
      clearTimeout(this.pollingTimer)
      this.pollingTimer = undefined
    }
    if (this.pendingDebounceTimer !== undefined) {
      clearTimeout(this.pendingDebounceTimer)
      this.pendingDebounceTimer = undefined
    }
  }

  async refresh(force: boolean = false): Promise<void> {
    if (this.refreshPromise !== undefined) {
      if (!force) {
        return this.refreshPromise
      }
      this.queuedForcedRefreshPromise ??= this.refreshPromise.catch(ignoreBackgroundError).then(async () => {
        await this.runQueuedForcedRefresh()
      })
      return this.queuedForcedRefreshPromise
    }

    const now = Date.now()
    if (!force && this.lastFetchedAt !== undefined && now - this.lastFetchedAt < this.pollingIntervalMs * 0.9) {
      return
    }

    this.refreshPromise = this.transport
      .requestJsonConditional('/v1/variables/', {
        method: 'GET',
        ...(this.lastEtag !== undefined ? { ifNoneMatch: this.lastEtag } : {}),
      })
      .then((result) => {
        // Server confirms config is unchanged on 304; bump the timestamp to suppress redundant polls.
        if (!result.notModified) {
          this.config = normalizeVariablesConfig(result.data)
          this.lastEtag = result.etag
        }
        this.lastFetchedAt = Date.now()
      })
      .finally(() => {
        this.hasAttemptedFetch = true
        this.refreshPromise = undefined
      })
    return this.refreshPromise
  }

  private async runQueuedForcedRefresh(): Promise<void> {
    this.queuedForcedRefreshPromise = undefined
    await this.refresh(true)
  }

  async getSerializedValue(
    variableName: string,
    targetingKey?: string,
    attributes?: Record<string, unknown>
  ): Promise<SerializedResolvedVariable> {
    this.start()
    if (!this.hasAttemptedFetch && this.blockBeforeFirstResolve) {
      try {
        await this.refresh()
      } catch {
        // The caller should get the default rather than a failed variable lookup.
      }
    } else if (!this.hasAttemptedFetch) {
      this.refresh().catch(ignoreBackgroundError)
    }

    if (this.config === undefined) {
      return new SerializedResolvedVariable({ name: variableName, reason: 'missing_config', value: undefined })
    }
    return resolveSerializedValue(this.config, variableName, targetingKey, attributes)
  }

  async getSerializedValueForLabel(variableName: string, label: string): Promise<SerializedResolvedVariable> {
    this.start()
    if (!this.hasAttemptedFetch && this.blockBeforeFirstResolve) {
      try {
        await this.refresh()
      } catch {
        // The caller should get the default rather than a failed variable lookup.
      }
    }
    if (this.config === undefined) {
      return new SerializedResolvedVariable({ name: variableName, reason: 'missing_config', value: undefined })
    }
    return resolveSerializedValueForLabel(this.config, variableName, label)
  }

  getVariableConfig(name: string): VariableConfig | undefined {
    if (this.config === undefined) {
      return undefined
    }
    return getVariableConfig(this.config, name)
  }

  async getAllVariablesConfig(): Promise<VariablesConfig> {
    await this.refresh(true)
    return cloneVariablesConfig(this.config ?? { variables: {} })
  }

  async createVariable(config: VariableConfig): Promise<VariableConfig> {
    const normalized = normalizeVariableConfig(config)
    try {
      await this.transport.requestJson('/v1/variables/', {
        body: configToApiBody(normalized),
        method: 'POST',
      })
    } catch (error) {
      if (error instanceof PlatformHTTPError && error.status === 409) {
        throw new VariableAlreadyExistsError(`Variable '${normalized.name}' already exists`)
      }
      throw toVariableWriteError('Failed to create variable', error)
    }
    await this.refresh(true)
    return normalized
  }

  async updateVariable(name: string, config: VariableConfig): Promise<VariableConfig> {
    const normalized = normalizeVariableConfig(config)
    try {
      await this.transport.requestJson(`/v1/variables/${encodePathSegment(name)}/`, {
        body: configToApiBody(normalized),
        method: 'PUT',
      })
    } catch (error) {
      if (error instanceof PlatformHTTPError && error.status === 404) {
        throw new VariableNotFoundError(`Variable '${name}' not found`)
      }
      throw toVariableWriteError('Failed to update variable', error)
    }
    await this.refresh(true)
    return normalized
  }

  async deleteVariable(name: string): Promise<void> {
    try {
      await this.transport.requestJson(`/v1/variables/${encodePathSegment(name)}/`, { method: 'DELETE' })
    } catch (error) {
      if (error instanceof PlatformHTTPError && error.status === 404) {
        throw new VariableNotFoundError(`Variable '${name}' not found`)
      }
      throw toVariableWriteError('Failed to delete variable', error)
    }
    await this.refresh(true)
  }

  async batchUpdate(updates: Record<string, VariableConfig | undefined>): Promise<void> {
    const current = await this.getAllVariablesConfig()
    await Promise.all(
      Object.entries(updates).map(async ([name, config]) => {
        if (config === undefined) {
          await this.deleteVariable(name)
          return
        }
        if (getVariableConfig(current, name) === undefined) {
          await this.createVariable(config)
          return
        }
        await this.updateVariable(name, config)
      })
    )
  }

  async listVariableTypes(): Promise<Record<string, VariableTypeConfig>> {
    let data: unknown
    try {
      data = await this.transport.requestJson('/v1/variable-types/', { method: 'GET' })
    } catch (error) {
      throw toVariableWriteError('Failed to list variable types', error)
    }
    if (!Array.isArray(data)) {
      throw new VariableWriteError('Failed to list variable types: expected an array response')
    }
    const result: Record<string, VariableTypeConfig> = {}
    for (const item of data) {
      const typeConfig = normalizeVariableTypeConfig(item)
      result[typeConfig.name] = typeConfig
    }
    return result
  }

  async upsertVariableType(config: VariableTypeConfig): Promise<VariableTypeConfig> {
    const normalized = normalizeVariableTypeConfig(config)
    try {
      await this.transport.requestJson('/v1/variable-types/', {
        body: normalized,
        method: 'POST',
      })
    } catch (error) {
      throw toVariableWriteError('Failed to upsert variable type', error)
    }
    return normalized
  }

  private async runSseLoop(): Promise<void> {
    let reconnectDelay = 1_000
    while (!this.shutdownRequested) {
      try {
        const controller = new AbortController()
        this.sseController = controller
        // eslint-disable-next-line no-await-in-loop -- SSE reconnects must wait for the current connection attempt.
        const response = await this.fetchImpl(`${this.baseUrl}/v1/variable-updates/`, {
          headers: {
            Accept: 'text/event-stream',
            Authorization: `bearer ${this.apiKey}`,
            'Cache-Control': 'no-cache',
          },
          method: 'GET',
          // As for every other request with the API key, the base URL is configured explicitly.
          redirect: 'manual',
          signal: controller.signal,
        })
        if (!response.ok || response.body === null) {
          throw new HttpStatusError(response.status, response.statusText)
        }
        // On reconnects (not the very first connection), fetch fresh config immediately
        // to recover updates published while the stream was down.
        if (this.sseHadConnected) {
          this.refresh(true).catch(ignoreBackgroundError)
        }
        this.sseHadConnected = true
        // eslint-disable-next-line no-await-in-loop -- the stream must be consumed before reconnecting.
        const receivedAnyContent = await this.readSseStream(response.body)
        if (receivedAnyContent) {
          reconnectDelay = 1_000
        }
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- shutdown can be requested while the stream is being read.
        if (!this.shutdownRequested) {
          // eslint-disable-next-line no-await-in-loop -- reconnect backoff is inherently sequential.
          await delay(reconnectDelay)
          reconnectDelay = Math.min(reconnectDelay * 2, 60_000)
        }
      } catch {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- shutdown can be requested while fetch/read is pending.
        if (this.shutdownRequested) {
          break
        }
        // eslint-disable-next-line no-await-in-loop -- reconnect backoff is inherently sequential.
        await delay(reconnectDelay)
        reconnectDelay = Math.min(reconnectDelay * 2, 60_000)
      } finally {
        this.sseController = undefined
      }
    }
  }

  private async readSseStream(stream: ReadableStream<Uint8Array>): Promise<boolean> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let receivedAnyContent = false
    try {
      while (!this.shutdownRequested) {
        // eslint-disable-next-line no-await-in-loop -- stream chunks must be read sequentially.
        const { done, value } = await reader.read()
        if (done) {
          break
        }
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/u)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.trim()
          // SSE-framed lines (comments starting with ':' or named fields) indicate a healthy,
          // well-behaved stream and reset the reconnect backoff. Raw HTTP error bodies such as
          // HTML pages do not contain SSE framing and will not reset the backoff even if they
          // deliver bytes.
          if (
            trimmed.startsWith(':') ||
            trimmed.startsWith('data:') ||
            trimmed.startsWith('event:') ||
            trimmed.startsWith('id:') ||
            trimmed.startsWith('retry:')
          ) {
            receivedAnyContent = true
          }
          if (!trimmed.startsWith('data:')) {
            continue
          }
          const json = trimmed.slice(5).trim()
          try {
            const event = JSON.parse(json) as { event?: string }
            if (event.event === 'created' || event.event === 'updated' || event.event === 'deleted') {
              this.refresh(true).catch(ignoreBackgroundError)
              this.scheduleDebouncedRefresh()
            }
          } catch {
            // Ignore malformed SSE data.
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
    return receivedAnyContent
  }

  private scheduleDebouncedRefresh(): void {
    if (this.pendingDebounceTimer !== undefined) {
      clearTimeout(this.pendingDebounceTimer)
    }
    this.pendingDebounceTimer = setTimeout(() => {
      this.pendingDebounceTimer = undefined
      if (!this.shutdownRequested) {
        this.refresh(true).catch(ignoreBackgroundError)
      }
    }, 2_000)
    const maybeTimer = this.pendingDebounceTimer as { unref?: () => void }
    if (typeof maybeTimer.unref === 'function') {
      maybeTimer.unref()
    }
  }
}

class HttpStatusError extends Error {
  status: number

  constructor(status: number, statusText: string, body?: string) {
    const statusDescription = statusText === '' ? `HTTP ${status.toString()}` : `HTTP ${status.toString()}: ${statusText}`
    const detail = body === undefined || body.trim() === '' ? '' : `: ${body.trim()}`
    super(`${statusDescription}${detail}`)
    this.status = status
  }
}

type ResolutionStage = 'composition' | 'template rendering' | 'validation' | ''

interface SerializedText {
  literal: boolean
  value: string
}

interface DefaultCacheHit<T> {
  ok: true
  serialized: SerializedText | undefined
  value: T
}

interface DefaultCacheMiss {
  error: unknown
  ok: false
}

type DefaultCacheEntry<T> = DefaultCacheHit<T> | DefaultCacheMiss

interface ResolutionContext {
  attributes: Record<string, unknown>
  defaultCache: Map<object, DefaultCacheEntry<unknown>>
  provider: VariableProvider
  targetingKey: string | undefined
  telemetry: ResolutionTelemetry
}

/** What a span needs to know about a resolution and the resolved variable does not carry. */
interface ResolutionTelemetry {
  /** The rejected value and everything it was composed from. The codec's error can quote them. */
  exceptionSources: ComposedReference[]
  /** Names that were looked up and that belong to a variable with a sensitive name, for example through an alias. */
  sensitiveNames: Set<string>
  /** `ResolvedVariable.composedFrom` lists the failed attempt's references after a fallback. */
  valueSources: ComposedReference[]
}

function createTelemetry(): ResolutionTelemetry {
  return { exceptionSources: [], sensitiveNames: new Set(), valueSources: [] }
}

interface ResolveAttempt<T> {
  composedFrom: ComposedReference[]
  exception?: unknown
  result?: ResolvedVariable<T>
  stage: ResolutionStage
}

export class Variable<T> {
  codec: VariableCodec<T>
  defaultValue: ResolveFunction<T> | T
  description: string | undefined
  name: string
  templateInputsSchema?: JsonSchema
  private warnedFunctionTemplate = false

  constructor(name: string, options: VariableOptions<T>) {
    validateVariableName(name)
    this.name = name
    this.description = options.description
    this.defaultValue = options.default
    this.codec = options.codec ?? inferCodec(options.default)
    if (options.templateInputsSchema !== undefined) {
      this.templateInputsSchema = options.templateInputsSchema
    }
    freezeSharedDefault(this)
  }

  async get(options: VariableGetOptions = {}): Promise<ResolvedVariable<T>> {
    const attributes = getMergedAttributes(options.attributes)
    const targetingKey = options.targetingKey ?? getContextTargetingKey(this.name) ?? getActiveTraceTargetingKey()
    if (shouldInstrumentVariables()) {
      return this.getWithSpan(targetingKey, attributes, options.label)
    }
    return this.resolve(targetingKey, attributes, options.label)
  }

  async refresh(force: boolean = false): Promise<void> {
    await getVariableProvider().refresh?.(force)
  }

  async override<R>(value: ResolveFunction<T> | T, callback: () => Promise<R> | R): Promise<R> {
    const current = getOverrideContext()
    const next = { ...current, [this.name]: value }
    return withOverrideContext(next, callback)
  }

  toConfig(): VariableConfig {
    return variableToConfig(this)
  }

  private async getWithSpan(
    targetingKey: string | undefined,
    attributes: Record<string, unknown>,
    label: string | undefined
  ): Promise<ResolvedVariable<T>> {
    const span = startSpan(`Resolve variable ${this.name}`, {
      attributes,
      name: this.name,
      targeting_key: targetingKey,
    })
    try {
      const telemetry = createTelemetry()
      const result = await this.resolve(targetingKey, attributes, label, telemetry)
      const nameIsSensitive = isNameScrubbed(this.name) || telemetry.sensitiveNames.has(this.name)
      const details: Record<string, string | number> = { name: result.name, reason: result.reason }
      if (result.label !== undefined) {
        details['label'] = result.label
      }
      if (result.version !== undefined) {
        details['version'] = result.version
      }
      if (result.composedFrom.length > 0) {
        details['composed_from'] = JSON.stringify(result.composedFrom.map(toComposedFromAttribute))
      }
      const notes: ScrubbedNote[] = []
      setDetails(span, details, notes)
      if (nameIsSensitive) {
        span.setAttribute('value', '[Scrubbed: the variable name matches a scrubbing pattern]')
      } else if (hasScrubbedSource(telemetry.valueSources, telemetry.sensitiveNames)) {
        span.setAttribute('value', '[Scrubbed: composed from a scrubbed variable value]')
      } else {
        setDetails(span, { value: this.describeValue(result.value) }, notes)
      }
      if (
        result.exception !== undefined &&
        (hasScrubbedSource(telemetry.exceptionSources, telemetry.sensitiveNames) || (nameIsSensitive && !isTemplateError(result.exception)))
      ) {
        span.recordException(
          new Error(`Variable resolution failed (${errorName(result.exception)}). Details withheld because scrubbing redacts the value`)
        )
      } else if (result.exception !== undefined) {
        recordExceptionSafely(
          span,
          result.exception instanceof Error ? result.exception : formatUnknown(result.exception),
          result.exception,
          notes
        )
      }
      recordScrubbedNotes(span, notes)
      return result
    } finally {
      span.end()
    }
  }

  private describeValue(value: T): string {
    try {
      return serializeWithCodec(this.codec, value)
    } catch {
      return formatUnknown(value)
    }
  }

  private async resolve(
    targetingKey: string | undefined,
    attributes: Record<string, unknown>,
    label: string | undefined,
    telemetry: ResolutionTelemetry = createTelemetry()
  ): Promise<ResolvedVariable<T>> {
    const context: ResolutionContext = {
      attributes,
      defaultCache: new Map(),
      provider: getVariableProvider(),
      targetingKey,
      telemetry,
    }
    return await this.resolveInner(context, label)
  }

  private async resolveInner(context: ResolutionContext, label: string | undefined): Promise<ResolvedVariable<T>> {
    let serialized: SerializedResolvedVariable | undefined
    try {
      const overrides = getOverrideContext()
      if (Object.hasOwn(overrides, this.name)) {
        return await this.resolveContextOverride(overrides[this.name] as ResolveFunction<T> | T, context)
      }

      serialized = await this.lookupSerialized(this.name, context, label)

      if (serialized.value === undefined) {
        const options: {
          exception?: unknown
          label?: string
          reason: VariableResolutionReason
          version?: number
        } = { exception: serialized.exception, reason: 'code_default' }
        if (serialized.label !== undefined) {
          options.label = serialized.label
        }
        if (serialized.version !== undefined) {
          options.version = serialized.version
        }
        return await this.resolveRawCodeDefault(context, options)
      }

      if (serialized.reason === 'code_default') {
        return await this.resolveCodeDefaultValue({ literal: isLiteral(serialized), value: serialized.value }, context, {
          providerException: serialized.exception,
        })
      }

      const attempt = await this.tryResolveSerialized(serialized, context, true)
      if (attempt.result !== undefined) {
        return attempt.result
      }
      const options: {
        label?: string
        providerException?: unknown
        triggerComposedFrom: ComposedReference[]
        triggerException?: unknown
        triggerStage: ResolutionStage
        version?: number
      } = {
        providerException: serialized.exception,
        triggerComposedFrom: attempt.composedFrom,
        triggerException: attempt.exception,
        triggerStage: attempt.stage,
      }
      if (serialized.label !== undefined) {
        options.label = serialized.label
      }
      if (serialized.version !== undefined) {
        options.version = serialized.version
      }
      return await this.resolveCodeDefaultValue(await this.getSerializedDefault(context), context, options)
    } catch (error) {
      const fallback = await this.resolveRawCodeDefault(context, { reason: 'other_error' })
      fallback.exception = error
      return fallback
    }
  }

  private async resolveContextOverride(value: ResolveFunction<T> | T, context: ResolutionContext): Promise<ResolvedVariable<T>> {
    const overrideValue = await resolveMaybeFunction(value, context.targetingKey, context.attributes)
    const serializedText = this.serializeLocalValue(overrideValue, typeof value === 'function')
    if (serializedText === undefined) {
      return withRenderSource(
        new ResolvedVariable({
          name: this.name,
          reason: 'context_override',
          value: copyLocalValue(this.codec, overrideValue, undefined),
        }),
        'literal'
      )
    }

    const serialized = toSerializedResolved(serializedText, { name: this.name, reason: 'context_override' })
    const attempt = await this.tryResolveSerialized(serialized, context, true)
    if (attempt.result !== undefined) {
      return withRenderSource(
        new ResolvedVariable({ ...resolvedVariableInit(attempt.result), reason: 'context_override' }),
        renderSources.get(attempt.result)
      )
    }
    return await this.resolveCodeDefaultValue(await this.getSerializedDefault(context), context, {
      triggerComposedFrom: attempt.composedFrom,
      triggerException: attempt.exception,
      triggerStage: attempt.stage,
    })
  }

  private async lookupSerialized(name: string, context: ResolutionContext, label?: string): Promise<SerializedResolvedVariable> {
    const registered = registeredVariables.get(name)
    const overrides = getOverrideContext()
    if (registered instanceof Variable && Object.hasOwn(overrides, name)) {
      let overrideValue: unknown
      try {
        overrideValue = await resolveMaybeFunction(overrides[name], context.targetingKey, context.attributes)
      } catch (error) {
        context.telemetry.exceptionSources.push({ fatal: false, name, reason: 'context_override', value: '""' })
        throw error
      }
      const serialized = registered.serializeLocalValue(overrideValue, typeof overrides[name] === 'function')
      if (serialized !== undefined) {
        return toSerializedResolved(serialized, { name, reason: 'context_override' })
      }
      emitResolutionWarning(
        `Context override for variable '${name}' could not be serialized while resolving '${this.name}' composition; falling through to provider/code default.`
      )
    }

    let providerResult =
      label === undefined
        ? await context.provider.getSerializedValue(name, context.targetingKey, context.attributes)
        : await getSerializedValueForLabel(context.provider, name, label)

    if (label !== undefined && providerResult.value === undefined && providerResult.label === undefined) {
      providerResult = await context.provider.getSerializedValue(name, context.targetingKey, context.attributes)
    }
    if ([providerResult.name, ...(configAliases.get(providerResult) ?? [])].some(isNameScrubbed)) {
      context.telemetry.sensitiveNames.add(name)
    }
    if (providerResult.value !== undefined) {
      return providerResult
    }

    if (registered instanceof Variable) {
      const serializedDefault = await registered.getSerializedDefault(context)
      if (serializedDefault !== undefined) {
        return toSerializedResolved(serializedDefault, { exception: providerResult.exception, name, reason: 'code_default' })
      }
    }
    return providerResult
  }

  private async tryResolveSerialized(
    serialized: SerializedResolvedVariable,
    context: ResolutionContext,
    strict: boolean
  ): Promise<ResolveAttempt<T>> {
    if (serialized.value === undefined) {
      return { composedFrom: [], stage: '' }
    }

    let serializedValue = serialized.value
    let composedFrom: ComposedReference[] = []
    let template: TemplateSource | undefined
    try {
      const expanded: ExpandReferencesResult = isLiteral(serialized)
        ? { composedFrom: [], serializedValue }
        : await expandReferences(
            serializedValue,
            async (name): Promise<ResolvedReference> => serializedResolvedToReference(await this.lookupSerialized(name, context)),
            { rootName: this.name, strict }
          )
      serializedValue = expanded.serializedValue
      template = expanded.template
      composedFrom = expanded.composedFrom
      const compositionError = firstCompositionError(composedFrom, { includeSoft: strict })
      if (compositionError !== undefined) {
        return {
          composedFrom,
          exception: new VariableCompositionError(compositionError),
          stage: 'composition',
        }
      }
    } catch (error) {
      return { composedFrom, exception: error, stage: 'composition' }
    }

    try {
      const deserializer = (value: string): T => parseForCaller(this, parseSerializedValue(value))
      const value = deserializer(serializedValue)
      const init: ResolvedVariableInit<T> = {
        composedFrom,
        deserializer,
        name: serialized.name,
        reason: 'resolved',
        serializedValue,
        value,
      }
      if (serialized.label !== undefined) {
        init.label = serialized.label
      }
      if (serialized.version !== undefined) {
        init.version = serialized.version
      }
      context.telemetry.valueSources = composedFrom
      return { composedFrom, result: withRenderSource(new ResolvedVariable(init), template ?? 'literal'), stage: '' }
    } catch (error) {
      context.telemetry.exceptionSources.push(...composedFrom, {
        fatal: false,
        name: serialized.name,
        reason: serialized.reason,
        value: serializedValue,
      })
      return {
        composedFrom,
        exception: error,
        stage: 'validation',
      }
    }
  }

  private async resolveCodeDefaultValue(
    serializedDefault: SerializedText | undefined,
    context: ResolutionContext,
    options: {
      label?: string | undefined
      providerException?: unknown
      triggerComposedFrom?: ComposedReference[] | undefined
      triggerException?: unknown
      triggerStage?: ResolutionStage | undefined
      version?: number | undefined
    } = {}
  ): Promise<ResolvedVariable<T>> {
    if (options.triggerException !== undefined) {
      warnFallback(this.name, options.triggerStage ?? '', options.triggerException)
    }

    if (serializedDefault === undefined) {
      const rawOptions: {
        exception?: unknown
        label?: string
        reason: VariableResolutionReason
        version?: number
      } = {
        exception: options.triggerException ?? options.providerException,
        reason: options.triggerException === undefined ? 'code_default' : fallbackReason(options.triggerStage ?? ''),
      }
      if (options.label !== undefined) {
        rawOptions.label = options.label
      }
      if (options.version !== undefined) {
        rawOptions.version = options.version
      }
      return await this.resolveRawCodeDefault(context, rawOptions)
    }

    const defaultSerialized = toSerializedResolved(serializedDefault, { name: this.name, reason: 'code_default' })
    let attempt = await this.tryResolveSerialized(defaultSerialized, context, true)
    if (attempt.result === undefined && attempt.stage === 'composition') {
      attempt = await this.tryResolveSerialized(defaultSerialized, context, false)
      if (attempt.result !== undefined) {
        emitResolutionWarning(
          `Variable '${this.name}' code default has unresolved composition reference(s); rendering them as empty strings.`
        )
      }
    }

    if (attempt.result !== undefined) {
      const init = resolvedVariableInit(attempt.result)
      init.reason = options.triggerException === undefined ? 'code_default' : fallbackReason(options.triggerStage ?? '')
      if (options.triggerException === undefined) {
        delete init.label
        delete init.version
      } else {
        if (options.label !== undefined) {
          init.label = options.label
        } else {
          delete init.label
        }
        if (options.version !== undefined) {
          init.version = options.version
        } else {
          delete init.version
        }
      }
      init.exception = options.triggerException ?? options.providerException
      if (options.triggerComposedFrom !== undefined && options.triggerComposedFrom.length > 0) {
        init.composedFrom = options.triggerComposedFrom
      }
      return withRenderSource(new ResolvedVariable(init), renderSources.get(attempt.result))
    }

    if (options.triggerException === undefined && attempt.exception !== undefined) {
      warnFallback(this.name, attempt.stage, attempt.exception, true)
    }
    const rawOptions: {
      composedFrom?: ComposedReference[]
      exception?: unknown
      label?: string
      reason: VariableResolutionReason
      version?: number
    } = {
      exception: options.triggerException ?? attempt.exception,
      reason: fallbackReason(options.triggerException === undefined ? attempt.stage : (options.triggerStage ?? '')),
    }
    if (options.triggerComposedFrom !== undefined) {
      rawOptions.composedFrom = options.triggerComposedFrom
    }
    if (options.label !== undefined) {
      rawOptions.label = options.label
    }
    if (options.version !== undefined) {
      rawOptions.version = options.version
    }
    return await this.resolveRawCodeDefault(context, rawOptions)
  }

  private async resolveRawCodeDefault(
    context: ResolutionContext,
    options: {
      composedFrom?: ComposedReference[] | undefined
      exception?: unknown
      label?: string | undefined
      reason?: VariableResolutionReason | undefined
      version?: number | undefined
    } = {}
  ): Promise<ResolvedVariable<T>> {
    try {
      const { serialized, value } = await this.getDefaultCached(context)
      // The application can replace or extend the default after it defined the variable.
      freezeSharedDefault(this)
      const init: ResolvedVariableInit<T> = {
        name: this.name,
        reason: options.reason ?? 'code_default',
        value: copyLocalValue(this.codec, value, serialized?.value),
      }
      if (options.composedFrom !== undefined) {
        init.composedFrom = options.composedFrom
      }
      if (options.exception !== undefined) {
        init.exception = options.exception
      }
      if (options.label !== undefined) {
        init.label = options.label
      }
      if (options.version !== undefined) {
        init.version = options.version
      }
      // Never `undefined`, which renders the text of the returned value.
      return withRenderSource(
        new ResolvedVariable(init),
        serialized === undefined || serialized.literal ? 'literal' : { literals: new LiteralTexts(), serializedValue: serialized.value }
      )
    } catch (error) {
      emitResolutionWarning(
        `Variable '${this.name}' could not be resolved and its code default raised; returning undefined: ${describeError(error)}`
      )
      const init: ResolvedVariableInit<T> = {
        exception: error,
        name: this.name,
        reason: 'other_error',
        value: undefined as T,
      }
      if (options.label !== undefined) {
        init.label = options.label
      }
      if (options.version !== undefined) {
        init.version = options.version
      }
      return new ResolvedVariable(init)
    }
  }

  private async getDefaultCached(context: ResolutionContext): Promise<DefaultCacheHit<T>> {
    if (!context.defaultCache.has(this)) {
      try {
        const value = await resolveMaybeFunction(this.defaultValue, context.targetingKey, context.attributes)
        const serialized = typeof this.defaultValue === 'function' ? this.serializeLocalValue(value, true) : staticDefaultText(this)
        context.defaultCache.set(this, { ok: true, serialized, value })
      } catch (error) {
        context.defaultCache.set(this, { error, ok: false })
      }
    }
    const cached = context.defaultCache.get(this) as DefaultCacheEntry<T> | undefined
    if (cached?.ok === true) {
      return cached
    }
    if (cached?.error instanceof Error) {
      throw cached.error
    }
    throw new Error(cached === undefined ? `Default value for variable '${this.name}' was not cached` : formatUnknown(cached.error))
  }

  private async getSerializedDefault(context: ResolutionContext): Promise<SerializedText | undefined> {
    try {
      return (await this.getDefaultCached(context)).serialized
    } catch {
      return undefined
    }
  }

  private serializeLocalValue(value: T, fromFunction: boolean): SerializedText | undefined {
    if (!fromFunction) {
      return staticText(this.codec, value)
    }
    const serialized = trySerializeWithCodec(this.codec, value)
    if (serialized === undefined) {
      return undefined
    }
    // A function returns a finished value. Templates belong in static defaults and provider values.
    if (!this.warnedFunctionTemplate && (serialized.includes('@{') || serialized.includes('{{'))) {
      this.warnedFunctionTemplate = true
      emitResolutionWarning(
        `Variable '${this.name}' function returned template syntax. Function results are plain text, so it is not composed or rendered.`
      )
    }
    return { literal: true, value: serialized }
  }
}

export type TemplateVariableOptions<T, InputsT extends Record<string, unknown>> =
  InputsT extends Record<string, unknown> ? VariableOptions<T> & { templateMismatchPolicy?: TemplateMismatchPolicy } : never

function resolvedVariableInit<T>(resolved: ResolvedVariable<T>): ResolvedVariableInit<T> {
  const init: ResolvedVariableInit<T> = {
    name: resolved.name,
    reason: resolved.reason,
    value: resolved.value,
  }
  if (resolved.composedFrom.length > 0) {
    init.composedFrom = resolved.composedFrom
  }
  if (resolved.exception !== undefined) {
    init.exception = resolved.exception
  }
  if (resolved.label !== undefined) {
    init.label = resolved.label
  }
  if (resolved.serializedValue !== undefined) {
    init.serializedValue = resolved.serializedValue
  }
  if (resolved.version !== undefined) {
    init.version = resolved.version
  }
  return init
}

function toSerializedResolved(
  { literal, value }: SerializedText,
  init: Omit<ResolvedVariableInit<string | undefined>, 'value'>
): SerializedResolvedVariable {
  return withRenderSource(new SerializedResolvedVariable({ ...init, value }), literal ? 'literal' : undefined)
}

function trySerializeWithCodec<T>(codec: VariableCodec<T>, value: T): string | undefined {
  try {
    const serialized = serializeWithCodec(codec, value)
    return typeof serialized === 'string' ? serialized : undefined
  } catch {
    return undefined
  }
}

/**
 * Returns a value that the caller can change without changing the process-wide default or override.
 * Values that resolve normally are already fresh, because the codec parses them on every call.
 *
 * @param serialized The text of `original`, from which the codec can rebuild class instances.
 */
function copyLocalValue<T>(codec: VariableCodec<T>, original: T, serialized: string | undefined): T {
  const { hasInstances, sharedObjects, value } = copyValue(original)
  if (sharedObjects.length === 0) {
    return value
  }
  if (hasInstances && serialized !== undefined) {
    try {
      const rebuilt = codec.parse(parseSerializedValue(serialized))
      if (rebuilt !== original) {
        return rebuilt
      }
    } catch {
      // The codec rejects its own default, so only the instance itself is left.
    }
  }
  rememberExposed([original as object, ...sharedObjects])
  return value
}

/**
 * A codec can put parts of the default into a value, or answer with the default itself, as a schema with a catch value
 * does. A caller can then change the default, in ways that its value does not show, such as through a private field.
 */
function parseForCaller<T>(variable: Variable<T>, input: unknown): T {
  const value = variable.codec.parse(input)
  freezeDefault(variable)
  if (typeof value !== 'object' || value !== variable.defaultValue) {
    return value
  }
  return copyLocalValue(variable.codec, value, undefined)
}

interface FrozenDefault {
  codec: unknown
  text: SerializedText
  value: unknown
}

const frozenDefaults = new WeakMap<object, FrozenDefault>()

/**
 * The text of a static default, which is a template. When a caller can reach the default through a returned value,
 * the text is read only once: what callers add to it later, such as a user's message, must never become a template.
 */
function staticDefaultText<T>(variable: Variable<T>): SerializedText | undefined {
  const frozen = frozenDefault(variable)
  return frozen === undefined ? staticText(variable.codec, variable.defaultValue as T) : frozen.text
}

function frozenDefault<T>(variable: Variable<T>): FrozenDefault | undefined {
  const frozen = frozenDefaults.get(variable)
  // Both are public fields that the application can replace.
  return frozen?.codec === variable.codec && Object.is(frozen.value, variable.defaultValue) ? frozen : undefined
}

function staticText<T>(codec: VariableCodec<T>, value: T): SerializedText | undefined {
  const text = trySerializeWithCodec(codec, value)
  return text === undefined ? undefined : { literal: hasChangedSinceExposed(value, codec.serialize === undefined), value: text }
}

function freezeSharedDefault<T>(variable: Variable<T>): void {
  if (sharesState(variable.defaultValue)) {
    freezeDefault(variable)
  }
}

function freezeDefault<T>(variable: Variable<T>): void {
  if (typeof variable.defaultValue !== 'object' || variable.defaultValue === null || frozenDefault(variable) !== undefined) {
    return
  }
  const text = staticDefaultText(variable)
  // A default that is not ready yet can still get a text later.
  if (text !== undefined) {
    frozenDefaults.set(variable, { codec: variable.codec, text, value: variable.defaultValue })
  }
}

function sharesState(value: unknown): boolean {
  try {
    return copyValue(value).sharedObjects.length > 0
  } catch {
    return true
  }
}

function emitResolutionWarning(message: string): void {
  try {
    console.warn(message)
  } catch {
    // Warnings must not change resolution behavior.
  }
}

function fallbackReason(stage: ResolutionStage): VariableResolutionReason {
  return stage === 'validation' ? 'validation_error' : 'other_error'
}

function warnFallback(variableName: string, stage: ResolutionStage, exception: unknown, codeDefault: boolean = false): void {
  if (stage === 'validation') {
    emitResolutionWarning(`Variable '${variableName}' value failed validation; falling back to code default: ${describeError(exception)}`)
    return
  }
  if (codeDefault) {
    emitResolutionWarning(`Variable '${variableName}' code default ${stage} failed; returning the raw default: ${describeError(exception)}`)
    return
  }
  emitResolutionWarning(`Variable '${variableName}' ${stage} failed; falling back to code default: ${describeError(exception)}`)
}

export class TemplateVariable<T, InputsT extends Record<string, unknown>> extends Variable<T> {
  private readonly templateMismatchPolicy: TemplateMismatchPolicy | undefined

  constructor(name: string, options: TemplateVariableOptions<T, InputsT>) {
    super(name, options)
    this.templateMismatchPolicy = options.templateMismatchPolicy
  }

  override async get(inputs: InputsT, options: VariableGetOptions = {}): Promise<ResolvedVariable<T>> {
    const resolved = await super.get(options)
    try {
      const serializedValue = resolved.serializedValue ?? serializeWithCodec(this.codec, resolved.value)
      const source = renderSources.get(resolved)
      if (source !== 'literal') {
        this.checkTemplateInputs(source?.serializedValue ?? serializedValue, resolved.label)
      }
      const renderedSerializedValue = renderResolved(resolved, serializedValue, inputs)
      const renderedValue = parseForCaller(this, JSON.parse(renderedSerializedValue))
      const init: ResolvedVariableInit<T> = {
        composedFrom: resolved.composedFrom,
        deserializer: (value) => parseForCaller(this, parseSerializedValue(value)),
        name: resolved.name,
        reason: resolved.reason,
        serializedValue: renderedSerializedValue,
        value: renderedValue,
      }
      if (resolved.exception !== undefined) {
        init.exception = resolved.exception
      }
      if (resolved.label !== undefined) {
        init.label = resolved.label
      }
      if (resolved.version !== undefined) {
        init.version = resolved.version
      }
      // The template inputs are part of the text now, so there is nothing left to render.
      return withRenderSource(new ResolvedVariable(init), 'literal')
    } catch (error) {
      if (error instanceof TemplateInputsMismatchError) {
        throw error
      }
      const init: ResolvedVariableInit<T> = {
        composedFrom: resolved.composedFrom,
        exception: toVariableRenderError(error, this.name),
        name: resolved.name,
        reason: 'other_error',
        value: await this.resolveRenderFallbackValue(resolved, options),
      }
      if (resolved.label !== undefined) {
        init.label = resolved.label
      }
      if (resolved.version !== undefined) {
        init.version = resolved.version
      }
      return new ResolvedVariable(init)
    }
  }

  private async resolveRenderFallbackValue(resolved: ResolvedVariable<T>, options: VariableGetOptions): Promise<T> {
    if (resolved.reason === 'code_default' || resolved.reason === 'validation_error' || resolved.reason === 'other_error') {
      return resolved.value
    }
    try {
      const value = await resolveDefaultForVariable(this, options)
      freezeSharedDefault(this)
      const serialized = typeof this.defaultValue === 'function' ? trySerializeWithCodec(this.codec, value) : staticDefaultText(this)?.value
      return copyLocalValue(this.codec, value, serialized)
    } catch (error) {
      emitResolutionWarning(
        `Variable '${this.name}' could not be rendered and its code default raised; returning undefined: ${describeError(error)}`
      )
      return undefined as T
    }
  }

  private effectiveTemplateMismatchPolicy(): TemplateMismatchPolicy {
    return this.templateMismatchPolicy ?? runtimeState.templateMismatchPolicy
  }

  private checkTemplateInputs(serializedValue: string, label: string | undefined): void {
    const policy = this.effectiveTemplateMismatchPolicy()
    if (policy === 'ignore') {
      return
    }
    const issues = validateTemplateInputs(serializedValue, this.templateInputsSchema, this.name, label)
    if (issues.length === 0) {
      return
    }
    const message = issues.map((issue) => issue.message).join('; ')
    if (policy === 'error') {
      throw new TemplateInputsMismatchError(message)
    }
    emitResolutionWarning(message)
  }
}

const registeredVariables = new Map<string, VariableDefinition>()

interface VariableRuntimeState {
  apiKey: string | undefined
  baseUrl: string | undefined
  explicitProviderConfigured: boolean
  includeBaggageInContext: boolean
  includeResourceAttributesInContext: boolean
  instrument: boolean
  provider: VariableProvider
  remoteOptions: VariablesOptions | undefined
  resourceAttributes: Record<string, unknown>
  templateMismatchPolicy: TemplateMismatchPolicy
}

const runtimeState: VariableRuntimeState = {
  apiKey: undefined,
  baseUrl: undefined,
  explicitProviderConfigured: false,
  includeBaggageInContext: true,
  includeResourceAttributesInContext: true,
  instrument: true,
  provider: new NoOpVariableProvider(),
  remoteOptions: undefined,
  resourceAttributes: {},
  templateMismatchPolicy: 'warn',
}

export function defineVar<T>(name: string, options: VariableOptions<T>): Variable<T> {
  return registerVariable(name, new Variable(name, options))
}

export function defineTemplateVar<T, InputsT extends Record<string, unknown> = Record<string, unknown>>(
  name: string,
  options: TemplateVariableOptions<T, InputsT>
): TemplateVariable<T, InputsT> {
  return registerVariable(name, new TemplateVariable(name, options))
}

function registerVariable<T extends VariableDefinition>(name: string, variable: T): T {
  if (registeredVariables.has(name)) {
    throw new Error(`A variable with name '${name}' has already been registered`)
  }
  warnOnTemplateInputsCompositionMismatch(variable)
  registeredVariables.set(name, variable)
  return variable
}

function warnOnTemplateInputsCompositionMismatch(variable: VariableDefinition): void {
  if (variable instanceof TemplateVariable) {
    for (const registered of registeredVariables.values()) {
      if (!(registered instanceof TemplateVariable) && staticCompositionRefs(registered).includes(variable.name)) {
        warnPlainComposesTemplate(registered.name, variable.name)
      }
    }
    return
  }

  for (const ref of staticCompositionRefs(variable)) {
    if (registeredVariables.get(ref) instanceof TemplateVariable) {
      warnPlainComposesTemplate(variable.name, ref)
    }
  }
}

function staticCompositionRefs(variable: VariableDefinition): string[] {
  if (!(variable instanceof Variable) || typeof variable.defaultValue === 'function') {
    return []
  }
  const serialized = staticDefaultText(variable)
  return serialized === undefined ? [] : findReferences(serialized.value)
}

function warnPlainComposesTemplate(plainName: string, templateName: string): void {
  emitResolutionWarning(
    `plain variable '${plainName}' composes template variable '${templateName}', but '${plainName}' has no template inputs schema.`
  )
}

export { defineVar as var }
export { defineTemplateVar as templateVar }

export function variablesClear(): void {
  registeredVariables.clear()
}

export function variablesGet(): VariableDefinition[] {
  return [...registeredVariables.values()]
}

export function variablesBuildConfig(variables: VariableDefinition[] = variablesGet()): VariablesConfig {
  // Map + fromEntries: a registered variable may legally be named `__proto__`.
  const configs = new Map<string, VariableConfig>()
  for (const variable of variables) {
    configs.set(variable.name, variable.toConfig())
  }
  return { variables: Object.fromEntries(configs) }
}

export async function variablesValidate(variables: VariableDefinition[] = variablesGet()): Promise<ValidationReport> {
  const provider = getVariableProvider()
  await provider.refresh?.(true)
  const config = (await provider.getAllVariablesConfig?.()) ?? { variables: {} }
  return await validateVariablesAgainstConfig(variables, config)
}

export async function variablesPush(
  variables: VariableDefinition[] = variablesGet(),
  options: { dryRun?: boolean; strict?: boolean } = {}
): Promise<VariablePushResult> {
  const provider = getWritableProvider()
  await provider.refresh?.(true)
  const serverConfig = (await provider.getAllVariablesConfig?.()) ?? { variables: {} }
  // A Map, for the same reason as in variablesPushConfig: a plain record write would drop a
  // `__proto__` variable while `changes` still reported it, so the push would claim success and
  // send nothing.
  const updates = new Map<string, VariableConfig>()
  const changes: VariablePushChange[] = []
  for (const variable of variables) {
    const local = variable.toConfig()
    const existing = getVariableConfig(serverConfig, variable.name)
    if (existing === undefined) {
      updates.set(local.name, local)
      changes.push({ action: 'create', name: local.name })
      continue
    }
    const merged = {
      ...existing,
      description: local.description ?? null,
      example: local.example ?? null,
      json_schema: local.json_schema ?? null,
      template_inputs_schema: local.template_inputs_schema ?? null,
      type_name: local.type_name ?? null,
    }
    if (JSON.stringify(merged) !== JSON.stringify(existing)) {
      updates.set(existing.name, merged)
      changes.push({ action: 'update', name: existing.name })
    }
  }

  const report = await validateVariablesAgainstConfig(variables, serverConfig)
  const blockedBy = getVariablePushBlockedBy(report, options.strict === true)
  if (blockedBy.length > 0) {
    return { blocked: true, blockedBy, changes, dryRun: options.dryRun === true }
  }
  warnForNonStrictVariablePush(report)

  if (options.dryRun !== true && updates.size > 0) {
    await provider.batchUpdate(Object.fromEntries(updates))
  }
  return { blocked: false, blockedBy: [], changes, dryRun: options.dryRun === true }
}

export async function variablesPushConfig(
  config: VariablesConfig,
  options: { dryRun?: boolean; mode?: 'merge' | 'replace' } = {}
): Promise<VariablePushResult> {
  const normalized = normalizeVariablesConfig(config)
  const provider = getWritableProvider()
  await provider.refresh?.(true)
  const serverConfig = (await provider.getAllVariablesConfig?.()) ?? { variables: {} }
  // Accumulated in a Map: a variable name can be any identifier, `__proto__` included, and a
  // plain record write would run the inherited setter and silently drop that update or delete.
  const updates = new Map<string, VariableConfig | undefined>()
  const changes: VariablePushChange[] = []

  for (const [name, variableConfig] of Object.entries(normalized.variables)) {
    const existing = getVariableConfig(serverConfig, name)
    updates.set(name, variableConfig)
    changes.push({ action: existing === undefined ? 'create' : 'update', name })
  }

  if (options.mode === 'replace') {
    for (const name of Object.keys(serverConfig.variables)) {
      if (!Object.hasOwn(normalized.variables, name)) {
        updates.set(name, undefined)
        changes.push({ action: 'delete', name })
      }
    }
  }

  if (options.dryRun !== true && updates.size > 0) {
    await provider.batchUpdate(Object.fromEntries(updates))
  }
  return { blocked: false, blockedBy: [], changes, dryRun: options.dryRun === true }
}

export async function variablesPullConfig(): Promise<VariablesConfig> {
  const provider = getVariableProvider()
  await provider.refresh?.(true)
  return (await provider.getAllVariablesConfig?.()) ?? { variables: {} }
}

export async function variablesPushTypes(
  types: VariableTypeConfig[],
  options: { dryRun?: boolean; strict?: boolean } = {}
): Promise<VariablePushResult> {
  const provider = getWritableProvider()
  if (typeof provider.listVariableTypes !== 'function' || typeof provider.upsertVariableType !== 'function') {
    throw new VariableWriteError('Configured variable provider does not support variable types')
  }
  const typeProvider = provider as Required<Pick<VariableProvider, 'listVariableTypes' | 'upsertVariableType'>> & VariableProvider
  const changes: VariablePushChange[] = []
  let existing: Record<string, VariableTypeConfig>
  try {
    existing = await typeProvider.listVariableTypes()
  } catch (error) {
    throw error instanceof VariableWriteError ? error : toVariableWriteError('Failed to list variable types', error)
  }
  const updates: VariableTypeConfig[] = []
  const compatibilityUpdates: VariableTypeConfig[] = []
  for (const typeConfig of types) {
    const normalized = normalizeVariableTypeConfig(typeConfig)
    const existingType = existing[normalized.name]
    if (existingType === undefined) {
      changes.push({ action: 'create', name: normalized.name })
      updates.push(normalized)
    } else if (JSON.stringify(existingType) !== JSON.stringify(normalized)) {
      changes.push({ action: 'update', name: normalized.name })
      updates.push(normalized)
      compatibilityUpdates.push(normalized)
    }
  }

  const incompatibleTypeLabels = await collectTypeLabelCompatibilityErrors(provider, compatibilityUpdates)
  if (options.strict === true && incompatibleTypeLabels.length > 0) {
    return { blocked: true, blockedBy: ['incompatible_type_labels'], changes, dryRun: options.dryRun === true }
  }
  for (const error of incompatibleTypeLabels) {
    emitResolutionWarning(`Variable type push label warning: ${error}`)
  }

  if (options.dryRun !== true) {
    try {
      await Promise.all(updates.map(async (typeConfig) => await typeProvider.upsertVariableType(typeConfig)))
    } catch (error) {
      throw error instanceof VariableWriteError ? error : toVariableWriteError('Failed to upsert variable type', error)
    }
  }
  return { blocked: false, blockedBy: [], changes, dryRun: options.dryRun === true }
}

export function configureVariables(options?: VariablesConfigOptions, runtime: ConfigureVariablesRuntimeOptions = {}): void {
  const oldProvider = runtimeState.provider
  const runtimeApiKey = runtime.apiKey?.trim()
  runtimeState.apiKey = runtimeApiKey === '' ? undefined : runtimeApiKey
  runtimeState.baseUrl = runtime.baseUrl
  runtimeState.resourceAttributes = runtime.resourceAttributes ?? {}

  if (options === false) {
    runtimeState.explicitProviderConfigured = true
    runtimeState.provider = new NoOpVariableProvider()
    runtimeState.remoteOptions = undefined
    runtimeState.templateMismatchPolicy = 'warn'
    shutdownProvider(oldProvider)
    return
  }

  if (isLocalVariablesOptions(options)) {
    runtimeState.explicitProviderConfigured = true
    runtimeState.includeBaggageInContext = options.includeBaggageInContext ?? true
    runtimeState.includeResourceAttributesInContext = options.includeResourceAttributesInContext ?? true
    runtimeState.instrument = options.instrument ?? true
    runtimeState.provider = new LocalVariableProvider(options.config)
    runtimeState.remoteOptions = undefined
    runtimeState.templateMismatchPolicy = options.templateMismatchPolicy ?? 'warn'
    shutdownProvider(oldProvider)
    return
  }

  const remoteOptions = options ?? undefined
  runtimeState.explicitProviderConfigured = remoteOptions !== undefined
  runtimeState.includeBaggageInContext = remoteOptions?.includeBaggageInContext ?? true
  runtimeState.includeResourceAttributesInContext = remoteOptions?.includeResourceAttributesInContext ?? true
  runtimeState.instrument = remoteOptions?.instrument ?? true
  runtimeState.remoteOptions = remoteOptions
  runtimeState.templateMismatchPolicy = remoteOptions?.templateMismatchPolicy ?? 'warn'

  if (remoteOptions !== undefined) {
    const remoteApiKey = remoteOptions.apiKey?.trim()
    const apiKey = remoteApiKey !== undefined && remoteApiKey !== '' ? remoteApiKey : runtimeState.apiKey
    if (apiKey === undefined) {
      throw new Error('Remote variables require an API key. Set LOGFIRE_API_KEY or pass apiKey to configure().')
    }
    runtimeState.provider = new LogfireRemoteVariableProvider({
      ...remoteOptions,
      apiKey,
      baseUrl: remoteOptions.baseUrl ?? runtime.baseUrl ?? 'https://logfire-us.pydantic.dev',
    })
    runtimeState.provider.start?.()
    shutdownProvider(oldProvider)
    return
  }

  runtimeState.provider = new NoOpVariableProvider()
  runtimeState.templateMismatchPolicy = 'warn'
  shutdownProvider(oldProvider)
}

export async function shutdownVariables(): Promise<void> {
  await runtimeState.provider.shutdown?.()
  runtimeState.apiKey = undefined
  runtimeState.baseUrl = undefined
  runtimeState.explicitProviderConfigured = false
  runtimeState.includeBaggageInContext = true
  runtimeState.includeResourceAttributesInContext = true
  runtimeState.instrument = true
  runtimeState.provider = new NoOpVariableProvider()
  runtimeState.remoteOptions = undefined
  runtimeState.resourceAttributes = {}
  runtimeState.templateMismatchPolicy = 'warn'
}

export function getVariableProvider(): VariableProvider {
  if (runtimeState.provider instanceof NoOpVariableProvider && !runtimeState.explicitProviderConfigured) {
    const apiKey = runtimeState.apiKey
    if (apiKey !== undefined && apiKey !== '') {
      runtimeState.provider = new LogfireRemoteVariableProvider({
        ...(runtimeState.remoteOptions ?? {}),
        apiKey,
        baseUrl: runtimeState.baseUrl ?? runtimeState.remoteOptions?.baseUrl ?? 'https://logfire-us.pydantic.dev',
      })
      runtimeState.provider.start?.()
    }
  }
  return runtimeState.provider
}

export async function targetingContext<R>(
  targetingKey: string,
  callbackOrOptions: (() => Promise<R> | R) | { variables?: VariableNameLike[] },
  maybeCallback?: () => Promise<R> | R
): Promise<R> {
  const callback = typeof callbackOrOptions === 'function' ? callbackOrOptions : maybeCallback
  if (callback === undefined) {
    throw new Error('targetingContext requires a callback')
  }
  const variables = typeof callbackOrOptions === 'function' ? undefined : callbackOrOptions.variables
  const current = getTargetingContext()
  const next: TargetingContextData = {
    byVariable: { ...current.byVariable },
    defaultKey: current.defaultKey,
  }
  if (variables === undefined) {
    next.defaultKey = targetingKey
  } else {
    for (const variable of variables) {
      // Own-property write: a targeting key for a variable named `__proto__` would otherwise be
      // swallowed by the inherited setter.
      setOwn(next.byVariable, variable.name, targetingKey)
    }
  }
  return withTargetingContext(next, callback)
}

async function validateVariablesAgainstConfig(variables: VariableDefinition[], config: VariablesConfig): Promise<ValidationReport> {
  const errors: LabelValidationError[] = []
  const variablesNotOnServer: string[] = []
  const descriptionDifferences: DescriptionDifference[] = []
  const localByName = new Map(variables.map((variable) => [variable.name, variable]))
  for (const variable of variables) {
    const serverVariable = getVariableConfig(config, variable.name)
    if (serverVariable === undefined) {
      variablesNotOnServer.push(variable.name)
    } else {
      const serverDescription = normalizeDescriptionForComparison(serverVariable.description)
      const localDescription = normalizeDescriptionForComparison(variable.description)
      if (serverDescription !== localDescription) {
        descriptionDifferences.push({
          localDescription,
          serverDescription,
          variableName: variable.name,
        })
      }
    }

    for (const source of getValidationSourcesForVariable(variable.name, localByName, config)) {
      // eslint-disable-next-line no-await-in-loop -- validation errors follow provider/static source order.
      await validateSerializedVariableValue(variable, source.serializedValue, source.foundInLabel, localByName, config, errors)
    }
  }
  const referenceDiagnostics = collectReferenceDiagnostics(variables, localByName, config)
  const templateFieldIssues = collectTemplateFieldIssues(variables, localByName, config)
  return {
    descriptionDifferences,
    errors,
    isValid:
      errors.length === 0 &&
      variablesNotOnServer.length === 0 &&
      referenceDiagnostics.referenceErrors.length === 0 &&
      templateFieldIssues.length === 0,
    referenceCycles: referenceDiagnostics.referenceCycles,
    referenceErrors: referenceDiagnostics.referenceErrors,
    templateFieldIssues,
    variablesChecked: variables.length,
    variablesNotOnServer,
  }
}

async function validateSerializedVariableValue(
  variable: VariableDefinition,
  serializedValue: string,
  label: string | undefined,
  localByName: Map<string, VariableDefinition>,
  config: VariablesConfig,
  errors: LabelValidationError[]
): Promise<void> {
  let valueToParse = serializedValue
  if (serializedValue.includes('@{')) {
    try {
      const expanded = await expandReferences(
        serializedValue,
        (name) => serializedResolvedToReference(resolveFirstValidationSource(name, localByName, config)),
        { rootName: variable.name, strict: false }
      )
      valueToParse = expanded.serializedValue
    } catch {
      // Reference graph diagnostics are collected separately; codec validation should not abort the full report.
    }
  }
  try {
    variable.codec.parse(parseSerializedValue(valueToParse))
  } catch (error) {
    errors.push({ error, label, variableName: variable.name })
  }
}

interface ValidationSource {
  foundInLabel?: string
  foundInVariable: string
  reason: VariableResolutionReason
  serializedValue: string
}

interface ReferenceDiagnostics {
  referenceCycles: string[]
  referenceErrors: string[]
}

function getValidationSourcesForVariable(
  variableName: string,
  localByName: Map<string, VariableDefinition>,
  config: VariablesConfig
): ValidationSource[] {
  const sources: ValidationSource[] = []
  const localDefault = getStaticSerializedDefault(localByName.get(variableName))
  if (localDefault !== undefined) {
    sources.push({
      foundInVariable: variableName,
      reason: 'code_default',
      serializedValue: localDefault,
    })
  }

  const serverVariable = getVariableConfig(config, variableName)
  if (serverVariable !== undefined) {
    for (const [label, labeled] of Object.entries(serverVariable.labels)) {
      const serializedValue = resolveLabelSourceForValidation(serverVariable, labeled, localDefault)
      if (serializedValue !== undefined) {
        sources.push({
          foundInLabel: label,
          foundInVariable: serverVariable.name,
          reason: 'resolved',
          serializedValue,
        })
      }
    }
    if (serverVariable.latest_version !== null && serverVariable.latest_version !== undefined) {
      sources.push({
        foundInLabel: 'latest',
        foundInVariable: serverVariable.name,
        reason: 'resolved',
        serializedValue: serverVariable.latest_version.serialized_value,
      })
    }
  }
  return dedupeByJson(sources)
}

function getStaticSerializedDefault(variable: VariableDefinition | undefined): string | undefined {
  if (!(variable instanceof Variable) || typeof variable.defaultValue === 'function') {
    return undefined
  }
  return staticDefaultText(variable)?.value
}

function resolveLabelSourceForValidation(
  config: VariableConfig,
  labeled: LabelRef | LabeledValue,
  localDefault: string | undefined,
  visited: Set<string> = new Set<string>()
): string | undefined {
  if (isLabeledValue(labeled)) {
    return labeled.serialized_value
  }
  if (labeled.ref === 'code_default') {
    return localDefault
  }
  if (labeled.ref === 'latest') {
    return config.latest_version?.serialized_value
  }
  if (visited.has(labeled.ref)) {
    return undefined
  }
  visited.add(labeled.ref)
  const next = getOwn(config.labels, labeled.ref)
  return next === undefined ? undefined : resolveLabelSourceForValidation(config, next, localDefault, visited)
}

function resolveFirstValidationSource(
  variableName: string,
  localByName: Map<string, VariableDefinition>,
  config: VariablesConfig
): SerializedResolvedVariable {
  const source = getValidationSourcesForVariable(variableName, localByName, config)[0]
  if (source === undefined) {
    return new SerializedResolvedVariable({ name: variableName, reason: 'unrecognized_variable', value: undefined })
  }
  const init: SerializedResolvedVariableInit = {
    name: source.foundInVariable,
    reason: source.reason,
    value: source.serializedValue,
  }
  if (source.foundInLabel !== undefined) {
    init.label = source.foundInLabel
  }
  return new SerializedResolvedVariable(init)
}

function collectReferenceDiagnostics(
  variables: VariableDefinition[],
  localByName: Map<string, VariableDefinition>,
  config: VariablesConfig
): ReferenceDiagnostics {
  const referenceErrors = new Set<string>()
  const referenceCycles = new Set<string>()
  for (const variable of variables) {
    for (const source of getValidationSourcesForVariable(variable.name, localByName, config)) {
      collectReferenceDiagnosticsFromSource(
        variable.name,
        source,
        localByName,
        config,
        [variable.name],
        referenceErrors,
        referenceCycles,
        0
      )
    }
  }
  return {
    referenceCycles: [...referenceCycles],
    referenceErrors: [...referenceErrors],
  }
}

function collectReferenceDiagnosticsFromSource(
  rootVariable: string,
  source: ValidationSource,
  localByName: Map<string, VariableDefinition>,
  config: VariablesConfig,
  referencePath: string[],
  referenceErrors: Set<string>,
  referenceCycles: Set<string>,
  depth: number
): void {
  // `>`, where `expandNamedReference` uses `>=`. The two walks count from different places:
  // this one enters the root's own source at depth 0, while composition calls
  // expandNamedReference for reference k at depth k-1. The operators absorb that one-level
  // offset, so both refuse the same chain. `runtimeComposition.test.ts` pins the boundary.
  if (depth > MAX_COMPOSITION_DEPTH) {
    referenceErrors.add(
      `Variable '${rootVariable}' reference graph exceeded maximum depth of ${String(MAX_COMPOSITION_DEPTH)} via ${referencePath.join(' -> ')}`
    )
    return
  }

  const references = findReferencesAndErrors(source.serializedValue)
  for (const error of references.errors) {
    referenceErrors.add(`Variable '${rootVariable}' has invalid reference syntax in '${formatValidationSource(source)}': ${error.message}`)
  }

  for (const reference of references.references) {
    const nextPath = [...referencePath, reference]
    if (referencePath.includes(reference)) {
      const cycle = `Circular variable reference: ${nextPath.join(' -> ')}`
      referenceCycles.add(cycle)
      referenceErrors.add(cycle)
      continue
    }

    const sources = getValidationSourcesForVariable(reference, localByName, config)
    if (sources.length === 0) {
      referenceErrors.add(`Variable '${rootVariable}' references missing variable '${reference}' via ${nextPath.join(' -> ')}`)
      continue
    }
    for (const nextSource of sources) {
      collectReferenceDiagnosticsFromSource(
        rootVariable,
        nextSource,
        localByName,
        config,
        nextPath,
        referenceErrors,
        referenceCycles,
        depth + 1
      )
    }
  }
}

function collectTemplateFieldIssues(
  variables: VariableDefinition[],
  localByName: Map<string, VariableDefinition>,
  config: VariablesConfig
): TemplateFieldIssue[] {
  const issues: TemplateFieldIssue[] = []
  for (const variable of variables) {
    if (variable.templateInputsSchema === undefined) {
      continue
    }
    const rootIssues: TemplateFieldIssue[] = []
    for (const source of getValidationSourcesForVariable(variable.name, localByName, config)) {
      collectTemplateFieldIssuesFromSource(
        variable.name,
        variable.templateInputsSchema,
        source,
        localByName,
        config,
        [variable.name],
        rootIssues,
        0
      )
    }
    issues.push(...dedupeByJson(rootIssues))
  }
  return issues
}

function collectTemplateFieldIssuesFromSource(
  rootVariable: string,
  templateInputsSchema: JsonSchema,
  source: ValidationSource,
  localByName: Map<string, VariableDefinition>,
  config: VariablesConfig,
  referencePath: string[],
  issues: TemplateFieldIssue[],
  depth: number
): void {
  // Same off-by-one pairing as `collectReferenceDiagnosticsFromSource` above: `>` here matches
  // composition's `>=` because this walk starts one level higher.
  if (depth > MAX_COMPOSITION_DEPTH) {
    return
  }

  for (const issue of validateTemplateInputs(source.serializedValue, templateInputsSchema, rootVariable, source.foundInLabel)) {
    const templateIssue: TemplateFieldIssue = {
      fieldName: issue.path,
      foundInVariable: source.foundInVariable,
      message: issue.message,
      referencePath,
      rootVariable,
    }
    if (source.foundInLabel !== undefined) {
      templateIssue.foundInLabel = source.foundInLabel
    }
    issues.push(templateIssue)
  }

  for (const reference of findReferences(source.serializedValue)) {
    if (referencePath.includes(reference)) {
      continue
    }
    const sources = getValidationSourcesForVariable(reference, localByName, config)
    for (const nextSource of sources) {
      collectTemplateFieldIssuesFromSource(
        rootVariable,
        templateInputsSchema,
        nextSource,
        localByName,
        config,
        [...referencePath, reference],
        issues,
        depth + 1
      )
    }
  }
}

function formatValidationSource(source: ValidationSource): string {
  return source.foundInLabel === undefined ? source.foundInVariable : `${source.foundInVariable}:${source.foundInLabel}`
}

function getVariablePushBlockedBy(report: ValidationReport, strict: boolean): VariablePushBlockReason[] {
  if (report.referenceCycles.length > 0) {
    return ['reference_cycles']
  }
  if (!strict) {
    return []
  }
  if (nonCycleReferenceErrors(report).length > 0) {
    return ['reference_errors']
  }
  if (report.templateFieldIssues.length > 0) {
    return ['template_field_issues']
  }
  if (report.errors.length > 0) {
    return ['incompatible_labels']
  }
  return []
}

function warnForNonStrictVariablePush(report: ValidationReport): void {
  for (const error of nonCycleReferenceErrors(report)) {
    emitResolutionWarning(`Variable push reference warning: ${error}`)
  }
  for (const issue of report.templateFieldIssues) {
    emitResolutionWarning(
      `Variable push template warning: ${issue.message} in '${formatTemplateIssueLocation(issue)}' for root '${issue.rootVariable}'`
    )
  }
  for (const error of report.errors) {
    emitResolutionWarning(
      `Variable push label warning: '${error.variableName}'${error.label === undefined ? '' : ` label '${error.label}'`} is incompatible: ${describeError(error.error)}`
    )
  }
}

function nonCycleReferenceErrors(report: ValidationReport): string[] {
  return report.referenceErrors.filter((error) => !report.referenceCycles.includes(error))
}

function formatTemplateIssueLocation(issue: TemplateFieldIssue): string {
  return issue.foundInLabel === undefined ? issue.foundInVariable : `${issue.foundInVariable}:${issue.foundInLabel}`
}

async function collectTypeLabelCompatibilityErrors(provider: VariableProvider, updatedTypes: VariableTypeConfig[]): Promise<string[]> {
  if (updatedTypes.length === 0) {
    return []
  }
  if (typeof provider.getAllVariablesConfig !== 'function') {
    return []
  }

  let config: VariablesConfig
  try {
    config = await provider.getAllVariablesConfig()
  } catch (error) {
    emitResolutionWarning(`Variable type push could not check existing labels: ${describeError(error)}`)
    return []
  }

  const updatedTypesByName = new Map(updatedTypes.map((typeConfig) => [typeConfig.name, typeConfig]))
  const errors: string[] = []
  for (const variableConfig of Object.values(config.variables)) {
    if (variableConfig.type_name === null || variableConfig.type_name === undefined) {
      continue
    }
    const typeConfig = updatedTypesByName.get(variableConfig.type_name)
    if (typeConfig === undefined) {
      continue
    }
    for (const source of getTypeValidationSources(variableConfig)) {
      let value: unknown
      try {
        value = JSON.parse(source.serializedValue)
      } catch (error) {
        errors.push(
          `Variable '${variableConfig.name}'${source.foundInLabel === undefined ? '' : ` label '${source.foundInLabel}'`} is not valid JSON for type '${typeConfig.name}': ${describeError(error)}`
        )
        continue
      }
      const schemaError = validateJsonSchemaValue(value, typeConfig.json_schema)
      if (schemaError !== undefined) {
        errors.push(
          `Variable '${variableConfig.name}'${source.foundInLabel === undefined ? '' : ` label '${source.foundInLabel}'`} is incompatible with type '${typeConfig.name}': ${schemaError}`
        )
      }
    }
  }
  return [...new Set(errors)]
}

function getTypeValidationSources(variableConfig: VariableConfig): ValidationSource[] {
  const sources: ValidationSource[] = []
  for (const [label, labeled] of Object.entries(variableConfig.labels)) {
    const serializedValue = resolveLabelSourceForValidation(variableConfig, labeled, undefined)
    if (serializedValue !== undefined) {
      sources.push({
        foundInLabel: label,
        foundInVariable: variableConfig.name,
        reason: 'resolved',
        serializedValue,
      })
    }
  }
  if (variableConfig.latest_version !== null && variableConfig.latest_version !== undefined) {
    sources.push({
      foundInLabel: 'latest',
      foundInVariable: variableConfig.name,
      reason: 'resolved',
      serializedValue: variableConfig.latest_version.serialized_value,
    })
  }
  return dedupeByJson(sources)
}

function validateJsonSchemaValue(value: unknown, schema: JsonSchema, path: string = '$'): string | undefined {
  const schemaType = schema['type']
  if (typeof schemaType === 'string') {
    const error = validateJsonSchemaType(value, schemaType, path)
    if (error !== undefined) {
      return error
    }
  } else if (Array.isArray(schemaType)) {
    const allowedTypes = schemaType.filter((item): item is string => typeof item === 'string')
    if (allowedTypes.length > 0 && !allowedTypes.some((type) => jsonSchemaTypeMatches(value, type))) {
      return `Expected ${allowedTypes.join(' or ')} at ${path}, got ${jsonTypeName(value)}`
    }
  }

  if (isRecord(value)) {
    const required = schema['required']
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === 'string' && !Object.hasOwn(value, key)) {
          return `Missing required property '${key}' at ${path}`
        }
      }
    }
    const properties = schema['properties']
    if (isRecord(properties)) {
      for (const [key, propertySchema] of Object.entries(properties)) {
        if (isRecord(propertySchema) && Object.hasOwn(value, key)) {
          const error = validateJsonSchemaValue(value[key], propertySchema, `${path}.${key}`)
          if (error !== undefined) {
            return error
          }
        }
      }
    }
  }

  if (Array.isArray(value) && isRecord(schema['items'])) {
    const itemSchema = schema['items']
    for (const [index, item] of value.entries()) {
      const error = validateJsonSchemaValue(item, itemSchema, `${path}[${index.toString()}]`)
      if (error !== undefined) {
        return error
      }
    }
  }
  return undefined
}

function validateJsonSchemaType(value: unknown, expectedType: string, path: string): string | undefined {
  if (jsonSchemaTypeMatches(value, expectedType)) {
    return undefined
  }
  return `Expected ${expectedType} at ${path}, got ${jsonTypeName(value)}`
}

function jsonSchemaTypeMatches(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'array':
      return Array.isArray(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'null':
      return value === null
    case 'number':
      return typeof value === 'number'
    case 'object':
      return isRecord(value)
    case 'string':
      return typeof value === 'string'
    default:
      return true
  }
}

function jsonTypeName(value: unknown): string {
  if (value === null) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return 'array'
  }
  return typeof value
}

function getWritableProvider(): Required<Pick<VariableProvider, 'batchUpdate'>> & VariableProvider {
  const provider = getVariableProvider()
  if (typeof provider.batchUpdate !== 'function') {
    throw new VariableWriteError('No writable variable provider configured')
  }
  return provider as Required<Pick<VariableProvider, 'batchUpdate'>> & VariableProvider
}

async function getSerializedValueForLabel(
  provider: VariableProvider,
  variableName: string,
  label: string
): Promise<SerializedResolvedVariable> {
  if (typeof provider.getSerializedValueForLabel === 'function') {
    return provider.getSerializedValueForLabel(variableName, label)
  }
  const config = await provider.getVariableConfig?.(variableName)
  if (config === undefined) {
    return new SerializedResolvedVariable({ name: variableName, reason: 'unrecognized_variable', value: undefined })
  }
  return resolveVariableConfigForLabel(config, label)
}

/**
 * Composition copies a field out of a referenced value, so the key that makes the scrubber redact
 * it (`password`) is gone from the composed text. The composed value is recorded like its source.
 */
function hasScrubbedSource(references: ComposedReference[], sensitiveNames: ReadonlySet<string>): boolean {
  return references.some(
    (reference) =>
      (reference.value !== undefined &&
        (sensitiveNames.has(reference.name) || isNameScrubbed(reference.name) || isScrubbed(reference.value))) ||
      (reference.composedFrom !== undefined && hasScrubbedSource(reference.composedFrom, sensitiveNames))
  )
}

/**
 * The span is scrubbed here and not only on export, because an application can use this package with a tracer
 * provider that has no export pass.
 */
function setDetails(span: Span, details: Record<string, string | number>, notes: ScrubbedNote[]): void {
  for (const [key, value] of Object.entries(details)) {
    const isSafe = typeof value === 'number' || logfireApiConfig.scrubber.isSafeAttributeKey?.(key) === true
    const scrubbed = isSafe ? value : scrubOrFail(['attributes', key], value, notes)
    safeSetSpanAttribute(span, key, typeof scrubbed === 'string' || typeof scrubbed === 'number' ? scrubbed : JSON.stringify(scrubbed))
  }
}

/** The value is recorded apart from the variable's name, so the scrubber cannot connect the two. */
function isNameScrubbed(name: string): boolean {
  const { scrubber } = logfireApiConfig
  if (scrubber.isSafeAttributeKey?.('value') === true) {
    return false
  }
  try {
    const [scrubbed, notes] = scrubber.scrubValue(['attributes'], Object.fromEntries([[name, 'value']]))
    return notes.length > 0 || getOwn(scrubbed, name) !== 'value'
  } catch {
    return true
  }
}

function isScrubbed(serializedValue: string): boolean {
  const { scrubber } = logfireApiConfig
  if (scrubber.isSafeAttributeKey?.('value') === true) {
    return false
  }
  try {
    const [scrubbed, notes] = scrubber.scrubValue(['attributes', 'value'], serializedValue)
    if (notes.length > 0 || scrubbed === serializedValue) {
      return notes.length > 0
    }
    // A scrubbing callback can replace a value without leaving a note.
    return JSON.stringify(JSON.parse(scrubbed)) !== JSON.stringify(JSON.parse(serializedValue))
  } catch {
    return true
  }
}

function toComposedFromAttribute(reference: ComposedReference): Record<string, unknown> {
  return {
    name: reference.name,
    version: reference.version ?? null,
    label: reference.label ?? null,
    reason: reference.reason,
    error: reference.error ?? null,
  }
}

function serializedResolvedToReference(serialized: SerializedResolvedVariable): ResolvedReference {
  const reference: ResolvedReference = {
    name: serialized.name,
    reason: serialized.reason,
    value: serialized.value,
  }
  if (isLiteral(serialized)) {
    reference.literal = true
  }
  if (serialized.label !== undefined) {
    reference.label = serialized.label
  }
  if (serialized.version !== undefined) {
    reference.version = serialized.version
  }
  return reference
}

async function resolveMaybeFunction<T>(
  value: ResolveFunction<T> | T,
  targetingKey: string | undefined,
  attributes: Record<string, unknown>
): Promise<T> {
  if (typeof value === 'function') {
    return (value as ResolveFunction<T>)(targetingKey, attributes)
  }
  return value
}

async function resolveDefaultForVariable<T>(variable: Variable<T>, options: VariableGetOptions): Promise<T> {
  const attributes = getMergedAttributes(options.attributes)
  const targetingKey = options.targetingKey ?? getContextTargetingKey(variable.name) ?? getActiveTraceTargetingKey()
  return await resolveMaybeFunction(variable.defaultValue, targetingKey, attributes)
}

function toVariableRenderError(error: unknown, variableName: string): VariableRenderError {
  if (error instanceof VariableRenderError) {
    return error
  }
  return new VariableRenderError(`Failed to render variable '${variableName}': ${describeError(error)}`)
}

function inferCodec<T>(defaultValue: ResolveFunction<T> | T): VariableCodec<T> {
  if (typeof defaultValue === 'function') {
    throw new TypeError('Variables with function defaults require an explicit codec')
  }
  const schema = inferJsonSchema(defaultValue)
  return {
    jsonSchema: schema,
    parse(value: unknown): T {
      const schemaType = schema['type']
      if (schemaType === undefined) {
        return value as T
      }
      if (schemaType === 'array') {
        if (!Array.isArray(value)) {
          throw new TypeError('Expected array')
        }
        return value as T
      }
      if (schemaType === 'null') {
        if (value !== null) {
          throw new TypeError('Expected null')
        }
        return value as T
      }
      if (schemaType === 'boolean') {
        if (typeof value !== 'boolean') {
          throw new TypeError('Expected boolean')
        }
        return value as T
      }
      if (schemaType === 'number') {
        if (typeof value !== 'number') {
          throw new TypeError('Expected number')
        }
        return value as T
      }
      if (schemaType === 'string') {
        if (typeof value !== 'string') {
          throw new TypeError('Expected string')
        }
        return value as T
      }
      if (schemaType === 'object') {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw new TypeError('Expected object')
        }
        return value as T
      }
      throw new TypeError(`Expected ${formatUnknown(schemaType)}`)
    },
  }
}

function inferJsonSchema(value: unknown): JsonSchema {
  if (value === null) {
    return { type: 'null' }
  }
  if (Array.isArray(value)) {
    return { type: 'array' }
  }
  const type = typeof value
  if (type === 'boolean' || type === 'number' || type === 'string') {
    return { type }
  }
  if (type === 'object') {
    return { type: 'object' }
  }
  return {}
}

function serializeWithCodec<T>(codec: VariableCodec<T>, value: T): string {
  return codec.serialize?.(value) ?? JSON.stringify(value)
}

function staticExample<T>(variable: Variable<T>): string | null {
  const text = staticDefaultText(variable)
  if (text === undefined) {
    return serializeWithCodec(variable.codec, variable.defaultValue as T)
  }
  return text.literal ? null : text.value
}

function variableToConfig<T>(variable: Variable<T>): VariableConfig {
  const isFunctionDefault = typeof variable.defaultValue === 'function'
  return {
    description: variable.description ?? null,
    example: isFunctionDefault ? null : staticExample(variable),
    json_schema: variable.codec.jsonSchema ?? null,
    labels: {},
    name: variable.name,
    overrides: [],
    rollout: { labels: {} },
    template_inputs_schema: variable.templateInputsSchema ?? null,
    type_name: variable.codec.typeName ?? null,
  }
}

function resolveSerializedValue(
  config: VariablesConfig,
  name: string,
  targetingKey?: string,
  attributes?: Record<string, unknown>
): SerializedResolvedVariable {
  const variableConfig = getVariableConfig(config, name)
  if (variableConfig === undefined) {
    return new SerializedResolvedVariable({ name, reason: 'unrecognized_variable', value: undefined })
  }
  const resolved = resolveValue(variableConfig, targetingKey, attributes)
  return serializedResolvedFromValue(variableConfig, resolved)
}

function resolveSerializedValueForLabel(config: VariablesConfig, name: string, label: string): SerializedResolvedVariable {
  const variableConfig = getVariableConfig(config, name)
  if (variableConfig === undefined) {
    return new SerializedResolvedVariable({ name, reason: 'unrecognized_variable', value: undefined })
  }
  return resolveVariableConfigForLabel(variableConfig, label)
}

function resolveVariableConfigForLabel(config: VariableConfig, label: string): SerializedResolvedVariable {
  const labeled = getOwn(config.labels, label)
  if (labeled === undefined) {
    return new SerializedResolvedVariable({ name: config.name, reason: 'resolved', value: undefined })
  }
  const followed = followRef(config, labeled)
  return serializedResolvedFromValue(config, {
    label,
    serializedValue: followed.serializedValue,
    version: followed.version,
  })
}

// Kept outside `SerializedResolvedVariable`, which is public.
const configAliases = new WeakMap<SerializedResolvedVariable, readonly string[]>()

function serializedResolvedFromValue(
  { aliases, name }: VariableConfig,
  resolved: { label: string | undefined; serializedValue: string | undefined; version: number | undefined }
): SerializedResolvedVariable {
  const init: SerializedResolvedVariableInit = {
    name,
    reason: 'resolved',
    value: resolved.serializedValue,
  }
  if (resolved.label !== undefined) {
    init.label = resolved.label
  }
  if (resolved.version !== undefined) {
    init.version = resolved.version
  }
  const result = new SerializedResolvedVariable(init)
  if (Array.isArray(aliases)) {
    configAliases.set(result, aliases)
  }
  return result
}

function resolveValue(
  config: VariableConfig,
  targetingKey?: string,
  attributes?: Record<string, unknown>
): { label: string | undefined; serializedValue: string | undefined; version: number | undefined } {
  const selectedLabel = resolveLabel(config, targetingKey, attributes)
  if (selectedLabel !== undefined) {
    const labeled = getOwn(config.labels, selectedLabel)
    if (labeled !== undefined) {
      const followed = followRef(config, labeled)
      return { label: selectedLabel, serializedValue: followed.serializedValue, version: followed.version }
    }
  }
  return { label: undefined, serializedValue: undefined, version: undefined }
}

// The key is hashed for every variable that a value references, and hashing time grows with length.
const MAX_TARGETING_KEY_LENGTH = 4_096

function resolveLabel(config: VariableConfig, targetingKey?: string, attributes: Record<string, unknown> = {}): string | undefined {
  let rollout = config.rollout
  for (const override of config.overrides) {
    if (matchesAllConditions(override.conditions, attributes)) {
      rollout = override.rollout
      break
    }
  }
  return selectRolloutLabel(
    rollout,
    targetingKey === undefined ? undefined : `${config.name}:${targetingKey.slice(0, MAX_TARGETING_KEY_LENGTH)}`
  )
}

function selectRolloutLabel(rollout: Rollout, seed?: string): string | undefined {
  const entries = Object.entries(rollout.labels)
  if (entries.length === 0) {
    return undefined
  }
  const random = seed === undefined ? Math.random() : seededRandom(seed)
  let cumulative = 0
  for (const [label, weight] of entries) {
    cumulative += weight
    if (random < cumulative) {
      return label
    }
  }
  return undefined
}

function seededRandom(seed: string): number {
  const hash = murmurhash3x64128(seed).slice(0, 13)
  return Number.parseInt(hash, 16) / 0x10000000000000
}

function followRef(
  config: VariableConfig,
  labeled: LabelRef | LabeledValue,
  visited: Set<string> = new Set<string>()
): { serializedValue: string | undefined; version: number | undefined } {
  if (isLabeledValue(labeled)) {
    return { serializedValue: labeled.serialized_value, version: labeled.version }
  }
  if (labeled.ref === 'code_default') {
    return { serializedValue: undefined, version: undefined }
  }
  if (labeled.ref === 'latest') {
    return {
      serializedValue: config.latest_version?.serialized_value,
      version: config.latest_version?.version ?? labeled.version ?? undefined,
    }
  }
  if (visited.has(labeled.ref)) {
    return { serializedValue: undefined, version: labeled.version ?? undefined }
  }
  visited.add(labeled.ref)
  const next = getOwn(config.labels, labeled.ref)
  if (next === undefined) {
    return { serializedValue: undefined, version: labeled.version ?? undefined }
  }
  return followRef(config, next, visited)
}

function getVariableConfig(config: VariablesConfig, name: string): VariableConfig | undefined {
  // Own properties only: a variable named `constructor` or `valueOf` must not resolve to the
  // inherited member and be handed back as if it were a variable config.
  const direct = getOwn(config.variables, name)
  if (direct !== undefined) {
    return direct
  }
  for (const variableConfig of Object.values(config.variables)) {
    if (variableConfig.aliases?.includes(name) === true) {
      return variableConfig
    }
  }
  return undefined
}

function matchesAllConditions(conditions: Condition[], attributes: Record<string, unknown>): boolean {
  return conditions.every((condition) => matchesCondition(condition, attributes))
}

function matchesCondition(condition: Condition, attributes: Record<string, unknown>): boolean {
  switch (condition.kind) {
    case 'key-is-not-present':
      return !Object.hasOwn(attributes, condition.attribute)
    case 'key-is-present':
      return Object.hasOwn(attributes, condition.attribute)
    case 'value-does-not-equal':
      return attributes[condition.attribute] !== condition.value
    case 'value-does-not-match-regex': {
      const value = attributes[condition.attribute]
      return typeof value !== 'string' || (isPatternValue(value) && !matchesPattern(condition, value))
    }
    case 'value-equals':
      return attributes[condition.attribute] === condition.value
    case 'value-is-in':
      return condition.values.some((value) => value === attributes[condition.attribute])
    case 'value-is-not-in':
      return condition.values.every((value) => value !== attributes[condition.attribute])
    case 'value-matches-regex': {
      const value = attributes[condition.attribute]
      return typeof value === 'string' && isPatternValue(value) && matchesPattern(condition, value)
    }
    default:
      return assertNever(condition)
  }
}

// Conditions match short identifiers such as a plan or an email address. Matching time grows with length, and very fast
// for the patterns that only `RegExp` can match.

/**
 * A longer value fails both the positive and the negative condition, so it never selects an override.
 */
function isPatternValue(value: string): boolean {
  return value.length <= MAX_VALUE_LENGTH
}

const compiledPatterns = new WeakMap<object, { pattern: string; test: PatternTest }>()

function matchesPattern(condition: ValueDoesNotMatchRegex | ValueMatchesRegex, value: string): boolean {
  let compiled = compiledPatterns.get(condition)
  if (compiled?.pattern !== condition.pattern) {
    compiled = { pattern: condition.pattern, test: compilePattern(condition.pattern) }
    compiledPatterns.set(condition, compiled)
  }
  return compiled.test(value)
}

function normalizeVariablesConfig(data: unknown): VariablesConfig {
  if (!isRecord(data)) {
    throw new Error('Variables config must be an object')
  }
  const rawVariables = data['variables']
  if (!isRecord(rawVariables)) {
    throw new Error('Variables config requires a variables object')
  }
  // Accumulate in a Map and materialize with `Object.fromEntries`, which defines own keys. A
  // variable name is a valid identifier (`__proto__` included), so plain assignment would run
  // the inherited setter and drop the variable from every config read back out of the store.
  const variables = new Map<string, VariableConfig>()
  for (const [key, value] of Object.entries(rawVariables)) {
    const variableConfig = normalizeVariableConfig(value)
    if (variableConfig.name !== key) {
      throw new Error(`variables has invalid lookup key '${key}' for variable '${variableConfig.name}'`)
    }
    variables.set(key, variableConfig)
  }
  return { variables: Object.fromEntries(variables) }
}

function cloneVariablesConfig(config: VariablesConfig): VariablesConfig {
  return normalizeVariablesConfig(JSON.parse(JSON.stringify(config)))
}

function normalizeVariableConfig(data: unknown): VariableConfig {
  if (!isRecord(data)) {
    throw new Error('Variable config must be an object')
  }
  const name = expectString(data['name'], 'variable.name')
  validateVariableName(name)
  const labels = normalizeLabels(data['labels'] ?? {})
  validateLabelRefs(labels)
  const rollout = normalizeRollout(data['rollout'] ?? { labels: {} }, labels)
  const overrides = normalizeOverrides(data['overrides'] ?? [], labels)
  const latestVersion =
    data['latest_version'] === undefined || data['latest_version'] === null ? null : normalizeLatestVersion(data['latest_version'])
  const config: VariableConfig = {
    description: optionalString(data['description']),
    example: optionalString(data['example']),
    json_schema: isRecord(data['json_schema']) ? data['json_schema'] : null,
    labels,
    latest_version: latestVersion,
    name,
    overrides,
    rollout,
    template_inputs_schema: isRecord(data['template_inputs_schema']) ? data['template_inputs_schema'] : null,
    type_name: optionalString(data['type_name']),
  }
  const aliases = data['aliases']
  if (Array.isArray(aliases)) {
    config.aliases = aliases.map((alias) => {
      const normalizedAlias = expectString(alias, 'variable.alias')
      validateVariableName(normalizedAlias)
      return normalizedAlias
    })
  } else if (aliases === null) {
    config.aliases = null
  }
  return config
}

function normalizeLabels(data: unknown): Record<string, LabelRef | LabeledValue> {
  if (!isRecord(data)) {
    throw new Error('Variable labels must be an object')
  }
  // Same reason as the variables record: a dropped `__proto__` label is not merely missing, it
  // makes the rollout validator report it as "not present in labels" when it is.
  const labels = new Map<string, LabelRef | LabeledValue>()
  for (const [label, raw] of Object.entries(data)) {
    if (!isRecord(raw)) {
      throw new Error(`Label '${label}' must be an object`)
    }
    if (typeof raw['serialized_value'] === 'string' && typeof raw['version'] === 'number') {
      labels.set(label, { serialized_value: raw['serialized_value'], version: raw['version'] })
    } else if (typeof raw['ref'] === 'string') {
      labels.set(label, { ref: raw['ref'], version: typeof raw['version'] === 'number' ? raw['version'] : null })
    } else if (typeof raw['target_type'] === 'string') {
      labels.set(label, normalizeApiLabel(raw))
    } else {
      throw new Error(`Label '${label}' must contain serialized_value/version, ref, or target_type`)
    }
  }
  return Object.fromEntries(labels)
}

function validateLabelRefs(labels: Record<string, LabelRef | LabeledValue>): void {
  for (const [label, labeledValue] of Object.entries(labels)) {
    if (isLabeledValue(labeledValue) || labeledValue.ref === 'latest' || labeledValue.ref === 'code_default') {
      continue
    }
    if (!Object.hasOwn(labels, labeledValue.ref)) {
      throw new Error(`Label '${label}' has ref '${labeledValue.ref}' which is not present in labels`)
    }
  }
}

function normalizeApiLabel(raw: Record<string, unknown>): LabelRef | LabeledValue {
  const targetType = raw['target_type']
  if (targetType === 'version') {
    return {
      serialized_value: expectString(raw['serialized_value'], 'label.serialized_value'),
      version: expectNumber(raw['version'], 'label.version'),
    }
  }
  if (targetType === 'latest') {
    return { ref: 'latest' }
  }
  if (targetType === 'code_default') {
    return { ref: 'code_default' }
  }
  if (targetType === 'label') {
    return { ref: expectString(raw['target_label'], 'label.target_label') }
  }
  throw new Error(`Unknown label target_type '${formatUnknown(targetType)}'`)
}

function normalizeLatestVersion(data: unknown): LatestVersion {
  if (!isRecord(data)) {
    throw new Error('latest_version must be an object')
  }
  return {
    serialized_value: expectString(data['serialized_value'], 'latest_version.serialized_value'),
    version: expectNumber(data['version'], 'latest_version.version'),
  }
}

function normalizeRollout(data: unknown, labels: Record<string, LabelRef | LabeledValue>): Rollout {
  if (!isRecord(data) || !isRecord(data['labels'])) {
    throw new Error('Rollout requires a labels object')
  }
  const rolloutLabels = new Map<string, number>()
  let total = 0
  for (const [label, weight] of Object.entries(data['labels'])) {
    if (!Object.hasOwn(labels, label)) {
      throw new Error(`Label '${label}' present in rollout.labels is not present in labels`)
    }
    const normalizedWeight = expectNumber(weight, `rollout.labels.${label}`)
    if (normalizedWeight < 0) {
      throw new Error('Label proportions must not be negative')
    }
    total += normalizedWeight
    rolloutLabels.set(label, normalizedWeight)
  }
  if (total > 1.0 + 1e-9) {
    throw new Error('Label proportions must not sum to more than 1')
  }
  return { labels: Object.fromEntries(rolloutLabels) }
}

function normalizeOverrides(data: unknown, labels: Record<string, LabelRef | LabeledValue>): RolloutOverride[] {
  if (!Array.isArray(data)) {
    throw new Error('overrides must be an array')
  }
  return data.map((item) => {
    if (!isRecord(item) || !Array.isArray(item['conditions'])) {
      throw new Error('Each rollout override requires conditions')
    }
    return {
      conditions: item['conditions'].map(normalizeCondition),
      rollout: normalizeRollout(item['rollout'], labels),
    }
  })
}

function normalizeCondition(data: unknown): Condition {
  if (!isRecord(data)) {
    throw new Error('Condition must be an object')
  }
  const kind = data['kind']
  const attribute = expectString(data['attribute'], 'condition.attribute')
  if (kind === 'key-is-not-present' || kind === 'key-is-present') {
    return { attribute, kind }
  }
  if (kind === 'value-does-not-equal' || kind === 'value-equals') {
    return { attribute, kind, value: data['value'] }
  }
  if (kind === 'value-is-in' || kind === 'value-is-not-in') {
    if (!Array.isArray(data['values'])) {
      throw new Error('Condition values must be an array')
    }
    return { attribute, kind, values: data['values'] }
  }
  if (kind === 'value-does-not-match-regex' || kind === 'value-matches-regex') {
    return { attribute, kind, pattern: expectString(data['pattern'], 'condition.pattern') }
  }
  throw new Error(`Unknown condition kind '${formatUnknown(kind)}'`)
}

function normalizeVariableTypeConfig(data: unknown): VariableTypeConfig {
  if (!isRecord(data)) {
    throw new Error('Variable type config must be an object')
  }
  const jsonSchema = data['json_schema']
  if (!isRecord(jsonSchema)) {
    throw new Error('Variable type config requires json_schema')
  }
  return {
    description: optionalString(data['description']),
    json_schema: jsonSchema,
    name: expectString(data['name'], 'variable_type.name'),
    source_hint: optionalString(data['source_hint']),
  }
}

function configToApiBody(config: VariableConfig): Record<string, unknown> {
  const body: Record<string, unknown> = {
    aliases: config.aliases ?? undefined,
    description: config.description ?? null,
    example: config.example ?? undefined,
    json_schema: config.json_schema ?? null,
    name: config.name,
    overrides: config.overrides.map((override) => ({
      conditions: override.conditions,
      rollout: { labels: override.rollout.labels },
    })),
    rollout: { labels: config.rollout.labels },
    template_inputs_schema: config.template_inputs_schema ?? null,
  }
  if (Object.keys(config.labels).length > 0) {
    body['labels'] = Object.fromEntries(Object.entries(config.labels).map(([label, value]) => [label, labelToApiData(value)]))
  }
  return body
}

function labelToApiData(label: LabelRef | LabeledValue): Record<string, unknown> {
  if (isLabeledValue(label)) {
    return { serialized_value: label.serialized_value, target_type: 'version', version: label.version }
  }
  if (label.ref === 'latest') {
    return { target_type: 'latest' }
  }
  if (label.ref === 'code_default') {
    return { target_type: 'code_default' }
  }
  return { target_label: label.ref, target_type: 'label' }
}

function getMergedAttributes(attributes: Record<string, unknown> | undefined): Record<string, unknown> {
  // Merged in a Map: baggage and user attribute keys are arbitrary strings, and both plain
  // assignment and `Object.assign` run an inherited `__proto__` setter instead of keeping the
  // entry.
  const merged = new Map<string, unknown>()
  if (runtimeState.includeResourceAttributesInContext) {
    for (const [key, value] of Object.entries(runtimeState.resourceAttributes)) {
      merged.set(key, value)
    }
  }
  if (runtimeState.includeBaggageInContext) {
    const baggage = propagation.getActiveBaggage()
    if (baggage !== undefined) {
      for (const [key, entry] of baggage.getAllEntries()) {
        merged.set(key, entry.value)
      }
    }
  }
  for (const [key, value] of Object.entries(isAttributeRecord(attributes) ? attributes : toAttributeRecord(attributes))) {
    merged.set(key, value)
  }
  return Object.fromEntries(merged)
}

/** Conditions can use every key of a record. For another value, `Object.entries` throws or splits it into characters. */
function isAttributeRecord(attributes: unknown): attributes is Record<string, unknown> {
  return typeof attributes === 'object' && attributes !== null && !(attributes instanceof String) && !ArrayBuffer.isView(attributes)
}

function shouldInstrumentVariables(): boolean {
  return runtimeState.instrument
}

interface TargetingContextData {
  byVariable: Record<string, string>
  defaultKey: string | undefined
}

const TARGETING_CONTEXT_KEY = createContextKey('logfire.vars.targeting_context')
const OVERRIDE_CONTEXT_KEY = createContextKey('logfire.vars.override_context')
let fallbackTargetingContext: TargetingContextData = { byVariable: {}, defaultKey: undefined }
let fallbackOverrideContext: Record<string, unknown> = {}

function getTargetingContext(): TargetingContextData {
  const value = ContextAPI.active().getValue(TARGETING_CONTEXT_KEY)
  if (isTargetingContextData(value)) {
    return value
  }
  return fallbackTargetingContext
}

async function withTargetingContext<R>(data: TargetingContextData, callback: () => Promise<R> | R): Promise<R> {
  const active = ContextAPI.active().setValue(TARGETING_CONTEXT_KEY, data)
  const previous = fallbackTargetingContext
  fallbackTargetingContext = data
  try {
    return await ContextAPI.with(active, async () => await callback())
  } finally {
    fallbackTargetingContext = previous
  }
}

function getContextTargetingKey(variableName: string): string | undefined {
  const ctx = getTargetingContext()
  // Own properties only: `constructor` or `valueOf` would otherwise return the inherited member
  // as the targeting key and seed the rollout with garbage.
  return getOwn(ctx.byVariable, variableName) ?? ctx.defaultKey
}

function getOverrideContext(): Record<string, unknown> {
  const value = ContextAPI.active().getValue(OVERRIDE_CONTEXT_KEY)
  if (isRecord(value)) {
    return value
  }
  return fallbackOverrideContext
}

async function withOverrideContext<R>(data: Record<string, unknown>, callback: () => Promise<R> | R): Promise<R> {
  const active = ContextAPI.active().setValue(OVERRIDE_CONTEXT_KEY, data)
  const previous = fallbackOverrideContext
  fallbackOverrideContext = data
  try {
    return await ContextAPI.with(active, async () => await callback())
  } finally {
    fallbackOverrideContext = previous
  }
}

function getActiveTraceTargetingKey(): string | undefined {
  const span = TraceAPI.getSpan(ContextAPI.active())
  const traceId = span?.spanContext().traceId
  if (traceId === undefined || /^0+$/u.test(traceId)) {
    return undefined
  }
  return `trace_id:${traceId}`
}

function isTargetingContextData(value: unknown): value is TargetingContextData {
  return isRecord(value) && isRecord(value['byVariable'])
}

function validateVariableName(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
    throw new Error(`Invalid variable name '${name}'. Variable names must start with a letter or underscore.`)
  }
}

function isLocalVariablesOptions(options: VariablesConfigOptions): options is LocalVariablesOptions {
  return isRecord(options) && isRecord(options['config'])
}

function isLabeledValue(value: LabelRef | LabeledValue): value is LabeledValue {
  return 'serialized_value' in value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function expectString(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${name} must be a string`)
  }
  return value
}

function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value !== 'string') {
    throw new Error('Expected string or null')
  }
  return value
}

function normalizeDescriptionForComparison(value: string | null | undefined): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : value
}

function expectNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`)
  }
  return value
}

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

function shutdownProvider(provider: VariableProvider): void {
  Promise.resolve(provider.shutdown?.()).catch(ignoreBackgroundError)
}

function ignoreBackgroundError(): void {
  // Background variable refresh/shutdown failures are intentionally best-effort.
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    // Match the polling and debounce timers: the reconnect backoff grows to a
    // minute, and a pending one must not hold a Node process open after shutdown.
    const maybeTimer = timer as { unref?: () => void }
    if (typeof maybeTimer.unref === 'function') {
      maybeTimer.unref()
    }
  })
}

function toVariableWriteError(message: string, error: unknown): VariableWriteError {
  return new VariableWriteError(`${message}: ${error instanceof Error ? error.message : formatUnknown(error)}`)
}

function withoutKey<T>(record: Record<string, T>, keyToRemove: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== keyToRemove))
}

function dedupeByJson<T>(values: T[]): T[] {
  const deduped: T[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const key = JSON.stringify(value)
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(value)
    }
  }
  return deduped
}

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${formatUnknown(value)}`)
}

/**
 * Names an error for a warning or another error. An error from application code can carry the
 * rejected value (`new URL()` keeps its input, for example), which the span already records.
 */
function describeError(error: unknown): string {
  return isTemplateError(error) ? `${error.name}: ${error.message}` : errorName(error)
}

/** The messages of these errors never quote a value. */
function isTemplateError(error: unknown): error is Error {
  return error instanceof VariableCompositionError || error instanceof VariableRenderError || error instanceof TemplateEngineError
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : `a thrown ${typeof error}`
}

function formatUnknown(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'symbol') {
    return String(value)
  }
  if (value === null) {
    return 'null'
  }
  if (value === undefined) {
    return 'undefined'
  }
  try {
    return JSON.stringify(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}
