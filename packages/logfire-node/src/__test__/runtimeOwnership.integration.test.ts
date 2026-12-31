// Runs the real NodeSDK against loopback servers: what one configure() call started must not outlive the next one.
import type { Instrumentation } from '@opentelemetry/instrumentation'
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { context, createNoopMeter, metrics, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { logs } from '@opentelemetry/api-logs'
import { suppressTracing } from '@opentelemetry/core'
import { getEvalsSpanProcessor } from 'logfire/evals'
import { defineVar, variablesClear } from 'logfire/vars'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { configure, forceFlush, info, shutdown } from '../index'
import type { LoopbackCollector } from './loopbackCollector'
import { clearTelemetryEnv, startCollector } from './loopbackCollector'

function lifecycleProcessor() {
  const ended: string[] = []
  const state = { shutdowns: 0 }
  const processor: SpanProcessor = {
    forceFlush: async () => Promise.resolve(),
    onEnd: (span) => {
      ended.push(span.name)
    },
    onStart: () => undefined,
    shutdown: async () => {
      state.shutdowns++
      return Promise.resolve()
    },
  }
  return { ended, processor, state }
}

function fakeInstrumentation() {
  const state = { enabled: true }
  const instrumentation = {
    disable: () => {
      state.enabled = false
    },
    enable: () => {
      state.enabled = true
    },
    getConfig: () => ({ enabled: true }),
    instrumentationName: 'fake-instrumentation',
    instrumentationVersion: '0.0.0',
    setConfig: () => undefined,
    setMeterProvider: () => undefined,
    setTracerProvider: () => undefined,
  } as unknown as Instrumentation
  return { instrumentation, state }
}

// Nothing in these tests may keep the default hooks: the test runner owns the process.
const common = { advanced: { processHooks: false }, serviceName: 'ownership-itest' }
const local = { ...common, metrics: false as const, sendToLogfire: false }

function sendingTo(collector: LoopbackCollector) {
  return { ...common, advanced: { baseUrl: collector.url, processHooks: false }, token: 'first-token' }
}

describe('ownership of a configuration', () => {
  let first: LoopbackCollector
  let second: LoopbackCollector

  beforeEach(async () => {
    clearTelemetryEnv()
    first = await startCollector()
    second = await startCollector()
  })

  afterEach(async () => {
    await shutdown().catch(() => undefined)
    propagation.disable()
    variablesClear()
    await first.close()
    await second.close()
  })

  it('uploads nothing that handles from the replaced configuration record', async () => {
    const old = lifecycleProcessor()
    configure({ ...sendingTo(first), additionalSpanProcessors: [old.processor] })
    const tracer = trace.getTracer('app')
    const logger = logs.getLogger('app')
    const counter = metrics.getMeter('app').createCounter('app.jobs')
    tracer.startSpan('queued span').end()
    logger.emit({ body: 'queued log' })
    counter.add(1, { when: 'queued-point' })
    const open = tracer.startSpan('open span')
    const release = first.hold()

    configure(local)
    await vi.waitFor(() => {
      expect(first.received('/v1/metrics', 'queued-point')).toBe(true)
    })
    tracer.startSpan('late span').end()
    logger.emit({ body: 'late log' })
    counter.add(1, { when: 'late-point' })
    open.setAttribute('app.note', 'late-attribute')
    open.end()
    release()
    await vi.waitFor(() => {
      expect(old.state.shutdowns).toBe(1)
    })
    await delay(200)

    expect(first.received('/v1/traces', 'queued span')).toBe(true)
    expect(first.received('/v1/logs', 'queued log')).toBe(true)
    const uploaded = first.requests.map((request) => request.body).join('\n')
    expect(['late span', 'late log', 'late-point', 'late-attribute'].filter((text) => uploaded.includes(text))).toEqual([])
    expect(old.ended).toEqual(['queued span'])
  })

  it('reports no measurement made after configure() returned', async () => {
    configure(sendingTo(first))
    const meter = metrics.getMeter('app')
    const sum = meter.createCounter('app.sum')
    const level = meter.createUpDownCounter('app.level')
    const size = meter.createHistogram('app.size')
    const gauge = meter.createGauge('app.gauge')
    // The last collection waits for it before it reads the other instruments.
    meter.createObservableGauge('app.slow').addCallback(async (result) => {
      await delay(200)
      result.observe(1, { when: 'observed-point' })
    })
    const measure = (when: string) => {
      sum.add(1, { when })
      level.add(1, { when })
      size.record(1, { when })
      gauge.record(1, { when })
      metrics.getMeter('app').createCounter('app.sum').add(1, { when })
    }
    measure('early-point')

    configure(local)
    measure('late-point')
    meter.createCounter('app.new').add(1, { when: 'late-point' })
    await Promise.resolve()
    measure('late-point')
    await delay(50)
    measure('late-point')
    await vi.waitFor(() => {
      expect(first.received('/v1/metrics', 'observed-point')).toBe(true)
    })

    expect(first.received('/v1/metrics', 'early-point')).toBe(true)
    expect(first.received('/v1/metrics', 'late-point')).toBe(false)
  })

  it('reports measurements of the current configuration after a replacement', async () => {
    configure(sendingTo(first))
    configure(sendingTo(second))
    metrics.getMeter('app').createCounter('app.jobs').add(2, { when: 'current-point' })
    await forceFlush()

    expect(second.received('/v1/metrics', 'current-point')).toBe(true)
  })

  it.each([{ flush: true }, { flush: false }])('reports no measurement made after the flush of shutdown(%j)', async (options) => {
    const old = lifecycleProcessor()
    configure({ ...sendingTo(first), additionalSpanProcessors: [old.processor] })
    const counter = metrics.getMeter('app').createCounter('app.jobs')
    counter.add(1, { when: 'early-point' })
    old.processor.shutdown = async () => {
      counter.add(1, { when: 'late-point' })
      return Promise.resolve()
    }
    await shutdown(options)

    expect(first.received('/v1/metrics', 'early-point')).toBe(true)
    expect(first.received('/v1/metrics', 'late-point')).toBe(false)
  })

  it('leaves the no-op meter alone that a meter provider returns after its shutdown', async () => {
    const noop = createNoopMeter()
    const counter = noop.createCounter('any')
    configure(sendingTo(first))
    const provider = metrics.getMeterProvider() as unknown as { shutdown: () => Promise<void> } & typeof metrics
    await provider.shutdown()

    expect(provider.getMeter('app')).toBe(noop)
    provider.getMeter('app').createCounter('app.jobs').add(1)
    expect([Object.keys(noop), Object.keys(counter)]).toEqual([[], []])
  })

  it('leaves a meter provider that the application registered alone', () => {
    const getMeter = vi.fn<typeof metrics.getMeter>(() => createNoopMeter())
    const own = { getMeter }
    metrics.setGlobalMeterProvider(own)
    configure(local)

    expect(own.getMeter).toBe(getMeter)
  })

  it('sends the last data of a replaced configuration with the credentials it already had', async () => {
    let account = 'acme'
    const token = async () => Promise.resolve(`${account}-token`)
    configure({ ...sendingTo(first), token })
    info('first batch')
    await forceFlush()
    info('last batch')

    account = 'globex'
    configure({ ...sendingTo(second), token })
    await vi.waitFor(() => {
      expect(first.received('/v1/traces', 'last batch')).toBe(true)
    })
    info('new account')
    await forceFlush()
    await delay(200)

    expect(new Set(first.requests.map((request) => request.headers.authorization))).toEqual(new Set(['acme-token']))
    expect(new Set(second.requests.map((request) => request.headers.authorization))).toEqual(new Set(['globex-token']))
  })

  it('does not ask the token provider for a replaced configuration that never sent anything', async () => {
    const old = lifecycleProcessor()
    const token = vi.fn<() => string>(() => 'globex-token')
    configure({ ...sendingTo(first), additionalSpanProcessors: [old.processor], token })
    info('never sent')

    configure(local)
    await vi.waitFor(() => {
      expect(old.state.shutdowns).toBe(1)
    })
    await delay(200)

    expect(token).not.toHaveBeenCalled()
    expect(first.requests).toEqual([])
  })

  it.each(['before', 'after'])(
    'retries with the earlier credentials when the account changes %s configure() after shutdown() timed out',
    async (when) => {
      let account = 'acme'
      const token = async () => Promise.resolve(`${account}-token`)
      configure({ ...sendingTo(first), metrics: false, token })
      first.refuse()
      info('refused batch')
      await expect(shutdown({ timeoutMillis: 200 })).rejects.toThrow('shutdown failed')
      const attempts = first.requests.length

      account = 'globex'
      if (when === 'after') {
        configure({ ...sendingTo(second), metrics: false, token })
      }
      await vi.waitFor(
        () => {
          expect(first.requests.length).toBeGreaterThan(attempts)
        },
        { timeout: 4000 }
      )

      expect(new Set(first.requests.map((request) => request.headers.authorization))).toEqual(new Set(['acme-token']))
    }
  )

  it('still asks the token provider while shutdown() sends the last data', async () => {
    let issued = 0
    const token = () => `token-${String(++issued)}`
    configure({ ...sendingTo(first), metrics: false, token })
    info('first batch')
    await forceFlush()
    info('last batch')
    await shutdown()

    expect(first.requests.map((request) => request.headers.authorization)).toEqual(['token-1', 'token-2'])
  })

  it('does not trace the export work of a replaced configuration', async () => {
    const old = lifecycleProcessor()
    const login = await startCollector()
    const token = async () => {
      await fetch(`${login.url}/oauth/token`)
      return 'token'
    }
    try {
      configure({ ...sendingTo(first), additionalSpanProcessors: [old.processor], token })
      info('queued')
      const current = lifecycleProcessor()
      configure({ ...local, additionalSpanProcessors: [current.processor] })
      await vi.waitFor(() => {
        expect(old.state.shutdowns).toBe(1)
      })
      await delay(200)

      expect(current.ended).toEqual([])
    } finally {
      await login.close()
    }
  })

  it('keeps tracing suppression while shutdown() flushes', async () => {
    configure(sendingTo(first))
    info('queued')
    const release = first.hold()

    const done = shutdown()
    await vi.waitFor(() => {
      expect(first.received('/v1/traces', 'queued')).toBe(true)
    })
    context.with(suppressTracing(context.active()), () => {
      info('muted')
    })
    info('drained')
    release()
    await done

    expect(first.received('/v1/traces', 'drained')).toBe(true)
    expect(first.received('/v1/traces', 'muted')).toBe(false)
  })

  it('gives no more spans to any processor once shutdown() has finished', async () => {
    const recorded = lifecycleProcessor()
    configure({ ...local, additionalSpanProcessors: [recorded.processor] })
    const tracer = trace.getTracer('app')
    info('before')
    await shutdown()
    tracer.startSpan('after').end()

    expect(recorded.ended.filter((name) => name === 'after')).toEqual([])
  })

  it.each([{ flush: true }, { flush: false }])('keeps the variables of a configuration made during shutdown(%j)', async (options) => {
    configure(sendingTo(first))
    info('queued')
    const release = first.hold()
    const done = shutdown(options)
    const recorded = lifecycleProcessor()

    configure({
      ...local,
      additionalSpanProcessors: [recorded.processor],
      variables: {
        config: {
          variables: {
            limit: {
              labels: { on: { serialized_value: '5', version: 1 } },
              name: 'limit',
              overrides: [],
              rollout: { labels: { on: 1 } },
            },
          },
        },
        instrument: false,
      },
    })
    release()
    await done

    expect(await defineVar('limit', { default: 1 }).get()).toMatchObject({ value: 5 })
    expect(recorded.ended).toEqual([])
  })

  it('keeps an instrumentation that a configuration made during shutdown() reuses enabled', async () => {
    const reused = fakeInstrumentation()
    configure({ ...sendingTo(first), instrumentations: [reused.instrumentation] })
    info('queued')
    const release = first.hold()
    const done = shutdown()
    configure({ ...local, instrumentations: [reused.instrumentation] })
    release()
    await done

    expect(reused.state.enabled).toBe(true)
  })

  it('does not shut down span processors that the next configuration also uses', async () => {
    const reused = lifecycleProcessor()
    const old = lifecycleProcessor()
    const evals = getEvalsSpanProcessor()
    configure({ ...local, additionalSpanProcessors: [reused.processor, old.processor] })
    configure({ ...local, additionalSpanProcessors: [reused.processor] })
    evals.openBucket('running case')
    await evals.runWithBucket('running case', () => {
      info('inside the case')
    })
    await vi.waitFor(() => {
      expect(old.state.shutdowns).toBe(1)
    })

    expect(reused.state.shutdowns).toBe(0)
    expect(evals.drainBucket('running case').map((span) => span.name)).toEqual(['inside the case'])
  })

  it('ignores incoming context with distributedTracing off when the application registered a propagator first', async () => {
    const key = Symbol('incoming')
    const own = {
      extract: (current: typeof ROOT_CONTEXT) => current.setValue(key, true),
      fields: () => ['x-own'],
      inject: (_current: unknown, carrier: unknown) => {
        ;(carrier as Record<string, string>)['x-own'] = 'yes'
      },
    }
    propagation.setGlobalPropagator(own)
    configure({ ...local, distributedTracing: false })

    const outgoing = {}
    propagation.inject(ROOT_CONTEXT, outgoing)
    expect(outgoing).toEqual({ 'x-own': 'yes' })
    expect(propagation.extract(ROOT_CONTEXT, {}).getValue(key)).toBeUndefined()

    await shutdown()
    expect(propagation.extract(ROOT_CONTEXT, {}).getValue(key)).toBe(true)
    propagation.disable()
  })

  it('calls onEnding of additional span processors, but not for a replaced configuration', async () => {
    const seen: string[] = []
    const { processor } = lifecycleProcessor()
    processor.onEnding = (span) => {
      seen.push(span.name)
      span.setAttribute('customer', '[redacted]')
    }
    configure({ ...sendingTo(first), additionalSpanProcessors: [processor] })
    trace
      .getTracer('app')
      .startSpan('current', { attributes: { customer: 'ACME-4711' } })
      .end()
    const late = trace.getTracer('app').startSpan('late')
    await forceFlush()
    configure(local)
    late.end()

    expect(seen).toEqual(['current'])
    expect(first.received('/v1/traces', '[redacted]')).toBe(true)
  })

  it('does not trace what an additional span processor requests while shutdown() flushes', async () => {
    const { ended, processor } = lifecycleProcessor()
    processor.forceFlush = async () => {
      await fetch(`${first.url}/own-upload`)
    }
    configure({ ...local, additionalSpanProcessors: [processor] })
    await shutdown()

    expect(first.requests.map(({ headers, path }) => [path, headers['traceparent']])).toEqual([['/own-upload', undefined]])
    expect(ended).toEqual([])
  })

  it('exports a span that an additional span processor records while shutdown() flushes', async () => {
    const { processor } = lifecycleProcessor()
    processor.forceFlush = async () => {
      info('summary of the processor')
      return Promise.resolve()
    }
    configure({ ...sendingTo(first), additionalSpanProcessors: [processor] })
    await shutdown()

    expect(first.received('/v1/traces', 'summary of the processor')).toBe(true)
  })

  it('shuts down a reused span processor when the next configuration is disabled', async () => {
    const { processor, state } = lifecycleProcessor()
    configure({ ...local, additionalSpanProcessors: [processor] })
    process.env['OTEL_SDK_DISABLED'] = 'true'
    configure({ ...local, additionalSpanProcessors: [processor] })

    await vi.waitFor(() => {
      expect(state.shutdowns).toBe(1)
    })
  })

  it('does not shut down a span processor that a later configuration took back into use', async () => {
    const { processor, state } = lifecycleProcessor()
    configure({ ...local, additionalSpanProcessors: [processor] })
    configure(local)
    configure({ ...local, additionalSpanProcessors: [processor] })
    await delay(100)
    expect(state.shutdowns).toBe(0)

    await shutdown()
    expect(state.shutdowns).toBe(1)
  })

  it.each(['instrumentation', 'metric reader'])(
    'shuts down a reused span processor when the next configuration has a broken %s',
    async (part) => {
      const { processor, state } = lifecycleProcessor()
      configure({ ...local, additionalSpanProcessors: [processor] })
      const fail = () => {
        throw new Error('cannot start')
      }
      const { instrumentation } = fakeInstrumentation()
      instrumentation.setTracerProvider = fail
      const broken =
        part === 'instrumentation'
          ? { instrumentations: [instrumentation] }
          : { metrics: { additionalReaders: { [Symbol.iterator]: fail } as never } }
      expect(() => {
        configure({ ...local, additionalSpanProcessors: [processor], ...broken })
      }).toThrow('cannot start')

      await vi.waitFor(() => {
        expect(state.shutdowns).toBeGreaterThan(0)
      })
    }
  )

  it('keeps the propagator of the application when OTEL_SDK_DISABLED is set', () => {
    process.env['OTEL_SDK_DISABLED'] = 'true'
    propagation.setGlobalPropagator({
      extract: (current) => current,
      fields: () => ['x-own'],
      inject: (_current, carrier) => {
        ;(carrier as Record<string, string>)['x-own'] = 'yes'
      },
    })
    configure({ ...local, distributedTracing: false })
    const outgoing = {}
    propagation.inject(ROOT_CONTEXT, outgoing)

    expect(outgoing).toEqual({ 'x-own': 'yes' })
  })

  it('fetches variables from the resolved host when variables.baseUrl is blank', async () => {
    configure({ ...local, advanced: { baseUrl: first.url, processHooks: false }, variables: { apiKey: 'test-key', baseUrl: ' ' } })

    await vi.waitFor(() => {
      expect(first.requests.some(({ path }) => path === '/v1/variable-updates/')).toBe(true)
    })
  })
})
