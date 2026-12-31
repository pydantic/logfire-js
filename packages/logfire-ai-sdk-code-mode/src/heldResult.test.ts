import type { MontySession } from '@pydantic/monty'

import { Monty } from '@pydantic/monty'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { argumentMemory, copiedKeyMemory, HeldResults, memoryLimit } from './heldResult'

let pool: Monty
let session: MontySession

beforeAll(async () => {
  pool = await Monty.create({ maxProcesses: 1 })
})

afterAll(async () => {
  await pool.close()
})

beforeEach(async () => {
  session = await pool.checkout()
})

afterEach(async () => {
  await session.close()
})

const refusal = (name: string): Error => Object.assign(new Error(`no room for ${name}`), { name: 'RuntimeError' })
const small = JSON.stringify(Array.from({ length: 10 }, () => ({ 40: 0 })))

const GATHER = `
import asyncio
async def one():
    try:
        return len(await rows())
    except RuntimeError as e:
        return str(e)
await asyncio.gather(*[one() for i in range(4)])`

describe('HeldResults', () => {
  test('gives Monty the value of the JSON text', async () => {
    const values = {
      nested: { a: [1, { b: null }], __proto__x: 'é"\\', '2': { '1': true } },
      list: [[], {}, 'text', 1.5],
      empty: {},
      none: [],
      text: '[not json',
      number: 3,
      nothing: null,
    }
    const results = new HeldResults(1_000_000, refusal)
    const lookup = Object.fromEntries(
      Object.entries(values).map(([name, value]) => [`get_${name}`, async () => Promise.resolve(results.hold(JSON.stringify(value), name))])
    )
    const code = `import json\njson.dumps([${Object.keys(values)
      .map((name) => `await get_${name}()`)
      .join(', ')}])`
    const written = (await session.feedRun(code, { externalLookup: lookup, skipTypeCheck: true })) as string
    expect(JSON.parse(written)).toEqual(Object.values(values))
  })

  test('refuses only the results that do not fit in one delivery', async () => {
    const results = new HeldResults(13_000, refusal)
    const lookup = { rows: async () => Promise.resolve(results.hold(small, 'rows')) }
    const together = (await session.feedRun(GATHER, { externalLookup: lookup, skipTypeCheck: true })) as unknown[]
    // Monty chooses the order.
    expect(together.filter((result) => result === 10)).toHaveLength(2)
    expect(together.filter((result) => result === 'no room for rows')).toHaveLength(2)
    const inTurn = '[len(await rows()) for i in range(4)]'
    expect(await session.feedRun(inTurn, { externalLookup: lookup, skipTypeCheck: true })).toEqual([10, 10, 10, 10])
  })

  test('says when a result does not fit alone', () => {
    const results = new HeldResults(1000, (_name, isAlone) => new Error(isAlone ? 'alone' : 'together'))
    expect(() => (results.hold('[[],[]]', 'rows') as unknown[]).length).toThrow('alone')
    expect((results.hold('[]', 'rows') as unknown[]).length).toBe(0)
    expect(() => (results.hold('[]', 'rows') as unknown[]).length).toThrow('together')
  })

  test('gives Monty a Map for an object with integer keys, at any depth', () => {
    const results = new HeldResults(1_000_000, refusal)
    expect([...(results.hold('[{"900":{"a":{"5":0}}},{"a":1}]', 'rows') as unknown[])]).toEqual([
      new Map([['900', { a: new Map([['5', 0]]) }]]),
      { a: 1 },
    ])
  })

  test('does not parse a result before it is delivered', () => {
    const results = new HeldResults(1, refusal)
    const list = results.hold('[1]', 'list') as unknown[]
    const dict = results.hold('{"a":1}', 'dict') as Map<string, unknown>
    expect(() => list.length).toThrow('no room for list')
    expect(() => dict.size).toThrow('no room for dict')
  })

  test('can be read like any other list and Map', async () => {
    const results = new HeldResults(1_000_000, refusal)
    const list = results.hold('[1,{"a":2}]', 'list')
    expect(await Promise.resolve(list)).toEqual([1, { a: 2 }])
    expect(JSON.stringify(list)).toBe('[1,{"a":2}]')
    const read: ((dict: Map<string, unknown>) => unknown)[] = [
      (dict) => dict.size,
      (dict) => dict.get('a'),
      (dict) => dict.has('a'),
      (dict) => [...dict],
      (dict) => [...dict.entries()],
      (dict) => [...dict.keys()],
      (dict) => [...dict.values()],
      (dict) => {
        const seen: unknown[] = []
        dict.forEach((value, key) => {
          seen.push([key, value])
        })
        return seen
      },
    ]
    expect(read.map((of) => of(results.hold('{"a":1}', 'dict') as Map<string, unknown>))).toEqual([
      1,
      1,
      true,
      [['a', 1]],
      [['a', 1]],
      ['a'],
      [1],
      [['a', 1]],
    ])
  })
})

describe('the memory estimate', () => {
  const text = (item: string): string => `[${Array.from({ length: 100 }, () => item).join(',')}]`

  test('counts small containers for more than their text', () => {
    expect(argumentMemory(text('"abcdef"'))).toBeLessThan(3000)
    expect(argumentMemory(text('{"a":0}'))).toBeGreaterThan(25_000)
  })

  test('counts the room up to the largest integer key only for a copy', () => {
    expect(argumentMemory(text('{"900":0}'))).toBeLessThan(30_000)
    expect(copiedKeyMemory(text('{"a":0}'))).toBe(0)
    expect(copiedKeyMemory(text('{"900":0}'))).toBeGreaterThan(1_000_000)
    expect(copiedKeyMemory(text('{"900":{},"a":0}'))).toBeLessThan(1_200_000)
    expect(copiedKeyMemory(text('{"1000":0,"2000":0,"3000":0}'))).toBeGreaterThan(2_000_000)
    // V8 uses a hash table for these.
    expect(copiedKeyMemory(text('{"2024":0}'))).toBe(0)
  })

  test('does not take text for structure', () => {
    for (const value of ['{"9":[{', '"{"', '\\', '\\"{', '\\\\{[']) {
      expect(argumentMemory(JSON.stringify(value))).toBe(JSON.stringify(value).length * 2)
    }
  })

  test('counts keys that never repeat', () => {
    const rows = (key: (index: number) => string): string => JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ [key(i)]: 0 })))
    expect(argumentMemory(rows((i) => `k${String(i)}`)) - argumentMemory(rows(() => 'k1000'))).toBeGreaterThan(500_000)
  })

  test('grows with raised limits only', () => {
    expect(memoryLimit({ toolBytes: 250, toolOutputBytes: 250 })).toBe(1_000_000_000)
    expect(memoryLimit({ toolBytes: 200_000_000, toolOutputBytes: 250 })).toBe(2_000_000_000)
    expect(memoryLimit({ toolBytes: 250, toolOutputBytes: 60_000_000 })).toBe(1_800_000_000)
  })
})
