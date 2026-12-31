import type { Attributes, ContextManager, TracerProvider } from '@opentelemetry/api'
import type { InstrumentationConfigMap as WebAutoInstrumentationConfigMap } from '@opentelemetry/auto-instrumentations-web'
import { getWebAutoInstrumentations } from '@opentelemetry/auto-instrumentations-web'
import { diag, DiagConsoleLogger, DiagLogLevel, ProxyTracerProvider } from '@opentelemetry/api'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import type { Instrumentation } from '@opentelemetry/instrumentation'
import { registerInstrumentations } from '@opentelemetry/instrumentation'
import { resourceFromAttributes } from '@opentelemetry/resources'
import type { BatchSpanProcessorBrowserConfig, ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-web'
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler, WebTracerProvider } from '@opentelemetry/sdk-trace-web'
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  ATTR_TELEMETRY_SDK_LANGUAGE,
  ATTR_TELEMETRY_SDK_NAME,
  ATTR_TELEMETRY_SDK_VERSION,
  ATTR_USER_AGENT_ORIGINAL,
  TELEMETRY_SDK_LANGUAGE_VALUE_WEBJS,
} from '@opentelemetry/semantic-conventions'
import {
  ATTR_BROWSER_BRANDS,
  ATTR_BROWSER_LANGUAGE,
  ATTR_BROWSER_MOBILE,
  ATTR_BROWSER_PLATFORM,
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
} from '@opentelemetry/semantic-conventions/incubating'
import type { BaggageOptions, JsonSchemaMode, LogfireApiConfigOptions, MinLevel, SamplingOptions, ScrubbingOptions } from 'logfire'
import {
  configureLogfireApi,
  DebugIdSpanProcessor,
  debug,
  error,
  fatal,
  info,
  instrument,
  Level,
  log,
  logfireApiConfig,
  LogfireAttributeScrubber,
  isSdkInternalError,
  markSdkInternalError,
  NoopAttributeScrubber,
  notice,
  readInjectedRelease,
  reportError,
  resolveBaseUrl,
  resolveSendToLogfire,
  serializeAttributes,
  span,
  startPendingSpan,
  startSpan,
  TailSamplingProcessor,
  trace,
  ULIDGenerator,
  warning,
  withSettings,
  withTags,
} from 'logfire'

import { BrowserSessionSpanProcessor } from './BrowserSessionSpanProcessor'
import { BrowserUrlSpanProcessor } from './BrowserUrlSpanProcessor'
import { clearConfiguredBrowserSession, configureBrowserSession, getBrowserSessionId } from './browserSession'
import type { RUMOptions } from './browserSession'
import type { BrowserMetricsOptions, BrowserWebVitalsMetricOptions } from './browserMetrics'
import { startBrowserLongAnimationFrames } from './longAnimationFrames'
import type { BrowserLongAnimationFramesOptions } from './longAnimationFrames'
import { BrowserSessionReplayState, snapshotErrorForReplay, markReplayWithdrawal, startBrowserSessionReplay } from './sessionReplay'
import type { BrowserSessionReplayControl, BrowserSessionReplayOptions, BrowserSessionReplayStopOptions } from './sessionReplay'
import { startRouteHandoffs } from './routeHandoffs'
import { observeDocumentPage, observeNavigatedPages, startBrowserWebVitals } from './webVitals'
import type { BrowserWebVitalsOptions } from './webVitals'
import { DEFAULT_EXPORT_CONCURRENCY_LIMIT, DocumentHideChunkingExporter } from './DocumentHideChunkingExporter'
import { RecoveringSpanExporter, resolveTracePersistence } from './RecoveringSpanExporter'
import type { BrowserTracePersistenceOptions } from './RecoveringSpanExporter'
import { keepFailedTraces } from './errorsProfile'
import type { FrontendProfile } from './errorsProfile'
import { installGlobalErrorCapture, ReportedErrors } from './globalErrors'
import { installDocumentHideFlush } from './documentHideFlush'
import type { GetUrlTemplate } from './LogfireSpanProcessor'
import { HttpSpanNameProcessor, InteractionSpanNameProcessor, LogfireSpanProcessor } from './LogfireSpanProcessor'
import {
  activateProviderGeneration,
  assertProviderLifecycleAvailable,
  beginProviderCleanup,
  createProviderGate,
  forceFlushActiveProvider,
  getStableBrowserTracer,
  initializeProviderLifecycleGlobals,
  settleProviderCleanup,
} from './providerLifecycle'
import { PerBatchExporter } from './PerBatchExporter'
import { claimPage, createTelemetryOwner } from './telemetryOwner'
import type { TelemetryDestination } from './telemetryOwner'
import { callHeaderCallback } from './headerCallbacks'
import { TraceHeaderLookups } from './TraceHeaderLookups'
import { assertBrowserReplayUrl, createTelemetryUrlPatterns, isBrowserReplayUrlValid, resolveEndpointUrl } from './telemetryUrls'
import {
  collapseUserInteractionSpans,
  createUserInteractionInstrumentation,
  endPendingInteractionSpans,
  keepApplicationSpanNames,
  USER_INTERACTION_INSTRUMENTATION,
} from './userInteraction'
import { startBrowserFrustration } from './browserFrustration'
import { resolveBrowserFrustrationOptions } from './interactionFrustration'
export type { BrowserFrustrationOptions } from './interactionFrustration'
export { DiagLogLevel } from '@opentelemetry/api'
export * from 'logfire'
export { getBrowserSessionId } from './browserSession'
export type {
  BrowserSessionAttributes,
  BrowserSessionAttributesInput,
  BrowserSessionAttributeValue,
  BrowserSessionOptions,
  BrowserSessionUrlAttributes,
  BrowserUser,
  RUMOptions,
} from './browserSession'
export type { BrowserMetricsOptions, BrowserWebVitalsMetricOptions } from './browserMetrics'
export type { FrontendProfile } from './errorsProfile'
export type { GetUrlTemplate } from './LogfireSpanProcessor'
export type { BrowserLongAnimationFramesOptions } from './longAnimationFrames'
export type { BrowserSessionReplayOptions, BrowserSessionReplayStopOptions } from './sessionReplay'
export type { BrowserWebVitalsOptions } from './webVitals'
export type { BrowserTracePersistenceOptions } from './RecoveringSpanExporter'

type TraceExporterConfig = NonNullable<typeof OTLPTraceExporter extends new (config: infer T) => unknown ? T : never>
export type BrowserInstrumentationInput = Instrumentation | Instrumentation[] | (() => Instrumentation | Instrumentation[])
export type AutoInstrumentationsConfig = WebAutoInstrumentationConfigMap & { enabled?: boolean }

export interface BrowserBatchSpanProcessorConfig extends BatchSpanProcessorBrowserConfig {
  /**
   * Estimated size, in bytes, of the request that carries the newest spans when the document
   * hides or `forceFlush()` runs. Defaults to 12 000. The flush sends that request first, so it is
   * the one most likely to outlive a navigation, and the rest of the batch follows in a second
   * request.
   */
  documentHideKeepaliveBytes?: number
}

export interface BrowserResourceTimingOptions {
  /** Resource timing detail. Defaults to `summary` when configured. */
  detail?: 'summary' | 'full'
}

export interface BrowserSessionReplayHandle {
  readonly mode: 'full' | 'buffer' | 'off'
  readonly recording: boolean
  flush(): Promise<void>
  /**
   * Load and start replay configured with `autoStart: false`, for example once the user consents.
   * Calling it again, after an automatic start, or after `stop()` changes nothing.
   */
  start(): Promise<void>
  /**
   * Stop replay for this configuration; tracing continues. Replay does not restart. Pass
   * `{ discard: true }` when consent is withdrawn, so buffered events are dropped instead of
   * uploaded.
   */
  stop(options?: BrowserSessionReplayStopOptions): Promise<void>
}

export interface BrowserConfigureHandle {
  (): Promise<void>
  readonly sessionReplay?: BrowserSessionReplayHandle
}

