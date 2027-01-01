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
const STATUS_MESSAGE_PATH = ['otel_status_message']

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

// `logfire` records a `URL` object as JSON text, and its quotes would make the URL look relative.
function unquoteUrl(recorded: string): string | undefined {
  if (!recorded.startsWith('"')) {
    return recorded
  }
  try {
    return String(JSON.parse(recorded))
  } catch {
    return undefined
  }
}

function sanitizeUrlAttribute(recorded: string): string {
  const value = unquoteUrl(recorded)
  // The logfire API scrubs attributes before a span starts, and parsing its marker would encode it.
  if (value?.startsWith(MARKER_PREFIX) === true) {
    return sanitizeTextUrl(sanitizeText(value))
  }
  // A list or an object under a URL key is not a URL.
  return value === undefined || /^\s*[[{]/u.test(value) ? REDACTED : sanitizeUrl(value)
}

/** Whether a URL has a part that the policy removes. The policy also normalizes a URL, which hides nothing. */
function hasRemovedPart(recorded: string): boolean {
  const value = unquoteUrl(recorded)
  const sanitized = sanitizeUrlAttribute(recorded)
  if (value === undefined || value === sanitized) {
    return value === undefined
  }
  // The policy keeps an `@` in the path and removes the one after credentials.
  return sanitized === REDACTED || /[?#]/u.test(value) || value.split('@').length !== sanitized.split('@').length
}

/**
 * A list or an object under a URL name can hold other data next to its URLs. Text with spaces is not
 * a URL, and the text policy leaves out URLs that have the scheme of an application.
 */
function sanitizeTextUnderUrlName(value: string): string {
  // The text policy also normalizes a URL, which hides nothing.
  if (!/[?#@]|data:/iu.test(value)) {
    return value
  }
  const text = sanitizeText(value)
  const scheme = text.indexOf(':')
  const canHoldRemovedPart = scheme !== -1 && (/[?#]/u.test(text) || text.includes('@', scheme))
  return canHoldRemovedPart && !/\s/u.test(text) ? sanitizeUrlAttribute(value) : text
}

const REMOVED_URL_KEYS = new Set(['url.query', 'url.fragment'])
const NESTED_URL_PATTERN = /"(?:[^"]*\.url|url\.full|http\.target|http\.referrer|url\.query|url\.fragment)"\s*:/gu

interface NestedUrls {
  isChanged: boolean
  names: number
}

function sanitizeMember(key: string, value: unknown, isUnderUrlName: boolean, found: NestedUrls): unknown {
  const isUrl = isUrlAttribute(key)
  if (isUrl) {
    found.names += 1
  }
  if (typeof value === 'string') {
    let sanitized = value
    if (isUrl) {
      sanitized = hasRemovedPart(value) ? sanitizeUrlAttribute(value) : value
    } else if (isUnderUrlName) {
      sanitized = sanitizeTextUnderUrlName(value)
    }
    found.isChanged ||= sanitized !== value
    return sanitized
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => sanitizeMember('', item, isUnderUrlName || isUrl, found))
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }
  const kept = Object.entries(value).filter(([name]) => !REMOVED_URL_KEYS.has(name))
  return Object.fromEntries(kept.map(([name, item]) => [name, sanitizeMember(name, item, isUnderUrlName || isUrl, found)]))
}

/**
 * `logfire` serializes objects before a span starts, so the policy reads the URL keys inside
 * JSON text. Where a URL ends in incomplete JSON is not certain, so the whole value is redacted.
 */
function sanitizeNestedUrls(value: string): string {
  if (!/^\s*[[{]/u.test(value) || value.search(NESTED_URL_PATTERN) === -1) {
    return value
  }
  try {
    const found: NestedUrls = { isChanged: false, names: 0 }
    const sanitized = sanitizeMember('', JSON.parse(value), false, found)
    // Fewer names than in the text means that a member was removed, by the policy or as a duplicate.
    const isComplete = found.names === value.match(NESTED_URL_PATTERN)?.length
    return isComplete && !found.isChanged ? value : JSON.stringify(sanitized)
  } catch {
    return REDACTED
  }
}

function urlPolicy(key: string, value: string): (value: string) => string {
  if (isUrlAttribute(key)) {
    return sanitizeUrlAttribute
  }
  return URL_TEXT_ATTRIBUTES.has(key) || containsExceptionJson(key, value) ? (text) => sanitizeTextAttribute(key, text) : sanitizeNestedUrls
}

function isChangedByPolicy(key: string, value: unknown): boolean {
  if (value === undefined || value === '') {
    return false
  }
  if (REMOVED_URL_KEYS.has(key)) {
    return true
  }
  if (isUrlAttribute(key)) {
    return typeof value === 'string' ? hasRemovedPart(value) : typeof value === 'object'
  }
  return typeof value === 'string' && urlPolicy(key, value)(value) !== value
}

function endsWithKey(path: string, keys: ReadonlySet<string>): boolean {
  return [...keys].some((key) => path === key || path.endsWith(`.${key}`))
}

// A copy of the page location or of a `URL` object has these names.
const REMOVED_URL_PARTS = new Set([...REMOVED_URL_KEYS, 'url.search', 'url.hash', 'url.searchParams', 'url.username', 'url.password'])
const WALKED_URL_KEYS = new Set([...URL_ATTRIBUTE_KEYS, 'url.href'])

/** Whether the names that lead to a value inside an object spell a URL attribute, such as `url` and `full`. */
function isUrlPath(path: string): boolean {
  return isUrlAttribute(path) || endsWithKey(path, WALKED_URL_KEYS)
}

interface Template {
  /** The names of the fields, between the texts. */
  fields: string[]
  texts: string[]
}

/** Reads a template as the formatter does. */
function parseTemplate(template: string): Template {
  const fields: string[] = []
  const texts: string[] = []
  let text = ''
  let end = 0
  for (const match of template.matchAll(/\{\{|\}\}|\{([^{}:]*)(?::[^{}]*)?\}/gu)) {
    text += template.slice(end, match.index)
    end = match.index + match[0].length
    const [token, name] = match
    if (name === undefined) {
      text += token.charAt(0)
    } else {
      fields.push(name.replace(/=$/u, ''))
      texts.push(name.endsWith('=') ? text + name : text)
      text = ''
    }
  }
  texts.push(text + template.slice(end))
  return { fields, texts }
}

/** The value that a field such as `{url.full}` reads from inside an object, which the attribute holds as JSON text. */
function readWalkedValue(attributes: Attributes, name: string): unknown {
  const [first = '', ...steps] = name.split('.')
  try {
    let value: unknown = JSON.parse(String(attributes[first]))
    for (const step of steps) {
      if (typeof value !== 'object' || value === null || !Object.hasOwn(value, step)) {
        return undefined
      }
      value = (value as Record<string, unknown>)[step]
    }
    return value
  } catch {
    return undefined
  }
}

// The formatter cuts the middle out of a value of more than 2,000 characters.
const LONGEST_MESSAGE_VALUE = 2_000
// A cut value is a little shorter, and more so when the cut is next to a surrogate pair.
const SHORTEST_CUT_MESSAGE = 1_990
const KEPT_VALUE_END = 998

function printValue(value: unknown): string {
  const text = Array.isArray(value)
    ? value.map((item: unknown) => (item === null ? '' : printValue(item))).join(',')
    : typeof value === 'object' && value !== null
      ? '[object Object]'
      : String(value)
  return text.length > LONGEST_MESSAGE_VALUE ? `${text.slice(0, KEPT_VALUE_END)}...${text.slice(-KEPT_VALUE_END)}` : text
}

/** The values that the attributes show for a field. */
function recordedValues(attributes: Attributes, name: string): unknown[] {
  // Another span processor can have added the attribute after the formatter read from inside the object.
  const values = [readWalkedValue(attributes, name)]
  if (Object.hasOwn(attributes, name)) {
    const value = attributes[name]
    values.push(value)
    if (typeof value === 'string' && /^["[{]/u.test(value)) {
      try {
        values.push(JSON.parse(value))
      } catch {
        // Ordinary text can start with a bracket or a quote.
      }
    }
  }
  return values.filter((value) => value !== undefined)
}

const REMOVED_PART_MARK = /[?#@]/u
const OPAQUE_URL_START = /\s{0,9}[a-z][\d+.a-z-]{0,30}:(?!\/\/)/iuy
// Long values that repeat a short pattern compare slowly, and this runs on the main thread of a page.
const LONGEST_COMPARISON = 50_000_000

/** What can stand in the place of a field: one of the texts, or other text up to a character of `endsBefore`. */
interface FieldText {
  endsBefore?: RegExp | undefined
  isUrl?: boolean
  texts: readonly string[]
}

/** Keeps all positions that the text so far can end at, so the time does not depend on how many ways there are to read the message. */
function readsAs(message: string, parts: readonly FieldText[]): boolean {
  const compared = parts.flatMap(({ texts }) => texts).reduce((sum, { length }) => sum + length, 0)
  if (compared * message.length > LONGEST_COMPARISON) {
    return false
  }
  let ends = new Uint8Array(message.length + 1)
  ends[0] = 1
  for (const { endsBefore, isUrl = false, texts } of parts) {
    const next = new Uint8Array(message.length + 1)
    let isInOther = false
    for (let position = 0; position <= message.length; position += 1) {
      if (ends[position] === 1) {
        for (const text of texts) {
          if (message.startsWith(text, position)) {
            next[position + text.length] = 1
          }
        }
        OPAQUE_URL_START.lastIndex = position
        isInOther ||= endsBefore !== undefined && !(isUrl && OPAQUE_URL_START.test(message))
      }
      if (isInOther) {
        next[position] = 1
        isInOther = endsBefore?.test(message.charAt(position)) === false
      }
    }
    ends = next
  }
  return ends[message.length] === 1
}

function isWalkedUrlField(attributes: Attributes, name: string): boolean {
  return isWalkedUrl(name) && (!Object.hasOwn(attributes, name) || readWalkedValue(attributes, name) !== undefined)
}

/** What a field under a URL name can print without a part that the policy removes. */
function cleanUrlPrints(attributes: Attributes, name: string): string[] {
  const values = recordedValues(attributes, name)
  // The print of an object says nothing about the URL in it.
  if (values.some(holdsObject)) {
    return []
  }
  const walked = isWalkedUrlChanged(name, attributes) ? [readWalkedValue(attributes, name)] : []
  return values.filter((value) => !walked.includes(value)).map(printValue)
}

/**
 * Whether the message reads as the template with a value in the place of each field, where a value is
 * either the recorded one or has no sign of a URL part that the policy removes. The recorded value of
 * another field explains such a sign only in the place of that field, because scrubbing can have
 * changed what the message shows.
 */
function showsNoRemovedPart(message: string, { fields, texts }: Template, attributes: Attributes): boolean {
  let run = 0
  const runs = fields.map((_, index) => (index > 0 && texts[index] !== '' ? (run += 1) : run))
  const urlRuns = new Set(runs.filter((_, index) => isWalkedUrlField(attributes, fields[index] ?? '')))
  const parts = fields.map((name, index): FieldText => {
    if (isWalkedUrlField(attributes, name)) {
      // The part that the formatter cuts out of a URL can be the one with the sign, and an object such as
      // `URLSearchParams` prints a text that its JSON does not have.
      const allowsOther = message.length < SHORTEST_CUT_MESSAGE && !isRemovedPath(name) && !holdsObject(readWalkedValue(attributes, name))
      return { endsBefore: allowsOther ? REMOVED_PART_MARK : undefined, isUrl: true, texts: cleanUrlPrints(attributes, name) }
    }
    // Without text between two values, a part of the URL could be taken for the other value.
    const touchesUrl = urlRuns.has(runs[index] ?? 0) && runs.filter((other) => other === runs[index]).length > 1
    const prints = touchesUrl ? [] : recordedValues(attributes, name).map(printValue)
    return { endsBefore: REMOVED_PART_MARK, texts: prints.filter((print) => REMOVED_PART_MARK.test(print)) }
  })
  return readsAs(message, withTexts(parts, texts))
}

const NOTHING = /(?!)/u

/**
 * Whether each URL field shows exactly its recorded value, set off by spaces or punctuation. Then the
 * signs in the rest of the message belong to other fields, such as an `Error`, whose text the attributes
 * do not have.
 */
function showsRecordedUrls(message: string, { fields, texts }: Template, attributes: Attributes): boolean {
  const parts = fields.map((name, index): FieldText => {
    if (!isWalkedUrlField(attributes, name)) {
      const values = recordedValues(attributes, name)
      return { endsBefore: values.some(holdsObject) ? NOTHING : REMOVED_PART_MARK, texts: values.map(printValue) }
    }
    const before = texts[index] ?? ''
    const after = texts[index + 1] ?? ''
    const isSetOff =
      (before === '' ? index === 0 : /[\s"'([]$/u.test(before)) &&
      (after === '' ? index === fields.length - 1 : /^(?:[\s"')\]]|[,.:;]\s)/u.test(after))
    const isJudged = isSetOff && !isRemovedPath(name)
    // The text of another field can contain the recorded URL, next to a URL that shows more than that.
    return { texts: isJudged ? cleanUrlPrints(attributes, name).filter((print) => print !== '' && message.split(print).length === 2) : [] }
  })
  return readsAs(message, withTexts(parts, texts))
}

function withTexts(parts: readonly FieldText[], texts: readonly string[]): FieldText[] {
  return texts.flatMap((text, index) => [...(index === 0 ? [] : parts.slice(index - 1, index)), { texts: [text] }])
}

function showsRecordedValues(message: string, { fields, texts }: Template, attributes: Attributes): boolean {
  const prints = fields.map((name) => recordedValues(attributes, name).at(-1))
  return (
    !prints.includes(undefined) &&
    message === texts.map((text, index) => `${index === 0 ? '' : printValue(prints[index - 1])}${text}`).join('')
  )
}

function holdsObject(value: unknown): boolean {
  return Array.isArray(value) ? value.some(holdsObject) : typeof value === 'object' && value !== null
}

function walkedPaths(name: string): string[] {
  const steps = name.split('.')
  return steps.map((_, index) => steps.slice(0, index + 1).join('.')).slice(1)
}

function isWalkedUrl(name: string): boolean {
  return walkedPaths(name).some((path) => isUrlPath(path) || endsWithKey(path, REMOVED_URL_PARTS))
}

function isRemovedPath(name: string): boolean {
  return walkedPaths(name).some((path) => endsWithKey(path, REMOVED_URL_PARTS))
}

/** Whether a field reads a value from inside an object under a URL name, and the policy removes a part of it. */
function isWalkedUrlChanged(name: string, attributes: Attributes): boolean {
  const value = readWalkedValue(attributes, name)
  if (!isWalkedUrl(name) || value === undefined || value === null) {
    return false
  }
  if (isRemovedPath(name)) {
    return value !== ''
  }
  const isChanged = isUrlPath(name) ? hasRemovedPart : (text: string) => sanitizeTextUnderUrlName(text) !== text
  const values: unknown[] = Array.isArray(value) ? value.flat(Number.POSITIVE_INFINITY) : [value]
  return values.some((item) => typeof item === 'string' && isChanged(item.replace(/\[Scrubbed due to '[^'?#@]*'\]/gu, '')))
}

/**
 * The message repeats the value of each field in its template. The text around a value can make it
 * ambiguous where the value ends, so a message with a value that the policy changes becomes its template.
 * Only at the start of a span is the message certain to come from the template.
 */
function sanitizeMessage(attributes: Attributes, isStart: boolean): void {
  const text = attributes['logfire.msg_template']
  const message = attributes['logfire.msg']
  if (typeof message !== 'string' || typeof text !== 'string' || message === text) {
    return
  }
  try {
    if (!canShowRemovedPart(message, text, attributes, isStart)) {
      return
    }
  } catch {
    // A value nested thousands of levels deep overflows the stack, and nothing is known about its message.
  }
  attributes['logfire.msg'] = text
}

function canShowRemovedPart(message: string, text: string, attributes: Attributes, isStart: boolean): boolean {
  const template = parseTemplate(text)
  const isChanged = template.fields.some((name) => {
    if (Object.hasOwn(attributes, name)) {
      return isChangedByPolicy(name, attributes[name])
    }
    const first = name.split('.', 1)[0] ?? ''
    return (
      Object.hasOwn(attributes, first) && (isChangedByPolicy(first, attributes[first]) || (isStart && isWalkedUrlChanged(name, attributes)))
    )
  })
  // Scrubbing can have cleaned a recorded URL and left the message as it was.
  const isUnclear = () =>
    isStart &&
    template.fields.some((name) => isWalkedUrlField(attributes, name)) &&
    !showsRecordedValues(message, template, attributes) &&
    !showsNoRemovedPart(message, template, attributes) &&
    !showsRecordedUrls(message, template, attributes)
  return isChanged || isUnclear()
}

// `sanitizeMessage` covers the message, and a schema names URL attributes without holding a URL.
function isExemptFromPolicy(key: string, value: string): boolean {
  return key === 'logfire.msg' || key === 'logfire.msg_template' || (key === 'logfire.json_schema' && !containsExceptionJson(key, value))
}

function sanitizeAttributes(attributes: Attributes, isStart = false): void {
  sanitizeMessage(attributes, isStart)
  for (const key of Object.keys(attributes)) {
    const value = attributes[key]
    if (typeof value !== 'string') {
      if (isUrlAttribute(key)) {
        Reflect.deleteProperty(attributes, key)
      }
    } else if (URL_ATTRIBUTE_KEYS.has(key)) {
      // The URL policy alone governs the standard keys, so a query never redacts their path.
      attributes[key] = sanitizeUrlAttribute(value)
    } else if (!isExemptFromPolicy(key, value)) {
      attributes[key] = rewrite(attributes, key, value, urlPolicy(key, value))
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

type Scrub = (span: ReadableSpan) => void

function isScrubbed(record: Record<string, unknown>, key: string, original: string, scrub: Scrub): boolean {
  // The database decides whether a command is scrubbed.
  const attributes: Record<string, unknown> = {
    'db.system': record['db.system'],
    'db.system.name': record['db.system.name'],
    [key]: original,
  }
  scrub({ attributes, events: [], links: [], status: {} } as unknown as ReadableSpan)
  return attributes[key] !== original
}

function restoreOriginals(target: object | undefined, path: readonly unknown[], scrub: Scrub, isStatus = false): RestoredValue[] {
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
    } else if (
      !isStatus &&
      record[key] !== undefined &&
      urlPolicy(key, original) === sanitizeNestedUrls &&
      isScrubbed(record, key, original, scrub)
    ) {
      // The edited JSON text no longer has the query that marked its other members as sensitive.
      record[key] = REDACTED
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

function isJson(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

// A scrubbing callback receives the original value and can return anything built from it.
function sanitizeScrubbedValue(key: string, value: unknown, isStatus: boolean): unknown {
  if (typeof value === 'string') {
    if (isStatus) {
      return sanitizeText(value)
    }
    if (isUrlAttribute(key)) {
      return sanitizeTextUrl(sanitizeText(value))
    }
    const policy = urlPolicy(key, value)
    if (policy !== sanitizeNestedUrls || isJson(value)) {
      return policy(value)
    }
    // A callback can turn JSON text into other text, where a query has no URL around it.
    return value.search(NESTED_URL_PATTERN) === -1 ? sanitizeText(value) : REDACTED
  }
  if (Array.isArray(value)) {
    // Attribute arrays hold primitives, so anything deeper is dropped instead of traversed.
    return value.map((item: unknown) => (Array.isArray(item) ? REDACTED : sanitizeScrubbedValue(key, item, isStatus)))
  }
  return typeof value === 'object' && value !== null ? REDACTED : value
}

function reapplyUrlPolicy({ key, original, path, sanitized, target }: RestoredValue): void {
  const value = target[key]
  if (value === original) {
    target[key] = sanitized
  } else if (isUrlAttribute(key) && typeof value !== 'string') {
    Reflect.deleteProperty(target, key)
  } else {
    target[key] = sanitizeScrubbedValue(key, value, path === STATUS_MESSAGE_PATH)
  }
}

/**
 * Run the export scrubbing on the values as they were before `BrowserUrlSpanProcessor` changed them,
 * then apply the URL policy again to whatever the scrubbing kept.
 */
export function scrubOriginalValues(span: ReadableSpan, scrub: Scrub): void {
  const restored = [
    ...restoreOriginals(span.attributes, ['attributes'], scrub),
    ...restoreOriginals(span.status, STATUS_MESSAGE_PATH, scrub, true),
    ...span.events.flatMap(({ attributes }, index) => restoreOriginals(attributes, ['otel_events', index, 'attributes'], scrub)),
    ...span.links.flatMap(({ attributes }, index) => restoreOriginals(attributes, ['links', index, 'attributes'], scrub)),
  ]
  try {
    scrub(span)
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
    sanitizeAttributes(span.attributes, true)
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
