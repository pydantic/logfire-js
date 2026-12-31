/**
 * Online-eval OTel log event emission.
 *
 * Mirrors pydantic-evals' `_otel_emit.py` exactly. Each `EvaluationResult` /
 * `EvaluatorFailure` produced by an online evaluator becomes one OTel log
 * record named `gen_ai.evaluation.result`, parented (via a `NonRecordingSpan`
 * built from the call span's context) to the wrapped function's span.
 */

import type { Span } from '@opentelemetry/api'
import type { Logger, LoggerProvider } from '@opentelemetry/api-logs'

import { context as ContextAPI, trace as TraceAPI } from '@opentelemetry/api'
import { logs as LogsAPI, SeverityNumber } from '@opentelemetry/api-logs'

import type { EvaluationResultJson, EvaluatorFailureRecord } from './types'

import {
  ERROR_TYPE,
  EVAL_RESULT_EVENT_NAME,
  EVALS_OTEL_SCOPE,
  GEN_AI_EVAL_NAME,
  GEN_AI_EVAL_TARGET,
  GEN_AI_EVALUATOR_SOURCE,
  GEN_AI_EVALUATOR_VERSION,
  GEN_AI_EXPLANATION,
  GEN_AI_SCORE_LABEL,
  GEN_AI_SCORE_VALUE,
} from './constants'
import type { BaseScrubber, ScrubbedNote } from '../AttributeScrubber'
import { ATTRIBUTES_SCRUBBED_KEY } from '../constants'
import type { ScrubbableLogRecord } from '../exportScrubbing'
import { emitScrubbedLogRecord, mergeScrubbedNotes, scrubLogRecordForExport } from '../exportScrubbing'
import { logfireApiConfig } from '../logfireApiConfig'
import { setOwn } from '../ownRecord'
import { compactBaggage, limitErrorText, scrubByKey } from './scrubbing'

function getLogger(): Logger {
  return LogsAPI.getLogger(EVALS_OTEL_SCOPE)
}

export function isCurrentLoggerProvider(provider: LoggerProvider): boolean {
  return LogsAPI.getLoggerProvider() === provider
}

export interface SpanReference {
  spanId: string
  traceId: string
}

export function spanReferenceFromSpan(span: Span): SpanReference {
  const ctx = span.spanContext()
  return { spanId: ctx.spanId, traceId: ctx.traceId }
}

interface EmitOptions {
  /** `baggageAttrs` that `prepareBaggage()` already handled, for a call with several results. */
  baggage?: PreparedBaggage
  baggageAttrs?: Record<string, unknown>
  parentSpanRef?: SpanReference
  target: string
}

export function emitEvaluationResult(result: EvaluationResultJson, opts: EmitOptions): void {
  // The case span nests a result under its name. Here the name is a separate attribute, so a name such
  // as `user_ssn` no longer marks the label and the reason.
  const value = typeof result.value === 'string' ? scrubByKey(GEN_AI_SCORE_LABEL, result.name, result.value) : result.value
  const attrs: Record<string, unknown> = {
    [GEN_AI_EVAL_NAME]: result.name,
    [GEN_AI_EVAL_TARGET]: opts.target,
    [GEN_AI_EVALUATOR_SOURCE]: JSON.stringify(result.source),
  }
  if (result.evaluator_version !== undefined) {
    attrs[GEN_AI_EVALUATOR_VERSION] = result.evaluator_version
  }
  if (result.reason !== null) {
    attrs[GEN_AI_EXPLANATION] = scrubByKey(GEN_AI_EXPLANATION, result.name, result.reason)
  }

  encodeScoreAttrs(value, attrs)

  emit(buildBody(result.name, value), attrs, opts)
}