export interface LogfireConfigOptions {
  /**
   * The configuration of the batch span processor.
   */
  batchSpanProcessorConfig?: BrowserBatchSpanProcessorConfig
  /**
   * Active OpenTelemetry baggage keys to copy to Logfire manual spans/logs as span attributes.
   */
  baggage?: BaggageOptions
  /**
   * Report uncaught errors and unhandled promise rejections through `reportError()`. Defaults to
   * true. An error object that the application already reported, for example before rethrowing it,
   * is not reported again.
   */
  captureGlobalErrors?: boolean
  /**
   * Whether to log the spans to the console in addition to sending them to the Logfire API.
   */
  console?: boolean
  /**
   * Pass a context manager (e.g. ZoneContextManager) to use.
   */
  contextManager?: ContextManager

  /**
   * Defines the available internal logging levels for the diagnostic logger.
   */
  diagLogLevel?: DiagLogLevel

  /**
   * The environment this service is running in, e.g. `staging` or `prod`. Sets the deployment.environment.name resource attribute. Useful for filtering within projects in the Logfire UI.
   * Defaults to the `LOGFIRE_ENVIRONMENT` environment variable.
   */
  environment?: string
  /**
   * Whether to compute fingerprints for errors reported via reportError().
   * Defaults to false for browser since minified code produces unstable fingerprints.
   */
  errorFingerprinting?: boolean
  /**
   * Returns a low-cardinality template for a fetch or XHR request URL, such as `/projects/{id}`.
   * A returned template is appended to the request span name and set as `url.template`. Without
   * one, the span name is the method only, as the OpenTelemetry HTTP conventions require. The
   * concrete path is always in the span message. Build the template from the origin and path
   * only: `configureFrontend()` removes the query and fragment before the callback runs.
   */
  getUrlTemplate?: GetUrlTemplate
  /**
   * Controls JSON schema metadata for serialized object/array attributes.
   *
   * Defaults to 'rich'. Use 'basic' for legacy broad schemas, or false to omit schema metadata.
   */
  jsonSchema?: JsonSchemaMode
  /**
   * Register OpenTelemetry browser auto-instrumentations after the Logfire browser provider and
   * session span processor are ready, before `configure()` returns. Disabled by default. Pass an
   * object to configure `getWebAutoInstrumentations()`.
   */
  autoInstrumentations?: boolean | AutoInstrumentationsConfig
  /**
   * The instrumentations to register. Pass factories when construction should
   * happen after the Logfire browser provider is registered.
   */
  instrumentations?: BrowserInstrumentationInput[]
  /**
   * Minimum Logfire level to emit for manual log-like spans.
   *
   * Accepts lowercase level names (trace, debug, info, notice, warning, error, fatal)
   * or numeric values from `logfire.Level`. Set to null to disable a previously configured minimum.
   */
  minLevel?: MinLevel | null
  /**
   * Browser OpenTelemetry metrics transport options. Metrics are disabled
   * unless this is configured.
   */
  metrics?: false | BrowserMetricsOptions
  /**
   * Sampling options for controlling which traces are exported.
   * `head` sets a probabilistic sample rate (0.0-1.0) at trace creation time.
   * `tail` provides a callback evaluated on every span to decide whether to keep the trace.
   *
   * Note: Tail sampling buffers all spans in a trace in memory until either a span meets the
   * sampling criteria or the root span ends. In long-lived browser sessions, this can lead to
   * significant memory usage. Consider using head sampling alone for long-running traces, or
   * ensure tail callbacks accept traces quickly (e.g., on the first error-level span).
   */
  sampling?: SamplingOptions
  /**
   * Advanced OpenTelemetry span processors to register with the browser tracer provider.
   *
   * Processors are registered before Logfire's built-in exporting processor.
   */
  spanProcessors?: SpanProcessor[]
  /**
   * Browser real-user monitoring options. RUM capture is opt-in.
   */
  rum?: RUMOptions
  /**
   * Controls document-load resource timing detail when auto-instrumentations
   * are enabled. Summary mode omits network and DOM timing events.
   */
  resourceTiming?: BrowserResourceTimingOptions
  /**
   * Browser session replay options (Beta). Replay is disabled unless this is
   * configured.
   */
  sessionReplay?: false | BrowserSessionReplayOptions
  /**
   * Options for scrubbing sensitive data. Set to False to disable.
   */
  scrubbing?: false | ScrubbingOptions
  /**
   * Additional OpenTelemetry resource attributes for the entity producing telemetry.
   *
   * Use this for stable application or browser-session metadata, not per-request or sensitive user data.
   */
  resourceAttributes?: Attributes

  /**
   * Name of this service.
   */
  serviceName?: string

  /**
   * Version of this service. Source map resolution needs a real per-build value, such as the commit SHA or release tag.
   *
   * Defaults to the release identifier that `logfire sourcemap inject` stamped into the loaded bundle, then to `0.0.1`.
   * The `0.0.1` fallback is deprecated and is removed in the next major version.
   */
  serviceVersion?: string

  /**
   * configures the trace exporter.
   */
  traceExporterConfig?: TraceExporterConfig

  /**
   * Retain unacknowledged, scrubbed trace requests in sessionStorage for recovery by the next
   * same-origin document. Disabled by default. Set true to opt in to possible duplicate delivery.
   * Bounded to 2 MiB and five minutes. Requires Web Crypto, Web Locks, and sessionStorage.
   * Pass { key } instead when a proxy's destination depends on cookies or other state outside
   * request headers.
   */
  tracePersistence?: boolean | BrowserTracePersistenceOptions

  /**
   * Any additional HTTP headers to be sent with the trace exporter requests.
   * This is useful for authentication or other custom headers. The SDK calls the function without
   * tracing. A request that it starts after an `await` is traced, so ignore the URL of that request
   * in the fetch and XHR instrumentations.
   */
  traceExporterHeaders?: () => Record<string, string>

  /**
   * Browser-safe trace exporter URL, either direct Logfire ingest with a
   * restricted frontend application token or an application-owned proxy.
   */
  traceUrl: string
}

export type FrontendSessionReplayOptions = Omit<BrowserSessionReplayOptions, 'headers' | 'replayUrl' | 'token'> & {
  /** Optional restricted frontend application for replay uploads in another Logfire deployment. */
  destination?: { baseUrl: string; token: string }
}

export interface FrontendConfigOptions extends Omit<
  LogfireConfigOptions,
  'traceUrl' | 'traceExporterHeaders' | 'traceExporterConfig' | 'metrics' | 'sessionReplay' | 'serviceName' | 'environment'
> {
  /** Logfire deployment origin, such as `https://logfire-us.pydantic.dev`. */
  baseUrl: string
  /** Restricted public token created for this frontend application. */
  token: string
  /** Auto-instrumentation is enabled by default. Pass false to disable it. */
  autoInstrumentations?: boolean | AutoInstrumentationsConfig
  /**
   * `errors` sets defaults for an application that wants errors and the replays around them rather
   * than performance data. It exports only traces that contain an error-level span, an error
   * status, or an HTTP 5xx response; turns off Web Vitals, their metrics, and document-load spans;
   * and records replay only for sessions with an error (`sessionSampleRate: 0`). Options passed
   * explicitly take precedence.
   */
  profile?: FrontendProfile
  /** Web Vitals and their metrics are enabled by default. Nested options preserve these defaults. */
  rum?: RUMOptions
  /** Metric reader and exporter tuning. The frontend application owns the transport. */
  metrics?: Omit<BrowserMetricsOptions, 'metricUrl' | 'metricExporterHeaders'>
  /** Additional trace exporter options. The frontend application owns the transport. */
  traceExporterConfig?: Omit<TraceExporterConfig, 'url' | 'headers'>
  /**
   * Include query strings and fragments in standard URL attributes, errors, and status messages.
   * Defaults to false. Enabling this can capture sensitive tokens in page and request URLs.
   * RUM page attributes and replay URLs have their own capture options.
   */
  captureUrlQueryAndFragment?: boolean
  /** Optional session replay integration. Disabled by default. */
  sessionReplay?: false | FrontendSessionReplayOptions
}

/**
 * Configure a Logfire frontend application with auto-instrumentation and Web Vitals metrics enabled.
 *
 * The frontend application owns its service identity. Traces and metrics use its
 * deployment URL and restricted public token. Replay uses the same destination
 * unless sessionReplay.destination selects another frontend application.
 * Session replay remains lazy-loaded when enabled.
 */
