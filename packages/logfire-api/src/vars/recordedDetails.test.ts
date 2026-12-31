import { trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, BasicTracerProvider } from '@opentelemetry/sdk-trace-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { configureVariables, defineVar, variablesClear } from './index'
import type { VariableCodec } from './index'

const text: VariableCodec<string> = { parse: (value) => value as string }
const SECRET = 'Tr0ub4dor'

// No runtime package, so nothing scrubs the span on export.
describe('details of a resolution span without an export pass', () => {
  const exporter = new InMemorySpanExporter()

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }))
    exporter.reset()
    variablesClear()
    configureVariables(false)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    trace.disable()
    variablesClear()
    configureVariables(false)
  })

  const resolutionSpan = () => {
    const span = exporter.getFinishedSpans()[0]
    return { attributes: span?.attributes, events: span?.events.map((event) => event.attributes), status: span?.status.code }
  }

  const provide = (name: string, aliases: string[], labels: Record<string, number> = { prod: 1 }): void => {
    configureVariables({
      config: {
        variables: {
          [name]: {
            aliases,
            labels: { prod: { serialized_value: JSON.stringify(SECRET), version: 1 } },
            name,
            overrides: [],
            rollout: { labels },
          },
        },
      },
      instrument: true,
    })
  }

  it('scrubs the exception and keeps the status of the span', async () => {
    configureVariables({ config: { variables: {} }, instrument: true })
    await defineVar('site', {
      codec: text,
      default: () => {
        throw new Error(`password=${SECRET}`)
      },
    }).get()

    const span = resolutionSpan()
    expect(span.events).toHaveLength(1)
    expect(JSON.stringify(span)).not.toContain(SECRET)
    expect(span.status).toBe(0)
  })

  it('scrubs the value and records an ordinary value unchanged', async () => {
    configureVariables({ config: { variables: {} }, instrument: true })
    await defineVar('site', { default: `password=${SECRET}` }).get()
    expect(JSON.stringify(resolutionSpan())).not.toContain(SECRET)

    exporter.reset()
    await defineVar('plain', { default: 'Hello' }).get()
    expect(resolutionSpan().attributes).toMatchObject({ name: 'plain', reason: 'code_default', value: '"Hello"' })
  })

  it.each([
    ['prod_password', ['mailer']],
    ['mailer', ['prod_password']],
  ])('withholds the value of %s with the alias %s', async (name, aliases) => {
    provide(name, aliases)
    expect((await defineVar('mailer', { default: '' }).get()).value).toBe(SECRET)
    expect((await defineVar('page', { default: 'x @{mailer}@' }).get()).value).toBe(`x ${SECRET}`)

    const spans = JSON.stringify(exporter.getFinishedSpans().map((span) => span.attributes))
    expect(spans).toContain('Resolve variable page')
    expect(spans).not.toContain(SECRET)
  })

  it('withholds a code default behind an alias of a sensitive name', async () => {
    provide('prod_password', ['mailer'], {})
    expect((await defineVar('mailer', { default: SECRET }).get()).value).toBe(SECRET)

    expect(JSON.stringify(resolutionSpan())).not.toContain(SECRET)
  })

  it('matches a condition on a reserved attribute name', async () => {
    configureVariables({
      config: {
        variables: {
          site: {
            labels: { prod: { serialized_value: '"matched"', version: 1 } },
            name: 'site',
            overrides: [
              { conditions: [{ attribute: 'logfire.span_type', kind: 'value-equals', value: 'log' }], rollout: { labels: { prod: 1 } } },
            ],
            rollout: { labels: {} },
          },
        },
      },
      instrument: false,
    })

    expect((await defineVar('site', { default: 'default' }).get({ attributes: { 'logfire.span_type': 'log' } })).value).toBe('matched')
  })

  it('records an ordinary value under its alias', async () => {
    provide('brand', ['mailer'])
    await defineVar('mailer', { default: '' }).get()

    expect(resolutionSpan().attributes).toMatchObject({ value: JSON.stringify(SECRET) })
  })

  it.each([
    ['text', `{"password":"${SECRET}"}`],
    ['null', null],
    ['bytes', Buffer.from(SECRET)],
  ])('accepts %s as attributes without splitting it', async (_name, attributes) => {
    configureVariables({ config: { variables: {} }, instrument: true })
    const resolved = await defineVar('site', { default: 'Hello' }).get({ attributes: attributes as unknown as Record<string, unknown> })

    expect(resolved.value).toBe('Hello')
    expect(resolutionSpan().attributes?.['attributes'] ?? '{}').not.toContain('"0":')
    expect(JSON.stringify(resolutionSpan())).not.toContain(SECRET)
  })
})