export function emitEvaluatorFailure(failure: EvaluatorFailureRecord, opts: EmitOptions): void {
  const errorType = failure.error_type || 'pydantic_evals.EvaluatorFailure'
  const errorMessage = limitErrorText(GEN_AI_EXPLANATION, ['attributes', GEN_AI_EXPLANATION], failure.error_message)
  const attrs: Record<string, unknown> = {
    [ERROR_TYPE]: errorType,
    [GEN_AI_EVAL_NAME]: failure.name,
    [GEN_AI_EVAL_TARGET]: opts.target,
    [GEN_AI_EVALUATOR_SOURCE]: JSON.stringify(failure.source),
  }
  // `_emit_failure` omits the attribute for an empty message rather than sending one, so a
  // failure without a message has no explanation instead of an empty one.
  if (errorMessage !== '') {
    attrs[GEN_AI_EXPLANATION] = errorMessage
  }
  if (failure.evaluator_version !== undefined) {
    attrs[GEN_AI_EVALUATOR_VERSION] = failure.evaluator_version
  }

  // A safe key exempts the attribute only.
  const bodyMessage = limitErrorText('log_body', ['log_body'], failure.error_message)
  const body = bodyMessage === '' ? `evaluation: ${failure.name} failed` : `evaluation: ${failure.name} failed: ${bodyMessage}`
  emit(body, attrs, opts, SeverityNumber.WARN)
}

function encodeScoreAttrs(value: boolean | number | string, attrs: Record<string, unknown>): void {
  if (typeof value === 'boolean') {
    attrs[GEN_AI_SCORE_VALUE] = value ? 1.0 : 0.0
    attrs[GEN_AI_SCORE_LABEL] = value ? 'pass' : 'fail'
  } else if (typeof value === 'number') {
    attrs[GEN_AI_SCORE_VALUE] = value
  } else {
    attrs[GEN_AI_SCORE_LABEL] = value
  }
}

function buildBody(name: string, value: boolean | number | string): string {
  let formatted: string
  if (typeof value === 'boolean') {
    formatted = value ? 'True' : 'False' // matches Python repr
  } else if (typeof value === 'string') {
    formatted = pythonStringRepr(value)
  } else {
    formatted = formatPythonGeneralNumber(value)
  }
  return `evaluation: ${name}=${formatted}`
}

function emit(body: string, ownAttrs: Record<string, unknown>, opts: EmitOptions, severityNumber?: SeverityNumber): void {
  const baggage = opts.baggage ?? prepareBaggage(opts.baggageAttrs ?? {})
  const own = scrubRecord({ attributes: ownAttrs })
  const scrubbedBody = scrubRecord({ attributes: {}, body })
  // In the order in which one pass over the whole record finds them.
  const notes = [...own.notes, ...baggage.notes, ...scrubbedBody.notes]
  if (notes.length > 0) {
    own.attributes[ATTRIBUTES_SCRUBBED_KEY] = mergeScrubbedNotes(undefined, notes)
  }
  const attributes = { ...own.attributes, ...baggage.attributes }

  const logger = getLogger()
  const ctxBase = ContextAPI.active()
  const ctx = opts.parentSpanRef === undefined ? ctxBase : TraceAPI.setSpanContext(ctxBase, { ...opts.parentSpanRef, traceFlags: 1 })
  ContextAPI.with(ctx, () => {
    // The scrubber that ran first: if a scrubbing callback replaced it since then, the export pass scrubs again.
    emitScrubbedLogRecord({ attributes, body: scrubbedBody.body, scrubber: baggage.scrubber }, (timestamp) => {
      logger.emit({
        attributes: withKeysFirst(Object.keys(own.attributes), attributes) as Record<string, boolean | number | string>,
        body: scrubbedBody.body as string,
        eventName: EVAL_RESULT_EVENT_NAME,
        timestamp,
        ...(severityNumber === undefined ? {} : { severityNumber }),
      })
    })
  })
}

