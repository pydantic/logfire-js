import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { diag } from '@opentelemetry/api'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { configure, shutdown } from '../index'
import type { LoopbackCollector } from './loopbackCollector'
import { clearTelemetryEnv, startCollector } from './loopbackCollector'

const UNDICI = '@opentelemetry/instrumentation-undici'
const MYSQL2 = '@opentelemetry/instrumentation-mysql2'

describe('instrumentation instances passed to configure()', () => {
  let target: LoopbackCollector

  beforeEach(async () => {
    clearTelemetryEnv()
    target = await startCollector()
  })

  afterEach(async () => {
    await shutdown()
    await target.close()
  })

  it('are the only ones for their package, so their hooks decide', async () => {
    const names: string[] = []
    const processor: SpanProcessor = {
      forceFlush: async () => Promise.resolve(),
      onEnd: (span) => {
        names.push(span.name)
      },
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    const own = getNodeAutoInstrumentations({ [UNDICI]: { ignoreRequestHook: () => true } }).filter(
      ({ instrumentationName }) => instrumentationName === UNDICI
    )
    configure({
      additionalSpanProcessors: [processor],
      advanced: { processHooks: false },
      instrumentations: own,
      metrics: false,
      sendToLogfire: false,
    })
    await fetch(`${target.url}/reset?token=abc`)

    expect(target.requests).toHaveLength(1)
    expect(names).toEqual([])
    expect(target.requests[0]?.headers['traceparent']).toBeUndefined()
  })

  it.each([
    [undefined, true],
    [false, false],
  ])('keep SQL masking on for a mysql2 instance with maskStatement %s', (maskStatement, expected) => {
    const own = getNodeAutoInstrumentations(maskStatement === undefined ? {} : { [MYSQL2]: { maskStatement } }).filter(
      ({ instrumentationName }) => instrumentationName === MYSQL2
    )
    configure({ advanced: { processHooks: false }, instrumentations: own, metrics: false, sendToLogfire: false })

    expect(own.map((instrumentation) => instrumentation.getConfig())).toMatchObject([{ maskStatement: expected }])
  })

  it.each([
    [{ ignoreRequestHook: () => false }, 1],
    [{ enabled: false }, 0],
  ])('are reported when they replace the automatic configuration %o', (automatic, warnings) => {
    const warn = vi.spyOn(diag, 'warn')
    const own = getNodeAutoInstrumentations().filter(({ instrumentationName }) => instrumentationName === UNDICI)
    configure({
      advanced: { processHooks: false },
      instrumentations: own,
      metrics: false,
      nodeAutoInstrumentations: { [UNDICI]: automatic },
      sendToLogfire: false,
    })

    expect(warn.mock.calls.filter(([message]) => message.includes(UNDICI))).toHaveLength(warnings)
    warn.mockRestore()
  })

  it('are accepted without an error for a package outside the automatic set', () => {
    const error = vi.spyOn(diag, 'error')
    const [own] = getNodeAutoInstrumentations().filter(({ instrumentationName }) => instrumentationName === UNDICI)
    Object.defineProperty(own, 'instrumentationName', { value: '@opentelemetry/instrumentation-sequelize' })
    configure({
      advanced: { processHooks: false },
      instrumentations: own === undefined ? [] : [own],
      metrics: false,
      sendToLogfire: false,
    })

    expect(error.mock.calls.filter(([message]) => message.includes('sequelize'))).toEqual([])
    error.mockRestore()
  })

  it('can contain several instances for one package', () => {
    const instances = [...getNodeAutoInstrumentations(), ...getNodeAutoInstrumentations()].filter(
      ({ instrumentationName }) => instrumentationName === UNDICI
    )
    expect(instances).toHaveLength(2)

    expect(() => {
      configure({ advanced: { processHooks: false }, instrumentations: instances, metrics: false, sendToLogfire: false })
    }).not.toThrow()
  })
})
