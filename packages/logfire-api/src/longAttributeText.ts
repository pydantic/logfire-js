import { ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE } from '@opentelemetry/semantic-conventions'

import type { BaseScrubber, ScrubbedNote } from './AttributeScrubber'
import { ATTR_EXCEPTION_CAUSE, isLongExceptionText, MAX_EXCEPTION_TEXT_LENGTH, scrubExceptionText } from './exceptionText'
import { getOwn } from './ownRecord'
import { truncateString } from './truncateString'

type UnknownRecord = Record<string, unknown>

const MAX_CAUSE_LEVELS = 20
// A custom scrubber can drop empty values.
const PLACEHOLDER = '...'

export interface LongText {
  key: string
  parents: string[]
  text: string
}

/** Take very long exception texts out of the attributes, so that they are scrubbed apart from the rest. */
export function takeLongTexts(attributes: UnknownRecord, scrubber: BaseScrubber): readonly [UnknownRecord, LongText[]] {
  const taken: LongText[] = []
  const isSafe = (key: string) => scrubber.isSafeAttributeKey?.(key) === true
  const rest = { ...attributes }
  for (const key of [ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE]) {
    const text = getOwn(attributes, key)
    if (isLongExceptionText(text) && !isSafe(key)) {
      taken.push({ key, parents: [], text })
      rest[key] = PLACEHOLDER
    }
  }
  const cause = getOwn(attributes, ATTR_EXCEPTION_CAUSE)
  if (cause !== undefined && !isSafe(ATTR_EXCEPTION_CAUSE)) {
    rest[ATTR_EXCEPTION_CAUSE] = mapCauseText(cause, [ATTR_EXCEPTION_CAUSE], (key, text, parents) => {
      if (!isLongExceptionText(text)) {
        return text
      }
      taken.push({ key, parents, text })
      return PLACEHOLDER
    })
  }
  return taken.length === 0 ? [attributes, taken] : [rest, taken]
}

/** Scrub the taken texts and put them back, unless the record that held them was replaced. */
export function returnLongTexts(
  scrubbed: UnknownRecord,
  taken: readonly LongText[],
  scrubber: BaseScrubber,
  notes: ScrubbedNote[]
): UnknownRecord {
  return taken.reduce((record, { key, parents, text }) => {
    const scrub = (part: string): unknown => {
      const [result, partNotes] = scrubber.scrubValue<unknown>(parents, Object.fromEntries([[key, part]]))
      notes.push(...partNotes)
      return isPlainRecord(result) ? getOwn(result, key) : result
    }
    const kind = key === ATTR_EXCEPTION_STACKTRACE ? 'stack' : key === 'stacktrace' ? 'causeStack' : 'message'
    return replaceIn(record, [...parents, key], () => scrubExceptionText(text, kind, scrub)) as UnknownRecord
  }, scrubbed)
}

// A custom scrubber can return a frozen record, so the change goes into a copy.
function replaceIn(record: unknown, [key, ...rest]: readonly string[], change: () => unknown): unknown {
  if (key === undefined) {
    return change()
  }
  return isPlainRecord(record) && Object.hasOwn(record, key)
    ? { ...record, ...Object.fromEntries([[key, replaceIn(record[key], rest, change)]]) }
    : record
}

/** Cut the scrubbed texts of a cause and of its own causes. */
export function limitCauseText(cause: unknown): unknown {
  return mapCauseText(cause, [], (_key, text) => truncateString(text, MAX_EXCEPTION_TEXT_LENGTH))
}

function mapCauseText(cause: unknown, path: string[], change: (key: string, text: string, parents: string[]) => string): unknown {
  if (!isPlainRecord(cause) || path.length > MAX_CAUSE_LEVELS) {
    return cause
  }
  let entries: [string, unknown][]
  try {
    entries = Object.entries(cause)
  } catch {
    // Serialization reports a getter that throws.
    return cause
  }
  return Object.fromEntries(
    entries.map(([key, value]) => {
      // A cause that is not an error is recorded as its value alone.
      const isText = key === 'message' || key === 'stacktrace' || (key === 'value' && entries.length === 1)
      if (isText && typeof value === 'string') {
        return [key, change(key, value, path)]
      }
      return [key, key === 'cause' ? mapCauseText(value, [...path, key], change) : value]
    })
  )
}

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
