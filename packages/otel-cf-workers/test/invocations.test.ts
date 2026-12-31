/// <reference types="@cloudflare/workers-types" />

import type { Span } from '@opentelemetry/api'
import { context, SpanStatusCode, trace } from '@opentelemetry/api'
import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import type { ReadableSpan, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DOClass } from '../src/instrumentation/do'
import { instrument, instrumentDO } from '../src/sdk'
import { BatchTraceSpanProcessor } from '../src/spanprocessor'
import type { TraceConfig } from '../src/types'
import {
  COLLECTOR_URL,
  collectGarbage,
  createExecutionContext,
  createObjectState,
  deferred,
  FakeNetwork,
  flushMicrotasks,
  handlerOf,
  sendRequest,
  settledWithin,
  urlOf,
} from './harness'

const network = new FakeNetwork()

const baseConfig = {
  instrumentation: { instrumentGlobalCache: false, instrumentGlobalFetch: true },
  service: { name: 'invocations' },
}
const config: TraceConfig = { ...baseConfig, exporter: { url: COLLECTOR_URL } }

const ok = () => new Response('ok')

const handlerCalls: [name: string, trigger: () => unknown][] = [
  ['fetch', () => new Request('https://app.test/')],
  ['scheduled', () => ({ cron: '* * * * *', scheduledTime: 0 })],
  ['queue', () => ({ messages: [], queue: 'jobs' })],
  ['email', () => ({ headers: new Headers(), to: 'support@example.com' })],
]

beforeAll(async () => {
  vi.stubGlobal('scheduler', { wait: async () => Promise.resolve() })
  network.install()
  await sendRequest(instrument({ fetch: ok }, config))
})

