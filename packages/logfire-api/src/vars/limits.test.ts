import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configureVariables, defineTemplateVar, defineVar, renderOnce, variablesClear } from './index'
import type { Condition, VariableCodec, VariableConfig } from './index'
import { RenderBudget, renderTemplate } from './templateEngine'

const variable = (name: string, value: unknown, conditions?: Condition[]) => ({
  [name]: {
    labels: {
      matched: { serialized_value: JSON.stringify('matched'), version: 2 },
      prod: { serialized_value: JSON.stringify(value), version: 1 },
    },
    name,
    overrides: conditions === undefined ? [] : [{ conditions, rollout: { labels: { matched: 1 } } }],
    rollout: { labels: { prod: 1 } },
  },
})

describe('variable resolution limits', () => {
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

  // The quadratic implementation needed minutes for this input, so the test timeout is the assertion.
  it('renders many escaped references and runtime delimiters', () => {
    const count = 50_000

    expect(renderOnce(`${'\\@{'.repeat(count)}${'{{x}}'.repeat(count)}@{name}@`, { name: 'Ada' })).toBe(
      `${'@{'.repeat(count)}${'{{x}}'.repeat(count)}Ada`
    )
  })

  it('keeps the escape rules for backslash runs next to references and delimiters', () => {
    expect(renderOnce('\\\\\\@{name}@ @{name}@\\@{name}@ {{{a}}}', { name: 'Ada' })).toBe('\\\\@{name}@ Ada@{name}@ {{{a}}}')
  })

  it.each([
    ['value-matches-regex', '^a+$', 512, 'matched'],
    ['value-matches-regex', '^a+$', 513, 'default'],
    ['value-does-not-match-regex', '^b+$', 512, 'matched'],
    ['value-does-not-match-regex', '^b+$', 513, 'default'],
  ] as const)('applies %s %s to a value of %i characters', async (kind, pattern, length, expected) => {
    configureVariables({
      config: { variables: variable('rule', 'default', [{ attribute: 'email', kind, pattern }]) },
      instrument: false,
    })

    const resolved = await defineVar('rule', { default: '' }).get({ attributes: { email: 'a'.repeat(length) } })

    expect(resolved.value).toBe(expected)
  })

  it('falls back when a template exceeds the output limit', async () => {
    configureVariables({
      config: { variables: variable('report', '{{#each items}}{{../text}}{{/each}}') },
      instrument: false,
    })
    const parse = vi.fn<(value: unknown) => string>(String)
    const codec: VariableCodec<string> = { parse }
    const report = defineTemplateVar<string>('report', { codec, default: 'fallback' })
    const inputs = { items: Array.from({ length: 11_000 }, () => 0), text: 'x'.repeat(1_000) }

    const resolved = await report.get(inputs)

    expect(resolved).toMatchObject({ reason: 'other_error', value: 'fallback' })
    expect(parse.mock.calls.every(([value]) => String(value).length < 100)).toBe(true)
  })

  it('applies the output limit to array sections', () => {
    const context = { items: Array.from({ length: 11_000 }, () => 0), text: 'x'.repeat(1_000) }

    expect(() => renderOnce('@{#items}@@{../text}@@{/items}@', context)).toThrow('Template output exceeded 10000000 characters')
  })

  it('applies the output limit across chained references', async () => {
    const levels = Array.from({ length: 8 }, (_unused, index) => variable(`v${String(index)}`, `@{v${String(index + 1)}}@`.repeat(10)))
    configureVariables({
      config: { variables: Object.assign({}, ...levels, variable('v8', 'x')) as ReturnType<typeof variable> },
      instrument: false,
    })

    const resolved = await defineVar('v0', { default: 'fallback' }).get()

    expect(resolved).toMatchObject({ reason: 'other_error', value: 'fallback' })
  })

  it('applies the lookup limit across chained references', async () => {
    const levels = Array.from({ length: 15 }, (_unused, index) => {
      const next = String(index + 1)
      return { ...variable(`a${String(index)}`, `@{a${next}}@@{b${next}}@`), ...variable(`b${String(index)}`, `@{a${next}}@@{b${next}}@`) }
    })
    configureVariables({
      config: { variables: Object.assign({}, ...levels, variable('a15', ''), variable('b15', '')) as ReturnType<typeof variable> },
      instrument: false,
    })

    const resolved = await defineVar('a0', { default: 'fallback' }).get()

    expect(resolved).toMatchObject({ reason: 'other_error', value: 'fallback' })
  })

  it('applies one output limit to all strings and loops of a value', async () => {
    const loops = '{{#each items}}{{../text}}{{/each}}'.repeat(3)
    configureVariables({ config: { variables: variable('report', [loops, loops]) }, instrument: false })
    const report = defineTemplateVar<string[]>('report', { default: ['fallback'] })

    const resolved = await report.get({ items: Array.from({ length: 6_000 }, () => 0), text: 'x'.repeat(1_000) })

    expect(resolved).toMatchObject({ reason: 'other_error', value: ['fallback'] })
  })

  it('applies the depth limit to template inputs', async () => {
    configureVariables({ config: { variables: variable('report', 'Hello {{name}}') }, instrument: false })
    const report = defineTemplateVar<string>('report', { default: 'fallback' })
    const nested = JSON.parse(`${'['.repeat(1_000)}"x"${']'.repeat(1_000)}`) as unknown

    expect(await report.get({ name: nested })).toMatchObject({ reason: 'other_error', value: 'fallback' })
    expect(await report.get({ name: [['a'], 'b'] })).toMatchObject({ reason: 'resolved', value: 'Hello a,b' })
  })

  it('applies the size limit to template inputs', async () => {
    configureVariables({ config: { variables: variable('report', 'Hello') }, instrument: false })
    const report = defineTemplateVar<string>('report', { default: 'fallback' })
    let shared: unknown = 'x'
    for (let index = 0; index < 21; index++) {
      shared = [shared, shared]
    }

    expect(await report.get({ shared })).toMatchObject({ reason: 'other_error', value: 'fallback' })
  })

  it.each([
    ['repeated arrays of numbers', '{{items}}'.repeat(1_000), { items: Array.from({ length: 50_000 }, () => 1) }],
    [
      'long text repeated in one iteration',
      `{{#each items}}${'{{../text}}'.repeat(200)}{{/each}}`,
      { items: [1], text: 'x'.repeat(100_000) },
    ],
  ])('counts the output of %s', async (_name, template, inputs) => {
    configureVariables({ config: { variables: variable('report', template) }, instrument: false })
    const report = defineTemplateVar<string>('report', { default: 'fallback' })

    expect(await report.get(inputs)).toMatchObject({ reason: 'other_error', value: 'fallback' })
  })

  it('reads a large referenced value once for all strings of a value', async () => {
    const parse = vi.spyOn(JSON, 'parse')
    const strings = Array.from({ length: 300 }, () => '@{nums.length}@')
    configureVariables({
      config: {
        variables: {
          ...variable('sizes', strings),
          ...variable(
            'nums',
            Array.from({ length: 5_000 }, () => 1)
          ),
        },
      },
      instrument: false,
    })

    const resolved = await defineVar('sizes', { default: ['fallback'] }).get()
    const parses = parse.mock.calls.length
    parse.mockRestore()

    expect(resolved.value).toEqual(strings.map(() => '5000'))
    expect(parses).toBeLessThan(10)
  })

  it('applies one size limit to all values that a composition references', async () => {
    const names = Array.from({ length: 11 }, (_unused, index) => `big${String(index)}`)
    const large = Array.from({ length: 100_000 }, () => 1)
    configureVariables({
      config: {
        variables: Object.assign(
          variable(
            'sizes',
            names.map((name) => `@{${name}.length}@`)
          ),
          ...names.map((name) => variable(name, large))
        ) as ReturnType<typeof variable>,
      },
      instrument: false,
    })

    expect(await defineVar('sizes', { default: ['fallback'] }).get()).toMatchObject({ reason: 'other_error', value: ['fallback'] })
  })

  it.each([
    ['{{#each tags}}[{{this}}]{{/each}}', { tags: 'vip' }, '[vip]'],
    ['{{log}}', { log: 'entry' }, 'entry'],
  ])('renders %s as before', async (template, inputs, expected) => {
    configureVariables({ config: { variables: variable('report', template) }, instrument: false })

    expect((await defineTemplateVar<string>('report', { default: 'fallback' }).get(inputs)).value).toBe(expected)
  })

  it('applies the iteration limit to the items of an array that becomes text', async () => {
    configureVariables({
      config: { variables: variable('report', '{{#each items}}{{this}} {{../title}}{{/each}}') },
      instrument: false,
    })
    const nested = JSON.parse(`${'['.repeat(90)}${']'.repeat(90)}`) as unknown
    const items = Array.from({ length: 200 }, () => 'a')
    const report = defineTemplateVar<string>('report', { default: 'fallback' })

    const resolved = await report.get({ items, title: items.map(() => nested) })

    expect(resolved).toMatchObject({ reason: 'other_error', value: 'fallback' })
    expect((resolved.exception as Error).message).toBe('Failed to render template: Template exceeded 1000000 loop iterations')
  })

  it('counts the text of a lookup key', async () => {
    configureVariables({
      config: { variables: variable('report', '{{#each items}}{{lookup ../names "tone-@{tone}@"}}{{/each}}') },
      instrument: false,
    })
    defineVar('tone', { codec: { parse: String }, default: () => 'x'.repeat(100_000) })
    const report = defineTemplateVar<string>('report', { default: 'fallback' })

    expect(await report.get({ items: Array.from({ length: 200 }, () => 0), names: {} })).toMatchObject({
      reason: 'other_error',
      value: 'fallback',
    })
  })

  it('names the limit when a static default also has a missing reference', async () => {
    configureVariables({ config: { variables: variable('big', 'x'.repeat(6_000_000)) }, instrument: false })

    const resolved = await defineVar('report', { default: '@{missing}@@{big}@@{big}@' }).get()

    expect((resolved.exception as Error).message).toBe('Failed to render composed variable: Template output exceeded 10000000 characters')
  })

  it('keeps the limits and literal texts of a render when an input function renders another template', async () => {
    configureVariables({
      config: {
        variables: {
          ...variable('loops', '{{#each items}}{{../nested}}{{#each ../items}}{{/each}}{{/each}}'),
          ...variable('tones', '{{nested}}{{lookup tones "@{tone}@"}}'),
        },
      },
      instrument: false,
    })
    defineVar('tone', { codec: { parse: String }, default: () => 'formal' })
    const nested = () => renderOnce('@{a}@', { a: '1' })
    const loops = defineTemplateVar<string>('loops', { default: 'fallback' })
    const tones = defineTemplateVar<string>('tones', { default: 'fallback' })

    expect(await loops.get({ items: Array.from({ length: 1_100 }, () => 0), nested })).toMatchObject({ reason: 'other_error' })
    expect((await tones.get({ nested, tones: { formal: 'Dear' } })).value).toBe('1Dear')
  })

  it('applies the depth limit to a referenced function result', async () => {
    configureVariables({ config: { variables: variable('report', '@{nested}@') }, instrument: false })
    defineVar('nested', {
      codec: { parse: (value) => value },
      default: () => JSON.parse(`${'['.repeat(4_000)}${']'.repeat(4_000)}`) as unknown,
    })

    const resolved = await defineVar('report', { default: 'fallback' }).get()

    expect((resolved.exception as Error).message).toBe('Template inputs or referenced values nest deeper than 100 levels')
  })

  it('counts the items of a composed array', async () => {
    const names = Array.from({ length: 11 }, (_unused, index) => `list${String(index)}`)
    const list = ['@{empty}@', ...Array.from({ length: 50_000 }, () => 0)]
    configureVariables({
      config: {
        variables: Object.assign(
          variable('sizes', names.map((name) => `@{${name}.length}@`).join()),
          variable('empty', ''),
          ...names.map((name) => variable(name, list))
        ) as ReturnType<typeof variable>,
      },
      instrument: false,
    })

    expect(await defineVar('sizes', { default: 'fallback' }).get()).toMatchObject({ reason: 'other_error', value: 'fallback' })
  })

  it('starts no template after a limit is exceeded', () => {
    const budget = new RenderBudget()
    expect(() => {
      budget.spendCharacters(10_000_001)
    }).toThrow('Template output exceeded 10000000 characters')

    expect(() => renderTemplate('{{#if', {}, { budget })).toThrow('Template output exceeded 10000000 characters')
  })

  it('selects a rollout label from the first 4096 characters of the targeting key', async () => {
    const { rollout: config } = variable('rollout', 'prod')
    configureVariables({
      config: { variables: { rollout: { ...config, rollout: { labels: { matched: 0.5, prod: 0.5 } } } as VariableConfig } },
      instrument: false,
    })
    const rollout = defineVar('rollout', { default: 'fallback' })
    const labels = async (length: number) => {
      const keys = Array.from({ length: 40 }, (_unused, index) => `${'k'.repeat(length)}${String(index)}`)
      return new Set(await Promise.all(keys.map(async (targetingKey) => (await rollout.get({ targetingKey })).label))).size
    }

    expect(await labels(10)).toBe(2)
    expect(await labels(4_096)).toBe(1)
  })

  it('applies the iteration limit to nested loops', async () => {
    configureVariables({
      config: { variables: variable('report', '{{#each items}}{{#each ../items}}{{/each}}{{/each}}') },
      instrument: false,
    })
    const report = defineTemplateVar<string>('report', { default: 'fallback' })

    const resolved = await report.get({ items: Array.from({ length: 1_100 }, () => 0) })

    expect(resolved).toMatchObject({ reason: 'other_error', value: 'fallback' })
  })

  it('renders loops with index, key, first, last, else and block parameters', async () => {
    const template =
      '{{#each list as |item i|}}{{i}}{{item}}{{@first}}{{@last}},{{/each}}{{#each map}}{{@key}}={{this}};{{/each}}{{#each none}}x{{else}}empty{{/each}}'
    const report = defineTemplateVar<string>('report', { default: template })

    const resolved = await report.get({ list: ['a', 'b'], map: { k: 'v' }, none: [] })

    expect(resolved.value).toBe('0atruefalse,1bfalsetrue,k=v;empty')
  })
})
