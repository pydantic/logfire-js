/// <reference types="@cloudflare/workers-types" />

import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import { trace } from '@opentelemetry/api'
import type { ReadableSpan, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DOClass } from '../src/instrumentation/do'
import { instrument, instrumentDO } from '../src/sdk'
import { BatchTraceSpanProcessor } from '../src/spanprocessor'
import type { TraceConfig } from '../src/types'
import {
  COLLECTOR_URL,
  createExecutionContext,
  createObjectState,
  deferred,
  FakeNetwork,
  flushMicrotasks,
  handlerOf,
  runLater,
  sendRequest,
  sleep,
  urlOf,
} from './harness'

const network = new FakeNetwork()

const baseConfig = {
  instrumentation: { instrumentGlobalCache: false, instrumentGlobalFetch: true },
  service: { name: 'lifecycle' },
}

const otlpConfig: TraceConfig = { ...baseConfig, exporter: { url: COLLECTOR_URL } }

function log(name: string, attributes: Record<string, string> = {}): void {
  trace.getTracer('app').startSpan(name, { attributes }).end()
}

const request = () => new Request('https://app.test/')

beforeAll(async () => {
  vi.stubGlobal('scheduler', { wait: async () => Promise.resolve() })
  network.install()
  // The first invocation patches the global fetch, which the tests below depend on.
  await sendRequest(instrument({ fetch: () => new Response('ok') }, otlpConfig))
})

