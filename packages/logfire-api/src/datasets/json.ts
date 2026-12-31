import { truncateString } from '../formatter'
import type { EvaluationDatasetValueContext, EvaluationDatasetValueSerializer } from './evaluation'

export class DatasetSerializationError extends Error {
  override name = 'DatasetSerializationError'
}

export function normalizeHostedJsonValue(
  value: unknown,
  context: EvaluationDatasetValueContext,
  serializeValue: EvaluationDatasetValueSerializer | undefined
): unknown {
  return normalizeValue(value, context, serializeValue, new WeakSet(), new Set())
}

function normalizeValue(
  value: unknown,
  context: EvaluationDatasetValueContext,
  serializeValue: EvaluationDatasetValueSerializer | undefined,
  ancestors: WeakSet<object>,
  serializedValues: Set<unknown>
): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      return value
    }
    return normalizeUnsupportedValue(value, context, serializeValue, ancestors, serializedValues, 'non-finite numbers')
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return normalizeUnsupportedValue(value, context, serializeValue, ancestors, serializedValues, 'invalid Dates')
    }
    return value.toISOString()
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new DatasetSerializationError(`${formatContext(context)} contains a circular array`)
    }
    ancestors.add(value)
    const parentPath = shortenPath(context.path)
    try {
      return value.map((item, index) =>
        normalizeValue(item, { ...context, path: `${parentPath}[${index.toString()}]` }, serializeValue, ancestors, serializedValues)
      )
    } finally {
      ancestors.delete(value)
    }
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      throw new DatasetSerializationError(`${formatContext(context)} contains a circular object`)
    }
    ancestors.add(value)
    const parentPath = shortenPath(context.path)
    try {
      // Assigning into a plain object would invoke the `__proto__` setter rather than create an
      // own property, so a JSON-parsed value carrying an own `__proto__` key would lose it here
      // without any error. `Object.fromEntries` defines own properties, as `vars/template.ts`
      // already does for the same reason.
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          normalizeValue(item, { ...context, path: objectPath(parentPath, key) }, serializeValue, ancestors, serializedValues),
        ])
      )
    } finally {
      ancestors.delete(value)
    }
  }
  return normalizeUnsupportedValue(value, context, serializeValue, ancestors, serializedValues, describeUnsupportedValue(value))
}

function normalizeUnsupportedValue(
  value: unknown,
  context: EvaluationDatasetValueContext,
  serializeValue: EvaluationDatasetValueSerializer | undefined,
  ancestors: WeakSet<object>,
  serializedValues: Set<unknown>,
  reason: string
): unknown {
  if (serializeValue === undefined) {
    throw new DatasetSerializationError(`${formatContext(context)} contains unsupported ${reason}; pass serializeValue to convert it`)
  }
  if (serializedValues.has(value)) {
    throw new DatasetSerializationError(`${formatContext(context)} serializeValue returned the same unsupported ${reason}`)
  }
  serializedValues.add(value)
  try {
    const serialized = serializeValue(value, context)
    if (serialized === undefined) {
      throw new DatasetSerializationError(`${formatContext(context)} contains unsupported ${reason}; serializeValue did not convert it`)
    }
    return normalizeValue(serialized, context, serializeValue, ancestors, serializedValues)
  } finally {
    serializedValues.delete(value)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function describeUnsupportedValue(value: unknown): string {
  switch (typeof value) {
    case 'bigint':
      return 'bigint value'
    case 'function':
      return 'function value'
    case 'symbol':
      return 'symbol value'
    case 'undefined':
      return 'undefined value'
    case 'boolean':
      return 'boolean value'
    case 'number':
      return 'number value'
    case 'string':
      return 'string value'
    case 'object':
      if (value instanceof Map) {
        return 'Map value'
      }
      if (value instanceof Set) {
        return 'Set value'
      }
      return `${objectTypeName(value)} instance`
    default:
      return `${typeof value} value`
  }
}

function objectTypeName(value: object | null): string {
  if (value === null) {
    return 'null'
  }
  const constructor = (value as { constructor?: { name?: unknown } }).constructor
  const name = constructor?.name
  return typeof name === 'string' && name !== '' ? name : 'object'
}

const MAX_PARENT_PATH_LENGTH = 500

/** Every member repeats the path of its parent, so a long key must not be copied once per member. */
function shortenPath(path: string): string {
  return truncateString(path, MAX_PARENT_PATH_LENGTH)
}

function objectPath(base: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/u.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`
}

function formatContext(context: EvaluationDatasetValueContext): string {
  const caseLabel =
    context.caseName !== undefined
      ? ` for case ${JSON.stringify(context.caseName)}`
      : context.caseIndex !== undefined
        ? ` for case index ${context.caseIndex.toString()}`
        : ''
  return `pushEvaluationDataset ${context.field}${caseLabel} at ${context.path}`
}
