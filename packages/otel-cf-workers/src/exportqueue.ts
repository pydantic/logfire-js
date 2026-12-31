import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import { SpanStatusCode } from '@opentelemetry/api'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base'

import { spanSize } from '../../../shared/spanBatches.js'
import { BoundedItems } from './bounded.js'
import { EXPORT_DEADLINE_MS } from './deadline.js'
import { OTLPExporter } from './exporter.js'
import { postProcess } from './pathname.js'
import type { PostProcessorFn, ResolvedTraceConfig } from './types.js'

/**
 * Spans that may wait for an upload in flight. Reached only when spans end faster than they can be
 * sent, where keeping all of them would use up the memory of the isolate.
 */
export const MAX_WAITING_SPANS = 10_000

/**
 * Bytes of finished spans to hold for one trace, and of spans that wait for an upload in flight. The isolate has
 * 128 MB for the application, these spans, those in flight, and the request that is built from them.
 */
export const MAX_HELD_SIZE = 32_000_000
/** Bytes that a span takes in memory in addition to its size in a request. */
export const HELD_SPAN_OVERHEAD = 1500
/** Bytes that a trace keeps in memory when its configuration belongs to it alone, as in a Durable Object. */
const HELD_CONFIG_OVERHEAD = 4000

/** How long an export that was given up counts as using memory. An exporter may never call back at all. */
const ABANDONED_EXPORT_MS = 10 * EXPORT_DEADLINE_MS

type Resolve = (result: ExportResult) => void

interface WaitingTrace {
  postProcessor: PostProcessorFn
  resolve: Resolve
  spans: ReadableSpan[]
}

interface Batch {
  /** Resolves when the batch was exported, or when the queue stopped waiting for it. */
  done: Promise<void>
  finish: () => void
  /** The post-processor of the trace that was added last, which tells whether the next one shares its configuration. */
  lastPostProcessor?: PostProcessorFn
  startedAt: number
  size: number
  traces: BoundedItems<WaitingTrace>
  /** Whether a call of a Durable Object already waits for this batch. */
  watched: boolean
}

interface Lane {
  /** Batches that took too long and may still be in memory. */
  abandoned: Batch[]
  current?: Batch | undefined
  exporter: SpanExporter
  scheduled: boolean
  waiting?: Batch | undefined
}

let warnedDroppedSpans = false

function newBatch(): Batch {
  let finish = (): void => undefined
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  return { done, finish, size: 0, startedAt: 0, traces: new BoundedItems(MAX_WAITING_SPANS), watched: false }
}

