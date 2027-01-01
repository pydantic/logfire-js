import type { TextMapPropagator } from '@opentelemetry/api'
import type { LogRecordProcessor } from '@opentelemetry/sdk-logs'
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { context, diag, DiagConsoleLogger, metrics, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { logs } from '@opentelemetry/api-logs'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import {
  CompositePropagator,
  getBooleanFromEnv,
  isTracingSuppressed,
  suppressTracing,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core'
import type { Instrumentation } from '@opentelemetry/instrumentation'
import type { Resource } from '@opentelemetry/resources'
import { detectResources, envDetector, resourceFromAttributes } from '@opentelemetry/resources'
import type { MetricReader } from '@opentelemetry/sdk-metrics'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-base'
import {
  ATTR_SERVICE_INSTANCE_ID,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  ATTR_TELEMETRY_SDK_LANGUAGE,
  ATTR_TELEMETRY_SDK_NAME,
  ATTR_TELEMETRY_SDK_VERSION,
  TELEMETRY_SDK_LANGUAGE_VALUE_NODEJS,
} from '@opentelemetry/semantic-conventions'
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_VCS_REPOSITORY_REF_REVISION,
  ATTR_VCS_REPOSITORY_URL_FULL,
} from '@opentelemetry/semantic-conventions/incubating'
import { DebugIdSpanProcessor, logfireApiConfig, PendingSpanProcessor, reportError, TailSamplingProcessor, ULIDGenerator } from 'logfire'
import { getEvalsSpanProcessor } from 'logfire/evals'
import { configureVariables, getVariableProvider, variablesGet } from 'logfire/vars'

import type { FleetHook } from './fleet'

import { describeError } from './describeError'
import { ExportPreparationProcessor, spanValueLengthLimit } from './exportPreparation'
import { fleetTarget, loadFleet, samplerFromEnv, warnFleetOptionsKept, warnUnmanaged } from './fleet'
import { logfireConfig } from './logfireConfig'
import { logfireLogRecordProcessor } from './logsExporter'
import { NoExtractPropagator } from './noExtractPropagator'
import { periodicMetricReader } from './metricExporter'
import { RuntimeScope, ScopedLogRecordProcessor, scopeMeterProvider, ScopedSpanProcessor } from './runtimeScope'
import { logfireSpanProcessor } from './traceExporter'
import { removeEmptyKeys } from './utils'

const DEFAULT_LIFECYCLE_TIMEOUT_MILLIS = 30_000
const PROCESS_HOOK_LIFECYCLE_TIMEOUT_MILLIS = 3_000

// Constant, as in the browser package: the error's own details belong in the exception attributes and event, where scrubbing applies.
const UNCAUGHT_ERROR_MESSAGE = 'Uncaught error'
const UNHANDLED_REJECTION_MESSAGE = 'Unhandled promise rejection'

export interface LogfireFlushOptions {
  timeoutMillis?: number
}

export interface LogfireShutdownOptions extends LogfireFlushOptions {
  flush?: boolean
}

interface ShutdownRuntimeOptions extends LogfireShutdownOptions {
  /** Say goodbye to the Fleet server. Not when a new configuration under Fleet takes over: it joins under the same client. */
  stopFleet?: boolean
}

interface ProcessListeners {
  beforeExit: () => void
  SIGTERM: () => void
  uncaughtExceptionMonitor: (error: Error) => void
  unhandledRejection: (reason: unknown) => void
}

const PROCESS_LISTENER_EVENTS = ['beforeExit', 'SIGTERM', 'uncaughtExceptionMonitor', 'unhandledRejection'] as const

type LogfireSignalListenerState = 'logfire-only' | 'user-listeners-present' | 'logfire-missing-no-others' | 'logfire-missing-with-others'

// They only observe the process and create no spans. Once disabled, they report nothing in the last metric collection.
const METRICS_ONLY_INSTRUMENTATIONS = new Set([
  '@opentelemetry/instrumentation-host-metrics',
  '@opentelemetry/instrumentation-runtime-node',
])
/**
 * What makes an instrumentation ignore new outgoing requests. disable() would do more: undici would drop the
 * events that end the spans of the requests in progress, and http would no longer apply the application's
 * settings to incoming requests, such as leaving everything in an ignored request untraced.
 */
const IGNORE_OUTGOING_REQUESTS = new Map<string, Record<string, unknown>>([
  ['@opentelemetry/instrumentation-http', { ignoreOutgoingRequestHook: () => true }],
  ['@opentelemetry/instrumentation-undici', { enabled: false }],
])

interface ActiveRuntime {
  /** The propagator the application had registered, which goes back when this runtime releases its own. */
  displacedPropagator: TextMapPropagator | undefined
  fleet: FleetHook | undefined
  /** Those that this runtime still has to disable. */
  instrumentations: Set<Instrumentation>
  logRecordProcessors: LogRecordProcessor[]
  metricReaders: MetricReader[]
  /** Those that ignore new outgoing requests during the flush, with the settings to put back. */
  pausedInstrumentations: Map<Instrumentation, Record<string, unknown>>
  processListeners: Partial<ProcessListeners> | undefined
  scope: RuntimeScope
  sdk: NodeSDK
  shutdownPromise: Promise<void> | undefined
  spanProcessors: SpanProcessor[]
}

interface Deadline {
  expiresAt: number
}

let activeRuntime: ActiveRuntime | undefined
let globalsRegistrant: ActiveRuntime | undefined
// What the running Fleet client joined with: it is one per process, and a later hook shares it.
let joinedFleetTarget: string | undefined
/** The runtime that used each instrumentation last. A later configuration can take one back before an earlier one has shut down. */
const instrumentationOwners = new WeakMap<Instrumentation, ActiveRuntime>()

function safelyDisable(disable: () => void): void {
  try {
    disable()
  } catch (e: unknown) {
    diag.warn('logfire SDK: error during teardown', describeError(e))
  }
}

function disableInstrumentations(runtime: ActiveRuntime, selected: (instrumentation: Instrumentation) => boolean = () => true): void {
  for (const instrumentation of [...runtime.instrumentations].filter(selected)) {
    runtime.instrumentations.delete(instrumentation)
    if (instrumentationOwners.get(instrumentation) === runtime) {
      safelyDisable(() => {
        instrumentation.disable()
      })
    }
  }
}

function isMetricsOnly(instrumentation: Instrumentation): boolean {
  return METRICS_ONLY_INSTRUMENTATIONS.has(instrumentation.instrumentationName)
}

/** Leaves what finishes earlier work and what handles incoming requests. */
function stopNewInstrumentationSpans(runtime: ActiveRuntime): void {
  for (const instrumentation of runtime.instrumentations) {
    const ignoring = IGNORE_OUTGOING_REQUESTS.get(instrumentation.instrumentationName)
    if (ignoring !== undefined) {
      safelyDisable(() => {
        const config = instrumentation.getConfig() as Record<string, unknown>
        instrumentation.setConfig({ ...config, ...ignoring })
        runtime.pausedInstrumentations.set(
          instrumentation,
          Object.fromEntries(Object.keys(ignoring).map((setting) => [setting, config[setting]]))
        )
      })
    }
  }
  disableInstrumentations(
    runtime,
    (instrumentation) => !isMetricsOnly(instrumentation) && !runtime.pausedInstrumentations.has(instrumentation)
  )
}

/** Disables all but the metrics-only instrumentations, which the last metric collection still needs. */
function releaseInstrumentations(runtime: ActiveRuntime, retainedInstrumentations?: ReadonlySet<Instrumentation>): void {
  for (const [instrumentation, settings] of runtime.pausedInstrumentations) {
    safelyDisable(() => {
      instrumentation.setConfig({ ...instrumentation.getConfig(), ...settings })
    })
  }
  runtime.pausedInstrumentations.clear()
  // Instances the replacement configuration reuses must keep their patches:
  // disable() flips only the private enabled flag, and registerInstrumentations
  // skips enable() while getConfig().enabled is true, stranding them disabled.
  for (const instrumentation of retainedInstrumentations ?? []) {
    runtime.instrumentations.delete(instrumentation)
  }
  disableInstrumentations(runtime, (instrumentation) => !isMetricsOnly(instrumentation))
}

// NodeSDK.start() registers the OTel API globals but its shutdown() never
// unregisters them, and the API refuses duplicate registration — leaving them
// behind makes the next start() silently keep routing to this dead runtime.
function releaseRuntimeGlobals(runtime: ActiveRuntime, retainedInstrumentations?: ReadonlySet<Instrumentation>): void {
  releaseInstrumentations(runtime, retainedInstrumentations)
  if (globalsRegistrant !== runtime) {
    return
  }
  globalsRegistrant = undefined
  safelyDisable(() => {
    trace.disable()
  })
  safelyDisable(() => {
    metrics.disable()
  })
  safelyDisable(() => {
    propagation.disable()
    if (runtime.displacedPropagator !== undefined) {
      propagation.setGlobalPropagator(runtime.displacedPropagator)
    }
  })
  safelyDisable(() => {
    context.disable()
  })
  safelyDisable(() => {
    logs.disable()
  })
}

function createDeadline(timeoutMillis = DEFAULT_LIFECYCLE_TIMEOUT_MILLIS): Deadline {
  return { expiresAt: Date.now() + timeoutMillis }
}

function remainingTimeoutMillis(deadline: Deadline): number {
  return Math.max(0, deadline.expiresAt - Date.now())
}

async function withDeadline<T>(label: string, deadline: Deadline, promise: Promise<T>): Promise<T> {
  const timeoutMillis = remainingTimeoutMillis(deadline)
  if (timeoutMillis <= 0) {
    throw new Error(`logfire SDK: ${label} timed out`)
  }

  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`logfire SDK: ${label} timed out`))
        }, timeoutMillis)
      }),
    ])
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout)
    }
  }
}

