import type { Attributes, Context } from '@opentelemetry/api'
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-web'
import { LogfireAttributeScrubber } from 'logfire'

import { replaceUrlsInText } from '../../../shared/browserUrlText'

function sanitizeUrl(value: string, protocols = /^https?:$/u): string {
  try {
    // A fixed base lets URL parse relative targets and protocol-relative URLs without
    // depending on the current page. Rebuilding from origin/pathname omits credentials.
    const base = 'https://logfire.invalid'
    let url: URL
    let absolute = true
    try {
      url = new URL(value)
    } catch {
      absolute = false
      url = new URL(value, base)
    }
    if (!protocols.test(url.protocol)) {
      return '[REDACTED]'
    }
    const origin = absolute || url.origin !== base ? url.origin : ''
    return `${origin}${url.pathname}`
  } catch {
    return '[REDACTED]'
  }
}

const URL_ATTRIBUTE_KEYS = new Set(['http.url', 'url.full', 'http.target', 'http.referrer'])
const REDACTED = '[REDACTED]'
const MARKER_PREFIX = '[Scrubbed due to '
const ATTR_SCRUBBED = 'logfire.scrubbed'
const ATTR_EXCEPTION_STACKTRACE = 'exception.stacktrace'
// JSON with the message and stack of each report evaluator that threw.
const ATTR_EVALUATOR_FAILURES = 'logfire.experiment.report_evaluator_failures'
const URL_TEXT_ATTRIBUTES = new Set(['exception.message', 'http.status_text', ATTR_EXCEPTION_STACKTRACE])

// A suffix rule rather than a fixed list, so a new URL attribute such as `web_vital.lcp.url` cannot
// skip sanitization by omission.
function isUrlAttribute(key: string): boolean {
  return URL_ATTRIBUTE_KEYS.has(key) || key.endsWith('.url')
}

function sanitizeTextUrl(url: string): string {
  // Relative frame paths must still match the path in the source map.
  if (!url.startsWith('//') && !/^[a-z][\w+.-]*:/iu.test(url)) {
    return url.split(/[?#]/u, 1)[0] ?? ''
  }
  // Browsers name the socket URL in connection errors, where its host helps to find the cause.
  return sanitizeUrl(url, /^(?:https?|wss?):$/u)
}

function sanitizeText(text: string, stackTrace = false): string {
  return replaceUrlsInText(text, sanitizeTextUrl, stackTrace)
}

// Cause keys can also appear in schema properties and scrubbing paths. Drop entries whose
// keys need redaction instead of merging distinct requests under the same sanitized key.
function sanitizeExceptionJson(value: string): string {
  try {
    const sanitized: unknown = JSON.parse(value, (key, item: unknown) => {
      if (sanitizeText(key) !== key) {
        return undefined
      }
      return typeof item === 'string' ? sanitizeText(item, key === 'stacktrace' || key === 'error_stacktrace') : item
    })
    return JSON.stringify(sanitized)
  } catch {
    // OpenTelemetry can truncate the serialized attribute.
    return '[REDACTED]'
  }
}

function containsExceptionJson(key: string, value: string): boolean {
  if (key === 'exception.cause' || key === ATTR_EVALUATOR_FAILURES) {
    return true
  }
  return (key === 'logfire.json_schema' || key === ATTR_SCRUBBED) && value.includes('exception.cause')
}

interface Rewrite {
  original: string
  sanitized: string
}

// A word in a removed query, or one split by an encoded space, can be the only sign that the rest of
// a value is sensitive. The originals are kept here, off the span, so that custom processors only see
// sanitized URLs while the export pass can still scrub the text as it was recorded.
const rewrites = new WeakMap<object, Map<string, Rewrite>>()
const STATUS_MESSAGE_KEY = 'message'

function rewrite(target: object, key: string, original: string, sanitize: (value: string) => string): string {
  const known = rewrites.get(target)
  if (known?.get(key)?.sanitized === original) {
    return original
  }
  const sanitized = sanitize(original)
  if (sanitized !== original) {
    rewrites.set(target, (known ?? new Map<string, Rewrite>()).set(key, { original, sanitized }))
  }
  return sanitized
}

function sanitizeTextAttribute(key: string, value: string): string {
  return containsExceptionJson(key, value) ? sanitizeExceptionJson(value) : sanitizeText(value, key === ATTR_EXCEPTION_STACKTRACE)
}

// `logfire` records a `URL` object as JSON text. Its quotes would make the URL look relative, and the
// message has the URL without them.
function unquoteUrl(recorded: string): string {
  if (!recorded.startsWith('"')) {
    return recorded
  }
  try {
    return String(JSON.parse(recorded))
  } catch {
    // Text that the application quoted itself, or a value that OpenTelemetry truncated.
    return withoutOuterQuotes(recorded)
  }
}

function withoutOuterQuotes(text: string): string {
  return text.replace(/^"|"$/gu, '')
}

function sanitizeUrlAttribute(recorded: string): string {
  const value = unquoteUrl(recorded)
  // The logfire API scrubs attributes before a span starts, and parsing its marker would encode it.
  return value.startsWith(MARKER_PREFIX) ? sanitizeTextUrl(sanitizeText(value)) : sanitizeUrl(value)
}

const REMOVED_URL_KEYS = new Set(['url.query', 'url.fragment'])
const NESTED_URL_PATTERN = /"(http\.url|url\.full|http\.target|http\.referrer|url\.query|url\.fragment)"\s*:\s*"((?:[^"\\]|\\.)*)/gu