/** Scrub like the export pass of the Node.js SDK. Another logger provider can have no such pass. */
function scrubRecord({ attributes, body }: { attributes: Record<string, unknown>; body?: string }) {
  const record: ScrubbableLogRecord & { body?: unknown } = {
    attributes: { ...attributes },
    body,
    setAttribute(key, value) {
      setOwn(record.attributes, key, value)
    },
    setBody(scrubbed) {
      record.body = scrubbed
    },
  }
  scrubLogRecordForExport(record)
  const { [ATTRIBUTES_SCRUBBED_KEY]: notes, ...scrubbed } = record.attributes
  return { attributes: scrubbed, body: record.body, notes: typeof notes === 'string' ? (JSON.parse(notes) as ScrubbedNote[]) : [] }
}

/**
 * A log record keeps only its first attributes, 128 by default. The result matters more than the baggage of
 * the request, but an object always lists keys such as `0` before all others.
 */
function withKeysFirst(first: string[], attributes: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(attributes)[0] === first[0]) {
    return attributes
  }
  return new Proxy(attributes, {
    // Read again each time, because a logger can add or remove attributes.
    ownKeys: (target) => [...new Set([...first.filter((key) => Object.hasOwn(target, key)), ...Reflect.ownKeys(target)])],
  })
}

// Python's default `format(value, 'g')` precision.
const PYTHON_GENERAL_PRECISION = 6

/**
 * Reproduce CPython's `format(value, 'g')`.
 *
 * The rounding has to happen on the binary value rather than on any decimal string, because a
 * double is rarely the decimal it prints as: `0.1234555` is really 0.123455499..., which CPython
 * rounds down to `0.123455`. Formatting the shortest round-trip text instead rounds the literal
 * ties upward and gets `0.123456`. So the significand and exponent are pulled straight out of the
 * IEEE-754 bits and expanded to exact decimal digits with BigInt, then rounded half to even.
 */
function formatPythonGeneralNumber(value: number): string {
  if (Number.isNaN(value)) {
    return 'nan'
  }
  if (value === Infinity) {
    return 'inf'
  }
  if (value === -Infinity) {
    return '-inf'
  }
  if (value === 0) {
    return '0'
  }
  if (Number.isInteger(value) && Math.abs(value) < 1e6) {
    return String(value)
  }

  const sign = value < 0 ? '-' : ''
  const { digits, pointExponent } = roundToSignificantDigits(exactDecimalDigits(Math.abs(value)))

  // `g` uses scientific notation once the exponent drops below -4 or reaches the precision, and
  // always writes at least two exponent digits.
  if (pointExponent < -4 || pointExponent >= PYTHON_GENERAL_PRECISION) {
    const mantissa = stripTrailingZeros(`${digits.slice(0, 1)}.${digits.slice(1)}`)
    const exponentSign = pointExponent < 0 ? '-' : '+'
    return `${sign}${mantissa}e${exponentSign}${Math.abs(pointExponent).toString().padStart(2, '0')}`
  }
  if (pointExponent < 0) {
    return `${sign}${stripTrailingZeros(`0.${'0'.repeat(-pointExponent - 1)}${digits}`)}`
  }
  const whole = digits.slice(0, pointExponent + 1)
  const fraction = digits.slice(pointExponent + 1)
  return `${sign}${stripTrailingZeros(fraction.length === 0 ? whole : `${whole}.${fraction}`)}`
}

/**
 * Every finite double is exactly `significand * 2 ** exponent`, which has a finite decimal
 * expansion. Returns all of its digits plus the base-10 exponent of the leading one.
 */
function exactDecimalDigits(magnitude: number): { digits: string; pointExponent: number } {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, magnitude)
  const high = view.getUint32(0)
  const low = view.getUint32(4)
  const biasedExponent = (high >>> 20) & 0x7ff
  const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(low)
  // A zero biased exponent means subnormal, so there is no implicit leading one.
  const significand = biasedExponent === 0 ? fraction : fraction | (1n << 52n)
  const exponent = biasedExponent === 0 ? -1074 : biasedExponent - 1075

  if (exponent >= 0) {
    const digits = (significand << BigInt(exponent)).toString()
    return { digits, pointExponent: digits.length - 1 }
  }
  // Scaling by 5 ** -exponent turns the binary fraction into an exact decimal one.
  const digits = (significand * 5n ** BigInt(-exponent)).toString()
  return { digits, pointExponent: digits.length - 1 + exponent }
}