function removeProcessListeners(runtime: ActiveRuntime): void {
  const listeners = runtime.processListeners
  if (listeners === undefined) {
    return
  }
  for (const event of PROCESS_LISTENER_EVENTS) {
    const listener = listeners[event]
    if (listener !== undefined) {
      process.removeListener(event, listener)
    }
  }
  runtime.processListeners = undefined
}

/**
 * Await every operation, collecting each failure as its own operation settles rather than reading
 * a combined result. `Promise.all` rejects with the first failure and never surfaces the rest,
 * and waiting for a combined settled result instead would lose an early failure whenever another
 * operation outlives the deadline. All operations are already in flight, so this only waits for
 * what was started, and the deadline still bounds the wait (a deadline error joins the list).
 */
async function settleWithDeadline(label: string, deadline: Deadline, operations: Promise<unknown>[]): Promise<unknown[]> {
  const errors: unknown[] = []
  const settled = Promise.all(
    operations.map(async (operation) => {
      try {
        await operation
      } catch (e: unknown) {
        errors.push(e)
      }
    })
  )
  try {
    await withDeadline(
      label,
      deadline,
      settled.then(() => undefined)
    )
  } catch (e: unknown) {
    errors.push(e)
  }
  return errors
}

function processorFlushes(runtime: ActiveRuntime): Promise<void>[] {
  return [
    ...runtime.spanProcessors.map(async (processor) => processor.forceFlush()),
    ...runtime.logRecordProcessors.map(async (processor) => processor.forceFlush()),
  ]
}

