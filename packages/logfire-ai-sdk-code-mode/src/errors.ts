import type { FlexibleSchema } from 'ai'

import { MontyError } from '@pydantic/monty'
import { asSchema } from 'ai'

import { byteLength, cutMiddle, isSensitive, markSensitive, MAX_DEPTH, recordFrom } from './values'

// A schema error lists every failing element, so small arguments can produce megabytes of text (zod before 4.6.6
// validates each element of an oversized array, GHSA-mrhx-c7xc-m3w5). The model needs only the start of it.
const VALIDATION_MESSAGE_CHARS = 2000
const LABEL_CHARS = 200
const MAX_CAUSES = 5
const MAX_MEMBERS = 20
// An error can contain itself, or one that others contain too, so the limits for each error do not bound the work.
const MAX_COPIES = 50
const MAX_CHECKS = 100

interface ErrorWork {
  copies: number
  checks: number
}

/** A copy that shares no memory with `text`: a V8 slice keeps the whole string that it was cut from. */
function detached(text: string): string {
  return Buffer.from(text).toString()
}

function cutEnd(text: string, maxChars: number): string {
  return text.length > maxChars ? `${detached(text.slice(0, maxChars))} ... (cut at ${String(maxChars)} characters)` : text
}

/** Copies as much of `value` as `room.left` characters of JSON need, so that the rest is never read or written. */
function cutCopy(value: unknown, room: { left: number }, depth = 0): unknown {
  room.left -= 1
  if (typeof value === 'string') {
    const text = value.slice(0, Math.max(0, room.left))
    room.left -= text.length
    return text
  }
  if (typeof value === 'bigint') {
    // As zod writes one. No limit in a schema is near this size.
    return BigInt.asIntN(4096, value) === value ? value.toString() : '<integer>'
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }
  if (depth >= MAX_DEPTH) {
    return null
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return cutCopy((value as { toJSON: () => unknown }).toJSON(), room, depth + 1)
  }
  if (Array.isArray(value)) {
    const items: unknown[] = []
    for (const item of value as unknown[]) {
      if (room.left <= 0) {
        break
      }
      items.push(cutCopy(item, room, depth + 1))
    }
    return items
  }
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    if (room.left <= 0) {
      break
    }
    let name = key.slice(0, room.left)
    room.left -= name.length
    // A cut key can equal one that is already in the copy.
    while (name.length < key.length && Object.hasOwn(copy, name)) {
      name += '\u2026'
    }
    Object.defineProperty(copy, name, {
      value: cutCopy((value as Record<string, unknown>)[key], room, depth + 1),
      enumerable: true,
    })
  }
  return copy
}

/** `JSON.stringify(value, null, indent)`, exact for at least the first `maxChars` characters. */
function jsonStart(value: unknown, maxChars: number, indent?: number): string {
  // Twice the characters, because properties that JSON omits take room in the copy but add no text.
  const json = JSON.stringify(cutCopy(value, { left: maxChars * 2 }), null, indent) as string | undefined
  return json ?? 'undefined'
}

/** The issues of a zod error whose message is not written yet. Reading `message` would write all of them. */
function unwrittenIssues(error: Error): unknown[] | undefined {
  const { name, issues, _zod: internals } = error as { name: unknown; issues?: unknown; _zod?: { message?: unknown } }
  const written = typeof Object.getOwnPropertyDescriptor(error, 'message')?.value === 'string' || typeof internals?.message === 'string'
  return (name === 'ZodError' || name === '$ZodError') && Array.isArray(issues) && !written ? issues : undefined
}

/**
 * `error.stack`, without writing the message of a zod error. A stack formatter, such as Node's source map support, runs
 * on the first read and starts with `String(error)`, so `message` gives the cut text meanwhile.
 */
function stackOf(error: Error, message: string): unknown {
  const original = Object.getOwnPropertyDescriptor(error, 'message')
  if (unwrittenIssues(error) === undefined || original === undefined) {
    return error.stack
  }
  Object.defineProperty(error, 'message', { value: message, configurable: true })
  try {
    return error.stack
  } finally {
    Object.defineProperty(error, 'message', original)
  }
}

/** The message of anything thrown, as text. Exact for at least the first `maxChars` characters. */
export function errorText(error: unknown, maxChars: number): string {
  try {
    if (error instanceof MontyError) {
      return error.exception.message
    }
    if (error instanceof Error) {
      const issues = unwrittenIssues(error)
      if (issues !== undefined) {
        return jsonStart(issues, maxChars, 2)
      }
      // Some libraries put a list of messages here, which Monty does not accept as an exception message.
      const message: unknown = error.message
      return typeof message === 'string' ? message : jsonStart(message, maxChars)
    }
    return Array.isArray(error) ? jsonStart(error, maxChars) : String(error)
  } catch {
    return 'Unknown error'
  }
}

