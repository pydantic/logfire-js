import { configureLogfireApi } from 'logfire'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { boundedJson, cutMiddle, fromSandbox, recordFrom, ValueTooLargeError } from './values'

/** A tuple key whose leaves count how often they are turned into text. */
function nestedKey(rounds: number): { key: unknown; reads: () => number } {
  let reads = 0
  let key: unknown = {
    toString: () => {
      reads += 1
      return 'k'
    },
  }
  for (let i = 0; i < rounds; i += 1) {
    key = [key, key]
  }
  return { key, reads: () => reads }
}

function nested(depth: number): unknown {
  let value: unknown = 1
  for (let i = 0; i < depth; i += 1) {
    value = [value]
  }
  return value
}

describe('fromSandbox', () => {
  test('stops building the text of a dict key when the budget runs out', () => {
    const { key, reads } = nestedKey(12)
    expect(() => fromSandbox(new Map([[key, 1]]), 100)).toThrow(ValueTooLargeError)
    expect(reads()).toBeLessThan(110)
  })

  test('keeps the text of ordinary dict keys', () => {
    const keys = [
      'a',
      1,
      2.5,
      true,
      null,
      10n ** 20n,
      [1, 'b'],
      [
        [1, null],
        ['c', [2, 3]],
      ],
      [],
      new Uint8Array([1, 2]),
    ]
    for (const key of keys) {
      expect(fromSandbox(new Map([[key, 1]]), 1000)).toEqual({ [String(key)]: 1 })
    }
  })

  test('does not write out an integer that cannot fit the budget', () => {
    const written = vi.spyOn(BigInt.prototype, 'toString')
    try {
      expect(() => fromSandbox([2n ** 5000n], 100)).toThrow(ValueTooLargeError)
      expect(() => fromSandbox(new Map([[2n ** 5000n, 1]]), 100)).toThrow(ValueTooLargeError)
      expect(written).not.toHaveBeenCalled()
    } finally {
      written.mockRestore()
    }
    expect(fromSandbox([10n ** 20n, 5n], 100)).toEqual(['100000000000000000000', 5])
  })

  test('refuses a value or a key nested more than 200 levels deep', () => {
    expect(fromSandbox(nested(200), 10_000)).toEqual(nested(200))
    expect(() => fromSandbox(nested(201), 10_000)).toThrow('nested more than 200 levels deep')
    expect(() => fromSandbox(new Map([[nested(300), 1]]), 10_000)).toThrow('nested more than 200 levels deep')
  })
})

describe('recordFrom', () => {
  test('gives the same record as Object.fromEntries', () => {
    const entries: [string, unknown][] = [
      ['b', 1],
      ['10', 2],
      ['2', 3],
      ['a', 4],
      ['10', 5],
      ['01', 6],
      ['4294967295', 7],
      ['4294967296', 8],
      ['b', 9],
    ]
    const record = recordFrom(entries)
    expect(JSON.stringify(record)).toBe(JSON.stringify(Object.fromEntries(entries)))
    record['a'] = 5
    expect(record['a']).toBe(5)
  })

  test('keeps a `__proto__` key as data', () => {
    const record = recordFrom([['__proto__', { x: 1 }]])
    expect(Object.keys(record)).toEqual(['__proto__'])
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype)
  })
})

