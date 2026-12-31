import type { Context, Tracer, TracerProvider } from '@opentelemetry/api'
import { context as ContextAPI, trace as TraceAPI } from '@opentelemetry/api'

import type { BaseScrubber, ScrubCallback } from './AttributeScrubber'
import type { LogFireLevel, MinLevel } from './levels'
import { LogfireAttributeScrubber, NoopAttributeScrubber } from './AttributeScrubber'
import { DEFAULT_OTEL_SCOPE } from './constants'
import { Level, resolveMinLevel } from './levels'
import { resolveLogfireBaseUrl } from './tokenBaseUrl'

export * from './AttributeScrubber'
export { Level }
export type { LevelName, LogFireLevel, MinLevel } from './levels'
export { serializeAttributes } from './serializeAttributes'
export type { RegionData } from './tokenBaseUrl'

export interface ScrubbingOptions {
  callback?: ScrubCallback
  extraPatterns?: string[]
  /**
   * Top-level attribute keys prefixed with one of these strings, such as `app.checkout.`, are
   * exempt from scrubbing like `safeKeys`. Include the trailing separator, so `app.checkout.` does
   * not also match `app.checkout_token`.
   */
  safeKeyPrefixes?: string[]
  /**
   * Exact top-level attribute keys, such as `app.checkout.step`, whose key and value are never
   * scrubbed. Use them for attributes your application sets from code-defined values. Applies to
   * span, span event, span link, and log record attributes, and to message template fields.
   */
  safeKeys?: string[]
}

export interface BaggageOptions {
  /**
   * Active OpenTelemetry baggage keys to copy to Logfire spans/logs.
   *
   * Keys are emitted as attributes prefixed with `baggage.`.
   * Defaults to [].
   */
  spanAttributes?: readonly string[]
}

export type JsonSchemaMode = 'rich' | 'basic' | false

export interface LogfireApiConfigOptions {
  baggage?: BaggageOptions
  /**
   * Whether to compute fingerprints for errors reported via reportError().
   * Fingerprints enable error grouping in the Logfire backend.
   * Defaults to true for Node.js, false for browser (minified code produces unstable fingerprints).
   */
  errorFingerprinting?: boolean
  /**
   * Controls JSON schema metadata for serialized object/array attributes.
   *
   * - 'rich' infers bounded nested schema metadata.
   * - 'basic' preserves the legacy broad top-level object/array schema metadata.
   * - false omits logfire.json_schema metadata.
   *
   * This does not change how attribute values are serialized.
   * Defaults to 'rich'.
   */
  jsonSchema?: JsonSchemaMode
  minLevel?: MinLevel | null
  otelScope?: string
  /**
   * Options for scrubbing sensitive data. Set to False to disable.
   */
  scrubbing?: false | ScrubbingOptions
}

export interface ResolvedBaggageOptions {
  spanAttributes: readonly string[]
}

export type SendToLogfire = 'if-token-present' | boolean | undefined

export type Env = Record<string, string | undefined>

export interface LogOptions {
  level?: LogFireLevel
  log?: true
  tags?: string[]
}

export interface LogfireApiConfig {
  baggage: ResolvedBaggageOptions
  context: Context
  enableErrorFingerprinting: boolean
  jsonSchema: JsonSchemaMode
  minLevel: LogFireLevel | undefined
  /**
   * Called with the original error value after every `reportError()` call, whether or not the span
   * was sampled or filtered. Runtime packages use it to react to explicitly reported errors.
   */
  onReportError: ((error: unknown) => void) | undefined
  otelScope: string
  scrubber: BaseScrubber
  tracer: Tracer
  /**
   * The provider behind `tracer`, for spans on another scope, such as evals. Runtime packages set it
   * when the global provider can belong to the application. Unset means the global provider.
   */
  tracerProvider?: TracerProvider | undefined
}

// A process can load this module more than once, for example as ESM and as CommonJS. The copies share the
// tracer provider through OpenTelemetry, so a copy that nobody configured also uses the scrubber of the
// configured one. A configured copy keeps its own.
const SHARED_SCRUBBER_KEY = Symbol.for('logfire.scrubber')
const moduleCopies = globalThis as { [SHARED_SCRUBBER_KEY]?: { current?: BaseScrubber } }
moduleCopies[SHARED_SCRUBBER_KEY] ??= {}
const sharedScrubber = moduleCopies[SHARED_SCRUBBER_KEY]
const defaultScrubber = new LogfireAttributeScrubber()
let configuredScrubber: BaseScrubber | undefined

