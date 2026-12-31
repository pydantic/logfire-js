/**
 * Scrubbing for text that evals exports in another shape than the application wrote it.
 *
 * The export pass matches patterns against a value and the keys around it. A value that is cut, or
 * moved away from the key that names it, has to be checked here, before that context is gone.
 */

import type { JsonPath, ScrubbedNote } from '../AttributeScrubber'
import { MAX_EXCEPTION_TEXT_LENGTH, scrubExceptionText } from '../exceptionText'
import { scrubOrFail } from '../exportScrubbing'
import { logfireApiConfig } from '../logfireApiConfig'
import { scrubbedText } from '../scrubbedNotes'
import { attributeJsonReplacer } from '../serializeAttributes'
import { truncateString } from '../truncateString'
import type { EvaluatorFailureRecord } from './types'

function isSafeAttribute(key: string): boolean {
  return logfireApiConfig.scrubber.isSafeAttributeKey?.(key) === true
}

function scrubEntry(parent: string, key: string, value: unknown, notes: ScrubbedNote[] = []): unknown {
  const scrubbed = scrubOrFail([parent], Object.fromEntries([[key, value]]), notes)
  // A scrubber can replace the name too.
  return typeof scrubbed === 'string' ? scrubbed : Object.values(scrubbed as Record<string, unknown>)[0]
}

/**
 * The text to export for a value that leaves the `key` naming it. A value that is sensitive without
 * the key is returned as it is: the export pass still scrubs it, and a local report can show it.
 */
export function scrubByKey(attribute: string, key: string, value: unknown): string {
  const text = valueText(value)
  if (isSafeAttribute(attribute)) {
    return text
  }
  const withKey = valueText(scrubEntry(attribute, key, value))
  const withoutKey = valueText(scrubOrFail([attribute], value, []))
  return withKey === withoutKey ? text : withKey
}

/**
 * The baggage to copy onto every evaluation record of a call. The export pass scrubs each record and
 * writes a note, with the full path, for every match. One marker for an entry with several matches
 * keeps the records small when a call has many results.
 */
export function compactBaggage(baggage: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(baggage).map(([key, value]) => {
      const notes: ScrubbedNote[] = []
      if (!isSafeAttribute(key)) {
        scrubEntry('attributes', key, value, notes)
      }
      return [key, notes.length > 1 ? `[Scrubbed due to '${notes[0]?.matched_substring ?? ''}']` : value]
    })
  )
}

/** Label shares are keyed by the label text, and scrubbing never rewrites a key. */
export function scrubLabelShares(
  attribute: string,
  labels: Record<string, Record<string, number>>
): Record<string, Record<string, number>> {
  if (isSafeAttribute(attribute)) {
    return labels
  }
  return Object.fromEntries(
    Object.entries(labels).map(([name, shares]) => {
      const scrubbed = new Map<string, number>()
      for (const [label, share] of Object.entries(shares)) {
        const text = valueText(scrubOrFail([attribute, 'averages', 'labels', name], label, []))
        scrubbed.set(text, (scrubbed.get(text) ?? 0) + share)
      }
      return [name, Object.fromEntries(scrubbed)]
    })
  )
}

function matchedText(text: string): string | undefined {
  // The label keeps the text from being valid JSON, which the scrubber would parse and write again.
  const labelled = `text: ${text}`
  const notes: ScrubbedNote[] = []
  return scrubOrFail(['text'], labelled, notes) === labelled ? undefined : (notes[0]?.matched_substring ?? '')
}

/** Whether scrubbing would redact `text`. Ask before showing a part of it that has lost its context. */
export function isSensitive(text: string): boolean {
  return matchedText(text) !== undefined
}

/**
 * `excerpt`, extended so that the export pass still redacts it when `original` is sensitive but the
 * part that shows it was cut or rewritten. The excerpt is replaced only when no matched word can mark it.
 */
export function keepSensitive(excerpt: string, original: string): string {
  if (excerpt === original) {
    return excerpt
  }
  const word = matchedText(original)
  if (word === undefined || isSensitive(excerpt)) {
    return excerpt
  }
  const marked = `${excerpt} (includes '${word}')`
  return word.length <= MAX_WORD_LENGTH && isSensitive(marked) ? marked : `<scrubbed, ${original.length.toString()} chars>`
}

// A custom pattern can match a long part of the text, which must not bring back what was cut.
const MAX_WORD_LENGTH = 50

/**
 * A value as label text, such as a matrix axis label for a case's own output or metadata. The bare `JSON.stringify` this used to
 * end on is not total: it throws on a BigInt at any depth, which lost the whole analysis to a
 * report-evaluator failure. A top-level BigInt joins the other primitives, because a label wants
 * `9007199254740993` and not a quoted string, and the rest goes through the replacer the attribute
 * seam already applies.
 */
export function valueText(v: unknown): string {
  if (typeof v === 'string') {
    return v
  }
  if (typeof v === 'bigint' || typeof v === 'boolean' || typeof v === 'number') {
    return String(v)
  }
  try {
    const serialized: unknown = JSON.stringify(v, attributeJsonReplacer)
    return typeof serialized === 'string' ? serialized : scrubbedText(v)
  } catch {
    return scrubbedText(v)
  }
}

/** Cut failure text for export. Scrubbing comes first, because the part that is left out can hold the sensitive word. */
export function limitErrorText(attribute: string, path: JsonPath, text: string, isStack = false): string {
  if (text.length <= MAX_EXCEPTION_TEXT_LENGTH) {
    return text
  }
  const scrub = (part: string) => (isSafeAttribute(attribute) ? part : scrubOrFail(path, part, []))
  return truncateString(valueText(scrubExceptionText(text, isStack ? 'causeStack' : 'message', scrub)), MAX_EXCEPTION_TEXT_LENGTH)
}

export function limitFailureTexts(attribute: string, failures: readonly EvaluatorFailureRecord[]): EvaluatorFailureRecord[] {
  return failures.map((failure, index) => {
    const limit = (key: string, text: string, isStack = false) => limitErrorText(attribute, [attribute, index, key], text, isStack)
    return {
      ...failure,
      error_message: limit('error_message', failure.error_message),
      ...(failure.error_stacktrace === undefined ? {} : { error_stacktrace: limit('error_stacktrace', failure.error_stacktrace, true) }),
    }
  })
}
