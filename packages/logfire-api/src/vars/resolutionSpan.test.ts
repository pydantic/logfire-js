import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configureLogfireApi } from '../logfireApiConfig'
import { configureVariables, defineTemplateVar, defineVar, variablesClear } from './index'
import type { VariablesConfig } from './index'

const { spanMock } = vi.hoisted(() => ({
  spanMock: {
    end: vi.fn<() => void>(),
    recordException: vi.fn<(error: unknown) => void>(),
    setAttribute: vi.fn<(name: string, value: unknown) => void>(),
  },
}))

vi.mock('../index', () => ({ startSpan: () => spanMock }))

const TEXT = 'example-value'

const provided = (values: Record<string, string>): VariablesConfig => ({
  variables: Object.fromEntries(
    Object.entries(values).map(([name, serialized]) => [
      name,
      {
        labels: { prod: { serialized_value: serialized, version: 1 } },
        name,
        overrides: [],
        rollout: { labels: { prod: 1 } },
      },
    ])
  ),
})

const recorded = (name: string): unknown => spanMock.setAttribute.mock.calls.filter((call) => call[0] === name).at(-1)?.[1]

const exceptionText = (): string =>
  spanMock.recordException.mock.calls
    .map(([error]) => (error instanceof Error ? `${error.message}\n${String(error.stack)}` : String(error)))
    .join('\n')

