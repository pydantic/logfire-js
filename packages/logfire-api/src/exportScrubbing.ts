import type { HrTime, Span } from '@opentelemetry/api'
import { diag, SpanStatusCode } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE } from '@opentelemetry/semantic-conventions'

import type { JsonPath, ScrubbedNote } from './AttributeScrubber'
import { hasDatabaseSystem, isDatabaseTextKey, nestedName, usesKeyValueStore } from './AttributeScrubber'
import { ATTRIBUTES_SCRUBBED_KEY } from './constants'
import { MAX_EXCEPTION_TEXT_LENGTH, scrubExceptionText } from './exceptionText'
import { logfireApiConfig } from './logfireApiConfig'
import { setOwn } from './ownRecord'
import { addScrubbedNotes, scrubbedText, SCRUBBING_FAILED_VALUE, validScrubbedNotes } from './scrubbedNotes'
import { truncateString } from './truncateString'

const EXCEPTION_TEXT_KEYS = new Set<string>([ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE])
const STATUS_MESSAGE_KEY = 'message'
const MAX_EXISTING_NOTES_LENGTH = 200_000

// Values the logfire API already scrubbed, keyed by the span's own attribute record. Tracking them
// here, rather than recognizing replacement text, keeps a scrubbing callback to one run per value
// and stops a value from claiming to be scrubbed already.
const scrubbedAtCreation = new WeakMap<object, Map<string, unknown>>()
// Span processors see a span in `onStart` before `tracer.startSpan` returns, so the attributes being
// started with are exposed here from `beginScrubbedSpan` until the API records them on the span.
// The entries are listed once, because tail sampling can replay the start of every open span of a trace
// while one span is being created.
let creation: { attributes: Readonly<Record<string, unknown>>; entries: [string, unknown][] } | undefined

export { MAX_EXCEPTION_TEXT_LENGTH } from './exceptionText'

export interface ExportScrubbingOptions {
  /** Attribute values the caller already passed through the scrubber. Keys whose value is unchanged are skipped. */
  alreadyScrubbed?: Readonly<Record<string, unknown>>
  /**
   * Span attribute keys that a runtime package sets from SDK-owned values, such as browser session
   * ids. Event and link attributes are always scrubbed, since the SDK does not set these keys there.
   * Keys the application declares through `scrubbing.safeKeys` are skipped everywhere regardless.
   */
  isSafeKey?: (key: string) => boolean
  /**
   * Span attribute key prefixes, ending in a separator, whose remainder is an application-chosen
   * name, such as `logfire.session.`. Only the remainder is matched against the scrubbing patterns.
   */
  namespacePrefixes?: readonly string[]
}

/**
 * The structural subset of the OpenTelemetry SDK log record that scrubbing needs. Typed locally so
 * this package does not depend on `@opentelemetry/sdk-logs`.
 */
export interface ScrubbableLogRecord {
  readonly attributes: Record<string, unknown>
  readonly body?: unknown
  setAttribute(key: string, value?: unknown): unknown
  setBody(body: never): unknown
}

/** Remember attribute values that the logfire API scrubbed before handing them to `span`. */
export function recordScrubbedAttributes(span: unknown, attributes: Readonly<Record<string, unknown>>): void {
  if (creation?.attributes === attributes) {
    creation = undefined
  }
  const target = (span as Partial<ReadableSpan> | undefined)?.attributes
  if (target === undefined) {
    return
  }
  recordKnownValues(target, Object.entries(attributes))
}

function recordKnownValues(target: object, entries: Iterable<[string, unknown]>): void {
  let known = scrubbedAtCreation.get(target)
  if (known === undefined) {
    known = new Map()
    scrubbedAtCreation.set(target, known)
  }
  for (const [key, value] of entries) {
    known.set(key, value)
  }
}

/**
 * Record an exception event with scrubbed text. The API does this itself because an application can use
 * it with a tracer provider that has no export pass.
 *
 * @param record Receives the scrubbed text, or `undefined` when the original can be recorded as it is.
 */
