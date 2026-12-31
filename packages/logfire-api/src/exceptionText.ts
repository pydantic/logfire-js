import { isStackFrameLine } from './stackFrames'
import { scrubbedText } from './scrubbedNotes'
import { floorCodePointBoundary, truncateString } from './truncateString'

// Some errors render their message from their input, so it can be very long.
export const MAX_EXCEPTION_TEXT_LENGTH = 65_536
/** Scrubbing reads this much of a text. The part after the exported text can hold the word that describes it. */
export const MAX_SCANNED_EXCEPTION_TEXT_LENGTH = 262_144
// An engine stores a stack as its parts, and the first read makes a second full copy of the message. Below this
// length that costs less than the error itself has already used.
const MAX_READ_STACK_LENGTH = 10_000_000
const OMITTED_STACK = '[stack trace omitted, because it is too long]'
const UNEXPORTED_LENGTH = MAX_SCANNED_EXCEPTION_TEXT_LENGTH - MAX_EXCEPTION_TEXT_LENGTH
const MAX_FRAMES_LENGTH = 16_384
const MAX_REPLACEMENT_LENGTH = 1000
const MIN_KEPT_END_LENGTH = 8
const SCRUBBED_TEXT = '[Scrubbed]'

export const ATTR_EXCEPTION_CAUSE = 'exception.cause' as const

export function isLongExceptionText(text: unknown): text is string {
  return typeof text === 'string' && text.length > MAX_SCANNED_EXCEPTION_TEXT_LENGTH
}

/** Whether a stack must not be read, not even in part. Its length can be used. */
export function isUnreadableStack(stack: unknown): stack is string {
  return typeof stack === 'string' && stack.length > MAX_READ_STACK_LENGTH
}

/** How frame lines are scrubbed: on their own in `exception.stacktrace`, and as text in the stack of a cause. */
export type ExceptionTextKind = 'causeStack' | 'message' | 'stack'

/**
 * Scrub an exception text and limit its length. Only the start of a very long text is read and kept, because
 * nothing can tell whether the rest needs scrubbing. Its stack frames are kept, since each can be checked on its own.
 *
 * @returns The text, or what the scrubbing callback returned in its place.
 */
export function scrubExceptionText(text: string, kind: ExceptionTextKind, scrub: (text: string) => unknown): unknown {
  if (!isLongExceptionText(text)) {
    const scrubbed = scrub(text)
    // Cut only after scrubbing, since the part that is left out can hold the word that describes the rest.
    return typeof scrubbed === 'string' ? truncateString(scrubbed, MAX_EXCEPTION_TEXT_LENGTH) : scrubbed
  }
  if (kind !== 'message' && isUnreadableStack(text)) {
    return OMITTED_STACK
  }
  // Scrubbing parses JSON text to read a name that is spelled with escapes, and a part of it cannot be parsed.
  const start = copyText(text.slice(0, MAX_SCANNED_EXCEPTION_TEXT_LENGTH)).replace(/\\u00([2-7][\da-f])/giu, (_escape, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16))
  )
  const exportedEnd = Math.max(0, start.length - UNEXPORTED_LENGTH - '...'.length)
  if (kind === 'message') {
    const scrubbed = scrub(start)
    return scrubbed === start ? cutEnd(start, exportedEnd) : replacementOf(start, scrubbed)
  }

  const words: string[] = []
  const frames: string[] = []
  // The exported lines in their order. A number is the index of a frame.
  const exported: (number | string)[] = []
  let offset = 0
  for (const line of start.split('\n')) {
    const end = offset + line.length
    // The last line can be a part of a frame.
    if (end < start.length && isStackFrameLine(line)) {
      exported.push(frames.push(line) - 1)
    } else {
      words.push(line)
      if (offset < exportedEnd) {
        exported.push(end <= exportedEnd ? line : cutEnd(line, exportedEnd - offset))
      }
    }
    offset = end + 1
  }
  for (const line of lastFrames(text)) {
    exported.push(frames.push(line) - 1)
  }

  const kept = firstAndLast(frames)
  const keptText = kept.map((index) => frames[index]).join('\n')
  const message = words.join('\n')
  if (kind === 'causeStack') {
    const whole = `${message}\n${keptText}`
    const scrubbed = scrub(whole)
    return scrubbed === whole
      ? joinLines(exported, new Map(kept.map((index) => [index, frames[index] ?? ''])))
      : replacementOf(message, scrubbed)
  }
  const scrubbed = scrub(message)
  const scrubbedFrames = kept.length === 0 ? [] : limitStart(scrubbedText(scrub(keptText))).split('\n')
  return scrubbed === message && scrubbedFrames.length === kept.length
    ? joinLines(exported, new Map(kept.map((index, position) => [index, scrubbedFrames[position] ?? ''])))
    : [scrubbed === message ? SCRUBBED_TEXT : scrubbedText(replacementOf(message, scrubbed)), ...scrubbedFrames].join('\n')
}

