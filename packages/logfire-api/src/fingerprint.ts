import { isErrorObject } from './isErrorObject'
import { murmurhash3x64128 } from './murmurhash'

interface StackFrame {
  fileName?: string
  functionName: string
}

const V8_PATTERN_WITH_PARENS = /^\s*at\s+(.+?)\s+\((.+?):\d+:\d+\)/u
const V8_PATTERN_NO_PARENS = /^\s*at\s+(.+?):\d+:\d+/u
const V8_PATTERN_EVAL = /^\s*at\s+(.+?)\s+\((.+?)\)/u
const V8_PATTERN_BARE = /^\s*at\s+(.+)/u
const FIREFOX_PATTERN = /^(.+?)@(.+?):\d+:\d+/u

/**
 * Parses a JavaScript stack trace string into structured frames.
 *
 * Handles common stack trace formats:
 * - V8/Node.js: "    at functionName (file:line:col)" or "    at file:line:col"
 * - Firefox: "functionName@file:line:col"
 */
function parseStackFrames(stack: string | undefined, error?: Error): StackFrame[] {
  if (stack === undefined || stack === '') {
    return []
  }

  const frames: StackFrame[] = []
  const allLines = stack.split('\n')
  // V8 puts `Error: message` on the first line, which is why it gets dropped. Firefox and
  // Safari have no such header and start at the top frame, so dropping it there threw away
  // the one frame that tells two otherwise identical stacks apart. The header is matched
  // against the error's own name and message first, so a message that happens to contain a
  // frame-shaped `x@y:1:2` cannot leak into the fingerprint as a fake frame.
  const first = allLines[0]
  const lines = first !== undefined && !isV8Header(first, error) && looksLikeFrame(first) ? allLines : allLines.slice(1)

  for (const line of lines) {
    const withParensMatch = V8_PATTERN_WITH_PARENS.exec(line)
    const noParensMatch = V8_PATTERN_NO_PARENS.exec(line)
    const evalMatch = V8_PATTERN_EVAL.exec(line)
    const bareMatch = V8_PATTERN_BARE.exec(line)
    const firefoxMatch = FIREFOX_PATTERN.exec(line)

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

/** Whether a line parses as a stack frame, so a first line that is a frame is not mistaken for a header. */
function looksLikeFrame(line: string | undefined): boolean {
  return line !== undefined && (V8_PATTERN_BARE.test(line) || FIREFOX_PATTERN.test(line))
}

/**
 * Whether a line is the exact V8 header, which is `Error.prototype.toString()`: the error's
 * name, then `: message` when there is one. Only the first line of a multiline message is
 * compared, because that is all the header contributes before the frames start.
 */
function isV8Header(line: string, error: Error | undefined): boolean {
  if (error === undefined) {
    return false
  }
  const message = error.message.split('\n')[0] ?? ''
  return line === (message === '' ? error.name : `${error.name}: ${message}`)
}

/**
 * Extracts a module-like name from a file path for stable fingerprinting.
 * Removes absolute path prefixes and file extensions to make fingerprints
 * portable across different environments.
 */
function extractModuleName(filePath: string): string {
  // Windows paths use backslashes, which the prefix rules below would never match.
  return filePath
    .replaceAll('\\', '/')
    .replace(/^file:\/\//u, '')
    .replace(/^.*?\/node_modules\//u, '')
    .replace(/^.*?\/(src\/)/u, '$1')
    .replace(/\.[jt]sx?$/u, '')
    .replace(/\?.*$/u, '')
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
  if (seen.has(error)) {
    return '[circular]'
  }
  seen.add(error)

  const lines: string[] = []

  lines.push(error.constructor.name || 'Error')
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
    const errorStrings = error.errors
      .filter(isErrorObject)
      .map((e) => canonicalizeError(e, seen))
      .sort()

    if (errorStrings.length > 0) {
      lines.push('----AGGREGATE----')
      lines.push(errorStrings.join('\n----\n'))
    }
  }

  if (isErrorObject(error.cause)) {
    lines.push('----CAUSE----')
    lines.push(canonicalizeError(error.cause, seen))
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
