import type { FlexibleSchema } from 'ai'

import { MontyError } from '@pydantic/monty'
import { asSchema } from 'ai'

import { cutMiddle, MAX_DEPTH } from './values'

// A schema error lists every failing element, so small arguments can produce megabytes of text (zod before 4.6.6
// validates each element of an oversized array, GHSA-mrhx-c7xc-m3w5). The model needs only the start of it.
const VALIDATION_MESSAGE_CHARS = 2000
const LABEL_CHARS = 200
const MAX_CAUSES = 5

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
    const name = key.slice(0, room.left)
    room.left -= name.length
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
  return (name === 'ZodError' || name === '$ZodError') && Array.isArray(issues) && typeof internals?.message !== 'string'
    ? issues
    : undefined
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
 * A copy of a thrown value that is safe to keep on the host and send to the sandbox. Monty keeps the error of a call
 * that the code never awaits, and an error can hold a whole response in its message, stack, cause or a property. The
 * copy has what the sandbox and the span read, each text cut to about `maxBytes`.
 */
export function boundedError(error: unknown, maxBytes: number, causes: number = MAX_CAUSES): Error {
  const message = cutMiddle(detached(errorText(error, maxBytes + 1)), maxBytes)
  const bounded = new Error(message)
  if (!(error instanceof Error)) {
    return bounded
  }
  try {
    const { name, code, cause } = error as { name: unknown; code?: unknown; cause?: unknown }
    // Monty raises the Python exception that the name names; for an error from another sandbox, the original one.
    const type = error instanceof MontyError ? error.exception.typeName : name
    if (typeof type === 'string') {
      bounded.name = detached(type.slice(0, LABEL_CHARS))
    }
    if (typeof code === 'string' || typeof code === 'number') {
      Object.assign(bounded, { code: typeof code === 'string' ? detached(code.slice(0, LABEL_CHARS)) : code })
    }
    if (cause !== undefined && causes > 0) {
      bounded.cause = cause instanceof Error ? boundedError(cause, maxBytes, causes - 1) : cutCopy(cause, { left: maxBytes })
    }
    const stack = stackOf(error, message)
    if (typeof stack === 'string') {
      bounded.stack = cutMiddle(detached(stack), maxBytes)
    }
  } catch {
    // A getter that throws hides only its own detail.
  }
  return bounded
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
  return { success: false, message: cutEnd(message, VALIDATION_MESSAGE_CHARS) }
}