export function recordScrubbedException(
  span: unknown,
  text: ExceptionText,
  notes: ScrubbedNote[],
  record: (scrubbed: ExceptionText | undefined) => void
): void {
  const events = () => (span as Partial<ReadableSpan>).events
  const previous = events()?.at(-1)
  const attributes: Record<string, unknown> = {
    ...(text.message === undefined ? {} : { [ATTR_EXCEPTION_MESSAGE]: text.message }),
    ...(text.stack === undefined ? {} : { [ATTR_EXCEPTION_STACKTRACE]: text.stack }),
  }
  scrubAttributes(attributes, ['otel_events', events()?.length ?? 0, 'attributes'], notes, {})
  const scrubbed: ExceptionText = {}
  if (text.message !== undefined) {
    scrubbed.message = exceptionTextOf(attributes[ATTR_EXCEPTION_MESSAGE])
  }
  if (text.stack !== undefined) {
    scrubbed.stack = exceptionTextOf(attributes[ATTR_EXCEPTION_STACKTRACE])
  }
  record(scrubbed.message === text.message && scrubbed.stack === text.stack ? undefined : scrubbed)
  // An ended span and an event limit both drop the event.
  const event = events()?.at(-1)
  if (event?.attributes !== undefined && event !== previous) {
    recordKnownValues(event.attributes, Object.entries(event.attributes))
  }
}

// Text is already limited, except under a key that the application declared as safe.
function exceptionTextOf(scrubbed: unknown): string {
  return typeof scrubbed === 'string' ? scrubbed : truncateString(scrubbedText(scrubbed), MAX_EXCEPTION_TEXT_LENGTH)
}

export interface ExceptionText {
  message?: string
  stack?: string
}

/** Set an error status with a scrubbed message. */
export function setScrubbedErrorStatus(span: Span, message: string, notes: ScrubbedNote[]): void {
  span.setStatus({ code: SpanStatusCode.ERROR, message: scrubStatusMessage(message, notes) })
  const status = (span as Partial<ReadableSpan>).status
  if (status?.message !== undefined) {
    recordKnownValues(status, [[STATUS_MESSAGE_KEY, status.message]])
  }
}

/** Add the notes of values that are not span attributes to the span, after the notes of its attributes. */
export function recordScrubbedNotes(span: Span, notes: ScrubbedNote[]): void {
  if (notes.length > 0) {
    const attributes = (span as Partial<ReadableSpan>).attributes
    span.setAttribute(ATTRIBUTES_SCRUBBED_KEY, mergeScrubbedNotes(attributes?.[ATTRIBUTES_SCRUBBED_KEY], notes))
  }
}

function scrubStatusMessage(message: string, notes: ScrubbedNote[]): string {
  const scrubbed = scrubExceptionText(message, 'message', (text) => scrubOrFail(['otel_status_message'], text, notes))
  return truncateString(scrubbedText(scrubbed), MAX_EXCEPTION_TEXT_LENGTH)
}

/** Call before starting a span with `attributes` the logfire API already scrubbed, then record them on the span. */
export function beginScrubbedSpan(attributes: Readonly<Record<string, unknown>>): void {
  creation = { attributes, entries: Object.entries(attributes) }
}

/** For processors that copy a span in `onStart`: record the attributes the API scrubbed for it. */
export function recordScrubbedAttributesOnStart(span: Pick<ReadableSpan, 'attributes'>): void {
  const created = creation
  // A start that threw never recorded its attributes, so a later span only inherits them when they
  // are its own.
  if (created === undefined || !created.entries.every(([key, value]) => sameAttributeValue(span.attributes[key], value))) {
    return
  }
  recordKnownValues(span.attributes, created.entries)
}

/** Carry the scrubbed-value record over to a copy of a span's attribute record. */
export function copyScrubbedAttributes(from: object, to: object): void {
  const known = scrubbedAtCreation.get(from)
  if (known !== undefined) {
    scrubbedAtCreation.set(to, new Map(known))
  }
}

/**
 * Scrub a finished span in place before it reaches an exporter.
 *
 * The logfire API scrubs the attributes it is given when it creates a span, but instrumentation
 * spans, attributes set after creation, events, links, and the status message never pass through
 * that path. This pass covers all of them.
 */
export function scrubSpanForExport(span: ReadableSpan, options: ExportScrubbingOptions = {}): void {
  const notes: ScrubbedNote[] = []
  const known = new Map(scrubbedAtCreation.get(span.attributes))
  for (const [key, value] of Object.entries(options.alreadyScrubbed ?? {})) {
    known.set(key, value)
  }
  scrubAttributes(span.attributes, ['attributes'], notes, options, known)
  span.events.forEach((event, index) => {
    if (event.attributes !== undefined) {
      scrubAttributes(event.attributes, ['otel_events', index, 'attributes'], notes, {}, scrubbedAtCreation.get(event.attributes))
    }
  })
  span.links.forEach((link, index) => {
    if (link.attributes !== undefined) {
      scrubAttributes(link.attributes, ['links', index, 'attributes'], notes, {})
    }
  })
  // An error status repeats the exception message, so it is scrubbed like the message attribute.
  const statusMessage = span.status.message
  if (
    statusMessage !== undefined &&
    statusMessage !== '' &&
    scrubbedAtCreation.get(span.status)?.get(STATUS_MESSAGE_KEY) !== statusMessage
  ) {
    const scrubbed = scrubStatusMessage(statusMessage, notes)
    if (scrubbed !== statusMessage) {
      span.status.message = scrubbed
    }
  }
  if (notes.length > 0) {
    setOwn(span.attributes, ATTRIBUTES_SCRUBBED_KEY, mergeScrubbedNotes(span.attributes[ATTRIBUTES_SCRUBBED_KEY], notes))
  }
}

