/// <reference types="@cloudflare/workers-types" />

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import logfire, { getTailConfig, instrumentInProcess, instrumentTail } from './index'

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c'

// Getters and private fields, which a spread or a copy of the object would lose.
class Options {
  readonly #name = 'orders'
  get environment(): string {
    return 'staging'
  }
  get handlers() {
    return { fetch: { acceptTraceContext: false } }
  }
  get service() {
    return new Service(this.#name)
  }
}

class Service {
  readonly #name: string
  constructor(name: string) {
    this.#name = name
  }
  get name(): string {
    return this.#name
  }
  get namespace(): string {
    return 'shop'
  }
}

interface Message {
  resourceSpans: {
    resource: { attributes: { key: string; value: { stringValue?: string } }[] }
    scopeSpans: { spans: { name: string; traceId: string }[] }[]
  }[]
}

async function call(handler: object): Promise<void> {
  const pending: Promise<unknown>[] = []
  const request = new Request('https://orders.test/', { headers: { traceparent: `00-${TRACE_ID}-b7ad6b7169203331-01` } })
  const fetchHandler = Reflect.get(handler, 'fetch') as (...args: unknown[]) => Promise<Response>
  await fetchHandler.call(
    handler,
    request,
    { LOGFIRE_TOKEN: 'made-up' },
    { waitUntil: (promise: Promise<unknown>) => pending.push(promise) }
  )
  await Promise.all(pending)
}

const resourceOf = (message: Message | undefined) =>
  Object.fromEntries((message?.resourceSpans[0]?.resource.attributes ?? []).map(({ key, value }) => [key, value.stringValue]))
const spansOf = (message: Message) => message.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))

let bodies: Message[] = []
let logged: Message[] = []

beforeEach(() => {
  bodies = []
  logged = []
  vi.stubGlobal('scheduler', { wait: async () => Promise.resolve() })
  vi.stubGlobal('fetch', async (_url: unknown, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as Message)
    return Promise.resolve(new Response('ok'))
  })
  vi.spyOn(console, 'log').mockImplementation((message: Message) => {
    logged.push(message)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const instrumentation = { instrumentGlobalCache: false, instrumentGlobalFetch: false }

describe('options that a class defines as getters', () => {
  class Config extends Options {
    get instrumentation() {
      return instrumentation
    }
  }

  it.each([
    ['instrumentInProcess', instrumentInProcess, () => bodies],
    ['instrumentTail', instrumentTail, () => logged],
  ] as const)('apply in %s()', async (_name, instrument, messages) => {
    await call(instrument({ fetch: () => new Response('ok') }, new Config()))

    const [message] = messages()
    expect(resourceOf(message)).toMatchObject({
      'deployment.environment.name': 'staging',
      'service.name': 'orders',
      'service.namespace': 'shop',
    })
    expect(spansOf(message as Message).map(({ traceId }) => traceId)).not.toContain(TRACE_ID)
  })

  it('keep the service name when the release comes from the build', () => {
    vi.stubGlobal('_logfireRelease', '9f3c2ab')
    expect(getTailConfig(new Config())({}).service).toEqual({ name: 'orders', namespace: 'shop', version: '9f3c2ab' })
  })
})

describe('the messages for the tail worker', () => {
  it('split a large trace, and have each span once', async () => {
    const customer = 'x'.repeat(16_000)
    const handler = {
      fetch: () => {
        for (let index = 0; index < 1200; index += 1) {
          if (index % 10 === 0) {
            logfire.info('large', { customer })
          } else {
            logfire.startSpan('small').end()
          }
        }
        return new Response('ok')
      },
    }
    await call(instrumentTail(handler, { instrumentation, service: { name: 'tail' } }))

    const counts = logged.map((message) => spansOf(message).length)
    expect(counts.reduce((total, count) => total + count, 0)).toBe(1201)
    expect(Math.max(...counts)).toBeLessThanOrEqual(512)
    expect(Math.max(...logged.map((message) => JSON.stringify(message).length))).toBeLessThan(1_500_000)
    expect(logged.map((message) => resourceOf(message)['service.name'])).toEqual(logged.map(() => 'tail'))
  })
})
