import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base'

import { EXPORT_DEADLINE_MS } from './deadline.js'
import { OTLPExporter } from './exporter.js'
import type { ResolvedTraceConfig } from './types.js'

/**
 * Spans that may wait for an upload in flight. Reached only when spans end faster than they can be
 * sent, where keeping all of them would use up the memory of the isolate.
 */
export const MAX_WAITING_SPANS = 10_000

interface WaitingTrace {
  prepare: () => ReadableSpan[]
  resolve: (result: ExportResult) => void
}

interface Batch {
  /** Resolves when the batch was exported, or when the queue stopped waiting for it. */
  done: Promise<void>
  finish: () => void
  spanCount: number
  traces: WaitingTrace[]
}

interface Lane {
  current?: Batch | undefined
  exporter: SpanExporter
  scheduled: boolean
  startedAt: number
  waiting?: Batch | undefined
}

let warnedDroppedSpans = false

function newBatch(): Batch {
  let finish = (): void => undefined
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  return { done, finish, spanCount: 0, traces: [] }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

async function exportTogether(exporter: SpanExporter, traces: WaitingTrace[]): Promise<void> {
  const spans: ReadableSpan[] = []
  const included: WaitingTrace[] = []
  for (const trace of traces) {
    try {
      for (const span of trace.prepare()) {
        spans.push(span)
      }
      included.push(trace)
    } catch (error) {
      trace.resolve({ code: ExportResultCode.FAILED, error: toError(error) })
    }
  }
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
  for (const [index, trace] of included.entries()) {
    // One failed request is one failure, however many traces it carried.
    trace.resolve(index === 0 ? result : { code: ExportResultCode.SUCCESS })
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

  /** `prepare` runs right before the export, so spans that wait are held only once. */
  async add(exporter: SpanExporter, spanCount: number, prepare: () => ReadableSpan[]): Promise<ExportResult> {
    const key = exporter instanceof OTLPExporter ? exporter.destination() : exporter
    let lane = this.lanes.get(key)
    if (lane === undefined) {
      lane = { exporter, scheduled: false, startedAt: 0 }
      this.lanes.set(key, lane)
    }
    // An exporter that never calls back must not stop later traces from being sent.
    if (lane.current !== undefined && Date.now() - lane.startedAt >= EXPORT_DEADLINE_MS) {
      lane.current.finish()
      lane.current = undefined
      // Before the limit below, which may refuse this trace but must not strand the ones that wait.
      this.start(key, lane)
    }
    if (lane.waiting !== undefined && lane.waiting.spanCount + spanCount > MAX_WAITING_SPANS) {
      if (!warnedDroppedSpans) {
        warnedDroppedSpans = true
        console.warn(`Logfire: spans were dropped because more than ${String(MAX_WAITING_SPANS)} were waiting to be exported.`)
      }
      return { code: ExportResultCode.SUCCESS }
    }
    lane.waiting ??= newBatch()
    const batch = lane.waiting
    batch.spanCount += spanCount
    const result = new Promise<ExportResult>((resolve) => {
      batch.traces.push({ prepare, resolve })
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
      lane.startedAt = Date.now()
      // eslint-disable-next-line no-await-in-loop -- one batch at a time is the purpose of the queue
      await exportTogether(lane.exporter, batch.traces)
      batch.finish()
      if (lane.current !== batch) {
        // A later batch took over because this one took too long.
        return
      }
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
