import { BasicTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import * as logfire from 'logfire'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import { RECORDED_VALUES, SENSITIVE_RECORDINGS } from '../../logfire-api/src/__test__/sensitiveRecordings'
import type { IExportTraceServiceRequest } from './OtlpTransformerTypes'
import { TailWorkerExporter } from './TailWorkerExporter'

describe('recorded text in a Worker', () => {
  const { tracer } = logfire.logfireApiConfig

  beforeEach(() => {
    logfire.configureLogfireApi({ errorFingerprinting: true, scrubbing: {} })
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(new TailWorkerExporter())] })
    logfire.logfireApiConfig.tracer = provider.getTracer('logfire')
  })

  afterEach(() => {
    logfire.logfireApiConfig.tracer = tracer
    vi.restoreAllMocks()
  })

  test.each(SENSITIVE_RECORDINGS.map((recording) => [recording.name, recording] as const))('%s', (_name, recording) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const [first, second] = RECORDED_VALUES.map((value) => {
      log.mockClear()
      recording.record(logfire, value)

      expect(log).toHaveBeenCalledTimes(1)
      const message = log.mock.calls[0]?.[0] as IExportTraceServiceRequest
      expect(JSON.stringify(message)).not.toContain(value)
      const span = message.resourceSpans?.[0]?.scopeSpans[0]?.spans?.[0]
      return [span?.name, span?.attributes]
    })
    expect(first).toEqual(second)
  })
})
