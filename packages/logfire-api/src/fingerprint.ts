import { isErrorObject } from './isErrorObject'
import { murmurhash3x64128 } from './murmurhash'
import { isUnreadableStack, lastFrames, MAX_SCANNED_EXCEPTION_TEXT_LENGTH } from './exceptionText'
import { stringifyValue } from './formatter'
import { isSpacedNameFrameLine, isStackFrameLine, MAX_FRAME_LINE_LENGTH } from './stackFrames'

const HEADER_SAMPLE_LENGTH = 1000
const MAX_NAME_ENDS = 100

interface StackFrame {
  fileName?: string
  functionName: string
}

const V8_PATTERN_WITH_PARENS = /^\s*at\s+(.+?)\s+\((.+?):\d+:\d+\)/u
const V8_PATTERN_NO_PARENS = /^\s*at\s+(.+?):\d+:\d+/u
const V8_PATTERN_EVAL = /^\s*at\s+(.+?)\s+\((.+?)\)/u
const V8_PATTERN_BARE = /^\s*at\s+(.+)/u
const URL_FRAME_PATTERN = /@[a-z][\w+.-]*:\S*:\d+:\d+$/iu
const INDENTED_V8_LINE_PATTERN = /^(?:\s{3}|\t)\s*at /u
const FIREFOX_PATTERN = /^(.+?)@(.+?):\d+:\d+/u

/**
 * Parses a JavaScript stack trace string into structured frames.
 *
 * Handles common stack trace formats:
 * - V8/Node.js: "    at functionName (file:line:col)" or "    at file:line:col"
 * - Firefox: "functionName@file:line:col"
 */
function parseStackFrames(stack: string | undefined, error?: Error): StackFrame[] {
  if (stack === undefined || stack === '' || isUnreadableStack(stack)) {
    return []
  }

  const frames: StackFrame[] = []
  const lines = withoutMessageLines(linesAfterHeader(stack, error), error)

  for (const line of lines) {
    const withParensMatch = V8_PATTERN_WITH_PARENS.exec(line)
    const noParensMatch = V8_PATTERN_NO_PARENS.exec(line)
    const evalMatch = V8_PATTERN_EVAL.exec(line)
    const bareMatch = V8_PATTERN_BARE.exec(line)
    const firefoxMatch = hasTooManyNameEnds(line) ? null : FIREFOX_PATTERN.exec(line)

    if (withParensMatch?.[1] !== undefined && withParensMatch[2] !== undefined) {
      frames.push({
        fileName: extractModuleName(withParensMatch[2]),
        functionName: withParensMatch[1],
      })
    } else if (noParensMatch?.[1] !== undefined) {
      frames.push({
        fileName: extractModuleName(noParensMatch[1]),
        functionName: '<anonymous>',
      })
    } else if (evalMatch?.[1] !== undefined && evalMatch[2] !== undefined) {
      frames.push({
        fileName: extractModuleName(evalMatch[2]),
        functionName: evalMatch[1],
      })
    } else if (bareMatch?.[1] !== undefined) {
      frames.push({
        functionName: bareMatch[1],
      })
    } else if (firefoxMatch?.[2] !== undefined) {
      frames.push({
        fileName: extractModuleName(firefoxMatch[2]),
        functionName: firefoxMatch[1] ?? '<anonymous>',
      })
    }
  }

  return frames
}

/**
 * The lines of a stack without the error message. V8 starts a stack with the message, and a line of it
 * such as `at noon` or `user@example.com 10:11:12` would otherwise become part of the fingerprint.
 */
