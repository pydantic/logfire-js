/**
 * Internal helpers for opening spans on the `pydantic-evals` OTel scope while
 * reusing logfire-js's formatter, scrubber, and JSON-schema-aware attribute
 * serializer.
 *
 * Petyo's review of #104 flagged hand-rolled formatting and JSON-schema
 * synthesis as a regression vs. the existing logfire-js infra. This module is
 * the seam: it goes through `logfireFormatWithExtras` and `serializeAttributes`
 * exactly the same way the public `span()` / `startSpan()` do.
 */

import type { Span, Tracer } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'

import { context as ContextAPI, trace as TraceAPI } from '@opentelemetry/api'

import {
  ATTRIBUTES_LEVEL_KEY,
  ATTRIBUTES_MESSAGE_KEY,
  ATTRIBUTES_MESSAGE_TEMPLATE_KEY,
  ATTRIBUTES_SCRUBBED_KEY,
  ATTRIBUTES_SPAN_TYPE_KEY,
  ATTRIBUTES_TAGS_KEY,
  JSON_NULL_FIELDS_KEY,
  JSON_SCHEMA_KEY,
} from '../constants'
import type { ScrubbedNote } from '../AttributeScrubber'
import { beginScrubbedSpan, mergeScrubbedNotes, recordScrubbedAttributes, recordScrubbedNotes, scrubOrFail } from '../exportScrubbing'
import { logfireFormatWithExtras } from '../formatter'
import { logfireApiConfig } from '../logfireApiConfig'
import { validScrubbedNotes } from '../scrubbedNotes'
import { serializeAttributes } from '../serializeAttributes'
import { normalizeReportError, recordExceptionSafely, recordSpanException } from '../spanException'
import { EVALS_OTEL_SCOPE } from './constants'
import { valueText } from './scrubbing'

// Logfire `info` level — duplicated here to avoid importing the barrel index.ts
// (which would create a cycle once the evals barrel is re-exported).
const LEVEL_INFO = 9

// Don't cache — `getTracer()` returns a ProxyTracer that delegates to the
// current global provider. Caching would break if the provider is swapped
// (e.g. between tests).
export function getEvalsTracer(): Tracer {
  return (logfireApiConfig.tracerProvider ?? TraceAPI).getTracer(EVALS_OTEL_SCOPE)
}

// The cause of an error is an attribute too, and the schema that describes it covers the whole span.
const attributesOfSpan = new WeakMap<Span, Record<string, unknown>>()

interface EvalsSpanOptions {
  attributes?: Record<string, unknown>
  level?: number
  parentSpan?: Span
  /** Stable OTel span name, distinct from the friendly `msgTemplate`. */
  spanName?: string
  spanType?: 'log' | 'span'
  tags?: string[]
  /** Defaults to the tracer of the current configuration. */
  tracer?: Tracer
}

/**
 * Start a span on the `pydantic-evals` scope. Run a callback in its active
 * context, end the span on completion (handles thrown errors and rejected
 * promises) and return the callback's result.
 */
export function evalsSpan<R>(msgTemplate: string, opts: EvalsSpanOptions, callback: (span: Span) => R): R {
  const attributes = opts.attributes ?? {}
  const level = opts.level ?? LEVEL_INFO
  const tags = opts.tags ?? []
  const spanType = opts.spanType ?? 'span'

  const { extraAttributes, formattedMessage, newTemplate } = logfireFormatWithExtras(msgTemplate, attributes, logfireApiConfig.scrubber)

  const ctx = opts.parentSpan ? TraceAPI.setSpan(ContextAPI.active(), opts.parentSpan) : ContextAPI.active()

  const spanAttributes = {
    ...serializeAttributes({ ...attributes, ...extraAttributes }),
    [ATTRIBUTES_LEVEL_KEY]: level,
    [ATTRIBUTES_MESSAGE_KEY]: formattedMessage,
    [ATTRIBUTES_MESSAGE_TEMPLATE_KEY]: newTemplate,
    [ATTRIBUTES_SPAN_TYPE_KEY]: spanType,
    [ATTRIBUTES_TAGS_KEY]: Array.from(new Set(tags).values()),
  }
  beginScrubbedSpan(spanAttributes)
  return (opts.tracer ?? getEvalsTracer()).startActiveSpan(
    opts.spanName ?? msgTemplate,
    { attributes: spanAttributes },
    ctx,
    (span: Span) => {
      recordScrubbedAttributes(span, spanAttributes)
      attributesOfSpan.set(span, { ...attributes, ...extraAttributes })
      let result: R
      try {
        result = callback(span)
      } catch (err) {
        recordEvalsException(span, err)
        span.end()
        throw err
      }
      if (result instanceof Promise) {
        // We can't return synchronously here because the promise chain captures
        // the span's lifetime. Cast through unknown to satisfy TS — the caller
        // already knows R is a Promise type.
        return (result as Promise<unknown>).then(
          (v: unknown) => {
            span.end()
            return v
          },
          (err: unknown) => {
            recordEvalsException(span, err)
            span.end()
            throw err
          }
        ) as R
      }
      span.end()
      return result
    }
  )
}

