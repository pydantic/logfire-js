import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import type { ToolSet } from 'ai'

import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { context, trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { Monty } from '@pydantic/monty'
import { jsonSchema, tool } from 'ai'
import * as logfire from 'logfire'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { z } from 'zod'

import { codeMode } from './codeMode'
import { resolveLimits } from './limits'
import { runCode, runCodeError } from './testing'

let pool: Monty
const spans = new InMemorySpanExporter()
const anyInput = jsonSchema<Record<string, unknown>>({ type: 'object' })

beforeAll(async () => {
  pool = await Monty.create({ maxProcesses: 4 })
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }))
})

afterAll(async () => {
  await pool.close()
})

beforeEach(() => {
  spans.reset()
})

function caught(call: string): string {
  return `try:\n    r = await ${call}\nexcept Exception as e:\n    r = type(e).__name__ + ": " + str(e)\nr`
}

function throwing(create: () => unknown) {
  return tool({
    inputSchema: anyInput,
    execute: (): unknown => {
      throw create()
    },
  })
}

function recorded(span: ReadableSpan | undefined): unknown {
  return { exception: span?.events[0]?.attributes, fingerprint: span?.attributes['logfire.exception.fingerprint'], status: span?.status }
}

class HttpError extends Error {
  readonly status = 503
}

describe('the span of a failed tool call', () => {
  test.each<[string, () => unknown]>([
    ['a built-in class', () => new TypeError('bad')],
    ['a custom class', () => new HttpError('unavailable')],
    ['a DOMException', () => new DOMException('timed out', 'TimeoutError')],
    ['an AggregateError', () => new AggregateError([new TypeError('a'), new RangeError('b')], 'all failed')],
    ['a cause with properties', () => new Error('outer', { cause: new HttpError('unavailable') })],
    ['a string', () => 'plain'],
  ])('records what logfire records for the same error: %s', async (_label, create) => {
    const error = create()
    await expect(
      logfire.span('direct', {}, {}, async () => {
        await Promise.resolve()
        throw error
      })
    ).rejects.toBe(error)
    await using code = codeMode({ tools: { fetch_page: throwing(() => error) }, sandboxes: pool, typeCheck: 'off' })
    await runCode(code, { code: caught('fetch_page()') })
    const [direct, nested] = spans.getFinishedSpans()
    expect(recorded(nested)).toEqual(recorded(direct))
  })

  test('keeps the class and the frames when a long sensitive message is left out', async () => {
    const body = `${'x'.repeat(3000)} password ${'x'.repeat(3000)}`
    const first = tool({
      inputSchema: anyInput,
      execute: function firstTool(): unknown {
        throw new TypeError(body)
      },
    })
    const second = tool({
      inputSchema: anyInput,
      execute: function secondTool(): unknown {
        throw new TypeError(body)
      },
    })
    await using code = codeMode({ tools: { first, second }, sandboxes: pool, typeCheck: 'off', limits: { outputBytes: 1000 } })
    await runCode(code, { code: `${caught('first()')}\nlen(r)` })
    await runCode(code, { code: `${caught('second()')}\nlen(r)` })
    const [one, two] = spans.getFinishedSpans()
    const stack = String(one?.events[0]?.attributes?.['exception.stacktrace'])
    expect(stack).toContain('firstTool')
    expect(stack).not.toContain('xxx')
    expect(one?.attributes['logfire.exception.fingerprint']).not.toBe(two?.attributes['logfire.exception.fingerprint'])
  })

  test.each<[string, () => unknown]>([
    ['a property of a cause', () => new Error('outer', { cause: Object.assign(new Error('inner'), { body: 'b'.repeat(50_000) }) })],
    [
      'many properties of a cause',
      () =>
        new Error('outer', {
          cause: Object.assign(
            new Error('inner'),
            Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`p${String(i)}`, 'b'.repeat(900)]))
          ),
        }),
    ],
    ['a member of an AggregateError', () => new AggregateError([new Error('b'.repeat(50_000))], 'all failed')],
  ])('stays bounded for %s', async (_label, create) => {
    await using code = codeMode({
      tools: { fetch_page: throwing(create) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { outputBytes: 1000 },
    })
    await runCode(code, { code: caught('fetch_page()') })
    expect(JSON.stringify(recorded(spans.getFinishedSpans()[0])).length).toBeLessThan(10_000)
  })
})

