import { ExportResultCode } from '@opentelemetry/core'
import type { ReadableSpan, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import type { TraceConfig } from '@pydantic/otel-cf-workers'
import { instrument as baseInstrument, instrumentDO as baseInstrumentDO } from '@pydantic/otel-cf-workers'
import type { ScrubbingOptions } from 'logfire'
import {
  configureLogfireApi,
  debug,
  error,
  fatal,
  info,
  Level,
  log,
  logfireApiConfig,
  LogfireAttributeScrubber,
  NoopAttributeScrubber,
  notice,
  readInjectedRelease,
  reportError,
  resolveBaseUrl,
  resolveSendToLogfire,
  scrubSpanForExport,
  serializeAttributes,
  span,
  stampSpanDebugIds,
  startPendingSpan,
  startSpan,
  trace,
  ULIDGenerator,
  warning,
  withSettings,
  withTags,
} from 'logfire'

import { exportTailEventsToLogfire } from './exportTailEventsToLogfire'
import { USER_AGENT } from './userAgent'
import { LogfireCloudflareConsoleSpanExporter } from './LogfireCloudflareConsoleSpanExporter'
import { TailWorkerExporter } from './TailWorkerExporter'
export * from './exportTailEventsToLogfire'

type Env = unknown
type WorkerHandler = ExportedHandler
type DOClass<Env = unknown> = new (state: DurableObjectState, env: Env) => DurableObject | Rpc.DurableObjectBranded

type ConfigOptionsBase = Pick<
  TraceConfig,
  'environment' | 'fetch' | 'handlers' | 'instrumentation' | 'propagator' | 'sampling' | 'scope' | 'service'
>

export interface InProcessConfigOptions extends ConfigOptionsBase {
  /**
   * Additional span processors to add to the tracer provider.
   */
  additionalSpanProcessors?: SpanProcessor[]
  baseUrl?: string
  /**
   * Whether to log the spans to the console in addition to sending them to the Logfire API.
   */
  console?: boolean
  /**
   * Options for scrubbing sensitive data. Set to False to disable.
   */
  scrubbing?: false | ScrubbingOptions
}

export interface TailConfigOptions extends ConfigOptionsBase {
  /**
   * Options for scrubbing sensitive data before spans are handed to the tail worker. Set to False to disable.
   */
  scrubbing?: false | ScrubbingOptions
}

function envString(env: Env, key: string): string | undefined {
  if (typeof env !== 'object' || env === null) {
    return undefined
  }
  const value = (env as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

// Read when the config function runs, after the inject snippet at the top of the bundle set the release.
function withInjectedRelease(service: TraceConfig['service']): TraceConfig['service'] {
  const release = service.version === undefined ? readInjectedRelease() : undefined
  return release === undefined ? service : { ...service, version: release }
}

// The debug ID registry lives in this isolate's globalThis, so stamping must happen here rather than in a tail worker.
function stampDebugIds(spans: ReadableSpan[]): ReadableSpan[] {
  for (const span of spans) {
    stampSpanDebugIds(span)
  }
  return spans
}

function configureScrubbing(config: Pick<InProcessConfigOptions, 'scrubbing'>): void {
  if (config.scrubbing !== undefined) {
    configureLogfireApi({ scrubbing: config.scrubbing })
  }
}

// Logfire rejects every export that carries no token, so without one and without a custom
// endpoint there is nowhere the spans could land. Console output and additional processors still run.
const discardingExporter: SpanExporter = {
  export(_spans, resultCallback) {
    resultCallback({ code: ExportResultCode.SUCCESS })
  },
  async shutdown(): Promise<void> {
    return Promise.resolve()
  },
}

let warnedMissingToken = false

function exporterWithoutToken(): SpanExporter {
  if (!warnedMissingToken) {
    warnedMissingToken = true
    console.warn('No LOGFIRE_TOKEN set, not sending spans to Logfire')
  }
  return discardingExporter
}

function getInProcessConfig(config: InProcessConfigOptions): (env: Env) => TraceConfig {
  return (env: Env): TraceConfig => {
    const token = envString(env, 'LOGFIRE_TOKEN')?.trim() ?? ''
    const envDeploymentEnvironment = envString(env, 'LOGFIRE_ENVIRONMENT')
    const passedBaseUrl = config.baseUrl?.trim()
    const customBaseUrl = passedBaseUrl !== undefined && passedBaseUrl !== '' ? passedBaseUrl : envString(env, 'LOGFIRE_BASE_URL')

    const baseUrl = resolveBaseUrl({ LOGFIRE_BASE_URL: envString(env, 'LOGFIRE_BASE_URL') }, config.baseUrl, token)
    const resolvedEnvironment = config.environment ?? envDeploymentEnvironment

    const additionalSpanProcessors = [...(config.additionalSpanProcessors ?? [])]

    if (config.console === true) {
      additionalSpanProcessors.push(new SimpleSpanProcessor(new LogfireCloudflareConsoleSpanExporter()))
    }

    return {
      ...config,
      additionalSpanProcessors,
      exporter:
        token === '' && customBaseUrl === undefined
          ? exporterWithoutToken()
          : {
              headers: { Authorization: token },
              url: `${baseUrl}/v1/traces`,
              userAgent: USER_AGENT,
            },
      idGenerator: new ULIDGenerator(),
      postProcessor: (spans: ReadableSpan[]) => postProcessAttributes(stampDebugIds(spans)),
      service: withInjectedRelease(config.service),
      ...(resolvedEnvironment !== undefined ? { environment: resolvedEnvironment } : {}),
    } satisfies TraceConfig
  }
}

export function getTailConfig(config: TailConfigOptions): (env: Env) => TraceConfig {
  configureScrubbing(config)
  return (_env: Env): TraceConfig => {
    return {
      ...config,
      exporter: new TailWorkerExporter(),
      idGenerator: new ULIDGenerator(),
      postProcessor: stampDebugIds,
      service: withInjectedRelease(config.service),
    }
  }
}

export function instrumentInProcess<T>(handler: T, config: InProcessConfigOptions): T {
  configureScrubbing(config)
  return baseInstrument(handler as WorkerHandler, getInProcessConfig(config)) as T
}

// `Env` cannot be inferred from `T`, so its default must accept a class typed with any env.
export function instrumentDO<Env = never, T extends DOClass<Env> = DOClass<Env>>(doClass: T, config: InProcessConfigOptions): T {
  configureScrubbing(config)
  return baseInstrumentDO(doClass, getInProcessConfig(config)) as T
}

export function instrumentTail<T>(handler: T, config: TailConfigOptions): T {
  return baseInstrument(handler as WorkerHandler, getTailConfig(config)) as T
}

/**
 * Alias for `instrumentInProcess` to maintain compatibility with previous versions.
 */
export const instrument: typeof instrumentInProcess = instrumentInProcess

function postProcessAttributes(spans: ReadableSpan[]) {
  for (const span of spans) {
    for (const attrKey of Object.keys(span.attributes)) {
      const attrVal = span.attributes[attrKey] as unknown
      if (attrVal === undefined || attrVal === null) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete span.attributes[attrKey]
      }
    }
    // `serializeAttributes` scrubs only spans the logfire API did not create; the API scrubbed the
    // others at creation and records what it scrubbed for the export pass below.
    const createdByLogfireApi = 'logfire.span_type' in span.attributes
    // Applied key by key with own-property writes: `Object.assign` runs the inherited `__proto__`
    // setter, which would discard that attribute right after the serializer preserved it.
    const serialized = serializeAttributes(span.attributes)
    for (const [key, value] of Object.entries(serialized)) {
      Object.defineProperty(span.attributes, key, { configurable: true, enumerable: true, value, writable: true })
    }
    // Covers attributes set after creation, events, and links without scrubbing a value twice.
    scrubSpanForExport(span, createdByLogfireApi ? {} : { alreadyScrubbed: serialized })
  }
  return spans
}

const defaultExport: {
  exportTailEventsToLogfire: typeof exportTailEventsToLogfire
  Level: typeof Level
  LogfireAttributeScrubber: typeof LogfireAttributeScrubber
  NoopAttributeScrubber: typeof NoopAttributeScrubber
  ULIDGenerator: typeof ULIDGenerator
  configureLogfireApi: typeof configureLogfireApi
  debug: typeof debug
  error: typeof error
  fatal: typeof fatal
  getTailConfig: typeof getTailConfig
  info: typeof info
  instrument: typeof instrument
  instrumentDO: typeof instrumentDO
  instrumentInProcess: typeof instrumentInProcess
  instrumentTail: typeof instrumentTail
  log: typeof log
  logfireApiConfig: typeof logfireApiConfig
  notice: typeof notice
  reportError: typeof reportError
  resolveBaseUrl: typeof resolveBaseUrl
  resolveSendToLogfire: typeof resolveSendToLogfire
  serializeAttributes: typeof serializeAttributes
  span: typeof span
  startPendingSpan: typeof startPendingSpan
  startSpan: typeof startSpan
  trace: typeof trace
  warning: typeof warning
  withSettings: typeof withSettings
  withTags: typeof withTags
} = {
  exportTailEventsToLogfire,
  configureLogfireApi,
  debug,
  error,
  fatal,
  getTailConfig,
  info,
  instrument,
  instrumentDO,
  instrumentInProcess,
  instrumentTail,
  // Re-export all from logfire
  Level,
  log,
  logfireApiConfig,
  LogfireAttributeScrubber,
  NoopAttributeScrubber,
  notice,
  reportError,
  resolveBaseUrl,
  resolveSendToLogfire,
  serializeAttributes,
  span,
  startPendingSpan,
  startSpan,
  trace,
  ULIDGenerator,
  warning,
  withSettings,
  withTags,
}

export default defaultExport
