import type { Context, HrTime } from '@opentelemetry/api'
import { diag } from '@opentelemetry/api'
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { ATTRIBUTES_SPAN_TYPE_KEY } from './constants'
import { checkTraceIdRatio, SpanLevel } from './sampling'
import type { TailSamplingSpanInfo } from './sampling'

interface BufferedEndEvent {
  index: number
  kind: 'end'
}

interface BufferedStart {
  context: Context
  span: Span
}

interface BufferedStartEvent {
  index: number
  kind: 'start'
}

interface TraceBuffer {
  ended: ReadableSpan[]
  events: (BufferedEndEvent | BufferedStartEvent)[]
  /** Set once the trace was sampled and its buffered events were replayed. */
  flushed: boolean
  /** Started spans that have not ended yet, including the root. */
  outstanding: number
  rootEnded: boolean
  started: BufferedStart[]
  startTime: HrTime
}

type TailCallback = (spanInfo: TailSamplingSpanInfo) => number

export interface TailSamplingProcessorOptions {
  deferredProcessor?: SpanProcessor
}

function hrTimeToSeconds(hrTime: HrTime): number {
  return hrTime[0] + hrTime[1] / 1e9
}

/**
 * Cap on traces held past their root's end because spans are still open. A span
 * that never ends would otherwise pin its trace forever.
 */
const MAX_TRACES_RETAINED_AFTER_ROOT = 1000

/** Cap on remembered dropped trace ids. Past it, a late span of the oldest one exports unconditionally. */
const MAX_DROPPED_TRACES = 1000

/**
 * Run both lifecycle calls in order and report the first failure. Awaiting them in sequence would
 * skip the second one whenever the first rejects, and it still needs the call.
 */
async function runBoth(first: () => Promise<void>, second: () => Promise<void>): Promise<void> {
  // A separate flag, not the rejection value, decides whether to rethrow: a promise can reject
  // with `undefined` or `null`, which a value-as-sentinel check would misread as success or let
  // the second failure overwrite.
  let failed = false
  let failure: unknown
  try {
    await first()
  } catch (error) {
    failed = true
    failure = error
  }
  try {
    await second()
  } catch (error) {
    if (!failed) {
      failed = true
      failure = error
    }
  }
  if (failed) {
    // Rethrown as an error object, which is what a caller awaiting these methods expects. An
    // error rejection is passed through untouched; anything else keeps its JSON form, with
    // undefined spelled out by hand because `JSON.stringify` has no representation for it.
    throw failure instanceof Error ? failure : new Error(failure === undefined ? 'undefined' : JSON.stringify(failure))
  }
}

export class TailSamplingProcessor implements SpanProcessor {
  private readonly buffers = new Map<string, TraceBuffer>()
  /**
   * Start times of traces that ended without being sampled, in insertion order for eviction. A span
   * can still start in such a trace, for example from a listener that runs after the root ended.
   */
  private readonly droppedTraces = new Map<string, HrTime>()
  /** Traces still held after their root ended, in insertion order for eviction. */
  private readonly retainedAfterRoot = new Set<string>()
  private readonly deferredProcessor: SpanProcessor | undefined
  private readonly tail: TailCallback
  private readonly wrapped: SpanProcessor
  private inTailCallback = false

  constructor(wrapped: SpanProcessor, tail: TailCallback, options: TailSamplingProcessorOptions = {}) {
    this.wrapped = wrapped
    this.tail = tail
    this.deferredProcessor = options.deferredProcessor
  }

  async forceFlush(): Promise<void> {
    // The deferred processor is owned by this one, so nothing else will flush it. Both run even
    // if the first rejects.
    // The deferred one goes first, because it can still hand spans to the wrapped one.
    await runBoth(
      async () => this.deferredProcessor?.forceFlush(),
      async () => this.wrapped.forceFlush()
    )
  }

  onEnd(span: ReadableSpan): void {
    const traceId = span.spanContext().traceId
    const entry = this.buffers.get(traceId)

    if (entry === undefined) {
      this.wrapped.onEnd(span)
      this.deferredProcessor?.onEnd(span)
      return
    }

    entry.outstanding -= 1
    if (!span.parentSpanContext) {
      entry.rootEnded = true
    }

    if (entry.flushed) {
      this.wrapped.onEnd(span)
      this.deferredProcessor?.onEnd(span)
    } else {
      const endIndex = entry.ended.push(span) - 1
      entry.events.push({ index: endIndex, kind: 'end' })
      this.checkSpan(span, null, 'end', entry)
    }

    // Keep the trace's state until the root has ended and every started span has
    // ended. Releasing it at root end let a later span fall through to the
    // unbuffered path, which exports unconditionally.
    if (entry.rootEnded && entry.outstanding <= 0) {
      this.buffers.delete(traceId)
      this.retainedAfterRoot.delete(traceId)
      if (entry.flushed) {
        this.droppedTraces.delete(traceId)
      } else {
        this.rememberDropped(traceId, entry.startTime)
      }
    } else if (entry.rootEnded) {
      this.retainAfterRoot(traceId)
    }
  }