/**
 * Set additional attributes on an already-open span, going through the same
 * serializer the platform expects (so JSON-schema sidecar attributes get added).
 */
export function setEvalsSpanAttributes(span: Span, attributes: Record<string, unknown>): void {
  attributesOfSpan.set(span, { ...attributesOfSpan.get(span), ...attributes })
  const serialized = serializeAttributes(attributes)
  // These describe every attribute of the span. The earlier attributes are not serialized again, because the
  // application can have changed or closed their values since then.
  const existing = (span as Partial<ReadableSpan>).attributes ?? {}
  const schema = { ...schemaProperties(existing), ...schemaProperties(serialized) }
  if (Object.keys(schema).length > 0) {
    serialized[JSON_SCHEMA_KEY] = JSON.stringify({ properties: schema, type: 'object' })
  }
  const nullKeys = nullFields(existing).filter((key) => !Object.hasOwn(attributes, key))
  if (nullKeys.length > 0) {
    serialized[JSON_NULL_FIELDS_KEY] = [...nullKeys, ...nullFields(serialized)]
  }
  if (existing[ATTRIBUTES_SCRUBBED_KEY] !== undefined && serialized[ATTRIBUTES_SCRUBBED_KEY] !== undefined) {
    const notes = [...validScrubbedNotes(parseSidecar(serialized, ATTRIBUTES_SCRUBBED_KEY))]
    serialized[ATTRIBUTES_SCRUBBED_KEY] = mergeScrubbedNotes(existing[ATTRIBUTES_SCRUBBED_KEY], notes)
  }
  span.setAttributes(serialized)
  recordScrubbedAttributes(span, serialized)
}

function parseSidecar(attributes: Readonly<Record<string, unknown>>, key: string): unknown {
  const text = attributes[key]
  try {
    return typeof text === 'string' ? JSON.parse(text) : undefined
  } catch {
    // An attribute length limit can cut the text.
    return undefined
  }
}

function schemaProperties(attributes: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return (parseSidecar(attributes, JSON_SCHEMA_KEY) as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
}

function nullFields(attributes: Readonly<Record<string, unknown>>): string[] {
  const keys = attributes[JSON_NULL_FIELDS_KEY]
  return Array.isArray(keys) ? (keys as string[]) : []
}

function isAttributeScalar(value: unknown): value is boolean | number | string {
  return typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string'
}

/** Set one already serialized attribute, scrubbed like the attributes that a span starts with. */
export function setScrubbedAttribute(span: Span, key: string, value: boolean | number | string): void {
  if (logfireApiConfig.scrubber.isSafeAttributeKey?.(key) === true) {
    span.setAttribute(key, value)
    return
  }
  const notes: ScrubbedNote[] = []
  const result = scrubOrFail(['attributes'], { [key]: value }, notes) as Record<string, unknown> | string
  const replacement = typeof result === 'string' ? result : result[key]
  // A scrubbing callback can return any value, and OpenTelemetry drops an attribute that is an object.
  const scrubbed = isAttributeScalar(replacement) ? replacement : valueText(replacement)
  const attributes: Record<string, typeof value> = { [key]: scrubbed }
  if (notes.length > 0) {
    const existing = (span as Partial<ReadableSpan>).attributes?.[ATTRIBUTES_SCRUBBED_KEY]
    attributes[ATTRIBUTES_SCRUBBED_KEY] = mergeScrubbedNotes(existing, notes)
  }
  span.setAttributes(attributes)
  recordScrubbedAttributes(span, attributes)
}

/** Record an error like the public API does. Failing cases are results, so they do not open issues in Logfire. */
export function recordEvalsException(span: Span, err: unknown): void {
  recordSpanException(span, err, attributesOfSpan.get(span), { fingerprint: false })
}

/** Record an error as an event only, for a span that already reports another error. */
export function recordEvalsExceptionEvent(span: Span, err: unknown): void {
  const notes: ScrubbedNote[] = []
  recordExceptionSafely(span, normalizeReportError(err).recordExceptionValue, err, notes)
  recordScrubbedNotes(span, notes)
}