export function configureFrontend(options: FrontendConfigOptions): BrowserConfigureHandle {
  if (options.token.length === 0) {
    throw markSdkInternalError(new Error('logfire-browser: frontend application token must not be empty'))
  }

  const frontendOrigin = (url: string, label: string): URL => {
    let origin: URL
    try {
      origin = new URL(url)
    } catch (error) {
      throw markSdkInternalError(new Error(`logfire-browser: ${label} must be an HTTP(S) origin`, { cause: error }))
    }
    if (
      (origin.protocol !== 'https:' && origin.protocol !== 'http:') ||
      origin.username !== '' ||
      origin.password !== '' ||
      origin.pathname !== '/' ||
      origin.search !== '' ||
      origin.hash !== ''
    ) {
      throw markSdkInternalError(new Error(`logfire-browser: ${label} must be an HTTP(S) origin`))
    }
    return origin
  }

  const baseUrl = frontendOrigin(options.baseUrl, 'frontend application baseUrl')
  // Copied, because the final upload runs after the application may have changed the options object
  // for its next account.
  const { token } = options
  const headers = frontendAuthorization(token)
  const endpoint = (path: string) => new URL(path, baseUrl).toString()
  const {
    baseUrl: _baseUrl,
    token: _token,
    serviceName: _serviceName,
    environment: _environment,
    sessionReplay,
    captureUrlQueryAndFragment,
    profile,
    metrics: _metrics,
    ...captureOptions
  } = options as FrontendConfigOptions & Pick<LogfireConfigOptions, 'serviceName' | 'environment'>
  const errorsProfile = profile === 'errors'
  const webVitals = options.rum?.webVitals ?? (errorsProfile ? false : undefined)
  let replay: BrowserSessionReplayOptions | undefined
  if (sessionReplay !== undefined && sessionReplay !== false) {
    const { destination, ...replayOptions } = sessionReplay
    if (destination !== undefined && (typeof destination.token !== 'string' || destination.token.length === 0)) {
      throw markSdkInternalError(new Error('logfire-browser: session replay frontend application token must not be empty'))
    }
    const replayToken = destination?.token ?? token
    const replayOrigin = destination ? frontendOrigin(destination.baseUrl, 'session replay frontend application baseUrl') : baseUrl
    replay = {
      ...replayOptions,
      ...(errorsProfile ? { sessionSampleRate: replayOptions.sessionSampleRate ?? 0 } : {}),
      headers: frontendAuthorization(replayToken),
      replayUrl: new URL('/v1/replay', replayOrigin).toString(),
    }
  }

  return configure({
    ...captureOptions,
    autoInstrumentations:
      options.autoInstrumentations ?? (errorsProfile ? { '@opentelemetry/instrumentation-document-load': { enabled: false } } : true),
    ...(errorsProfile ? { sampling: { tail: keepFailedTraces, ...options.sampling } } : {}),
    ...(captureUrlQueryAndFragment === true ? {} : { spanProcessors: [new BrowserUrlSpanProcessor(), ...(options.spanProcessors ?? [])] }),
    rum: {
      ...options.rum,
      webVitals:
        webVitals === false
          ? false
          : {
              ...(typeof webVitals === 'object' ? webVitals : {}),
              metrics: typeof webVitals === 'object' ? (webVitals.metrics ?? true) : true,
            },
    },
    // Browser metrics carry only Web Vitals, so the profile skips the meter provider without them.
    ...(errorsProfile && webVitals === false
      ? {}
      : {
          metrics: {
            ...options.metrics,
            metricExporterHeaders: headers,
            metricUrl: endpoint('/v1/metrics'),
          },
        }),
    ...(replay === undefined ? {} : { sessionReplay: replay }),
    traceExporterHeaders: headers,
    traceUrl: endpoint('/v1/traces'),
  })
}

// Startup errors only need to promote the replay; the cap bounds what a failing startup loop can hold.
const MAX_PENDING_REPLAY_ERRORS = 10

function defaultTraceExporterHeaders() {
  return {}
}

// The Node SDK throws on an invalid rate, but a throw here would stop the page that calls
// configure(). A rate above 1 or NaN kept every trace and a negative one dropped every trace,
// with no sign, so the browser warns and keeps every trace.
function resolveHeadRate(head: number | undefined): number | undefined {
  if (head === undefined || (head >= 0 && head <= 1)) {
    return head
  }
  diag.warn(`logfire-browser: ignoring sampling.head ${String(head)}; expected a number between 0 and 1, so every trace is kept`)
  return undefined
}

function resolveBrowserWebVitalsOptions(webVitals: RUMOptions['webVitals'] | undefined): BrowserWebVitalsOptions | undefined {
  if (webVitals === undefined || webVitals === false) {
    return undefined
  }

  return webVitals === true ? {} : webVitals
}

function resolveBrowserLongAnimationFramesOptions(
  longAnimationFrames: RUMOptions['longAnimationFrames'] | undefined
): BrowserLongAnimationFramesOptions | undefined {
  if (longAnimationFrames === undefined || longAnimationFrames === false) {
    return undefined
  }

  return longAnimationFrames === true ? {} : longAnimationFrames
}

function resolveBrowserResourceTimingOptions(resourceTiming: unknown): BrowserResourceTimingOptions | undefined {
  if (resourceTiming === undefined) {
    return undefined
  }
  if (typeof resourceTiming !== 'object' || resourceTiming === null || Array.isArray(resourceTiming)) {
    throw markSdkInternalError(new Error('logfire-browser: resourceTiming must be an object'))
  }

  const detail = (resourceTiming as { detail?: unknown }).detail ?? 'summary'
  if (detail !== 'summary' && detail !== 'full') {
    throw markSdkInternalError(new Error('logfire-browser: resourceTiming.detail must be "summary" or "full"'))
  }
  return { detail }
}

function resolveBrowserMetricsOptions(metrics: LogfireConfigOptions['metrics']): BrowserMetricsOptions | undefined {
  if (metrics === undefined || metrics === false) {
    return undefined
  }

  if (metrics.metricUrl === '') {
    throw markSdkInternalError(new Error('logfire-browser: metrics.metricUrl must be a non-empty browser-safe metrics URL'))
  }

  return { ...metrics, metricUrl: resolveEndpointUrl(metrics.metricUrl) }
}

function resolveBrowserWebVitalsMetricOptions(
  webVitalsOptions: BrowserWebVitalsOptions | undefined
): BrowserWebVitalsMetricOptions | undefined {
  if (webVitalsOptions?.metrics === undefined || webVitalsOptions.metrics === false) {
    return undefined
  }

  return webVitalsOptions.metrics === true ? {} : webVitalsOptions.metrics
}

function resolveBrowserSessionReplayOptions(sessionReplay: LogfireConfigOptions['sessionReplay']): BrowserSessionReplayOptions | undefined {
  if (sessionReplay === undefined || sessionReplay === false) {
    return undefined
  }

  assertBrowserReplayUrl(sessionReplay.replayUrl)
  // Replay reads the options after its package has loaded.
  return { ...sessionReplay }
}

function resolveBrowserSessionOptions(
  rum: RUMOptions | undefined,
  sessionReplayOptions: BrowserSessionReplayOptions | undefined
): RUMOptions['session'] | undefined {
  const webVitalsOptions = resolveBrowserWebVitalsOptions(rum?.webVitals)
  const longAnimationFramesOptions = resolveBrowserLongAnimationFramesOptions(rum?.longAnimationFrames)
  const sessionReplayRequiresSession = sessionReplayOptions !== undefined
  const frustrationEnabled = resolveBrowserFrustrationOptions(rum?.frustration) !== undefined
  if (webVitalsOptions === undefined && longAnimationFramesOptions === undefined && !sessionReplayRequiresSession && !frustrationEnabled) {
    return rum?.session
  }

  if (rum?.session === false) {
    if (sessionReplayRequiresSession) {
      throw markSdkInternalError(
        new Error('logfire-browser: sessionReplay requires browser session attributes; remove rum.session: false or disable sessionReplay')
      )
    }
    const feature = frustrationEnabled ? 'rum.frustration' : webVitalsOptions === undefined ? 'rum.longAnimationFrames' : 'rum.webVitals'
    throw markSdkInternalError(
      new Error(`logfire-browser: ${feature} requires browser session attributes; remove rum.session: false or disable ${feature}`)
    )
  }

  return rum?.session ?? true
}