export function validationMessage(error: unknown): string {
  return cutEnd(errorText(error, VALIDATION_MESSAGE_CHARS + 1), VALIDATION_MESSAGE_CHARS)
}

/**
 * What the sandbox gets for a thrown value: its Python type and its message, cut to about `maxBytes`. Monty keeps the
 * error of a call that the code never awaits, and the original can hold a whole response in its message or a property.
 */
export function sandboxError(error: unknown, maxBytes: number): Error {
  const bounded = new Error(boundedText(error, maxBytes))
  const name = errorName(error)
  if (name !== undefined) {
    bounded.name = name
  }
  return bounded
}

function boundedText(error: unknown, maxBytes: number): string {
  const text = errorText(error, maxBytes + 1)
  if (byteLength(text) <= maxBytes || isWhole(error)) {
    return detached(cutMiddle(text, maxBytes))
  }
  // Only the start is written, so neither the full size nor the end is known.
  const start = Buffer.from(text)
    .subarray(0, maxBytes)
    .toString()
    .replace(/\uFFFD$/u, '')
  return `${start} ... (cut at ${String(maxBytes)} bytes)`
}

// Monty raises the Python exception that the name names; for an error from another sandbox, the original one.
function errorName(error: unknown): string | undefined {
  try {
    const name: unknown = error instanceof MontyError ? error.exception.typeName : error instanceof Error ? error.name : undefined
    return typeof name === 'string' ? detached(name.slice(0, LABEL_CHARS)) : undefined
  } catch {
    return undefined
  }
}

/** `text` for a trace. The exporter cannot judge a text by what a cut leaves of it, so a sensitive one is left out. */
function traceText(text: string, maxBytes: number): string {
  if (byteLength(text) <= maxBytes) {
    return detached(text)
  }
  return isSensitive(text) ? `<scrubbed, ${String(text.length)} chars>` : cutMiddle(text, maxBytes)
}

/**
 * Whether every text that logfire records for `error` is within `maxBytes`. It records the properties of a cause, and
 * its fingerprint reads the members of an AggregateError.
 */
function fits(error: unknown, maxBytes: number, isCause: boolean, causes: number, work: ErrorWork): boolean {
  work.checks -= 1
  if (work.checks < 0) {
    return false
  }
  try {
    if (byteLength(errorText(error, maxBytes + 1)) > maxBytes) {
      return false
    }
    if (!(error instanceof Error)) {
      return hasRoom(error, maxBytes)
    }
    if (typeof error.message !== 'string' || byteLength(error.name) > LABEL_CHARS || byteLength(error.stack ?? '') > maxBytes) {
      return false
    }
    const { code, cause } = error as { code?: unknown; cause?: unknown }
    if (typeof code === 'string' && code.length > LABEL_CHARS) {
      return false
    }
    if (isCause && !hasRoom(recordFrom(Object.entries(error).filter(([key]) => key !== 'cause')), maxBytes)) {
      return false
    }
    const members: unknown[] = error instanceof AggregateError ? error.errors : []
    if (members.length > MAX_MEMBERS || (causes === 0 && (cause !== undefined || members.length > 0))) {
      return false
    }
    return (
      (cause === undefined || fits(cause, maxBytes, true, causes - 1, work)) &&
      members.every((member) => fits(member, maxBytes, true, causes - 1, work))
    )
  } catch {
    return false
  }
}

function hasRoom(value: unknown, maxBytes: number): boolean {
  const room = { left: maxBytes }
  const json = JSON.stringify(cutCopy(value, room)) as string | undefined
  return room.left > 0 && byteLength(json ?? '') <= maxBytes
}

/** The frame lines of a stack, without the message lines before them: the innermost ones that `maxBytes` holds. */
function stackFrames(stack: string, maxBytes: number): string {
  const lines = stack.split('\n')
  // The message can contain text in the form of a frame, so only the lines at the end count.
  let first = lines.length
  while (first > 0 && /^\s*at\s/u.test(lines[first - 1] ?? '')) {
    first -= 1
  }
  let left = maxBytes
  let frames = ''
  for (const line of lines.slice(first)) {
    left -= byteLength(line) + 1
    if (left < 0) {
      break
    }
    frames += `\n${detached(line)}`
  }
  return frames
}

/**
 * What a span records of a thrown value. The value itself when it is within `maxBytes`: logfire groups errors by their
 * class and frames, and reads more of them than a copy has. Otherwise a copy, each text cut to about `maxBytes`.
 */
