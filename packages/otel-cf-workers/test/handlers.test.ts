/// <reference types="@cloudflare/workers-types" />

import { propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ActiveConfigPropagator } from '../src/propagator'
import { instrument } from '../src/sdk'
import type { TraceConfig } from '../src/types'
import { COLLECTOR_URL, createExecutionContext, FakeNetwork, handlerOf, sendRequest, urlOf } from './harness'

const network = new FakeNetwork()

const config: TraceConfig = {
  exporter: { url: COLLECTOR_URL },
  instrumentation: { instrumentGlobalCache: false, instrumentGlobalFetch: true },
  service: { name: 'handlers' },
}

const ok = () => new Response('ok')

beforeAll(async () => {
  vi.stubGlobal('scheduler', { wait: async () => Promise.resolve() })
  network.install()
  await sendRequest(instrument({ fetch: ok }, config))
})

beforeEach(() => {
  network.reset()
})

describe('email handler headers', () => {
  const message = {
    from: 'sender@example.com',
    headers: new Headers({
      'DKIM-Signature': 'v=1; b=abc',
      'Message-Id': '<1@example.com>',
      Subject: 'Hello',
      'X-Ticket': '42',
    }),
    to: 'support@example.com',
  }

  async function exportedAttributes(handlers?: TraceConfig['handlers']): Promise<Record<string, unknown> | undefined> {
    const ctx = createExecutionContext()
    const handler = instrument({ email: () => undefined }, { ...config, ...(handlers === undefined ? {} : { handlers }) })
    await handlerOf(handler, 'email')(message, {}, ctx)
    await ctx.settled()
    return network.uploadedSpans()[0]?.attributes
  }

  it('are not captured by default', async () => {
    expect(await exportedAttributes()).toEqual({
      'faas.trigger': 'other',
      'messaging.destination.name': 'support@example.com',
      'rpc.message.id': '<1@example.com>',
    })
  })

  it('are captured when selected', async () => {
    const attributes = await exportedAttributes({ email: { captureHeaders: ['Subject', 'x-ticket'] } })

    expect(Object.entries(attributes ?? {}).filter(([key]) => key.startsWith('email.header.'))).toEqual([
      ['email.header.subject', 'Hello'],
      ['email.header.x-ticket', '42'],
    ])
  })
})

describe('fetch handler span name', () => {
  async function exportedName(
    fetchHandler: () => Response,
    postProcessor: TraceConfig['postProcessor'] = (spans) => spans
  ): Promise<string | undefined> {
    const handler = instrument({ fetch: fetchHandler }, { ...config, postProcessor })
    await sendRequest(handler, new Request('https://app.test/reset/token-1'))
    return network.uploadedSpans()[0]?.name
  }

  it('contains the request path', async () => {
    expect(await exportedName(ok)).toBe('fetchHandler GET /reset/token-1')
  })

  it('follows a path that the post-processor rewrote in place', async () => {
    const name = await exportedName(ok, (spans) => {
      spans.forEach((span) => {
        span.attributes['url.path'] = '/reset/:token'
      })
      return spans
    })

    expect(name).toBe('fetchHandler GET /reset/:token')
  })

  it('follows a path that the post-processor removed from a copy of the span', async () => {
    const copyWithoutPath = (span: ReadableSpan): ReadableSpan =>
      Object.assign(Object.create(Object.getPrototypeOf(span) as object) as ReadableSpan, span, {
        attributes: { ...span.attributes, 'url.path': undefined },
      })

    expect(await exportedName(ok, (spans) => spans.map(copyWithoutPath))).toBe('fetchHandler GET')
  })

  it('keeps a name that the application set', async () => {
    const name = await exportedName(() => {
      trace.getActiveSpan()?.updateName('password reset')
      return new Response('ok')
    })

    expect(name).toBe('password reset')
  })

  it('uses the route when one is set', async () => {
    const name = await exportedName(() => {
      trace.getActiveSpan()?.setAttribute('http.route', '/reset/{token}')
      return new Response('ok')
    })

    expect(name).toBe('fetchHandler GET /reset/{token}')
  })
})

describe('outgoing fetch', () => {
  it.each([
    [
      'names with clear words',
      { APIKey: 'a', CSRFToken: 'b', cacheTtl: 1, userIDs: 'c', userJWT: 'd', userJwt: 'e' },
      ['cf.api_key', 'cf.csrf_token', 'cf.cache_ttl', 'cf.user_ids', 'cf.user_jwt'],
    ],
    [
      'the name of the application when the conversion would hide a sensitive word',
      {
        APIkey: 'a',
        COOKIEjar: 'b',
        CSRFtoken: 'c',
        IDtoken: 'd',
        JWTtoken: 'e',
        PASSword: 'f',
        passWd: 'j',
        SSNvalue: 'g',
        xSRFToken: 'h',
        xSRF: 'i',
      },
      [
        'cf.APIkey',
        'cf.COOKIEjar',
        'cf.CSRFtoken',
        'cf.IDtoken',
        'cf.JWTtoken',
        'cf.PASSword',
        'cf.passWd',
        'cf.SSNvalue',
        'cf.xSRFToken',
        'cf.xSRF',
      ],
    ],
  ])('uses for cf properties %s', async (_label, cf, expected) => {
    const handler = instrument(
      {
        fetch: async () => {
          const outgoing = new Request('https://orders.test/')
          Object.defineProperty(outgoing, 'cf', { value: cf })
          const RealRequest = globalThis.Request
          // Node's Request drops `cf`, which workerd keeps.
          vi.stubGlobal(
            'Request',
            class extends RealRequest {
              cf = cf
            }
          )
          try {
            return await fetch(outgoing)
          } finally {
            globalThis.Request = RealRequest
          }
        },
      },
      config
    )

    await sendRequest(handler)

    const attributes = network.uploadedSpans().find((span) => span.name.startsWith('fetch '))?.attributes ?? {}
    expect(Object.keys(attributes).filter((key) => key.startsWith('cf.'))).toEqual(expected)
  })

  it.each([
    ['inside a handler', async (call: () => Promise<Response>) => sendRequest(instrument({ fetch: call }, config))],
    ['outside a handler', async (call: () => Promise<Response>) => call()],
  ])('passes encodeResponseBody to the runtime %s', async (_name, run) => {
    await run(async () => fetch('https://files.test/a.gz', { encodeResponseBody: 'manual', headers: { a: 'b' } }))

    const call = network.calls.find(([input]) => urlOf(input).startsWith('https://files.test/'))
    expect(call?.[1]).toEqual({ encodeResponseBody: 'manual' })
    expect((call?.[0] as Request).headers.get('a')).toBe('b')
  })
})

