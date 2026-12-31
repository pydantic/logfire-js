import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configureVariables, defineTemplateVar, defineVar, variablesClear } from './index'
import type { VariableCodec } from './index'

const messages = (value: string) => ({
  chat: {
    labels: { prod: { serialized_value: value, version: 1 } },
    name: 'chat',
    overrides: [],
    rollout: { labels: { prod: 1 } },
  },
})

const stringCodec: VariableCodec<string> = {
  parse(value: unknown): string {
    if (typeof value !== 'string') {
      throw new TypeError('Expected string')
    }
    return value
  },
}

const rejectValue = (): never => {
  throw new TypeError('Rejected')
}

describe('code default isolation', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    variablesClear()
    configureVariables(false)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    variablesClear()
    configureVariables(false)
  })

  it('returns a fresh default when rendering a managed value fails', async () => {
    configureVariables({ config: { variables: messages(JSON.stringify(['Hello {{name}}'])) }, instrument: false })
    const fallback = [{ parts: ['system'] }]
    const chat = defineTemplateVar<unknown[]>('chat', { default: fallback })

    const first = await chat.get({ name: { toString: 0 } })
    expect(first).toMatchObject({ reason: 'other_error', value: [{ parts: ['system'] }] })
    first.value.push('extra')
    ;(first.value[0] as { parts: string[] }).parts.push('extra')

    expect(fallback).toEqual([{ parts: ['system'] }])
  })

  it('returns a fresh default when the provider lookup fails', async () => {
    configureVariables({ config: { variables: messages(JSON.stringify(['Hello'])) }, instrument: false })
    const fallback = ['system']
    const chat = defineVar('chat', { default: fallback })

    const first = await chat.get({ targetingKey: { toString: 0 } as unknown as string })
    expect(first).toMatchObject({ reason: 'other_error', value: ['system'] })
    first.value.push('extra')

    expect(fallback).toEqual(['system'])
  })

  it('returns a fresh default when the default itself cannot be composed', async () => {
    const fallback = ['@{#if flag}@unclosed']
    const chat = defineVar('chat', { default: fallback })

    const first = await chat.get()
    expect(first).toMatchObject({ reason: 'other_error', value: ['@{#if flag}@unclosed'] })
    first.value.push('extra')

    expect(fallback).toEqual(['@{#if flag}@unclosed'])
  })

  it('returns a fresh default when the codec cannot serialize it', async () => {
    const handler = () => 'handled'
    const fallback = {
      bytes: new Uint8Array([1]),
      createdAt: new Date(0),
      handler,
      id: 1n,
      limits: new Map([['daily', [10n]]]),
      tags: new Set(['a']),
    }
    const chat = defineVar('chat', { default: fallback })

    const first = await chat.get()
    expect(first.value).toEqual(fallback)
    first.value.limits.get('daily')?.push(20n)
    first.value.tags.add('b')
    first.value.createdAt.setTime(1)
    first.value.bytes[0] = 2

    expect(fallback).toEqual({
      bytes: new Uint8Array([1]),
      createdAt: new Date(0),
      handler,
      id: 1n,
      limits: new Map([['daily', [10n]]]),
      tags: new Set(['a']),
    })
  })

  it('returns a fresh value for an override that the codec cannot serialize', async () => {
    const chat = defineVar<{ items: bigint[] }>('chat', { default: { items: [] } })
    const override = { items: [1n] }

    await chat.override(override, async () => {
      const first = await chat.get()
      expect(first).toMatchObject({ reason: 'context_override', value: { items: [1n] } })
      first.value.items.push(2n)
    })

    expect(override).toEqual({ items: [1n] })
  })

  it('copies cyclic defaults and keeps class instances with private state usable', async () => {
    class Counter {
      readonly #count = 1
      read(): number {
        return this.#count
      }
    }
    const fallback: { counter: Counter; self?: unknown } = { counter: new Counter() }
    fallback.self = fallback
    const chat = defineVar('chat', { default: fallback })

    const { value } = await chat.get()

    expect(value).not.toBe(fallback)
    expect(value.self).toBe(value)
    expect(value.counter.read()).toBe(1)
  })

  it('rebuilds class instances through a codec that serializes them', async () => {
    class Thread {
      messages: string[]
      constructor(items: string[]) {
        this.messages = items
      }
    }
    const fallback = new Thread(['system'])
    const chat = defineVar('chat', {
      codec: {
        parse: (value) => new Thread((value as { messages: string[] }).messages),
        serialize: (value: Thread) => JSON.stringify(value),
      },
      default: fallback,
    })

    const first = await chat.get({ targetingKey: 'user' })
    configureVariables({ config: { variables: messages('{"messages":[]}') }, instrument: false })
    const second = await chat.get({ targetingKey: { toString: 0 } as unknown as string })
    first.value.messages.push('extra')
    second.value.messages.push('extra')

    expect(second).toMatchObject({ reason: 'other_error' })
    expect(second.value).toBeInstanceOf(Thread)
    expect(fallback.messages).toEqual(['system'])
  })

  it('keeps shared dates and buffers shared in the copy', async () => {
    const date = new Date(0)
    const bytes = Buffer.from([1, 2, 3, 4])
    const shared = {
      byDate: new Map([[date, 'epoch']]),
      bytes,
      date,
      tail: new DataView(bytes.buffer, bytes.byteOffset + 2, 2),
      words: new Uint16Array(new ArrayBuffer(8), 2, 2),
    }
    const variable = defineVar<typeof shared>('shared', { codec: { parse: rejectValue }, default: () => shared })

    const { value } = await variable.get()

    expect(value.date === date).toBe(false)
    expect(value.byDate.get(value.date)).toBe('epoch')
    expect(Buffer.isBuffer(value.bytes)).toBe(true)
    expect([...value.bytes]).toEqual([1, 2, 3, 4])
    expect([value.words.byteOffset, value.words.length]).toEqual([2, 2])
    value.bytes[2] = 9
    expect(value.tail.getUint8(0)).toBe(9)
    expect(bytes[2]).toBe(3)
  })

  it('keeps the holes of a sparse array', async () => {
    const sparse: unknown[] = []
    sparse[1] = 'b'
    sparse.length = 4
    const variable = defineVar<unknown[]>('sparse', { codec: { parse: rejectValue }, default: () => sparse })

    const { value } = await variable.get()

    expect(value === sparse).toBe(false)
    expect(value.length).toBe(4)
    expect(Object.keys(value)).toEqual(['1'])
  })

  it('keeps the named properties of an array', async () => {
    const match = /(?<word>b)/u.exec('abc') as RegExpExecArray
    const variable = defineVar<RegExpExecArray>('match', { codec: { parse: rejectValue }, default: () => match })

    const { value } = await variable.get()

    expect(value === match).toBe(false)
    expect([...value]).toEqual(['b', 'b'])
    expect([value.index, value.input, value.groups?.['word']]).toEqual([1, 'abc', 'b'])
  })

  it('keeps the extra properties of maps, sets, dates and buffers', async () => {
    const metadata = { source: 'default' }
    const decorated = [new Map([['a', 1]]), new Set(['a']), new Date(0), new ArrayBuffer(2)].map((item) =>
      Object.assign(item, { metadata })
    )
    const variable = defineVar<typeof decorated>('decorated', { codec: { parse: rejectValue }, default: () => decorated })

    const { value } = await variable.get()

    expect(value.map((item) => item.metadata)).toEqual([metadata, metadata, metadata, metadata])
    expect(value.some((item, index) => item === decorated[index] || item.metadata === metadata)).toBe(false)
  })

  it('keeps instances of array and buffer subclasses usable', async () => {
    class Tags extends Array<string> {
      readonly #label = 'tags'
      label = (): string => this.#label
    }
    class Bytes extends Uint8Array {
      readonly #label = 'bytes'
      describe(): string {
        return this.#label
      }
    }
    const instances = { bytes: new Bytes(2), tags: new Tags() }
    const variable = defineVar<typeof instances>('instances', { codec: { parse: rejectValue }, default: () => instances })

    const { value } = await variable.get()

    expect(value === instances).toBe(false)
    expect(value.bytes.describe()).toBe('bytes')
    expect(value.tags instanceof Tags).toBe(true)
    expect(value.tags.label()).toBe('tags')
  })

  it('copies a deeply nested default', async () => {
    const nested = JSON.parse(`${'['.repeat(20_000)}${']'.repeat(20_000)}`) as unknown
    const variable = defineVar<unknown>('nested', {
      codec: {
        parse() {
          throw new TypeError('Expected string')
        },
      },
      default: () => nested,
    })

    const { value } = await variable.get()

    let depth = 0
    for (let item = value; Array.isArray(item); item = (item as unknown[])[0]) {
      depth += 1
    }

    expect(depth).toBe(20_000)
    expect(value === nested).toBe(false)
  })

  it('keeps the lookup error when the function default also throws', async () => {
    configureVariables({ config: { variables: messages(JSON.stringify('Hello')) }, instrument: false })
    const chat = defineVar<string>('chat', {
      codec: stringCodec,
      default: () => {
        throw new Error('default unavailable')
      },
    })

    const resolved = await chat.get({ targetingKey: { toString: 0 } as unknown as string })

    expect(resolved).toMatchObject({ reason: 'other_error', value: undefined })
    expect(resolved.exception).toBeInstanceOf(TypeError)
  })

  it('resolves to undefined when rendering fails and the function default throws', async () => {
    configureVariables({ config: { variables: messages(JSON.stringify('Hello {{name}}')) }, instrument: false })
    const chat = defineTemplateVar<string>('chat', {
      codec: stringCodec,
      default: () => {
        throw new Error('default unavailable')
      },
    })

    await expect(chat.get({ name: { toString: 0 } })).resolves.toMatchObject({
      label: 'prod',
      name: 'chat',
      reason: 'other_error',
      value: undefined,
      version: 1,
    })
  })
})