function metricFlushes(runtime: ActiveRuntime, deadline: Deadline): Promise<void>[] {
  return runtime.metricReaders.map(async (reader) => reader.forceFlush({ timeoutMillis: remainingTimeoutMillis(deadline) }))
}

async function flushRuntime(runtime: ActiveRuntime, deadline: Deadline): Promise<void> {
  const errors = await settleWithDeadline('forceFlush', deadline, [...processorFlushes(runtime), ...metricFlushes(runtime, deadline)])
  if (errors.length === 1) {
    throw errors[0]
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, 'logfire SDK: forceFlush failed')
  }
}

async function forceFlushBestEffort(runtime: ActiveRuntime, reason: string): Promise<void> {
  try {
    // Marks everything the flush starts, so the unhandledRejection hook can tell it from application work.
    await context.with(suppressTracing(context.active()), async () =>
      flushRuntime(runtime, createDeadline(PROCESS_HOOK_LIFECYCLE_TIMEOUT_MILLIS))
    )
  } catch (e: unknown) {
    diag.warn(`logfire SDK: error flushing during ${reason}`, describeError(e))
  }
}

function runProcessHookBestEffort(operation: () => Promise<void>, errorMessage: string): void {
  try {
    operation().catch((e: unknown) => {
      diag.warn(errorMessage, describeError(e))
    })
  } catch (e: unknown) {
    diag.warn(errorMessage, describeError(e))
  }
}

