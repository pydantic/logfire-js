/* eslint-disable import/first */
import type { Context, ContextManager, Span } from '@opentelemetry/api'
import { context, diag, ROOT_CONTEXT, trace } from '@opentelemetry/api'
import type { Instrumentation } from '@opentelemetry/instrumentation'
import type { SpanProcessor } from '@opentelemetry/sdk-trace-web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

const mocks = vi.hoisted(() => {
  const traceExporterOptions: unknown[] = []
  const cleanupStepCalls: string[] = []
  const failures = new Map<string, unknown>()
  const browserMetricsRecorderCreateCalls: unknown[] = []
  const browserMetricsStartCalls: { options: unknown; resource: unknown }[] = []
  const browserMetricsRecorders: unknown[] = []
  const lifecycleEvents: string[] = []
  const autoInstrumentationConfigs: unknown[] = []
  const autoInstrumentations: unknown[] = []
  const longAnimationFramesStartCalls: unknown[] = []
  const registerInstrumentationCalls: { instrumentations: unknown; tracerProvider: unknown }[] = []
  const registrationFailures: unknown[] = []
  const webVitalsStartCalls: unknown[] = []
  const webTracerProviderInstances: MockWebTracerProvider[] = []
  let browserMetricsForceFlushCalls = 0
  let browserMetricsShutdownCalls = 0
  let browserMetricsStartupPromise:
    | Promise<{
        createWebVitalsMetricRecorder: (options: unknown) => unknown
        forceFlush: () => Promise<void>
        shutdown: () => Promise<void>
      }>
    | undefined
  let unregisterCalls = 0
  let longAnimationFramesShutdownCalls = 0
  let webVitalsShutdownCalls = 0
  let webVitalsStartupPromise:
    | Promise<{
        shutdown: () => Promise<void>
      }>
    | undefined

  class MockWebTracerProvider {
    options: unknown
    forceFlushCalls = 0
    shutdownCalls = 0

    constructor(options: unknown) {
      this.options = options
      webTracerProviderInstances.push(this)
      lifecycleEvents.push('providerCreate')
    }

    getTracer(name: string) {
      return {
        name,
        provider: this,
        startSpan: (spanName: string) => {
          const attributes: Record<string, unknown> = {}
          const span = {
            attributes,
            instrumentationScope: { name },
            name: spanName,
            end() {
              return undefined
            },
            isRecording() {
              return true
            },
            setAttribute(key: string, value: unknown) {
              attributes[key] = value
              return this
            },
            setAttributes(values: Record<string, unknown>) {
              Object.assign(attributes, values)
              return this
            },
          }
          const processors = (this.options as { spanProcessors: SpanProcessor[] }).spanProcessors
          for (const processor of processors) {
            processor.onStart(span as never, ROOT_CONTEXT)
          }
          return span
        },
      }
    }

    async forceFlush(): Promise<void> {
      cleanupStepCalls.push('forceFlush')
      this.forceFlushCalls++
      if (failures.has('forceFlush')) {
        throw failures.get('forceFlush')
      }
      return Promise.resolve()
    }

    async shutdown(): Promise<void> {
      cleanupStepCalls.push('shutdown')
      this.shutdownCalls++
      if (failures.has('shutdown')) {
        throw failures.get('shutdown')
      }
      return Promise.resolve()
    }
  }

  function createWebVitalsHandle(): { shutdown: () => Promise<void> } {
    return {
      async shutdown() {
        cleanupStepCalls.push('webVitalsShutdown')
        webVitalsShutdownCalls++
        return Promise.resolve()
      },
    }
  }

  function createLongAnimationFramesHandle(): { shutdown: () => Promise<void> } {
    return {
      async shutdown() {
        cleanupStepCalls.push('longAnimationFramesShutdown')
        longAnimationFramesShutdownCalls++
        return Promise.resolve()
      },
    }
  }

  function createBrowserMetricsRuntime(): {
    createWebVitalsMetricRecorder: (options: unknown) => unknown
    forceFlush: () => Promise<void>
    shutdown: () => Promise<void>
  } {
    return {
      createWebVitalsMetricRecorder(options: unknown) {
        browserMetricsRecorderCreateCalls.push(options)
        const recorder = {
          record() {
            return undefined
          },
          shutdown() {
            return undefined
          },
        }
        browserMetricsRecorders.push(recorder)
        return recorder
      },
      async forceFlush() {
        cleanupStepCalls.push('metricForceFlush')
        browserMetricsForceFlushCalls++
        if (failures.has('metricForceFlush')) {
          throw failures.get('metricForceFlush')
        }
        return Promise.resolve()
      },
      async shutdown() {
        cleanupStepCalls.push('metricShutdown')
        browserMetricsShutdownCalls++
        if (failures.has('metricShutdown')) {
          throw failures.get('metricShutdown')
        }
        return Promise.resolve()
      },
    }
  }

  return {
    MockWebTracerProvider,
    browserMetricsRecorderCreateCalls,
    browserMetricsRecorders,
    autoInstrumentationConfigs,
    autoInstrumentations,
    browserMetricsStartCalls,
    traceExporterOptions,
    cleanupStepCalls,
    createBrowserMetricsRuntime,
    createWebVitalsHandle,
    failStep(
      step: 'longAnimationFramesStart' | 'metricForceFlush' | 'metricShutdown' | 'unregister' | 'forceFlush' | 'shutdown',
      error: unknown
    ) {
      failures.set(step, error)
    },
    failNextRegistration(error: unknown) {
      registrationFailures.push(error)
    },
    get browserMetricsForceFlushCalls() {
      return browserMetricsForceFlushCalls
    },
    get browserMetricsShutdownCalls() {
      return browserMetricsShutdownCalls
    },
    get lifecycleEvents() {
      return lifecycleEvents
    },
    get longAnimationFramesShutdownCalls() {
      return longAnimationFramesShutdownCalls
    },
    get longAnimationFramesStartCalls() {
      return longAnimationFramesStartCalls
    },
    get unregisterCalls() {
      return unregisterCalls
    },
    get webVitalsShutdownCalls() {
      return webVitalsShutdownCalls
    },
    get webVitalsStartCalls() {
      return webVitalsStartCalls
    },
    getWebAutoInstrumentations(config: unknown) {
      lifecycleEvents.push('getWebAutoInstrumentations')
      autoInstrumentationConfigs.push(config)
      const instrumentation = { name: 'auto-instrumentation', config }
      autoInstrumentations.push(instrumentation)
      return [instrumentation]
    },
    registerInstrumentationCalls,
    takeRegistrationFailure() {
      return registrationFailures.shift()
    },
    reset() {
      traceExporterOptions.length = 0
      autoInstrumentationConfigs.length = 0
      autoInstrumentations.length = 0
      registerInstrumentationCalls.length = 0
      registrationFailures.length = 0
      browserMetricsForceFlushCalls = 0
      browserMetricsRecorderCreateCalls.length = 0
      browserMetricsRecorders.length = 0
      browserMetricsShutdownCalls = 0
      browserMetricsStartCalls.length = 0
      browserMetricsStartupPromise = undefined
      cleanupStepCalls.length = 0
      failures.clear()
      lifecycleEvents.length = 0
      longAnimationFramesShutdownCalls = 0
      longAnimationFramesStartCalls.length = 0
      unregisterCalls = 0
      webVitalsShutdownCalls = 0
      webVitalsStartCalls.length = 0
      webVitalsStartupPromise = undefined
      webTracerProviderInstances.length = 0
    },
    setBrowserMetricsStartupPromise(
      promise: Promise<{
        createWebVitalsMetricRecorder: (options: unknown) => unknown
        forceFlush: () => Promise<void>
        shutdown: () => Promise<void>
      }>
    ) {
      browserMetricsStartupPromise = promise
    },
    setWebVitalsStartupPromise(
      promise: Promise<{
        shutdown: () => Promise<void>
      }>
    ) {
      webVitalsStartupPromise = promise
    },
    unregister() {
      cleanupStepCalls.push('unregister')
      unregisterCalls++
      if (failures.has('unregister')) {
        throw failures.get('unregister')
      }
    },
    async startBrowserMetrics(options: unknown, resource: unknown) {
      lifecycleEvents.push('browserMetricsStart')
      browserMetricsStartCalls.push({ options, resource })
      return browserMetricsStartupPromise ?? Promise.resolve(createBrowserMetricsRuntime())
    },
    startBrowserLongAnimationFrames(options: unknown) {
      lifecycleEvents.push('longAnimationFramesStart')
      longAnimationFramesStartCalls.push(options)
      if (failures.has('longAnimationFramesStart')) {
        throw failures.get('longAnimationFramesStart')
      }
      return createLongAnimationFramesHandle()
    },
    async startBrowserWebVitals(options: unknown) {
      lifecycleEvents.push('webVitalsStart')
      webVitalsStartCalls.push(options)
      return webVitalsStartupPromise ?? Promise.resolve(createWebVitalsHandle())
    },
    webTracerProviderInstances,
  }
})

vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class MockOTLPTraceExporter {
    options: unknown

    constructor(options: unknown) {
      this.options = options
      mocks.traceExporterOptions.push(options)
    }
  },
}))

vi.mock('@opentelemetry/instrumentation', () => ({
  registerInstrumentations: (options: { instrumentations: unknown; tracerProvider: unknown }) => {
    mocks.registerInstrumentationCalls.push(options)
    const failure = mocks.takeRegistrationFailure()
    if (failure !== undefined) {
      for (const instrumentation of options.instrumentations as { enable?: () => void }[]) {
        instrumentation.enable?.()
      }
      throw failure instanceof Error ? failure : new Error('mock instrumentation registration failed', { cause: failure })
    }
    return () => {
      mocks.unregister()
    }
  },
}))

vi.mock('@opentelemetry/instrumentation-user-interaction', () => ({
  UserInteractionInstrumentation: class {
    constructor(config: unknown) {
      mocks.autoInstrumentations.push(this)
      this.config = config
    }
    config: unknown
    disable = vi.fn<() => void>()
  },
}))

vi.mock('@opentelemetry/auto-instrumentations-web', () => ({
  getWebAutoInstrumentations: (config: unknown) => mocks.getWebAutoInstrumentations(config),
}))

vi.mock('@opentelemetry/sdk-trace-web', () => ({
  BatchSpanProcessor: class MockBatchSpanProcessor {
    exporter: unknown
    config: unknown

    constructor(exporter: unknown, config: unknown) {
      this.exporter = exporter
      this.config = config
    }

    onStart(): void {
      return undefined
    }

    onEnd(): void {
      return undefined
    }
  },
  ParentBasedSampler: class MockParentBasedSampler {
    config: unknown

    constructor(config: unknown) {
      this.config = config
    }
  },
  StackContextManager: class MockStackContextManager {
    readonly name = 'mock-stack-context-manager'

    active() {
      return ROOT_CONTEXT
    }

    bind<T>(_context: unknown, target: T): T {
      return target
    }

    disable(): this {
      return this
    }

    enable(): this {
      return this
    }

    with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
      _context: unknown,
      fn: F,
      thisArg?: ThisParameterType<F>,
      ...args: A
    ): ReturnType<F> {
      return Reflect.apply(fn, thisArg, args)
    }
  },
  TraceIdRatioBasedSampler: class MockTraceIdRatioBasedSampler {
    ratio: number

    constructor(ratio: number) {
      this.ratio = ratio
    }
  },
  WebTracerProvider: mocks.MockWebTracerProvider,
}))

vi.mock('./webVitals', () => ({
  observeDocumentPage: () => undefined,
  observeNavigatedPages: () => () => undefined,
  startBrowserWebVitals: async (options: unknown) => mocks.startBrowserWebVitals(options),
}))

const routeHandoffMocks = vi.hoisted(() => {
  const tracker = { stop: () => undefined }
  return { start: vi.fn<(options: unknown) => typeof tracker>(() => tracker), tracker }
})

vi.mock('./routeHandoffs', () => ({
  ROUTE_HANDOFF_SPAN_NAME: 'route_handoff',
  startRouteHandoffs: (options: unknown) => routeHandoffMocks.start(options),
}))

vi.mock('./longAnimationFrames', () => ({
  startBrowserLongAnimationFrames: (options: unknown) => mocks.startBrowserLongAnimationFrames(options),
}))