/**
 * Return a scrubbed copy of `span` for output that runs before the export pass, such as a console
 * exporter. `span` itself is left for the export pass to scrub.
 */
export function scrubbedSpanCopy(span: ReadableSpan, options: ExportScrubbingOptions = {}): ReadableSpan {
  const copyRecord = <T extends object>(record: T): T => {
    const copied = { ...record }
    copyScrubbedAttributes(record, copied)
    return copied
  }
  // Inheriting from the span keeps its methods and getters, such as `spanContext()` and `duration`.
  const copy = Object.create(span, {
    attributes: { enumerable: true, value: copyRecord(span.attributes) },
    events: {
      enumerable: true,
      value: span.events.map((event) => ({ ...event, ...(event.attributes ? { attributes: copyRecord(event.attributes) } : {}) })),
    },
    status: { enumerable: true, value: copyRecord(span.status) },
    links: {
      enumerable: true,
      value: span.links.map((link) => ({ ...link, ...(link.attributes ? { attributes: { ...link.attributes } } : {}) })),
    },
  }) as ReadableSpan
  scrubSpanForExport(copy, options)
  return copy
}

interface EmittedLogRecord {
  readonly body: unknown
  owner?: ScrubbableLogRecord
  readonly scrubber: typeof logfireApiConfig.scrubber
  readonly texts: ReadonlyMap<string, unknown>
}

// Keyed by the timestamp array, which the OpenTelemetry SDK keeps by reference. A record that a processor or
// a callback emits in the meantime has another one, and so does every record of another copy of this module:
// both are scrubbed in full.
const emittedLogRecords = new WeakMap<object, EmittedLogRecord>()

/**
 * Emit a log record that `scrubber` scrubbed already, because its logger provider can belong to the
 * application. The export pass then skips the texts that are still the same.
 *
 * @param emit Must pass its argument on as the `timestamp` of the record.
 */
export function emitScrubbedLogRecord(
  record: Readonly<{ attributes: Readonly<Record<string, unknown>>; body: unknown; scrubber: typeof logfireApiConfig.scrubber }>,
  emit: (timestamp: HrTime) => void
): void {
  const now = Date.now()
  const timestamp: HrTime = [Math.trunc(now / 1000), (now % 1000) * 1_000_000]
  emittedLogRecords.set(timestamp, {
    body: record.body,
    scrubber: record.scrubber,
    // Copied, because a logger can change the attributes that it receives. Only text, because the content of an
    // object can change as well.
    texts: new Map(Object.entries(record.attributes).filter(([, value]) => typeof value === 'string')),
  })
  try {
    emit(timestamp)
  } finally {
    emittedLogRecords.delete(timestamp)
  }
}

function findEmittedLogRecord(logRecord: ScrubbableLogRecord): EmittedLogRecord | undefined {
  const { hrTime } = logRecord as { hrTime?: unknown }
  const emitted = typeof hrTime === 'object' && hrTime !== null ? emittedLogRecords.get(hrTime) : undefined
  if (emitted === undefined) {
    return undefined
  }
  // A processor can emit a copy with the same timestamp.
  emitted.owner ??= logRecord
  return emitted.owner === logRecord ? emitted : undefined
}

function canSkipTexts(emitted: EmittedLogRecord, logRecord: ScrubbableLogRecord): boolean {
  // A statement is scrubbed in another way once its database is known to be a key-value store.
  const hasOtherDatabase = usesKeyValueStore(logRecord.attributes) && !usesKeyValueStore(Object.fromEntries(emitted.texts))
  return emitted.scrubber === logfireApiConfig.scrubber && !hasOtherDatabase
}

function noteId({ matched_substring, path }: ScrubbedNote): string {
  return JSON.stringify([matched_substring, path])
}

