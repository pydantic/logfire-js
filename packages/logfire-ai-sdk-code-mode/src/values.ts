import { logfireApiConfig } from 'logfire'

import { pyRepr } from './python'

/** A value whose JSON would pass the byte budget it was converted under. */
export class ValueTooLargeError extends Error {
  readonly maxBytes: number

  constructor(maxBytes: number) {
    super(`The value is more than ${String(maxBytes)} bytes of JSON.`)
    this.maxBytes = maxBytes
  }
}

// Far deeper than real data. `JSON.stringify` compares each container with all of its ancestors, so without a bound
// the time for a value inside the byte budget still grows with its depth.
export const MAX_DEPTH = 200

// An application's own pattern can match any amount of text.
const MAX_SENSITIVE_WORD_CHARS = 100

export class ValueTooDeepError extends Error {
  constructor() {
    super(`The value is nested more than ${String(MAX_DEPTH)} levels deep.`)
  }
}

function checkDepth(depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new ValueTooDeepError()
  }
}

/**
 * The bytes a conversion may still produce. Values can share references, so a few dozen objects (`x = [x, x]`,
 * repeated) can stand for an exponentially large tree. Every step therefore spends before it builds.
 */
class Budget {
  private left: number
  private readonly maxBytes: number

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes
    this.left = maxBytes
  }

  spend(bytes: number): void {
    this.left -= bytes
    if (this.left < 0) {
      throw new ValueTooLargeError(this.maxBytes)
    }
  }

  /** The decimal text of `value`. The time to write one grows faster than its length, so its size is checked first. */
  integerText(value: bigint): string {
    // A decimal digit holds less than 4 bits, so a value outside this many bits has more digits than bytes left.
    const bits = Math.min(Math.ceil(this.left + 1) * 4, Number.MAX_SAFE_INTEGER)
    if (BigInt.asIntN(bits, value) !== value) {
      throw new ValueTooLargeError(this.maxBytes)
    }
    const text = value.toString()
    this.spend(text.length)
    return text
  }
}

// A larger integer is an ordinary key, which keeps its place among the others.
const MAX_ARRAY_INDEX = 2 ** 32 - 1

export function isIntegerKey(key: string): boolean {
  return /^(?:0|[1-9]\d{0,9})$/u.test(key) && Number(key) < MAX_ARRAY_INDEX
}

const LARGEST_INTEGER_KEY = String(MAX_ARRAY_INDEX - 1)

/**
 * `Object.fromEntries` for untrusted integer keys. V8 keeps those in an array with room up to the largest key, so
 * `{"900":0}` needs 12 kB, and keys with gaps can make it convert that array for every key, which takes seconds for a
 * value of 1 MB. For keys with many gaps, an object that once had the largest possible key uses a hash table instead.
 */
export function recordFrom(entries: Iterable<readonly [string, unknown]>): Record<string, unknown> {
  const values = new Map(entries)
  const record: Record<string, unknown> = {}
  // Defined, not assigned: assigning a `__proto__` key would replace the object's prototype instead of adding data.
  const define = (key: string, value: unknown): void => {
    Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true })
  }
  let count = 0
  let largest = 0
  for (const key of values.keys()) {
    if (isIntegerKey(key)) {
      count += 1
      largest = Math.max(largest, Number(key))
    }
  }
  // An array is faster for keys without many gaps.
  const needsTable = largest > count * 2 + 16 && !values.has(LARGEST_INTEGER_KEY)
  if (needsTable) {
    define(LARGEST_INTEGER_KEY, undefined)
  }
  for (const [key, value] of values) {
    define(key, value)
  }
  if (needsTable) {
    Reflect.deleteProperty(record, LARGEST_INTEGER_KEY)
  }
  return record
}

/** `String(key)` under a budget: the text of a tuple key is as large as the tree that its items stand for. */
function keyText(key: unknown, budget: Budget, depth = 0): string {
  if (Array.isArray(key)) {
    checkDepth(depth + 1)
    budget.spend(Math.max(0, key.length - 1))
    return key.map((item: unknown) => (item === null || item === undefined ? '' : keyText(item, budget, depth + 1))).join(',')
  }
  if (typeof key === 'bigint') {
    return budget.integerText(key)
  }
  const paid = key instanceof Uint8Array ? key.length : 0
  budget.spend(paid)
  const text = String(key)
  budget.spend(byteLength(text) - paid)
  return text
}

