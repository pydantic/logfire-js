import type { Exception, Span } from '@opentelemetry/api'
import { ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE } from '@opentelemetry/semantic-conventions'

import type { ScrubbedNote } from './AttributeScrubber'
import {
  ATTRIBUTES_DEBUG_IDS_KEY,
  ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY,
  ATTRIBUTES_LEVEL_KEY,
  ATTRIBUTES_SCRUBBED_KEY,
  ATTRIBUTES_SDK_INTERNAL_KEY,
  JSON_NULL_FIELDS_KEY,
  JSON_SCHEMA_KEY,
} from './constants'
import { debugIdsAttributeForStack } from './debugIds'
import {
  ATTR_EXCEPTION_CAUSE,
  isLongExceptionText,
  isUnreadableStack,
  MAX_SCANNED_EXCEPTION_TEXT_LENGTH,
  shortenStack,
  shortenText,
} from './exceptionText'
import { recordScrubbedAttributes, recordScrubbedException, recordScrubbedNotes, setScrubbedErrorStatus } from './exportScrubbing'
import { computeFingerprint, MAX_CAUSE_DEPTH } from './fingerprint'
import { stringifyValue } from './formatter'
import { isDomException, isErrorObject } from './isErrorObject'
import { Level } from './levels'
import { logfireApiConfig } from './logfireApiConfig'
import { setOwn } from './ownRecord'
import { isSdkInternalError } from './sdkInternalError'
import { serializeAttributes } from './serializeAttributes'

type SerializedAttributeValue = ReturnType<typeof serializeAttributes>[string]

export function safeSetSpanAttribute(span: Span, key: string, value: SerializedAttributeValue): void {
  try {
    span.setAttribute(key, value)
    recordScrubbedAttributes(span, { [key]: value })
  } catch {
    // Late-added metadata is best-effort and must never change function outcome.
  }
}

function recordSerializedAttributes(span: Span, attributes: Record<string, unknown>, keys: readonly string[]): void {
  try {
    const serializedAttributes = serializeAttributes(attributes)
    for (const key of keys) {
      const serializedValue = serializedAttributes[key]
      if (serializedValue !== undefined) {
        safeSetSpanAttribute(span, key, serializedValue)
      }
    }
  } catch {
    // Exception metadata is best-effort and must never change error propagation.
  }
}

export interface RecordSpanExceptionOptions {
  /** Set to `false` for errors that must not open an issue. */
  fingerprint?: boolean
}

/** Record a thrown value on a span: the exception event, the error status and level, and the causes. */
export function recordSpanException(
  span: Span,
  thrown: unknown,
  spanSerializationAttributes: Record<string, unknown> = {},
  { fingerprint = true }: RecordSpanExceptionOptions = {}
): void {
  const isError = isErrorObject(thrown)
  const errorMessage = isError ? getSafeErrorMessage(thrown) : stringifyThrownValue(thrown)
  const errorName = isError ? getSafeErrorName(thrown) : 'Error'
  let recordExceptionValue: Error | Exception | string = isError ? thrown : errorMessage
  let causeValue: unknown

  if (isError) {
    try {
      recordExceptionValue = normalizeRecordException(thrown)
      if (thrown.cause !== undefined) {
        causeValue = normalizeErrorCause(thrown)
      }
    } catch {
      recordExceptionValue = thrown
    }
  }

  const notes: ScrubbedNote[] = []
  recordExceptionSafely(span, recordExceptionValue, thrown, notes)
  setScrubbedErrorStatus(span, statusText(errorName, errorMessage), notes)
  span.setAttribute(ATTRIBUTES_LEVEL_KEY, Level.Error)

  if (isError && fingerprint && logfireApiConfig.enableErrorFingerprinting && hasReadableStack(thrown)) {
    recordErrorFingerprint(span, thrown)
  }

  let stack: string | undefined
  if (typeof recordExceptionValue !== 'string') {
    stack = isErrorObject(recordExceptionValue) ? getSafeErrorStack(recordExceptionValue) : recordExceptionValue.stack
  }
  const debugIds = stack === undefined ? undefined : debugIdsAttributeForStack(stack)
  if (debugIds !== undefined) {
    safeSetSpanAttribute(span, ATTRIBUTES_DEBUG_IDS_KEY, debugIds)
  }
  if (isSdkInternalError(thrown)) {
    safeSetSpanAttribute(span, ATTRIBUTES_SDK_INTERNAL_KEY, true)
  }

  if (causeValue !== undefined) {
    recordSerializedAttributes(span, { ...spanSerializationAttributes, [ATTR_EXCEPTION_CAUSE]: causeValue }, [
      ATTR_EXCEPTION_CAUSE,
      JSON_SCHEMA_KEY,
      JSON_NULL_FIELDS_KEY,
      ATTRIBUTES_SCRUBBED_KEY,
    ])
  }
  // The cause replaces the notes on the span, so these come after it.
  recordScrubbedNotes(span, notes)
}