describe('instrument called twice with one handler object', () => {
  it('keeps the configuration of each call', async () => {
    const app = { fetch: ok }
    const publicHandler = instrument(app, { ...config, handlers: { fetch: { acceptTraceContext: false } } })
    const internalHandler = instrument(app, config)
    const traceId = '0af7651916cd43dd8448eb211c80319c'
    const traced = () => new Request('https://app.test/', { headers: { traceparent: `00-${traceId}-b7ad6b7169203331-01` } })

    await sendRequest(publicHandler, traced())
    await sendRequest(internalHandler, traced())

    expect(network.uploadedSpans().map((span) => span.traceId === traceId)).toEqual([false, true])
  })

  it('keeps methods of a class that use private fields', async () => {
    class App {
      fetch(): Response {
        return new Response('ok')
      }

      readonly #reply = 'tail'

      tail(): string {
        return this.#reply
      }
    }
    const app = new App()
    instrument(app as unknown as ExportedHandler, config)
    const second = instrument(app as unknown as ExportedHandler, config)

    expect((second as unknown as App).tail()).toBe('tail')
    await sendRequest(second)
    expect(network.uploadedSpans()).toHaveLength(1)
  })
})

describe('configuration object written as a class', () => {
  it('applies options defined as methods and getters', async () => {
    class Config {
      exporter = { url: COLLECTOR_URL }
      service = { name: 'class-config' }
      private readonly replacement = 'removed'

      get handlers(): TraceConfig['handlers'] {
        return { fetch: { acceptTraceContext: false } }
      }

      postProcessor(spans: ReadableSpan[]): ReadableSpan[] {
        spans.forEach((span) => {
          span.attributes['url.full'] = this.replacement
        })
        return spans
      }
    }
    const traceId = '0af7651916cd43dd8448eb211c80319c'
    const handler = instrument({ fetch: ok }, new Config())

    await sendRequest(handler, new Request('https://app.test/', { headers: { traceparent: `00-${traceId}-b7ad6b7169203331-01` } }))

    const spans = network.uploadedSpans()
    expect(spans.map((span) => span.attributes['url.full'])).toEqual(['removed'])
    expect(spans.map((span) => span.traceId === traceId)).toEqual([false])
  })
})

describe('a post-processor that throws', () => {
  it('does not fail the request, and the trace is not sent', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const failure = new Error('post-processor failed')
    const handler = instrument(
      { fetch: ok },
      {
        ...config,
        postProcessor: () => {
          throw failure
        },
      }
    )

    const response = await sendRequest(handler)

    expect(response.status).toBe(200)
    expect(network.uploads()).toEqual([])
    expect(log.mock.calls).toEqual([['Error sending spans to exporter:', failure]])
    log.mockRestore()
  })
})

describe('propagation with a carrier the propagator cannot read', () => {
  const carrier = {
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    tracestate: [{ toString: 0 }],
  }

  it('returns the context unchanged instead of throwing', async () => {
    let extracted: unknown
    const handler = instrument(
      {
        fetch: () => {
          extracted = propagation.extract(ROOT_CONTEXT, carrier)
          return new Response('ok')
        },
      },
      config
    )

    await sendRequest(handler)

    expect(extracted).toBe(ROOT_CONTEXT)
  })

  it('does not throw when injecting fails', () => {
    const failing = {
      extract: () => ROOT_CONTEXT,
      fields: () => [],
      inject: () => {
        throw new Error('cannot inject')
      },
    }

    expect(() => {
      new ActiveConfigPropagator(failing).inject(ROOT_CONTEXT, {}, { set: () => undefined })
    }).not.toThrow()
  })
})

describe('exporter redirects', () => {
  it('are reported as failed exports instead of being followed', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    network.respond = async () => Promise.resolve(new Response(null, { headers: { location: 'https://sso.test/' }, status: 302 }))
    try {
      await sendRequest(instrument({ fetch: ok }, config))

      expect(network.uploads()[0]?.[1]?.redirect).toBe('manual')
      expect((logged.mock.calls[0]?.[1] as Error).message).toBe(
        'Exporter received a redirect (statusCode: 302), which is not followed. Configure the final URL of the endpoint.'
      )
    } finally {
      logged.mockRestore()
    }
  })
})