beforeEach(() => {
  network.reset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the receiver of a handler', () => {
  class App {
    readonly #greeting = 'hello'
    seen: string[] = []

    email(): void {
      this.seen.push(this.#greeting)
    }

    fetch(): Response {
      this.seen.push(this.#greeting)
      return new Response('ok')
    }

    queue(): void {
      this.seen.push(this.#greeting)
    }

    scheduled(): void {
      this.seen.push(this.#greeting)
    }
  }

  it.each(handlerCalls)('is the exported object in %s, also after it was instrumented twice', async (name, trigger) => {
    const app = new App()
    const first = instrument(app as unknown as ExportedHandler, config)
    const second = instrument(app as unknown as ExportedHandler, config)

    for (const handler of [first, second]) {
      const ctx = createExecutionContext()
      // eslint-disable-next-line no-await-in-loop -- one invocation after another
      await handlerOf(handler, name)(trigger(), {}, ctx)
      // eslint-disable-next-line no-await-in-loop
      await ctx.settled()
    }

    expect(app.seen).toEqual(['hello', 'hello'])
  })
})

describe('an instrumented handler function', () => {
  it('is still instrumented and keeps its receiver when it is passed on with bind() or called with call()', async () => {
    const app = {
      name: 'app',
      fetch(this: { name: string } | undefined): Response {
        return new Response(this?.name)
      },
    }
    const handler = instrument(app as unknown as ExportedHandler, config)
    const { fetch } = handler as unknown as { fetch: (this: unknown, ...args: unknown[]) => Promise<Response> }
    const ctx = createExecutionContext()
    const request = new Request('https://app.test/')

    const responses = [await fetch.bind(handler)(request, {}, ctx), await fetch.call(handler, request, {}, ctx)]
    await ctx.settled()

    expect(await Promise.all(responses.map(async (response) => response.text()))).toEqual(['app', 'app'])
    expect(network.uploadedSpans()).toHaveLength(2)
  })
})

describe('a bound handler that is instrumented again', () => {
  it('creates one span for each request and keeps its receiver', async () => {
    const app = {
      name: 'app',
      fetch(this: { name: string } | undefined): Response {
        return new Response(this?.name)
      },
    }
    const first = instrument(app as unknown as ExportedHandler, config)
    const { fetch } = first as unknown as { fetch: () => Response }
    const once = await sendRequest(instrument({ fetch: fetch.bind(first) }, config))
    const twice = await sendRequest(instrument({ fetch: fetch.bind(first).bind(undefined) }, config))

    expect(await Promise.all([once.text(), twice.text()])).toEqual(['app', 'app'])
    expect(network.uploadedSpans().map((span) => span.name)).toEqual(['fetchHandler GET /', 'fetchHandler GET /'])
  })
})

describe('a waitUntil that the application replaces', () => {
  // Frameworks and test helpers replace the method to observe what is passed to it.
  function observeWaitUntil(ctx: Pick<ExecutionContext, 'waitUntil'>, observed: unknown[]): void {
    const original = ctx.waitUntil.bind(ctx)
    ctx.waitUntil = (promise) => {
      observed.push(promise)
      original(promise)
    }
  }

  it.each(handlerCalls)('receives the promises of the %s handler, and the spans are still exported', async (name, trigger) => {
    const observed: unknown[] = []
    const work = Promise.resolve('work')
    const handle = (_trigger: unknown, _env: unknown, ctx: ExecutionContext) => {
      observeWaitUntil(ctx, observed)
      ctx.waitUntil(work)
      return new Response('ok')
    }
    const handler = instrument({ [name]: handle }, config)
    const ctx = createExecutionContext()
    await handlerOf(handler, name)(trigger(), {}, ctx)

    expect(await settledWithin(ctx.settled(), 1000)).toBe(true)
    expect(observed).toEqual([work])
    expect(network.uploadedSpans()).toHaveLength(1)
  })

  it('does not stop a Durable Object from exporting its spans', async () => {
    const observed: unknown[] = []
    class Room implements DurableObject {
      constructor(state: DurableObjectState) {
        observeWaitUntil(state, observed)
      }

      alarm(): void {
        return undefined
      }

      fetch(): Response {
        return new Response('ok')
      }

      greet(): string {
        return 'hello'
      }
    }
    const { settled, state } = createObjectState()
    const room = new (instrumentDO(Room as DOClass, config))(state, {}) as unknown as {
      alarm: () => Promise<void>
      fetch: (request: Request) => Promise<Response>
      greet: () => string
    }
    await room.fetch(new Request('https://app.test/'))
    await room.alarm()
    room.greet()

    expect(await settledWithin(settled(), 1000)).toBe(true)
    expect(observed).toEqual([])
    expect(network.uploadedSpans()).toHaveLength(3)
  })
})

describe('application callbacks that throw', () => {
  const fail = () => {
    throw new Error('callback failed')
  }

  it('leaves the request alone and does not sample when the head sampler throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const handler = instrument({ fetch: ok }, { ...config, sampling: { headSampler: { shouldSample: fail, toString: () => 'failing' } } })

    expect((await sendRequest(handler)).status).toBe(200)
    await sendRequest(handler)

    expect(network.uploads()).toEqual([])
    expect(error.mock.calls).toEqual([
      [
        'Logfire: the head sampler failed, so the span counts as not head sampled. Later failures are not reported.',
        new Error('callback failed'),
      ],
    ])
  })

  it('leaves the export to the tail sampler when the head sampler throws, as for any span that is not head sampled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failing = { shouldSample: fail, toString: () => 'failing' }
    const broken = instrument({ fetch: async () => Promise.reject(new Error('broken')) }, { ...config, sampling: { headSampler: failing } })

    await expect(sendRequest(broken)).rejects.toThrow('broken')
    await flushMicrotasks()
    expect(network.uploadedSpans()).toHaveLength(1)

    network.reset()
    await sendRequest(instrument({ fetch: ok }, { ...config, sampling: { headSampler: failing, tailSampler: () => true } }))
    expect(network.uploadedSpans()).toHaveLength(1)
  })

  it('leaves the request alone and drops the trace when the tail sampler throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const handler = instrument({ fetch: ok }, { ...config, sampling: { tailSampler: fail } })

    expect((await sendRequest(handler)).status).toBe(200)

    expect(network.uploads()).toEqual([])
    expect(error.mock.calls).toEqual([
      ['Logfire: the tail sampler failed, so the trace is not exported. Later failures are not reported.', new Error('callback failed')],
    ])
  })

  it('leaves the request alone and exports the trace when a span processor throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const processor: SpanProcessor = {
      forceFlush: async () => Promise.resolve(),
      onEnd: fail,
      onStart: fail,
      shutdown: async () => Promise.resolve(),
    }
    const handler = instrument({ fetch: ok }, { ...config, additionalSpanProcessors: [processor] })

    expect((await sendRequest(handler)).status).toBe(200)

    expect(network.uploadedSpans().map((span) => span.name)).toEqual(['fetchHandler GET /'])
    expect(error.mock.calls).toEqual([['Logfire: a span processor failed. Later failures are not reported.', new Error('callback failed')]])
  })
})