/**
 * Converts a value Monty hands to the host into plain JSON-shaped data. Monty passes Python dicts as Maps at any
 * depth, sets as Sets and big ints as bigints, none of which a tool schema or `JSON.stringify` handles.
 *
 * Throws `ValueTooLargeError` as soon as the JSON size of what it has built passes about `maxBytes`, before the host's
 * memory runs out, and `ValueTooDeepError` past `MAX_DEPTH`.
 */
export function fromSandbox(value: unknown, maxBytes: number): unknown {
  const budget = new Budget(maxBytes)
  const entries = (pairs: Iterable<[unknown, unknown]>, depth: number): Record<string, unknown> => {
    checkDepth(depth)
    budget.spend(2)
    const out = new Map<string, unknown>()
    for (const [key, item] of pairs) {
      const name = keyText(key, budget)
      budget.spend(4)
      out.set(name, convert(item, depth))
    }
    return recordFrom(out)
  }
  const convert = (item: unknown, depth: number): unknown => {
    if (item instanceof Map) {
      return entries(item as Map<unknown, unknown>, depth + 1)
    }
    if (item instanceof Set || Array.isArray(item)) {
      checkDepth(depth + 1)
      budget.spend(2)
      const out: unknown[] = []
      for (const element of item as Iterable<unknown>) {
        budget.spend(1)
        out.push(convert(element, depth + 1))
      }
      return out
    }
    if (typeof item === 'bigint') {
      const text = budget.integerText(item)
      return Number.isSafeInteger(Number(item)) ? Number(item) : text
    }
    if (item instanceof Uint8Array) {
      budget.spend(item.length + 2)
      return Buffer.from(item).toString('latin1')
    }
    if (typeof item === 'string') {
      budget.spend(byteLength(item) + 2)
      return item
    }
    if (typeof item === 'object' && item !== null) {
      return entries(Object.entries(item), depth + 1)
    }
    budget.spend(typeof item === 'number' ? String(item).length : 5)
    return item
  }
  return convert(value, 0)
}

/**
 * Why a direct tool call could not carry these arguments, if it could not. The AI SDK parses a direct call from JSON
 * text, which has no nan, and refuses keys that can reach a prototype when a tool copies its input. A validator or an
 * approval policy written for direct calls relies on both.
 */
export function unsupportedInput(value: unknown): string | undefined {
  if (typeof value === 'number') {
    return Number.isNaN(value) ? 'contain nan, which JSON cannot represent' : undefined
  }
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const constructor: unknown = Object.hasOwn(value, 'constructor') ? value.constructor : undefined
  if (
    Object.hasOwn(value, '__proto__') ||
    (typeof constructor === 'object' && constructor !== null && Object.hasOwn(constructor, 'prototype'))
  ) {
    return 'contain a `__proto__` or `constructor.prototype` key, which tool input cannot have'
  }
  for (const item of Object.values(value)) {
    const reason = unsupportedInput(item)
    if (reason !== undefined) {
      return reason
    }
  }
  return undefined
}

/** Whether `JSON.stringify` leaves out a property with this value. */
function isOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol'
}

function hasOmitted(map: Map<unknown, unknown>): boolean {
  for (const value of map.values()) {
    if (isOmitted(value)) {
      return true
    }
  }
  return false
}

/**
 * `JSON.stringify` for a value from the host, which throws `ValueTooLargeError` before it writes more than about
 * `maxBytes`, and `ValueTooDeepError` past `MAX_DEPTH`. Returns undefined for a value without JSON text.
 *
 * `JSON.stringify` writes a Map or a Set as `{}`. Here they become a dict and a list, as `fromSandbox` converts the
 * Python dicts and sets that sandbox code passes to a tool. Each collection converts to one object per
 * serialization, so the cycle check of `JSON.stringify` also sees a cycle that runs only through Maps and Sets.
 */