vi.mock('./browserMetrics', () => ({
  startBrowserMetrics: async (options: unknown, resource: unknown) => mocks.startBrowserMetrics(options, resource),
}))

import {
  configureLogfireApi,
  DebugIdSpanProcessor,
  isSdkInternalError,
  Level,
  logfireApiConfig,
  markSdkInternalError,
  PendingSpanProcessor,
  TailSamplingProcessor,
} from 'logfire'

import { BrowserSessionSpanProcessor } from './BrowserSessionSpanProcessor'
import { HttpSpanNameProcessor, InteractionSpanNameProcessor } from './LogfireSpanProcessor'
import { BrowserUrlSpanProcessor } from './BrowserUrlSpanProcessor'
import { clearConfiguredBrowserSessionForTests } from './browserSession'
import { keepFailedTraces } from './errorsProfile'
import logfireBrowser, {
  configure,
  configureFrontend,
  getBrowserSessionId,
  instrument,
  startPendingSpan,
  startSpan,
  withSettings,
  withTags,
} from './index'
import type { BrowserConfigureHandle } from './index'
import { ACTIVE_CONFIGURATION_ERROR, FAILED_CLEANUP_ERROR, resetProviderLifecycleForTests } from './providerLifecycle'
import type { BrowserSessionReplayRuntime } from './sessionReplay'

afterEach(() => {
  resetProviderLifecycleForTests()
})

const originalNavigator = globalThis.navigator
const originalLocation = globalThis.location
let cleanup: BrowserConfigureHandle | undefined
type CleanupStep = 'unregister' | 'forceFlush' | 'shutdown'

function getLatestResourceAttributes(): Record<string, unknown> {
  const instance = mocks.webTracerProviderInstances[mocks.webTracerProviderInstances.length - 1]
  expect(instance).toBeDefined()
  if (instance === undefined) {
    throw new Error('expected WebTracerProvider mock instance')
  }
  return (instance.options as { resource: { attributes: Record<string, unknown> } }).resource.attributes
}

function getLatestWebTracerProvider() {
  const instance = mocks.webTracerProviderInstances[mocks.webTracerProviderInstances.length - 1]
  expect(instance).toBeDefined()
  if (instance === undefined) {
    throw new Error('expected WebTracerProvider mock instance')
  }
  return instance
}

// configure() always installs the debug ID processor first; callers inspect the pipeline after it.
function getLatestSpanProcessors(): unknown[] {
  const provider = getLatestWebTracerProvider()
  const [first, ...rest] = (provider.options as { spanProcessors: unknown[] }).spanProcessors
  expect(first).toBeInstanceOf(DebugIdSpanProcessor)
  return rest
}

function noopSpanProcessorCallback(): void {
  return undefined
}

function createTestSpanProcessor(): SpanProcessor {
  return {
    forceFlush: async () => Promise.resolve(),
    onEnd: noopSpanProcessorCallback,
    onStart: noopSpanProcessorCallback,
    shutdown: async () => Promise.resolve(),
  }
}

async function waitForConfigureMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

async function expectCleanupFailureIsMemoized(failingStep: CleanupStep) {
  const error = new Error(`${failingStep} failed`)
  mocks.failStep(failingStep, error)
  cleanup = configure({
    traceUrl: 'http://localhost:8989/client-traces',
  })

  const firstCleanup = cleanup()
  await expect(firstCleanup).rejects.toThrow(error.message)
  const cleanupError = await firstCleanup.catch((rejection: unknown) => rejection)
  expect(cleanupError).toBeInstanceOf(Error)
  expect((cleanupError as Error).cause).toBe(error)
  expect(cleanup()).toBe(firstCleanup)
  await expect(cleanup()).rejects.toThrow(error.message)

  const tracerProvider = getLatestWebTracerProvider()
  expect(mocks.unregisterCalls).toBe(1)
  expect(tracerProvider.forceFlushCalls).toBe(1)
  expect(tracerProvider.shutdownCalls).toBe(1)
  expect(mocks.cleanupStepCalls).toEqual(['unregister', 'forceFlush', 'shutdown'])
  expect(() => {
    configure({ traceUrl: 'http://localhost:8989/retry-traces' })
  }).toThrow(FAILED_CLEANUP_ERROR)

  cleanup = undefined
}