function abandonedSize(lane: Lane): number {
  const now = Date.now()
  lane.abandoned = lane.abandoned.filter(({ startedAt }) => now - startedAt < ABANDONED_EXPORT_MS)
  return lane.abandoned.reduce((total, { size }) => total + size, 0)
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function warnDroppedSpans(): void {
  if (!warnedDroppedSpans) {
    warnedDroppedSpans = true
    console.warn(
      `Logfire: spans were dropped because more than ${String(MAX_WAITING_SPANS)}, or about ${String(MAX_HELD_SIZE / 1_000_000)} MB of them, were waiting to be exported. Traces with errors are kept before others.`
    )
  }
}

async function exportTogether(exporter: SpanExporter, traces: WaitingTrace[]): Promise<void> {
  const spans: ReadableSpan[] = []
  // Only what is needed after the export, so that a slow one does not hold the configuration of each trace.
  const included: Resolve[] = []
  for (const trace of traces) {
    try {
      for (const span of postProcess(trace.spans, trace.postProcessor)) {
        spans.push(span)
      }
      included.push(trace.resolve)
    } catch (error) {
      trace.resolve({ code: ExportResultCode.FAILED, error: toError(error) })
    }
  }
  traces.length = 0
  if (included.length === 0) {
    return
  }
  const result = await new Promise<ExportResult>((resolve) => {
    try {
      exporter.export(spans, resolve)
    } catch (error) {
      resolve({ code: ExportResultCode.FAILED, error: toError(error) })
    }
  })
  for (const [index, resolve] of included.entries()) {
    // One failed request is one failure, however many traces it carried.
    resolve(index === 0 ? result : { code: ExportResultCode.SUCCESS })
  }
}

/**
 * Exports one batch at a time per destination. Traces that complete while a batch is in flight are
 * sent together in the next one, so many short traces do not become as many requests.
 *
 * It uses no timers. In a Durable Object, workerd fires timers in order of due time and holds them
 * back during `blockConcurrencyWhile()`, so a pending timer here could stall the application's own.
 */
export class ExportQueue {
  private readonly lanes = new Map<unknown, Lane>()

  get busy(): boolean {
    return this.lanes.size > 0
  }

  /** The post-processor runs right before the export, so spans that wait are held only once. */
  async add(exporter: SpanExporter, spans: ReadableSpan[], postProcessor: PostProcessorFn): Promise<ExportResult> {
    const key = exporter instanceof OTLPExporter ? exporter.destination() : exporter
    let lane = this.lanes.get(key)
    if (lane === undefined) {
      lane = { abandoned: [], exporter, scheduled: false }
      this.lanes.set(key, lane)
    }
    // An exporter that never calls back must not stop later traces from being sent.
    if (lane.current !== undefined && Date.now() - lane.current.startedAt >= EXPORT_DEADLINE_MS) {
      lane.current.finish()
      lane.abandoned.push(lane.current)
      lane.current = undefined
      // Before the limit below, which may refuse this trace but must not strand the ones that wait.
      this.start(key, lane)
    }
    lane.waiting ??= newBatch()
    const batch = lane.waiting
    const isOwnConfig = batch.lastPostProcessor !== postProcessor
    batch.lastPostProcessor = postProcessor
    const size = spans.reduce((total, span) => total + spanSize(span) + HELD_SPAN_OVERHEAD, isOwnConfig ? HELD_CONFIG_OVERHEAD : 0)
    const maxSize = MAX_HELD_SIZE - abandonedSize(lane)
    const result = new Promise<ExportResult>((resolve) => {
      const dropped = batch.traces.add(
        { postProcessor, resolve, spans },
        { count: spans.length, important: spans.some(({ status }) => status.code === SpanStatusCode.ERROR), maxSize, size }
      )
      if (dropped.length > 0) {
        warnDroppedSpans()
        for (const trace of dropped) {
          trace.resolve({ code: ExportResultCode.SUCCESS })
        }
      }
    })
    this.start(key, lane)
    return result
  }

  /**
   * Resolves when the spans added so far are exported. It does not wait for later ones, because a
   * busy Durable Object may never run out of them.
   */
  async flush(): Promise<void> {
    const batches = [...this.lanes.values()].flatMap(({ current, waiting }) => [current, waiting])
    await Promise.all(batches.flatMap((batch) => (batch === undefined ? [] : [batch.done])))
  }

  /** Like `flush()`, but leaves out batches that an earlier call waits for. Many calls can then share one wait. */
  async flushUnwatched(): Promise<void> {
    const batches = [...this.lanes.values()]
      .flatMap(({ current, waiting }) => [current, waiting])
      .filter((batch) => batch !== undefined && !batch.watched)
    await Promise.all(
      batches.map(async (batch) => {
        if (batch !== undefined) {
          batch.watched = true
          await batch.done
        }
      })
    )
  }

  private start(key: unknown, lane: Lane): void {
    if (lane.current === undefined && !lane.scheduled) {
      lane.scheduled = true
      // Never rejects: `exportTogether` reports errors through the result of each trace.
      this.send(key, lane).catch(() => undefined)
    }
  }

  private async send(key: unknown, lane: Lane): Promise<void> {
    // The span that completes a trace is still being passed to the other span processors, which may edit it.
    await Promise.resolve()
    lane.scheduled = false
    while (lane.waiting !== undefined) {
      const batch = lane.waiting
      lane.waiting = undefined
      lane.current = batch
      batch.startedAt = Date.now()
      batch.size = batch.traces.size
      const traces = batch.traces.items()
      batch.traces = new BoundedItems(0)
      // eslint-disable-next-line no-await-in-loop -- one batch at a time is the purpose of the queue
      await exportTogether(lane.exporter, traces)
      batch.finish()
      if (lane.current !== batch) {
        // A later batch took over because this one took too long.
        lane.abandoned = lane.abandoned.filter((abandoned) => abandoned !== batch)
        return
      }
      // The destination answers again.
      lane.abandoned = []
      lane.current = undefined
    }
    this.lanes.delete(key)
  }
}

const queues = new WeakMap<ResolvedTraceConfig, ExportQueue>()

/**
 * A config is resolved for each invocation, so by default each invocation has its own queue. In a
 * Worker they must not share one: I/O started by a request that was cancelled never settles.
 */
export function exportQueueFor(config: ResolvedTraceConfig): ExportQueue {
  let queue = queues.get(config)
  if (queue === undefined) {
    queue = new ExportQueue()
    queues.set(config, queue)
  }
  return queue
}

/** Durable Object calls run in the I/O context of their object, so they can share its queue. */
export function shareExportQueue(config: ResolvedTraceConfig, queue: ExportQueue): void {
  queues.set(config, queue)
}
