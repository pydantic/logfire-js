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
    const out: Record<string, unknown> = {}
    for (const [key, item] of pairs) {
      const name = keyText(key, budget)
      budget.spend(4)
      // Defined, not assigned: assigning a `__proto__` key would replace the object's prototype instead of adding data.
      Object.defineProperty(out, name, { value: convert(item, depth), enumerable: true, writable: true, configurable: true })
    }
    return out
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
        json = Object.fromEntries(entriesOf(item, hasOmitted(item))) as object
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
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, forModel(item)]))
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

/** pydantic-ai's `_preview`: a value for an error message, cut before it is rendered. */
export function preview(value: unknown, nested = false): string {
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
    const shown = value.slice(0, PREVIEW_ITEMS).map((item) => preview(item, true))
    return `[${shown.join(', ')}]` + elided(value.length, PREVIEW_ITEMS, 'items')
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
    if (nested) {
      return `{${String(entries.length)} items}`
    }
    const shown = entries
      .slice(0, PREVIEW_ITEMS)
      .map(([key, item]) => `${preview(key, true)}: ${isScrubbedPreview(key) ? '<scrubbed>' : preview(item, true)}`)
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
