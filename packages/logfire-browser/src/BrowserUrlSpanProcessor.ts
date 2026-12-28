import type { Attributes, Context } from '@opentelemetry/api'
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-web'

import { replaceUrlsInText } from '../../../shared/browserUrlText'

function sanitizeUrl(value: string): string {
  try {
    // A fixed base lets URL parse relative targets and protocol-relative URLs without
    // depending on the current page. Rebuilding from origin/pathname omits credentials.
    const base = 'https://logfire.invalid'
    let url: URL
    let absolute = true
    try {
      url = new URL(value)
    } catch {
      absolute = false
      url = new URL(value, base)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return '[REDACTED]'
    }
    const origin = absolute || url.origin !== base ? url.origin : ''
    return `${origin}${url.pathname}`
  } catch {
    return '[REDACTED]'
  }
}

const URL_ATTRIBUTE_KEYS = new Set(['http.url', 'url.full', 'http.target', 'http.referrer'])
const ATTR_EXCEPTION_STACKTRACE = 'exception.stacktrace'
const URL_TEXT_ATTRIBUTES = new Set(['exception.message', 'http.status_text', ATTR_EXCEPTION_STACKTRACE])

// A suffix rule rather than a fixed list, so a new URL attribute such as `web_vital.lcp.url` cannot
// skip sanitization by omission.
function isUrlAttribute(key: string): boolean {
  return URL_ATTRIBUTE_KEYS.has(key) || key.endsWith('.url')
}

function sanitizeText(text: string, stackTrace = false): string {
  return replaceUrlsInText(
    text,
    (url) => {
      // Relative frame paths must still match the path in the source map.
      if (!url.startsWith('//') && !/^[a-z][\w+.-]*:/iu.test(url)) {
        return url.split(/[?#]/u, 1)[0] ?? ''
      }
      return sanitizeUrl(url)
    },
    stackTrace
  )
}

// Cause keys can also appear in schema properties and scrubbing paths. Drop entries whose
// keys need redaction instead of merging distinct requests under the same sanitized key.
function sanitizeExceptionJson(value: string): string {
  try {
    const sanitized: unknown = JSON.parse(value, (key, item: unknown) => {
      if (sanitizeText(key) !== key) {
        return undefined
      }
      return typeof item === 'string' ? sanitizeText(item, key === 'stacktrace') : item
    })
    return JSON.stringify(sanitized)
  } catch {
    // OpenTelemetry can truncate the serialized attribute.
    return '[REDACTED]'
  }
}

function containsExceptionJson(key: string, value: string): boolean {
  if (key === 'exception.cause') {
    return true
  }
  return (key === 'logfire.json_schema' || key === 'logfire.scrubbed') && value.includes('exception.cause')
}

function sanitizeAttributes(attributes: Attributes): void {
  for (const key of Object.keys(attributes)) {
    const value = attributes[key]
    if (isUrlAttribute(key)) {
      if (typeof value === 'string') {
        attributes[key] = sanitizeUrl(value)
      } else {
        Reflect.deleteProperty(attributes, key)
      }
    } else if (typeof value === 'string' && URL_TEXT_ATTRIBUTES.has(key)) {
      attributes[key] = sanitizeText(value, key === ATTR_EXCEPTION_STACKTRACE)
    } else if (typeof value === 'string' && containsExceptionJson(key, value)) {
      attributes[key] = sanitizeExceptionJson(value)
    }
  }
  Reflect.deleteProperty(attributes, 'url.query')
  Reflect.deleteProperty(attributes, 'url.fragment')
}

/** Remove URL credentials, queries, and fragments, including those in stack traces, before downstream processors export them. */
export class BrowserUrlSpanProcessor implements SpanProcessor {
  onStart(span: Span, _parentContext: Context): void {
    sanitizeAttributes(span.attributes)
  }

  onEnd(span: ReadableSpan): void {
    // Instrumentations can add request URLs and resource timing events after onStart.
    sanitizeAttributes(span.attributes)
    if ('status' in span && typeof span.status.message === 'string') {
      span.status.message = sanitizeText(span.status.message)
    }
    for (const event of span.events) {
      if (event.attributes !== undefined) {
        sanitizeAttributes(event.attributes)
      }
    }
    // The export pass leaves URL attributes to this policy, so links must be covered here too.
    for (const link of span.links) {
      if (link.attributes !== undefined) {
        sanitizeAttributes(link.attributes)
      }
    }
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