async function shutdownBestEffort(runtime: ActiveRuntime, reason: string): Promise<void> {
  try {
    await shutdownRuntime(runtime, { timeoutMillis: PROCESS_HOOK_LIFECYCLE_TIMEOUT_MILLIS })
  } catch (e: unknown) {
    diag.warn(`logfire SDK: error shutting down during ${reason}`, describeError(e))
  }
}

function getLogfireSignalListenerState(signal: NodeJS.Signals, logfireListener: () => void): LogfireSignalListenerState {
  const listeners = process.listeners(signal)
  const hasLogfireListener = listeners.some((listener) => listener === logfireListener)
  const othersDecide = listeners.length - (hasLogfireListener ? 1 : 0) > signalExitListenerCount()

  if (hasLogfireListener) {
    return othersDecide ? 'user-listeners-present' : 'logfire-only'
  }

  return othersDecide ? 'logfire-missing-with-others' : 'logfire-missing-no-others'
}

/**
 * Listeners of the `signal-exit` package, which many command line libraries load. They end the process only
 * when no other listener is left, so Logfire does not count them as handlers of the application. Each major
 * version publishes how many listeners it has, for the other one to subtract in the same way.
 */
function signalExitListenerCount(): number {
  const emitters = [
    (globalThis as Record<symbol, unknown>)[Symbol.for('signal-exit emitter')],
    (process as unknown as Record<string, unknown>)['__signal_exit_emitter__'],
  ] as ({ count?: unknown } | undefined)[]
  return emitters.reduce((total, emitter) => total + (typeof emitter?.count === 'number' ? emitter.count : 0), 0)
}

function shouldReemitSignal(listenerState: LogfireSignalListenerState): boolean {
  return listenerState === 'logfire-only' || listenerState === 'logfire-missing-no-others'
}

/**
 * The stream of variable updates keeps the event loop busy, and an application can end its process by letting
 * the loop empty. The values received so far stay in use.
 */
function stopVariableUpdates(): void {
  // Asking for the provider creates it, which an application without variables does not need. With `variables`
  // options it exists already.
  if (logfireConfig.variables === undefined && variablesGet().length === 0) {
    return
  }
  Promise.resolve(getVariableProvider().shutdown?.()).catch((e: unknown) => {
    diag.warn('logfire SDK: error stopping variable updates', describeError(e))
  })
}

async function handleSIGTERM(runtime: ActiveRuntime, listener: () => void): Promise<void> {
  const listenerState = getLogfireSignalListenerState('SIGTERM', listener)

  if (!shouldReemitSignal(listenerState)) {
    // Another handler owns termination and may still record spans while it drains work, so the
    // SDK stays up for it; its shutdown() call, or beforeExit, shuts the SDK down.
    diag.debug('logfire SDK: flushing on SIGTERM and leaving shutdown to application handlers', listenerState)
    stopVariableUpdates()
    await forceFlushBestEffort(runtime, 'SIGTERM')
    return
  }

  // Shutting down removes this listener, and a signal-exit listener ends the process when it is the only one
  // left. The placeholder makes it wait until the last data is sent.
  const placeholder = () => undefined
  if (signalExitListenerCount() > 0) {
    process.on('SIGTERM', placeholder)
  }
  await shutdownBestEffort(runtime, 'SIGTERM')
  process.removeListener('SIGTERM', placeholder)
  diag.info('logfire SDK: shutting down')

  try {
    process.kill(process.pid, 'SIGTERM')
  } catch (e: unknown) {
    diag.warn('logfire SDK: error re-emitting SIGTERM', describeError(e))
  }
}

