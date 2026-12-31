import { isErrorObject } from '../isErrorObject'
import { getSafeErrorMessage, getSafeErrorStack, stringifyThrownValue } from '../spanException'
import type { EvaluationReason, EvaluationResultJson, EvaluatorFailureRecord, EvaluatorOutput, EvaluatorSpec } from './types'

export function evaluationResultsFromOutput(
  raw: EvaluatorOutput,
  defaultName: string,
  source: EvaluatorSpec,
  evaluatorVersion?: string
): EvaluationResultJson[] {
  const output = unwrapPrimitive(raw)
  if (isEvaluationScalar(output)) {
    return [buildEvaluationResultJson(defaultName, output, source, evaluatorVersion)]
  }
  return Object.entries(output).map(([name, value]) => buildEvaluationResultJson(name, value, source, evaluatorVersion))
}

/**
 * A result map and an `EvaluationReason` are both plain objects, so they can only be
 * told apart by their shape. `EvaluationReason` declares exactly a scalar `value` and
 * an optional string `reason`, so anything else is a result map. Key names alone are
 * not enough: `{ value: 0.8, reason: 0.9 }` is a legal map of scores.
 */
function isSoleEvaluationReason(value: unknown): value is EvaluationReason {
  if (!isEvaluationReason(value)) {
    return false
  }
  return Object.entries(value).every(
    ([key, entry]) =>
      (key === 'value' && isScalar(unwrapPrimitive(entry))) ||
      (key === 'reason' && (typeof unwrapPrimitive(entry) === 'string' || entry === undefined))
  )
}

/**
 * Template helpers such as Hono's `html` return a `String` object typed as `string`. Left wrapped, it
 * is read as a map with one entry per character.
 */
function unwrapPrimitive<T>(value: T): T {
  if (value instanceof String || value instanceof Number || value instanceof Boolean) {
    return value.valueOf() as T
  }
  return value
}

function isScalar(value: unknown): value is boolean | number | string {
  return typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string'
}

export function buildEvaluationResultJson(
  name: string,
  value: boolean | EvaluationReason | number | string,
  source: EvaluatorSpec,
  evaluatorVersion?: string
): EvaluationResultJson {
  const reason = isEvaluationReason(value) ? (unwrapPrimitive(value.reason) ?? null) : null
  const scalar = unwrapPrimitive(isEvaluationReason(value) ? value.value : value)
  if (typeof scalar === 'number' && !Number.isFinite(scalar)) {
    // `EvaluationScalar` is `bool | int | Annotated[float, Field(allow_inf_nan=False)] | str`, so
    // pydantic-evals rejects these and reports an evaluator failure. Both callers here run inside
    // a try that does the same, and a non-finite score would otherwise make every aggregate over
    // that key NaN.
    throw new Error(`Evaluator returned a non-finite value for ${name}: ${String(scalar)}`)
  }
  const out: EvaluationResultJson = {
    name,
    reason,
    source,
    value: scalar,
  }
  if (evaluatorVersion !== undefined) {
    out.evaluator_version = evaluatorVersion
  }
  return out
}

/** What a failure record says about an error. Reading it must not fail, or the failure itself would be lost. */
export function describeError(err: unknown): Pick<EvaluatorFailureRecord, 'error_message' | 'error_stacktrace' | 'error_type'> {
  if (!isErrorObject(err)) {
    return { error_message: stringifyThrownValue(err), error_type: 'Error' }
  }
  const stack = getSafeErrorStack(err)
  return {
    error_message: getSafeErrorMessage(err),
    error_type: getErrorType(err),
    ...(stack === undefined ? {} : { error_stacktrace: stack }),
  }
}

function getErrorType(err: Error): string {
  try {
    return err.constructor.name
  } catch {
    return 'Error'
  }
}

export function buildEvaluatorFailureRecord(
  err: unknown,
  name: string,
  source: EvaluatorSpec,
  evaluatorVersion?: string
): EvaluatorFailureRecord {
  const out: EvaluatorFailureRecord = {
    ...describeError(err),
    name,
    source,
  }
  if (evaluatorVersion !== undefined) {
    out.evaluator_version = evaluatorVersion
  }
  return out
}

export function isEvaluationReason(value: unknown): value is EvaluationReason {
  return typeof value === 'object' && value !== null && 'value' in value && !Array.isArray(value)
}

function isEvaluationScalar(value: EvaluatorOutput): value is boolean | EvaluationReason | number | string {
  return typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string' || isSoleEvaluationReason(value)
}
