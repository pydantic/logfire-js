/**
 * @vitest-environment jsdom
 */
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-web'
import { ReplayUploadError } from '@pydantic/logfire-session-replay'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { GLOBAL_ERROR_BURST, GLOBAL_ERROR_REFILL_MS, installGlobalErrorCapture } from './globalErrors'
import { configure, configureFrontend, error, info, Level, reportError } from './index'
import type { LogfireConfigOptions } from './index'
import { ACTIVE_CONFIGURATION_ERROR } from './providerLifecycle'

vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    export(_spans: unknown, resultCallback: (result: { code: number }) => void): void {
      resultCallback({ code: 0 })
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

// Provider shutdown also shuts the exporter down, so each test gets its own.
let exporter = new InMemorySpanExporter()
let cleanup: (() => Promise<void>) | undefined

afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  vi.unstubAllGlobals()
})

function start(options: Partial<LogfireConfigOptions> = {}): void {
  exporter = new InMemorySpanExporter()
  cleanup = configure({ spanProcessors: [new SimpleSpanProcessor(exporter)], traceUrl: '/client-traces', ...options })
}

it('exports string span names for a mixed batch of valid and non-string log messages', () => {
  start()
  info('valid')
  // @ts-expect-error Plain JavaScript callers can pass an exception directly.
  error(new Error('boom'))
  // @ts-expect-error Plain JavaScript callers can pass structured data directly.
  info({ a: 1 })

  const spans = exporter.getFinishedSpans()
  const body = new TextDecoder().decode(JsonTraceSerializer.serializeRequest(spans))
  expect(JSON.parse(body)).toMatchObject({
    resourceSpans: [{ scopeSpans: [{ spans: [{ name: 'valid' }, { name: 'Error' }, { name: 'Invalid log message' }] }] }],
  })
  expect(spans[1]?.events).toMatchObject([{ attributes: { 'exception.message': 'boom', 'exception.type': 'Error' }, name: 'exception' }])
})

it('scrubs error messages and caller attributes even when the caller sets logfire.span_type', () => {
  start()
  const failure = new Error('password=hunter')
  failure.stack = 'Error: password=hunter\n    at handler (app.js:1:2)'
  // @ts-expect-error Plain JavaScript callers can pass an exception directly.
  error(failure, { api_key: 'hunter', 'logfire.span_type': 'log' })

  const spans = exporter.getFinishedSpans()
  expect(spans[0]?.attributes).toMatchObject({
    api_key: "[Scrubbed due to 'api_key']",
    'exception.message': "[Scrubbed due to 'password']",
    'exception.stacktrace': "[Scrubbed due to 'password']\n    at handler (app.js:1:2)",
  })
  expect(new TextDecoder().decode(JsonTraceSerializer.serializeRequest(spans))).not.toContain('hunter')
})

describe('SDK-internal exception marking', () => {
  it('marks an SDK failure that reaches global capture', async () => {
    start()
    const failure = catchError(() => configure({ traceUrl: '/second-configure' }))
    expect(failure).toMatchObject({ message: ACTIVE_CONFIGURATION_ERROR })

    window.dispatchEvent(new ErrorEvent('error', { error: failure, message: 'uncaught' }))
    await nextTask()

    expect(exporter.getFinishedSpans().map((span) => [span.name, span.attributes['logfire.sdk.internal']])).toEqual([
      ['Uncaught error', true],
    ])
  })

  it('marks a replay failure that the application reports from sessionReplay.onError', () => {
    start()

    reportError(
      'Replay failed',
      new ReplayUploadError({ cause: new Error('network down'), reason: 'unconfirmed', seq: 7, sessionId: 'recording' })
    )

    const [span] = exporter.getFinishedSpans()
    expect(span?.attributes['exception.message']).toBe('replay chunk seq=7 unconfirmed: network down')
    expect(span?.attributes['logfire.sdk.internal']).toBe(true)
  })

  it('does not mark application errors', async () => {
    start()
    const sdkFailure = catchError(() => configure({ traceUrl: '/second-configure' }))

    dispatchRejection(new Error('rejected'))
    await nextTask()
    reportError('Application report', new Error('boom'))
    reportError('Wrapped by the application', new Error('save failed', { cause: sdkFailure }))
    reportError('Thrown string', 'boom')

    const spans = exporter.getFinishedSpans()
    expect(spans.map((span) => span.name)).toEqual([
      'Unhandled promise rejection',
      'Application report',
      'Wrapped by the application',
      'Thrown string',
    ])
    expect(spans.filter((span) => 'logfire.sdk.internal' in span.attributes)).toEqual([])
  })
})