async function shutdownRuntime(runtime: ActiveRuntime, options: ShutdownRuntimeOptions = {}): Promise<void> {
  if (runtime.shutdownPromise !== undefined) {
    return runtime.shutdownPromise
  }

  runtime.shutdownPromise = (async () => {
    removeProcessListeners(runtime)
    // Before the flush, so that the requests span processors send in it are not traced. A span that a processor
    // records itself is still exported, and so is that of an application request that completes in the meantime.
    stopNewInstrumentationSpans(runtime)
    const deadline = createDeadline(options.timeoutMillis)
    const errors: unknown[] = []
    let metricFlush: Promise<unknown[]> | undefined

    try {
      if (options.flush !== false) {
        const processorFlush = settleWithDeadline('forceFlush', deadline, processorFlushes(runtime))
        metricFlush = settleWithDeadline('forceFlush', deadline, metricFlushes(runtime, deadline))
        errors.push(...(await processorFlush))
        // Spans that ended during the flush are sent by the SDK's own shutdown below. A slow metrics endpoint
        // must leave time for it, and its flush can go on beside it.
        await settleWithDeadline('metrics flush', { expiresAt: Date.now() + remainingTimeoutMillis(deadline) / 2 }, [metricFlush])
      }

      // Read after the flush: a configure() during it may have put a newer runtime on the same client.
      const clientInUse = activeRuntime !== runtime && activeRuntime?.fleet !== undefined
      if (runtime.fleet !== undefined && options.stopFleet !== false && !clientInUse) {
        joinedFleetTarget = undefined
        // The try is for a hook that throws at once, which must not skip the SDK's own shutdown below.
        try {
          // Before the SDK's own shutdown: goodbye to the Fleet server while the client still runs.
          errors.push(...(await settleWithDeadline('Fleet shutdown', deadline, [runtime.fleet.shutdown()])))
        } catch (e: unknown) {
          errors.push(e)
        }
      }
      // Only now, and in one synchronous step: while telemetry is still accepted, the application's requests
      // must keep their context, and with it the marks that exclude some of them from tracing.
      runtime.scope.close()
      releaseRuntimeGlobals(runtime)
      if (!runtime.scope.isReplaced) {
        // The same state as shutdownVariables(), which resets it later and could reset a newer configuration.
        configureVariables()
      }
      errors.push(...(await settleWithDeadline('shutdown', deadline, [runtime.sdk.shutdown()])))
      errors.push(...((await metricFlush) ?? []))

      if (errors.length === 1) {
        throw errors[0]
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'logfire SDK: shutdown failed')
      }
    } finally {
      // An exporter that ran out of time still retries, and the caller may change accounts from here on.
      runtime.scope.fixCredentials()
      disableInstrumentations(runtime)
      if (activeRuntime === runtime) {
        activeRuntime = undefined
      }
    }
  })()

  return runtime.shutdownPromise
}

/**
 * Force-flush all pending spans to the configured exporter. Mirrors Python's
 * `logfire.force_flush()`. Call this before process exit when the default
 * `beforeExit` cleanup might not have time to finish (e.g. short scripts that
 * top-level-await once and exit).
 */
export async function forceFlush(options: LogfireFlushOptions = {}): Promise<void> {
  const runtime = activeRuntime
  if (runtime === undefined) {
    return
  }
  await flushRuntime(runtime, createDeadline(options.timeoutMillis))
}

/**
 * Shut down the OTel SDK, flushing pending spans and metrics. Idempotent —
 * subsequent calls are no-ops. Mirrors Python's `logfire.shutdown()`.
 */
export async function shutdown(options: LogfireShutdownOptions = {}): Promise<void> {
  const runtime = activeRuntime
  if (runtime === undefined) {
    return
  }
  await shutdownRuntime(runtime, options)
}

const LOGFIRE_ATTRIBUTES_NAMESPACE = 'logfire'
const RESOURCE_ATTRIBUTES_CODE_ROOT_PATH = `${LOGFIRE_ATTRIBUTES_NAMESPACE}.code.root_path`

export function start(): void {
  if (logfireConfig.diagLogLevel !== undefined) {
    diag.setLogger(new DiagConsoleLogger(), logfireConfig.diagLogLevel)
  }

  // The Fleet client, where `fleet` is set and it can run: it is called below where the policy acts.
  const fleet = logfireConfig.fleet === undefined ? undefined : loadFleet(logfireConfig.fleet)
  if (fleet !== undefined && logfireConfig.fleet !== undefined) {
    const target = fleetTarget(logfireConfig.fleet)
    if (joinedFleetTarget !== undefined && joinedFleetTarget !== target) {
      warnFleetOptionsKept()
    }
    joinedFleetTarget ??= target
  }

  const previousRuntime = activeRuntime
  if (previousRuntime === undefined) {
    startRuntime(fleet)
    return
  }

  activeRuntime = undefined
  previousRuntime.scope.replace()
  removeProcessListeners(previousRuntime)
  // The new SDK can only register its globals once these are free.
  releaseRuntimeGlobals(previousRuntime, new Set(logfireConfig.instrumentations))
  try {
    startRuntime(fleet)
  } finally {
    // Kept where the new SDK runs under Fleet too: it governs the new SDK under the same client.
    drainReplacedRuntime(previousRuntime, fleet === undefined)
  }
}