function linesAfterHeader(stack: string, error: Error | undefined): string[] {
  const message = errorText(error?.message ?? '')
  if (stack.length > MAX_SCANNED_EXCEPTION_TEXT_LENGTH) {
    return linesAfterLongHeader(stack, message)
  }
  if (message === '') {
    return linesFromFirstFrame(stack.split('\n'))
  }
  const start = stack.startsWith(message) ? 0 : stack.indexOf(`: ${message}`)
  const end = start <= 0 ? message.length : start + 2 + message.length
  if (start >= 0 && !stack.slice(0, start).includes('\n') && (end === stack.length || stack[end] === '\n')) {
    return stack.slice(end + 1).split('\n')
  }
  // The message is not in the stack, or it changed after the stack was captured.
  const lines = stack.split('\n')
  const isV8 = isV8Stack(lines)
  return lines.filter((line) => isFrameLine(line, isV8))
}

/**
 * The header can have more lines than the current message, and a stack can contain the stack of another error with
 * its own message. The lines of an unchanged stack all have the indentation of V8, so they are kept.
 */
function withoutMessageLines(lines: string[], error: Error | undefined): string[] {
  const isV8 = isV8Stack(lines)
  if (!isV8) {
    // Only V8 adds the message, and some engines have frames without a full location.
    return (error?.message ?? '') === '' ? lines : lines.filter((line) => isFrameLine(line, false))
  }
  const isIndented = lines.some((line) => INDENTED_V8_LINE_PATTERN.test(line) && isFrameLine(line, true))
  return lines.filter((line) => isUsualV8Line(line) || (!isIndented && isFrameLine(line, true)))
}

/** Whether a line has the indentation of V8, and, apart from a note that zone.js or `inspect` adds, ends like a frame or is only a name. */
function isUsualV8Line(line: string): boolean {
  return (
    INDENTED_V8_LINE_PATTERN.test(line) &&
    /(?:\)|:\d+|:0x[\da-f]+|<anonymous>)(?: \{| \[[^\]]*\])?\r?$|^\s*at (?:async |new )?\S+$/iu.test(line)
  )
}

/** An application can copy any value to an error, and a nested array takes long to convert. */
function errorText(value: unknown): string {
  return typeof value === 'string' ? value : stringifyValue(value)
}

/** Firefox and Safari start a stack at the top frame, and V8 starts it with the name of the error. */
function linesFromFirstFrame(lines: string[]): string[] {
  return isFrameLine(lines[0] ?? '', isV8Stack(lines)) ? lines : lines.slice(1)
}

function isV8Stack(lines: readonly string[]): boolean {
  return lines.some((line) => /^\s*at /u.test(line))
}

/** Only V8 puts the message in the stack. Elsewhere a line can start with any name before its location. */
function isFrameLine(line: string, isV8: boolean): boolean {
  return isStackFrameLine(line) || isSpacedNameFrameLine(line) || (!isV8 && !hasTooManyNameEnds(line) && URL_FRAME_PATTERN.test(line))
}

/** The patterns for Firefox and Safari try every `@` of a line as the end of a name. */
function hasTooManyNameEnds(line: string): boolean {
  return line.length > MAX_FRAME_LINE_LENGTH && line.split('@').length > MAX_NAME_ENDS
}

/** Compare only the ends of a long message, and read only the end of a stack that does not start with it. */
function linesAfterLongHeader(stack: string, message: string): string[] {
  const [first, last] = [message.slice(0, HEADER_SAMPLE_LENGTH), message.slice(-HEADER_SAMPLE_LENGTH)]
  const nameLength = stack.startsWith(first) ? 0 : stack.slice(0, 2 * HEADER_SAMPLE_LENGTH).indexOf(`: ${first}`) + 2
  const end = nameLength + message.length
  const isHeader = nameLength !== 1 && !stack.slice(0, nameLength).includes('\n') && stack.startsWith(last, end - last.length)
  if (message !== '' && !(isHeader && (end === stack.length || stack[end] === '\n'))) {
    return lastFrames(stack)
  }
  // The last line can be incomplete.
  const lines = stack
    .slice(message === '' ? 0 : end + 1)
    .slice(0, MAX_SCANNED_EXCEPTION_TEXT_LENGTH)
    .split('\n')
  const isComplete = message !== '' && stack.length - end - 1 <= MAX_SCANNED_EXCEPTION_TEXT_LENGTH
  const complete = isComplete ? lines : [...lines.slice(0, -1), ...lastFrames(stack)]
  return message === '' ? linesFromFirstFrame(complete) : complete
}

