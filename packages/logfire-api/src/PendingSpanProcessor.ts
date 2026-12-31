import type { Context, HrTime, SpanContext } from '@opentelemetry/api'
import { diag, TraceFlags } from '@opentelemetry/api'
import type { IdGenerator, ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY, ATTRIBUTES_SAMPLE_RATE_KEY, ATTRIBUTES_SPAN_TYPE_KEY, INVALID_SPAN_ID } from './constants'
import { copyScrubbedAttributes, recordScrubbedAttributesOnStart } from './exportScrubbing'
import { isPendingSpanSuppressed } from './pendingSpanSuppression'
import { checkTraceIdRatio } from './sampling'
import { ULIDGenerator } from './ULIDGenerator'

export interface PendingSpanProcessorOptions {
  idGenerator?: IdGenerator
}

export class PendingSpanProcessor implements SpanProcessor {
  private readonly idGenerator: IdGenerator
  private readonly wrapped: SpanProcessor
  private started: Span[] = []

  constructor(wrapped: SpanProcessor, options: PendingSpanProcessorOptions = {}) {
    this.wrapped = wrapped
    this.idGenerator = options.idGenerator ?? new ULIDGenerator()
  }

  async forceFlush(): Promise<void> {
    if (this.started.length > 0) {
      this.emitStarted()
      // The wrapped processor can have been flushed before this one.
      await this.wrapped.forceFlush()
    }
  }

  onEnd(_span: ReadableSpan): void {
    return undefined
  }

  onStart(span: Span, parentContext: Context): void {
    if (isPendingSpanSuppressed(parentContext)) {
      return
    }

    if (!span.isRecording()) {
      return
    }

    const realSpanContext = span.spanContext()
    if ((realSpanContext.traceFlags & TraceFlags.SAMPLED) === 0) {
      return
    }

    const spanType = span.attributes[ATTRIBUTES_SPAN_TYPE_KEY]
    if (spanType !== undefined && spanType !== 'span') {
      return
    }

    // Only known until the span has started.
    recordScrubbedAttributesOnStart(span)
    // Request hooks and later span processors can still change the attributes, for example to remove a
    // token from a URL. Both run in the same task, so the copy is made after it.
    this.started.push(span)
    if (this.started.length === 1) {
      queueMicrotask(() => {
        this.emitStarted()
      })
    }
  }

  private emitStarted(): void {
    const started = this.started
    this.started = []
    for (const span of started) {
      // A span that ended in the meantime is exported itself.
      if (span.isRecording()) {
        try {
          this.emit(span)
        } catch (error) {
          diag.error('logfire: exporting a pending span failed', error)
        }
      }
    }
  }

  private emit(span: Span): void {
    const realSpanContext = span.spanContext()
    const sampleRate = span.attributes[ATTRIBUTES_SAMPLE_RATE_KEY]
    if (typeof sampleRate === 'number' && !checkTraceIdRatio(realSpanContext.traceId, sampleRate)) {
      return
    }

    const pendingSpanContext: SpanContext = {
      isRemote: false,
      spanId: this.idGenerator.generateSpanId(),
      traceFlags: realSpanContext.traceFlags,
      traceId: realSpanContext.traceId,
      ...(realSpanContext.traceState !== undefined ? { traceState: realSpanContext.traceState } : {}),
    }
    const startAndEndTime = span.startTime
    const duration: HrTime = [0, 0]
    const pendingSpan: ReadableSpan = {
      attributes: {
        ...span.attributes,
        [ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY]: span.parentSpanContext?.spanId ?? INVALID_SPAN_ID,
        [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span',
      },
      droppedAttributesCount: span.droppedAttributesCount,
      droppedEventsCount: span.droppedEventsCount,
      droppedLinksCount: span.droppedLinksCount,
      duration,
      ended: true,
      endTime: startAndEndTime,
      // Own lists and records: events and links the real span adds later never join this
      // already-scrubbed copy, and scrubbing the copy leaves the real span's records unscrubbed.
      events: span.events.map((event) => ({ ...event, ...(event.attributes ? { attributes: { ...event.attributes } } : {}) })),
      instrumentationScope: span.instrumentationScope,
      kind: span.kind,
      links: span.links.map((link) => ({ ...link, ...(link.attributes ? { attributes: { ...link.attributes } } : {}) })),
      name: span.name,
      parentSpanContext: realSpanContext,
      resource: span.resource,
      spanContext: () => pendingSpanContext,
      startTime: startAndEndTime,
      status: { ...span.status },
    }

    copyScrubbedAttributes(span.attributes, pendingSpan.attributes)
    copyScrubbedAttributes(span.status, pendingSpan.status)
    for (const [index, event] of span.events.entries()) {
      const copied = pendingSpan.events[index]
      if (event.attributes !== undefined && copied?.attributes !== undefined) {
        copyScrubbedAttributes(event.attributes, copied.attributes)
      }
    }
    this.wrapped.onEnd(pendingSpan)
  }

  async shutdown(): Promise<void> {
    this.emitStarted()
    return Promise.resolve()
  }
}