describe('browser global error capture', () => {
  it.each([false, true])('applies the URL capture setting to failed fetch status text (capture %s)', async (capture) => {
    const path = 'https://cdn.example.test/module.js'
    const url = `${path}?code=canary#canary`
    const failure = new TypeError(`Failed GET ${url}`)
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure))
    exporter = new InMemorySpanExporter()
    cleanup = configureFrontend({
      autoInstrumentations: { '@opentelemetry/instrumentation-document-load': { enabled: false } },
      baseUrl: 'https://example.test',
      captureUrlQueryAndFragment: capture,
      rum: { webVitals: false },
      spanProcessors: [new SimpleSpanProcessor(exporter)],
      token: 'frontend-token',
    })

    await expect(fetch(url)).rejects.toBe(failure)
    const expected = capture ? url : path
    await vi.waitFor(() => {
      const http = exporter.getFinishedSpans().find((span) => span.attributes['component'] === 'fetch')
      expect(http?.attributes['http.url']).toBe(expected)
      expect(http?.attributes['http.status_text']).toBe(`Failed GET ${expected}`)
    })
  })

  it('removes URL details from every exported copy of a rejection and its nested causes', async () => {
    exporter = new InMemorySpanExporter()
    cleanup = configureFrontend({
      autoInstrumentations: false,
      baseUrl: 'https://example.test',
      rum: { webVitals: false },
      spanProcessors: [new SimpleSpanProcessor(exporter)],
      token: 'frontend-token',
    })
    const url = 'https://user:canary@cdn.example.test/app.js?code=canary#canary'
    const cause = new Error(`load ${url}`, { cause: { url } })
    cause.stack = `Error: load ${url}\n    at fn (${url}:1:2)`
    const failure = new Error(`Failed to import ${url}`, { cause })
    failure.stack = `Error: ${failure.message}\n    at fn (${url}:3:4)`

    dispatchRejection(failure)
    await nextTask()

    const spans = exporter.getFinishedSpans()
    const clean = 'https://cdn.example.test/app.js'
    expect(spans[0]?.attributes['exception.message']).toBe(`Failed to import ${clean}`)
    expect(spans[0]?.status.message).toBe(`Error: Failed to import ${clean}`)
    expect(spans[0]?.events[0]?.attributes?.['exception.message']).toBe(`Failed to import ${clean}`)
    expect(JSON.parse(String(spans[0]?.attributes['exception.cause']))).toEqual({
      message: `load ${clean}`,
      stacktrace: `Error: load ${clean}\n    at fn (${clean}:1:2)`,
      type: 'Error',
      cause: { value: { url: clean } },
    })
    expect(new TextDecoder().decode(JsonTraceSerializer.serializeRequest(spans))).not.toContain('canary')
  })

  it('omits sensitive cause keys from the cause, schema and scrubbing notes without overwriting siblings', () => {
    exporter = new InMemorySpanExporter()
    cleanup = configureFrontend({
      autoInstrumentations: false,
      baseUrl: 'https://example.test',
      rum: { webVitals: false },
      spanProcessors: [new SimpleSpanProcessor(exporter)],
      token: 'frontend-token',
    })
    const clean = 'https://cdn.example.test/app.js'
    const cause = {
      [clean]: 'original',
      [`${clean}?code=canary`]: 'another response',
      [`${clean}#canary`]: 'password=hidden',
      'https://user:canary@cdn.example.test/app.js': 'third response',
    }
    reportError('Load failed', new Error('failed', { cause }))

    const spans = exporter.getFinishedSpans()
    const attributes = spans[0]?.attributes
    expect(JSON.parse(String(attributes?.['exception.cause']))).toEqual({ value: { [clean]: 'original' } })
    expect(JSON.parse(String(attributes?.['logfire.scrubbed']))).toEqual([
      { matched_substring: 'password', path: ['exception.cause', 'value', clean] },
    ])
    expect(JSON.parse(String(attributes?.['logfire.json_schema']))).toMatchObject({
      properties: { 'exception.cause': { properties: { value: { properties: { [clean]: { type: 'string' } } } } } },
    })
    expect(new TextDecoder().decode(JsonTraceSerializer.serializeRequest(spans))).not.toContain('canary')
  })

  it('reports an uncaught error after the event dispatch completes', async () => {
    start()
    const error = new Error('boom')

    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }))
    expect(errorSpans()).toEqual([])
    await nextTask()

    expect(errorSpans()).toEqual([{ level: Level.Error, message: 'boom', name: 'Uncaught error' }])
  })

  it('reports an unhandled promise rejection', async () => {
    start()

    dispatchRejection(new Error('rejected'))
    await nextTask()

    expect(errorSpans()).toEqual([{ level: Level.Error, message: 'rejected', name: 'Unhandled promise rejection' }])
  })

  it('scrubs a sensitive unhandled rejection message from the attribute, the event, and the status', async () => {
    start()

    dispatchRejection(new Error('session expired for hunter2-secret'))
    await nextTask()

    const [span] = exporter.getFinishedSpans()
    expect(span?.attributes['exception.message']).toBe("[Scrubbed due to 'session']")
    expect(span?.status.message).toBe("[Scrubbed due to 'session']")
    expect(JSON.stringify({ attributes: span?.attributes, events: span?.events, status: span?.status })).not.toContain('hunter2-secret')
  })

  it('reports a cross-origin script error by its message', async () => {
    start()

    window.dispatchEvent(new ErrorEvent('error', { message: 'Script error.' }))
    await nextTask()

    expect(errorSpans()).toEqual([{ level: Level.Error, message: 'Script error.', name: 'Uncaught error' }])
  })

  it('ignores resource load failures', async () => {
    start()
    const image = document.createElement('img')
    document.body.append(image)

    image.dispatchEvent(new Event('error'))
    await nextTask()
    image.remove()

    expect(errorSpans()).toEqual([])
  })

  it('reports once when an application listener reports the same error', async () => {
    start()
    const applicationListener = (event: ErrorEvent) => {
      reportError('Application report', event.error)
    }
    window.addEventListener('error', applicationListener)
    const error = new Error('boom')

    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }))
    await nextTask()
    window.removeEventListener('error', applicationListener)

    expect(errorSpans()).toEqual([{ level: Level.Error, message: 'boom', name: 'Application report' }])
  })

  it('reports once when the application reports an error and rethrows it', async () => {
    start()
    const error = new Error('boom')

    reportError('Caught error', error)
    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }))
    await nextTask()

    expect(errorSpans()).toEqual([{ level: Level.Error, message: 'boom', name: 'Caught error' }])
  })

  it('does not listen when captureGlobalErrors is false', async () => {
    start({ captureGlobalErrors: false })

    await withTestErrorListener(async () => {
      window.dispatchEvent(new ErrorEvent('error', { error: new Error('boom'), message: 'boom' }))
      dispatchRejection(new Error('rejected'))
      await nextTask()
    })

    expect(errorSpans()).toEqual([])
  })

  it('stops reporting, including a pending report, on cleanup', async () => {
    start()

    window.dispatchEvent(new ErrorEvent('error', { error: new Error('pending'), message: 'pending' }))
    await cleanup?.()
    cleanup = undefined
    await withTestErrorListener(async () => {
      window.dispatchEvent(new ErrorEvent('error', { error: new Error('after cleanup'), message: 'after cleanup' }))
      await nextTask()
    })

    expect(errorSpans()).toEqual([])
  })
})