function sanitizeEscapedUrl(value: string): string {
  try {
    return JSON.stringify(sanitizeUrlAttribute(String(JSON.parse(`"${value}"`)))).slice(1, -1)
  } catch {
    return REDACTED
  }
}

/** For text that is not complete JSON, such as a message or a value that OpenTelemetry truncated. */
function sanitizeQuotedUrls(text: string): string {
  return text.replace(NESTED_URL_PATTERN, (_match, key: string, value: string) => {
    return `"${key}":"${REMOVED_URL_KEYS.has(key) ? REDACTED : sanitizeEscapedUrl(value)}`
  })
}

/**
 * `logfire` serializes objects before a span starts. The scrubber leaves the standard URL keys to
 * this policy at every depth, so it has to reach them there too. It returns `undefined` for text that
 * is not complete JSON.
 */
function sanitizeNestedUrls(value: string): string | undefined {
  if (!/^[[{]/u.test(value) || value.search(NESTED_URL_PATTERN) === -1) {
    return value
  }
  try {
    return JSON.stringify(
      JSON.parse(value, (key, item: unknown) => {
        if (REMOVED_URL_KEYS.has(key)) {
          return undefined
        }
        if (!URL_ATTRIBUTE_KEYS.has(key)) {
          return item
        }
        return typeof item === 'string' ? sanitizeUrlAttribute(item) : undefined
      })
    )
  } catch {
    return undefined
  }
}

// The formatter shortens a value of about 2,000 characters.
const MAX_WHOLE_VALUE_LENGTH = 1_000
const MIN_DISTINCT_LENGTH = 4

const WORD_CHARACTER = String.raw`[\p{L}\p{N}_]`

/** A query such as `e` is also a part of ordinary words, so a value next to another word character stays. */
function replaceWholeWords(text: string, value: string, replacement: string): string {
  const isWordCharacter = new RegExp(WORD_CHARACTER, 'u')
  const characters = Array.from(value)
  const before = isWordCharacter.test(characters[0] ?? '') ? `(^|[^\\p{L}\\p{N}_])` : '()'
  const after = isWordCharacter.test(characters.at(-1) ?? '') ? `(?!${WORD_CHARACTER})` : ''
  const literal = value.replace(/[$()*+./?[\\\]^{|}]/gu, String.raw`\$&`)
  return text.replace(new RegExp(`${before}${literal}${after}`, 'gu'), (_match, preceding: string) => `${preceding}${replacement}`)
}

/** The message repeats the value of each attribute that its template names. */
function sanitizeMessage(attributes: Attributes): void {
  const message = attributes['logfire.msg']
  const template = attributes['logfire.msg_template']
  if (typeof message !== 'string' || typeof template !== 'string') {
    return
  }
  const fields = new Set(Array.from(template.matchAll(/\{([^{}:]*)/gu), ([, field = '']) => field.replace(/=$/u, '')))
  const repeated = Object.entries(attributes)
    .filter((entry): entry is [string, string] => {
      const [key, value] = entry
      return typeof value === 'string' && value !== '' && (isUrlAttribute(key) || REMOVED_URL_KEYS.has(key)) && fields.has(key)
    })
    // The message has a `URL` object as text, and a string as it was recorded.
    .flatMap(([key, value]) => [...new Set([unquoteUrl(value), withoutOuterQuotes(value)])].map((copy) => [key, copy] as const))
    .filter(([, value]) => value !== '')
    // A full URL first, because it can contain the query that another field repeats.
    .sort(([, a], [, b]) => b.length - a.length)
  let sanitized = sanitizeQuotedUrls(message)
  for (const [key, value] of repeated) {
    const replacement = REMOVED_URL_KEYS.has(key) ? REDACTED : sanitizeUrlAttribute(value)
    if (value.length > MAX_WHOLE_VALUE_LENGTH && !message.includes(value)) {
      // Part of the value is in the message, and where it starts and ends is unknown.
      attributes['logfire.msg'] = template
      return
    }
    sanitized =
      value.length < MIN_DISTINCT_LENGTH ? replaceWholeWords(sanitized, value, replacement) : sanitized.replaceAll(value, () => replacement)
  }
  attributes['logfire.msg'] = repeated.length === 0 ? sanitized : sanitizeText(sanitized)
}

function sanitizeAttributes(attributes: Attributes): void {
  sanitizeMessage(attributes)
  for (const key of Object.keys(attributes)) {
    const value = attributes[key]
    if (isUrlAttribute(key)) {
      if (typeof value !== 'string') {
        Reflect.deleteProperty(attributes, key)
      } else if (URL_ATTRIBUTE_KEYS.has(key)) {
        // The URL policy alone governs the standard keys, so a query never redacts their path.
        attributes[key] = sanitizeUrlAttribute(value)
      } else {
        attributes[key] = rewrite(attributes, key, value, sanitizeUrlAttribute)
      }
    } else if (typeof value === 'string' && (URL_TEXT_ATTRIBUTES.has(key) || containsExceptionJson(key, value))) {
      attributes[key] = rewrite(attributes, key, value, (text) => sanitizeTextAttribute(key, text))
    } else if (typeof value === 'string' && !key.startsWith('logfire.msg')) {
      // The scrubber reads incomplete JSON as plain text, so it needs the text as it was recorded.
      attributes[key] = sanitizeNestedUrls(value) ?? rewrite(attributes, key, value, sanitizeQuotedUrls)
    }
  }
  Reflect.deleteProperty(attributes, 'url.query')
  Reflect.deleteProperty(attributes, 'url.fragment')
}

interface RestoredValue extends Rewrite {
  key: string
  /** Where scrubbing notes locate the value. */
  path: readonly unknown[]
  target: Record<string, unknown>
}

function restoreOriginals(target: object | undefined, path: readonly unknown[], isStatus = false): RestoredValue[] {
  const known = target === undefined ? undefined : rewrites.get(target)
  if (known === undefined) {
    return []
  }
  // The batch queue can hold the span for a while, and the originals can contain credentials.
  rewrites.delete(target as object)
  const record = target as Record<string, unknown>
  const restored: RestoredValue[] = []
  for (const [key, { original, sanitized }] of known) {
    // A custom processor may have replaced the value since, and its replacement wins.
    if (record[key] === sanitized) {
      record[key] = original
      restored.push({ key, original, path: isStatus ? path : [...path, key], sanitized, target: record })
    }
  }
  return restored
}

// `logfire` writes this instead of the text that a custom pattern matched.
const CUSTOM_PATTERN_LABEL = 'custom pattern'

function isDefaultMatch(text: string): boolean {
  if (text === CUSTOM_PATTERN_LABEL) {
    return true
  }
  // The trailing space keeps the scrubber from exempting a value that is only the matched word.
  const [, notes] = new LogfireAttributeScrubber().scrubValue([], `${text} `)
  return notes[0]?.matched_substring === text
}

interface ScrubbingNote {
  matched_substring?: unknown
  path?: unknown
}

// Applications can set the notes attribute themselves, so its shape is not guaranteed.
function parseNotes(value: unknown): (ScrubbingNote | null)[] {
  try {
    const notes: unknown = JSON.parse(String(value))
    return Array.isArray(notes) ? (notes as (ScrubbingNote | null)[]) : []
  } catch {
    return []
  }
}

/**
 * Scrubbing markers and notes quote the matched text. The default patterns match only field names,
 * but a custom pattern can match a value, which must not come back from a URL part that was removed.
 */
function maskRemovedMatches(span: ReadableSpan, restored: readonly RestoredValue[]): void {
  const { attributes } = span
  const notes = parseNotes(attributes[ATTR_SCRUBBED])
  const removed = new Set<string>()
  for (const note of notes) {
    const match = note?.matched_substring
    const notePath = note?.path
    // The scrubber decodes JSON text, so the match may not occur literally in the original. The note's
    // path identifies the value instead.
    if (
      typeof match === 'string' &&
      Array.isArray(notePath) &&
      restored.some(({ path, sanitized }) => path.every((part, index) => part === notePath[index]) && !sanitized.includes(match)) &&
      !isDefaultMatch(match)
    ) {
      removed.add(match)
    }
  }
  if (removed.size === 0) {
    return
  }
  for (const note of notes) {
    if (note !== null && removed.has(note.matched_substring as string)) {
      note.matched_substring = REDACTED
    }
  }
  attributes[ATTR_SCRUBBED] = JSON.stringify(notes)
  // The logfire API may have scrubbed other copies of the text when it created the span.
  for (const target of new Set<Record<string, unknown>>([attributes, ...restored.map((value) => value.target)])) {
    for (const [key, value] of Object.entries(target)) {
      if (typeof value === 'string' && value.includes(MARKER_PREFIX)) {
        target[key] = [...removed].reduce(
          (text, match) =>
            text
              .replaceAll(`${MARKER_PREFIX}'${match}'`, `${MARKER_PREFIX}'${REDACTED}'`)
              // Nested causes hold the marker inside a JSON string.
              .replaceAll(`${MARKER_PREFIX}'${JSON.stringify(match).slice(1, -1)}'`, `${MARKER_PREFIX}'${REDACTED}'`),
          value
        )
      }
    }
  }
}

// A scrubbing callback receives the original value and can return anything built from it.
function sanitizeScrubbedValue(key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    const text = sanitizeTextAttribute(key, sanitizeQuotedUrls(value))
    return isUrlAttribute(key) ? sanitizeTextUrl(text) : text
  }
  if (Array.isArray(value)) {
    // Attribute arrays hold primitives, so anything deeper is dropped instead of traversed.
    return value.map((item: unknown) => (Array.isArray(item) ? REDACTED : sanitizeScrubbedValue(key, item)))
  }
  return typeof value === 'object' && value !== null ? REDACTED : value
}

function reapplyUrlPolicy({ key, original, sanitized, target }: RestoredValue): void {
  const value = target[key]
  if (value === original) {
    target[key] = sanitized
  } else if (isUrlAttribute(key) && typeof value !== 'string') {
    Reflect.deleteProperty(target, key)
  } else {
    target[key] = sanitizeScrubbedValue(key, value)
  }
}

/**
 * Run the export scrubbing on the values as they were before `BrowserUrlSpanProcessor` changed them,
 * then apply the URL policy again to whatever the scrubbing kept.
 */
export function scrubOriginalValues(span: ReadableSpan, scrub: () => void): void {
  const restored = [
    ...restoreOriginals(span.attributes, ['attributes']),
    ...restoreOriginals(span.status, ['otel_status_message'], true),
    ...span.events.flatMap(({ attributes }, index) => restoreOriginals(attributes, ['otel_events', index, 'attributes'])),
    ...span.links.flatMap(({ attributes }, index) => restoreOriginals(attributes, ['links', index, 'attributes'])),
  ]
  try {
    scrub()
  } finally {
    if (restored.length > 0) {
      maskRemovedMatches(span, restored)
      restored.forEach(reapplyUrlPolicy)
      // A note's path repeats the property names of JSON text, which can be URLs.
      const notes = span.attributes[ATTR_SCRUBBED]
      if (typeof notes === 'string') {
        span.attributes[ATTR_SCRUBBED] = sanitizeExceptionJson(notes)
      }
    }
  }
}

/** Remove URL credentials, queries, and fragments, including those in stack traces, before downstream processors export them. */
export class BrowserUrlSpanProcessor implements SpanProcessor {
  onStart(span: Span, _parentContext: Context): void {
    sanitizeAttributes(span.attributes)
  }

  onEnd(span: ReadableSpan): void {
    // Instrumentations can add request URLs and resource timing events after onStart.
    sanitizeAttributes(span.attributes)
    if ('status' in span && typeof span.status.message === 'string') {
      span.status.message = rewrite(span.status, STATUS_MESSAGE_KEY, span.status.message, sanitizeText)
    }
    for (const event of span.events) {
      if (event.attributes !== undefined) {
        sanitizeAttributes(event.attributes)
      }
    }
    // The export pass leaves URL attributes to this policy, so links must be covered here too.
    for (const link of span.links) {
      if (link.attributes !== undefined) {
        sanitizeAttributes(link.attributes)
      }
    }
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
