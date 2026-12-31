import { ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { BasicTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { inspect } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { LogfireConsoleSpanExporter } from '../LogfireConsoleSpanExporter'

describe('console output', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function printed(attributes: Record<string, string[] | string>, carrier: Record<string, string> = {}) {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const dir = vi.spyOn(console, 'dir').mockImplementation(() => undefined)
    const parent = new W3CTraceContextPropagator().extract(ROOT_CONTEXT, carrier, {
      get: (from: Record<string, string>, key) => from[key],
      keys: (from: Record<string, string>) => Object.keys(from),
    })
    const linked = trace.getSpanContext(parent)
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(new LogfireConsoleSpanExporter())] })
    provider
      .getTracer('test')
      .startSpan('job', { attributes, links: linked === undefined ? [] : [{ context: linked }] }, parent)
      .end()
    return dir.mock.calls
  }

  it('leaves out the trace state of the span, its parent and its links', () => {
    const calls = printed({}, { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`, tracestate: 'vendor=customer-4711' })
    const output = calls.map(([value]) => inspect(value, { depth: 10 })).join('\n')

    expect(output).toContain('b'.repeat(16))
    expect(output).not.toContain('customer-4711')
  })

  it('prints one entry per line', () => {
    const calls = printed({ names: Array.from({ length: 8 }, () => 'name') })

    expect(calls.map(([, options]) => options)).toEqual([{ compact: false }, { compact: false }])
  })
})
