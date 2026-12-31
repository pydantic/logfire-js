import type { ToolSet } from 'ai'

import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { context, trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { Monty } from '@pydantic/monty'
import { jsonSchema, tool } from 'ai'
import { LogfireAttributeScrubber } from 'logfire'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { z } from 'zod'

import { codeMode } from './codeMode'
import { runCode, runCodeError } from './testing'

let pool: Monty
const spans = new InMemorySpanExporter()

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

function exportedSpans(): string {
  return JSON.stringify(spans.getFinishedSpans().map(({ attributes, events, status }) => ({ attributes, events, status })))
}

const anyInput = jsonSchema<Record<string, unknown>>({ type: 'object' })

function throwing(create: () => unknown) {
  return tool({
    inputSchema: anyInput,
    execute: (): unknown => {
      throw create()
    },
  })
}

/** An error in zod's shape: the issues are cheap to read, and the message renders all of them. */
class IssuesError extends Error {
  static reads = 0
  readonly issues: unknown[]

  constructor(issues: unknown[]) {
    super()
    this.name = 'ZodError'
    this.issues = issues
    Object.defineProperty(this, 'message', {
      configurable: true,
      get: () => {
        IssuesError.reads += 1
        return JSON.stringify(issues, null, 2)
      },
    })
  }
}

describe('validation errors', () => {
  test('are cut without rendering every issue', async () => {
    IssuesError.reads = 0
    const issues = Array.from({ length: 300 }, (_, i) => ({ code: 'custom', path: ['k'.repeat(500), i], message: 'Invalid input' }))
    const inputSchema = jsonSchema<Record<string, unknown>>(
      { type: 'object' },
      { validate: () => ({ success: false, error: new IssuesError(issues) }) }
    )
    await using code = codeMode({
      tools: { take: tool({ inputSchema, execute: () => 1 }) },
      sandboxes: pool,
      typeCheck: 'off',
    })
    const message = await runCode(code, { code: caught('take()') })
    expect(IssuesError.reads).toBe(0)
    expect(message).toBe(
      `ValueError: Invalid arguments for take(): ${JSON.stringify(issues, null, 2).slice(0, 2000)} ... (cut at 2000 characters)`
    )
  })

  test('keep the text of a short zod error', async () => {
    const inputSchema = z.object({ rows: z.record(z.string(), z.array(z.number())) })
    await using code = codeMode({
      tools: { take: tool({ inputSchema, execute: () => 1 }) },
      sandboxes: pool,
      typeCheck: 'off',
    })
    const input = { rows: { a: [1, 'x'] }, extra: true }
    expect(await runCode(code, { code: caught('take(rows={"a": [1, "x"]}, extra=True)') })).toBe(
      `ValueError: Invalid arguments for take(): ${String(inputSchema.safeParse(input).error?.message)}`
    )
  })

  test('are cut for a schema library other than zod', async () => {
    let reads = 0
    const issues = Array.from({ length: 1000 }, (_, i) => ({
      path: ['rows', i],
      get message() {
        reads += 1
        return 'Invalid row'
      },
    }))
    const inputSchema = {
      '~standard': {
        version: 1,
        vendor: 'other',
        validate: () => ({ issues }),
        jsonSchema: { input: () => ({ type: 'object' }), output: () => ({ type: 'object' }) },
      },
    }
    const tools = { take: { inputSchema, execute: () => 1 } } as unknown as ToolSet
    await using code = codeMode({ tools, sandboxes: pool, typeCheck: 'off' })
    const message = await runCode(code, { code: caught('take(a=1)') })
    expect(reads).toBeLessThan(200)
    expect(message).toMatch(
      /^ValueError: Invalid arguments for take\(\): Type validation failed: Value: \{"a":1\}\.\nError message: \[\{"path":\["rows",0\],"message":"Invalid row"\}[\s\S]* \.\.\. \(cut at 2000 characters\)$/u
    )
  })
})

describe('tool errors', () => {
  const body = 'b'.repeat(50_000)

  test.each<[string, () => unknown, string]>([
    ['a message', () => Object.assign(new TypeError(`HTTP 500: ${body}`), { response: { body } }), 'TypeError: HTTP 500: bbb'],
    ['a cause', () => new Error('outer', { cause: new Error(body) }), 'RuntimeError: outer'],
    ['a thrown string', () => body, 'RuntimeError: bbb'],
  ])('are cut to the output budget, in the sandbox and on the span: %s', async (_label, create, start) => {
    await using code = codeMode({
      tools: { fetch_page: throwing(create) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { outputBytes: 1000 },
    })
    expect(await runCode(code, { code: `${caught('fetch_page()')}\n[r.startswith(${JSON.stringify(start)}), len(r) < 1200]` })).toEqual([
      true,
      true,
    ])
    expect(spans.getFinishedSpans()).toHaveLength(1)
    expect(exportedSpans().length).toBeLessThan(10_000)
  })

  test.each<[string, (text: string) => unknown]>([
    ['a message', (text) => new Error(text)],
    ['a cause', (text) => new Error('outer', { cause: new Error(text) })],
    ['a cause that is not an error', (text) => new Error('outer', { cause: { text } })],
    ['a list of messages', (text) => Object.assign(new Error(), { message: [text] })],
    ['a schema error', (text) => new IssuesError([{ message: text }])],
  ])('leave the span out of what scrubbing would redact when whole: %s', async (_label, create) => {
    // The cut keeps the start and the end, and drops the word that makes the text sensitive.
    const text = `hunter2 ${'x'.repeat(3000)} password ${'x'.repeat(3000)} hunter2`
    await using code = codeMode({
      tools: { login: throwing(() => create(text)) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { outputBytes: 1000 },
    })
    await runCode(code, { code: `${caught('login()')}\nlen(r)` })
    const [span] = spans.getFinishedSpans()
    const scrubbed = new LogfireAttributeScrubber().scrubValue([], [span?.attributes, span?.events, span?.status.message])[0]
    expect(span?.events).toHaveLength(1)
    expect(JSON.stringify(scrubbed)).not.toContain('hunter2')
  })

  test('are cut when onToolError or its own failure supplies them', async () => {
    let fail = false
    await using code = codeMode({
      tools: { broken: throwing(() => new Error('original')) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { outputBytes: 1000 },
      onToolError: () => {
        if (fail) {
          throw new Error('h'.repeat(50_000))
        }
        return 'r'.repeat(50_000)
      },
    })
    const size = `${caught('broken()')}\nlen(r) < 1200`
    expect(await runCode(code, { code: size })).toBe(true)
    fail = true
    expect(await runCode(code, { code: size })).toBe(true)
  })

  test('are cut without rendering every issue of a schema error', async () => {
    IssuesError.reads = 0
    const issues = Array.from({ length: 500 }, (_, i) => ({ path: [i], message: 'Invalid input' }))
    await using code = codeMode({
      tools: { parse: throwing(() => new IssuesError(issues)) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { outputBytes: 1000 },
    })
    expect(await runCode(code, { code: `${caught('parse()')}\nlen(r) < 1200` })).toBe(true)
    expect(IssuesError.reads).toBe(0)
  })

  test('of zod keep their text, type and stack', async () => {
    const schema = z.object({ n: z.number() })
    let thrown: Error | undefined
    const parse = tool({
      inputSchema: anyInput,
      execute: (): unknown => {
        try {
          return schema.parse({ n: 'x' })
        } catch (error) {
          thrown = error as Error
          throw error
        }
      },
    })
    await using code = codeMode({ tools: { parse }, sandboxes: pool, typeCheck: 'off' })
    const shown = await runCode(code, { code: caught('parse()') })
    expect(shown).toBe(`RuntimeError: ${String(thrown?.message)}`)
    const attributes = spans.getFinishedSpans()[0]?.events[0]?.attributes
    expect(attributes?.['exception.type']).toBe('ZodError')
    expect(attributes?.['exception.stacktrace']).toContain('codeMode.toolErrors.test.ts')
  })

  test('with a message that is not a string can be caught', async () => {
    await using code = codeMode({
      tools: { create: throwing(() => Object.assign(new Error(), { message: ['name is required', 'age is required'] })) },
      sandboxes: pool,
      typeCheck: 'off',
    })
    expect(await runCode(code, { code: caught('create()') })).toBe('RuntimeError: ["name is required","age is required"]')
  })
})

describe('approval that throws', () => {
  test('denies the call without telling the sandbox why', async () => {
    const calls: unknown[] = []
    const lookup = tool({ inputSchema: anyInput, execute: (input) => calls.push(input) })
    await using code = codeMode({
      tools: { lookup },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { toolCalls: 1 },
      approval: () => {
        throw new Error('GET https://orders.internal/7 failed')
      },
    })
    expect(await runCode(code, { code: caught('lookup(id=7)') })).toBe(
      "RuntimeError: Tool 'lookup' call denied: the approval policy failed."
    )
    expect(calls).toEqual([])
    // The developer still finds the cause in the trace.
    expect(exportedSpans()).toContain('orders.internal')
    expect(await runCodeError(code, { code: 'try:\n    await lookup()\nexcept RuntimeError:\n    pass\nawait lookup()' })).toContain(
      '- lookup({}) was denied and did not run'
    )
  })
})
