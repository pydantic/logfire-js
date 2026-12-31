/**
 * Test helper: record evals spans and logs through the scrubbing pass that the runtime packages run
 * before export. The plain memory exporters skip that pass, so they show more than Logfire receives.
 */

import { context as ContextAPI, trace as TraceAPI } from '@opentelemetry/api'
import { logs as LogsAPI } from '@opentelemetry/api-logs'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import type { LogRecordProcessor, ReadableLogRecord, SdkLogRecord } from '@opentelemetry/sdk-logs'
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs'
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'

import { scrubLogRecordForExport, scrubSpanForExport } from '../../exportScrubbing'
import { getEvalsSpanProcessor, waitForEvaluations } from '../../evals'

const scrubSpans: SpanProcessor = {
  forceFlush: async () => Promise.resolve(),
  onEnd: (span) => {
    scrubSpanForExport(span)
  },
  onStart: () => undefined,
  shutdown: async () => Promise.resolve(),
}

const scrubLogs: LogRecordProcessor = {
  forceFlush: async () => Promise.resolve(),
  onEmit: (record: SdkLogRecord) => {
    scrubLogRecordForExport(record)
  },
  shutdown: async () => Promise.resolve(),
}

export interface ExportedTelemetry<R> {
  logs: ReadableLogRecord[]
  result: R
  spans: ReadableSpan[]
}

export async function withExportScrubbing<R>(fn: () => Promise<R> | R): Promise<ExportedTelemetry<R>> {
  const spanExporter = new InMemorySpanExporter()
  const logExporter = new InMemoryLogRecordExporter()
  const tracerProvider = new BasicTracerProvider({
    spanProcessors: [getEvalsSpanProcessor(), scrubSpans, new SimpleSpanProcessor(spanExporter)],
  })
  const loggerProvider = new LoggerProvider({ processors: [scrubLogs, new SimpleLogRecordProcessor(logExporter)] })
  const contextManager = new AsyncLocalStorageContextManager().enable()
  TraceAPI.setGlobalTracerProvider(tracerProvider)
  LogsAPI.setGlobalLoggerProvider(loggerProvider)
  ContextAPI.setGlobalContextManager(contextManager)
  try {
    const result = await fn()
    await waitForEvaluations()
    await tracerProvider.forceFlush()
    await loggerProvider.forceFlush()
    return { logs: logExporter.getFinishedLogRecords(), result, spans: spanExporter.getFinishedSpans() }
  } finally {
    await tracerProvider.shutdown()
    await loggerProvider.shutdown()
    TraceAPI.disable()
    LogsAPI.disable()
    ContextAPI.disable()
  }
}