beforeEach(() => {
  network.reset()
  vi.stubGlobal('scheduler', { wait: sleep })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('requests made while exporting', () => {
  class FetchExporter implements SpanExporter {
    batches: string[][] = []

    export(spans: ReadableSpan[], report: (result: ExportResult) => void): void {
      this.batches.push(spans.map((span) => span.name))
      if (this.batches.length > 5) {
        report({ code: ExportResultCode.FAILED, error: new Error('the exporter is tracing itself') })
        return
      }
      this.send().then(report, report)
    }

    private async send(): Promise<ExportResult> {
      await fetch(COLLECTOR_URL, { body: '{}', method: 'POST' })
      return { code: ExportResultCode.SUCCESS }
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  }

  it.each([
    ['exporter', (exporter: SpanExporter): TraceConfig => ({ ...baseConfig, exporter })],
    [
      'additional processor',
      (exporter: SpanExporter): TraceConfig => ({
        ...baseConfig,
        additionalSpanProcessors: [new SimpleSpanProcessor(exporter)],
        exporter: new InMemorySpanExporter(),
      }),
    ],
  ])('are not traced when the %s uses the global fetch', async (_name, config) => {
    const exporter = new FetchExporter()
    await sendRequest(instrument({ fetch: () => new Response('ok') }, config(exporter)))
    await flushMicrotasks()

    expect(exporter.batches).toEqual([['fetchHandler GET /']])
  })

  it('are not traced when the application wrapped the global fetch after the SDK did', async () => {
    const instrumentedFetch = globalThis.fetch
    globalThis.fetch = async (...args: Parameters<typeof fetch>) => instrumentedFetch(...args)
    try {
      await sendRequest(instrument({ fetch: () => new Response('ok') }, otlpConfig))
      await flushMicrotasks()
    } finally {
      globalThis.fetch = instrumentedFetch
    }

    expect(network.uploads()).toHaveLength(1)
    const [input] = network.uploads()[0] ?? []
    expect(input instanceof Request ? input.headers.get('traceparent') : null).toBeNull()
  })
})

describe('upload size', () => {
  it('splits a large trace into bounded requests sent one after another', async () => {
    let active = 0
    let mostActive = 0
    network.respond = async () => {
      active += 1
      mostActive = Math.max(mostActive, active)
      await flushMicrotasks()
      active -= 1
      return new Response('ok')
    }
    // Three bytes in the request, one character in memory.
    const customer = '顧'.repeat(16_000 / 3)
    const names = Array.from({ length: 1500 }, (_, index) => `item ${String(index)}`)
    const handler = instrument(
      {
        fetch: () => {
          names.forEach((name) => {
            log(name, { customer })
          })
          return new Response('ok')
        },
      },
      otlpConfig
    )

    await sendRequest(handler)

    const sizes = network.uploads().map(([, init]) => Buffer.byteLength(init?.body as string))
    expect(Math.max(...sizes)).toBeLessThan(5_000_000)
    expect(mostActive).toBe(1)
    expect(network.uploadedSpans().map((span) => span.name)).toEqual([...names, 'fetchHandler GET /'])
  })

  it('still sends the remaining requests when one of them fails', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    network.respond = async () => Promise.resolve(new Response('', { status: network.calls.length === 1 ? 413 : 200 }))
    const handler = instrument(
      {
        fetch: () => {
          Array.from({ length: 600 }).forEach(() => {
            log('item')
          })
          return new Response('ok')
        },
      },
      otlpConfig
    )

    await sendRequest(handler)

    expect(network.uploads()).toHaveLength(2)
    expect(network.uploadedSpans()).toHaveLength(601)
    expect(logged).toHaveBeenCalledTimes(1)
  })
})

describe('spans that end after the handler', () => {
  it('are uploaded together while an earlier upload is in flight', async () => {
    const firstUpload = deferred<Response>()
    network.respond = async () => (network.calls.length === 1 ? firstUpload.promise : Promise.resolve(new Response('ok')))
    const names = Array.from({ length: 200 }, (_, index) => `late ${String(index)}`)
    const handler = instrument(
      {
        fetch: (_request, _env, ctx) => {
          ctx.waitUntil(
            (async () => {
              await flushMicrotasks()
              for (const name of names) {
                log(name)
                // eslint-disable-next-line no-await-in-loop -- one span per turn, as in a real loop over awaited work
                await Promise.resolve()
              }
              firstUpload.resolve(new Response('ok'))
            })()
          )
          return new Response('ok')
        },
      },
      otlpConfig
    )

    await sendRequest(handler)

    expect(network.uploads()).toHaveLength(2)
    expect(network.uploadedSpans().map((span) => span.name)).toEqual(['fetchHandler GET /', ...names])
  })
})

describe('span processors that edit spans in onEnd', () => {
  const redactor: SpanProcessor = {
    forceFlush: async () => Promise.resolve(),
    onEnd: (span) => {
      span.attributes['url.full'] = 'removed'
    },
    onStart: () => undefined,
    shutdown: async () => Promise.resolve(),
  }

  it('run before the last span of a trace is exported', async () => {
    const handler = instrument({ fetch: () => new Response('ok') }, { ...otlpConfig, additionalSpanProcessors: [redactor] })

    await sendRequest(handler)

    expect(network.uploadedSpans().map((span) => span.attributes['url.full'])).toEqual(['removed'])
  })

  it('run before the export when they are listed after the batching processor', async () => {
    const exporter = new InMemorySpanExporter()
    const handler = instrument(
      { fetch: () => new Response('ok') },
      { ...baseConfig, spanProcessors: [new BatchTraceSpanProcessor(exporter), redactor] }
    )
    const attributes: unknown[] = []
    vi.spyOn(exporter, 'export').mockImplementation((spans, report) => {
      attributes.push(...spans.map((span) => span.attributes['url.full']))
      report({ code: ExportResultCode.SUCCESS })
    })

    await sendRequest(handler)

    expect(attributes).toEqual(['removed'])
  })
})

describe('flushing at the end of an invocation', () => {
  it('does not wait for uploads that another invocation started on a shared batching processor', async () => {
    const stuck = deferred<ExportResult>()
    const exported: string[] = []
    const shared = new BatchTraceSpanProcessor({
      export: (spans, report) => {
        exported.push(...spans.map((span) => span.name))
        if (exported.length > 1) {
          report({ code: ExportResultCode.SUCCESS })
        } else {
          stuck.promise.then(report, report)
        }
      },
      shutdown: async () => Promise.resolve(),
    })
    const handler = instrument({ fetch: () => new Response('ok') }, { ...baseConfig, spanProcessors: [shared] })

    const first = createExecutionContext()
    await handlerOf(handler, 'fetch')(request(), {}, first)
    await sendRequest(handler)

    expect(exported).toHaveLength(2)
    stuck.resolve({ code: ExportResultCode.SUCCESS })
    await first.settled()
  })

  it('shares flushes of a simple processor instead of starting one per overlapping invocation', async () => {
    const release = deferred<ExportResult>()
    const shared = new SimpleSpanProcessor({
      export: (_spans, report) => {
        release.promise.then(report, report)
      },
      shutdown: async () => Promise.resolve(),
    })
    const forceFlush = vi.spyOn(shared, 'forceFlush')
    const handler = instrument(
      { fetch: () => new Response('ok') },
      { ...baseConfig, additionalSpanProcessors: [shared], exporter: new InMemorySpanExporter() }
    )

    const contexts = Array.from({ length: 50 }, () => createExecutionContext())
    await Promise.all(contexts.map(async (ctx) => handlerOf(handler, 'fetch')(request(), {}, ctx)))
    await sleep(20)
    release.resolve({ code: ExportResultCode.SUCCESS })
    await Promise.all(contexts.map(async (ctx) => ctx.settled()))

    expect(forceFlush.mock.calls.length).toBeLessThanOrEqual(2)
  })

  it('gives up on a processor that never finishes flushing', async () => {
    vi.useFakeTimers()
    try {
      const never: SpanProcessor = {
        forceFlush: async () => deferred<undefined>().promise.then(() => undefined),
        onEnd: () => undefined,
        onStart: () => undefined,
        shutdown: async () => Promise.resolve(),
      }
      const handler = instrument({ scheduled: () => undefined }, { ...otlpConfig, additionalSpanProcessors: [never] })
      const ctx = createExecutionContext()
      await handlerOf(handler, 'scheduled')({ cron: '* * * * *', scheduledTime: 0 }, {}, ctx)
      const onSettled = vi.fn<() => void>()
      ctx.settled().then(onSettled, onSettled)

      await vi.advanceTimersByTimeAsync(31_000)

      expect(onSettled).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('covers a span that ends right after the handler returned', async () => {
    const ended = deferred<undefined>()
    // The real wait is one millisecond, which can pass before a busy machine runs the callback below.
    vi.stubGlobal('scheduler', { wait: async () => ended.promise })
    const handler = instrument(
      {
        fetch: () => {
          const span = trace.getTracer('app').startSpan('not awaited')
          runLater(() => {
            span.end()
            ended.resolve(undefined)
          })
          return new Response('ok')
        },
      },
      otlpConfig
    )

    await sendRequest(handler)

    expect(network.uploadedSpans().map((span) => span.name)).toEqual(['fetchHandler GET /', 'not awaited'])
  })
})

describe('Durable Object uploads', () => {
  class Room implements DurableObject {
    fetch(): Response {
      return new Response('ok')
    }

    webSocketMessage(): void {
      return undefined
    }
  }

  it('are combined across calls while an earlier upload is in flight', async () => {
    const firstUpload = deferred<Response>()
    network.respond = async () => (network.calls.length === 1 ? firstUpload.promise : Promise.resolve(new Response('ok')))
    const { settled, state } = createObjectState()
    const InstrumentedRoom = instrumentDO(Room as DOClass, otlpConfig)
    const room = new InstrumentedRoom(state, {}) as unknown as Room

    for (let index = 0; index < 300; index += 1) {
      room.webSocketMessage()
      // eslint-disable-next-line no-await-in-loop -- messages arrive one per turn
      await Promise.resolve()
    }
    await flushMicrotasks()
    firstUpload.resolve(new Response('ok'))
    await settled()

    expect(network.uploads()).toHaveLength(2)
    expect(network.uploadedSpans()).toHaveLength(300)
  })

  it('start no timer, which could hold back timers of the application', async () => {
    const wait = vi.fn<() => Promise<void>>(async () => Promise.resolve())
    vi.stubGlobal('scheduler', { wait })
    const timers = [vi.spyOn(globalThis, 'setTimeout'), vi.spyOn(AbortSignal, 'timeout')]
    const { settled, state } = createObjectState()
    const InstrumentedRoom = instrumentDO(Room as DOClass, {
      ...otlpConfig,
      additionalSpanProcessors: [
        new SimpleSpanProcessor({
          export: (_spans, report) => {
            report({ code: ExportResultCode.SUCCESS })
          },
          shutdown: async () => Promise.resolve(),
        }),
      ],
    })

    ;(new InstrumentedRoom(state, {}) as unknown as Room).webSocketMessage()
    await settled()

    expect(network.uploads()).toHaveLength(1)
    expect([wait, ...timers].map((timer) => timer.mock.calls.length)).toEqual([0, 0, 0])
  })

  it('let each call finish while later calls keep the object busy', async () => {
    network.respond = async () => {
      await flushMicrotasks()
      return new Response('ok')
    }
    const { pending, state } = createObjectState()
    const InstrumentedRoom = instrumentDO(Room as DOClass, otlpConfig)
    const room = new InstrumentedRoom(state, {}) as unknown as Room

    let mostPending = 0
    for (let index = 0; index < 200; index += 1) {
      room.webSocketMessage()
      // eslint-disable-next-line no-await-in-loop -- messages keep arriving while uploads are sent
      await flushMicrotasks()
      mostPending = Math.max(mostPending, pending())
    }

    expect(mostPending).toBeLessThan(10)
  })

  it('continue after an exporter that never calls back', async () => {
    const exported: string[][] = []
    const exporter: SpanExporter = {
      export: (spans, report) => {
        exported.push(spans.map((span) => span.name))
        if (exported.length > 1) {
          report({ code: ExportResultCode.SUCCESS })
        }
      },
      shutdown: async () => Promise.resolve(),
    }
    const { settled, state } = createObjectState()
    const InstrumentedRoom = instrumentDO(Room as DOClass, { ...baseConfig, exporter })
    const room = new InstrumentedRoom(state, {}) as unknown as Room
    const now = vi.spyOn(Date, 'now').mockReturnValue(0)

    room.webSocketMessage()
    await flushMicrotasks()
    room.webSocketMessage()
    now.mockReturnValue(31_000)
    room.webSocketMessage()
    await settled()

    const name = 'Durable Object RPC webSocketMessage'
    expect(exported).toEqual([[name], [name, name]])
  })

  it('are dropped with one warning when too many spans wait', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const firstUpload = deferred<Response>()
    network.respond = async () => (network.calls.length === 1 ? firstUpload.promise : Promise.resolve(new Response('ok')))
    const { settled, state } = createObjectState()
    const InstrumentedRoom = instrumentDO(Room as DOClass, otlpConfig)
    const room = new InstrumentedRoom(state, {}) as unknown as Room

    room.webSocketMessage()
    await flushMicrotasks()
    for (let index = 0; index < 10_050; index += 1) {
      room.webSocketMessage()
    }
    firstUpload.resolve(new Response('ok'))
    await settled()

    // Each call has a configuration of its own, which counts for more memory than its one small span.
    const sent = network.uploadedSpans().length
    expect(sent).toBeGreaterThan(5000)
    expect(sent).toBeLessThan(6000)
    expect(warn.mock.calls).toEqual([
      [
        'Logfire: spans were dropped because more than 10000, or about 32 MB of them, were waiting to be exported. Traces with errors are kept before others.',
      ],
    ])
  })

  it('continue after a stalled upload when no more spans may wait', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const stalled = deferred<Response>()
    network.respond = async () => (network.calls.length === 1 ? stalled.promise : Promise.resolve(new Response('ok')))
    const { settled, state } = createObjectState()
    const InstrumentedRoom = instrumentDO(Room as DOClass, otlpConfig)
    const room = new InstrumentedRoom(state, {}) as unknown as Room
    const now = vi.spyOn(Date, 'now').mockReturnValue(0)

    room.webSocketMessage()
    await flushMicrotasks()
    for (let index = 0; index < 10_000; index += 1) {
      room.webSocketMessage()
    }
    now.mockReturnValue(31_000)
    room.webSocketMessage()
    await settled()

    // The stalled upload, and all that were waiting for it.
    expect(network.uploadedSpans().length).toBeGreaterThan(5000)
  })

  it('stay separate for calls that export to different destinations', async () => {
    const { settled, state } = createObjectState()
    const InstrumentedRoom = instrumentDO(Room as DOClass, (_env, trigger) => ({
      ...baseConfig,
      exporter: { url: trigger instanceof Request ? 'https://other.test/v1/traces' : COLLECTOR_URL },
    }))
    const room = new InstrumentedRoom(state, {}) as unknown as { fetch(request: Request): Promise<Response> } & Room

    room.webSocketMessage()
    await room.fetch(request())
    await settled()

    expect(network.calls.map(([input]) => urlOf(input)).sort()).toEqual([COLLECTOR_URL, 'https://other.test/v1/traces'])
  })
})