  onStart(span: Span, parentContext: Context): void {
    const traceId = span.spanContext().traceId
    const entry = this.buffers.get(traceId)
    const readable = span as unknown as ReadableSpan

    if (entry !== undefined) {
      entry.outstanding += 1
      if (entry.flushed) {
        this.wrapped.onStart(span, parentContext)
        this.deferredProcessor?.onStart(span, parentContext)
        return
      }
      this.addStart(entry, span, parentContext)
      this.checkSpan(readable, parentContext, 'start', entry)
      return
    }

    // A span that starts in a dropped trace is buffered as the start of what is left of that trace,
    // so it is exported only when it, or a span after it, meets the criteria itself.
    const droppedTraceStart = readable.parentSpanContext === undefined ? undefined : this.droppedTraces.get(traceId)
    const lateInDroppedTrace = droppedTraceStart !== undefined
    if (!readable.parentSpanContext || lateInDroppedTrace) {
      const buffer: TraceBuffer = {
        ended: [],
        events: [],
        flushed: false,
        outstanding: 1,
        rootEnded: lateInDroppedTrace,
        started: [],
        // Durations stay measured from the start of the whole trace, as for any other span.
        startTime: droppedTraceStart ?? readable.startTime,
      }
      this.buffers.set(traceId, buffer)
      this.addStart(buffer, span, parentContext)
      this.checkSpan(readable, parentContext, 'start', buffer)
      return
    }

    // No buffer and not root: a trace continued from a remote parent, a late span of a kept trace,
    // or a trace started before this processor was active. It is exported unconditionally, so it
    // gets its pending span too, as a span in a flushed trace does.
    this.wrapped.onStart(span, parentContext)
    this.deferredProcessor?.onStart(span, parentContext)
  }

  async shutdown(): Promise<void> {
    this.buffers.clear()
    this.droppedTraces.clear()
    this.retainedAfterRoot.clear()
    // Same ownership, and the same reason to run both: without this the deferred processor is
    // never shut down at all.
    await runBoth(
      async () => this.deferredProcessor?.shutdown(),
      async () => this.wrapped.shutdown()
    )
  }

  private rememberDropped(traceId: string, startTime: HrTime): void {
    this.droppedTraces.delete(traceId)
    this.droppedTraces.set(traceId, startTime)
    if (this.droppedTraces.size > MAX_DROPPED_TRACES) {
      const oldest = this.droppedTraces.keys().next().value
      if (oldest !== undefined) {
        this.droppedTraces.delete(oldest)
      }
    }
  }

  private retainAfterRoot(traceId: string): void {
    if (this.retainedAfterRoot.has(traceId)) {
      return
    }
    this.retainedAfterRoot.add(traceId)
    if (this.retainedAfterRoot.size <= MAX_TRACES_RETAINED_AFTER_ROOT) {
      return
    }
    const oldest = this.retainedAfterRoot.values().next().value
    if (oldest !== undefined) {
      this.retainedAfterRoot.delete(oldest)
      this.buffers.delete(oldest)
    }
  }

  private addStart(buffer: TraceBuffer, span: Span, context: Context): void {
    const startIndex = buffer.started.push({ context, span }) - 1
    buffer.events.push({ index: startIndex, kind: 'start' })
  }

  private checkSpan(span: ReadableSpan, context: Context | null, event: 'end' | 'start', buffer: TraceBuffer): boolean {
    if (span.attributes[ATTRIBUTES_SPAN_TYPE_KEY] === 'pending_span') {
      return false
    }
    // A callback that logs starts a span that would run the callback again, without end. Such a span
    // is kept or dropped with its trace, but it does not decide.
    if (this.inTailCallback) {
      return false
    }

    // Match Python logfire: duration runs from the trace start to the start or end of this span,
    // depending on which event is being checked.
    const spanTime = event === 'end' ? span.endTime : span.startTime
    const duration = hrTimeToSeconds(spanTime) - hrTimeToSeconds(buffer.startTime)
    const level = SpanLevel.fromSpan(span)

    const info: TailSamplingSpanInfo = { context, duration, event, level, span }
    let rate: number
    this.inTailCallback = true
    try {
      rate = this.tail(info)
    } catch (error) {
      diag.error('logfire: tail sampling callback failed', error)
      return false
    } finally {
      this.inTailCallback = false
    }

    if (rate >= 1.0 || (rate > 0.0 && checkTraceIdRatio(span.spanContext().traceId, rate))) {
      this.flushBuffer(buffer)
      return true
    }

    return false
  }

  private flushBuffer(buffer: TraceBuffer): void {
    buffer.flushed = true

    for (const event of buffer.events) {
      if (event.kind === 'start') {
        const started = buffer.started[event.index]
        if (started === undefined) {
          throw new Error('missing buffered span start event')
        }
        const { context, span } = started
        this.replay(() => {
          this.wrapped.onStart(span, context)
        })
        this.replay(() => {
          this.deferredProcessor?.onStart(span, context)
        })
      } else {
        const span = buffer.ended[event.index]
        if (span === undefined) {
          throw new Error('missing buffered span end event')
        }
        this.replay(() => {
          this.wrapped.onEnd(span)
        })
        this.replay(() => {
          this.deferredProcessor?.onEnd(span)
        })
      }
    }

    // Replayed events are never read again, so release them rather than hold
    // them for as long as the trace stays open.
    buffer.ended = []
    buffer.events = []
    buffer.started = []
  }

  /** A failure on one buffered span must not reach the unrelated span whose start or end triggered the replay. */
  private replay(call: () => void): void {
    try {
      call()
    } catch (error) {
      diag.error('logfire: processing a buffered span failed', error)
    }
  }
}
