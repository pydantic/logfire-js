import { Buffer } from 'node:buffer'

interface SizedSpan {
  attributes: object
  events?: readonly { attributes?: object | undefined; name: string }[]
  links?: readonly { attributes?: object | undefined }[]
  name: string
}

const SPAN_OVERHEAD = 500

function valueSize(value: unknown): number {
  if (typeof value === 'string') {
    return Buffer.byteLength(value)
  }
  return Array.isArray(value) ? value.reduce<number>((size, item) => size + valueSize(item), 0) : 8
}

function attributesSize(attributes: object | undefined): number {
  return Object.entries(attributes ?? {}).reduce((size, [key, value]) => size + key.length + valueSize(value), 0)
}

// JavaScript code can pass anything as a name.
function textLength(text: unknown): number {
  return typeof text === 'string' ? text.length : 0
}

/** Rough size of a span in an OTLP request, in bytes. */
export function spanSize(span: SizedSpan): number {
  let size = SPAN_OVERHEAD + textLength(span.name) + attributesSize(span.attributes)
  for (const event of span.events ?? []) {
    size += textLength(event.name) + attributesSize(event.attributes)
  }
  for (const link of span.links ?? []) {
    size += attributesSize(link.attributes)
  }
  return size
}

/** Splits spans into batches for requests that are built in memory. A batch has at least one span. */
export function splitSpans<T extends SizedSpan>(spans: readonly T[], maxSpans: number, maxSize: number): T[][] {
  let current: T[] = []
  let currentSize = 0
  const batches = [current]
  for (const span of spans) {
    const size = spanSize(span)
    if (current.length > 0 && (current.length === maxSpans || currentSize + size > maxSize)) {
      current = []
      currentSize = 0
      batches.push(current)
    }
    current.push(span)
    currentSize += size
  }
  return batches
}