async function resolveTraceExporterHeaders(configHeaders: TraceExporterConfig['headers'], dynamicHeaders: () => Record<string, string>) {
  const resolvedConfigHeaders = typeof configHeaders === 'function' ? await callHeaderCallback(configHeaders) : (configHeaders ?? {})

  return {
    ...resolvedConfigHeaders,
    ...callHeaderCallback(dynamicHeaders),
  }
}

const DOCUMENT_LOAD_INSTRUMENTATION = '@opentelemetry/instrumentation-document-load'

// The header callbacks of `configureFrontend()`. They return only the application's token.
const frontendHeaders = new WeakSet<() => unknown>()

function frontendAuthorization(token: string): () => Record<string, string> {
  const headers = () => ({ Authorization: `Bearer ${token}` })
  frontendHeaders.add(headers)
  return headers
}

/** Only Logfire tokens, because another header can change on each page load. */
function visibleTokens(value: unknown): string[] | null {
  return JSON.stringify([value]).match(/pylf_[\w.~+/=-]+/gu)
}

// An application callback is not called here: replay can wait for consent before it asks for a token.
function replayDestination({ headers, replayUrl, token }: BrowserSessionReplayOptions): unknown[] {
  const credentials = [headers, token].map((source): unknown => {
    if (typeof source !== 'function') {
      return visibleTokens(source)
    }
    return frontendHeaders.has(source) ? source() : null
  })
  return [resolveEndpointUrl(replayUrl), ...credentials]
}

/** What a header option contains now. It is not known for a promise, a failure, or a function that OpenTelemetry calls. */
function readHeaders(callback: (() => unknown) | undefined): { known: boolean; value: unknown } {
  if (callback === undefined) {
    return { known: true, value: null }
  }
  try {
    const value = callHeaderCallback(callback)
    // Zone.js replaces the global `Promise`, so the result of an async function is not an instance of it.
    if (typeof (value as PromiseLike<unknown> | undefined)?.then !== 'function') {
      return { known: true, value }
    }
    Promise.resolve(value).catch(() => undefined)
  } catch {
    // The upload reports the failure of the callback.
  }
  return { known: false, value: null }
}

/** Describes where the configuration sends its data, to tell it apart from an earlier or later one. */
function telemetryDestination(
  options: LogfireConfigOptions,
  traceUrl: string,
  metrics: BrowserMetricsOptions | undefined
): TelemetryDestination {
  const configHeaders = options.traceExporterConfig?.headers
  const callback = options.traceExporterHeaders
  const returned = readHeaders(callback)
  // `configureFrontend()` uses one callback for both.
  const metricHeaders = metrics?.metricExporterHeaders === callback ? returned : readHeaders(metrics?.metricExporterHeaders)
  const headers = [typeof configHeaders === 'function' ? null : (configHeaders ?? null), returned.value]
  const parts = [
    traceUrl,
    callback !== undefined && frontendHeaders.has(callback) ? returned.value : visibleTokens(headers),
    typeof options.rum?.session === 'object' ? (options.rum.session.storageKey ?? null) : null,
    typeof options.tracePersistence === 'object' ? (options.tracePersistence.key ?? null) : null,
  ]
  return {
    metrics: metrics === undefined ? undefined : { opaque: !metricHeaders.known, page: [metrics.metricUrl, metricHeaders.value] },
    opaque: typeof configHeaders === 'function' || !returned.known,
    page: [parts, headers],
    parts,
  }
}

function flattenInstrumentations(instrumentations: Instrumentation | Instrumentation[]): Instrumentation[] {
  return Array.isArray(instrumentations) ? instrumentations : [instrumentations]
}

function resolveAutoInstrumentationsConfig(
  autoInstrumentations: LogfireConfigOptions['autoInstrumentations'],
  resourceTiming: LogfireConfigOptions['resourceTiming'],
  telemetryUrls: { metricUrl?: string | undefined; replayUrl?: string | undefined; traceUrl: string }
): WebAutoInstrumentationConfigMap | undefined {
  if (autoInstrumentations === undefined || autoInstrumentations === false) {
    return undefined
  }

  const config = autoInstrumentations === true ? {} : autoInstrumentations
  const { enabled, ...instrumentationConfig } = config
  if (enabled === false) {
    return undefined
  }

  const endpointPatterns = createTelemetryUrlPatterns([
    { kind: 'exact', url: telemetryUrls.traceUrl },
    ...(telemetryUrls.metricUrl === undefined ? [] : [{ kind: 'exact' as const, url: telemetryUrls.metricUrl }]),
    ...(telemetryUrls.replayUrl === undefined ? [] : [{ kind: 'replay-base' as const, url: telemetryUrls.replayUrl }]),
  ])
  const fetchKey = '@opentelemetry/instrumentation-fetch'
  const xhrKey = '@opentelemetry/instrumentation-xml-http-request'
  const documentLoadKey = '@opentelemetry/instrumentation-document-load'
  const fetchConfig = instrumentationConfig[fetchKey]
  const xhrConfig = instrumentationConfig[xhrKey]
  const documentLoadConfig = instrumentationConfig[documentLoadKey]

  return {
    ...instrumentationConfig,
    ...(resourceTiming === undefined
      ? {}
      : {
          [documentLoadKey]: {
            ...documentLoadConfig,
            ignoreNetworkEvents: resourceTiming.detail !== 'full',
          },
        }),
    [fetchKey]: {
      ...fetchConfig,
      ignoreUrls: [...(fetchConfig?.ignoreUrls ?? []), ...endpointPatterns],
    },
    [xhrKey]: {
      ...xhrConfig,
      ignoreUrls: [...(xhrConfig?.ignoreUrls ?? []), ...endpointPatterns],
    },
  }
}

const AUTO_INSTRUMENTATION_NAMES = [
  DOCUMENT_LOAD_INSTRUMENTATION,
  '@opentelemetry/instrumentation-fetch',
  USER_INTERACTION_INSTRUMENTATION,
  '@opentelemetry/instrumentation-xml-http-request',
] as const

/** The options of a configured instance decide what is recorded for its package, so it is the only one to run. */
function withoutConfiguredInstances(
  config: WebAutoInstrumentationConfigMap,
  configuredNames: Set<string>
): WebAutoInstrumentationConfigMap {
  const replaced = AUTO_INSTRUMENTATION_NAMES.filter((name) => configuredNames.has(name))
  return { ...config, ...Object.fromEntries(replaced.map((name) => [name, { enabled: false }])) }
}

