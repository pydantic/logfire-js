import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { trace } from '@opentelemetry/api'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

import type { LogfireConfigOptions, TailSamplingSpanInfo } from '../index'
import { configure, configureLogfireApi, forceFlush, shutdown } from '../index'
import type { LoopbackCollector } from './loopbackCollector'
import { clearTelemetryEnv, startCollector } from './loopbackCollector'

describe('preparing spans for export', () => {
  let collector: LoopbackCollector

  beforeEach(async () => {
    clearTelemetryEnv()
    collector = await startCollector()
  })

  afterEach(async () => {
    await shutdown()
    clearTelemetryEnv()
    configureLogfireApi({ scrubbing: {} })
    await collector.close()
  })

  function start(options: LogfireConfigOptions = {}): void {
    configure({
      advanced: { baseUrl: collector.url, processHooks: false },
      metrics: false,
      serviceName: 'itest',
      token: 'token',
      ...options,
    })
  }

  function recordingProcessor() {
    const attributes: Record<string, unknown>[] = []
    const processor: SpanProcessor = {
      forceFlush: async () => Promise.resolve(),
      onEnd: (span) => {
        attributes.push({ ...span.attributes })
      },
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    return { attributes, processor }
  }

  it.each(['OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT', 'OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT'])(
    'checks whole values before %s cuts them',
    async (name) => {
      process.env[name] = '12'
      const recorded = recordingProcessor()
      start({ additionalSpanProcessors: [recorded.processor], scrubbing: {} })
      const span = trace.getTracer('app').startSpan('job', {
        attributes: { list: ['abcdefghijklmnop', 'short'], long: 'abcdefghijklmnop', note: 'hunter2-value is the password' },
      })
      span.addEvent('step', { note: 'hunter2-value is the password', text: 'abcdefghijklmnop' })
      span.end()
      await forceFlush()

      expect(recorded.attributes[0]).toMatchObject({ list: ['abcdefghijkl', 'short'], long: 'abcdefghijkl', note: '[Scrubbed du' })
      expect(collector.received('/v1/traces', 'abcdefghijkl')).toBe(true)
      expect(collector.received('/v1/traces', 'abcdefghijklm')).toBe(false)
      expect(collector.received('/v1/traces', 'hunter2')).toBe(false)
    }
  )

  it.each([
    ['without', undefined],
    // Decides at the end of the root span, so the child has reached the other processors before that.
    ['with', { tail: ({ event, span }: TailSamplingSpanInfo) => (event === 'end' && span.parentSpanContext === undefined ? 1 : 0) }],
  ])('gives additional span processors scrubbed spans %s tail sampling', async (_name, sampling) => {
    const values: unknown[] = []
    const recorded = recordingProcessor()
    start({
      additionalSpanProcessors: [recorded.processor],
      scrubbing: {
        callback: (match) => {
          values.push(match.value)
          return null
        },
      },
      ...(sampling === undefined ? {} : { sampling }),
    })
    const tracer = trace.getTracer('app')
    tracer.startActiveSpan('root', (root) => {
      tracer.startSpan('child').setAttribute('password', 'hunter2').end()
      root.end()
    })
    await forceFlush()

    expect(recorded.attributes.map((attributes) => attributes['password'])).toEqual(["[Scrubbed due to 'password']", undefined])
    expect(values).toEqual(['hunter2'])
    expect(collector.received('/v1/traces', 'hunter2')).toBe(false)
  })

  it('shows the tail sampling callback the recorded values', () => {
    const seen: unknown[] = []
    start({
      additionalSpanProcessors: [recordingProcessor().processor],
      sampling: {
        tail: ({ event, span }) => {
          if (event === 'end') {
            seen.push(span.attributes['password'])
          }
          return 0
        },
      },
      scrubbing: {},
    })
    trace.getTracer('app').startSpan('job').setAttribute('password', 'hunter2').end()

    expect(seen).toEqual(['hunter2'])
  })
})