describe('variable resolution span', () => {
  const warn = vi.fn<(message: string) => void>()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'warn').mockImplementation(warn)
    variablesClear()
    configureLogfireApi({ scrubbing: {} })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    variablesClear()
    configureVariables(false)
    configureLogfireApi({ scrubbing: {} })
  })

  const reported = (): string => `${exceptionText()}\n${JSON.stringify(warn.mock.calls)}`

  it.each([
    ['an unclosed composition tag', JSON.stringify({ password: `${TEXT}@{` })],
    ['a mismatched composition block', JSON.stringify({ password: `@{#${TEXT}}@x@{/other}@` })],
    ['malformed JSON', TEXT],
  ])('reports %s without the variable text', async (_name, serialized) => {
    configureVariables({ config: provided({ settings: serialized }) })

    const resolved = await defineVar('settings', { default: { password: '' } }).get()

    expect(resolved.value).toEqual({ password: '' })
    expect(spanMock.recordException).toHaveBeenCalledTimes(1)
    expect(reported()).not.toContain(TEXT)
  })

  it('reports a path that goes past the value without the referenced text', async () => {
    configureVariables({ config: provided({ footer: JSON.stringify('@{smtp.password.x}@') }) })
    defineVar('smtp', { default: { password: TEXT } })

    const resolved = await defineVar('footer', { default: 'fallback' }).get()

    expect(resolved).toMatchObject({ reason: 'other_error', value: 'fallback' })
    expect(reported()).not.toContain(TEXT)
  })

  it('describes a referenced value that is not JSON', async () => {
    configureVariables({ config: provided({ broken: TEXT }) })

    const resolved = await defineVar('footer', { default: 'Footer @{broken}@' }).get()

    expect(resolved).toMatchObject({ reason: 'code_default', value: 'Footer ' })
    expect(recorded('composed_from')).toBe(
      JSON.stringify([
        {
          name: 'broken',
          version: 1,
          label: 'prod',
          reason: 'resolved',
          error: "Referenced variable 'broken' resolved to non-JSON value: Variable value is not valid JSON",
        },
      ])
    )
  })

  it('names the unresolved reference in the error', async () => {
    configureVariables({ config: provided({ footer: JSON.stringify('@{missing}@') }) })

    const resolved = await defineVar('footer', { default: 'fallback' }).get()

    expect((resolved.exception as Error).message).toBe(
      "Failed to render composed variable: Referenced variable 'missing' could not be resolved."
    )
  })

  it('reports a render error without the template text', async () => {
    configureVariables({ config: provided({ prompt: JSON.stringify(`${TEXT}{{`) }) })

    const resolved = await defineTemplateVar<string>('prompt', { default: 'fallback' }).get({})

    expect(String((resolved.exception as Error).stack)).not.toContain(TEXT)
  })

  it.each([
    ['directly', { subject: '@{smtp.password}@' }],
    ['through another variable', { middle: '@{smtp.password}@', subject: '@{middle}@' }],
  ])('scrubs a value composed %s from a scrubbed value', async (_name, values) => {
    configureVariables({
      config: provided(Object.fromEntries(Object.entries(values).map(([name, value]) => [name, JSON.stringify(value)]))),
    })
    defineVar('smtp', { default: { password: TEXT } })

    const resolved = await defineVar('subject', { default: 'fallback' }).get()

    expect(resolved.value).toBe(TEXT)
    expect(recorded('value')).toBe('[Scrubbed: composed from a scrubbed variable value]')
  })

  it('scrubs a composed code default that replaced a failed provider value', async () => {
    configureVariables({ config: provided({ subject: JSON.stringify('@{missing}@') }) })
    defineVar('smtp', { default: { password: TEXT } })

    const resolved = await defineVar('subject', { default: '@{smtp.password}@' }).get()

    expect(resolved).toMatchObject({ reason: 'other_error', value: TEXT })
    expect(recorded('value')).toBe('[Scrubbed: composed from a scrubbed variable value]')
  })

  it('records a generic error when a codec rejects a composed scrubbed value', async () => {
    configureVariables({ config: provided({ subject: JSON.stringify('@{smtp.password}@') }) })
    defineVar('smtp', { default: { password: TEXT } })
    const subject = defineVar<string>('subject', {
      codec: {
        parse(value) {
          if (value !== 'fallback') {
            throw new TypeError(`Unexpected value ${String(value)}`)
          }
          return value
        },
      },
      default: 'fallback',
    })

    const resolved = await subject.get()

    expect(resolved).toMatchObject({ reason: 'validation_error', value: 'fallback' })
    expect((resolved.exception as Error).message).toBe(`Unexpected value ${TEXT}`)
    expect(exceptionText()).not.toContain(TEXT)
    expect(recorded('value')).toBe('"fallback"')
  })

  it('scrubs the value of a variable whose name matches a pattern', async () => {
    configureVariables(false)
    const resolved = await defineVar('db_password', { default: TEXT }).get()

    expect(resolved.value).toBe(TEXT)
    expect(recorded('value')).toBe('[Scrubbed: the variable name matches a scrubbing pattern]')
  })

  it('scrubs a value composed from a variable whose name matches a pattern', async () => {
    configureVariables({ config: provided({ url: JSON.stringify('db://app:@{db_password}@@host') }) })
    defineVar('db_password', { default: TEXT })

    await defineVar('url', { default: '' }).get()

    expect(recorded('value')).toBe('[Scrubbed: composed from a scrubbed variable value]')
  })

  it('records a generic error when the variable name matches a pattern', async () => {
    configureVariables({ config: provided({ db_password: JSON.stringify(TEXT) }) })
    const codec = {
      parse(value: unknown): string {
        throw new TypeError(`Unexpected value ${String(value)}`)
      },
    }

    await defineVar('db_password', { codec, default: '' }).get()

    expect(exceptionText()).not.toContain(TEXT)
  })

  it('records a generic error when scrubbing redacts the rejected value', async () => {
    configureVariables({ config: provided({ settings: JSON.stringify({ password: TEXT }) }) })
    const settings = defineVar<object>('settings', {
      codec: {
        parse(value) {
          throw new TypeError(`Unexpected value ${JSON.stringify((value as { password: string }).password)}`)
        },
      },
      default: {},
    })

    await settings.get()

    expect(exceptionText()).not.toContain(TEXT)
  })

  it.each([{}, false] as const)('reports a value that is not JSON with scrubbing %j', async (scrubbing) => {
    configureLogfireApi({ scrubbing })
    configureVariables({ config: provided({ settings: TEXT }) })

    await defineVar('settings', { default: 'fallback' }).get()

    expect((spanMock.recordException.mock.calls[0]?.[0] as Error).message).toBe('Variable value is not valid JSON')
  })

  it('records a generic error when a function of a scrubbed variable throws', async () => {
    const message = 'Variable resolution failed (RangeError). Details withheld because scrubbing redacts the value'
    const fail = (): string => {
      throw new RangeError(`Rejected ${TEXT}`)
    }
    configureVariables({ config: provided({ url: JSON.stringify('db://@{db_password}@') }) })
    const password = defineVar<string>('db_password', { codec: { parse: String }, default: fail })
    const url = defineVar('url', { default: '' })

    await password.get()
    await password.override(fail, async () => await password.get())
    await password.override(fail, async () => await url.get())

    expect(spanMock.recordException.mock.calls.map(([error]) => (error as Error).message)).toEqual([message, message, message])
  })

  it('names an application error in warnings', async () => {
    configureVariables({ config: provided({ endpoint: JSON.stringify('bad') }) })
    const endpoint = defineVar<string>('endpoint', {
      codec: {
        parse() {
          throw Object.assign(new TypeError(`Invalid ${TEXT}`), { input: TEXT })
        },
      },
      default: () => {
        throw Object.assign(new RangeError(`Invalid ${TEXT}`), { input: TEXT })
      },
    })

    await endpoint.get()

    expect(warn.mock.calls).toEqual([
      ["Variable 'endpoint' value failed validation; falling back to code default: TypeError"],
      ["Variable 'endpoint' could not be resolved and its code default raised; returning undefined: RangeError"],
    ])
  })

  it('records composed values when nothing they use is scrubbed', async () => {
    configureVariables({ config: provided({ subject: JSON.stringify('Hello @{brand.name}@') }) })
    defineVar('brand', { default: { name: 'Logfire' } })

    await defineVar('subject', { default: 'fallback' }).get()

    expect(recorded('value')).toBe('"Hello Logfire"')
  })

  it('records composed values when the application turned scrubbing off', async () => {
    configureLogfireApi({ scrubbing: false })
    configureVariables({ config: provided({ subject: JSON.stringify('@{smtp.password}@') }) })
    defineVar('smtp', { default: { password: TEXT } })

    await defineVar('subject', { default: 'fallback' }).get()

    expect(recorded('value')).toBe(JSON.stringify(TEXT))
  })
})
