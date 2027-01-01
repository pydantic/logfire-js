/// <reference types="@cloudflare/workers-types" />

import { context, ROOT_CONTEXT } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { parseConfig, setConfig } from '../src/config'
import type { DOClass } from '../src/instrumentation/do'
import { instrumentDOClass } from '../src/instrumentation/do'
import { instrumentStorage } from '../src/instrumentation/do-storage'
import { instrumentEnv } from '../src/instrumentation/env'
import { WorkerTracerProvider } from '../src/provider'
import { WorkerTracer } from '../src/tracer'
import { unwrap } from '../src/wrap'
import { createObjectState } from './harness'

const exporter = new InMemorySpanExporter()
const config = parseConfig({ service: { name: 'bindings' }, spanProcessors: [new SimpleSpanProcessor(exporter)] })

async function inHandler<T>(fn: () => Promise<T> | T): Promise<T> {
  return context.with(setConfig(config, ROOT_CONTEXT), async () => fn())
}

beforeAll(() => {
  new WorkerTracerProvider().register()
})

beforeEach(() => {
  exporter.reset()
  vi.stubGlobal('scheduler', { wait: async () => Promise.resolve() })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const statement = { all: async () => Promise.resolve({ meta: {}, results: [] }), bind: () => statement }
const bindings = {
  ANALYTICS: { writeDataPoint: () => undefined },
  DB: { batch: () => [], exec: () => undefined, prepare: () => statement },
  KV: {
    get: async () => Promise.resolve('value'),
    getWithMetadata: async () => Promise.resolve({ cacheStatus: null, metadata: null, value: 'value' }),
  },
}
const env = instrumentEnv(bindings) as unknown as { ANALYTICS: AnalyticsEngineDataset; DB: D1Database; KV: KVNamespace }

it('looks up the same names each time, because an isolate keeps every new name in memory', () => {
  const names: PropertyKey[] = []
  const binding = new Proxy(
    {},
    {
      get: (_target, name) => {
        names.push(name)
        return undefined
      },
    }
  )
  const { BINDING: first } = instrumentEnv({ BINDING: binding })
  const count = names.length
  const { BINDING: second } = instrumentEnv({ BINDING: binding })

  const [earlier, later] = [names.slice(0, count), names.slice(count)]

  expect([first, second]).toEqual([binding, binding])
  expect(later).toEqual(earlier)
})

describe('members inherited from Object.prototype', () => {
  it.each([
    ['D1 database', () => env.DB],
    ['D1 statement', () => env.DB.prepare('select 1')],
    ['KV namespace', () => env.KV],
    ['Analytics Engine dataset', () => env.ANALYTICS],
    ['Durable Object storage', () => instrumentStorage({} as DurableObjectStorage)],
  ])('keep a %s convertible to a string and create no span', async (_name, binding) => {
    const text = await inHandler(() => Reflect.apply(String, undefined, [binding()]))

    expect(text).toBe('[object Object]')
    expect(exporter.getFinishedSpans()).toEqual([])
  })

  it('are returned as they are by an instrumented Durable Object', () => {
    class Vault {
      accessKey = 'key'
    }
    const InstrumentedVault = instrumentDOClass(Vault as unknown as DOClass, () => config)
    const vault = new InstrumentedVault(createObjectState().state, {})

    // workerd tells these apart from RPC methods by comparing the function it reads with the built-in one.
    for (const name of ['__defineGetter__', '__defineSetter__', 'hasOwnProperty', 'valueOf']) {
      expect(Reflect.get(vault, name)).toBe(Reflect.get(Object.prototype, name))
    }
  })

  it('are still instrumented when a class overrides them', async () => {
    class Named {
      toString(): string {
        return 'named'
      }
    }
    const { settled, state } = createObjectState()
    const InstrumentedNamed = instrumentDOClass(Named as unknown as DOClass, () => config)

    expect((new InstrumentedNamed(state, {}) as unknown as Named).toString()).toBe('named')
    await settled()
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(['Durable Object RPC toString'])
  })
})

interface LooseStorage {
  put: (...args: unknown[]) => Promise<unknown>
}

describe('calls whose arguments the span attributes do not expect', () => {
  it.each([
    ['null key', [null, 'v']],
    ['undefined key', [undefined, 'v']],
    ['number key with a null value', [1, null]],
    ['entries without a prototype', [Object.assign(Object.create(null) as object, { a: 1 })]],
    ['array key', [['a', 'b'], 'v']],
  ])('resolve like the runtime does for storage.put with a %s', async (_name, args) => {
    const put = vi.fn<(...args: unknown[]) => Promise<string>>(async () => Promise.resolve('stored'))
    const storage = instrumentStorage({ put } as unknown as DurableObjectStorage)

    const result = await inHandler(async () => (storage as unknown as LooseStorage).put(...args))

    expect(result).toBe('stored')
    expect(put).toHaveBeenCalledWith(...args)
    expect(exporter.getFinishedSpans().map((span) => span.status.code)).toEqual([0])
  })

  it('records a key that the runtime converts to a string as one key', async () => {
    const storage = instrumentStorage({ put: async () => Promise.resolve() } as unknown as DurableObjectStorage)

    await inHandler(async () => (storage as unknown as LooseStorage).put(null, 'v'))

    expect(exporter.getFinishedSpans()[0]?.attributes).toMatchObject({ 'db.cf.do.key': 'null' })
  })

  it('resolve like the runtime does for KV reads with null options', async () => {
    const results = await inHandler(async () => {
      const kv = env.KV as unknown as Record<'get' | 'getWithMetadata', (...args: unknown[]) => Promise<unknown>>
      return Promise.all([kv.get('key', null), kv.getWithMetadata('key', null)])
    })

    expect(results).toEqual(['value', { cacheStatus: null, metadata: null, value: 'value' }])
    expect(exporter.getFinishedSpans().map((span) => span.status.code)).toEqual([0, 0])
  })
})

describe('ctx and env chosen by a Durable Object class', () => {
  function nativeBase() {
    class Base {
      ctx: unknown
      env: unknown
      constructor(ctx: unknown, baseEnv: unknown) {
        this.ctx = ctx
        this.env = baseEnv
      }
    }
    // A bound function reports `[native code]`, like the `DurableObject` base class in workerd.
    const NativeBase: typeof Base = Base.bind(null)
    Object.defineProperty(NativeBase, 'prototype', { value: Base.prototype })
    return NativeBase
  }

  it('are kept when the class derived its own env', () => {
    class Room extends nativeBase() {
      constructor(ctx: unknown, rawEnv: { ALLOW_GUESTS: string }) {
        super(ctx, { ALLOW_GUESTS: rawEnv.ALLOW_GUESTS === 'true' })
      }
    }
    const { state } = createObjectState()
    const InstrumentedRoom = instrumentDOClass(Room as unknown as DOClass, () => config)
    const room = new InstrumentedRoom(state, { ALLOW_GUESTS: 'false' }) as unknown as Room

    expect(room.env).toEqual({ ALLOW_GUESTS: false })
    expect(room.ctx).not.toBe(state)
    expect(unwrap(room.ctx as object)).toBe(state)
  })

  it('are not added to a class that has none', () => {
    const NativeBase = EventTarget.bind(null)
    Object.defineProperty(NativeBase, 'prototype', { value: EventTarget.prototype })
    class Room extends NativeBase {}
    const InstrumentedRoom = instrumentDOClass(Room as unknown as DOClass, () => config)

    expect(Object.keys(new InstrumentedRoom(createObjectState().state, { SETTING: '1' }))).toEqual([])
  })
})

describe('warning about a span started outside a handler', () => {
  it('does not contain the span name', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      new WorkerTracer().startSpan('Cache visitor-42 match', {}, ROOT_CONTEXT)

      expect(warn.mock.calls).toEqual([
        [
          'Logfire: a span was dropped because it started outside an instrumented handler. Wrap the Worker handler with instrument() and each Durable Object class with instrumentDO().',
        ],
      ])
    } finally {
      warn.mockRestore()
    }
  })
})
