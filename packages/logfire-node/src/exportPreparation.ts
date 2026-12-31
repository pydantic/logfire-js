import type { AttributeValue } from '@opentelemetry/api'
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { getNumberFromEnv } from '@opentelemetry/core'
import { scrubSpanForExport } from 'logfire'

const SCRUBBED_NOTES_KEY = 'logfire.scrubbed'

const prepared = new WeakSet<ReadableSpan>()

/** The limit NodeSDK would apply to each value as it is recorded, or undefined when there is none. */
export function spanValueLengthLimit(): number | undefined {
  const limit = getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT') ?? getNumberFromEnv('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT')
  return limit !== undefined && limit > 0 ? limit : undefined
}

/**
 * Scrubs an ended span and then cuts its values to `limit`, so that scrubbing works on whole values. A span that several processors prepare is scrubbed once.
 */
export function prepareSpanForExport(span: ReadableSpan, limit: number | undefined): void {
  if (prepared.has(span)) {
    return
  }
  prepared.add(span)
  scrubSpanForExport(span)
  if (limit === undefined) {
    return
  }
  for (const attributes of [
    span.attributes,
    ...span.events.map((event) => event.attributes),
    ...span.links.map((link) => link.attributes),
  ]) {
    for (const [key, value] of Object.entries(attributes ?? {})) {
      if (attributes !== undefined && value !== undefined && key !== SCRUBBED_NOTES_KEY) {
        attributes[key] = cutValue(value, limit)
      }
    }
  }
}

function cutValue(value: AttributeValue, limit: number): AttributeValue {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item.slice(0, limit) : item)) as AttributeValue
  }
  return typeof value === 'string' ? value.slice(0, limit) : value
}

/** Goes before processors that would otherwise see a span ahead of the export pass, as under tail sampling. */
export class ExportPreparationProcessor implements SpanProcessor {
  private readonly limit: number | undefined

  constructor(limit: number | undefined) {
    this.limit = limit
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  onEnd(span: ReadableSpan): void {
    prepareSpanForExport(span, this.limit)
  }

  onStart(): void {
    return undefined
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