function roundToSignificantDigits(exact: { digits: string; pointExponent: number }): { digits: string; pointExponent: number } {
  let pointExponent = exact.pointExponent
  let kept = exact.digits.slice(0, PYTHON_GENERAL_PRECISION).padEnd(PYTHON_GENERAL_PRECISION, '0')
  const dropped = exact.digits.slice(PYTHON_GENERAL_PRECISION)
  if (dropped.length === 0) {
    return { digits: kept, pointExponent }
  }

  const first = dropped[0] ?? '0'
  const isExactHalf = first === '5' && /^0*$/u.test(dropped.slice(1))
  const lastKept = kept.charCodeAt(PYTHON_GENERAL_PRECISION - 1) - 48
  // Half to even on an exact tie, otherwise ordinary nearest.
  const roundUp = first > '5' || (isExactHalf ? lastKept % 2 === 1 : first === '5')
  if (!roundUp) {
    return { digits: kept, pointExponent }
  }

  const bumped = (BigInt(kept) + 1n).toString()
  if (bumped.length > PYTHON_GENERAL_PRECISION) {
    // 999999 carried into 1000000, so the leading digit moved up a place.
    kept = bumped.slice(0, PYTHON_GENERAL_PRECISION)
    pointExponent += 1
  } else {
    kept = bumped.padStart(PYTHON_GENERAL_PRECISION, '0')
  }
  return { digits: kept, pointExponent }
}

function stripTrailingZeros(text: string): string {
  return text.includes('.') ? text.replace(/\.?0+$/u, '') : text
}

// Python's `str.isprintable()` treats the Unicode "Other" and "Separator" categories as
// non-printable, except the ASCII space.
const PYTHON_NON_PRINTABLE = /[\p{C}\p{Z}]/u
const PYTHON_SHORT_ESCAPES: Record<string, string> = { '\t': '\\t', '\n': '\\n', '\r': '\\r' }

function pythonStringRepr(value: string): string {
  // CPython prefers single quotes, switching to double quotes only when the value contains a
  // single quote and no double quote, and escapes just the quote character it ends up using.
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let escaped = ''
  for (const char of value) {
    if (char === '\\' || char === quote) {
      escaped += `\\${char}`
      continue
    }
    const shortEscape = PYTHON_SHORT_ESCAPES[char]
    if (shortEscape !== undefined) {
      escaped += shortEscape
      continue
    }
    if (char !== ' ' && PYTHON_NON_PRINTABLE.test(char)) {
      const codePoint = char.codePointAt(0) ?? 0
      if (codePoint < 0x100) {
        escaped += `\\x${codePoint.toString(16).padStart(2, '0')}`
      } else if (codePoint < 0x10000) {
        escaped += `\\u${codePoint.toString(16).padStart(4, '0')}`
      } else {
        escaped += `\\U${codePoint.toString(16).padStart(8, '0')}`
      }
      continue
    }
    escaped += char
  }
  return `${quote}${escaped}${quote}`
}

export interface PreparedBaggage {
  readonly attributes: Readonly<Record<string, unknown>>
  readonly notes: readonly ScrubbedNote[]
  readonly scrubber: BaseScrubber
}

/** The baggage to copy onto each record of a call, scrubbed once for all of them. */
export function prepareBaggage(baggage: Readonly<Record<string, unknown>>): PreparedBaggage {
  const { scrubber } = logfireApiConfig
  const copied = Object.fromEntries(Object.entries(baggage).filter(([key]) => !isReservedKey(key)))
  const { attributes, notes } = scrubRecord({ attributes: compactBaggage(copied) })
  return { attributes, notes, scrubber }
}

/** Baggage comes from the caller of the application, and must not set attributes that Logfire reads. */
function isReservedKey(key: string): boolean {
  return (key.startsWith('logfire.') && !key.startsWith('logfire.variables.')) || key.startsWith('gen_ai.evaluation.') || key === ERROR_TYPE
}