export function traceError(error: unknown, maxBytes: number, isCause = false): unknown {
  return traceCopy(error, maxBytes, isCause, MAX_CAUSES, { copies: MAX_COPIES, checks: MAX_CHECKS })
}

function traceCopy(error: unknown, maxBytes: number, isCause: boolean, causes: number, work: ErrorWork): unknown {
  work.copies -= 1
  if (work.copies < 0) {
    return new Error('<more errors, not recorded>')
  }
  if (fits(error, maxBytes, isCause, causes, work)) {
    return error
  }
  const text = errorText(error, maxBytes + 1)
  // Only the start of a list or of schema issues is written, so what the rest contains is unknown.
  const partial = byteLength(text) > maxBytes && !isWhole(error)
  const message = partial ? `<more than ${String(maxBytes)} bytes, not recorded>` : traceText(text, maxBytes)
  if (!(error instanceof Error)) {
    return new Error(message)
  }
  let bounded = new Error(message)
  try {
    if (error instanceof AggregateError && causes > 0) {
      const members = error.errors.slice(0, MAX_MEMBERS) as unknown[]
      bounded = new AggregateError(
        members.map((member) => traceCopy(member, maxBytes, true, causes - 1, work)),
        message
      )
    }
    // logfire's fingerprint reads the class here.
    Object.defineProperty(bounded, 'constructor', { value: error.constructor })
    bounded.name = errorName(error) ?? 'Error'
    const stack = stackOf(error, message)
    bounded.stack = `${bounded.name}: ${message}${typeof stack === 'string' ? stackFrames(stack, maxBytes) : ''}`
    const { code, cause } = error as { code?: unknown; cause?: unknown }
    // OpenTelemetry prefers a code to the name, and that of a DOMException is a legacy number.
    if ((typeof code === 'string' || typeof code === 'number') && !(error instanceof DOMException)) {
      Object.assign(bounded, { code: typeof code === 'string' ? detached(code.slice(0, LABEL_CHARS)) : code })
    }
    if (cause instanceof Error) {
      bounded.cause = causes > 0 ? traceCopy(cause, maxBytes, true, causes - 1, work) : undefined
    } else if (cause !== undefined) {
      bounded.cause = hasRoom(cause, maxBytes) ? cause : `<more than ${String(maxBytes)} bytes, not recorded>`
    }
  } catch {
    // A getter that throws hides only the details that come after it.
  }
  return bounded
}

/** Whether `errorText` gives the whole message of `error`, however long it is. */
function isWhole(error: unknown): boolean {
  try {
    return error instanceof Error ? unwrittenIssues(error) === undefined && typeof error.message === 'string' : !Array.isArray(error)
  } catch {
    return true
  }
}

interface StandardSchema {
  vendor: string
  validate: (value: unknown) => PromiseLike<StandardResult> | StandardResult
}

type StandardResult = { issues?: undefined; value: unknown } | { issues: readonly unknown[] }

function standardSchema(schema: unknown): StandardSchema | undefined {
  if ((typeof schema !== 'object' && typeof schema !== 'function') || schema === null || !('~standard' in schema)) {
    return undefined
  }
  const standard = schema['~standard'] as StandardSchema
  return standard.vendor === 'zod' ? undefined : standard
}

/** Validates as the AI SDK does for a direct call. Returns the value the tool gets, or the message for a refused one. */
/** Whether `validate` can return another value than it gets. A plain JSON schema has no code that could make one. */
export function canCopy(schema: FlexibleSchema | undefined): boolean {
  return standardSchema(schema) !== undefined || asSchema(schema).validate !== undefined
}

export async function validate(
  schema: FlexibleSchema | undefined,
  value: unknown
): Promise<{ success: true; value: unknown } | { success: false; message: string }> {
  const standard = standardSchema(schema)
  if (standard === undefined) {
    const result = await asSchema(schema).validate?.(value)
    if (result === undefined) {
      return { success: true, value }
    }
    return result.success ? { success: true, value: result.value } : { success: false, message: validationMessage(result.error) }
  }
  // `asSchema` would build an error here whose message already contains every issue. This is the start of that message.
  const result = await standard.validate(value)
  if (result.issues === undefined) {
    return { success: true, value: result.value }
  }
  const room = VALIDATION_MESSAGE_CHARS + 1
  const message = `Type validation failed: Value: ${jsonStart(value, room)}.\nError message: ${jsonStart(result.issues, room)}`
  return { success: false, message: markSensitive(cutEnd(message, VALIDATION_MESSAGE_CHARS), value) }
}