export function boundedJson(value: unknown, maxBytes: number): string | undefined {
  const budget = new Budget(maxBytes)
  // Omitted properties and the keys of a Map can add no text, but still take time at every visit.
  const unwritten = new Budget(maxBytes + 1_000_000)
  const converted = new Map<Map<unknown, unknown> | Set<unknown>, object>()
  // The containers around the current property. `JSON.stringify` goes depth first, so this needs no entry per object.
  const parents: unknown[] = []

  // Read one by one, so a large Map is not copied before its size counts.
  function* entriesOf(map: Map<unknown, unknown>, canOmit: boolean): Generator<[string, unknown]> {
    for (const [key, element] of map) {
      const text = keyText(key, canOmit ? unwritten : new Budget(maxBytes))
      unwritten.spend(canOmit ? 1 : byteLength(text) + 1)
      yield [text, element]
    }
  }

  const toJson = (item: Map<unknown, unknown> | Set<unknown>): object => {
    let json = converted.get(item)
    if (json === undefined) {
      if (item instanceof Map) {
        // Only the last of the keys with the same text is written, and the shared budget pays for it then. Here a key
        // must fit on its own, unless its property can be left out, and the total only bounds the work.
        json = recordFrom(entriesOf(item, hasOmitted(item)))
      } else {
        // The shortest list has one character for each element, the commas and the brackets.
        if (item.size * 2 + 1 > maxBytes && item.size > 0) {
          throw new ValueTooLargeError(maxBytes)
        }
        json = [...item]
      }
      converted.set(item, json)
    }
    return json
  }

  // Each step spends at most what it adds to the text, so a result within the limit is never refused.
  function replacer(this: unknown, key: string, property: unknown): unknown {
    while (parents.length > 0 && parents.at(-1) !== this) {
      parents.pop()
    }
    let item = property
    if (item instanceof Map || item instanceof Set) {
      item = toJson(item as Map<unknown, unknown> | Set<unknown>)
    } else if (item instanceof String || item instanceof Number || item instanceof Boolean) {
      item = item.valueOf()
    }
    const inObject = parents.length > 0 && !Array.isArray(this)
    if (inObject && isOmitted(item)) {
      unwritten.spend(1)
      return undefined
    }
    if (parents.length > 0) {
      budget.spend(inObject ? byteLength(key) + 4 : 1)
    }
    if (typeof item === 'object' && item !== null) {
      parents.push(item)
      checkDepth(parents.length)
      budget.spend(1)
    } else if (typeof item === 'string') {
      budget.spend(byteLength(item) + 2)
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      budget.spend(String(item).length)
    } else if (typeof item !== 'bigint') {
      budget.spend(4)
    }
    return item
  }

  const json = JSON.stringify(value, replacer) as string | undefined
  if (json !== undefined && byteLength(json) > maxBytes) {
    throw new ValueTooLargeError(maxBytes)
  }
  return json
}

/**
 * Converts a snippet's result into what the model receives. The JSON forms of `inf` and `nan` are `null`, which
 * would hide the value, so they use their Python `repr`, as pydantic-ai's `_model_safe_result` does.
 */
export function forModel(value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return Number.isNaN(value) ? 'nan' : value > 0 ? 'inf' : '-inf'
  }
  if (Array.isArray(value)) {
    return value.map(forModel)
  }
  if (typeof value === 'object' && value !== null) {
    return recordFrom(Object.entries(value).map(([key, item]) => [key, forModel(item)]))
  }
  return value
}

/**
 * Cuts `text` to about `maxBytes` of UTF-8, keeping its start and end: a traceback's frames come first and the
 * exception last, and either can be the large part.
 *
 * A text that sandbox code or the model gets can return to a trace, so a cut keeps a sensitive text sensitive: the marker
 * repeats the word that makes it so. It is then on one line with the text around it, because the exporter judges
 * a stack trace line by line.
 */
export function cutMiddle(text: string, maxBytes: number): string {
  const size = byteLength(text)
  if (size <= maxBytes) {
    return text
  }
  const bytes = Buffer.from(text)
  const half = Math.floor(maxBytes / 2)
  const head = bytes
    .subarray(0, half)
    .toString()
    .replace(/\uFFFD$/u, '')
  const tail = bytes
    .subarray(size - half)
    .toString()
    .replace(/^\uFFFD/u, '')
  const cut = `${String(size - 2 * half)} of ${String(size)} bytes cut`
  if (!isSensitive(text)) {
    return `${head}\n... (${cut}) ...\n${tail}`
  }
  const marker = ` ... (${cut}, including '${sensitiveWord(text)}') ... `
  return isSensitive(marker) ? `${head}${marker}${tail}` : `<scrubbed, ${String(text.length)} chars>`
}

