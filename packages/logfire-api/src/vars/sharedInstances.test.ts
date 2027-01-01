import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configureVariables, defineTemplateVar, defineVar, variablesBuildConfig, variablesClear } from './index'
import type { VariableCodec, VariablesConfig } from './index'

class Chat extends Array<unknown> {}

const ADDED = 'hi {{name}} @{other}@'
const anyValue: VariableCodec<unknown> = { parse: (value) => value }
const rejecting: VariableCodec<unknown> = {
  parse: () => {
    throw new TypeError('Rejected')
  },
}

const config = (chat?: string): VariablesConfig => ({
  variables: Object.fromEntries(
    Object.entries({ other: '"OTHER"', ...(chat === undefined ? {} : { chat }) }).map(([name, value]) => [
      name,
      { labels: { prod: { serialized_value: value, version: 1 } }, name, overrides: [], rollout: { labels: { prod: 1 } } },
    ])
  ),
})

// A provider hashes the key, so this one makes the lookup fail.
const failingLookup = { targetingKey: { toString: 0 } as unknown as string }

const add = (value: unknown): void => {
  ;(value as unknown[]).push(ADDED)
}

describe('defaults that hold class instances', () => {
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

  it('does not share the default when a managed value cannot be rendered', async () => {
    configureVariables({ config: config('["{{name}}"]'), instrument: false })
    const chat = defineTemplateVar('chat', { codec: anyValue, default: Chat.from(['Hello {{name}}']) as unknown })
    const first = await chat.get({ name: { toString: 0 } })
    expect(first.reason).toBe('other_error')
    add(first.value)

    configureVariables({ config: config(), instrument: false })

    expect((await chat.get({ name: 'Ada' })).value).toEqual(['Hello Ada'])
  })

  it('does not share the default when the provider fails', async () => {
    configureVariables({ config: config('"managed"'), instrument: false })
    const chat = defineTemplateVar('chat', { codec: anyValue, default: { messages: Chat.from(['Hello {{name}}']) } })
    const first = await chat.get({ name: 'Ada' }, failingLookup)
    expect(first).toMatchObject({ reason: 'other_error', value: { messages: ['Hello Ada'] } })

    const plain = defineVar('chat_plain', { codec: anyValue, default: { messages: Chat.from(['system']) } })
    configureVariables({
      config: { variables: { chat_plain: { ...config('"managed"').variables['chat'], name: 'chat_plain' } } } as VariablesConfig,
      instrument: false,
    })
    add(((await plain.get(failingLookup)).value as { messages: unknown }).messages)
    configureVariables({ config: config(), instrument: false })
    expect((await plain.get()).value).toEqual({ messages: ['system'] })
  })

  it('does not evaluate text that was added to a default that the codec rejects', async () => {
    configureVariables({ config: config(), instrument: false })
    let accepts = false
    const chat = defineTemplateVar('chat', {
      codec: { parse: (value) => (accepts ? value : rejecting.parse(value)) },
      default: Chat.from(['Hello {{name}}']) as unknown,
    })
    add((await chat.get({ name: 'Ada' })).value)
    accepts = true

    expect((await chat.get({ name: 'Bob' })).value).toEqual(['Hello Bob'])
  })

  it('does not evaluate added text through a reference from another variable', async () => {
    configureVariables({ config: config(), instrument: false })
    const chat = defineVar('chat', { codec: rejecting, default: Chat.from(['system']) as unknown })
    add((await chat.get()).value)

    expect((await defineVar('page', { default: '@{#each chat}@[@{this}@]@{/each}@' }).get()).value).toBe('[system]')
  })

  it('does not publish added text as the default', async () => {
    const chat = defineVar('chat', { codec: rejecting, default: Chat.from(['system']) as unknown })
    add((await chat.get()).value)

    expect(variablesBuildConfig([chat]).variables['chat']?.example).toBe('["system"]')
  })

  it.each([
    [
      'getter',
      () => {
        const items: unknown[] = ['system']
        return {
          get items() {
            return items
          },
        }
      },
    ],
    [
      'function',
      () => {
        const items: unknown[] = ['system']
        return { items, list: () => items, toJSON: () => ({ items }) }
      },
    ],
  ])('does not evaluate text that was added through a %s', async (_name, create) => {
    configureVariables({ config: config(), instrument: false })
    const chat = defineVar<unknown>('chat', { codec: rejecting, default: create() })
    const { value } = (await chat.get()) as { value: { items: unknown[]; list?: () => unknown[] } }
    add(value.list?.() ?? value.items)

    expect((await defineVar('page', { default: '@{#each chat.items}@[@{this}@]@{/each}@' }).get()).value).toBe('[system]')
  })

  it('does not evaluate text that was added to an instance in an override', async () => {
    configureVariables({ config: config(), instrument: false })
    const chat = defineVar('chat', { codec: anyValue, default: [] as unknown })
    const messages = Chat.from(['Hello @{other}@'])
    await chat.override({ id: 1n, messages }, async () => {
      add(((await chat.get()).value as { messages: unknown }).messages)
    })

    await chat.override({ messages }, async () => {
      expect((await chat.get()).value).toEqual({ messages: ['Hello @{other}@', ADDED] })
    })
  })

  it('does not evaluate added text after another instance took the changed one', async () => {
    configureVariables({ config: config(), instrument: false })
    const thread = Chat.from(['system'])
    class Wrapper {
      readonly thread = thread
    }
    add((await defineVar('chat', { codec: rejecting, default: thread }).get()).value)
    const other = defineVar('page', { codec: anyValue, default: {} })

    await other.override(new Wrapper(), async () => {
      expect((await other.get()).value).toEqual({ thread: ['system', ADDED] })
    })
  })

  it('does not evaluate text that was added through a nested getter in an override', async () => {
    configureVariables({ config: config(), instrument: false })
    const chat = defineVar('chat', { codec: anyValue, default: {} })
    const items: unknown[] = ['system']
    const thread = {
      get items() {
        return items
      },
    }
    await chat.override({ id: 1n, thread }, async () => {
      add(((await chat.get()).value as { thread: typeof thread }).thread.items)
    })

    await chat.override({ thread }, async () => {
      expect((await chat.get()).value).toEqual({ thread: { items: ['system', ADDED] } })
    })
  })

  it('does not share a default that the codec returns for an invalid value', async () => {
    configureVariables({ config: config('{"bad":1}'), instrument: false })
    const fallback = { messages: ['Hello {{name}}'] as unknown[] }
    const codec: VariableCodec<typeof fallback> = {
      parse: (value) => (Array.isArray((value as typeof fallback).messages) ? (value as typeof fallback) : fallback),
    }
    const plain = defineVar('chat', { codec, default: fallback })
    add((await plain.get()).value.messages)
    variablesClear()
    const template = defineTemplateVar('chat', { codec, default: fallback })
    add((await template.get({ name: 'Ada' })).value.messages)

    expect(fallback).toEqual({ messages: ['Hello {{name}}'] })
  })

  it.each<[string, (fallback: { messages: unknown[]; model: string }, value: object) => unknown]>([
    ['a merged part', (fallback, value) => ({ ...fallback, ...value })],
    ['a part inside a new instance', (fallback) => Object.assign(new Chat(), { messages: fallback.messages })],
    ['the prototype', (fallback, value) => Object.assign(Object.create(fallback) as object, value)],
    [
      'a part behind a getter',
      (fallback) => ({
        get messages() {
          return fallback.messages
        },
      }),
    ],
  ])('does not evaluate text that was added to %s of the default', async (_, parse) => {
    configureVariables({ config: config('{"model":"managed"}'), instrument: false })
    const fallback = { messages: ['Hello {{name}}'] as unknown[], model: 'default' }
    const chat = defineTemplateVar('chat', {
      codec: { parse: (value) => parse(fallback, value as object) as typeof fallback },
      default: fallback,
    })
    add((await chat.get({ name: 'Ada' })).value.messages)
    expect(fallback.messages).toEqual(['Hello {{name}}', ADDED])
    configureVariables({ config: config(), instrument: false })

    expect((await chat.get({ name: 'Bob' })).serializedValue).toBe('{"messages":["Hello Bob"],"model":"default"}')
  })

  it('does not evaluate text that was added to an instance that a function returns', async () => {
    configureVariables({ config: config(), instrument: false })
    const shared = Chat.from(['system'])
    const chat = defineTemplateVar('chat', { codec: rejecting, default: () => shared as unknown })
    add((await chat.get({ name: 'Ada' })).value)

    expect((await chat.get({ name: 'Bob' })).value).toEqual(['system', ADDED])
  })

  it('still composes an instance in an override that nobody changed', async () => {
    configureVariables({ config: config(), instrument: false })
    const chat = defineVar('chat', { codec: anyValue, default: [] as unknown })
    const messages = Chat.from(['Hello @{other}@'])
    await chat.override({ id: 1n, messages }, async () => chat.get())

    await chat.override({ messages }, async () => {
      expect((await chat.get()).value).toEqual({ messages: ['Hello OTHER'] })
    })
  })

  it.each([
    [
      'private fields',
      () => {
        class Thread {
          readonly #items: unknown[] = ['system']
          add = (item: unknown): unknown => this.#items.push(item)
          read = (): unknown[] => this.#items
        }
        return new Thread()
      },
    ],
    [
      'a map',
      () => {
        class Thread {
          items = new Map<number, unknown>([[0, 'system']])
          add = (item: unknown): unknown => this.items.set(1, item)
          read = (): unknown[] => [...this.items.values()]
        }
        return new Thread()
      },
    ],
  ])('does not evaluate text that was added to an instance with %s', async (_name, create) => {
    configureVariables({ config: config(), instrument: false })
    interface Thread {
      add(item: unknown): unknown
      read(): unknown[]
    }
    let accepts = false
    const codec: VariableCodec<unknown> = {
      parse: (value) => (accepts ? value : rejecting.parse(value)),
      serialize: (value) => JSON.stringify(Array.isArray(value) ? value : (value as Thread).read()),
    }
    const thread = create()
    const chat = defineVar('chat', { codec, default: thread })
    ;((await chat.get()).value as Thread).add(ADDED)
    accepts = true

    await chat.override(thread, async () => {
      expect((await chat.get()).value).toEqual(['system', ADDED])
    })
  })

  it('does not share a replaced default when a managed value cannot be rendered', async () => {
    configureVariables({ config: config('["{{name}}"]'), instrument: false })
    const chat = defineTemplateVar('chat', { codec: anyValue, default: [] as unknown })
    const items: unknown[] = ['Hello {{name}}']
    chat.defaultValue = {
      get items() {
        return items
      },
    }
    add(((await chat.get({ name: { toString: 0 } })).value as { items: unknown }).items)

    configureVariables({ config: config(), instrument: false })

    expect((await chat.get({ name: 'Ada' })).value).toEqual({ items: ['Hello Ada'] })
    expect(variablesBuildConfig([chat]).variables['chat']?.example).toBe('{"items":["Hello {{name}}"]}')
  })

  it('does not evaluate added text after the codec was replaced', async () => {
    configureVariables({ config: config(), instrument: false })
    const chat = defineVar('chat', { codec: rejecting, default: Chat.from(['system']) as unknown })
    add((await chat.get()).value)
    chat.codec = anyValue

    expect((await chat.get()).value).toEqual(['system', ADDED])
    expect(variablesBuildConfig([chat]).variables['chat']?.example).toBeNull()
  })

  it('does not publish text that was added to a default without a text', async () => {
    const chat = defineVar('chat', { codec: anyValue, default: Chat.from([1n]) as unknown })
    const { value } = await chat.get()
    ;(value as unknown[]).length = 0
    add(value)

    expect(variablesBuildConfig([chat]).variables['chat']?.example).toBeNull()
  })

  it('composes a default that was not ready when it was defined', async () => {
    configureVariables({ config: config(), instrument: false })
    const environment: { region?: string } = {}
    defineVar('settings', {
      default: {
        get region() {
          if (environment.region === undefined) {
            throw new Error('Not ready')
          }
          return environment.region
        },
      },
    })
    environment.region = 'eu'

    expect((await defineVar('page', { default: '@{settings.region}@' }).get()).value).toBe('eu')
  })

  it('follows a change to a plain default and a replaced default', async () => {
    const plain = { text: 'one' }
    const settings = defineVar('settings', { default: plain })
    plain.text = 'two'
    expect((await settings.get()).value).toEqual({ text: 'two' })

    const chat = defineVar('chat', { codec: anyValue, default: Chat.from(['one']) as unknown })
    chat.defaultValue = Chat.from(['two'])
    expect((await chat.get()).value).toEqual(['two'])
  })
})