describe('a span whose parent belongs to another invocation', () => {
  const tracer = () => trace.getTracer('app')

  it('is exported by the invocation that started it, to its own destination', async () => {
    let parent: Span | undefined
    const handler = instrument(
      {
        fetch: (request) => {
          if (parent === undefined) {
            parent = tracer().startSpan('parent')
            parent.end()
          } else {
            tracer()
              .startSpan(`child in ${new URL(request.url).pathname}`, {}, trace.setSpan(context.active(), parent))
              .end()
          }
          return new Response('ok')
        },
      },
      (_env, trigger) => ({ ...config, exporter: { url: `https://tenant.test${new URL((trigger as Request).url).pathname}` } })
    )

    await sendRequest(handler, new Request('https://app.test/a'))
    await sendRequest(handler, new Request('https://app.test/b'))

    expect(network.uploadedSpans('https://tenant.test/a').map((span) => span.name)).toEqual(['parent', 'fetchHandler GET /a'])
    const spans = network.uploadedSpans('https://tenant.test/b')
    expect(spans.map((span) => span.name)).toEqual(['child in /b', 'fetchHandler GET /b'])
    expect(spans[0]).toMatchObject({ parentSpanId: parent?.spanContext().spanId, traceId: parent?.spanContext().traceId })
  })

  it('is exported when that invocation ends, also when both share a processor and the parent is still open', async () => {
    const exported: string[] = []
    const shared = new BatchTraceSpanProcessor(recordingExporter(exported))
    let parent: Span | undefined
    const handler = instrument(
      {
        fetch: () => {
          if (parent === undefined) {
            parent = tracer().startSpan('parent')
          } else {
            tracer().startSpan('child', {}, trace.setSpan(context.active(), parent)).end()
          }
          return new Response('ok')
        },
      },
      { ...baseConfig, spanProcessors: [shared] }
    )

    await sendRequest(handler)
    exported.length = 0
    await sendRequest(handler)

    expect(exported).toEqual(['child', 'fetchHandler GET /'])
  })
})

describe('a batching processor shared by all invocations', () => {
  it('does not keep the spans of an invocation that never finishes', async () => {
    const shared = new BatchTraceSpanProcessor(recordingExporter([]))
    const spans: WeakRef<Span>[] = []
    const handler = instrument(
      {
        fetch: async () => {
          trace.getTracer('app').startSpan('finished work').end()
          const span = trace.getActiveSpan()
          if (span !== undefined) {
            spans.push(new WeakRef(span))
          }
          // Stands for an invocation that the runtime stops here.
          return deferred<Response>().promise
        },
      },
      { ...baseConfig, spanProcessors: [shared] }
    )

    Array.from({ length: 5 }).forEach(() => {
      handlerOf(handler, 'fetch')(new Request('https://app.test/'), {}, createExecutionContext()).catch(() => undefined)
    })
    await flushMicrotasks()
    await collectGarbage()

    expect(spans).toHaveLength(5)
    // The last frames that ran can still hold a reference.
    expect(spans.filter((span) => span.deref() !== undefined).length).toBeLessThanOrEqual(1)
  })

  it('exports spans that a wrapping processor passes on with a copy of their context, also when another request ends them', async () => {
    const exported: string[] = []
    let open: Span | undefined
    const inner = new BatchTraceSpanProcessor(recordingExporter(exported))
    const copying: SpanProcessor = {
      forceFlush: async () => inner.forceFlush(),
      onEnd: (span) => {
        const spanContext = { ...span.spanContext() }
        inner.onEnd(Object.create(span, { spanContext: { value: () => spanContext } }) as ReadableSpan)
      },
      onStart: (span, parentContext) => {
        inner.onStart(span, parentContext)
      },
      shutdown: async () => inner.shutdown(),
    }

    const handler = instrument(
      {
        fetch: () => {
          if (open === undefined) {
            open = trace.getTracer('app').startSpan('open')
          } else {
            open.end()
          }
          return new Response('ok')
        },
      },
      { ...baseConfig, spanProcessors: [copying] }
    )

    await sendRequest(handler, new Request('https://app.test/a'))
    expect(exported).toEqual([])
    await sendRequest(handler, new Request('https://app.test/b'))

    expect(exported).toEqual(['fetchHandler GET /a', 'open', 'fetchHandler GET /b'])
  })

  it('does not wait in forceFlush() for an export that was abandoned long ago', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0)
    const shared = new BatchTraceSpanProcessor({ export: () => undefined, shutdown: async () => Promise.resolve() })
    const handler = instrument({ fetch: ok }, { ...baseConfig, spanProcessors: [shared] })
    await handlerOf(handler, 'fetch')(new Request('https://app.test/'), {}, createExecutionContext())

    now.mockReturnValue(31_000)

    expect(await settledWithin(shared.forceFlush(), 1000)).toBe(true)
  })
})

