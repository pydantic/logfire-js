/// <reference types="@cloudflare/workers-types" />

import { SpanStatusCode, trace } from '@opentelemetry/api'
import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import type { SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { BatchSpanProcessor, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { BoundedItems } from '../src/bounded'
import type { DOClass } from '../src/instrumentation/do'
import { instrument, instrumentDO } from '../src/sdk'
import type { TraceConfig } from '../src/types'
import {
  COLLECTOR_URL,
  createExecutionContext,
  createObjectState,
  deferred,
  FakeNetwork,
  flushMicrotasks,
  handlerOf,
  sendRequest,
  settledWithin,
  sleep,
} from './harness'

const network = new FakeNetwork()
const NEVER = deferred<Response>().promise
const MEGABYTE = 'x'.repeat(1_000_000)

const baseConfig = {
  instrumentation: { instrumentGlobalCache: false, instrumentGlobalFetch: true },
  service: { name: 'limits' },
}
const otlpConfig: TraceConfig = { ...baseConfig, exporter: { url: COLLECTOR_URL } }

const request = () => new Request('https://app.test/')

function log(name: string, { failed = false, text = '' }: { failed?: boolean; text?: string } = {}): void {
  const span = trace.getTracer('app').startSpan(name, { attributes: { text } })
  if (failed) {
    span.setStatus({ code: SpanStatusCode.ERROR })
  }
  span.end()
}

/** Reports nothing until `release()`, and everything at once after it. */
function heldExporter(): { exporter: SpanExporter; release: () => void } {
  const released = deferred<ExportResult>()
  return {
    exporter: {
      export: (_spans, report) => {
        released.promise.then(report, report)
      },
      shutdown: async () => Promise.resolve(),
    },
    release: () => {
      released.resolve({ code: ExportResultCode.SUCCESS })
    },
  }
}

function wrapped(inner: SpanProcessor): SpanProcessor {
  return {
    forceFlush: async () => inner.forceFlush(),
    onEnd: (span) => {
      inner.onEnd(span)
    },
    onStart: (span, context) => {
      inner.onStart(span, context)
    },
    shutdown: async () => inner.shutdown(),
  }
}

class Room implements DurableObject {
  fetch(): Response {
    return new Response('ok')
  }

  say(text: string, failed?: boolean): void {
    log('said', { ...(failed === undefined ? {} : { failed }), text })
  }
}

function createRoom(config: Parameters<typeof instrumentDO>[1] = otlpConfig) {
  const { pending, settled, state } = createObjectState()
  const InstrumentedRoom = instrumentDO(Room as DOClass, config)
  return { pending, room: new InstrumentedRoom(state, {}) as unknown as Room, settled, state }
}

beforeAll(async () => {
  vi.stubGlobal('scheduler', { wait: async () => Promise.resolve() })
  network.install()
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

describe('BoundedItems', () => {
  const options = { important: false, maxSize: 100, size: 10 }

  it('refuses ordinary items past the count or the size', () => {
    const byCount = new BoundedItems<string>(2)
    expect(['a', 'b', 'c'].map((item) => byCount.add(item, options))).toEqual([[], [], ['c']])
    const bySize = new BoundedItems<string>(10)
    expect(['a', 'b', 'c'].map((item) => bySize.add(item, { ...options, size: 45 }))).toEqual([[], [], ['c']])
    expect(bySize.items()).toEqual(['a', 'b'])
  })

  it('drops the newest ordinary items for an important one, and nothing for one that cannot fit', () => {
    const items = new BoundedItems<string>(10)
    items.add('error', { ...options, important: true, size: 30 })
    items.add('old', { ...options, size: 30 })
    items.add('new', { ...options, size: 30 })
    expect(items.add('too large', { ...options, important: true, size: 80 })).toEqual(['too large'])
    expect(items.add('second error', { ...options, important: true, size: 40 })).toEqual(['new'])
    expect(items.items()).toEqual(['error', 'old', 'second error'])
    expect(items.size).toBe(100)
  })

  it('takes a first item of any size', () => {
    const items = new BoundedItems<string>(1)
    expect(items.add('large', { ...options, count: 5, size: 1000 })).toEqual([])
  })
})

describe('the finished spans of one trace', () => {
  it('are limited in size, and keep errors and the first span', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const handler = instrument(
      {
        fetch: () => {
          for (let index = 0; index < 60; index += 1) {
            log('ordinary', { text: MEGABYTE })
          }
          log('failed', { failed: true, text: MEGABYTE })
          return new Response('ok')
        },
      },
      otlpConfig
    )

    await sendRequest(handler)

    const names = network.uploadedSpans().map(({ name }) => name)
    expect(names.filter((name) => name !== 'ordinary')).toEqual(['failed', 'fetchHandler GET /'])
    expect(names).toHaveLength(32)
    expect(warn.mock.calls).toEqual([
      [
        'Logfire: spans were dropped because one trace had more than about 32 MB of finished spans. Its first span and spans with errors are kept before others.',
      ],
    ])
  })
})

describe('a span with a name that is not a string', () => {
  it('does not stop the export of its trace', async () => {
    const exporter = new InMemorySpanExporter()
    const handler = instrument(
      {
        fetch: () => {
          const span = trace.getTracer('app').startSpan(undefined as unknown as string)
          span.addEvent(undefined as unknown as string)
          span.end()
          return new Response('ok')
        },
      },
      { ...baseConfig, exporter }
    )
    await sendRequest(handler)
    expect(exporter.getFinishedSpans()).toHaveLength(2)
  })
})

describe('many small spans', () => {
  it('fit in one trace', async () => {
    const exporter = new InMemorySpanExporter()
    const handler = instrument(
      {
        fetch: () => {
          for (let index = 0; index < 25_000; index += 1) {
            trace.getTracer('app').startSpan('small').end()
          }
          return new Response('ok')
        },
      },
      { ...baseConfig, exporter }
    )
    await sendRequest(handler)
    expect(exporter.getFinishedSpans()).toHaveLength(25_001)
  })
})

describe('traces that wait for an upload of a Durable Object', () => {
  it('are limited in size, and keep errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const firstUpload = deferred<Response>()
    network.respond = async () => (network.calls.length === 1 ? firstUpload.promise : Promise.resolve(new Response('ok')))
    const { room, settled } = createRoom()

    room.say('first')
    await flushMicrotasks()
    for (let index = 0; index < 60; index += 1) {
      room.say(MEGABYTE)
    }
    room.say('failed', true)
    firstUpload.resolve(new Response('ok'))
    await settled()

    const texts = network.uploadedSpans().flatMap(({ attributes, name }) => (name === 'said' ? [attributes.text] : []))
    expect(texts).toHaveLength(33)
    expect(texts.at(0)).toBe('first')
    expect(texts.at(-1)).toBe('failed')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('leave no room for more while uploads that were given up can still hold theirs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    network.respond = async () => (network.calls.length <= 2 ? NEVER : Promise.resolve(new Response('ok')))
    const { room } = createRoom()
    const now = vi.spyOn(Date, 'now').mockReturnValue(0)
    const say = (count: number) => {
      for (let index = 0; index < count; index += 1) {
        room.say(MEGABYTE)
      }
    }

    say(20)
    await flushMicrotasks()
    now.mockReturnValue(31_000)
    say(1)
    await flushMicrotasks()
    say(30)
    now.mockReturnValue(62_000)
    say(1)
    await flushMicrotasks()
    await flushMicrotasks()

    // Of 32 MB, the first upload still counts for 20.
    expect(network.uploads().length).toBeGreaterThan(2)
    expect(network.uploadedSpans().filter(({ name }) => name === 'said').length).toBeLessThan(20)
  })
})

describe('the waitUntil() promises of a Durable Object', () => {
  const callMany = async (room: Room, count: number) => {
    for (let index = 0; index < count; index += 1) {
      room.say('hello')
      // eslint-disable-next-line no-await-in-loop -- messages arrive one per turn
      await flushMicrotasks()
    }
  }

  it('do not grow with the calls while the endpoint is silent', async () => {
    network.respond = async () => NEVER
    const { pending, room } = createRoom()
    await callMany(room, 200)
    expect(pending()).toBeLessThan(5)
  })

  it('do not grow with the calls while the application keeps one pending', async () => {
    const { pending, room, state } = createRoom()
    const keepsPending = class extends Room {
      constructor(own: DurableObjectState) {
        super()
        own.waitUntil(NEVER)
      }
    }
    const Instrumented = instrumentDO(keepsPending as DOClass, otlpConfig)
    const busy = new Instrumented(state, {}) as unknown as Room
    await callMany(busy, 200)
    expect(pending()).toBeLessThan(5)
    expect(room).toBeDefined()
    expect(network.uploadedSpans().filter(({ name }) => name === 'said')).toHaveLength(200)
  })

  it.each([
    ['a processor', (inner: SpanProcessor) => inner],
    ['a processor that wraps it', wrapped],
  ])('do not grow with the calls while %s waits for an export of a cancelled request', async (_name, wrap) => {
    const { exporter } = heldExporter()
    const shared = wrap(new SimpleSpanProcessor(exporter))
    const config = { ...otlpConfig, additionalSpanProcessors: [shared] }
    await handlerOf(instrument({ fetch: () => new Response('ok') }, config), 'fetch')(request(), {}, createExecutionContext())
    const { pending, room } = createRoom(config)
    await callMany(room, 200)
    expect(pending()).toBeLessThan(15)
  })

  it('flush a processor for each call, and together when many flushes run', async () => {
    const flushes: (() => void)[] = []
    const processor: SpanProcessor = {
      forceFlush: async () =>
        new Promise<void>((resolve) => {
          flushes.push(resolve)
        }),
      onEnd: () => undefined,
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    const { room, settled } = createRoom({ ...otlpConfig, additionalSpanProcessors: [processor] })
    await callMany(room, 30)
    expect(flushes).toHaveLength(10)
    flushes[3]?.()
    await flushMicrotasks()
    expect(flushes).toHaveLength(11)
    flushes.forEach((finish) => {
      finish()
    })
    await settled()
    expect(flushes).toHaveLength(11)
  })

  it('wait for work that a call adds right after the previous call', async () => {
    let ended = 0
    let endedAtFlush = 0
    const processor: SpanProcessor = {
      forceFlush: async () => {
        endedAtFlush = ended
        return Promise.resolve()
      },
      onEnd: () => {
        ended += 1
      },
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    const work = deferred<undefined>()
    const { settled, state } = createObjectState()
    class Working extends Room {
      private readonly state: DurableObjectState
      constructor(own: DurableObjectState) {
        super()
        this.state = own
      }
      start(): void {
        const span = trace.getTracer('app').startSpan('late')
        this.state.waitUntil(
          work.promise.then(() => {
            span.end()
          })
        )
      }
    }
    const Instrumented = instrumentDO(Working as DOClass, { ...otlpConfig, additionalSpanProcessors: [processor] })
    const room = new Instrumented(state, {}) as unknown as Working
    room.say('first')
    await Promise.resolve()
    await Promise.resolve()
    room.start()
    await flushMicrotasks()
    work.resolve(undefined)
    await settled()
    expect(ended).toBe(4)
    expect(endedAtFlush).toBe(4)
  })

  it('do not wait for flushes that another object started', async () => {
    let flushed = 0
    const processor: SpanProcessor = {
      forceFlush: async () => {
        flushed += 1
        return flushed <= 10 ? deferred<undefined>().promise.then(() => undefined) : Promise.resolve()
      },
      onEnd: () => undefined,
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    const config = { ...otlpConfig, additionalSpanProcessors: [processor] }
    await callMany(createRoom(config).room, 20)
    expect(flushed).toBe(10)
    const { room, settled } = createRoom(config)
    room.say('hello')
    expect(await settledWithin(settled(), 1000)).toBe(true)
    expect(flushed).toBe(11)
  })

  it('share flushes of a simple processor between objects', async () => {
    const { exporter, release } = heldExporter()
    const shared = new SimpleSpanProcessor(exporter)
    const forceFlush = vi.spyOn(shared, 'forceFlush')
    const rooms = Array.from({ length: 50 }, () => createRoom({ ...otlpConfig, additionalSpanProcessors: [shared] }))
    rooms.forEach(({ room }) => {
      room.say('hello')
    })
    await flushMicrotasks()
    release()
    await Promise.all(rooms.map(async ({ settled }) => settled()))
    expect(forceFlush.mock.calls.length).toBeLessThan(15)
  })

  it('flush processors that each call brings before too many are kept', async () => {
    let flushed = 0
    const config = (): TraceConfig => ({
      ...otlpConfig,
      additionalSpanProcessors: [
        {
          forceFlush: async () => {
            flushed += 1
            return Promise.resolve()
          },
          onEnd: () => undefined,
          onStart: () => undefined,
          shutdown: async () => Promise.resolve(),
        },
      ],
    })
    const { room } = createRoom(config)
    // All calls end before the first flush can start.
    for (let index = 0; index < 1100; index += 1) {
      room.say('hello')
    }
    await flushMicrotasks()
    await flushMicrotasks()
    // One of the constructor, flushed twice.
    expect(flushed).toBe(1102)
  })
})

describe('a processor that invocations share', () => {
  it('is flushed together for overlapping invocations when it wraps another one', async () => {
    const { exporter, release } = heldExporter()
    const shared = wrapped(new SimpleSpanProcessor(exporter))
    const forceFlush = vi.spyOn(shared, 'forceFlush')
    const handler = instrument(
      { fetch: () => new Response('ok') },
      { ...baseConfig, additionalSpanProcessors: [shared], exporter: new InMemorySpanExporter() }
    )

    const contexts = Array.from({ length: 50 }, () => createExecutionContext())
    await Promise.all(contexts.map(async (ctx) => handlerOf(handler, 'fetch')(request(), {}, ctx)))
    await sleep(20)
    release()
    await Promise.all(contexts.map(async (ctx) => ctx.settled()))

    expect(forceFlush.mock.calls.length).toBeLessThanOrEqual(2)
  })

  it('is flushed for an invocation while the flush of an earlier one never ends', async () => {
    const exported: string[][] = []
    const shared = new BatchSpanProcessor(
      {
        export: (spans, report) => {
          exported.push(spans.map(({ name }) => name))
          if (exported.length > 1) {
            report({ code: ExportResultCode.SUCCESS })
          }
        },
        shutdown: async () => Promise.resolve(),
      },
      { scheduledDelayMillis: 600_000 }
    )
    const config = { ...otlpConfig, additionalSpanProcessors: [shared] }
    const handler = instrument({ fetch: () => new Response('ok') }, config)
    const start = async (path: string) => {
      const ctx = createExecutionContext()
      await handlerOf(handler, 'fetch')(new Request(`https://app.test/${path}`), {}, ctx)
      return ctx
    }
    await start('cancelled')
    await sleep(20)
    const second = await start('second')
    expect(await settledWithin(second.settled(), 5000)).toBe(true)
    const { room, settled } = createRoom(config)
    room.say('hello')
    expect(await settledWithin(settled(), 5000)).toBe(true)

    expect(exported.slice(0, 2)).toEqual([['fetchHandler GET /cancelled'], ['fetchHandler GET /second']])
    expect(exported.flat()).toContain('said')
  })

  it('is flushed for each invocation when forceFlush() returns nothing', async () => {
    const forceFlush = vi.fn<() => void>()
    const processor = {
      forceFlush,
      onEnd: () => undefined,
      onStart: () => undefined,
      shutdown: () => undefined,
    } as unknown as SpanProcessor
    const handler = instrument({ fetch: () => new Response('ok') }, { ...otlpConfig, additionalSpanProcessors: [processor] })
    for (let index = 0; index < 4; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- one after another
      await sendRequest(handler)
    }
    expect(forceFlush).toHaveBeenCalledTimes(4)
  })

  it('delays later invocations for a short time only after an export that never settles', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      let flush = async () => deferred<undefined>().promise
      const shared = wrapped({
        forceFlush: async () => {
          await flush()
        },
        onEnd: () => undefined,
        onStart: () => undefined,
        shutdown: async () => Promise.resolve(),
      })
      const handler = instrument({ scheduled: () => undefined }, { ...otlpConfig, additionalSpanProcessors: [shared] })
      const invoke = async (milliseconds: number): Promise<boolean> => {
        const ctx = createExecutionContext()
        await handlerOf(handler, 'scheduled')({ cron: '* * * * *', scheduledTime: 0 }, {}, ctx)
        let isSettled = false
        ctx.settled().then(
          () => {
            isSettled = true
          },
          () => undefined
        )
        await vi.advanceTimersByTimeAsync(milliseconds)
        return isSettled
      }

      expect(await invoke(29_000)).toBe(false)
      await vi.advanceTimersByTimeAsync(2000)
      expect(await invoke(6000)).toBe(true)
      expect(await invoke(4000)).toBe(false)
      await vi.advanceTimersByTimeAsync(20_000)
      // One invocation in 30 seconds gets the full time.
      expect(await invoke(6000)).toBe(false)
      expect(await invoke(6000)).toBe(true)
      expect(warn.mock.calls).toEqual([
        [
          'Logfire: forceFlush() of a span processor did not finish in 30 seconds. Until it finishes again, most invocations wait at most 5 seconds for this processor.',
        ],
      ])

      flush = async () => Promise.resolve(undefined)
      expect(await invoke(10)).toBe(true)
      flush = async () => deferred<undefined>().promise
      expect(await invoke(29_000)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