function sensitiveWord(text: string): string {
  try {
    const word = logfireApiConfig.scrubber.scrubValue(['cut_text'], `text: ${text}`)[1][0]?.matched_substring ?? ''
    return word.length > MAX_SENSITIVE_WORD_CHARS ? '' : word
  } catch {
    return ''
  }
}

/** UTF-8 size of a value's JSON, or of a string itself. */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

// Bounds from pydantic-ai `_toolset.py`. The summary identifies calls; it does not redeliver their payloads.
const PREVIEW_CHARS = 120
const PREVIEW_ITEMS = 5
const SUMMARY_MAX_CHARS = 2000

function elided(count: number, shown: number, unit: string): string {
  return count > shown ? ` ... (${String(count)} ${unit} total)` : ''
}

/**
 * Whether the scrubber would redact a text. Ask before cutting a text that a trace exports: the exporter sees only the
 * part that is left, which may not include the word that makes the text sensitive.
 */
export function isSensitive(text: string): boolean {
  // The label keeps the text from being valid JSON, which the scrubber would parse and write again.
  const labelled = `text: ${text}`
  try {
    return logfireApiConfig.scrubber.scrubValue(['cut_text'], labelled)[0] !== labelled
  } catch {
    // The application's scrubbing callback failed, and the tool may already have run.
    return true
  }
}

function isScrubbedPreview(text: string): boolean {
  return text.length > PREVIEW_CHARS && isSensitive(text)
}

/** `value` as the scrubber leaves it in an attribute: as an object, and as the JSON text that a later pass sees. */
function scrubbedForms(value: unknown): { forms: unknown[]; word: string } {
  const { scrubber } = logfireApiConfig
  const [asObject, objectNotes] = scrubber.scrubValue([], { value })
  const [asText, textNotes] = scrubber.scrubValue([], { value: JSON.stringify(value) })
  const word = [...objectNotes, ...textNotes].find((note) => note.matched_substring.length <= MAX_SENSITIVE_WORD_CHARS)
  let parsed: unknown
  try {
    parsed = JSON.parse(asText.value)
  } catch {
    // The whole text was redacted, so nothing of the value is left.
  }
  return { forms: [asObject.value, parsed], word: word?.matched_substring ?? '' }
}

/**
 * `message`, which quotes a part of `value`, for a place that a trace can export. The rest of the value can be what makes
 * the quoted part sensitive, so the message then names the word, and the exporter redacts it like the value.
 */
export function markSensitive(message: string, value: unknown): string {
  if (isSensitive(message)) {
    return message
  }
  try {
    const { forms, word } = scrubbedForms(value)
    const json = JSON.stringify(value)
    if (forms.every((form) => JSON.stringify(form) === json)) {
      return message
    }
    const marked = `${message} (the value includes '${word}')`
    return isSensitive(marked) ? marked : `<scrubbed, ${String(message.length)} chars>`
  } catch {
    return `<scrubbed, ${String(message.length)} chars>`
  }
}

const MAX_NAME_CHARS = 1000
const MAX_NAME_PARTS = 20
const MAX_CONTEXT_MEMBERS = 100