describe('browser configureFrontend', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    vi.restoreAllMocks()
  })

  const frontend = { baseUrl: 'https://logfire-eu.pydantic.dev', token: 'frontend-token' }

  it('starts the frontend signals by default and returns their cleanup handle', async () => {
    cleanup = configureFrontend(frontend)
    expect(logfireBrowser).toHaveProperty('configureFrontend', configureFrontend)
    expect(cleanup.sessionReplay).toBeUndefined()
    expect(getLatestSpanProcessors()[1]).toBeInstanceOf(BrowserUrlSpanProcessor)
    await waitForConfigureMicrotasks()
    expect(mocks.autoInstrumentationConfigs).toHaveLength(1)
    expect(mocks.webVitalsStartCalls).toHaveLength(1)
    expect(mocks.browserMetricsRecorderCreateCalls).toEqual([{}])
    const metrics = mocks.browserMetricsStartCalls[0]?.options as {
      metricUrl: string
      metricExporterHeaders: () => Record<string, string>
    }
    expect(metrics).toEqual({
      metricUrl: 'https://logfire-eu.pydantic.dev/v1/metrics',
      metricExporterHeaders: expect.any(Function) as unknown,
    })
    expect(metrics.metricExporterHeaders()).toEqual({ Authorization: 'Bearer frontend-token' })
    const traceOptions = mocks.traceExporterOptions[0] as { url: string; headers: () => Promise<Record<string, string>> }
    expect(traceOptions.url).toBe('https://logfire-eu.pydantic.dev/v1/traces')
    expect(await traceOptions.headers()).toEqual({ Authorization: 'Bearer frontend-token' })
    const provider = getLatestWebTracerProvider()
    await cleanup()
    expect(provider.shutdownCalls).toBe(1)
    expect(mocks.webVitalsShutdownCalls).toBe(1)
    expect(mocks.browserMetricsShutdownCalls).toBe(1)
  })

  it('preserves session and observer options without losing metrics defaults', async () => {
    cleanup = configureFrontend({
      ...frontend,
      rum: { session: { getUser: () => ({ id: 'frontend-user' }) }, webVitals: { reportAllChanges: true } },
      metrics: { metricReaderConfig: { exportIntervalMillis: 5000 } },
      resourceAttributes: { 'app.build': '123' },
    })
    await waitForConfigureMicrotasks()
    expect(getBrowserSessionId()).toBeTypeOf('string')
    expect(getLatestResourceAttributes()['app.build']).toBe('123')
    expect(mocks.webVitalsStartCalls).toEqual([
      {
        reportAllChanges: true,
        metrics: true,
        metricRecorder: mocks.browserMetricsRecorders[0],
        owner: { active: true, metricsSince: 0, since: 0 },
        routeHandoffs: undefined,
        sessionManager: expect.any(Object) as unknown,
        tracer: expect.any(Object) as unknown,
      },
    ])
    expect(mocks.browserMetricsRecorderCreateCalls).toEqual([{}])
    expect(mocks.browserMetricsStartCalls[0]?.options).toEqual({
      metricUrl: 'https://logfire-eu.pydantic.dev/v1/metrics',
      metricExporterHeaders: expect.any(Function) as unknown,
      metricReaderConfig: { exportIntervalMillis: 5000 },
    })
  })

  it('ignores application-owned identity options supplied by untyped callers', () => {
    const options = { ...frontend, serviceName: 'different-app', environment: 'different-environment', serviceVersion: '2.0.0' }
    cleanup = configureFrontend(options)
    const attributes = getLatestResourceAttributes()
    expect(attributes['service.name']).toBe('logfire-browser')
    expect(attributes['deployment.environment.name']).toBeUndefined()
    expect(attributes['service.version']).toBe('2.0.0')
  })

  it('can disable instrumentation and Web Vitals entirely', async () => {
    cleanup = configureFrontend({
      ...frontend,
      autoInstrumentations: false,
      rum: { webVitals: false, session: false },
      sessionReplay: false,
    })
    await waitForConfigureMicrotasks()
    expect(mocks.autoInstrumentationConfigs).toEqual([])
    expect(mocks.webVitalsStartCalls).toEqual([])
    expect(mocks.browserMetricsRecorderCreateCalls).toEqual([])
    expect(cleanup.sessionReplay).toBeUndefined()
  })

  it.each([false, true])('controls URL detail before custom exporters (captureUrlQueryAndFragment: %s)', (captureUrlQueryAndFragment) => {
    const customProcessor = {
      onStart: noopSpanProcessorCallback,
      onEnd: noopSpanProcessorCallback,
      forceFlush: async () => Promise.resolve(),
      shutdown: async () => Promise.resolve(),
    }
    cleanup = configureFrontend({ ...frontend, captureUrlQueryAndFragment, spanProcessors: [customProcessor] })
    const processors = getLatestSpanProcessors()
    expect(processors.some((processor) => processor instanceof BrowserUrlSpanProcessor)).toBe(!captureUrlQueryAndFragment)
    expect(processors.indexOf(customProcessor)).toBe(captureUrlQueryAndFragment ? 1 : 2)
  })

  it('can keep Web Vitals spans while disabling their metrics', async () => {
    cleanup = configureFrontend({ ...frontend, rum: { webVitals: { metrics: false } } })
    await waitForConfigureMicrotasks()
    expect(mocks.webVitalsStartCalls).toHaveLength(1)
    expect(mocks.browserMetricsRecorderCreateCalls).toEqual([])
  })

  it.each([{ webVitals: true }, { session: true }])('preserves metrics defaults for rum: %j', async (rum) => {
    cleanup = configureFrontend({ ...frontend, rum })
    await waitForConfigureMicrotasks()
    expect(mocks.browserMetricsRecorderCreateCalls).toEqual([{}])
  })

  it('derives the replay transport, preserves capture options, and exposes replay controls', async () => {
    const flush = vi.fn<() => Promise<void>>(async () => Promise.resolve())
    const stop = vi.fn<() => Promise<void>>(async () => Promise.resolve())
    const startSessionReplay = vi.fn<(options: unknown) => BrowserSessionReplayRuntime>(() => ({
      mode: 'full' as const,
      recording: true,
      flush,
      stop,
      getSessionId: () => 'session',
    }))
    const load = vi.fn<() => Promise<{ startSessionReplay: typeof startSessionReplay }>>(async () =>
      Promise.resolve({ startSessionReplay })
    )
    cleanup = configureFrontend({ ...frontend, sessionReplay: { load, maskAllText: false, sessionSampleRate: 0.25 } })
    expect(cleanup.sessionReplay).toBeDefined()
    await waitForConfigureMicrotasks()
    expect(load).toHaveBeenCalledTimes(1)
    const replay = startSessionReplay.mock.calls[0]?.[0] as {
      replayUrl: string
      headers: () => Record<string, string>
      maskAllText: boolean
      sessionSampleRate: number
    }
    expect(replay.replayUrl).toBe('https://logfire-eu.pydantic.dev/v1/replay')
    expect(replay.headers()).toEqual({ Authorization: 'Bearer frontend-token' })
    expect(replay.maskAllText).toBe(false)
    expect(replay.sessionSampleRate).toBe(0.25)
    await cleanup.sessionReplay?.flush()
    expect(flush).toHaveBeenCalledTimes(1)
    await cleanup()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('forwards reported errors to replay and leaves global errors to the browser SDK', async () => {
    const captureError = vi.fn<(error: unknown) => void>()
    const startSessionReplay = vi.fn<(options: unknown) => BrowserSessionReplayRuntime>(() => ({
      mode: 'buffer' as const,
      recording: true,
      captureError,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
      getSessionId: () => 'session',
    }))
    cleanup = configureFrontend({ ...frontend, sessionReplay: { load: () => ({ startSessionReplay }) } })
    await waitForConfigureMicrotasks()
    const replay = startSessionReplay.mock.calls[0]?.[0] as { captureGlobalErrors?: boolean }
    expect(replay.captureGlobalErrors).toBe(false)

    // The mocked tracer cannot record exceptions, so the reportError() hook is called directly.
    const error = new Error('handled')
    logfireApiConfig.onReportError?.(error)
    expect(captureError.mock.calls).toEqual([[error]])

    await cleanup()
    cleanup = undefined
    expect(logfireApiConfig.onReportError).toBeUndefined()
  })

  it('forwards up to ten errors reported while replay loads, with the time they occurred', async () => {
    const captureError = vi.fn<(error: unknown, options?: { timestamp?: number }) => void>()
    let releaseLoad!: () => void
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve
    })
    const startSessionReplay = vi.fn<(options: unknown) => BrowserSessionReplayRuntime>(() => ({
      mode: 'buffer' as const,
      recording: true,
      captureError,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
      getSessionId: () => 'session',
    }))
    cleanup = configureFrontend({
      ...frontend,
      sessionReplay: {
        load: async () => {
          await loadGate
          return { startSessionReplay }
        },
      },
    })
    vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const startupError = new Error('startup failed')
    startupError.stack = 'STACK'
    logfireApiConfig.onReportError?.(startupError)
    for (let index = 0; index < 10; index++) {
      logfireApiConfig.onReportError?.(`later ${String(index)}`)
    }
    expect(captureError).not.toHaveBeenCalled()

    releaseLoad()
    await waitForConfigureMicrotasks()

    expect(captureError.mock.calls).toEqual([
      [{ message: 'startup failed', stack: 'STACK' }, { timestamp: 1_000 }],
      ...Array.from({ length: 9 }, (_, index) => [`later ${String(index)}`, { timestamp: 1_000 }]),
    ])
    const afterStart = new Error('after start')
    logfireApiConfig.onReportError?.(afterStart)
    expect(captureError.mock.lastCall).toEqual([afterStart])
  })

  it('discards errors held for replay when replay stops or fails to start', async () => {
    const captureError = vi.fn<(error: unknown) => void>()
    let releaseLoad!: () => void
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve
    })
    cleanup = configureFrontend({
      ...frontend,
      sessionReplay: {
        load: async () => {
          await loadGate
          return {
            startSessionReplay: () => ({
              mode: 'buffer' as const,
              recording: true,
              captureError,
              flush: async () => Promise.resolve(),
              stop: async () => Promise.resolve(),
              getSessionId: () => 'session',
            }),
          }
        },
      },
    })

    logfireApiConfig.onReportError?.(new Error('before stop'))
    const stopped = cleanup.sessionReplay?.stop()
    releaseLoad()
    await stopped

    expect(captureError).not.toHaveBeenCalled()
  })

  it('does not forward an error reported while replay handles another one', async () => {
    const captureError = vi.fn<(error: unknown) => void>((error) => {
      // An application that reports replay failures from sessionReplay.onError re-enters the hook.
      logfireApiConfig.onReportError?.(new Error(`failed to capture ${String(error)}`))
    })
    const startSessionReplay = vi.fn<(options: unknown) => BrowserSessionReplayRuntime>(() => ({
      mode: 'buffer' as const,
      recording: true,
      captureError,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
      getSessionId: () => 'session',
    }))
    cleanup = configureFrontend({ ...frontend, sessionReplay: { load: () => ({ startSessionReplay }) } })
    await waitForConfigureMicrotasks()
    const error = new Error('handled')

    logfireApiConfig.onReportError?.(error)
    logfireApiConfig.onReportError?.(error)

    expect(captureError.mock.calls).toEqual([[error], [error]])
  })

  it('keeps calling an existing reportError() hook and restores it on cleanup', async () => {
    const existingHook = vi.fn<(error: unknown) => void>()
    logfireApiConfig.onReportError = existingHook
    try {
      cleanup = configureFrontend(frontend)
      const error = new Error('handled')

      logfireApiConfig.onReportError(error)
      await cleanup()
      cleanup = undefined

      expect(existingHook.mock.calls).toEqual([[error]])
      expect(logfireApiConfig.onReportError).toBe(existingHook)
    } finally {
      logfireApiConfig.onReportError = undefined
    }
  })

  it('lets replay capture global errors itself when the browser SDK does not', async () => {
    const startSessionReplay = vi.fn<(options: unknown) => BrowserSessionReplayRuntime>(() => ({
      mode: 'full' as const,
      recording: true,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
      getSessionId: () => 'session',
    }))
    cleanup = configureFrontend({ ...frontend, captureGlobalErrors: false, sessionReplay: { load: () => ({ startSessionReplay }) } })
    await waitForConfigureMicrotasks()

    const replay = startSessionReplay.mock.calls[0]?.[0] as { captureGlobalErrors?: boolean }
    expect(replay.captureGlobalErrors).toBeUndefined()
    // A replay package without captureError() must not break reportError().
    expect(() => {
      logfireApiConfig.onReportError?.(new Error('handled'))
    }).not.toThrow()
  })

  it('keeps only failed traces and turns off performance signals with the errors profile', async () => {
    const startSessionReplay = vi.fn<(options: unknown) => BrowserSessionReplayRuntime>(() => ({
      mode: 'buffer' as const,
      recording: true,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
      getSessionId: () => 'session',
    }))
    cleanup = configureFrontend({ ...frontend, profile: 'errors', sessionReplay: { load: () => ({ startSessionReplay }) } })
    await waitForConfigureMicrotasks()

    const tailProcessor = getLatestSpanProcessors().at(-1)
    expect(tailProcessor).toBeInstanceOf(TailSamplingProcessor)
    expect((tailProcessor as { tail?: unknown }).tail).toBe(keepFailedTraces)
    const autoConfig = mocks.autoInstrumentationConfigs[0] as Record<string, unknown>
    expect(autoConfig['@opentelemetry/instrumentation-document-load']).toEqual({ enabled: false })
    expect(mocks.webVitalsStartCalls).toEqual([])
    expect(mocks.browserMetricsStartCalls).toEqual([])
    const replay = startSessionReplay.mock.calls[0]?.[0] as { onErrorSampleRate?: number; sessionSampleRate?: number }
    expect(replay.sessionSampleRate).toBe(0)
    expect(replay.onErrorSampleRate).toBeUndefined()
  })

  it('lets explicit options take precedence over the errors profile', async () => {
    const startSessionReplay = vi.fn<(options: unknown) => BrowserSessionReplayRuntime>(() => ({
      mode: 'full' as const,
      recording: true,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
      getSessionId: () => 'session',
    }))
    const tail = () => 1
    cleanup = configureFrontend({
      ...frontend,
      autoInstrumentations: true,
      profile: 'errors',
      rum: { webVitals: true },
      sampling: { tail },
      sessionReplay: { load: () => ({ startSessionReplay }), sessionSampleRate: 0.25 },
    })
    await waitForConfigureMicrotasks()

    expect((getLatestSpanProcessors().at(-1) as { tail?: unknown }).tail).toBe(tail)
    const autoConfig = mocks.autoInstrumentationConfigs[0] as Record<string, unknown>
    expect(autoConfig['@opentelemetry/instrumentation-document-load']).toBeUndefined()
    expect(mocks.webVitalsStartCalls).toHaveLength(1)
    expect(mocks.browserMetricsStartCalls).toHaveLength(1)
    const replay = startSessionReplay.mock.calls[0]?.[0] as { sessionSampleRate?: number }
    expect(replay.sessionSampleRate).toBe(0.25)
  })

  it('sends replay to a separate frontend application without changing trace or metric exports', async () => {
    const startSessionReplay = vi.fn<(options: unknown) => BrowserSessionReplayRuntime>(() => ({
      mode: 'full' as const,
      recording: true,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
      getSessionId: () => 'session',
    }))
    cleanup = configureFrontend({
      ...frontend,
      sessionReplay: {
        load: async () => {
          await Promise.resolve()
          return { startSessionReplay }
        },
        destination: { baseUrl: 'https://logfire-staging.example', token: 'staging-replay-token' },
      },
    })
    await waitForConfigureMicrotasks()

    const replay = startSessionReplay.mock.calls[0]?.[0] as {
      replayUrl: string
      headers: () => Record<string, string>
      destination?: unknown
    }
    expect(replay.replayUrl).toBe('https://logfire-staging.example/v1/replay')
    expect(replay.headers()).toEqual({ Authorization: 'Bearer staging-replay-token' })
    expect(replay.destination).toBeUndefined()
    const traceOptions = mocks.traceExporterOptions[0] as { url: string; headers: () => Promise<Record<string, string>> }
    expect(traceOptions.url).toBe('https://logfire-eu.pydantic.dev/v1/traces')
    expect(await traceOptions.headers()).toEqual({ Authorization: 'Bearer frontend-token' })
    const metrics = mocks.browserMetricsStartCalls[0]?.options as {
      metricUrl: string
      metricExporterHeaders: () => Record<string, string>
    }
    expect(metrics.metricUrl).toBe('https://logfire-eu.pydantic.dev/v1/metrics')
    expect(metrics.metricExporterHeaders()).toEqual({ Authorization: 'Bearer frontend-token' })
  })

  it('rejects an invalid replay destination before starting browser instrumentation', () => {
    expect(() =>
      configureFrontend({
        ...frontend,
        sessionReplay: {
          load: async () => {
            await Promise.resolve()
            throw new Error('must not load')
          },
          destination: { baseUrl: 'https://logfire-staging.example/query', token: 'staging-replay-token' },
        },
      })
    ).toThrow('logfire-browser: session replay frontend application baseUrl must be an HTTP(S) origin')
    expect(mocks.traceExporterOptions).toEqual([])
  })

  it.each(['', undefined, 1])('rejects an invalid replay destination token before starting browser instrumentation', (token) => {
    const load = vi.fn<() => Promise<never>>(async () => {
      await Promise.resolve()
      throw new Error('must not load')
    })
    expect(() =>
      configureFrontend({
        ...frontend,
        sessionReplay: {
          load,
          destination: {
            baseUrl: 'https://logfire-staging.example',
            token: token as unknown as string,
          },
        },
      })
    ).toThrow('logfire-browser: session replay frontend application token must not be empty')
    expect(load).not.toHaveBeenCalled()
    expect(mocks.traceExporterOptions).toEqual([])
  })
})