const DEFAULT_LOGFIRE_API_CONFIG: LogfireApiConfig = {
  baggage: {
    spanAttributes: [],
  },
  get context() {
    return ContextAPI.active()
  },
  enableErrorFingerprinting: true,
  jsonSchema: 'rich',
  minLevel: undefined,
  onReportError: undefined,
  otelScope: DEFAULT_OTEL_SCOPE,
  get scrubber() {
    return configuredScrubber ?? sharedScrubber.current ?? defaultScrubber
  },
  set scrubber(scrubber) {
    configuredScrubber = scrubber
    sharedScrubber.current = scrubber
  },
  tracer: TraceAPI.getTracer(DEFAULT_OTEL_SCOPE),
}

export const logfireApiConfig: LogfireApiConfig = DEFAULT_LOGFIRE_API_CONFIG

export function configureLogfireApi(config: LogfireApiConfigOptions): void {
  if (config.baggage !== undefined) {
    logfireApiConfig.baggage = {
      spanAttributes: [...(config.baggage.spanAttributes ?? [])],
    }
  }

  if (config.errorFingerprinting !== undefined) {
    logfireApiConfig.enableErrorFingerprinting = config.errorFingerprinting
  }

  if (config.jsonSchema !== undefined) {
    logfireApiConfig.jsonSchema = config.jsonSchema
  }

  if (config.minLevel !== undefined) {
    logfireApiConfig.minLevel = config.minLevel === null ? undefined : resolveMinLevel(config.minLevel)
  }

  if (config.scrubbing === undefined) {
    // Not shared: the settings of another copy stay in use for the copies that nobody configured.
    configuredScrubber ??= defaultScrubber
  } else {
    logfireApiConfig.scrubber = resolveScrubber(config.scrubbing)
  }

  if (config.otelScope !== undefined) {
    logfireApiConfig.otelScope = config.otelScope
    logfireApiConfig.tracer = TraceAPI.getTracer(config.otelScope)
  }
}

function resolveScrubber(scrubbing: LogfireApiConfigOptions['scrubbing']) {
  if (scrubbing !== undefined) {
    if (scrubbing === false) {
      return new NoopAttributeScrubber()
    } else {
      return new LogfireAttributeScrubber(scrubbing.extraPatterns, scrubbing.callback, scrubbing.safeKeys, scrubbing.safeKeyPrefixes)
    }
  } else {
    return new LogfireAttributeScrubber()
  }
}

export function resolveSendToLogfire(env: Env, option: SendToLogfire, token: string | undefined): boolean {
  const configured = option ?? env['LOGFIRE_SEND_TO_LOGFIRE'] ?? 'if-token-present'
  // The env var arrives as a string, so normalize once before matching: every
  // documented value has to be recognised the same way, and `Boolean('false')`
  // is true, so truthiness alone cannot be the only test.
  const sendToLogfireConfig = typeof configured === 'string' ? configured.trim().toLowerCase() : configured

  if (sendToLogfireConfig === 'if-token-present' || sendToLogfireConfig === '') {
    return token !== undefined && token !== ''
  }
  // Match the spellings the Python SDK accepts for boolean settings, so
  // LOGFIRE_SEND_TO_LOGFIRE=0 disables sending instead of enabling it via
  // string truthiness.
  if (sendToLogfireConfig === 'false' || sendToLogfireConfig === 'f' || sendToLogfireConfig === '0') {
    return false
  }
  if (sendToLogfireConfig === 'true' || sendToLogfireConfig === 't' || sendToLogfireConfig === '1') {
    return true
  }
  if (typeof sendToLogfireConfig === 'boolean') {
    return sendToLogfireConfig
  }
  // Any other unrecognised string is a typo. `Boolean('yes')` is true, so guessing here turns
  // sending ON for a value the user may have meant as off. Python raises instead.
  throw new Error(`Expected LOGFIRE_SEND_TO_LOGFIRE to be a boolean or 'if-token-present', got ${JSON.stringify(configured)}`)
}

export function resolveBaseUrl(env: Env, passedUrl: string | undefined, token: string): string {
  return resolveLogfireBaseUrl(env, passedUrl, token)
}