/**
 * Sends what a replaced runtime still holds and shuts it down. After the new SDK has started, because its
 * context manager carries the mark that keeps the requests made here out of the new SDK's traces.
 */
function drainReplacedRuntime(runtime: ActiveRuntime, stopFleet: boolean): void {
  context.with(suppressTracing(ROOT_CONTEXT), () => {
    if (runtime.shutdownPromise !== undefined) {
      // Its own last collection may be far off, and would include what was measured until then.
      for (const reader of runtime.metricReaders) {
        runProcessHookBestEffort(async () => reader.forceFlush(), 'logfire SDK: error flushing metrics of the previous SDK')
      }
      return
    }
    shutdownRuntime(runtime, { stopFleet }).catch((e: unknown) => {
      diag.warn('logfire SDK: error shutting down previous SDK', describeError(e))
    })
  })
}

/** The global propagator, which the API reads through an internal method only. A no-op one without fields if there is none. */
function registeredPropagator(): TextMapPropagator | undefined {
  // eslint-disable-next-line no-underscore-dangle -- the public API has no way to read it.
  const registered = (propagation as unknown as { _getGlobalPropagator?: () => TextMapPropagator })._getGlobalPropagator?.()
  return registered === undefined || registered.fields().length === 0 ? undefined : registered
}

function startSdk(sdk: NodeSDK, fleet: FleetHook | undefined, resource: Resource): void {
  if (fleet === undefined) {
    sdk.start()
    return
  }
  // The Fleet client starts the SDK, so it knows the providers it registers, then puts the
  // policy's gates on every exporter on them and joins the fleet.
  const sdkStart: { started: boolean; threw: boolean } = { started: false, threw: false }
  try {
    fleet.start(() => {
      sdkStart.started = true
      try {
        sdk.start()
      } catch (e: unknown) {
        sdkStart.threw = true
        throw e
      }
    }, resource)
  } catch (e: unknown) {
    if (sdkStart.threw) {
      throw e
    }
    warnUnmanaged(`Logfire Fleet could not start (${describeError(e)})`)
    if (!sdkStart.started) {
      sdk.start()
    }
  }
}