function joinLines(lines: readonly (number | string)[], frames: ReadonlyMap<number, string>): string {
  let left = MAX_EXCEPTION_TEXT_LENGTH
  for (const frame of frames.values()) {
    left -= frame.length + 1
  }
  const result: string[] = []
  for (const line of lines) {
    if (typeof line === 'number') {
      const frame = frames.get(line)
      if (frame !== undefined) {
        result.push(frame)
      }
    } else if (left > 0) {
      result.push(limitStart(line, left - 1))
      left -= line.length + 1
    }
  }
  return result.join('\n')
}

/**
 * The replacement of a text that was not read to its end. A scrubbing callback can edit the text in place, and
 * the value at the end is then incomplete, so no pattern finds it.
 */
function replacementOf(text: string, replacement: unknown): unknown {
  if (typeof replacement === 'string') {
    // The callback can also quote or trim the text, or add to it.
    const end = lettersAndDigits(text.slice(-MAX_REPLACEMENT_LENGTH)).slice(-MIN_KEPT_END_LENGTH)
    return replacement.length > MAX_REPLACEMENT_LENGTH || lettersAndDigits(replacement).includes(end) ? SCRUBBED_TEXT : replacement
  }
  return typeof replacement === 'object' && replacement !== null ? SCRUBBED_TEXT : replacement
}

function lettersAndDigits(text: string): string {
  return text
    .replaceAll(/\\[bfnrt]/gu, '')
    .replaceAll(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase()
}

/** The first part of a long stack and its last frames, so that several of them can be joined. */
export function shortenStack(stack: string): string {
  return isUnreadableStack(stack) ? OMITTED_STACK : shortenText(stack)
}

/** As `shortenStack`, for a text that is not a stack, so that reading it makes no copy. */
export function shortenText(text: string): string {
  return isLongExceptionText(text) ? [copyText(text.slice(0, MAX_SCANNED_EXCEPTION_TEXT_LENGTH)), ...lastFrames(text)].join('\n') : text
}

/** The frame lines at the end of a long stack, after the part that scrubbing reads. The first line can be incomplete. */
export function lastFrames(stack: string): string[] {
  return copyText(stack.slice(Math.max(MAX_SCANNED_EXCEPTION_TEXT_LENGTH, stack.length - 2 * MAX_FRAMES_LENGTH)))
    .split('\n')
    .slice(1)
    .filter(isStackFrameLine)
}

/** The indexes of the first frames, which show where an error was thrown, and of the last ones, where the work started. */
function firstAndLast(frames: readonly string[]): number[] {
  const take = (indexes: readonly number[]) => {
    let length = 0
    return indexes.filter((index) => (length += (frames[index]?.length ?? 0) + 1) <= MAX_FRAMES_LENGTH)
  }
  const indexes = [...frames.keys()]
  const first = take(indexes)
  return [...first, ...take(indexes.slice(first.length).reverse()).reverse()]
}

function cutEnd(text: string, length: number): string {
  return `${text.slice(0, floorCodePointBoundary(text, length))}...`
}

/** The end of a long text was not read in full, so unlike `truncateString` this never keeps it. */
function limitStart(text: string, maxLength: number = MAX_EXCEPTION_TEXT_LENGTH): string {
  return text.length <= maxLength ? text : cutEnd(text, Math.max(0, maxLength - 3))
}

/** Engines can keep the whole original in memory for a part of it, here until the span is exported. */
function copyText(text: string): string {
  return JSON.parse(JSON.stringify(text)) as string
}