export interface NormalizedReportError {
  attributes: Record<string, unknown>
  fingerprintSource?: Error
  recordExceptionValue: Exception
  statusMessage: string
}

const OMITTED_CAUSES = '[further causes omitted]' as const

export function stringifyThrownValue(thrown: unknown): string {
  try {
    return stringifyValue(thrown)
  } catch {
    return 'Unknown error'
  }
}

export function getSafeErrorMessage(error: Error): string {
  try {
    return typeof error.message === 'string' ? error.message : ''
  } catch {
    return 'Unknown error'
  }
}

type ErrorTextMember = 'code' | 'message' | 'name'

function hasPlainMember(error: Error, key: ErrorTextMember): boolean {
  try {
    const value = (error as unknown as Record<string, unknown>)[key]
    return typeof value !== 'object' || value === null
  } catch {
    return false
  }
}

/** The text of a member that an application can set to any value, or `undefined` when it has none. */
function getErrorText(error: Error, key: ErrorTextMember): string | undefined {
  try {
    const value = (error as unknown as Record<string, unknown>)[key]
    return value === undefined || value === null ? undefined : stringifyValue(value)
  } catch {
    return key === 'message' ? 'Unknown error' : undefined
  }
}

// Reading a joined string makes the engine copy it, so a very long message is shortened before it is joined.
function statusText(name: string, message: string): string {
  return `${name}: ${isLongExceptionText(message) ? message.slice(0, MAX_SCANNED_EXCEPTION_TEXT_LENGTH + 1) : message}`
}

/** Without its frames, an error would share the fingerprint of every other error of its type. */
export function hasReadableStack(error: Error): boolean {
  return !isUnreadableStack(getSafeErrorStack(error))
}

function getSafeErrorName(error: Error): string {
  try {
    return typeof error.name === 'string' && error.name !== '' ? error.name : 'Error'
  } catch {
    return 'Error'
  }
}

export function getSafeErrorStack(error: Error): string | undefined {
  try {
    return typeof error.stack === 'string' ? error.stack : undefined
  } catch {
    return undefined
  }
}

export function recordExceptionSafely(span: Span, value: Exception, error: unknown, notes: ScrubbedNote[]): void {
  if (typeof value === 'string') {
    recordScrubbedException(span, { message: value }, notes, (scrubbed) => {
      span.recordException(scrubbed?.message ?? value)
    })
    return
  }
  // OpenTelemetry prefers a truthy code over the name. Omit the legacy DOM code
  // even when a throwing getter forced normalization to fall back to the original error.
  const domException = isDomException(error)
  const source = value as Error
  const stack = getSafeErrorStack(source)
  const text = { message: getErrorText(source, 'message') ?? '', ...(stack !== undefined ? { stack } : {}) }
  // OpenTelemetry converts any other value itself, and a nested array takes long.
  const isPlain = (['code', 'message', 'name'] as const).every((key) => hasPlainMember(source, key))
  recordScrubbedException(span, text, notes, (scrubbed) => {
    if (!domException && isPlain && scrubbed === undefined) {
      try {
        span.recordException(value)
        return
      } catch {
        // Retry with safe getters when OpenTelemetry cannot read the original error.
      }
    }
    const code = domException ? undefined : (getErrorCode(source) ?? getErrorText(source, 'code'))
    const name = getErrorText(source, 'name') ?? ''
    span.recordException({ ...(code !== undefined ? { code } : {}), name: name === '' ? 'Error' : name, ...text, ...scrubbed })
  })
}

function recordErrorFingerprint(span: Span, error: Error): void {
  try {
    safeSetSpanAttribute(span, ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY, computeFingerprint(error))
  } catch {
    // Error fingerprinting is best-effort and should not affect user errors.
  }
}

