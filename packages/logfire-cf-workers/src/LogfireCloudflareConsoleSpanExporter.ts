import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode, hrTimeToMicroseconds } from '@opentelemetry/core'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base'
import { scrubbedSpanCopy } from 'logfire'

const LevelLabels = {
  1: 'trace',
  5: 'debug',
  9: 'info',
  10: 'notice',
  13: 'warning',
  17: 'error',
  21: 'fatal',
} as const

type SpanContext = ReturnType<ReadableSpan['spanContext']>

// Trace state holds opaque values of other tracing vendors, repeated for every span of a trace.
function withoutTraceState({ isRemote, spanId, traceFlags, traceId }: SpanContext): SpanContext {
  return { spanId, traceFlags, traceId, ...(isRemote === undefined ? {} : { isRemote }) }
}

/**
 * Prints spans in the terminal, using the respective color sequences.
 */
export class LogfireCloudflareConsoleSpanExporter implements SpanExporter {
  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.sendSpans(spans, resultCallback)
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  async shutdown(): Promise<void> {
    this.sendSpans([])
    return this.forceFlush()
  }

  /**
   * converts span info into more readable format
   * @param span
   */
  private exportInfo(span: ReadableSpan) {
    return {
      attributes: span.attributes,
      duration: hrTimeToMicroseconds(span.duration),
      events: span.events,
      id: span.spanContext().spanId,
      instrumentationScope: span.instrumentationScope,
      kind: span.kind,
      links: span.links.map((link) => ({ ...link, context: withoutTraceState(link.context) })),
      name: span.name,
      parentSpanContext: span.parentSpanContext === undefined ? undefined : withoutTraceState(span.parentSpanContext),
      resource: {
        attributes: span.resource.attributes,
      },
      status: span.status,
      timestamp: hrTimeToMicroseconds(span.startTime),
      traceId: span.spanContext().traceId,
    }
  }

  private sendSpans(spans: ReadableSpan[], done?: (result: ExportResult) => void): void {
    // The console prints each span as it ends, before the exporter's post-processor scrubs the batch.
    for (const span of spans.map((ended) => scrubbedSpanCopy(ended))) {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      const type = LevelLabels[span.attributes['logfire.level_num'] as keyof typeof LevelLabels] ?? 'info'

      const { attributes, name, ...rest } = this.exportInfo(span)
      console.log(`Logfire: ${type} >> ${name}`)
      console.log('Attributes:')
      console.log(JSON.stringify(attributes, null, 2))
      console.log('---')
      console.log('Span details:')
      console.log(JSON.stringify(rest, null, 2))
      console.log('---')
    }
    if (done) {
      done({ code: ExportResultCode.SUCCESS })
    }
  }
}