/**
 * Extracts a module-like name from a file path for stable fingerprinting.
 * Removes absolute path prefixes and file extensions to make fingerprints
 * portable across different environments.
 */
function extractModuleName(filePath: string): string {
  // The query and the fragment of a page URL change with the visit, and can contain anything.
  const withoutFragment = filePath.replace(/^(https?:[^#]*)#.*$/iu, '$1')
  const path = withoutFragment.replace(/\?.*$/u, '')
  // Windows paths use backslashes, which the prefix rules below would never match.
  const moduleName = path
    .replaceAll('\\', '/')
    .replace(/^file:\/\//u, '')
    .replace(/^.*?\/node_modules\//u, '')
    .replace(/^.*?\/(src\/)/u, '$1')
  // The extension before a query has always been part of the fingerprint, so it stays.
  return path === withoutFragment ? moduleName.replace(/\.[jt]sx?$/u, '') : moduleName
}

// The errors at the start of a cause chain or a list already tell two failures apart.
export const MAX_CAUSE_DEPTH = 10
const MAX_ERRORS = 50

interface CanonicalizationState {
  errors: number
  seen: WeakSet<Error>
}

/**
 * Creates a canonical string representation of an error for fingerprinting.
 *
 * The canonical format is designed for stability:
 * - Uses error type (constructor name)
 * - Uses function names from stack frames
 * - Deduplicates repeated frames (handles recursion)
 * - Includes error.cause chain
 * - Handles AggregateError by sorting and including all errors
 *
 * Line numbers are intentionally excluded since they change frequently
 * when code is edited, but the same logical error should produce the
 * same fingerprint.
 */
export function canonicalizeError(error: Error, seen: WeakSet<Error> = new WeakSet<Error>()): string {
  return canonicalize(error, { errors: 0, seen }, 0)
}

function canonicalize(error: Error, state: CanonicalizationState, depth: number): string {
  if (state.seen.has(error)) {
    return '[circular]'
  }
  state.seen.add(error)
  state.errors++

  const lines: string[] = []

  lines.push(errorText(error.constructor.name || 'Error'))
  lines.push('----')

  const frames = parseStackFrames(error.stack, error)
  const seenFrames = new Set<string>()

  for (const frame of frames) {
    const frameKey = `${frame.functionName}|${frame.fileName ?? ''}`
    if (seenFrames.has(frameKey)) {
      continue
    }
    seenFrames.add(frameKey)

    if (frame.fileName !== undefined && frame.fileName !== '') {
      lines.push(`${frame.fileName}:${frame.functionName}`)
    } else {
      lines.push(frame.functionName)
    }
  }

  if (error instanceof AggregateError && Array.isArray(error.errors)) {
    const errorStrings: string[] = []
    for (const member of error.errors) {
      if (state.errors >= MAX_ERRORS || depth >= MAX_CAUSE_DEPTH) {
        break
      }
      if (isErrorObject(member)) {
        errorStrings.push(canonicalize(member, state, depth + 1))
      }
    }
    errorStrings.sort()

    if (errorStrings.length > 0) {
      lines.push('----AGGREGATE----')
      lines.push(errorStrings.join('\n----\n'))
    }
  }

  if (depth < MAX_CAUSE_DEPTH && isErrorObject(error.cause)) {
    lines.push('----CAUSE----')
    lines.push(canonicalize(error.cause, state, depth + 1))
  }

  return lines.join('\n')
}

/**
 * Computes a fingerprint for an error that can be used to group
 * similar errors into issues.
 *
 * The fingerprint is a MurmurHash3 128-bit hash of the canonicalized error representation.
 * Errors with the same stack trace structure (ignoring line numbers) will
 * produce the same fingerprint.
 */
export function computeFingerprint(error: Error): string {
  const canonical = canonicalizeError(error)
  return murmurhash3x64128(canonical)
}