/** Whether the scrubber can find more in a long text than `isSensitive` does, because it reads JSON text as a value. */
function isLikeJson(text: string): boolean {
  return /^\s*[[{"]/u.test(text)
}

/** What the scrubber needs of a member to judge it and the members beside it. */
function contextOf(item: unknown, isPart = false): unknown {
  if (typeof item === 'string') {
    return item.length <= MAX_NAME_CHARS || isLikeJson(item) || isSensitive(item) ? item : ''
  }
  if (Array.isArray(item)) {
    return isPart ? null : item.slice(-MAX_NAME_PARTS).map((part: unknown) => contextOf(part, true))
  }
  if (typeof item === 'object' && item !== null) {
    return Object.hasOwn(item, 'key') ? { key: contextOf((item as { key: unknown }).key, true) } : null
  }
  return item
}

/** The shown members and those that can make them sensitive, or `undefined` for too many of those. */
function contextMembers(value: object): Record<string, unknown> | undefined {
  const members = Object.entries(value).map(([key, item]: [string, unknown]) => [key, contextOf(item)] as const)
  // A member that is not shown matters only when it names something sensitive.
  const naming = members.slice(PREVIEW_ITEMS).filter(([key, context]) => isSensitive(key) || isSensitive(JSON.stringify(context)))
  return naming.length > MAX_CONTEXT_MEMBERS ? undefined : recordFrom([...members.slice(0, PREVIEW_ITEMS), ...naming])
}

/** Whether the scrubber redacts a shown member because of the members around it, which the preview may not show. */
function hiddenMembers(value: object): (key: string) => boolean {
  const view = Array.isArray(value)
    ? // An item of a list depends only on the items before it.
      value.slice(0, PREVIEW_ITEMS).map((item: unknown) => contextOf(item))
    : contextMembers(value)
  if (view === undefined) {
    return () => true
  }
  try {
    const { forms } = scrubbedForms(view)
    return (key) => forms.some((form) => typeof form !== 'object' || form === null || Reflect.get(form, key) !== Reflect.get(view, key))
  } catch {
    return () => true
  }
}

/** pydantic-ai's `_preview`: a value for an error message, cut before it is rendered. */
export function preview(value: unknown): string {
  const text = render(value)
  if (isSensitive(text) || value === null || (typeof value !== 'object' && typeof value !== 'string')) {
    return text
  }
  if (typeof value === 'string') {
    return (value.length <= PREVIEW_CHARS || isLikeJson(value)) && isRedacted(value) ? `<scrubbed, ${String(value.length)} chars>` : text
  }
  return render(value, false, hiddenMembers(value))
}

function isRedacted(text: string): boolean {
  try {
    return scrubbedForms(text).forms.some((form) => form !== text)
  } catch {
    return true
  }
}

function render(value: unknown, nested = false, isHidden: (key: string) => boolean = () => false): string {
  const member = (key: string, item: unknown): string =>
    (typeof item !== 'object' || item === null) && isHidden(key) ? '<scrubbed>' : render(item, true)
  if (typeof value === 'string') {
    if (isScrubbedPreview(value)) {
      // Not the scrubber's own marker: that repeats the matched word, so the exporter would redact the whole error.
      return `<scrubbed, ${String(value.length)} chars>`
    }
    return pyRepr(value.slice(0, PREVIEW_CHARS)) + elided(value.length, PREVIEW_CHARS, 'chars')
  }
  if (Array.isArray(value)) {
    if (nested) {
      return `[${String(value.length)} items]`
    }
    const shown = value.slice(0, PREVIEW_ITEMS).map((item, index) => member(String(index), item))
    return `[${shown.join(', ')}]` + elided(value.length, PREVIEW_ITEMS, 'items')
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
    if (nested) {
      return `{${String(entries.length)} items}`
    }
    const shown = entries
      .slice(0, PREVIEW_ITEMS)
      .map(([key, item]) => `${render(key, true)}: ${isScrubbedPreview(key) ? '<scrubbed>' : member(key, item)}`)
    return `{${shown.join(', ')}}` + elided(entries.length, PREVIEW_ITEMS, 'items')
  }
  return value === undefined || value === null || typeof value === 'boolean' || typeof value === 'number' ? pyRepr(value) : '<object>'
}

export type CallStatus = 'denied' | 'failed' | 'returned' | 'running'

/** A nested call as the started-call summary reports it. Only previews are kept, so a snippet's history stays small. */
export interface StartedCall {
  toolName: string
  inputPreview: string
  status: CallStatus
  outputPreview?: string
}

/**
 * pydantic-ai's `_describe_started_calls`. A call that failed is reported like one that never finished, because
 * a tool can commit a side effect before it throws.
 */
export function describeStartedCalls(calls: readonly StartedCall[]): string {
  const lines: string[] = []
  let used = 0
  for (const call of calls) {
    const outcome =
      call.status === 'returned'
        ? `returned ${call.outputPreview ?? 'None'}`
        : call.status === 'denied'
          ? 'was denied and did not run'
          : 'did not finish, so it may have applied a partial change'
    const line = `- ${call.toolName}(${call.inputPreview}) ${outcome}`
    if (used + line.length > SUMMARY_MAX_CHARS) {
      lines.push(`- ... and ${String(calls.length - lines.length)} more not shown`)
      break
    }
    lines.push(line)
    used += line.length
  }
  const count = String(calls.length)
  return (
    `${count} nested tool calls started before execution stopped:\n` +
    lines.join('\n') +
    `\nAccount for all ${count} before retrying; repeating a call repeats whatever it already did.`
  )
}
