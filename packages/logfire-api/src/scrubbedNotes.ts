import type { JsonPath, ScrubbedNote } from './AttributeScrubber'
import { truncateString } from './truncateString'

// Notes repeat the path of every redacted value, so without limits they can outgrow the value itself.
const MAX_NOTES = 100
const MAX_PATH_PARTS = 100
const MAX_PATH_PART_LENGTH = 200
const MAX_NOTES_LENGTH = 16_000

function noteLength({ matched_substring, path }: ScrubbedNote): number {
  return path.reduce<number>((total, part) => total + String(part).length, matched_substring.length)
}

// Kept beside the list, because a value can have far more redactions than notes.
const sizes = new WeakMap<ScrubbedNote[], { count: number; isFull: boolean; length: number }>()

function sizeOf(notes: ScrubbedNote[]) {
  let size = sizes.get(notes)
  if (size?.count !== notes.length) {
    size = { count: notes.length, isFull: false, length: notes.reduce((total, note) => total + noteLength(note), 0) }
    sizes.set(notes, size)
  }
  return size
}

/** Add notes to `target` until it is full. The first note always fits, because it also tells callers that something was redacted. */
export function addScrubbedNotes(target: ScrubbedNote[], notes: Iterable<ScrubbedNote>): void {
  const size = sizeOf(target)
  for (const { matched_substring, path } of notes) {
    if (size.isFull || target.length >= MAX_NOTES) {
      return
    }
    const note: ScrubbedNote = {
      matched_substring: truncateString(matched_substring, MAX_PATH_PART_LENGTH),
      path: path.slice(0, MAX_PATH_PARTS).map((part) => (typeof part === 'string' ? truncateString(part, MAX_PATH_PART_LENGTH) : part)),
    }
    const length = size.length + noteLength(note)
    if (target.length > 0 && length > MAX_NOTES_LENGTH) {
      size.isFull = true
      return
    }
    target.push(note)
    size.length = length
    size.count = target.length
  }
}

/** Notes read back from an attribute, which an application can set to anything. */
export function* validScrubbedNotes(value: unknown): Iterable<ScrubbedNote> {
  if (!Array.isArray(value)) {
    return
  }
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const { matched_substring, path } = item as Partial<Record<keyof ScrubbedNote, unknown>>
    if (typeof matched_substring === 'string' && Array.isArray(path) && path.every((part) => ['number', 'string'].includes(typeof part))) {
      yield { matched_substring, path: path as JsonPath }
    }
  }
}

export const SCRUBBING_FAILED_VALUE = '[Scrubbing failed]'

/** The text of a scrubbed value. A scrubbing callback can return an object that has no text. */
export function scrubbedText(value: unknown): string {
  try {
    return String(value)
  } catch {
    return SCRUBBING_FAILED_VALUE
  }
}
