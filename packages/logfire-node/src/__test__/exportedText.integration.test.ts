import { trace } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { configureLogfireApi, PendingSpanProcessor } from 'logfire'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import { RECORDED_VALUES, SENSITIVE_RECORDINGS } from '../../../logfire-api/src/__test__/sensitiveRecordings'
import * as logfire from '../index'
import { LogfireConsoleSpanExporter } from '../LogfireConsoleSpanExporter'
import { LogfireSpanProcessor } from '../traceExporter'

const exporter = new InMemorySpanExporter()

function payload({ attributes, events, links, name, status }: ReadableSpan) {
  return { attributes, events: events.map((event) => ({ attributes: event.attributes, name: event.name })), links, name, status }
}

describe('recorded text in Node.js', () => {
  const printed: unknown[] = []

  beforeEach(() => {
    for (const method of ['log', 'info', 'debug', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        printed.push(args)
      })
    }
    const primary = new LogfireSpanProcessor(new SimpleSpanProcessor(exporter), new SimpleSpanProcessor(new LogfireConsoleSpanExporter()))
    trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [primary, new PendingSpanProcessor(primary)] }))
    configureLogfireApi({ errorFingerprinting: true, otelScope: 'logfire', scrubbing: {} })
  })

  afterEach(() => {
    trace.disable()
    vi.restoreAllMocks()
  })

  test.each(SENSITIVE_RECORDINGS.map((recording) => [recording.name, recording] as const))('%s', (_name, recording) => {
    const [first, second] = RECORDED_VALUES.map((value) => {
      exporter.reset()
      printed.length = 0
      recording.record(logfire, value)
      const spans = exporter.getFinishedSpans().map(payload)

      expect(spans).toHaveLength(1)
      expect(printed.length).toBeGreaterThan(0)
      expect(JSON.stringify([spans, printed])).not.toContain(value)
      return spans
    })
    expect(first).toEqual(second)
  })
})
