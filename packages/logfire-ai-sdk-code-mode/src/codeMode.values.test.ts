import { Monty } from '@pydantic/monty'
import { jsonSchema, tool } from 'ai'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { codeMode } from './codeMode'
import { runCode, runCodeError } from './testing'

let pool: Monty

beforeAll(async () => {
  pool = await Monty.create({ maxProcesses: 4 })
})

afterAll(async () => {
  await pool.close()
})

function caught(call: string): string {
  return `try:\n    r = await ${call}\nexcept Exception as e:\n    r = type(e).__name__ + ": " + str(e)\nr`
}

const anyInput = jsonSchema<Record<string, unknown>>({ type: 'object' })

function returning(value: unknown) {
  return tool({ inputSchema: anyInput, execute: () => value })
}

describe('tool results', () => {
  test('stop being written out at the size limit', async () => {
    let writes = 0
    const shared = {
      toJSON: () => {
        writes += 1
        return 'item'
      },
    }
    await using code = codeMode({
      tools: { items: returning(new Array(2000).fill(shared)) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { toolOutputBytes: 500 },
    })
    const message = await runCode(code, { code: caught('items()') })
    expect(writes).toBeLessThan(100)
    expect(message).toBe(
      'ValueError: items() returned more than 500 bytes of JSON, over the limit for one call. The call ran, so do not repeat it to get the same result.'
    )
  })

  test('stop at the size limit for shared empty values, and inside the key of a Map', async () => {
    let reads = 0
    let key: unknown = {
      toString: () => {
        reads += 1
        return 'k'
      },
    }
    for (let i = 0; i < 12; i += 1) {
      key = [key, key]
    }
    const omitted = Object.defineProperty({}, 'gone', {
      enumerable: true,
      get: () => {
        reads += 1
        return undefined
      },
    })
    await using code = codeMode({
      tools: { keyed: returning(new Map([[key, 1]])), sparse: returning(new Array(3000).fill(omitted)) },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { toolOutputBytes: 500 },
    })
    const keyed = await runCode(code, { code: caught('keyed()') })
    expect(reads).toBeLessThan(600)
    expect(keyed).toMatch(/^ValueError: keyed\(\) returned more than 500 bytes/u)
    reads = 0
    const sparse = await runCode(code, { code: caught('sparse()') })
    expect(reads).toBeLessThan(600)
    expect(sparse).toMatch(/^ValueError: sparse\(\) returned more than 500 bytes/u)
  })

  test('nested too deeply are refused', async () => {
    let deep: unknown = 1
    for (let i = 0; i < 300; i += 1) {
      deep = i % 2 === 0 ? [deep] : new Map([['k', deep]])
    }
    await using code = codeMode({ tools: { deep: returning(deep) }, sandboxes: pool, typeCheck: 'off' })
    expect(await runCode(code, { code: caught('deep()') })).toMatch(
      /^ValueError: deep\(\) returned a value that cannot be sent to the sandbox as JSON: it is nested more than 200 levels deep\./u
    )
  })
})

// The gaps are just larger than the room that V8 keeps for integer keys, which makes it lay out the object again and again.
const GAPS = { start: 65_000, first: 98_000, step: 1026, size: 85_000 }

describe('dicts with many integer keys', () => {
  test.each<[string, string]>([
    ['an argument', 'await take(value=d)'],
    ['a renamed argument', 'await take(from_=d)'],
    ['a result', 'len(await dicts())'],
  ])('do not block the host as %s', async (_label, call) => {
    const { start, first, step, size } = GAPS
    const sizes: number[] = []
    const take = tool({
      inputSchema: jsonSchema<Record<string, object>>({ type: 'object', properties: { value: {}, from: {} } }),
      execute: (input) => sizes.push(...Object.values(input).map((dict) => Object.keys(dict).length)),
    })
    const dicts = tool({
      inputSchema: anyInput,
      execute: () => {
        const dict = new Map<number, number>()
        for (let key = 0; key < start; key += 1) {
          dict.set(key, 1)
        }
        for (let key = first; dict.size < size; key += step) {
          dict.set(key, 1).set(key + 1, 1)
        }
        return { rows: dict }
      },
    })
    await using code = codeMode({ tools: { take, dicts }, sandboxes: pool, typeCheck: 'off' })
    await runCode(code, {
      code: `d = {i: 1 for i in range(${String(start)})}\nx = ${String(first)}\nwhile len(d) < ${String(size)}:\n    d[x] = 1\n    d[x + 1] = 1\n    x += ${String(step)}`,
    })
    let last = performance.now()
    let longest = 0
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last)
      last = performance.now()
    }, 5)
    try {
      await runCode(code, { code: call })
      await new Promise((resolve) => {
        setTimeout(resolve, 10)
      })
    } finally {
      clearInterval(timer)
    }
    expect(longest).toBeLessThan(3000)
    expect(sizes).toEqual(call.includes('take') ? [size] : [])
  })
})

describe('values from the sandbox', () => {
  test('nested too deeply are refused as arguments and as a result', async () => {
    const calls: unknown[] = []
    const take = tool({ inputSchema: anyInput, execute: (input) => calls.push(input) })
    await using code = codeMode({ tools: { take }, sandboxes: pool, typeCheck: 'off' })
    const deep = 'x = 1\nfor i in range(300):\n    x = [x]'
    expect(await runCode(code, { code: `${deep}\n${caught('take(value=x)')}` })).toBe(
      'ValueError: The arguments to take() are nested more than 200 levels deep.'
    )
    expect(await runCodeError(code, { code: 'x' })).toMatch(/^The result is nested more than 200 levels deep/u)
    expect(calls).toEqual([])
  })

  test('that a direct tool call cannot carry are refused as arguments', async () => {
    const calls: unknown[] = []
    const take = tool({ inputSchema: anyInput, execute: (input) => calls.push(input) })
    await using code = codeMode({ tools: { take }, sandboxes: pool, typeCheck: 'off' })
    const forbidden =
      'ValueError: The arguments to take() contain a `__proto__` or `constructor.prototype` key, which tool input cannot have.'
    expect(await runCode(code, { code: caught('take(value=[{"__proto__": {"a": 1}}])') })).toBe(forbidden)
    expect(await runCode(code, { code: caught('take(value={"constructor": {"prototype": {"a": 1}}})') })).toBe(forbidden)
    expect(await runCode(code, { code: caught('take(value=[{"n": float("nan")}])') })).toBe(
      'ValueError: The arguments to take() contain nan, which JSON cannot represent.'
    )
    expect(calls).toEqual([])
    await runCode(code, { code: 'await take(value={"constructor": {"keys": 1}, "prototype": 2})' })
    expect(calls).toEqual([{ value: { constructor: { keys: 1 }, prototype: 2 } }])
    // A result goes to the model as data, so its keys stay.
    expect(JSON.stringify(await runCode(code, { code: '{"__proto__": {"a": 1}}' }))).toBe('{"__proto__":{"a":1}}')
  })
})
