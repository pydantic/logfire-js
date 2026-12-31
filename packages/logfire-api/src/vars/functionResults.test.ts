import { context, propagation } from '@opentelemetry/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configureVariables, defineTemplateVar, defineVar, variablesClear } from './index'
import type { VariableCodec, VariablesConfig } from './index'

const stringCodec: VariableCodec<string> = {
  parse(value: unknown): string {
    if (typeof value !== 'string') {
      throw new TypeError('Expected string')
    }
    return value
  },
}

const provided = (values: Record<string, unknown>): VariablesConfig => ({
  variables: Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      {
        labels: { prod: { serialized_value: JSON.stringify(value), version: 1 } },
        name,
        overrides: [],
        rollout: { labels: { prod: 1 } },
      },
    ])
  ),
})

describe('function results', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    variablesClear()
    configureVariables({ config: provided({ brand: 'Logfire' }), instrument: false })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    variablesClear()
    configureVariables(false)
  })

  const greeting = () =>
    defineVar('greeting', {
      codec: stringCodec,
      default: (_key, attributes) => `hi ${String(attributes['plan'])}`,
    })

  it.each([
    ['a reference', '@{brand}@'],
    ['a block', '@{#if true}@shown@{/if}@'],
    ['a placeholder', '{{name}}'],
  ])('returns %s from an attribute as plain text', async (_name, plan) => {
    const resolved = await greeting().get({ attributes: { plan } })

    expect(resolved).toMatchObject({ composedFrom: [], reason: 'code_default', value: `hi ${plan}` })
  })

  it('returns the targeting key and nested attributes as plain text', async () => {
    const byKey = defineVar('by_key', { codec: stringCodec, default: (key) => `hi ${String(key)}` })
    const nested = defineVar('nested', {
      codec: stringCodec,
      default: (_key, attributes) => `hi ${(attributes['user'] as { names: string[] }).names.join()}`,
    })

    expect((await byKey.get({ targetingKey: '@{brand}@' })).value).toBe('hi @{brand}@')
    expect((await nested.get({ attributes: { user: { names: ['@{brand}@'] } } })).value).toBe('hi @{brand}@')
  })

  it('returns plain text when the function writes part of the syntax', async () => {
    const mention = defineVar('mention', { codec: stringCodec, default: (_key, attributes) => `cc @${String(attributes['handle'])}` })

    expect((await mention.get({ attributes: { handle: '{brand}@' } })).value).toBe('cc @{brand}@')
  })

  it('returns baggage as plain text', async () => {
    const baggage = propagation.createBaggage({ plan: { value: '@{brand}@' } })
    const active = vi.spyOn(context, 'active').mockReturnValue(propagation.setBaggage(context.active(), baggage))

    const resolved = await greeting().get()
    active.mockRestore()

    expect(resolved.value).toBe('hi @{brand}@')
  })

  it('returns the result of a function override as plain text', async () => {
    const variable = defineVar('overridden', { default: 'fallback' })

    const resolved = await variable.override(
      (_key, attributes) => `hi ${String(attributes['plan'])}`,
      async () => await variable.get({ attributes: { plan: '@{brand}@' } })
    )

    expect(resolved).toMatchObject({ reason: 'context_override', value: 'hi @{brand}@' })
  })

  it('keeps a function result plain through a reference and a later render', async () => {
    configureVariables({ config: provided({ brand: 'Logfire', prompt: 'Start: @{greeting}@' }), instrument: false })
    greeting()
    const prompt = defineTemplateVar<string, { name: string }>('prompt', { default: 'fallback' })

    const composed = await prompt.get({ name: 'Ada' }, { attributes: { plan: '@{brand}@' } })
    const templated = await prompt.get({ name: 'Ada' }, { attributes: { plan: '{{name}}' } })

    expect(composed.value).toBe('Start: hi @{brand}@')
    expect(templated.value).toBe('Start: hi {{name}}')
    expect(templated.render({ name: 'Grace' })).toBe('Start: hi {{name}}')
  })

  it('returns the rendered value when a rendered result is rendered again', async () => {
    const prompt = defineTemplateVar<string, { name: string }>('again', { default: 'Hello {{name}}' })

    const resolved = await prompt.get({ name: '{{#if true}}shown{{/if}}' })

    expect(resolved.value).toBe('Hello {{#if true}}shown{{/if}}')
    expect(resolved.render({ name: 'Grace' })).toBe('Hello {{#if true}}shown{{/if}}')
  })

  it.each(['{', '{{', '\\', '}}', '"', '{{name}}', '\uE0000\uE001'])('renders the template around the function result %j', async (plan) => {
    configureVariables({
      config: provided({ prompt: '@{rules}@ | "@{greeting}@"{{#if name}} | {{name}}{{/if}}', rules: 'Be brief' }),
      instrument: false,
    })
    greeting()
    const prompt = defineTemplateVar<string, { name: string }>('prompt', { default: 'fallback' })

    const resolved = await prompt.get({ name: 'Ada' }, { attributes: { plan } })

    expect(resolved).toMatchObject({ reason: 'resolved', value: `Be brief | "hi ${plan}" | Ada` })
    expect(resolved.composedFrom.find(({ name }) => name === 'greeting')?.value).toBe(JSON.stringify(`hi ${plan}`))
  })

  it('keeps structured function results plain at every level of a reference chain', async () => {
    configureVariables({
      config: provided({
        middle: '@{#each user}@@{@key}@=@{this}@;@{/each}@@{#each user as |v k|}@@{k}@,@{/each}@',
        prompt: '@{middle}@ {{name}}',
      }),
      instrument: false,
    })
    const codec: VariableCodec<Record<string, string>> = { parse: (value) => value as Record<string, string> }
    defineVar('user', { codec, default: (_key, attributes) => ({ '{{name}}': String(attributes['plan']), tier: 'pro' }) })
    const prompt = defineTemplateVar<string, { name: string }>('prompt', { default: 'fallback' })

    const resolved = await prompt.get({ name: 'Ada' }, { attributes: { plan: 'line\n{{name}}' } })

    expect(resolved.value).toBe('{{name}}=line\n{{name}};tier=pro;{{name}},tier, Ada')
  })

  it('uses a function result to select a field', async () => {
    configureVariables({ config: provided({ prompt: '@{lookup tones tone}@ {{name}}', tones: { formal: 'Dear' } }), instrument: false })
    defineVar('tone', { codec: stringCodec, default: () => 'formal' })
    const prompt = defineTemplateVar<string, { name: string }>('prompt', { default: 'fallback' })

    expect((await prompt.get({ name: 'Ada' })).value).toBe('Dear Ada')
  })

  it.each(['Very formal', 'formal.v2', '{{odd}}'])('uses the function result %j as a lookup key in both passes', async (key) => {
    configureVariables({
      config: provided({ prompt: '@{lookup tones tone}@ {{lookup names "@{tone}@"}}', tones: { [key]: 'Dear' } }),
      instrument: false,
    })
    defineVar('tone', { codec: stringCodec, default: () => key })
    const prompt = defineTemplateVar<string, { names: Record<string, string> }>('prompt', { default: 'fallback' })

    expect((await prompt.get({ names: { [key]: 'Ada' } })).value).toBe('Dear Ada')
  })

  it.each(['@{lookup policy "refund.eu"}@', '@{policy.[refund.eu]}@', '@{#each policy as |text key|}@@{lookup ../policy key}@@{/each}@'])(
    'reads a field with punctuation in its name from a function result with %s',
    async (template) => {
      configureVariables({ config: provided({ prompt: template }), instrument: false })
      const codec: VariableCodec<Record<string, string>> = { parse: (value) => value as Record<string, string> }
      defineVar('policy', { codec, default: () => ({ 'refund.eu': 'Ask the support team.' }) })

      expect((await defineVar('prompt', { default: 'fallback' }).get()).value).toBe('Ask the support team.')
    }
  )

  it.each([
    ['{{@{tone}@}}', ''],
    ['{{#if off}}a{{@{tone}@}}b{{/if}}', ''],
    ['{{lookup names "@{tone}@"}}', 'Ada'],
    ['{{#if "@{empty}@"}}a{{else}}b{{/if}}', 'b'],
  ])('treats a one-word function result in %s as text', async (template, expected) => {
    configureVariables({ config: provided({ prompt: template }), instrument: false })
    defineVar('empty', { codec: stringCodec, default: () => '' })
    defineVar('tone', { codec: stringCodec, default: (_key, attributes) => String(attributes['tone']) })
    const prompt = defineTemplateVar<string>('prompt', { default: 'fallback' })
    const inputs = { else: 'E', names: { else: 'Ada' }, off: false }

    expect((await prompt.get(inputs, { attributes: { tone: 'else' } })).value).toBe(expected)
  })

  it.each([
    ['@{#each fields}@{{@{@key}@}};@{/each}@', { 'user.name': 'x' }, 'Ada;'],
    ['@{#each fields}@{{[@{@key}@]}};@{/each}@', { 'first name': 'x' }, 'Grace;'],
    ['@{#each fields as |v k|}@@{k}@;@{/each}@', { 'Hello {{plan}}': 'x' }, 'Hello pro;'],
  ])('renders the keys of a provider value in %s', async (template, fields, expected) => {
    configureVariables({ config: provided({ fields, prompt: template }), instrument: false })
    const prompt = defineTemplateVar<string>('prompt', { default: 'fallback' })

    expect((await prompt.get({ 'first name': 'Grace', plan: 'pro', user: { name: 'Ada' } })).value).toBe(expected)
  })

  it('renders the template around a function result when render is called later', async () => {
    configureVariables({ config: provided({ prompt: '@{greeting}@ {{name}}' }), instrument: false })
    greeting()
    const resolved = await defineVar('prompt', { default: 'fallback' }).get({ attributes: { plan: '{{name}}' } })

    expect(resolved.value).toBe('hi {{name}} {{name}}')
    expect(resolved.render({ name: 'Ada' })).toBe('hi {{name}} Ada')
  })

  it('returns template syntax that a function wrote as text and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const prompt = defineTemplateVar<string, { name: string }>('dynamic', {
      codec: stringCodec,
      default: () => '@{brand}@ {{name}}',
    })

    await prompt.get({ name: 'Ada' })
    const resolved = await prompt.get({ name: 'Ada' })

    expect(resolved).toMatchObject({ reason: 'code_default', value: '@{brand}@ {{name}}' })
    expect(warn.mock.calls).toEqual([
      ["Variable 'dynamic' function returned template syntax. Function results are plain text, so it is not composed or rendered."],
    ])
  })
})