function getReportErrorFallback(error: Error): NormalizedReportError {
  const errorMessage = getSafeErrorMessage(error)
  const attributes: Record<string, unknown> = {
    [ATTR_EXCEPTION_MESSAGE]: errorMessage,
  }
  const stack = getSafeErrorStack(error)
  if (stack !== undefined) {
    attributes[ATTR_EXCEPTION_STACKTRACE] = stack
  }

  return {
    attributes,
    fingerprintSource: error,
    recordExceptionValue: error,
    statusMessage: statusText(getSafeErrorName(error), errorMessage),
  }
}

function errorHeader(error: Error): string {
  return statusText(stringifyValue(error.name), stringifyValue(error.message))
}

function formatErrorStackWithCauses(error: Error, seen: WeakSet<Error> = new WeakSet<Error>(), depth = 0): string {
  if (seen.has(error)) {
    return `[Circular cause: ${errorHeader(error)}]`
  }
  seen.add(error)

  // Joining several very long stacks can exceed the longest possible string.
  const stack = shortenStack(typeof error.stack === 'string' ? error.stack : errorHeader(error))
  if (error.cause === undefined) {
    return stack
  }
  if (depth >= MAX_CAUSE_DEPTH) {
    return `${stack}\nCaused by: ${OMITTED_CAUSES}`
  }

  const cause = isErrorObject(error.cause)
    ? formatErrorStackWithCauses(error.cause, seen, depth + 1)
    : shortenText(stringifyThrownValue(error.cause))
  return `${stack}\nCaused by: ${cause}`
}

function getErrorCode(error: Error): string | number | undefined {
  try {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' || typeof code === 'number' ? code : undefined
  } catch {
    return undefined
  }
}

function normalizeRecordException(error: Error): Exception {
  if (error.cause === undefined) {
    return error
  }

  const code = getErrorCode(error)
  return {
    ...(code !== undefined ? { code } : {}),
    message: error.message,
    name: error.name,
    stack: formatErrorStackWithCauses(error),
  }
}

function normalizeErrorCause(error: Error): unknown {
  const seen = new WeakSet<Error>()
  seen.add(error)
  return normalizeExceptionCause(error.cause, seen)
}

function normalizeExceptionCause(cause: unknown, seen: WeakSet<Error> = new WeakSet<Error>(), depth = 0): unknown {
  if (!isErrorObject(cause)) {
    return { value: cause }
  }

  if (seen.has(cause)) {
    return {
      circular: true,
      message: cause.message,
      type: cause.name,
    }
  }
  seen.add(cause)

  const code = getErrorCode(cause)
  const normalized: Record<string, unknown> = {
    message: cause.message,
    // Under a safe key, nothing after this would leave it out.
    stacktrace: isUnreadableStack(cause.stack) ? shortenStack(cause.stack) : cause.stack,
    type: cause.name,
    ...(code !== undefined ? { code } : {}),
  }

  for (const [key, value] of Object.entries(cause)) {
    if (['cause', 'code', 'message', 'name', 'stack'].includes(key)) {
      continue
    }
    setOwn(normalized, key, value)
  }

  if (cause.cause !== undefined) {
    normalized['cause'] = depth + 1 >= MAX_CAUSE_DEPTH ? OMITTED_CAUSES : normalizeExceptionCause(cause.cause, seen, depth + 1)
  }

  seen.delete(cause)
  return normalized
}

export function normalizeReportError(error: unknown): NormalizedReportError {
  if (isErrorObject(error)) {
    try {
      const errorMessage = getSafeErrorMessage(error)
      const cause = error.cause
      return {
        attributes: {
          ...(cause !== undefined ? { [ATTR_EXCEPTION_CAUSE]: normalizeErrorCause(error) } : {}),
          [ATTR_EXCEPTION_MESSAGE]: errorMessage,
          [ATTR_EXCEPTION_STACKTRACE]: cause === undefined ? getSafeErrorStack(error) : formatErrorStackWithCauses(error),
        },
        fingerprintSource: error,
        recordExceptionValue: normalizeRecordException(error),
        statusMessage: statusText(getSafeErrorName(error), errorMessage),
      }
    } catch {
      return getReportErrorFallback(error)
    }
  }

  const errorMessage = stringifyThrownValue(error)
  return {
    attributes: {
      [ATTR_EXCEPTION_MESSAGE]: errorMessage,
    },
    recordExceptionValue: errorMessage,
    statusMessage: statusText('Error', errorMessage),
  }
}