function startBrowserInstrumentations(options: {
  autoInstrumentations: LogfireConfigOptions['autoInstrumentations']
  instrumentations: LogfireConfigOptions['instrumentations']
  resourceTiming: LogfireConfigOptions['resourceTiming']
  telemetryUrls: { metricUrl?: string | undefined; replayUrl?: string | undefined; traceUrl: string }
  /** False when the browser's buffer of page requests belongs to an earlier configuration. */
  reportsDocumentLoad: boolean
  tracerProvider: TracerProvider
}): () => void {
  const unregisterConfigured: (() => void)[] = []
  const configuredNames = new Set<string>()
  const configuredInputs = options.instrumentations ?? []
  const inputs = configuredInputs.length === 0 ? ([[]] as BrowserInstrumentationInput[]) : configuredInputs
  for (const input of inputs) {
    let instrumentations: Instrumentation[] = []
    try {
      instrumentations = flattenInstrumentations(typeof input === 'function' ? input() : input)
      if (!options.reportsDocumentLoad) {
        const isDocumentLoad = ({ instrumentationName }: Instrumentation) => instrumentationName === DOCUMENT_LOAD_INSTRUMENTATION
        for (const instrumentation of instrumentations.filter(isDocumentLoad)) {
          // It starts itself when it is created, and reads the buffer from a timer that `disable()`
          // does not cancel, through the page's global provider.
          instrumentation.setTracerProvider(new ProxyTracerProvider())
          instrumentation.disable()
        }
        instrumentations = instrumentations.filter((instrumentation) => !isDocumentLoad(instrumentation))
      }
      keepApplicationSpanNames(instrumentations)
      unregisterConfigured.push(
        registerInstrumentations({
          instrumentations,
          tracerProvider: options.tracerProvider,
        })
      )
      for (const { instrumentationName } of instrumentations) {
        configuredNames.add(instrumentationName)
      }
    } catch (error) {
      disableInstrumentations(instrumentations)
      diag.error('logfire-browser: failed to start configured browser instrumentation group', error)
    }
  }
  const autoInstrumentationsConfig = resolveAutoInstrumentationsConfig(
    options.autoInstrumentations,
    options.resourceTiming,
    options.telemetryUrls
  )
  // Registered synchronously: the instrumentations patch `addEventListener`, `fetch`, and XHR,
  // and a listener or a `fetch` reference the application takes before the patch is never traced.
  let unregisterAutoInstrumentations: (() => void) | undefined
  if (autoInstrumentationsConfig !== undefined) {
    let instrumentations: Instrumentation[] = []
    try {
      instrumentations = getWebAutoInstrumentations({
        ...withoutConfiguredInstances(autoInstrumentationsConfig, configuredNames),
        [USER_INTERACTION_INSTRUMENTATION]: { enabled: false },
        ...(options.reportsDocumentLoad ? {} : { [DOCUMENT_LOAD_INSTRUMENTATION]: { enabled: false } }),
      })
      const interaction = configuredNames.has(USER_INTERACTION_INSTRUMENTATION)
        ? undefined
        : createUserInteractionInstrumentation(autoInstrumentationsConfig[USER_INTERACTION_INSTRUMENTATION])
      if (interaction !== undefined) {
        instrumentations.push(interaction)
      }
      collapseUserInteractionSpans(instrumentations)
      keepApplicationSpanNames(instrumentations)
      unregisterAutoInstrumentations = registerInstrumentations({
        instrumentations,
        tracerProvider: options.tracerProvider,
      })
    } catch (error) {
      disableInstrumentations(instrumentations)
      diag.error('logfire-browser: failed to start browser auto-instrumentations', error)
    }
  }

  let unregistered = false
  return () => {
    if (unregistered) {
      return
    }
    unregistered = true
    const unregisters = [...unregisterConfigured, ...(unregisterAutoInstrumentations === undefined ? [] : [unregisterAutoInstrumentations])]
    let firstError: Error | undefined
    for (let index = unregisters.length - 1; index >= 0; index -= 1) {
      try {
        unregisters[index]?.()
      } catch (error) {
        // Normalized at capture, like the other error accumulators in this file: an unregister
        // callback is user supplied, so it can throw `undefined` or `null`, which the raw value
        // as the `??=` sentinel misread as no failure or overwrote with a later error.
        firstError ??= error instanceof Error ? error : new Error('logfire-browser: instrumentation unregister failed', { cause: error })
      }
    }
    if (firstError !== undefined) {
      throw firstError
    }
  }
}

function disableInstrumentations(instrumentations: Instrumentation[]): void {
  for (let index = instrumentations.length - 1; index >= 0; index -= 1) {
    try {
      instrumentations[index]?.disable()
    } catch (error) {
      diag.error('logfire-browser: failed to disable browser instrumentation after registration failure', error)
    }
  }
}

function snapshotSharedLogfireApiConfig() {
  return {
    baggage: logfireApiConfig.baggage,
    enableErrorFingerprinting: logfireApiConfig.enableErrorFingerprinting,
    jsonSchema: logfireApiConfig.jsonSchema,
    minLevel: logfireApiConfig.minLevel,
    scrubber: logfireApiConfig.scrubber,
    tracer: logfireApiConfig.tracer,
    tracerProvider: logfireApiConfig.tracerProvider,
  }
}

/** Undoes what one configuration set, except a value that the application replaced since then. */
function restoreUnchangedLogfireApiConfig(
  snapshot: ReturnType<typeof snapshotSharedLogfireApiConfig>,
  configured: ReturnType<typeof snapshotSharedLogfireApiConfig>
): void {
  const current = snapshotSharedLogfireApiConfig()
  restoreSharedLogfireApiConfig({
    baggage: current.baggage === configured.baggage ? snapshot.baggage : current.baggage,
    enableErrorFingerprinting:
      current.enableErrorFingerprinting === configured.enableErrorFingerprinting
        ? snapshot.enableErrorFingerprinting
        : current.enableErrorFingerprinting,
    jsonSchema: current.jsonSchema === configured.jsonSchema ? snapshot.jsonSchema : current.jsonSchema,
    minLevel: current.minLevel === configured.minLevel ? snapshot.minLevel : current.minLevel,
    scrubber: current.scrubber === configured.scrubber ? snapshot.scrubber : current.scrubber,
    // A retained tracer follows the active configuration by itself, and a retained provider records
    // nothing after its configuration, so spans do not go to a provider of the application instead.
    tracer: current.tracer,
    tracerProvider: current.tracerProvider,
  })
}

function restoreSharedLogfireApiConfig(snapshot: ReturnType<typeof snapshotSharedLogfireApiConfig>): void {
  logfireApiConfig.baggage = snapshot.baggage
  logfireApiConfig.enableErrorFingerprinting = snapshot.enableErrorFingerprinting
  logfireApiConfig.jsonSchema = snapshot.jsonSchema
  logfireApiConfig.minLevel = snapshot.minLevel
  logfireApiConfig.scrubber = snapshot.scrubber
  logfireApiConfig.tracer = snapshot.tracer
  logfireApiConfig.tracerProvider = snapshot.tracerProvider
}