describe('browser configure resource attributes', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null, scrubbing: {} })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    vi.restoreAllMocks()
  })

  it('adds configured resource attributes to the WebTracerProvider resource', () => {
    cleanup = configure({
      resourceAttributes: {
        'app.installation.id': 'install-123',
        'service.namespace': 'my-company',
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(getLatestResourceAttributes()).toMatchObject({
      'app.installation.id': 'install-123',
      'browser.language': 'en-US',
      'service.name': 'logfire-browser',
      'service.namespace': 'my-company',
      'service.version': '0.0.1',
      'telemetry.sdk.name': 'logfire-browser',
    })
  })

  it('keeps browser defaults ahead of generic resource attributes', () => {
    cleanup = configure({
      resourceAttributes: {
        'service.name': 'generic-service',
        'service.version': '0.0.1',
        'telemetry.sdk.name': 'custom-sdk',
      },
      serviceName: 'configured-service',
      serviceVersion: '1.2.3',
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(getLatestResourceAttributes()).toMatchObject({
      'service.name': 'configured-service',
      'service.version': '1.2.3',
      'telemetry.sdk.name': 'logfire-browser',
    })
  })

  it('passes baggage span attributes config to the shared API', () => {
    cleanup = configure({
      baggage: {
        spanAttributes: ['tenant'],
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(logfireApiConfig.baggage).toEqual({ spanAttributes: ['tenant'] })
  })

  it('passes minLevel config to the shared API', () => {
    cleanup = configure({
      minLevel: 'warning',
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(logfireApiConfig.minLevel).toBe(Level.Warning)
  })

  it('passes jsonSchema config to the shared API', () => {
    cleanup = configure({
      jsonSchema: 'basic',
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(logfireApiConfig.jsonSchema).toBe('basic')
  })

  it('passes scrubbing safe keys to the shared API', () => {
    cleanup = configure({
      scrubbing: { safeKeyPrefixes: ['app.checkout.'], safeKeys: ['app.result'] },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const { scrubber } = logfireApiConfig
    expect(['app.result', 'app.checkout.step', 'app.label'].map((key) => scrubber.isSafeAttributeKey?.(key))).toEqual([true, true, false])
  })
})

describe('browser pending spans', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    vi.restoreAllMocks()
  })

  it('does not install automatic pending spans in the default processor pipeline', () => {
    cleanup = configure({
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors.some((processor) => processor instanceof PendingSpanProcessor)).toBe(false)
  })

  it('does not install automatic pending spans in the head-sampled processor pipeline', () => {
    cleanup = configure({
      sampling: { head: 0.5 },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors.some((processor) => processor instanceof PendingSpanProcessor)).toBe(false)
  })

  it.each([
    [0, 0],
    [0.5, 0.5],
    [1, undefined],
  ])('uses a sampling.head of %s', (head, expectedRatio) => {
    const diagWarn = vi.spyOn(diag, 'warn').mockImplementation(() => undefined)
    cleanup = configure({ sampling: { head }, traceUrl: 'http://localhost:8989/client-traces' })

    const { sampler } = getLatestWebTracerProvider().options as { sampler?: { config: { root: { ratio: number } } } }
    expect(sampler?.config.root.ratio).toBe(expectedRatio)
    expect(diagWarn).not.toHaveBeenCalled()
  })

  it.each([10, 1.5, -0.1, Number.NaN, Number.POSITIVE_INFINITY])('warns and keeps every trace for a sampling.head of %s', (head) => {
    const diagWarn = vi.spyOn(diag, 'warn').mockImplementation(() => undefined)
    cleanup = configure({ sampling: { head }, traceUrl: 'http://localhost:8989/client-traces' })

    expect((getLatestWebTracerProvider().options as { sampler?: unknown }).sampler).toBeUndefined()
    expect(diagWarn).toHaveBeenCalledWith(
      `logfire-browser: ignoring sampling.head ${String(head)}; expected a number between 0 and 1, so every trace is kept`
    )
  })

  it('does not install automatic or deferred pending spans in the tail-sampled processor pipeline', () => {
    cleanup = configure({
      sampling: { tail: () => 0.0 },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors.some((processor) => processor instanceof PendingSpanProcessor)).toBe(false)
    expect(spanProcessors[0]).toBeInstanceOf(HttpSpanNameProcessor)
    expect(spanProcessors[1]).toBeInstanceOf(InteractionSpanNameProcessor)
    expect(spanProcessors[2]).toBeInstanceOf(TailSamplingProcessor)
    expect((spanProcessors[2] as { deferredProcessor?: unknown }).deferredProcessor).toBeUndefined()
  })

  it('re-exports startPendingSpan from the shared API', () => {
    expect(typeof startPendingSpan).toBe('function')
    expect(logfireBrowser.startPendingSpan).toBe(startPendingSpan)
  })

  it('re-exports getBrowserSessionId from the browser session API', () => {
    expect(typeof getBrowserSessionId).toBe('function')
  })

  it('re-exports instrument from the shared API', () => {
    expect(logfireBrowser.instrument).toBe(instrument)
  })

  it('re-exports scoped client helpers from the shared API', () => {
    expect(logfireBrowser.withSettings).toBe(withSettings)
    expect(logfireBrowser.withTags).toBe(withTags)
  })
})

describe('browser span processors', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    vi.restoreAllMocks()
  })

  it('passes custom span processors before the built-in Logfire processor', () => {
    const customProcessor = createTestSpanProcessor()
    cleanup = configure({
      spanProcessors: [customProcessor],
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors[0]).toBe(customProcessor)
    expect(spanProcessors[1]).toBeInstanceOf(HttpSpanNameProcessor)
    expect(spanProcessors[2]).toBeInstanceOf(InteractionSpanNameProcessor)
    expect(spanProcessors).toHaveLength(4)
  })

  it('routes a cached global tracer and manual tracer through A, inactive, and B', async () => {
    const cachedGlobalTracer = trace.getTracer('cached-public-configure')
    const aStarts = vi.fn<SpanProcessor['onStart']>()
    const bStarts = vi.fn<SpanProcessor['onStart']>()
    const aProcessor = { ...createTestSpanProcessor(), onStart: aStarts }
    const bProcessor = { ...createTestSpanProcessor(), onStart: bStarts }

    const cleanupA = configure({
      resourceAttributes: { generation: 'A' },
      rum: { webVitals: true },
      spanProcessors: [aProcessor],
      traceUrl: 'http://localhost:8989/traces-a',
    })
    cachedGlobalTracer.startSpan('cached-a').end()
    startSpan('manual-a').end()
    const webVitalsTracerA = (mocks.webVitalsStartCalls[0] as { tracer: { startSpan: (name: string) => { end: () => void } } }).tracer
    webVitalsTracerA.startSpan('web-vital-a').end()
    await cleanupA()

    expect(cachedGlobalTracer.startSpan('inactive').isRecording()).toBe(false)
    expect(startSpan('manual-inactive').isRecording()).toBe(false)

    cleanup = configure({
      resourceAttributes: { generation: 'B' },
      rum: { webVitals: true },
      spanProcessors: [bProcessor],
      traceUrl: 'http://localhost:8989/traces-b',
    })
    cachedGlobalTracer.startSpan('cached-b').end()
    startSpan('manual-b').end()
    const webVitalsTracerB = (mocks.webVitalsStartCalls[1] as { tracer: { startSpan: (name: string) => { end: () => void } } }).tracer
    webVitalsTracerB.startSpan('web-vital-b').end()

    expect(aStarts).toHaveBeenCalledTimes(3)
    expect(bStarts).toHaveBeenCalledTimes(3)
    expect(mocks.webVitalsStartCalls).toHaveLength(2)
    expect(getLatestResourceAttributes()['generation']).toBe('B')
  })

  it('rejects active and cleaning overlap without creating a second provider', async () => {
    let releaseWebVitals!: (handle: { shutdown: () => Promise<void> }) => void
    mocks.setWebVitalsStartupPromise(
      new Promise((resolve) => {
        releaseWebVitals = resolve
      })
    )
    const cleanupA = configure({
      rum: { webVitals: true },
      traceUrl: 'http://localhost:8989/traces-a',
    })

    expect(() => {
      configure({ traceUrl: 'http://localhost:8989/active-overlap' })
    }).toThrow(ACTIVE_CONFIGURATION_ERROR)
    expect(mocks.webTracerProviderInstances).toHaveLength(1)

    const pendingCleanup = cleanupA()
    expect(() => {
      configure({ traceUrl: 'http://localhost:8989/cleaning-overlap' })
    }).toThrow(ACTIVE_CONFIGURATION_ERROR)
    expect(mocks.webTracerProviderInstances).toHaveLength(1)

    releaseWebVitals({ shutdown: async () => Promise.resolve() })
    await pendingCleanup
    cleanup = configure({ traceUrl: 'http://localhost:8989/traces-b' })
    expect(mocks.webTracerProviderInstances).toHaveLength(2)
  })

  it('leaves shared API settings unchanged when external context rejects an explicit manager', () => {
    const applicationManager = createMockContextManager()
    const candidate = createMockContextManager()
    const candidateEnable = vi.spyOn(candidate, 'enable')
    const candidateDisable = vi.spyOn(candidate, 'disable')
    expect(context.setGlobalContextManager(applicationManager)).toBe(true)
    applicationManager.enable()
    configureLogfireApi({ baggage: { spanAttributes: ['existing'] }, minLevel: 'warning' })
    const originalScrubber = logfireApiConfig.scrubber
    const originalMinLevel = logfireApiConfig.minLevel

    expect(() => {
      configure({
        baggage: { spanAttributes: ['replacement'] },
        contextManager: candidate,
        minLevel: 'fatal',
        scrubbing: false,
        traceUrl: 'http://localhost:8989/rejected-context',
      })
    }).toThrow('omit contextManager')

    expect(candidateEnable).not.toHaveBeenCalled()
    expect(candidateDisable).not.toHaveBeenCalled()
    expect(logfireApiConfig.baggage.spanAttributes).toEqual(['existing'])
    expect(logfireApiConfig.minLevel).toBe(originalMinLevel)
    expect(logfireApiConfig.scrubber).toBe(originalScrubber)
    expect(mocks.webTracerProviderInstances).toHaveLength(0)
  })

  it('restores shared settings and settles provider/session rollback before permitting retry', async () => {
    configureLogfireApi({ baggage: { spanAttributes: ['existing'] }, jsonSchema: 'basic', minLevel: 'warning' })
    const sharedApiConfigBefore = {
      baggage: logfireApiConfig.baggage,
      enableErrorFingerprinting: logfireApiConfig.enableErrorFingerprinting,
      jsonSchema: logfireApiConfig.jsonSchema,
      minLevel: logfireApiConfig.minLevel,
      scrubber: logfireApiConfig.scrubber,
      tracer: logfireApiConfig.tracer,
    }
    expect(() => {
      configure({
        baggage: { spanAttributes: ['replacement'] },
        jsonSchema: false,
        minLevel: 'fatal',
        rum: { session: true },
        scrubbing: { extraPatterns: ['['] },
        traceUrl: 'http://localhost:8989/invalid-scrubbing',
      })
    }).toThrow('Invalid regular expression')

    expect(mocks.webTracerProviderInstances).toHaveLength(1)
    expect(mocks.webTracerProviderInstances[0]?.shutdownCalls).toBe(1)
    expect(getBrowserSessionId()).toBeUndefined()
    expect(logfireApiConfig).toMatchObject(sharedApiConfigBefore)
    expect(() => {
      configure({ traceUrl: 'http://localhost:8989/retry-before-rollback-settles' })
    }).toThrow(ACTIVE_CONFIGURATION_ERROR)

    await waitForConfigureMicrotasks()
    cleanup = configure({ traceUrl: 'http://localhost:8989/retry-after-rollback' })
    expect(mocks.webTracerProviderInstances).toHaveLength(2)
  })

  it.each([
    ['an SDK failure', markSdkInternalError(new Error('sdk cleanup failed')), true],
    ['an application failure', new Error('processor shutdown failed'), false],
  ])('keeps the origin of %s when cleanup wraps it', async (_name, failure, sdkInternal) => {
    mocks.failStep('shutdown', failure)
    const failingCleanup = configure({ traceUrl: 'http://localhost:8989/failing-cleanup' })

    const cleanupError = await failingCleanup().catch((rejection: unknown) => rejection)

    expect((cleanupError as Error).cause).toBe(failure)
    expect(isSdkInternalError(cleanupError)).toBe(sdkInternal)
  })

  it('makes failed synchronous setup rollback terminal when provider shutdown rejects', async () => {
    mocks.failStep('shutdown', new Error('setup rollback shutdown failed'))
    expect(() => {
      configure({
        scrubbing: { extraPatterns: ['['] },
        traceUrl: 'http://localhost:8989/failed-setup-rollback',
      })
    }).toThrow('Invalid regular expression')

    await waitForConfigureMicrotasks()
    expect(() => {
      configure({ traceUrl: 'http://localhost:8989/retry-after-failed-setup-rollback' })
    }).toThrow(FAILED_CLEANUP_ERROR)
  })

  it('keeps tail sampling scoped to the built-in Logfire processor', () => {
    const customProcessor = createTestSpanProcessor()
    cleanup = configure({
      sampling: { tail: () => 0.0 },
      spanProcessors: [customProcessor],
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors[0]).toBe(customProcessor)
    expect(spanProcessors[1]).toBeInstanceOf(HttpSpanNameProcessor)
    expect(spanProcessors[2]).toBeInstanceOf(InteractionSpanNameProcessor)
    expect(spanProcessors[3]).toBeInstanceOf(TailSamplingProcessor)
  })

  it('does not install the browser session processor by default', () => {
    cleanup = configure({
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors.some((processor) => processor instanceof BrowserSessionSpanProcessor)).toBe(false)
  })

  it('does not install the browser session processor when rum.session is false', () => {
    cleanup = configure({
      rum: { session: false },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors.some((processor) => processor instanceof BrowserSessionSpanProcessor)).toBe(false)
  })

  it('installs the browser session processor before custom processors', () => {
    const customProcessor = createTestSpanProcessor()
    cleanup = configure({
      rum: { session: true },
      spanProcessors: [customProcessor],
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors[0]).toBeInstanceOf(BrowserSessionSpanProcessor)
    expect(spanProcessors[1]).toBe(customProcessor)
    expect(spanProcessors[2]).toBeInstanceOf(HttpSpanNameProcessor)
    expect(spanProcessors[3]).toBeInstanceOf(InteractionSpanNameProcessor)
    expect(spanProcessors).toHaveLength(5)
  })

  it('exports stable page URL attributes through public configure and tracing boundaries', async () => {
    const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location')
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { href: 'https://example.com/dashboard?token=secret#recent' },
    })

    const exercise = async (session: NonNullable<NonNullable<Parameters<typeof configure>[0]['rum']>['session']>) => {
      let observed: Record<string, unknown> | undefined
      const observer = createTestSpanProcessor()
      observer.onStart = (span) => {
        observed = { ...(span as unknown as { attributes: Record<string, unknown> }).attributes }
      }
      cleanup = configure({
        rum: { session },
        spanProcessors: [observer],
        traceUrl: 'http://localhost:8989/client-traces',
      })
      trace.getTracer('public-consumer').startSpan('page view').end()
      await cleanup()
      cleanup = undefined
      clearConfiguredBrowserSessionForTests()
      return observed
    }

    try {
      const defaultAttributes = await exercise(true)
      expect(defaultAttributes).toMatchObject({
        'logfire.page.url.full': 'https://example.com/dashboard',
        'logfire.page.url.path': '/dashboard',
      })
      expect(defaultAttributes).not.toHaveProperty('url.full')
      expect(defaultAttributes).not.toHaveProperty('url.path')

      const rawAttributes = await exercise({
        urlAttributes: (url) => ({ full: url.href, path: url.pathname }),
      })
      expect(rawAttributes).toMatchObject({
        'logfire.page.url.full': 'https://example.com/dashboard?token=secret#recent',
        'logfire.page.url.path': '/dashboard',
      })

      const sanitizedAttributes = await exercise({
        urlAttributes: (url) => ({ full: `${url.origin}${url.pathname}`, path: '/custom-page' }),
      })
      expect(sanitizedAttributes).toMatchObject({
        'logfire.page.url.full': 'https://example.com/dashboard',
        'logfire.page.url.path': '/custom-page',
      })

      const disabledAttributes = await exercise({ urlAttributes: false })
      expect(disabledAttributes).not.toHaveProperty('logfire.page.url.full')
      expect(disabledAttributes).not.toHaveProperty('logfire.page.url.path')
    } finally {
      if (locationDescriptor === undefined) {
        Reflect.deleteProperty(globalThis, 'location')
      } else {
        Object.defineProperty(globalThis, 'location', locationDescriptor)
      }
    }
  })

  it('lazily creates a configured browser session id before the first span', () => {
    cleanup = configure({
      rum: { session: true },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(getBrowserSessionId()).toEqual(expect.any(String))
  })

  it('resolves instrumentation factories after provider registration', () => {
    const preconstructedInstrumentation = { name: 'preconstructed' } as unknown as Instrumentation
    const factoryInstrumentation = { name: 'factory' } as unknown as Instrumentation
    const factory = vi.fn<() => Instrumentation[]>(() => {
      mocks.lifecycleEvents.push('instrumentationFactory')
      return [factoryInstrumentation]
    })

    cleanup = configure({
      instrumentations: [preconstructedInstrumentation, factory],
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(factory).toHaveBeenCalledTimes(1)
    expect(mocks.lifecycleEvents).toEqual(['providerCreate', 'instrumentationFactory'])
    expect(mocks.registerInstrumentationCalls[0]).toEqual({
      instrumentations: [preconstructedInstrumentation],
      tracerProvider: expect.any(Object) as unknown,
    })
    expect(mocks.registerInstrumentationCalls[1]).toEqual({
      instrumentations: [factoryInstrumentation],
      tracerProvider: expect.any(Object) as unknown,
    })
  })

  it('contains a throwing instrumentation factory and continues with later groups', async () => {
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const goodInstrumentation = { name: 'good' } as unknown as Instrumentation
    const factoryError = new Error('factory failed')
    const coreSpanStart = vi.fn<SpanProcessor['onStart']>()
    const observer = { ...createTestSpanProcessor(), onStart: coreSpanStart }

    cleanup = configure({
      instrumentations: [
        () => {
          throw factoryError
        },
        goodInstrumentation,
      ],
      spanProcessors: [observer],
      traceUrl: 'http://localhost:8989/client-traces',
    })
    trace.getTracer('consumer-after-factory-failure').startSpan('still works').end()

    expect(mocks.registerInstrumentationCalls.at(-1)).toEqual({
      instrumentations: [goodInstrumentation],
      tracerProvider: expect.any(Object) as unknown,
    })
    expect(coreSpanStart).toHaveBeenCalledTimes(1)
    expect(diagError).toHaveBeenCalledWith('logfire-browser: failed to start configured browser instrumentation group', factoryError)
    await expect(cleanup()).resolves.toBeUndefined()
    cleanup = undefined
  })

  it('disables a group whose registration throws and keeps later groups configured', async () => {
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const registrationError = new Error('registration failed')
    const enable = vi.fn<() => void>()
    const disable = vi.fn<() => void>()
    const failedInstrumentation = { disable, enable, name: 'failed' } as unknown as Instrumentation
    const goodInstrumentation = { name: 'good' } as unknown as Instrumentation
    const coreSpanStart = vi.fn<SpanProcessor['onStart']>()
    const observer = { ...createTestSpanProcessor(), onStart: coreSpanStart }
    mocks.failNextRegistration(registrationError)

    cleanup = configure({
      instrumentations: [failedInstrumentation, goodInstrumentation],
      spanProcessors: [observer],
      traceUrl: 'http://localhost:8989/client-traces',
    })
    trace.getTracer('consumer-after-registration-failure').startSpan('still works').end()

    expect(enable).toHaveBeenCalledTimes(1)
    expect(disable).toHaveBeenCalledTimes(1)
    expect(mocks.registerInstrumentationCalls.at(-1)).toEqual({
      instrumentations: [goodInstrumentation],
      tracerProvider: expect.any(Object) as unknown,
    })
    expect(coreSpanStart).toHaveBeenCalledTimes(1)
    expect(diagError).toHaveBeenCalledWith('logfire-browser: failed to start configured browser instrumentation group', registrationError)
    await expect(cleanup()).resolves.toBeUndefined()
    cleanup = undefined
  })

  it('registers first-class browser auto-instrumentations after the provider, before configure returns', () => {
    cleanup = configure({
      autoInstrumentations: {
        '@opentelemetry/instrumentation-fetch': { enabled: true },
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(mocks.lifecycleEvents).toEqual(['providerCreate', 'getWebAutoInstrumentations'])
    expect(mocks.autoInstrumentationConfigs).toHaveLength(1)
    const autoConfig = mocks.autoInstrumentationConfigs[0] as Record<string, { enabled?: boolean; ignoreUrls?: (string | RegExp)[] }>
    expect(autoConfig['@opentelemetry/instrumentation-fetch']?.enabled).toBe(true)
    expect(autoConfig['@opentelemetry/instrumentation-user-interaction']).toEqual({ enabled: false })
    expect(mocks.autoInstrumentations[1]).toMatchObject({ config: { enabled: false } })
    expect(
      autoConfig['@opentelemetry/instrumentation-fetch']?.ignoreUrls?.some(
        (url) => url instanceof RegExp && url.test('http://localhost:8989/client-traces')
      )
    ).toBe(true)
    expect(
      autoConfig['@opentelemetry/instrumentation-xml-http-request']?.ignoreUrls?.some(
        (url) => url instanceof RegExp && url.test('http://localhost:8989/client-traces')
      )
    ).toBe(true)
    expect(mocks.registerInstrumentationCalls[1]).toEqual({
      instrumentations: mocks.autoInstrumentations,
      tracerProvider: expect.any(Object) as unknown,
    })
  })

  it.each([
    [{}, true],
    [{ detail: 'summary' as const }, true],
    [{ detail: 'full' as const }, false],
  ])('maps resource timing detail to document-load network events', async (resourceTiming, ignoreNetworkEvents) => {
    cleanup = configure({
      autoInstrumentations: true,
      resourceTiming,
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    const config = mocks.autoInstrumentationConfigs.at(-1) as Record<string, { ignoreNetworkEvents?: boolean }>
    expect(config['@opentelemetry/instrumentation-document-load']?.ignoreNetworkEvents).toBe(ignoreNetworkEvents)
  })

  it.each([
    [null, 'logfire-browser: resourceTiming must be an object'],
    [true, 'logfire-browser: resourceTiming must be an object'],
    [{ detail: 'verbose' }, 'logfire-browser: resourceTiming.detail must be "summary" or "full"'],
  ])('rejects invalid resource timing config before provider activation', (resourceTiming, expectedError) => {
    expect(() =>
      configure({
        autoInstrumentations: true,
        resourceTiming: resourceTiming as never,
        traceUrl: 'http://localhost:8989/client-traces',
      })
    ).toThrow(expectedError)
    expect(mocks.lifecycleEvents).toEqual([])
  })

  it('preserves raw document-load configuration unless the first-class policy owns the network detail', async () => {
    const documentLoad = vi.fn<(span: Span) => void>()
    const documentFetch = vi.fn<(span: Span) => void>()
    const resourceFetch = vi.fn<(span: Span, resource: PerformanceResourceTiming) => void>()
    const documentLoadConfig = {
      applyCustomAttributesOnSpan: { documentFetch, documentLoad, resourceFetch },
      enabled: false,
      ignoreNetworkEvents: false,
      ignorePerformancePaintEvents: true,
      semconvStabilityOptIn: 'http',
    }
    const autoInstrumentations = {
      '@opentelemetry/instrumentation-document-load': documentLoadConfig,
    }

    cleanup = configure({
      autoInstrumentations,
      resourceTiming: { detail: 'summary' },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    const resolved = (
      mocks.autoInstrumentationConfigs.at(-1) as Record<
        string,
        {
          applyCustomAttributesOnSpan?: unknown
          enabled?: boolean
          ignoreNetworkEvents?: boolean
          ignorePerformancePaintEvents?: boolean
          semconvStabilityOptIn?: string
        }
      >
    )['@opentelemetry/instrumentation-document-load']
    expect(resolved).toEqual({ ...documentLoadConfig, ignoreNetworkEvents: true })
    expect(resolved?.applyCustomAttributesOnSpan).toBe(documentLoadConfig.applyCustomAttributesOnSpan)
    expect(autoInstrumentations['@opentelemetry/instrumentation-document-load']).toBe(documentLoadConfig)
    expect(documentLoadConfig.ignoreNetworkEvents).toBe(false)
  })

  it('leaves the raw document-load network policy unchanged when resource timing is omitted', async () => {
    cleanup = configure({
      autoInstrumentations: {
        '@opentelemetry/instrumentation-document-load': { ignoreNetworkEvents: true },
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    const config = mocks.autoInstrumentationConfigs.at(-1) as Record<string, { ignoreNetworkEvents?: boolean }>
    expect(config['@opentelemetry/instrumentation-document-load']?.ignoreNetworkEvents).toBe(true)
  })

  it('lets full resource timing override a raw compact network policy', async () => {
    cleanup = configure({
      autoInstrumentations: {
        '@opentelemetry/instrumentation-document-load': { ignoreNetworkEvents: true },
      },
      resourceTiming: { detail: 'full' },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    const config = mocks.autoInstrumentationConfigs.at(-1) as Record<string, { ignoreNetworkEvents?: boolean }>
    expect(config['@opentelemetry/instrumentation-document-load']).toEqual({ ignoreNetworkEvents: false })
  })

  it('merges every SDK endpoint into fetch and XHR ignores without mutating caller config', async () => {
    const fetchIgnores = [/consumer-fetch/u]
    const xhrIgnores = ['https://app.example/consumer-xhr']
    const autoInstrumentations = {
      '@opentelemetry/instrumentation-fetch': { enabled: false, ignoreUrls: fetchIgnores },
      '@opentelemetry/instrumentation-xml-http-request': { ignoreUrls: xhrIgnores },
    }
    const originalFetchConfig = autoInstrumentations['@opentelemetry/instrumentation-fetch']
    const originalXhrConfig = autoInstrumentations['@opentelemetry/instrumentation-xml-http-request']

    cleanup = configure({
      autoInstrumentations,
      metrics: { metricUrl: '/client-metrics' },
      sessionReplay: {
        load: () => ({
          startSessionReplay: () => ({
            mode: 'full',
            recording: true,
            flush: async () => Promise.resolve(),
            getSessionId: () => 'browser-session',
            stop: async () => Promise.resolve(),
          }),
        }),
        replayUrl: '/client-replay',
      },
      traceUrl: '/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(autoInstrumentations['@opentelemetry/instrumentation-fetch']).toBe(originalFetchConfig)
    expect(autoInstrumentations['@opentelemetry/instrumentation-xml-http-request']).toBe(originalXhrConfig)
    expect(originalFetchConfig).toEqual({ enabled: false, ignoreUrls: fetchIgnores })
    expect(originalXhrConfig).toEqual({ ignoreUrls: xhrIgnores })

    const merged = mocks.autoInstrumentationConfigs.at(-1) as Record<string, { enabled?: boolean; ignoreUrls?: (string | RegExp)[] }>
    const mergedFetch = merged['@opentelemetry/instrumentation-fetch']
    const mergedXhr = merged['@opentelemetry/instrumentation-xml-http-request']
    expect(mergedFetch?.enabled).toBe(false)
    expect(mergedFetch?.ignoreUrls?.[0]).toBe(fetchIgnores[0])
    expect(mergedXhr?.ignoreUrls?.[0]).toBe(xhrIgnores[0])
    for (const endpoint of ['/client-traces', '/client-metrics', '/client-replay/session-1?seq=0']) {
      expect(mergedFetch?.ignoreUrls?.some((url) => url instanceof RegExp && url.test(endpoint))).toBe(true)
      expect(mergedXhr?.ignoreUrls?.some((url) => url instanceof RegExp && url.test(endpoint))).toBe(true)
    }
    for (const applicationUrl of ['/client-traces/users', '/client-metrics/daily', '/client-replay-other/session-1']) {
      expect(mergedFetch?.ignoreUrls?.some((url) => url instanceof RegExp && url.test(applicationUrl))).toBe(false)
      expect(mergedXhr?.ignoreUrls?.some((url) => url instanceof RegExp && url.test(applicationUrl))).toBe(false)
    }
  })

  it('merges absolute trace, metric, and replay endpoints into fetch and XHR ignores', async () => {
    cleanup = configure({
      autoInstrumentations: true,
      metrics: { metricUrl: 'https://telemetry.example/v1/metrics' },
      sessionReplay: {
        load: () => ({
          startSessionReplay: () => ({
            mode: 'full',
            recording: true,
            flush: async () => Promise.resolve(),
            getSessionId: () => 'browser-session',
            stop: async () => Promise.resolve(),
          }),
        }),
        replayUrl: 'https://telemetry.example/v1/replay',
      },
      traceUrl: 'https://telemetry.example/v1/traces',
    })
    await waitForConfigureMicrotasks()

    const merged = mocks.autoInstrumentationConfigs.at(-1) as Record<string, { ignoreUrls?: RegExp[] }>
    for (const key of ['@opentelemetry/instrumentation-fetch', '@opentelemetry/instrumentation-xml-http-request']) {
      const ignoreUrls = merged[key]?.ignoreUrls ?? []
      for (const endpoint of [
        'https://telemetry.example/v1/traces',
        'https://telemetry.example/v1/metrics',
        'https://telemetry.example/v1/replay/session-1?seq=0',
      ]) {
        expect(ignoreUrls.some((pattern) => pattern.test(endpoint))).toBe(true)
      }
    }
  })

  it('rejects invalid replay URLs during configuration before installing instrumentation', () => {
    const originalLocation = Reflect.get(globalThis, 'location') as unknown
    const originalDocument = Reflect.get(globalThis, 'document') as unknown
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: new URL('https://app.example/nested/page/'),
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { baseURI: 'https://app.example/' },
    })
    const load = vi.fn<() => { startSessionReplay: () => BrowserSessionReplayRuntime }>()
    const configCount = mocks.autoInstrumentationConfigs.length

    try {
      expect(() =>
        configure({
          autoInstrumentations: true,
          sessionReplay: { load, replayUrl: '/' },
          traceUrl: '/client-traces',
        })
      ).toThrow(/must use a non-root path/u)

      expect(load).not.toHaveBeenCalled()
      expect(mocks.autoInstrumentationConfigs).toHaveLength(configCount)
    } finally {
      Object.defineProperty(globalThis, 'location', { configurable: true, value: originalLocation })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument })
    }
  })

  it('keeps tracing configured when auto-instrumentation registration throws', async () => {
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const registrationError = new Error('auto registration failed')
    const disable = vi.fn<() => void>()
    vi.spyOn(mocks, 'getWebAutoInstrumentations').mockReturnValue([
      { config: undefined, disable, name: 'auto-instrumentation' } as { config: unknown; name: string },
    ])
    const coreSpanStart = vi.fn<SpanProcessor['onStart']>()
    const observer = { ...createTestSpanProcessor(), onStart: coreSpanStart }
    // The first registration is the empty configured group; the second is the auto-instrumentations.
    mocks.failNextRegistration(undefined)
    mocks.failNextRegistration(registrationError)

    cleanup = configure({
      autoInstrumentations: {
        '@opentelemetry/instrumentation-fetch': { enabled: true },
      },
      spanProcessors: [observer],
      traceUrl: 'http://localhost:8989/client-traces',
    })
    trace.getTracer('consumer-after-auto-registration-failure').startSpan('still works').end()

    expect(disable).toHaveBeenCalledTimes(1)
    expect(coreSpanStart).toHaveBeenCalledTimes(1)
    expect(diagError.mock.calls).toEqual([['logfire-browser: failed to start browser auto-instrumentations', registrationError]])
    await expect(cleanup()).resolves.toBeUndefined()
    cleanup = undefined
  })

  it('does not register the separate click instrumentation when disabled', () => {
    cleanup = configure({
      autoInstrumentations: { '@opentelemetry/instrumentation-user-interaction': { enabled: false } },
      traceUrl: '/client-traces',
    })
    expect(mocks.autoInstrumentations).toHaveLength(1)
    expect(mocks.autoInstrumentations[0]).toMatchObject({ name: 'auto-instrumentation' })
  })

  it('does not load first-class browser auto-instrumentations when disabled', () => {
    cleanup = configure({
      autoInstrumentations: { enabled: false },
      resourceTiming: { detail: 'summary' },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(mocks.autoInstrumentationConfigs).toEqual([])
    expect(mocks.registerInstrumentationCalls).toHaveLength(1)
  })
})

describe('browser Web Vitals config', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    vi.restoreAllMocks()
  })

  it('does not start Web Vitals by default', () => {
    cleanup = configure({
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(mocks.webVitalsStartCalls).toEqual([])
  })

  it('does not start Web Vitals when rum.webVitals is false', () => {
    cleanup = configure({
      rum: { webVitals: false },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(mocks.webVitalsStartCalls).toEqual([])
  })

  it('starts Web Vitals after tracer provider registration when enabled', () => {
    cleanup = configure({
      rum: { webVitals: true },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(mocks.webVitalsStartCalls).toHaveLength(1)
    const call = mocks.webVitalsStartCalls[0] as { tracer: { name: string } }
    expect({ tracerName: call.tracer.name }).toEqual({ tracerName: 'logfire-web-vitals' })
    expect(mocks.lifecycleEvents).toEqual(['providerCreate', 'webVitalsStart'])
  })

  it.each([
    ['the same account', 'north', true],
    ['another account', 'south', false],
  ])('decides whether earlier Web Vitals go to metrics with %s', async (_name, next, kept) => {
    const start = (account: string) =>
      configure({
        metrics: { metricExporterHeaders: () => ({ account }), metricUrl: 'http://localhost:8989/client-metrics' },
        rum: { webVitals: { metrics: true } },
        traceUrl: 'http://localhost:8989/client-traces',
      })
    cleanup = start('north')
    await waitForConfigureMicrotasks()
    await cleanup()

    cleanup = start(next)
    await waitForConfigureMicrotasks()

    const { owner } = mocks.webVitalsStartCalls.at(-1) as { owner: { metricsSince: number; since: number } }
    expect(owner.since).toBe(0)
    expect(owner.metricsSince === 0).toBe(kept)
  })

  it.each([
    ['resolves', async () => Promise.resolve({ account: 'north' })],
    ['rejects', async () => Promise.reject(new Error('no token'))],
  ])('leaves earlier Web Vitals out of metrics when a header promise %s, also with a replaced global Promise', async (_name, headers) => {
    const start = () =>
      configure({
        metrics: { metricExporterHeaders: headers, metricUrl: 'http://localhost:8989/client-metrics' },
        rum: { webVitals: { metrics: true } },
        traceUrl: 'http://localhost:8989/client-traces',
      })
    // Zone.js does the same.
    vi.stubGlobal('Promise', class extends Promise<unknown> {})
    try {
      cleanup = start()
      await waitForConfigureMicrotasks()
      await cleanup()
      cleanup = start()
      await waitForConfigureMicrotasks()
    } finally {
      vi.unstubAllGlobals()
    }

    const { owner } = mocks.webVitalsStartCalls.at(-1) as { owner: { metricsSince: number; since: number } }
    expect(owner.since).toBe(0)
    expect(owner.metricsSince).toBeGreaterThan(0)
  })

  it('passes Web Vitals options through to startup', () => {
    const generateTarget = () => 'target'
    cleanup = configure({
      rum: {
        webVitals: {
          generateTarget,
          includeProcessedEventEntries: true,
          reportAllChanges: true,
          reportSoftNavs: true,
          stableSelectors: true,
        },
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(mocks.webVitalsStartCalls).toHaveLength(1)
    const call = mocks.webVitalsStartCalls[0] as {
      generateTarget: () => string
      includeProcessedEventEntries: boolean
      reportAllChanges: boolean
      reportSoftNavs: boolean
      stableSelectors: boolean
      sessionManager: unknown
      tracer: { name: string }
    }
    expect({
      generateTarget: call.generateTarget,
      hasSessionManager: call.sessionManager !== undefined,
      includeProcessedEventEntries: call.includeProcessedEventEntries,
      reportAllChanges: call.reportAllChanges,
      reportSoftNavs: call.reportSoftNavs,
      stableSelectors: call.stableSelectors,
      tracerName: call.tracer.name,
    }).toEqual({
      generateTarget,
      hasSessionManager: true,
      includeProcessedEventEntries: true,
      reportAllChanges: true,
      reportSoftNavs: true,
      stableSelectors: true,
      tracerName: 'logfire-web-vitals',
    })
  })

  it('retries Web Vitals through configure after a transient startup failure', async () => {
    const startupError = new Error('transient Web Vitals import failure')
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    mocks.setWebVitalsStartupPromise(Promise.reject(startupError))
    cleanup = configure({
      rum: { webVitals: true },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()
    await cleanup()
    cleanup = undefined

    mocks.setWebVitalsStartupPromise(Promise.resolve(mocks.createWebVitalsHandle()))
    cleanup = configure({
      rum: { webVitals: true },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(mocks.webVitalsStartCalls).toHaveLength(2)
    expect(diagError).toHaveBeenCalledWith('logfire-browser: failed to start Web Vitals reporting', startupError)
  })

  it('implies browser session attributes when Web Vitals are enabled', () => {
    cleanup = configure({
      rum: { webVitals: true },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors[0]).toBeInstanceOf(BrowserSessionSpanProcessor)
  })

  it('rejects Web Vitals when session attributes are explicitly disabled', () => {
    expect(() => {
      configure({
        rum: { session: false, webVitals: true },
        traceUrl: 'http://localhost:8989/client-traces',
      })
    }).toThrow('rum.webVitals requires browser session attributes')
    expect(mocks.webVitalsStartCalls).toEqual([])
  })

  it('waits for Web Vitals startup and shutdown during cleanup', async () => {
    let resolveStartup: ((handle: { shutdown: () => Promise<void> }) => void) | undefined
    mocks.setWebVitalsStartupPromise(
      new Promise((resolve) => {
        resolveStartup = resolve
      })
    )
    cleanup = configure({
      rum: { webVitals: true },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const cleanupPromise = cleanup()
    await Promise.resolve()

    expect(mocks.cleanupStepCalls).toEqual(['unregister'])
    expect(mocks.webVitalsShutdownCalls).toBe(0)

    resolveStartup?.(mocks.createWebVitalsHandle())
    await cleanupPromise

    expect(mocks.webVitalsShutdownCalls).toBe(1)
    expect(mocks.cleanupStepCalls).toEqual(['unregister', 'webVitalsShutdown', 'forceFlush', 'shutdown'])
    expect(cleanup()).toBe(cleanupPromise)
  })
})

describe('browser Long Animation Frames config', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    vi.restoreAllMocks()
  })

  it('does not start Long Animation Frames by default or when disabled', async () => {
    cleanup = configure({
      traceUrl: 'http://localhost:8989/client-traces',
    })
    expect(mocks.longAnimationFramesStartCalls).toEqual([])
    await cleanup()
    cleanup = undefined

    cleanup = configure({
      rum: { longAnimationFrames: false },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    expect(mocks.longAnimationFramesStartCalls).toEqual([])
  })

  it('starts Long Animation Frames with session context and public options', () => {
    cleanup = configure({
      rum: {
        longAnimationFrames: {
          blockingDurationThresholdMs: 150,
          sessionSampleRate: 0.5,
          windowDurationMs: 30_000,
        },
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(mocks.longAnimationFramesStartCalls).toHaveLength(1)
    const call = mocks.longAnimationFramesStartCalls[0] as {
      blockingDurationThresholdMs: number
      sessionManager: unknown
      sessionSampleRate: number
      tracer: { name: string }
      windowDurationMs: number
    }
    expect({
      blockingDurationThresholdMs: call.blockingDurationThresholdMs,
      hasSessionManager: call.sessionManager !== undefined,
      sessionSampleRate: call.sessionSampleRate,
      tracerName: call.tracer.name,
      windowDurationMs: call.windowDurationMs,
    }).toEqual({
      blockingDurationThresholdMs: 150,
      hasSessionManager: true,
      sessionSampleRate: 0.5,
      tracerName: 'logfire-long-animation-frames',
      windowDurationMs: 30_000,
    })
    expect(getLatestSpanProcessors()[0]).toBeInstanceOf(BrowserSessionSpanProcessor)
    expect(mocks.lifecycleEvents).toEqual(['providerCreate', 'longAnimationFramesStart'])
  })

  it('keeps tracing configured when Long Animation Frame startup fails', async () => {
    const startupError = new Error('Long Animation Frame observer unavailable')
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    mocks.failStep('longAnimationFramesStart', startupError)

    cleanup = configure({
      rum: { longAnimationFrames: true },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    expect(mocks.longAnimationFramesStartCalls).toHaveLength(1)
    expect(diagError).toHaveBeenCalledWith('logfire-browser: failed to start Long Animation Frame reporting', startupError)
    expect(() => {
      startSpan('after Long Animation Frame startup failure').end()
    }).not.toThrow()
    await cleanup()
    cleanup = undefined
  })

  it('rejects Long Animation Frames when session attributes are explicitly disabled', () => {
    expect(() => {
      configure({
        rum: { longAnimationFrames: true, session: false },
        traceUrl: 'http://localhost:8989/client-traces',
      })
    }).toThrow('rum.longAnimationFrames requires browser session attributes')
    expect(mocks.longAnimationFramesStartCalls).toEqual([])
  })

  it('shuts down Long Animation Frames before provider flush', async () => {
    cleanup = configure({
      rum: { longAnimationFrames: true },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    await cleanup()

    expect(mocks.longAnimationFramesShutdownCalls).toBe(1)
    expect(mocks.cleanupStepCalls).toEqual(['longAnimationFramesShutdown', 'unregister', 'forceFlush', 'shutdown'])
  })
})

describe('browser session replay config', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    vi.restoreAllMocks()
  })

  it('does not load replay by default or when disabled', async () => {
    const load = vi.fn<() => void>()

    cleanup = configure({
      traceUrl: 'http://localhost:8989/client-traces',
    })
    const legacyCleanup: () => Promise<void> = cleanup
    expect(legacyCleanup).toBe(cleanup)
    expect(cleanup.sessionReplay).toBeUndefined()
    await waitForConfigureMicrotasks()
    expect(load).not.toHaveBeenCalled()
    await cleanup()

    cleanup = configure({
      sessionReplay: false,
      traceUrl: 'http://localhost:8989/client-traces',
    })
    expect(cleanup.sessionReplay).toBeUndefined()
    await waitForConfigureMicrotasks()
    expect(load).not.toHaveBeenCalled()
  })

  it('exposes an ordered generation-scoped replay facade without changing callable cleanup', async () => {
    const calls: string[] = []
    let releaseLoad!: () => void
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve
    })
    const flush = vi.fn<() => Promise<void>>(async () => {
      calls.push('flush')
      return Promise.resolve()
    })
    const stop = vi.fn<() => Promise<void>>(async () => {
      calls.push('stop')
      return Promise.resolve()
    })
    const runtime: BrowserSessionReplayRuntime = {
      mode: 'full',
      recording: true,
      flush,
      getSessionId: () => 'browser-session',
      stop,
    }

    const startSessionReplay = vi.fn<() => BrowserSessionReplayRuntime>(() => runtime)
    cleanup = configure({
      sessionReplay: {
        load: async () => {
          await loadGate
          return { startSessionReplay }
        },
        replayUrl: '/logfire/replay',
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const replay = cleanup.sessionReplay
    expect(replay).toBeDefined()
    expect(replay?.mode).toBe('off')
    expect(replay?.recording).toBe(false)
    expect(replay).not.toHaveProperty('getSessionId')

    const flushPromise = replay?.flush()
    const stopPromise = replay?.stop()
    expect(replay?.stop()).toBe(stopPromise)
    expect(replay?.flush()).toBe(stopPromise)
    expect(replay?.mode).toBe('off')
    expect(replay?.recording).toBe(false)

    releaseLoad()
    await flushPromise
    await stopPromise
    // Replay stopped while its package loaded, so the recorder never started.
    expect(calls).toEqual([])
    expect(startSessionReplay).not.toHaveBeenCalled()

    startSpan('after replay-only stop').end()
    expect(getLatestWebTracerProvider().shutdownCalls).toBe(0)

    const firstCleanup = cleanup()
    expect(cleanup()).toBe(firstCleanup)
    await firstCleanup
    expect(stop).not.toHaveBeenCalled()

    const oldReplay = replay
    const nextStop = vi.fn<() => Promise<void>>(async () => Promise.resolve())
    cleanup = configure({
      sessionReplay: {
        load: () => ({
          startSessionReplay: () => ({
            mode: 'buffer',
            recording: true,
            flush: async () => Promise.resolve(),
            getSessionId: () => 'browser-session-b',
            stop: nextStop,
          }),
        }),
        replayUrl: '/logfire/replay',
      },
      traceUrl: 'http://localhost:8989/client-traces-b',
    })
    await waitForConfigureMicrotasks()
    await oldReplay?.stop()
    expect(nextStop).not.toHaveBeenCalled()
  })

  describe('consent-gated replay', () => {
    function gatedReplay() {
      let releaseLoad!: () => void
      const loadGate = new Promise<void>((resolve) => {
        releaseLoad = resolve
      })
      const captureError = vi.fn<(error: unknown) => void>()
      const stop = vi.fn<(options?: { discard?: boolean }) => Promise<void>>(async () => Promise.resolve())
      const startSessionReplay = vi.fn<() => BrowserSessionReplayRuntime>(() => ({
        mode: 'buffer',
        recording: true,
        captureError,
        flush: async () => Promise.resolve(),
        getSessionId: () => 'browser-session',
        stop,
      }))
      const load = vi.fn<() => Promise<{ startSessionReplay: typeof startSessionReplay }>>(async () => {
        await loadGate
        return { startSessionReplay }
      })
      return { captureError, load, releaseLoad, startSessionReplay, stop }
    }

    it('loads nothing and keeps no reported errors until start()', async () => {
      const replay = gatedReplay()
      cleanup = configure({
        sessionReplay: { autoStart: false, load: replay.load, replayUrl: '/logfire/replay' },
        traceUrl: 'http://localhost:8989/client-traces',
      })
      logfireApiConfig.onReportError?.(new Error('before consent'))
      await waitForConfigureMicrotasks()

      expect(replay.load).not.toHaveBeenCalled()
      expect(cleanup.sessionReplay?.recording).toBe(false)
      await cleanup.sessionReplay?.flush()

      const starting = [cleanup.sessionReplay?.start(), cleanup.sessionReplay?.start()]
      const duringLoad = new Error('during load')
      logfireApiConfig.onReportError?.(duringLoad)
      const startedDuringLoad = cleanup.sessionReplay?.start()
      replay.releaseLoad()
      await Promise.all([...starting, startedDuringLoad])

      expect(replay.load).toHaveBeenCalledTimes(1)
      expect(replay.startSessionReplay).toHaveBeenCalledTimes(1)
      expect(replay.captureError.mock.calls.map(([error]) => (error as { message?: string }).message)).toEqual(['during load'])
      expect(cleanup.sessionReplay?.recording).toBe(true)
    })

    it('never attaches the recorder when stop() discards during a lazy start()', async () => {
      const replay = gatedReplay()
      cleanup = configure({
        sessionReplay: { autoStart: false, load: replay.load, replayUrl: '/logfire/replay' },
        traceUrl: 'http://localhost:8989/client-traces',
      })

      const started = cleanup.sessionReplay?.start()
      logfireApiConfig.onReportError?.(new Error('withdrawn'))
      const stopped = cleanup.sessionReplay?.stop({ discard: true })
      replay.releaseLoad()
      await Promise.all([started, stopped])
      await cleanup.sessionReplay?.start()

      expect(replay.load).toHaveBeenCalledTimes(1)
      expect(replay.startSessionReplay).not.toHaveBeenCalled()
      expect(replay.captureError).not.toHaveBeenCalled()
      expect(cleanup.sessionReplay?.recording).toBe(false)
    })

    it('forwards a discard to a running replay, also after a graceful stop', async () => {
      const replay = gatedReplay()
      replay.releaseLoad()
      cleanup = configure({
        sessionReplay: { load: replay.load, replayUrl: '/logfire/replay' },
        traceUrl: 'http://localhost:8989/client-traces',
      })
      await cleanup.sessionReplay?.start()
      expect(replay.startSessionReplay).toHaveBeenCalledTimes(1)

      let finishGraceful!: () => void
      replay.stop.mockImplementationOnce(
        async () =>
          new Promise<void>((resolve) => {
            finishGraceful = resolve
          })
      )
      const graceful = cleanup.sessionReplay?.stop()
      await vi.waitFor(() => {
        expect(replay.stop).toHaveBeenCalledTimes(1)
      })
      const discarding = cleanup.sessionReplay?.stop({ discard: true })

      expect(replay.stop.mock.calls).toEqual([[], [{ discard: true }]])
      finishGraceful()
      await Promise.all([graceful, discarding])
    })
  })

  it('keeps the replay facade safe when lazy startup fails', async () => {
    cleanup = configure({
      sessionReplay: {
        load: async () => Promise.reject(new Error('missing replay package')),
        replayUrl: '/logfire/replay',
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const replay = cleanup.sessionReplay
    await expect(replay?.flush()).resolves.toBeUndefined()
    const stopPromise = replay?.stop()
    expect(replay?.stop()).toBe(stopPromise)
    await expect(stopPromise).resolves.toBeUndefined()
    expect(replay?.mode).toBe('off')
    expect(replay?.recording).toBe(false)
  })

  it('starts replay after provider registration and implies browser session attributes', async () => {
    const startSessionReplay = vi.fn<() => BrowserSessionReplayRuntime>(() => ({
      mode: 'full' as const,
      recording: true,
      flush: async () => Promise.resolve(),
      getSessionId: () => 'browser-session',
      stop: async () => Promise.resolve(),
    }))
    const load = vi.fn<() => { startSessionReplay: () => BrowserSessionReplayRuntime }>(() => {
      mocks.lifecycleEvents.push('sessionReplayLoad')
      return { startSessionReplay }
    })

    cleanup = configure({
      sessionReplay: {
        load,
        replayUrl: '/logfire/replay',
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(load).toHaveBeenCalledTimes(1)
    expect(startSessionReplay).toHaveBeenCalledTimes(1)
    expect(mocks.lifecycleEvents).toEqual(['providerCreate', 'sessionReplayLoad'])
    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors[0]).toBeInstanceOf(BrowserSessionSpanProcessor)
  })

  it('rejects replay when session attributes are explicitly disabled', () => {
    expect(() => {
      configure({
        rum: { session: false },
        sessionReplay: {
          load: () => ({ startSessionReplay: vi.fn<() => BrowserSessionReplayRuntime>() }),
          replayUrl: '/logfire/replay',
        },
        traceUrl: 'http://localhost:8989/client-traces',
      })
    }).toThrow('sessionReplay requires browser session attributes')
  })

  it('keeps tracing setup alive when replay startup fails', async () => {
    const onError = vi.fn<(error: unknown) => void>()

    cleanup = configure({
      sessionReplay: {
        load: async () => Promise.reject(new Error('missing replay package')),
        onError,
        replayUrl: '/logfire/replay',
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(getLatestWebTracerProvider().shutdownCalls).toBe(0)
    expect(onError).toHaveBeenCalledWith(expect.any(Error))
  })

  it('stops replay before unregister and exporter shutdown during cleanup', async () => {
    const stop = vi.fn<() => Promise<void>>(async () => {
      mocks.cleanupStepCalls.push('sessionReplayStop')
      return Promise.resolve()
    })

    cleanup = configure({
      metrics: { metricUrl: 'http://localhost:8989/client-metrics' },
      sessionReplay: {
        load: () => ({
          startSessionReplay: () => ({
            mode: 'full',
            recording: true,
            flush: async () => Promise.resolve(),
            getSessionId: () => 'browser-session',
            stop,
          }),
        }),
        replayUrl: '/logfire/replay',
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    const cleanupPromise = cleanup()
    await cleanupPromise

    expect(cleanup()).toBe(cleanupPromise)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(mocks.cleanupStepCalls).toEqual([
      'sessionReplayStop',
      'unregister',
      'metricForceFlush',
      'metricShutdown',
      'forceFlush',
      'shutdown',
    ])
  })
})

describe('browser metrics config', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: originalLocation,
    })
    vi.restoreAllMocks()
  })

  it('does not start browser metrics by default', async () => {
    cleanup = configure({
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(mocks.browserMetricsStartCalls).toEqual([])
  })

  it('does not start browser metrics when metrics is false', async () => {
    cleanup = configure({
      metrics: false,
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(mocks.browserMetricsStartCalls).toEqual([])
  })

  it('starts browser metrics after tracer provider registration when configured', async () => {
    const metricExporterHeaders = () => ({ authorization: 'test-token' })
    const metricReader = { forceFlush: async () => Promise.resolve(), shutdown: async () => Promise.resolve() }

    cleanup = configure({
      metrics: {
        metricExporterConfig: { timeoutMillis: 12_000 },
        metricExporterHeaders,
        metricReaderConfig: { exportIntervalMillis: 5_000 },
        metricReaders: [metricReader as never],
        metricUrl: 'http://localhost:8989/client-metrics',
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(mocks.browserMetricsStartCalls).toHaveLength(1)
    expect(mocks.browserMetricsStartCalls[0]?.options).toMatchObject({
      metricExporterConfig: { timeoutMillis: 12_000 },
      metricReaderConfig: { exportIntervalMillis: 5_000 },
      metricUrl: 'http://localhost:8989/client-metrics',
    })
    expect((mocks.browserMetricsStartCalls[0]?.options as { metricExporterHeaders?: unknown }).metricExporterHeaders).toBe(
      metricExporterHeaders
    )
    expect((mocks.browserMetricsStartCalls[0]?.options as { metricReaders?: unknown[] }).metricReaders).toEqual([metricReader])
    expect(mocks.lifecycleEvents).toEqual(['providerCreate', 'browserMetricsStart'])
  })

  it('rejects empty metric URLs', () => {
    expect(() => {
      configure({
        metrics: { metricUrl: '' },
        traceUrl: 'http://localhost:8989/client-traces',
      })
    }).toThrow('metrics.metricUrl must be a non-empty')
  })

  it('rejects Web Vitals metrics without browser metric transport', () => {
    expect(() => {
      configure({
        rum: { webVitals: { metrics: true } },
        traceUrl: 'http://localhost:8989/client-traces',
      })
    }).toThrow('rum.webVitals.metrics requires top-level metrics.metricUrl')
    expect(mocks.browserMetricsStartCalls).toEqual([])
    expect(mocks.webVitalsStartCalls).toEqual([])
  })

  it('passes a metric recorder to Web Vitals startup without adding a default URL path dimension', async () => {
    const webVitalAttributes = () => ({ 'app.route': '/products/:id' })

    cleanup = configure({
      metrics: { metricUrl: 'http://localhost:8989/client-metrics' },
      rum: {
        webVitals: {
          metrics: {
            attributes: webVitalAttributes,
          },
        },
      },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(mocks.browserMetricsRecorderCreateCalls).toHaveLength(1)
    expect(mocks.browserMetricsRecorderCreateCalls[0]).toEqual({ attributes: webVitalAttributes })
    expect(mocks.webVitalsStartCalls).toHaveLength(1)
    const startCall = mocks.webVitalsStartCalls[0] as { metricRecorder?: unknown; sessionManager?: unknown }
    expect(startCall.metricRecorder).toBe(mocks.browserMetricsRecorders[0])
    expect(startCall.sessionManager).toBeDefined()
    const spanProcessors = getLatestSpanProcessors()
    expect(spanProcessors[0]).toBeInstanceOf(BrowserSessionSpanProcessor)
  })

  it.each([true, {}, { routeClock: false }] as const)('does not track route handoffs for rum.webVitals %j', async (webVitals) => {
    const before = routeHandoffMocks.start.mock.calls.length
    cleanup = configure({ rum: { webVitals }, traceUrl: 'http://localhost:8989/client-traces' })
    await waitForConfigureMicrotasks()

    expect(routeHandoffMocks.start.mock.calls.length).toBe(before)
    expect((mocks.webVitalsStartCalls[0] as { routeHandoffs?: unknown }).routeHandoffs).toBeUndefined()
  })

  it('passes the route handoff tracker to Web Vitals when rum.webVitals.routeClock is true', async () => {
    cleanup = configure({ rum: { webVitals: { routeClock: true } }, traceUrl: 'http://localhost:8989/client-traces' })
    await waitForConfigureMicrotasks()

    expect((mocks.webVitalsStartCalls[0] as { routeHandoffs?: unknown }).routeHandoffs).toBe(routeHandoffMocks.tracker)
  })

  it('passes soft-navigation configuration with the metric recorder', async () => {
    cleanup = configure({
      metrics: { metricUrl: 'http://localhost:8989/client-metrics' },
      rum: { webVitals: { metrics: true, reportSoftNavs: true } },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(mocks.browserMetricsRecorderCreateCalls).toHaveLength(1)
    expect(mocks.browserMetricsRecorderCreateCalls[0]).toEqual({})
    expect(mocks.webVitalsStartCalls[0]).toMatchObject({
      metricRecorder: mocks.browserMetricsRecorders[0],
      reportSoftNavs: true,
    })
    expect((mocks.webVitalsStartCalls[0] as { sessionManager?: unknown }).sessionManager).toBeDefined()
  })

  it('degrades failed browser metrics startup to Web Vitals spans only', async () => {
    const diagWarn = vi.spyOn(diag, 'warn').mockImplementation(() => undefined)
    mocks.setBrowserMetricsStartupPromise(Promise.reject(new Error('metrics unavailable')))

    cleanup = configure({
      metrics: { metricUrl: 'http://localhost:8989/client-metrics' },
      rum: { webVitals: { metrics: true } },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    expect(mocks.webVitalsStartCalls).toHaveLength(1)
    expect(mocks.webVitalsStartCalls[0]).not.toHaveProperty('metricRecorder')
    expect((mocks.webVitalsStartCalls[0] as { sessionManager?: unknown }).sessionManager).toBeDefined()
    expect(diagWarn).toHaveBeenCalledWith('logfire-browser: browser metrics did not start; continuing Web Vitals with span reporting only')
  })

  it('force-flushes and shuts down browser metrics before trace cleanup', async () => {
    cleanup = configure({
      metrics: { metricUrl: 'http://localhost:8989/client-metrics' },
      traceUrl: 'http://localhost:8989/client-traces',
    })
    await waitForConfigureMicrotasks()

    const cleanupPromise = cleanup()
    await cleanupPromise

    expect(cleanup()).toBe(cleanupPromise)
    expect(mocks.browserMetricsForceFlushCalls).toBe(1)
    expect(mocks.browserMetricsShutdownCalls).toBe(1)
    expect(mocks.cleanupStepCalls).toEqual(['unregister', 'metricForceFlush', 'metricShutdown', 'forceFlush', 'shutdown'])
  })
})

describe('browser cleanup', () => {
  beforeEach(() => {
    mocks.reset()
    cleanup = undefined
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        language: 'en-US',
        userAgent: 'test-browser',
        userAgentData: undefined,
      },
    })
  })

  afterEach(async () => {
    await cleanup?.()
    clearConfiguredBrowserSessionForTests()
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    })
    vi.restoreAllMocks()
  })

  it('unregisters instrumentation, flushes, and shuts down once when called repeatedly', async () => {
    cleanup = configure({
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const firstCleanup = cleanup()
    await firstCleanup
    const secondCleanup = cleanup()
    expect(secondCleanup).toBe(firstCleanup)
    await secondCleanup

    const tracerProvider = getLatestWebTracerProvider()
    expect(mocks.unregisterCalls).toBe(1)
    expect(tracerProvider.forceFlushCalls).toBe(1)
    expect(tracerProvider.shutdownCalls).toBe(1)
    expect(mocks.cleanupStepCalls).toEqual(['unregister', 'forceFlush', 'shutdown'])
  })

  it('shares the same in-flight promise for concurrent cleanup calls', async () => {
    cleanup = configure({
      traceUrl: 'http://localhost:8989/client-traces',
    })

    const firstCleanup = cleanup()
    const secondCleanup = cleanup()

    expect(secondCleanup).toBe(firstCleanup)
    await firstCleanup

    const tracerProvider = getLatestWebTracerProvider()
    expect(mocks.unregisterCalls).toBe(1)
    expect(tracerProvider.forceFlushCalls).toBe(1)
    expect(tracerProvider.shutdownCalls).toBe(1)
  })

  it('reports an unregister that throws undefined instead of resolving', async () => {
    // An unregister callback is user supplied, so `undefined` is a legal thing for it to throw.
    // The raw value used to be the failure sentinel, and cleanup resolved as if nothing failed.
    mocks.failStep('unregister', undefined)
    cleanup = configure({ traceUrl: 'http://localhost:8989/client-traces' })

    const rejection: unknown = await cleanup().then(
      () => 'RESOLVED',
      (error: unknown) => error
    )

    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).toBe('logfire-browser: instrumentation unregister failed')
    // Wrapped once more by the cleanup-step reporter, the same as any other step failure.
    expect((rejection as Error).cause).toBeInstanceOf(Error)
    expect(((rejection as Error).cause as Error).message).toBe('logfire-browser: instrumentation unregister failed')
    expect(isSdkInternalError(rejection)).toBe(false)
    expect(isSdkInternalError((rejection as Error).cause)).toBe(false)
    cleanup = undefined
  })

  it('memoizes cleanup failure from unregister without retrying later', async () => {
    expect.hasAssertions()
    await expectCleanupFailureIsMemoized('unregister')
  })

  it('memoizes cleanup failure from forceFlush without retrying later', async () => {
    expect.hasAssertions()
    await expectCleanupFailureIsMemoized('forceFlush')
  })

  it('memoizes cleanup failure from shutdown without retrying later', async () => {
    expect.hasAssertions()
    await expectCleanupFailureIsMemoized('shutdown')
  })
})

function createMockContextManager(): ContextManager {
  return {
    active: () => ROOT_CONTEXT,
    bind: <T>(_context: Context, target: T): T => target,
    disable() {
      return this
    },
    enable() {
      return this
    },
    with: <A extends unknown[], F extends (...args: A) => ReturnType<F>>(
      _context: Context,
      fn: F,
      thisArg?: ThisParameterType<F>,
      ...args: A
    ): ReturnType<F> => Reflect.apply(fn, thisArg, args),
  }
}
