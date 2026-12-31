import { cutText, redactUrl, redactUrlsInText, truncationSuffix } from './privacy'
import { CustomTag } from './types'
import type { RrwebEvent, SessionReplayConfig } from './types'

const MAX_ERROR_MESSAGE_LENGTH = 1024
const MAX_ERROR_STACK_LENGTH = 8192
export const MAX_ARG_LENGTH = 1024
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
  const call = { sensitive: false }
  const scrub = (value: string, path: (string | number)[]): string => {
    const result = scrubber.scrubText(path, value)
    if (typeof result !== 'string' || result !== value) {
      call.sensitive = true
    }
    return typeof result === 'string' ? result : SCRUBBED
  }
  const clean = (key: string, text: string): string => {
    try {
      const stackTrace = key === 'exception.stacktrace'
      const redact = (value: string) => {
        const redacted = redactUrlsInText(value, patterns, baseUrl, { stackTrace })
        // An incomplete URL can continue in another argument or a JSON sibling.
        if (key === 'console.args' && redacted !== value && /[=?:#]\s*$|%(?![\da-fA-F]{2})[scdifOo]/u.test(value)) {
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
      sanitized['stack'] = boundText(fields['stack'], MAX_ERROR_STACK_LENGTH, (text) => {
        // A message can itself contain frame-shaped lines. Replace its known copy
        // before letting the stack parser decide which lines are frames.
        if (typeof message === 'string' && message !== '' && call.sensitive) {
          // ErrorEvent.message can include a browser prefix missing from Error.stack.
          const copy = text.startsWith(message) ? message : message.replace(/^Uncaught (?:\(in promise\) )?/u, '')
          const start = text.indexOf(copy)
          if (copy !== '' && start >= 0 && !text.slice(0, start).includes('\n')) {
            const tail = text.slice(start + copy.length)
            if (tail === '' || /^\r?\n/u.test(tail)) {
              return String(sanitized['message']) + (tail === '' ? '' : clean('exception.stacktrace', tail))
            }
          }
          // With no reliable boundary a multiline message can masquerade as frames.
          if (message.includes('\n')) {
            return SCRUBBED
          }
        }
        return clean('exception.stacktrace', text)
      })
    }
  } else if (data['tag'] === CustomTag.Console && Array.isArray(fields['args'])) {
    const original: unknown[] = fields['args']
    const args = original.map((arg) => {
      if (typeof arg !== 'string') {
        call.sensitive = true
        return SCRUBBED
      }
      if (arg.length > MAX_ARG_LENGTH || arg === '[Omitted]') {
        call.sensitive = true
      }
      return clean('console.args', arg)
    })
    // Inspect the rendered context without recording it or coercing application objects again.
    if (!call.sensitive && args.length > 1 && original.every((arg): arg is string => typeof arg === 'string')) {
      try {
        const { text, consumed } = formatConsoleText(original)
        scrub([text, ...original.slice(consumed)].join(' '), ['console.args'])
        // A substitution can supply part of a URL, including its query value.
        if (consumed > 1 && redactUrlsInText(text, patterns, baseUrl) !== text) {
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
  scrub: (text: string, path: (string | number)[]) => string
): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  const state = { sensitiveValue: false, changed: false }
  const visit = (value: unknown, path: (string | number)[]): unknown => {
    if (Array.isArray(value)) {
      return value.map((item: unknown, index) => visit(item, [...path, index]))
    }
    if (typeof value === 'object' && value !== null) {
      const entries: [string, unknown][] = []
      for (const [name, item] of Object.entries(value)) {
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
  // JSON.parse loses integer precision and duplicate keys. Only reuse the original
  // spelling when both policies also accept the unparsed text.
  if (!state.changed) {
    if (scrub(text, [key]) !== text) {
      return SCRUBBED
    }
    // Escapes can hide sensitive content in a shadowed duplicate field.
    if (!text.includes('\\') && redact(text) === text) {
      return text
    }
  }
  return JSON.stringify(sanitized)
}

// The text is cut before redaction, which bounds the work on an oversized message, and the marker is
// added after it, so redaction never reads the marker as part of a URL that the cut ended.
function boundText(text: string, maxLength: number, redact: (text: string) => string): string {
  const [kept, dropped] = cutText(text, maxLength)
  return `${redact(kept)}${truncationSuffix(dropped)}`
}
