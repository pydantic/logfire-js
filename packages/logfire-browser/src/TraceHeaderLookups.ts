import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-web'

import { isHeaderCallbackRunning } from './headerCallbacks'

type Headers = Record<string, string>

// Headers can hold a token that expires, so a batch does not reuse them for longer than this.
const LONGEST_REUSE_MS = 60_000
// Spans of the application can be in these batches, so a failed lookup is not the last one at once.
const LOOKUPS_AFTER_FAILURE = 5

/**
 * Resolves the headers for each batch of spans. A request that a header callback makes after an
 * `await` is traced, and its span makes the next batch, which would call the callback again, without
 * end. From the second such batch in a row, the headers of the last lookup are used again.
 */
export class TraceHeaderLookups implements SpanProcessor {
  private batchesFromLookups = 0
  private latest: { at: number; headers: Promise<Headers> } | undefined
  private readonly lookUp: () => Promise<Headers>
  private readonly positions = new WeakMap<readonly ReadableSpan[], number>()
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
    const position = spans === undefined ? 0 : this.positionInRow(spans)
    const { latest } = this
    if (position > 1 && latest !== undefined && performance.now() - latest.at < LONGEST_REUSE_MS) {
      try {
        return await latest.headers
      } catch (error) {
        if (position > LOOKUPS_AFTER_FAILURE) {
          throw error
        }
      }
    }
    const headers = this.lookUp()
    this.latest = { at: performance.now(), headers }
    return headers
  }

  /** How many batches in a row, up to this one, contain only spans that started during a lookup. */
  private positionInRow(spans: readonly ReadableSpan[]): number {
    let position = this.positions.get(spans)
    if (position === undefined) {
      position = spans.every((span) => this.startedDuringLookup.has(span)) ? this.batchesFromLookups + 1 : 0
      this.batchesFromLookups = position
      this.positions.set(spans, position)
    }
    return position
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