export function configure(options: LogfireConfigOptions): BrowserConfigureHandle {
  assertProviderLifecycleAvailable()

  const webVitalsOptions = resolveBrowserWebVitalsOptions(options.rum?.webVitals)
  const longAnimationFramesOptions = resolveBrowserLongAnimationFramesOptions(options.rum?.longAnimationFrames)
  const sessionReplayOptions = resolveBrowserSessionReplayOptions(options.sessionReplay)
  const browserMetricsOptions = resolveBrowserMetricsOptions(options.metrics)
  const resourceTimingOptions = resolveBrowserResourceTimingOptions(options.resourceTiming)
  const webVitalsMetricOptions = resolveBrowserWebVitalsMetricOptions(webVitalsOptions)
  if (webVitalsMetricOptions !== undefined && browserMetricsOptions === undefined) {
    throw markSdkInternalError(new Error('logfire-browser: rum.webVitals.metrics requires top-level metrics.metricUrl'))
  }
  const browserSessionOptions = resolveBrowserSessionOptions(options.rum, sessionReplayOptions)
  const capturesGlobalErrors = options.captureGlobalErrors !== false
  initializeProviderLifecycleGlobals(options.contextManager)

  const resource = resourceFromAttributes(options.resourceAttributes ?? {}).merge(
    resourceFromAttributes({
      [ATTR_BROWSER_LANGUAGE]: navigator.language,
      [ATTR_SERVICE_NAME]: options.serviceName ?? 'logfire-browser',
      [ATTR_SERVICE_VERSION]: options.serviceVersion ?? readInjectedRelease() ?? '0.0.1',
      [ATTR_TELEMETRY_SDK_LANGUAGE]: TELEMETRY_SDK_LANGUAGE_VALUE_WEBJS,
      [ATTR_TELEMETRY_SDK_NAME]: 'logfire-browser',
      ...(options.environment !== undefined && options.environment !== ''
        ? { [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: options.environment }
        : {}),
      [ATTR_TELEMETRY_SDK_VERSION]: PACKAGE_VERSION,
      ...(navigator.userAgentData
        ? {
            [ATTR_BROWSER_BRANDS]: navigator.userAgentData.brands.map((brand) => `${brand.brand} ${brand.version}`),
            [ATTR_BROWSER_MOBILE]: navigator.userAgentData.mobile,
            [ATTR_BROWSER_PLATFORM]: navigator.userAgentData.platform,
          }
        : {
            [ATTR_USER_AGENT_ORIGINAL]: navigator.userAgent,
          }),
    })
  )

  diag.info('logfire-browser: starting')

  const headRate = resolveHeadRate(options.sampling?.head)
  const sampler =
    headRate !== undefined && headRate < 1.0 ? new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(headRate) }) : undefined

  // Browser configure intentionally does not install PendingSpanProcessor.
  // Use startPendingSpan() for explicit, per-span pending placeholders.
  const { documentHideKeepaliveBytes, ...batchSpanProcessorConfig } = options.batchSpanProcessorConfig ?? {}
  const traceUrl = resolveEndpointUrl(options.traceUrl)
  const exporterConfig = { ...options.traceExporterConfig, url: traceUrl }
  const configHeaders = typeof exporterConfig.headers === 'function' ? exporterConfig.headers : { ...exporterConfig.headers }
  const traceExporterHeaders = options.traceExporterHeaders ?? defaultTraceExporterHeaders
  const headerLookups = new TraceHeaderLookups(async () => resolveTraceExporterHeaders(configHeaders, traceExporterHeaders))
  const resolveHeaders = async (spans?: ReadableSpan[]) => headerLookups.resolve(spans)
  const destination = telemetryDestination(options, traceUrl, browserMetricsOptions)
  const owner = createTelemetryOwner(destination, sessionReplayOptions === undefined ? undefined : replayDestination(sessionReplayOptions))
  const tracePersistence = resolveTracePersistence(options.tracePersistence)
  const recoveringExporter =
    tracePersistence === undefined
      ? undefined
      : new RecoveringSpanExporter(
          (headers, url) => new OTLPTraceExporter({ ...exporterConfig, url, headers }),
          exporterConfig,
          resolveHeaders,
          tracePersistence
        )
  const traceExporter = new DocumentHideChunkingExporter(
    recoveringExporter ??
      new PerBatchExporter(
        (headers) => new OTLPTraceExporter({ ...exporterConfig, headers }),
        resolveHeaders,
        exporterConfig.concurrencyLimit ?? DEFAULT_EXPORT_CONCURRENCY_LIMIT
      ),
    documentHideKeepaliveBytes,
    options.traceExporterConfig?.concurrencyLimit
  )
  // The processor's own document-hide flush stays off: its `pagehide` listener is on `document`,
  // where the event never arrives, and its `visibilitychange` listener runs before application
  // listeners registered later. `installDocumentHideFlush` below replaces both.
  const processorConfig: BatchSpanProcessorBrowserConfig = { ...batchSpanProcessorConfig, disableAutoFlushOnDocumentHide: true }
  let spanProcessor: SpanProcessor = new LogfireSpanProcessor(
    new BatchSpanProcessor(traceExporter, processorConfig),
    Boolean(options.console)
  )

  if (options.sampling?.tail) {
    spanProcessor = new TailSamplingProcessor(spanProcessor, options.sampling.tail)
  }

  const browserSessionManager = configureBrowserSession(browserSessionOptions, owner)
  const browserSessionReplayState = new BrowserSessionReplayState()
  // First, so the exporting processors that follow see the debug IDs it adds at span end.
  const spanProcessors: SpanProcessor[] = [new DebugIdSpanProcessor()]
  if (browserSessionManager !== undefined) {
    spanProcessors.push(new BrowserSessionSpanProcessor(browserSessionManager, browserSessionReplayState))
  }
  // After the application's processors, so the URL policy has already sanitized the request URL
  // that `getUrlTemplate` receives.
  spanProcessors.push(
    ...(options.spanProcessors ?? []),
    new HttpSpanNameProcessor(options.getUrlTemplate),
    new InteractionSpanNameProcessor(
      browserSessionManager === undefined ? undefined : (url) => browserSessionManager.getUrlAttributes(url)?.path
    ),
    spanProcessor
  )
  // The callbacks of `configureFrontend()` only return a token.
  if (
    typeof configHeaders === 'function' ||
    (options.traceExporterHeaders !== undefined && !frontendHeaders.has(options.traceExporterHeaders))
  ) {
    spanProcessors.push(headerLookups)
  }

  let tracerProvider: WebTracerProvider
  try {
    tracerProvider = new WebTracerProvider({
      idGenerator: new ULIDGenerator(),
      resource,
      ...(sampler ? { sampler } : {}),
      spanProcessors,
    })
  } catch (error) {
    if (browserSessionManager !== undefined) {
      clearConfiguredBrowserSession(browserSessionManager)
    }
    throw error
  }

  const sharedApiConfigSnapshot = snapshotSharedLogfireApiConfig()
  // Assigned once frustration reporting starts. Its held signals must reach the provider before
  // a flush, or an awaited flush would leave them to send later.
  const heldFrustration: { flush?: () => void } = {}
  const flushNewestFirst = async () => {
    endPendingInteractionSpans()
    heldFrustration.flush?.()
    await traceExporter.withNewestFirstFlush(async () => tracerProvider.forceFlush())
    await recoveringExporter?.forceFlush()
  }
  const generationToken = activateProviderGeneration(tracerProvider, flushNewestFirst)
  const providerGate = createProviderGate(tracerProvider)
  let removeDocumentHideFlush: (() => void) | undefined
  try {
    const apiConfig: LogfireApiConfigOptions = {
      errorFingerprinting: options.errorFingerprinting ?? false,
    }
    if (options.baggage !== undefined) {
      apiConfig.baggage = options.baggage
    }
    if (options.jsonSchema !== undefined) {
      apiConfig.jsonSchema = options.jsonSchema
    }
    if (options.minLevel !== undefined) {
      apiConfig.minLevel = options.minLevel
    }
    if (options.scrubbing !== undefined) {
      apiConfig.scrubbing = options.scrubbing
    }
    configureLogfireApi(apiConfig)
    if (options.diagLogLevel !== undefined) {
      diag.setLogger(new DiagConsoleLogger(), options.diagLogLevel)
    }
    logfireApiConfig.tracer = getStableBrowserTracer(logfireApiConfig.otelScope)
    // Of this configuration only, so an evaluator that starts after a switch does not report to the next one.
    logfireApiConfig.tracerProvider = providerGate.provider
    if (batchSpanProcessorConfig.disableAutoFlushOnDocumentHide !== true) {
      removeDocumentHideFlush = installDocumentHideFlush(() => {
        flushNewestFirst().catch((error: unknown) => {
          diag.error('logfire-browser: failed to flush spans on document hide', error)
        })
      })
    }
  } catch (error) {
    removeDocumentHideFlush?.()
    beginProviderCleanup(generationToken)
    providerGate.close()
    restoreSharedLogfireApiConfig(sharedApiConfigSnapshot)
    let rollbackError: Error | undefined
    if (browserSessionManager !== undefined) {
      try {
        clearConfiguredBrowserSession(browserSessionManager)
      } catch (sessionError) {
        rollbackError = sessionError instanceof Error ? sessionError : new Error(String(sessionError))
      }
    }
    tracerProvider.shutdown().then(
      () => {
        settleProviderCleanup(generationToken, rollbackError)
      },
      (shutdownError: unknown) => {
        settleProviderCleanup(
          generationToken,
          rollbackError ?? (shutdownError instanceof Error ? shutdownError : new Error(String(shutdownError)))
        )
      }
    )
    throw error
  }
  const configuredApiConfig = snapshotSharedLogfireApiConfig()

  const unregisterInstrumentations = startBrowserInstrumentations({
    autoInstrumentations: options.autoInstrumentations,
    instrumentations: options.instrumentations,
    resourceTiming: resourceTimingOptions,
    telemetryUrls: {
      metricUrl: browserMetricsOptions?.metricUrl,
      replayUrl:
        sessionReplayOptions !== undefined && isBrowserReplayUrlValid(sessionReplayOptions.replayUrl)
          ? sessionReplayOptions.replayUrl
          : undefined,
      traceUrl,
    },
    reportsDocumentLoad: owner.since === 0,
    tracerProvider: providerGate.provider,
  })

  const replayScrubber = logfireApiConfig.scrubber
  let readySessionReplay: BrowserSessionReplayControl | undefined
  // Errors reported while replay loads, forwarded once it starts so that a startup error still
  // promotes an error-sampled replay. Undefined before replay starts loading, once it has settled,
  // and when it is not configured, so no error is kept before consent.
  let pendingReplayErrors: { error: unknown; timestamp: number }[] | undefined
  const forwardPendingReplayErrors = (sessionReplay: BrowserSessionReplayControl | undefined) => {
    const pending = pendingReplayErrors ?? []
    pendingReplayErrors = undefined
    if (sessionReplay !== undefined) {
      for (const { error, timestamp } of pending) {
        forwardToReplay(sessionReplay, error, timestamp)
      }
    }
  }
  let replayStopped = false
  let replayDiscarded = false
  let sessionReplayStartupPromise: Promise<BrowserSessionReplayControl | undefined> | undefined
  // Recording ends when the application calls stop(), not after an earlier flush() has uploaded.
  let readyReplayStop: Promise<void> | undefined
  const stopReadyReplay = () => {
    if (readySessionReplay === undefined) {
      return
    }
    const stopping = readySessionReplay.stop(replayDiscarded ? { discard: true } : undefined)
    stopping.catch(() => undefined)
    readyReplayStop ??= stopping
  }
  const startSessionReplayOnce = (): Promise<BrowserSessionReplayControl | undefined> | undefined => {
    if (
      sessionReplayStartupPromise !== undefined ||
      replayStopped ||
      sessionReplayOptions === undefined ||
      browserSessionManager === undefined
    ) {
      return sessionReplayStartupPromise
    }
    pendingReplayErrors = []
    // Starting reads the session, which runs application callbacks. One of them can call start() again.
    let finishStartup!: (replay: Promise<BrowserSessionReplayControl | undefined>) => void
    sessionReplayStartupPromise = new Promise((resolve) => {
      finishStartup = resolve
    })
    const startup = startBrowserSessionReplay(sessionReplayOptions, browserSessionManager, browserSessionReplayState, {
      capturesGlobalErrors,
      scrubber: replayScrubber,
      // A stop() while the package loads, such as withdrawn consent, must not attach the recorder.
      isStopped: () => replayStopped,
      metricUrl: browserMetricsOptions?.metricUrl,
      tracer: tracerProvider.getTracer(logfireApiConfig.otelScope),
      traceUrl,
    }).then((sessionReplay) => {
      readySessionReplay = sessionReplay
      if (replayStopped) {
        stopReadyReplay()
      }
      forwardPendingReplayErrors(sessionReplay)
      return sessionReplay
    })
    finishStartup(startup)
    return sessionReplayStartupPromise
  }
  if (sessionReplayOptions?.autoStart !== false) {
    // Startup reports its own failures and never rejects.
    startSessionReplayOnce()?.catch(() => undefined)
  }

  let replayOperationTail = Promise.resolve()
  let replayStopPromise: Promise<void> | undefined
  const sessionReplayHandle: BrowserSessionReplayHandle | undefined =
    sessionReplayOptions === undefined || browserSessionManager === undefined
      ? undefined
      : {
          get mode() {
            return replayStopped ? 'off' : (readySessionReplay?.mode ?? 'off')
          },
          get recording() {
            return replayStopped ? false : (readySessionReplay?.recording ?? false)
          },
          // Return stored promises directly so stop/full-cleanup calls preserve identity.
          // eslint-disable-next-line @typescript-eslint/promise-function-async
          flush() {
            if (replayStopped) {
              return replayStopPromise ?? replayOperationTail
            }
            const flushPromise = replayOperationTail.then(async () => {
              const sessionReplay = await sessionReplayStartupPromise
              await sessionReplay?.flush()
            })
            replayOperationTail = flushPromise
            return flushPromise
          },
          start: async () => {
            await startSessionReplayOnce()
          },
          // eslint-disable-next-line @typescript-eslint/promise-function-async
          stop(stopOptions) {
            if (stopOptions?.discard === true && !replayDiscarded) {
              replayDiscarded = true
              if (readySessionReplay === undefined) {
                markReplayWithdrawal()
              }
              if (replayStopped) {
                // Withdrawn consent does not wait behind a graceful stop.
                stopReadyReplay()
              }
            }
            if (replayStopPromise !== undefined) {
              return replayStopPromise
            }
            replayStopped = true
            pendingReplayErrors = undefined
            browserSessionReplayState.clear()
            stopReadyReplay()
            replayStopPromise = replayOperationTail.then(async () => {
              await sessionReplayStartupPromise
              await readyReplayStop
            })
            replayOperationTail = replayStopPromise
            return replayStopPromise
          },
        }

  const reportedErrors = new ReportedErrors()
  // An application can call reportError() from sessionReplay.onError, which a failing capture calls.
  let forwardingToReplay = false
  const forwardToReplay = (replay: BrowserSessionReplayControl, reported: unknown, timestamp?: number) => {
    if (replayStopped || forwardingToReplay) {
      return
    }
    forwardingToReplay = true
    try {
      if (timestamp === undefined) {
        replay.captureError(reported)
      } else {
        replay.captureError(reported, { timestamp })
      }
    } finally {
      forwardingToReplay = false
    }
  }
  // The application or another package can own a hook already; it keeps receiving every error.
  const previousOnReportError = logfireApiConfig.onReportError
  const onReportError = (reported: unknown) => {
    reportedErrors.add(reported)
    if (readySessionReplay !== undefined) {
      forwardToReplay(readySessionReplay, reported)
    } else if (pendingReplayErrors !== undefined && !replayStopped && pendingReplayErrors.length < MAX_PENDING_REPLAY_ERRORS) {
      pendingReplayErrors.push({ error: snapshotErrorForReplay(reported), timestamp: Date.now() })
    }
    previousOnReportError?.(reported)
  }
  logfireApiConfig.onReportError = onReportError
  const removeGlobalErrorCapture = capturesGlobalErrors
    ? installGlobalErrorCapture({
        isReported: (reported) => reportedErrors.has(reported),
        report: (message, reported) => {
          reportError(message, reported)
        },
      })
    : undefined

  const browserMetricsStartupPromise =
    browserMetricsOptions === undefined
      ? undefined
      : import('./browserMetrics')
          .then(async ({ startBrowserMetrics }) => startBrowserMetrics(browserMetricsOptions, resource))
          .catch((error: unknown) => {
            diag.error('logfire-browser: failed to start browser metrics', error)
            return undefined
          })

  // Synchronous, because Web Vitals start only after their module (and browser metrics) load.
  if (webVitalsOptions !== undefined && browserSessionManager !== undefined) {
    observeDocumentPage(browserSessionManager)
  }
  const removeNavigatedPageObserver =
    webVitalsOptions?.reportSoftNavs === true && browserSessionManager !== undefined
      ? observeNavigatedPages(browserSessionManager)
      : undefined
  // Synchronous, because an application can redirect before the Web Vitals module loads.
  const routeHandoffs =
    webVitalsOptions?.routeClock === true && browserSessionManager !== undefined && owner.since === 0
      ? startRouteHandoffs({ sessionManager: browserSessionManager, tracer: providerGate.provider.getTracer('logfire-web-vitals') })
      : undefined
  const webVitalsOwner = { active: true, metricsSince: owner.metricsSince, since: owner.since }
  const webVitalsStartupPromise =
    webVitalsOptions === undefined
      ? undefined
      : webVitalsMetricOptions === undefined
        ? startBrowserWebVitals({
            ...webVitalsOptions,
            owner: webVitalsOwner,
            routeHandoffs,
            ...(browserSessionManager === undefined ? {} : { sessionManager: browserSessionManager }),
            tracer: providerGate.provider.getTracer('logfire-web-vitals'),
          }).catch((error: unknown) => {
            diag.error('logfire-browser: failed to start Web Vitals reporting', error)
            return undefined
          })
        : (async () => {
            const browserMetrics = await browserMetricsStartupPromise
            if (browserMetrics === undefined) {
              diag.warn('logfire-browser: browser metrics did not start; continuing Web Vitals with span reporting only')
              return startBrowserWebVitals({
                ...webVitalsOptions,
                owner: webVitalsOwner,
                routeHandoffs,
                ...(browserSessionManager === undefined ? {} : { sessionManager: browserSessionManager }),
                tracer: providerGate.provider.getTracer('logfire-web-vitals'),
              })
            }

            return startBrowserWebVitals({
              ...webVitalsOptions,
              owner: webVitalsOwner,
              routeHandoffs,
              metricRecorder: browserMetrics.createWebVitalsMetricRecorder(webVitalsMetricOptions),
              ...(browserSessionManager === undefined ? {} : { sessionManager: browserSessionManager }),
              tracer: providerGate.provider.getTracer('logfire-web-vitals'),
            })
          })().catch((error: unknown) => {
            diag.error('logfire-browser: failed to start Web Vitals reporting', error)
            return undefined
          })

  const longAnimationFramesHandle =
    longAnimationFramesOptions === undefined || browserSessionManager === undefined
      ? undefined
      : (() => {
          try {
            return startBrowserLongAnimationFrames({
              ...longAnimationFramesOptions,
              sessionManager: browserSessionManager,
              since: owner.since,
              tracer: providerGate.provider.getTracer('logfire-long-animation-frames'),
            })
          } catch (error) {
            diag.error('logfire-browser: failed to start Long Animation Frame reporting', error)
            return undefined
          }
        })()

  const frustrationOptions = resolveBrowserFrustrationOptions(options.rum?.frustration)
  const stopFrustration =
    frustrationOptions !== undefined && browserSessionManager !== undefined
      ? (() => {
          try {
            return startBrowserFrustration({
              ...frustrationOptions,
              sessionManager: browserSessionManager,
              replayState: browserSessionReplayState,
              tracer: providerGate.provider.getTracer('logfire-browser-frustration'),
            })
          } catch (error) {
            diag.error('logfire-browser: failed to start frustration reporting', error)
            return undefined
          }
        })()
      : undefined
  if (stopFrustration !== undefined) {
    heldFrustration.flush = stopFrustration.flushHeld
  }

  let cleanupPromise: Promise<void> | undefined

  // Return the stored promise directly so repeated cleanup calls preserve identity.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  const cleanup: BrowserConfigureHandle = () => {
    if (cleanupPromise !== undefined) {
      return cleanupPromise
    }

    // Set first, because a step can run application code that calls cleanup() again.
    let finishCleanup!: (shutdown: Promise<void>) => void
    cleanupPromise = new Promise((resolve) => {
      finishCleanup = resolve
    })
    let firstCleanupError: Error | undefined
    const captureCleanupError = (step: string, error: unknown) => {
      const cleanupError = error instanceof Error ? error : new Error(String(error))
      firstCleanupError ??= cleanupError
      diag.error(`logfire-browser: ${step} failed during shutdown`, cleanupError)
    }
    const runCleanupStep = async (step: string, cleanupStep: () => void | Promise<void>) => {
      try {
        await cleanupStep()
      } catch (error) {
        captureCleanupError(step, error)
      }
    }
    const runSynchronousStep = (step: string, cleanupStep: (() => void) | undefined) => {
      try {
        cleanupStep?.()
      } catch (error) {
        captureCleanupError(step, error)
      }
    }

    diag.info('logfire-browser: shutting down')
    // Everything that records stops before cleanup() returns. The uploads can take seconds, and the
    // application may already load its next account.
    runSynchronousStep('frustration shutdown', stopFrustration)
    runSynchronousStep('pending interaction spans', endPendingInteractionSpans)
    runSynchronousStep('page observer removal', removeNavigatedPageObserver)
    runSynchronousStep('route handoff shutdown', () => {
      routeHandoffs?.stop()
    })
    runSynchronousStep('global error capture removal', removeGlobalErrorCapture)
    if (logfireApiConfig.onReportError === onReportError) {
      logfireApiConfig.onReportError = previousOnReportError
    }
    const replayShutdown =
      sessionReplayHandle === undefined ? undefined : runCleanupStep('session replay shutdown', async () => sessionReplayHandle.stop())
    const longAnimationFramesShutdown =
      longAnimationFramesHandle === undefined
        ? undefined
        : runCleanupStep('long animation frames shutdown', async () => longAnimationFramesHandle.shutdown())
    runSynchronousStep('instrumentation unregister', unregisterInstrumentations)
    webVitalsOwner.active = false
    providerGate.close()
    beginProviderCleanup(generationToken)

    const shutdown = async () => {
      await replayShutdown
      await longAnimationFramesShutdown
      if (webVitalsStartupPromise !== undefined) {
        await runCleanupStep('web vitals shutdown', async () => {
          const webVitalsHandle = await webVitalsStartupPromise
          await webVitalsHandle?.shutdown()
        })
      }
      if (browserMetricsStartupPromise !== undefined) {
        await runCleanupStep('metric provider force flush', async () => {
          const browserMetrics = await browserMetricsStartupPromise
          await browserMetrics?.forceFlush()
        })
        await runCleanupStep('metric provider shutdown', async () => {
          const browserMetrics = await browserMetricsStartupPromise
          await browserMetrics?.shutdown()
        })
      }
      await runCleanupStep('force flush', async () => tracerProvider.forceFlush())
      // Until here, a page that closes during the uploads above still sends its spans.
      runSynchronousStep('document hide flush removal', removeDocumentHideFlush)
      await runCleanupStep('tracer provider shutdown', async () => tracerProvider.shutdown())
      if (browserSessionManager !== undefined) {
        await runCleanupStep('browser session cleanup', () => {
          clearConfiguredBrowserSession(browserSessionManager)
        })
      }

      // Last, because the exports above scrub with this configuration's options.
      restoreUnchangedLogfireApiConfig(sharedApiConfigSnapshot, configuredApiConfig)

      const cleanupError = firstCleanupError === undefined ? undefined : new Error(firstCleanupError.message, { cause: firstCleanupError })
      // The wrapper repeats the message of a step that can run application code, such as a span processor.
      if (cleanupError !== undefined && isSdkInternalError(firstCleanupError)) {
        markSdkInternalError(cleanupError)
      }
      settleProviderCleanup(generationToken, cleanupError)
      if (cleanupError !== undefined) {
        throw cleanupError
      }

      diag.info('logfire-browser: shut down complete')
    }
    finishCleanup(shutdown())

    return cleanupPromise
  }
  if (sessionReplayHandle !== undefined) {
    Object.defineProperty(cleanup, 'sessionReplay', {
      enumerable: true,
      value: sessionReplayHandle,
    })
  }
  claimPage(owner, destination)
  recoveringExporter?.startRecovery().catch((error: unknown) => {
    diag.warn('logfire-browser: trace recovery unavailable', error)
  })
  return cleanup
}

