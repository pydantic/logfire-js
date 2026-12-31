import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { context, trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { Monty } from '@pydantic/monty'
import { jsonSchema, tool } from 'ai'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { codeMode } from './codeMode'
import { resolveLimits } from './limits'
import { runCode, runCodeError } from './testing'

let pool: Monty
const spans = new InMemorySpanExporter()
const calls: Record<string, unknown>[] = []

const page = tool({
  inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object' }),
  execute: (input) => {
    calls.push(input)
    return 'p'.repeat(98)
  },
})

beforeAll(async () => {
  pool = await Monty.create({ maxProcesses: 2 })
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }))
})

afterAll(async () => {
  await pool.close()
})

beforeEach(() => {
  spans.reset()
  calls.length = 0
})

const collect = (call: string) => `
import asyncio
async def one():
    try:
        return len(await ${call})
    except RuntimeError as e:
        return str(e)
await asyncio.gather(*[one() for i in range(6)])`

describe('limits.toolBytes', () => {
  test('refuses results past the total, also for calls that run together', async () => {
    await using code = codeMode({
      tools: { page },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { toolBytes: 250, toolOutputBytes: 1000, concurrentToolCalls: 1 },
    })
    const results = (await runCode(code, { code: collect('page()') })) as unknown[]
    // Each call takes 2 bytes of arguments and 100 of result.
    expect(results.slice(0, 2)).toEqual([98, 98])
    expect(results.slice(2)).toEqual(
      Array.from(
        { length: 4 },
        () =>
          'page() returned more than what is left of the 250 bytes that tool arguments and results may use per `run_code` call. ' +
          'The call ran, so do not repeat it to get the same result. ' +
          'Request less data, or split the work across several `run_code` calls.'
      )
    )
    // The next snippet has its own total.
    expect(await runCode(code, { code: 'len(await page())' })).toBe(98)
  })

  test('refuses arguments past the total before the tool runs, and lists the calls that did', async () => {
    await using code = codeMode({ tools: { page }, sandboxes: pool, typeCheck: 'off', limits: { toolBytes: 300 } })
    const message = await runCodeError(code, { code: 'await page(a="x" * 100)\nawait page(b="y" * 100)' })
    expect(calls).toHaveLength(1)
    expect(message).toContain(
      'The arguments to page() need more than what is left of the 300 bytes that tool arguments and results may use per `run_code` call, so it did not run.'
    )
    expect(message).toContain("- page({'a': 'xxx")
  })

  test('is never smaller by default than one call may use', () => {
    expect(resolveLimits().toolBytes).toBe(100_000_000)
    expect(resolveLimits({ toolOutputBytes: 200_000_000 }).toolBytes).toBe(201_000_000)
    expect(resolveLimits({ toolOutputBytes: 200_000_000, toolBytes: 5 }).toolBytes).toBe(5)
  })
})

describe('telemetry', () => {
  const failing = tool({
    inputSchema: jsonSchema<Record<string, unknown>>({ type: 'object' }),
    execute: (): unknown => {
      throw new Error('broken')
    },
  })
  const source =
    'await page(note="argument-marker-5d1c")\ntry:\n    await failing(note="argument-marker-5d1c")\nexcept Exception as e:\n    r = str(e)\nr'

  test('records the arguments by default', async () => {
    await using code = codeMode({ tools: { page, failing }, sandboxes: pool, typeCheck: 'off' })
    await runCode(code, { code: source })
    expect(spans.getFinishedSpans().map(({ attributes }) => attributes['arguments'])).toEqual([
      '{"note":"argument-marker-5d1c"}',
      '{"note":"argument-marker-5d1c"}',
    ])
  })

  test('leaves the arguments out with recordInputs: false', async () => {
    await using code = codeMode({ tools: { page, failing }, sandboxes: pool, typeCheck: 'off', telemetry: { recordInputs: false } })
    expect(await runCode(code, { code: source })).toBe('broken')
    const finished = spans.getFinishedSpans()
    expect(finished.map(({ attributes }) => attributes['tool_name'])).toEqual(['page', 'failing'])
    expect(JSON.stringify(finished.map(({ attributes, events }) => ({ attributes, events })))).not.toContain('argument-marker-5d1c')
  })

  test('records nothing with isEnabled: false, and calls still work', async () => {
    let approve = true
    await using code = codeMode({
      tools: { page, failing },
      sandboxes: pool,
      typeCheck: 'off',
      telemetry: { isEnabled: false },
      approval: () => {
        if (!approve) {
          throw new Error('policy')
        }
        return 'approved'
      },
    })
    expect(await runCode(code, { code: source })).toBe('broken')
    approve = false
    expect(await runCodeError(code, { code: 'await page()' })).toContain('the approval policy failed')
    expect(spans.getFinishedSpans()).toEqual([])
  })
})