describe('exceptions that mention a URL', () => {
  it('are recorded without its credentials, and reach the application unchanged', async () => {
    const message = 'Request failed: https://user:hunter2@api.test/a?to=b@c, https://user:{hunter2}@api.test/b'
    network.respond = async (input) => (urlOf(input).startsWith('https://api.test/') ? Promise.reject(new TypeError(message)) : ok())
    const caught: unknown[] = []
    const handler = instrument(
      {
        fetch: async () => {
          try {
            return await fetch('https://api.test/a')
          } catch (error) {
            caught.push((error as Error).message)
            trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message })
            throw error
          }
        },
      },
      config
    )

    await expect(sendRequest(handler)).rejects.toThrow('Request failed')
    await flushMicrotasks()

    expect(caught).toEqual([message])
    const spans = network.uploadedSpans()
    expect(spans.map((span) => span.name)).toEqual(['fetch GET api.test', 'fetchHandler GET /'])
    expect(spans.map((span) => span.exceptions[0]?.['exception.message'])).toEqual(
      Array.from({ length: 2 }, () => 'Request failed: https://api.test/a?to=b@c, https://api.test/b')
    )
    expect(JSON.stringify(network.uploads())).not.toContain('hunter2')
  })
})

describe('recorded error text', () => {
  async function recorded(message: string): Promise<unknown> {
    const handler = instrument({ fetch: async () => Promise.reject(new Error(message)) }, config)
    await expect(sendRequest(handler)).rejects.toThrow(message)
    await flushMicrotasks()
    return network.uploadedSpans()[0]?.exceptions[0]?.['exception.message']
  }

  it.each([
    '{"origin":"https://a.test","email":"bob@example.com"}',
    "{'origin':'https://a.test','email':'bob@example.com'}",
    '[{"url":"https://a.test"},{"email":"bob@example.com"}]',
    String.raw`"{\"origin\":\"https://a.test\",\"email\":\"bob@example.com\"}"`,
    '<https://a.test>,<bob@example.com>',
  ])('is unchanged when an email address follows a URL without credentials: %s', async (message) => {
    expect(await recorded(message)).toBe(message)
  })

  it.each([`pa'ss`, `pa"ss`, `'pass'`, `p{a}ss`, 'pa<ss', 'pa>ss', 'pa,ss', 'pa:ss', 'pa@ss'])(
    'has no credentials when the password is %s',
    async (password) => {
      expect(await recorded(`Failed: 'https://user:${password}@a.test/x' and "https://user:${password}@b.test"`)).toBe(
        `Failed: 'https://a.test/x' and "https://b.test"`
      )
    }
  )

  it('can be very long without a space', async () => {
    const message = `https://${'a'.repeat(5_000_000)}`

    expect((await recorded(message)) === message).toBe(true)
  })

  it.each([null, 42, new Error('failed')])('does not throw when the status message is %s', async (message) => {
    const handler = instrument(
      {
        fetch: () => {
          trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR, message: message as unknown as string })
          return new Response('ok')
        },
      },
      config
    )

    expect((await sendRequest(handler)).status).toBe(200)
  })
})

