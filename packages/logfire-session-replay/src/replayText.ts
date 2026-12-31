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
  const baseUrl = window.location.href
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
      const context = { hiddenLabel: false }
      const redact = (value: string) => {
        const redacted = redactUrlsInText(value, patterns, baseUrl, { stackTrace })
        // A query label can describe a value supplied as a later console argument.
        if (redacted !== value && (value.includes('%') || /[=?:#]\s*$/u.test(value))) {
          call.sensitive = true
          context.hiddenLabel = true
        }
        return redacted
      }
      if (!stackTrace && /^\s*[[{]/u.test(text)) {
        const json = cleanJson(text, key, redact, scrub)
        if (json !== undefined) {
          return context.hiddenLabel ? SCRUBBED : json
        }
      }
      return scrub(redact(text), [key])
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
          const start = text.indexOf(message)
          if (start >= 0 && !text.slice(0, start).includes('\n')) {
            const tail = text.slice(start + message.length)
            if (tail === '' || /^\r?\n/u.test(tail)) {
              return String(sanitized['message']) + (tail === '' ? '' : clean('exception.stacktrace', tail))
            }
          }
        }
        return clean('exception.stacktrace', text)
      })
    }
  } else if (data['tag'] === CustomTag.Console && Array.isArray(fields['args'])) {
    const args = fields['args'].map((arg: unknown) => {
      if (typeof arg !== 'string') {
        call.sensitive = true
        return SCRUBBED
      }
      if (arg.length > MAX_ARG_LENGTH || arg === '[Omitted]') {
        call.sensitive = true
      }
      return clean('console.args', arg)
    })
    // Labels and substitutions need not be adjacent or even in the format string.
    if (call.sensitive && args.length > 1) {
      args.fill(SCRUBBED)
    }
    sanitized = { ...fields, args }
  } else {
    return event
  }
  return { ...event, data: { ...data, payload: sanitized } }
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
  const state = { sensitiveValue: false }
  const visit = (value: unknown, path: (string | number)[]): unknown => {
    if (Array.isArray(value)) {
      return value.map((item: unknown, index) => visit(item, [...path, index]))
    }
    if (typeof value === 'object' && value !== null) {
      const entries: [string, unknown][] = []
      for (const [name, item] of Object.entries(value)) {
        const fieldPath = [...path, name]
        // The key itself may contain the match. Do not copy it or merge distinct fields.
        if (redact(name) !== name || scrub(name, fieldPath) !== name) {
          continue
        }
        entries.push([name, visit(item, fieldPath)])
      }
      return Object.fromEntries(entries)
    }
    const original = typeof value === 'string' ? value : String(value)
    const redacted = redact(original)
    const result = scrub(redacted, path)
    if (result !== redacted) {
      state.sensitiveValue = true
    }
    return result === original ? value : result
  }
  // A matched value can be the label of a sibling (for example FormData entries).
  const sanitized = visit(parsed, [key])
  return state.sensitiveValue ? SCRUBBED : JSON.stringify(sanitized)
}

// The text is cut before redaction, which bounds the work on an oversized message, and the marker is
// added after it, so redaction never reads the marker as part of a URL that the cut ended.
function boundText(text: string, maxLength: number, redact: (text: string) => string): string {
  const [kept, dropped] = cutText(text, maxLength)
  return `${redact(kept)}${truncationSuffix(dropped)}`
}