/** Scrub an OpenTelemetry log record's attributes and body before the batch processor queues it. */
export function scrubLogRecordForExport(logRecord: ScrubbableLogRecord): void {
  const notes: ScrubbedNote[] = []
  const attributes = { ...logRecord.attributes }
  const emitted = findEmittedLogRecord(logRecord)
  const known = emitted !== undefined && canSkipTexts(emitted, logRecord) ? emitted : undefined
  scrubAttributes(attributes, ['attributes'], notes, {}, known?.texts)
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== logRecord.attributes[key]) {
      logRecord.setAttribute(key, value)
    }
  }
  if (logRecord.body !== undefined && !(typeof logRecord.body === 'string' && logRecord.body === known?.body)) {
    const body = scrubOrFail(['log_body'], logRecord.body, notes)
    if (body !== logRecord.body) {
      logRecord.setBody(body as never)
    }
  }
  // A value that is scrubbed again matches the same pattern as before, also in its replacement text.
  const existing = logRecord.attributes[ATTRIBUTES_SCRUBBED_KEY]
  const existingIds = new Set(notes.length === 0 ? [] : parseScrubbedNotes(existing).map(noteId))
  const newNotes = notes.filter((note) => !existingIds.has(noteId(note)))
  if (newNotes.length > 0) {
    logRecord.setAttribute(ATTRIBUTES_SCRUBBED_KEY, mergeScrubbedNotes(existing, newNotes))
  }
}

// Typed as a plain record because log attributes can hold nested maps that span `Attributes` cannot.
function scrubAttributes(
  attributes: Record<string, unknown>,
  path: JsonPath,
  notes: ScrubbedNote[],
  options: ExportScrubbingOptions,
  alreadyScrubbed?: ReadonlyMap<string, unknown>
): void {
  const isKeyValueStore = usesKeyValueStore(attributes)
  for (const [key, value] of Object.entries(attributes)) {
    const isCommand = isKeyValueStore && isDatabaseTextKey(key)
    // The scrubber leaves numbers and booleans alone.
    if (
      value === null ||
      value === undefined ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      key === ATTRIBUTES_SCRUBBED_KEY ||
      options.isSafeKey?.(key) === true ||
      logfireApiConfig.scrubber.isSafeAttributeKey?.(key) === true ||
      (alreadyScrubbed?.has(key) === true &&
        sameAttributeValue(value, alreadyScrubbed.get(key)) &&
        // The system can be set after the command, which then looked like SQL when it was scrubbed.
        !(isCommand && !hasDatabaseSystem(alreadyScrubbed)))
    ) {
      continue
    }
    const prefix = options.namespacePrefixes?.find((candidate) => key.length > candidate.length && key.startsWith(candidate))
    const [scrubPath, scrubKey] =
      prefix === undefined ? [path, key] : [[...path, prefix.slice(0, -1)], nestedName(logfireApiConfig.scrubber, key.slice(prefix.length))]
    const scrub = (input: unknown): unknown => {
      const scrubbed = scrubOrFail(
        scrubPath,
        isCommand ? { 'db.system': 'redis', [key]: input } : Object.fromEntries([[scrubKey, input]]),
        notes
      ) as Record<string, unknown> | string
      // The scrubber can replace the name too, but an attribute keeps the name that instrumentation gave it.
      return typeof scrubbed === 'string' ? scrubbed : Object.values(scrubbed).at(-1)
    }
    const next =
      typeof value === 'string' && EXCEPTION_TEXT_KEYS.has(key)
        ? scrubExceptionText(value, key === ATTR_EXCEPTION_STACKTRACE ? 'stack' : 'message', scrub)
        : scrub(value)
    if (!sameAttributeValue(value, next)) {
      setOwn(attributes, key, next)
    }
  }
}

/** Scrub `value`, replacing it when an application's scrubbing callback throws. */
export function scrubOrFail(path: JsonPath, value: unknown, notes: ScrubbedNote[]): unknown {
  try {
    const [scrubbed, valueNotes] = logfireApiConfig.scrubber.scrubValue(path, value)
    notes.push(...valueNotes)
    return scrubbed
  } catch {
    // A failing scrubber must not end the span or export the value it was asked about.
    diag.error('logfire: scrubbing failed before export with an error, which can quote the value and is not logged')
    return SCRUBBING_FAILED_VALUE
  }
}

function sameAttributeValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => item === b[index])
  }
  return a === b
}

function parseScrubbedNotes(existing: unknown): ScrubbedNote[] {
  if (typeof existing === 'string' && existing.length <= MAX_EXISTING_NOTES_LENGTH) {
    try {
      return [...validScrubbedNotes(JSON.parse(existing))]
    } catch {
      // An unparseable note list is replaced rather than exported alongside the new notes.
    }
  }
  return []
}

export function mergeScrubbedNotes(existing: unknown, notes: ScrubbedNote[]): string {
  const merged: ScrubbedNote[] = []
  addScrubbedNotes(merged, parseScrubbedNotes(existing))
  addScrubbedNotes(merged, notes)
  return JSON.stringify(merged)
}