function catchError(callback: () => unknown): unknown {
  try {
    callback()
  } catch (error) {
    return error
  }
  throw new Error('expected the callback to throw')
}

function errorSpans(): { level: unknown; message: unknown; name: string }[] {
  return exporter.getFinishedSpans().map((span) => ({
    level: span.attributes['logfire.level_num'],
    message: span.attributes['exception.message'],
    name: span.name,
  }))
}

// Vitest reports an `error` event on a window without listeners as an uncaught test failure.
async function withTestErrorListener(callback: () => Promise<void>): Promise<void> {
  const listener = (event: Event) => {
    event.preventDefault()
  }
  window.addEventListener('error', listener)
  try {
    await callback()
  } finally {
    window.removeEventListener('error', listener)
  }
}

async function nextTask(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

function dispatchRejection(reason: unknown): void {
  const event = new Event('unhandledrejection') as Event & { reason: unknown }
  event.reason = reason
  window.dispatchEvent(event)
}

describe('errors that a report causes', () => {
  it('stops reporting at once when every report causes the next error', async () => {
    vi.useFakeTimers()
    try {
      let reports = 0
      const stop = installGlobalErrorCapture({
        isReported: () => false,
        report: () => {
          reports += 1
          dispatchRejection(new Error('the exporter failed'))
        },
      })

      dispatchRejection(new Error('first'))
      for (let task = 0; task < 500; task += 1) {
        vi.advanceTimersToNextTimer()
      }
      stop()

      expect(reports).toBe(GLOBAL_ERROR_BURST)
    } finally {
      vi.useRealTimers()
    }
    await Promise.resolve()
  })

  it('reports again after the errors slow down', () => {
    vi.useFakeTimers()
    try {
      let reports = 0
      const stop = installGlobalErrorCapture({
        isReported: () => false,
        report: () => {
          reports += 1
        },
      })
      for (let index = 0; index < GLOBAL_ERROR_BURST + 50; index += 1) {
        dispatchRejection(new Error('burst'))
      }
      vi.advanceTimersByTime(1)
      expect(reports).toBe(GLOBAL_ERROR_BURST)

      vi.advanceTimersByTime(GLOBAL_ERROR_REFILL_MS)
      dispatchRejection(new Error('later'))
      dispatchRejection(new Error('later still'))
      vi.advanceTimersByTime(1)
      stop()

      expect(reports).toBe(GLOBAL_ERROR_BURST + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not raise an error of its own when a report throws', () => {
    vi.useFakeTimers()
    try {
      const stop = installGlobalErrorCapture({
        isReported: () => false,
        report: () => {
          throw new Error('the span processor failed')
        },
      })
      dispatchRejection(new Error('first'))

      expect(() => vi.advanceTimersByTime(1)).not.toThrow()
      stop()
    } finally {
      vi.useRealTimers()
    }
  })
})