describe('boundedJson', () => {
  test.each<[string, unknown]>([
    ['empty containers', [[], {}, [[]], { a: {} }]],
    ['omitted values in a list', [undefined, () => 1, Symbol('s'), Number.NaN]],
    ['omitted properties', { a: undefined, b: () => 1, c: undefined }],
    ['numbers', [-0, 1e21, 5e-7, -1.5, 0]],
    ['escaped and wide text', { 'k"\n': 'é\u0001\uD800🙂' }],
    ['boxed values and dates', [new Date(0), Object('text'), Object(1), Object(false)]],
    ['one object in many places', new Array(20).fill({ a: [1, 2] })],
  ])('writes the text of JSON.stringify when it fits exactly: %s', (_label, value) => {
    const json = JSON.stringify(value)
    const size = Buffer.byteLength(json)
    expect(boundedJson(value, size)).toBe(json)
    expect(() => boundedJson(value, size - 1)).toThrow(ValueTooLargeError)
  })

  test('counts the text of a boxed string that is shared', () => {
    let reads = 0
    class Text extends String {
      override valueOf(): string {
        reads += 1
        return 'x'.repeat(100)
      }
    }
    expect(() => boundedJson(new Array(1000).fill(new Text('x')), 500)).toThrow(ValueTooLargeError)
    expect(reads).toBeLessThan(10)
  })
})

describe('boundedJson for a large collection', () => {
  test('stops reading the entries of a Map at the limit', () => {
    let reads = 0
    class CountingMap extends Map<unknown, unknown> {
      override *[Symbol.iterator](): MapIterator<[unknown, unknown]> {
        for (const entry of super.entries()) {
          reads += 1
          yield entry
        }
      }
    }
    const map = new CountingMap()
    for (let i = 0; i < 5000; i += 1) {
      map.set('k'.repeat(400) + String(i), i)
    }
    expect(() => boundedJson(map, 1000)).toThrow(ValueTooLargeError)
    expect(reads).toBeLessThan(3000)
  })

  test('refuses a Set by its size without reading it', () => {
    let read = false
    class ReadSet extends Set<unknown> {
      override [Symbol.iterator](): SetIterator<unknown> {
        read = true
        return super[Symbol.iterator]()
      }
    }
    expect(() => boundedJson(new ReadSet([1, 2, 3, 4]), 8)).toThrow(ValueTooLargeError)
    expect(read).toBe(false)
    expect(boundedJson(new ReadSet([1, 2, 3, 4]), 9)).toBe('[1,2,3,4]')
    expect(boundedJson(new ReadSet(), 2)).toBe('[]')
  })
})

describe('boundedJson for a Map', () => {
  test('does not count keys that JSON leaves out', () => {
    expect(boundedJson(new Map([['long', undefined]]), 2)).toBe('{}')
    const sameKey = new Map<unknown, unknown>([
      [1, 'a'],
      ['1', 'b'],
    ])
    expect(boundedJson(sameKey, 9)).toBe('{"1":"b"}')
  })

  test('counts keys with the same text once, as they are written', () => {
    const lastOmitted = new Map<unknown, unknown>([
      [1234, 'a'],
      ['1234', undefined],
    ])
    expect(boundedJson(lastOmitted, 2)).toBe('{}')
    const sameKeys = new Map(Array.from({ length: 10 }, (_, i) => [[1234], i]))
    expect(boundedJson(sameKeys, 10)).toBe('{"1234":9}')
    expect(() => boundedJson(sameKeys, 9)).toThrow(ValueTooLargeError)
  })
})

describe('cutMiddle', () => {
  afterEach(() => {
    configureLogfireApi({ scrubbing: {} })
  })

  const sensitive = `start ${'x'.repeat(500)} password ${'x'.repeat(500)} end`

  test('names the sensitive word when the cut removes it', () => {
    expect(cutMiddle(sensitive, 100)).toMatch(/^start x+ \.\.\. \(\d+ of 1020 bytes cut, including 'password'\) \.\.\. x+ end$/u)
    expect(cutMiddle('y'.repeat(1000), 100)).toMatch(/^y+\n\.\.\. \(900 of 1000 bytes cut\) \.\.\.\ny+$/u)
  })

  test('leaves the text out when a scrubbing callback replaces it, because no word is known', () => {
    configureLogfireApi({ scrubbing: { callback: () => 'replaced' } })
    expect(cutMiddle(sensitive, 100)).toBe('<scrubbed, 1020 chars>')
  })
})
