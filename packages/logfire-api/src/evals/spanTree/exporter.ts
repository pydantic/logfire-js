/**
 * Per-task-run in-memory span exporter, gated on a bucket stored under the
 * current `AsyncLocalStorage` context.
 *
 * Each `Dataset.evaluate` case run installs its own bucket before the user's
 * task executes; only spans whose ancestry includes that bucket get captured. This lets concurrent cases (`maxConcurrency > 1`) keep separate
 * span trees.
 *
 * Mirrors pydantic-evals' `_context_in_memory_span_exporter.py`.
 */

import type { Context } from '@opentelemetry/api'
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { context as ContextAPI, createContextKey } from '@opentelemetry/api'

import type { SpanTreeRecordingError } from './SpanTree'
import { SpanTree } from './SpanTree'

const CONTEXT_KEY = createContextKey('logfire.evals.span_bucket')

/**
 * The spans captured for one call. The context of the call holds it, and nothing global does: a call that
 * never settles, for example because its client disconnected, is then collected together with its spans.
 */
export interface SpanBucket {
  /** Unset after the bucket was drained, when spans that are still open have nowhere to go. */
  readonly spans: ReadableSpan[] | undefined
}

interface OwnedSpanBucket extends SpanBucket {
  spans: ReadableSpan[] | undefined
}

export function createSpanBucket(): OwnedSpanBucket {
  return { spans: [] }
}

/** Return the captured spans and stop the capture. */
export function drainSpanBucket(bucket: OwnedSpanBucket): ReadableSpan[] {
  const spans = bucket.spans ?? []
  bucket.spans = undefined
  return spans
}

/** Run `fn` in a context that captures the spans started inside into `bucket`. */
export function runWithSpanBucket<R>(bucket: SpanBucket, fn: () => R): R {
  return ContextAPI.with(ContextAPI.active().setValue(CONTEXT_KEY, bucket), fn)
}

/**
 * `SpanProcessor` that adds ended spans to the bucket of the call that started them.
 */
export class EvalsSpanProcessor implements SpanProcessor {
  private readonly buckets = new Map<string, OwnedSpanBucket>()
  private readonly bucketOfSpan = new WeakMap<ReadableSpan, SpanBucket>()

  /** Pop and return the spans captured for a bucket. */
  drainBucket(id: string): ReadableSpan[] {
    const bucket = this.buckets.get(id)
    this.buckets.delete(id)
    return bucket === undefined ? [] : drainSpanBucket(bucket)
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  onEnd(span: ReadableSpan): void {
    this.bucketOfSpan.get(span)?.spans?.push(span)
    this.bucketOfSpan.delete(span)
  }

  // By `onEnd` the active context may have changed.
  onStart(span: ReadableSpan, parentContext: Context): void {
    const bucket = parentContext.getValue(CONTEXT_KEY) as SpanBucket | undefined
    if (bucket !== undefined) {
      this.bucketOfSpan.set(span, bucket)
    }
  }

  /** Allocate a bucket that this processor holds until `drainBucket(id)`. */
  openBucket(id: string): void {
    this.buckets.set(id, createSpanBucket())
  }

  /** Wrap `fn` in a context that carries the bucket, so any spans started inside are captured. */
  runWithBucket<R>(id: string, fn: () => Promise<R> | R): Promise<R> | R {
    const { buckets } = this
    const current: SpanBucket = {
      // The bucket can be opened or replaced while `fn` runs.
      get spans() {
        return buckets.get(id)?.spans
      },
    }
    return runWithSpanBucket(current, fn)
  }

  async shutdown(): Promise<void> {
    this.buckets.clear()
    return Promise.resolve()
  }
}

let singleton: EvalsSpanProcessor | null = null

/**
 * Get the singleton evals span processor. Pass it to a custom `TracerProvider`
 * via `addSpanProcessor(getEvalsSpanProcessor())` if you're not using `logfire.configure()`.
 */
export function getEvalsSpanProcessor(): EvalsSpanProcessor {
  singleton ??= new EvalsSpanProcessor()
  return singleton
}

/** Build a `SpanTree` for a drained bucket, or return one carrying a recording error. */
export function buildSpanTree(spans: ReadableSpan[], recordingError: null | SpanTreeRecordingError): SpanTree {
  if (recordingError !== null) {
    return SpanTree.fromError(recordingError)
  }
  return SpanTree.fromSpans(spans)
}