/**
 * Exports the spans that the active configuration has buffered, without waiting for the batch
 * delay. Call it after a record that must arrive even if the page unloads soon after, such as the
 * start or the end of a page-load measurement. The request leaves while the page is still alive, so
 * the document-hide flush does not have to carry the record. Like that flush, it sends the newest
 * spans first in a request small enough for `keepalive`, and the older spans in a second request.
 * So the record leads even when the buffer holds a whole page load. The promise rejects when the
 * export fails, so a caller that does not await it must catch the rejection. It resolves at once
 * when no configuration is active.
 */
export async function forceFlush(): Promise<void> {
  await forceFlushActiveProvider()
}

const defaultExport: {
  DiagLogLevel: typeof DiagLogLevel
  Level: typeof Level
  LogfireAttributeScrubber: typeof LogfireAttributeScrubber
  NoopAttributeScrubber: typeof NoopAttributeScrubber
  ULIDGenerator: typeof ULIDGenerator
  configure: typeof configure
  configureFrontend: typeof configureFrontend
  configureLogfireApi: typeof configureLogfireApi
  debug: typeof debug
  error: typeof error
  fatal: typeof fatal
  forceFlush: typeof forceFlush
  info: typeof info
  instrument: typeof instrument
  getBrowserSessionId: typeof getBrowserSessionId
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
  configure,
  configureLogfireApi,
  configureFrontend,
  debug,
  DiagLogLevel,
  error,
  fatal,
  forceFlush,
  getBrowserSessionId,
  info,
  instrument,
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