function startRuntime(fleet: FleetHook | undefined): void {
  const scope = new RuntimeScope()

  // Low-precedence fallback, matching Python Logfire's `fallback_resource_attributes`: every
  // later merge wins, so `resourceAttributes` and `OTEL_RESOURCE_ATTRIBUTES` still override it.
  // Under Fleet, the instance ID Fleet knows this process by is merged last.
  const resource = resourceFromAttributes({ [ATTR_SERVICE_INSTANCE_ID]: crypto.randomUUID().replaceAll('-', '') })
    .merge(resourceFromAttributes(logfireConfig.resourceAttributes))
    .merge(
      resourceFromAttributes(
        removeEmptyKeys({
          [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: logfireConfig.deploymentEnvironment,
          [ATTR_SERVICE_NAME]: logfireConfig.serviceName,
          [ATTR_SERVICE_VERSION]: logfireConfig.serviceVersion,
          [ATTR_TELEMETRY_SDK_LANGUAGE]: TELEMETRY_SDK_LANGUAGE_VALUE_NODEJS,
          [ATTR_TELEMETRY_SDK_NAME]: 'logfire',
          [ATTR_TELEMETRY_SDK_VERSION]: PACKAGE_VERSION,

          [ATTR_VCS_REPOSITORY_REF_REVISION]: logfireConfig.codeSource?.revision,
          [ATTR_VCS_REPOSITORY_URL_FULL]: logfireConfig.codeSource?.repository,
          [RESOURCE_ATTRIBUTES_CODE_ROOT_PATH]: logfireConfig.codeSource?.rootPath,
        })
      )
    )
    .merge(detectResources({ detectors: [envDetector] }))
    .merge(resourceFromAttributes(fleet?.resourceAttributes ?? {}))
  configureVariables(logfireConfig.variables, {
    ...(logfireConfig.apiKey !== undefined && logfireConfig.apiKey !== '' ? { apiKey: logfireConfig.apiKey } : {}),
    ...(logfireConfig.variablesBaseUrl !== undefined ? { baseUrl: logfireConfig.variablesBaseUrl } : {}),
    resourceAttributes: { ...resource.attributes },
  })

  // use AsyncLocalStorageContextManager to manage parent <> child relationshps in async functions
  const contextManager = new AsyncLocalStorageContextManager()

  // Leaving textMapPropagator unset makes NodeSDK install its default extracting propagators.
  const basePropagator = new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  })
  // The API keeps the first registration, so the application's own propagator is wrapped and registered again.
  const displacedPropagator = logfireConfig.distributedTracing ? undefined : registeredPropagator()
  const propagator = logfireConfig.distributedTracing ? basePropagator : new NoExtractPropagator(displacedPropagator ?? basePropagator)

  const valueLengthLimit = spanValueLengthLimit()
  const primarySpanProcessor = new ScopedSpanProcessor(logfireSpanProcessor(logfireConfig.console, scope), scope)
  // First, so the exporting processors that follow see the debug IDs it adds at span end.
  const spanProcessors: SpanProcessor[] = [new DebugIdSpanProcessor()]
  if (logfireConfig.sampling?.tail) {
    spanProcessors.push(
      new TailSamplingProcessor(primarySpanProcessor, logfireConfig.sampling.tail, {
        deferredProcessor: new PendingSpanProcessor(primarySpanProcessor),
      })
    )
  } else {
    spanProcessors.push(primarySpanProcessor, new PendingSpanProcessor(primarySpanProcessor))
  }
  spanProcessors.push(new ScopedSpanProcessor(getEvalsSpanProcessor(), scope))
  if (logfireConfig.sampling?.tail && logfireConfig.additionalSpanProcessors.length > 0) {
    // Tail sampling holds spans back from the primary processor, which scrubs them for everything after it.
    spanProcessors.push(new ScopedSpanProcessor(new ExportPreparationProcessor(valueLengthLimit), scope))
  }
  spanProcessors.push(...logfireConfig.additionalSpanProcessors.map((processor) => new ScopedSpanProcessor(processor, scope)))

  const headRate = logfireConfig.sampling?.head
  const headSampler =
    headRate !== undefined && headRate < 1.0 ? new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(headRate) }) : undefined
  // Under Fleet, the live sampler: the SDK's own until the Fleet policy sets a sampling rate or rules.
  const sampler = fleet === undefined ? headSampler : fleet.headSampler(headSampler ?? samplerFromEnv())

  const logProcessor = logfireLogRecordProcessor(scope)
  const logRecordProcessors = logProcessor === null ? [] : [new ScopedLogRecordProcessor(logProcessor, scope)]
  const metricReaders =
    logfireConfig.metrics === false
      ? []
      : [
          periodicMetricReader(undefined, scope),
          ...(logfireConfig.metrics !== undefined && 'additionalReaders' in logfireConfig.metrics
            ? logfireConfig.metrics.additionalReaders
            : []),
        ]

  const instrumentations = [...getNodeAutoInstrumentations(logfireConfig.nodeAutoInstrumentations), ...logfireConfig.instrumentations]

  const sdk = new NodeSDK({
    autoDetectResources: false,
    contextManager,
    idGenerator: new ULIDGenerator(),
    instrumentations,
    ...(logRecordProcessors.length > 0 ? { logRecordProcessors } : {}),
    // Always set: without it, NodeSDK builds an OTLP reader from OTEL_METRICS_EXPORTER even under `metrics: false`.
    metricReaders,
    resource,
    ...(sampler ? { sampler } : {}),
    // The limit is applied after scrubbing instead.
    ...(valueLengthLimit === undefined ? {} : { spanLimits: { attributeValueLengthLimit: Infinity } }),
    spanProcessors,
    textMapPropagator: propagator,
  })

  const runtime: ActiveRuntime = {
    displacedPropagator,
    fleet,
    instrumentations: new Set(instrumentations),
    logRecordProcessors,
    metricReaders,
    pausedInstrumentations: new Map(),
    processListeners: undefined,
    scope,
    sdk,
    shutdownPromise: undefined,
    spanProcessors,
  }
  activeRuntime = runtime
  for (const instrumentation of instrumentations) {
    instrumentationOwners.set(instrumentation, runtime)
  }
  // Marked before start() so a mid-registration throw still gets its partially
  // registered globals disabled by the next teardown. Deliberately tracks the
  // attempt rather than registration success (registerGlobal refuses duplicates
  // without throwing): last-configure-wins is the accepted policy even when the
  // host app pre-registered its own globals — see PRP 032, Unknowns & Risks.
  globalsRegistrant = runtime
  const earlierMeterProvider = metrics.getMeterProvider()
  if (!logfireConfig.distributedTracing) {
    propagation.disable()
  }
  try {
    startSdk(sdk, fleet, resource)
  } finally {
    // A start that fails, or does nothing under OTEL_SDK_DISABLED, registers no propagator in its place.
    if (displacedPropagator !== undefined && registeredPropagator() === undefined) {
      propagation.setGlobalPropagator(displacedPropagator)
    }
  }
  const meterProvider = metrics.getMeterProvider()
  // Not one that the application registered first, which the API keeps.
  if (meterProvider !== earlierMeterProvider) {
    scopeMeterProvider(meterProvider, scope)
  }
  // A disabled SDK never shuts its processors down, so they stay with the configuration that used them before.
  if (!getBooleanFromEnv('OTEL_SDK_DISABLED')) {
    for (const processor of spanProcessors) {
      if (processor instanceof ScopedSpanProcessor) {
        processor.claim()
      }
    }
  }

  // registerInstrumentations assumes instances arrive enabled from their
  // constructor, so one disabled by an earlier generation's teardown (reuse
  // after a generation gap, or a shutdown() racing this configure) stays
  // disabled unless re-enabled here; enable() is a no-op when already enabled.
  for (const instrumentation of logfireConfig.instrumentations) {
    try {
      instrumentation.enable()
    } catch (e: unknown) {
      diag.warn('logfire SDK: error enabling instrumentation', describeError(e))
    }
  }
  // Re-fetch after registration: the previous tracer permanently caches its
  // delegate, so it would keep pointing at the superseded provider.
  logfireApiConfig.tracer = trace.getTracer(logfireApiConfig.otelScope)
  diag.info('logfire: starting')

  const listeners: ProcessListeners = {
    beforeExit: () => {
      runProcessHookBestEffort(async () => {
        await shutdownBestEffort(runtime, 'beforeExit')
        diag.info('logfire SDK: shutting down')
      }, 'logfire SDK: error handling beforeExit')
    },
    SIGTERM: () => {
      runProcessHookBestEffort(async () => {
        await handleSIGTERM(runtime, listeners.SIGTERM)
      }, 'logfire SDK: error handling SIGTERM')
    },
    uncaughtExceptionMonitor: (error: unknown) => {
      try {
        diag.info('logfire: caught uncaught exception')
        try {
          reportError(UNCAUGHT_ERROR_MESSAGE, error, {})
        } catch (err: unknown) {
          diag.warn('logfire: failed to report error', describeError(err))
        }
        // `uncaughtExceptionMonitor` preserves Node's default crash behavior, so
        // async flush completion here is best-effort only.
        // eslint-disable-next-line no-void
        void forceFlushBestEffort(runtime, 'uncaughtExceptionMonitor')
      } catch (e: unknown) {
        diag.warn('logfire SDK: error handling uncaughtExceptionMonitor', describeError(e))
      }
    },
    unhandledRejection: (reason: unknown) => {
      try {
        if (isTracingSuppressed(context.active())) {
          // A report is exported as well, so a failure of the export itself goes to the diagnostic logger only.
          diag.warn('logfire: unhandled rejection while exporting', describeError(reason))
          return
        }
        diag.error('logfire: caught unhandled rejection')

        try {
          reportError(UNHANDLED_REJECTION_MESSAGE, reason, {})
        } catch (err: unknown) {
          diag.warn('logfire: failed to report error', describeError(err))
        }
        // eslint-disable-next-line no-void
        void forceFlushBestEffort(runtime, 'unhandledRejection')
      } catch (e: unknown) {
        diag.warn('logfire SDK: error handling unhandledRejection', describeError(e))
      }
    },
  }
  const hooks = logfireConfig.processHooks
  const enabled: Record<keyof ProcessListeners, boolean> = {
    beforeExit: hooks.beforeExit,
    SIGTERM: hooks.sigterm,
    uncaughtExceptionMonitor: hooks.uncaughtException,
    unhandledRejection: hooks.unhandledRejection,
  }
  const installed: Partial<ProcessListeners> = {}
  for (const event of PROCESS_LISTENER_EVENTS) {
    if (enabled[event]) {
      Object.assign(installed, { [event]: listeners[event] })
      process.on(event, listeners[event])
    }
  }
  if (Object.keys(installed).length > 0) {
    runtime.processListeners = installed
  }
}
