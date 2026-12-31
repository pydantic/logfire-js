import {
  ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY,
  ATTRIBUTES_SCRUBBED_KEY,
  ATTRIBUTES_SPAN_TYPE_KEY,
  JSON_NULL_FIELDS_KEY,
  JSON_SCHEMA_KEY,
} from './constants'
import { isIntegerKey, recordFromEntries } from './ownRecord'

export const INVALID_ATTRIBUTES_KEY = 'logfire.invalid_attributes'
// The SDK writes these about the other attributes, and the platform and the exporters trust them.
const SDK_KEYS = new Set<string>([
  ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY,
  ATTRIBUTES_SCRUBBED_KEY,
  ATTRIBUTES_SPAN_TYPE_KEY,
  JSON_NULL_FIELDS_KEY,
  JSON_SCHEMA_KEY,
])
const MAX_INTEGER_KEYS = 1000

/**
 * The attributes of a call as a record that is safe to copy and to serialize key by key. Untyped
 * callers pass other values too, and spreading text gives one attribute per character.
 */
export function toAttributeRecord(attributes: unknown): Record<string, unknown> {
  if (attributes === null || attributes === undefined) {
    return {}
  }
  if (typeof attributes !== 'object' || attributes instanceof String || ArrayBuffer.isView(attributes)) {
    return { [INVALID_ATTRIBUTES_KEY]: attributes }
  }
  const keys = Object.keys(attributes)
  // Integer keys come first, in ascending order.
  const lastInteger = keys[MAX_INTEGER_KEYS]
  const hasTooManyIntegerKeys = lastInteger !== undefined && isIntegerKey(lastInteger)
  if (!hasTooManyIntegerKeys && !keys.some((key) => SDK_KEYS.has(key))) {
    return attributes as Record<string, unknown>
  }
  const record = attributes as Record<string, unknown>
  const named = new Map<string, unknown>()
  const numbered = new Map<string, unknown>()
  for (const key of keys) {
    if (!SDK_KEYS.has(key)) {
      const target = hasTooManyIntegerKeys && isIntegerKey(key) ? numbered : named
      target.set(key, record[key])
    }
  }
  // OpenTelemetry copies top-level attributes in ascending order, which is slow for sparse integer keys.
  if (numbered.size > 0) {
    named.set(INVALID_ATTRIBUTES_KEY, recordFromEntries(numbered))
  }
  return Object.fromEntries(named)
}
