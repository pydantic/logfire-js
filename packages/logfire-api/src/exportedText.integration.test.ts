import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'

import { trace as TraceAPI } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterEach, beforeEach, describe, expect, test } from 'vite-plus/test'

import { RECORDED_VALUES, SENSITIVE_RECORDINGS } from './__test__/sensitiveRecordings'
import * as logfire from './index'

const exporter = new InMemorySpanExporter()

/** Everything a span carries to an exporter, without its ids and times. */
function payload({ attributes, events, links, name, status }: ReadableSpan) {
  return { attributes, events: events.map((event) => ({ attributes: event.attributes, name: event.name })), links, name, status }
}

function exported(run: () => void) {
  exporter.reset()
  run()
  return exporter.getFinishedSpans().map(payload)
}

// No runtime package here: with a tracer provider of the application, only the core package scrubs.
describe('recorded text without a runtime package', () => {
  beforeEach(() => {
    TraceAPI.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }))
    logfire.configureLogfireApi({ errorFingerprinting: true, otelScope: 'logfire', scrubbing: {} })
  })

  afterEach(() => {
    TraceAPI.disable()
  })

  test.each(SENSITIVE_RECORDINGS.filter((recording) => recording.needsExportPass !== true))('$name', ({ record }) => {
    const [first, second] = RECORDED_VALUES.map((value) => {
      const spans = exported(() => {
        record(logfire, value)
      })
      expect(spans).toHaveLength(1)
      expect(JSON.stringify(spans)).not.toContain(value)
      return spans
    })
    // Equal payloads also rule out derived copies, such as a fingerprint or one attribute per character.
    expect(first).toEqual(second)
  })
})
