import { isReplayStackFrame } from '../../logfire-api/src/stackFrames'
import { MAX_ARG_LENGTH, OMITTED } from './consoleArgument'
import { cutText, redactUrl, redactUrlsInText, truncationSuffix } from './privacy'
import { CustomTag } from './types'
import type { RrwebEvent, SessionReplayConfig } from './types'

const MAX_ERROR_MESSAGE_LENGTH = 1024
const MAX_ERROR_STACK_LENGTH = 8192
// How far to read past a length limit to complete the line. This bounds the work on oversized text.
const MAX_EXTRA_LENGTH = 65_536
const SCRUBBED = '[Scrubbed]'

interface TextOptions {
  patterns: RegExp[]
  scrubber: NonNullable<SessionReplayConfig['scrubber']>
}

// Network and navigation payloads are redacted where they are captured. Error and console payloads
// carry URLs inside free text (messages, stacks, arguments), so they are redacted here, where every
// custom event passes.
export function sanitizeCustomEvent(event: RrwebEvent, data: Record<string, unknown>, { patterns, scrubber }: TextOptions): RrwebEvent {
  const payload = data['payload']
  if (typeof payload !== 'object' || payload === null) {
    return event
  }
  const fields = payload as Record<string, unknown>
  // A relative URL in text must never inherit sensitive segments from the page path.
  const baseUrl = window.location.origin === 'null' ? window.location.href : window.location.origin
  const disabled = 'textScrubbingDisabled' in scrubber && scrubber.textScrubbingDisabled === true && patterns.length === 0
  const call = { sensitive: false }
  const scrub = (value: string, path: (string | number)[], detectOnly = false): string => {
    const result = scrubber.scrubText(path, value, detectOnly)
    if (typeof result !== 'string' || result !== value) {
      call.sensitive = true
    }
    return typeof result === 'string' ? result : SCRUBBED
  }
  const clean = (key: string, text: string, format = false): string => {
    try {
      if (disabled) {
        return text
      }
      const stackTrace = key === 'exception.stacktrace'
      const redact = (value: string) => {
        const context = { incomplete: false }
        const redacted = redactUrlsInText(value, patterns, baseUrl, {
          stackTrace,
          onRedact(url) {
            // In a format argument %d0 is a substitution followed by a
            // literal zero. Inspect the URL before its query disappears.
            if (key === 'console.args' && (/[=?:#]$/u.test(url) || (format && /%[scdifOo]/u.test(url)))) {
              context.incomplete = true
            }
          },
        })
        if (context.incomplete) {
          call.sensitive = true
          return SCRUBBED
        }
        return redacted
      }
      if (!stackTrace && /^\s*[[{]/u.test(text)) {
        const json = cleanJson(text, key, redact, scrub)
        if (json !== undefined) {
          return json
        }
      }
      // A URL may contain the only sensitive label for the following text.
      // Redact the scrubber output too, including any custom replacement.
      return redact(scrub(text, [key]))
    } catch {
      call.sensitive = true
      return SCRUBBED
    }
  }
  let sanitized: Record<string, unknown>
  if (data['tag'] === CustomTag.Error) {
    sanitized = { ...fields }
    if (typeof fields['message'] === 'string') {
      sanitized['message'] = boundText(fields['message'], MAX_ERROR_MESSAGE_LENGTH, (text) => clean('exception.message', text))
    }
    if (typeof fields['source'] === 'string') {
      sanitized['source'] = redactUrl(fields['source'], patterns, baseUrl)
    }
    if (typeof fields['stack'] === 'string') {
      const message = fields['message']
      const stack = fields['stack']
      const cleanStack = (text: string) => clean('exception.stacktrace', text)
      // Locate the original header before either limit is applied. A truncated
      // message may omit the only sensitive label or contain frame-shaped lines.
      const copy =
        typeof message === 'string' && !stack.startsWith(message) ? message.replace(/^Uncaught (?:\(in promise\) )?/u, '') : message
      const start = typeof copy === 'string' && copy !== '' ? stack.slice(0, MAX_ERROR_MESSAGE_LENGTH + copy.length).indexOf(copy) : -1
      const end = start + (typeof copy === 'string' ? copy.length : 0)
      if (
        !disabled &&
        start >= 0 &&
        start <= MAX_ERROR_MESSAGE_LENGTH &&
        !stack.slice(0, start).includes('\n') &&
        (end === stack.length || stack[end] === '\n' || stack.slice(end, end + 2) === '\r\n')
      ) {
        const prefix = call.sensitive ? '' : cleanStack(stack.slice(0, start))
        const [header] = cutText(prefix + String(sanitized['message']), MAX_ERROR_STACK_LENGTH)
        sanitized['stack'] = header + boundText(stack.slice(end), Math.max(0, MAX_ERROR_STACK_LENGTH - header.length), cleanStack)
      } else {
        sanitized['stack'] = boundText(stack, MAX_ERROR_STACK_LENGTH, (text) => {
          if (
            !disabled &&
            typeof message === 'string' &&
            message.includes('\n') &&
            sanitized['message'] !== message &&
            !text.split(/\r?\n/u).every((line) => line === '' || isReplayStackFrame(line))
          ) {
            return SCRUBBED
          }
          return cleanStack(text)
        })
      }
    }
  } else if (data['tag'] === CustomTag.Console && Array.isArray(fields['args'])) {
    const original: unknown[] = fields['args']
    if (disabled) {
      const limited = original.map((arg) => (typeof arg === 'string' ? boundText(arg, MAX_ARG_LENGTH, (text) => text) : arg))
      return { ...event, data: { ...data, payload: { ...fields, args: limited } } }
    }
    const args = original.map((arg, index) => {
      if (typeof arg !== 'string') {
        call.sensitive = true
        return SCRUBBED
      }
      if (arg.length > MAX_ARG_LENGTH || arg === OMITTED) {
        call.sensitive = true
      }
      return boundText(arg, MAX_ARG_LENGTH, (text) => clean('console.args', text, index === 0 && original.length > 1))
    })
    // Inspect the rendered context without recording it or coercing application objects again.
    if (!call.sensitive && args.length > 1 && original.every((arg): arg is string => typeof arg === 'string')) {
      try {
        const { text, consumed } = formatConsoleText(original)
        scrub([text, ...original.slice(consumed)].join(' '), ['console.args'], true)
        // A substitution can supply part of a URL, including its query value.
        const rendered = formatConsoleText(args).text
        if (consumed > 1 && redactUrlsInText(rendered, patterns, baseUrl) !== rendered) {
          call.sensitive = true
        }
      } catch {
        call.sensitive = true
      }
    }
    if (call.sensitive && args.length > 1) {
      args.fill(SCRUBBED)
    }
    sanitized = { ...fields, args }
  } else {
    return event
  }
  return { ...event, data: { ...data, payload: sanitized } }
}

/** Applies scrubbing and URL redaction to a session attribute, and hides one that cannot be checked. */
export function sanitizeSessionAttribute(key: string, value: string, { patterns, scrubber }: TextOptions): string {
  try {
    const path = [key]
    if (scrubber.scrubText(path, key) !== key) {
      return SCRUBBED
    }
    const scrubbed: unknown = scrubber.scrubText(path, value)
    return typeof scrubbed === 'string' ? redactUrlsInText(scrubbed, patterns, window.location.origin) : SCRUBBED
  } catch {
    return SCRUBBED
  }
}

// The recorder has already serialized and bounded each argument. Browser %c
// consumes a style argument without adding visible text.
function formatConsoleText(args: string[]): { text: string; consumed: number } {
  let index = 1
  const text = (args[0] ?? '').replace(/%[%scdifOo]/gu, (token) => {
    if (token === '%%') {
      return '%'
    }
    const value = args[index]
    if (value === undefined) {
      return token
    }
    index++
    return token === '%c' ? '' : value
  })
  return { text, consumed: index }
}

// Parse the bounded JSON representation, never the application's live objects. Scanning
// serialized JSON as one URL can swallow sibling keys and miss escaped query delimiters.
function cleanJson(
  text: string,
  key: string,
  redact: (text: string) => string,
  scrub: (text: string, path: (string | number)[], detectOnly?: boolean) => string
): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  const state = { sensitiveValue: false, changed: false, keys: 0 }
  const visit = (value: unknown, path: (string | number)[]): unknown => {
    if (Array.isArray(value)) {
      return value.map((item: unknown, index) => visit(item, [...path, index]))
    }
    if (typeof value === 'object' && value !== null) {
      const entries: [string, unknown][] = []
      for (const [name, item] of Object.entries(value)) {
        state.keys++
        const fieldPath = [...path, name]
        // The key itself may contain the match. Do not copy it or merge distinct fields.
        if (scrub(name, fieldPath) !== name || redact(name) !== name) {
          state.changed = true
          continue
        }
        entries.push([name, visit(item, fieldPath)])
      }
      return Object.fromEntries(entries)
    }
    const original = typeof value === 'string' ? value : String(value)
    if (scrub(original, path) !== original) {
      state.sensitiveValue = true
    }
    const redacted = redact(original)
    if (redacted === original) {
      return value
    }
    state.changed = true
    if (redacted === SCRUBBED) {
      state.sensitiveValue = true
    }
    return redacted
  }
  // A matched value can be the label of a sibling (for example FormData entries).
  const sanitized = visit(parsed, [key])
  if (state.sensitiveValue) {
    return SCRUBBED
  }
  // Check the emitted representation even if URL removal or field omission
  // changed another key. Never run replacement callbacks again during validation.
  // Parsing collapses duplicate keys. Only reuse the original bytes if all
  // fields were visited, including when a key contains a JSON escape.
  const keyCount = text.match(/"(?:\\.|[^"\\])*"\s*:/gu)?.length ?? 0
  const output = state.changed || keyCount !== state.keys ? JSON.stringify(sanitized) : text
  if (scrub(output, [key], true) !== output) {
    return SCRUBBED
  }
  return output
}

// Clean complete lines before limiting them. A URL or a sensitive label can extend past the
// limit, and half of it may not match. The marker is added last, so it never joins a URL.
function boundText(text: string, maxLength: number, clean: (text: string) => string): string {
  const end = text.length <= maxLength ? text.length : readEnd(text, maxLength)
  const [kept, dropped] = cutText(clean(text.slice(0, end)), maxLength)
  return `${kept}${truncationSuffix(text.length - end + dropped)}`
}

function readEnd(text: string, maxLength: number): number {
  const limit = maxLength + MAX_EXTRA_LENGTH
  const newline = text.slice(maxLength, limit).indexOf('\n')
  if (newline !== -1) {
    return maxLength + newline
  }
  if (text.length <= limit) {
    return text.length
  }
  // Leave out the word at the end, which can be half a URL.
  let end = limit
  while (end > 0 && !/[\s"<>\x60]/u.test(text.charAt(end - 1))) {
    end--
  }
  return end
}