describe('span changes after end()', () => {
  const edit = (spans: ReadableSpan[]) => {
    for (const span of spans as unknown as Span[]) {
      span.setAttribute('url.full', 'edited').updateName('edited')
    }
    return spans
  }
  const exporterThatEdits: SpanExporter = {
    export: (spans, report) => {
      edited.push(...edit(spans))
      report({ code: ExportResultCode.SUCCESS })
    },
    shutdown: async () => Promise.resolve(),
  }
  const buffer: ReadableSpan[] = []
  const processorThatEditsLater: SpanProcessor = {
    forceFlush: async () => {
      await Promise.resolve()
      edited.push(...edit(buffer.splice(0)))
    },
    onEnd: (span) => {
      buffer.push(span)
    },
    onStart: () => undefined,
    shutdown: async () => Promise.resolve(),
  }
  const edited: ReadableSpan[] = []

  it.each<[string, TraceConfig]>([
    ['a post-processor', { ...config, postProcessor: edit }],
    ['a tail sampler', { ...config, sampling: { tailSampler: ({ spans }) => edit(spans).length > 0 } }],
    ['an exporter', { ...baseConfig, exporter: exporterThatEdits }],
    ['a span processor in forceFlush()', { ...baseConfig, spanProcessors: [processorThatEditsLater] }],
  ])('are kept when %s makes them', async (_name, options) => {
    edited.length = 0
    const handler = instrument(
      {
        fetch: () => {
          trace.getTracer('app').startSpan('work').end()
          return new Response('ok')
        },
      },
      options
    )

    await sendRequest(handler)

    const spans = [...network.uploadedSpans(), ...edited]
    expect(spans.map((span) => [span.name, span.attributes['url.full']])).toEqual([
      ['edited', 'edited'],
      ['edited', 'edited'],
    ])
  })

  it.each(['outside any request', 'in onStart'])(
    'are kept when a span processor makes them in a loop that it started %s',
    async (where) => {
      const flush = deferred<undefined>()
      const ended: ReadableSpan[] = []
      let loop: Promise<unknown> | undefined
      const startLoop = () => {
        loop ??= flush.promise.then(() => edit(ended))
      }
      const processor: SpanProcessor = {
        forceFlush: async () => Promise.resolve(),
        onEnd: (span) => {
          ended.push(span)
        },
        onStart: startLoop,
        shutdown: async () => Promise.resolve(),
      }
      if (where === 'outside any request') {
        startLoop()
      }

      await sendRequest(instrument({ fetch: ok }, { ...baseConfig, spanProcessors: [processor] }))
      flush.resolve(undefined)
      await loop

      expect(ended.map((span) => [span.name, span.attributes['url.full']])).toEqual([['edited', 'edited']])
    }
  )

  it('do not reach the export, while changes that processors make in onEnd do', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const processor: SpanProcessor = {
      forceFlush: async () => Promise.resolve(),
      onEnd: (span) => {
        ;(span as unknown as Span).setAttribute('processed', true)
      },
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    const handler = instrument(
      {
        fetch: () => {
          const span = trace.getTracer('app').startSpan('work')
          span.end()
          span.setAttribute('late', 'value')
          span.setAttributes({ later: 'value' })
          span.addEvent('late')
          span.recordException(new Error('late'))
          span.addLink({ context: span.spanContext() })
          span.setStatus({ code: SpanStatusCode.ERROR })
          span.updateName('renamed')
          return new Response('ok')
        },
      },
      { ...config, additionalSpanProcessors: [processor] }
    )

    await sendRequest(handler)

    expect(network.uploadedSpans()[0]).toMatchObject({ attributes: { processed: true }, exceptions: [], name: 'work' })
    expect(network.uploadedSpans()[0]?.attributes).toEqual({ processed: true })
    expect(warn.mock.calls.flat().filter((text) => String(text).includes('has ended'))).toHaveLength(1)
  })
})

function recordingExporter(names: string[]): SpanExporter {
  return {
    export: (spans, report: (result: ExportResult) => void) => {
      names.push(...spans.map((span) => span.name))
      report({ code: ExportResultCode.SUCCESS })
    },
    shutdown: async () => Promise.resolve(),
  }
}