describe('the error of a failed snippet', () => {
  test('is redacted by the exporter when the whole tool error would be', async () => {
    const text = `hunter2 ${'x'.repeat(3000)} password ${'x'.repeat(3000)} hunter2`
    await using code = codeMode({
      tools: { login: throwing(() => new Error(text)) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { outputBytes: 1000 },
    })
    const message = await runCodeError(code, { code: 'await login()' })
    // The AI SDK records this message, and a stack that repeats it, on its own span.
    const [exported] = new logfire.LogfireAttributeScrubber().scrubValue([], {
      'exception.message': message,
      'exception.stacktrace': `Error: ${message}\n    at run (file.js:1:1)`,
    })
    expect(JSON.stringify(exported)).not.toContain('hunter2')
  })

  test('keeps the cause of a short error and bounds that of a long one', async () => {
    await using code = codeMode({ tools: {}, sandboxes: pool, typeCheck: 'off', limits: { outputBytes: 1000 } })
    const failure = async (source: string): Promise<Error> => {
      const { execute } = code.tools.run_code
      return Promise.resolve(execute?.({ code: source }, { toolCallId: 'c', messages: [], context: undefined })).then(
        () => new Error('did not fail'),
        (error: unknown) => error as Error
      )
    }
    expect(((await failure('raise ValueError("short")')).cause as Error).constructor.name).toBe('MontyRuntimeError')
    const long = (await failure('raise ValueError("x" * 50000)')).cause as Error
    expect(long.message.length).toBeLessThan(1200)
    expect(JSON.stringify(Object.entries(long)).length).toBeLessThan(1200)
  })
})

describe('an error that only the developer can fix', () => {
  test('of a tool context goes to the trace and not to the sandbox', async () => {
    const contextSchema = {
      '~standard': {
        version: 1,
        vendor: 'other',
        validate: () => ({ issues: [{ message: 'tenant is missing' }] }),
        jsonSchema: { input: () => ({ type: 'object' }), output: () => ({ type: 'object' }) },
      },
    }
    const tools = { lookup: { inputSchema: anyInput, contextSchema, execute: () => 1 } } as unknown as ToolSet
    await using code = codeMode({ tools, sandboxes: pool, typeCheck: 'off', context: { lookup: { region: 'eu-7' } } })
    expect(await runCode(code, { code: caught('lookup()') })).toBe(
      'ValueError: The application gave lookup() an invalid context, so it cannot run. Changing the code does not help.'
    )
    const exported = JSON.stringify(spans.getFinishedSpans().map(({ attributes, events }) => ({ attributes, events })))
    expect(exported).toContain('tenant is missing')

    const perCall = await runCode(code, { code: caught('lookup()') }, { context: { lookup: { userId: 'user-42' } } })
    expect(perCall).toBe('ValueError: The application gave lookup() an invalid context, so it cannot run. Changing the code does not help.')
    expect(JSON.stringify(spans.getFinishedSpans().map(({ events }) => events))).toContain('user-42')
  })
})

describe('onToolError', () => {
  test.each([false, 0, {}, Promise.resolve('later')])('keeps the error when it returns %s', async (replacement) => {
    await using code = codeMode({
      tools: { broken: throwing(() => new TypeError('original')) },
      sandboxes: pool,
      typeCheck: 'off',
      onToolError: (() => replacement) as unknown as () => undefined,
    })
    expect(await runCode(code, { code: caught('broken()') })).toBe('TypeError: original')
  })
})

describe('a message that is already written', () => {
  test('is kept for an error that looks like a schema error', async () => {
    const error = Object.assign(new Error('Order is invalid'), { name: 'ZodError', issues: [{ message: 'other' }] })
    await using code = codeMode({ tools: { order: throwing(() => error) }, sandboxes: pool, typeCheck: 'off' })
    expect(await runCode(code, { code: caught('order()') })).toBe('RuntimeError: Order is invalid')
  })

  test('that is only partly written gives no size', async () => {
    const { error } = z.array(z.number()).safeParse(Array.from({ length: 300 }, () => 'x'))
    await using code = codeMode({
      tools: { parse: throwing(() => error) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { outputBytes: 1000 },
    })
    expect(await runCode(code, { code: `${caught('parse()')}\nr[-30:]` })).toMatch(/ \.\.\. \(cut at 1000 bytes\)$/u)
  })
})

describe('a tool used as a value', () => {
  test.each(['add', 'call', 'get-weather'])('stays callable: %s', async (name) => {
    const tools = {
      [name]: tool({ inputSchema: z.object({ a: z.number() }), execute: ({ a }) => a + 1 }),
      call: tool({ inputSchema: anyInput, execute: () => 'call' }),
    }
    await using code = codeMode({ tools, sandboxes: pool, typeCheck: 'off' })
    const python = name.replace('-', '_')
    expect(await runCode(code, { code: `f = ${python}\nawait f(a=1)` })).toBe(name === 'call' ? 'call' : 2)
    expect(await runCode(code, { code: `await ${python}(a=1)` })).toBe(name === 'call' ? 'call' : 2)
  })
})

describe('waiting and time', () => {
  test('a queued call returns at its own abort', async () => {
    let release: (() => void) | undefined
    const hold = tool({
      inputSchema: anyInput,
      execute: async () =>
        new Promise<number>((resolve) => {
          release = () => {
            resolve(1)
          }
        }),
    })
    await using code = codeMode({ tools: { hold }, sandboxes: pool, typeCheck: 'off', limits: { timeout: 5000 } })
    const first = runCode(code, { code: 'await hold()' })
    await vi.waitFor(() => {
      expect(release).toBeDefined()
    })
    const controller = new AbortController()
    const { execute } = code.tools.run_code
    const queued = Promise.resolve(
      execute?.({ code: '1' }, { toolCallId: 'q', messages: [], context: undefined, abortSignal: controller.signal })
    ).then(
      () => 'ran',
      () => 'aborted'
    )
    controller.abort()
    const outcome = await Promise.race([
      queued,
      new Promise((resolve) => {
        setTimeout(resolve, 500, 'still queued')
      }),
    ])
    release?.()
    expect(outcome).toBe('aborted')
    expect(await first).toBe(1)
  })

  test('a timeout that a timer cannot hold is refused', () => {
    expect(() => resolveLimits({ timeout: 2 ** 31 })).toThrow(RangeError)
    expect(resolveLimits({ timeout: 2 ** 31 - 1 }).timeout).toBe(2 ** 31 - 1)
  })
})
