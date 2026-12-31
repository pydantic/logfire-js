import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-web'

import { isHeaderCallbackRunning } from './headerCallbacks'

type Headers = Record<string, string>

// Headers can hold a token that expires, so a batch does not reuse them for longer than this.
const LONGEST_REUSE_MS = 60_000

/**
 * Resolves the headers for each batch of spans. A request that a header callback makes after an
 * `await` is traced, and its span makes the next batch, which would call the callback again, without
 * end. After a second such batch in a row, the headers of the last lookup are used again.
 */
export class TraceHeaderLookups implements SpanProcessor {
  private latest: { at: number; headers: Promise<Headers> } | undefined
  private readonly lookUp: () => Promise<Headers>
  private previousCameFromLookup = false
  private readonly reuses = new WeakMap<readonly ReadableSpan[], boolean>()
  private readonly startedDuringLookup = new WeakSet()

  constructor(lookUp: () => Promise<Headers>) {
    this.lookUp = lookUp
  }

  onStart(span: Span): void {
    if (isHeaderCallbackRunning()) {
      this.startedDuringLookup.add(span)
    }
  }

  onEnd(): void {
    // Only the start of a span matters.
  }

  /** `spans` is the batch to send. A retry passes the same array. */
  async resolve(spans?: readonly ReadableSpan[]): Promise<Headers> {
    const { latest } = this
    if (spans !== undefined && this.reusesHeaders(spans) && latest !== undefined && performance.now() - latest.at < LONGEST_REUSE_MS) {
      return latest.headers
    }
    const headers = this.lookUp()
    this.latest = { at: performance.now(), headers }
    return headers
  }

  private reusesHeaders(spans: readonly ReadableSpan[]): boolean {
    let reuses = this.reuses.get(spans)
    if (reuses === undefined) {
      const cameFromLookup = spans.every((span) => this.startedDuringLookup.has(span))
      reuses = cameFromLookup && this.previousCameFromLookup
      this.previousCameFromLookup = cameFromLookup
      this.reuses.set(spans, reuses)
    }
    return reuses
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
