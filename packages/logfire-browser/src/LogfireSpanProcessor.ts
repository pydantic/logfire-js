/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import type { Context } from '@opentelemetry/api'
import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode, hrTimeToMicroseconds } from '@opentelemetry/core'
import type { ReadableSpan, Span, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-web'
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace-web'
import { ATTR_HTTP_REQUEST_METHOD, ATTR_URL_FULL } from '@opentelemetry/semantic-conventions'
import { ATTR_HTTP_METHOD, ATTR_HTTP_URL, ATTR_URL_TEMPLATE } from '@opentelemetry/semantic-conventions/incubating'
import { scrubSpanForExport } from 'logfire'

import { scrubOriginalValues } from './BrowserUrlSpanProcessor'

/**
 * Returns a low-cardinality template for a request URL, such as `/projects/{id}`, or `undefined`
 * when the application has none for this URL.
 */
export type GetUrlTemplate = (url: URL, method: string) => string | undefined

// not present in the semantic conventions
const ATTR_TARGET_XPATH = 'target_xpath'
const ATTR_EVENT_TYPE = 'event_type'
const NAVIGATION_NAME_PREFIX = 'Navigation: '

// URL and route attributes the browser SDK sets itself. Like the core `url.full`, `http.url`, and
// `http.route` safe keys, they are governed by the URL policy (`captureUrlQueryAndFragment`), so a
// path such as `/auth/login` or a kept query parameter named `secret` does not redact them.
const BROWSER_URL_ATTRIBUTES = new Set([
  'browser.long_animation_frame.script.source_url',
  'http.referrer',
  'logfire.page.route',
  'logfire.page.url.full',
  'logfire.page.url.path',
  'route_handoff.to_route',
  'url.template',
  'web_vital.inp.script.source_url',
  'web_vital.lcp.landing_route',
  'web_vital.lcp.url',
])
const MAIN_THREAD_WINDOW_SCRIPT_URL_PATTERN = /^browser\.main_thread_window\.script\.\d+\.source_url$/u

/**
 * BrowserSessionSpanProcessor sets the session keys from the SDK's own session state; their names
 * contain `session`, which the default patterns would otherwise redact on every span.
 */
function isBrowserSafeAttribute(key: string): boolean {
  return (
    key === 'session.id' ||
    key.startsWith('logfire.session_replay.') ||
    BROWSER_URL_ATTRIBUTES.has(key) ||
    MAIN_THREAD_WINDOW_SCRIPT_URL_PATTERN.test(key)
  )
}

function getCurrentHref(): string | undefined {
  const href = (globalThis as { location?: { href?: string } }).location?.href
  return href === '' ? undefined : href
}

/**
 * `InteractionSpanNameProcessor` copies the XPath into the message, which the scrubber leaves alone
 * as a core safe key. When the scrubber redacts `target_xpath`, the message gets the same redacted
 * value, so the XPath is never exported in one place and redacted in the other.
 */
function scrubInteractionMessage(span: ReadableSpan, recordedXPath: unknown): void {
  const { attributes } = span
  const eventType = attributes[ATTR_EVENT_TYPE]
  const scrubbedXPath = attributes[ATTR_TARGET_XPATH]
  const message = attributes['logfire.msg']
  if (
    typeof recordedXPath !== 'string' ||
    recordedXPath === '' ||
    scrubbedXPath === recordedXPath ||
    typeof eventType !== 'string' ||
    typeof message !== 'string' ||
    'logfire.msg_template' in attributes
  ) {
    return
  }
  const prefix = `${eventType} ${recordedXPath}`
  if (message.startsWith(prefix)) {
    attributes['logfire.msg'] = `${eventType} ${String(scrubbedXPath)}${message.slice(prefix.length)}`
  }
}

// Application session attributes from `getSessionAttributes()`. Their values are still scrubbed,
// but only the application's own name is matched, not the `session` in the prefix.
const BROWSER_SESSION_ATTRIBUTE_PREFIXES = ['logfire.session.']

export const LevelLabels = {
  1: 'trace',
  5: 'debug',
  9: 'info',
  10: 'notice',
  13: 'warning',
  17: 'error',
  21: 'fatal',
} as const

const Colors = {
  debug: '#E3E3E3',
  error: '#EA4335',
  fatal: '#EA4335',
  info: '#9EC1FB',
  notice: '#A5D490',
  'on-debug': '#636262',
  'on-error': '#FFEDE9',
  'on-fatal': '#FFEDE9',
  'on-info': '#063175',
  'on-notice': '#222222',
  'on-trace': '#636262',
  'on-warning': '#613A0D',
  trace: '#E3E3E3',
  warning: '#EFB77A',
} as const

class LogfireConsoleSpanExporter implements SpanExporter {
  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.sendSpans(spans, resultCallback)
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  async shutdown(): Promise<void> {
    this.sendSpans([])
    return this.forceFlush()
  }
  /**
   * converts span info into more readable format
   * @param span
   */
  private exportInfo(span: ReadableSpan) {
    return {
      attributes: span.attributes,
      duration: hrTimeToMicroseconds(span.duration),
      events: span.events,
      id: span.spanContext().spanId,
      instrumentationScope: span.instrumentationScope,
      kind: span.kind,
      links: span.links,
      name: span.name,
      parentSpanContext: span.parentSpanContext,
      resource: {
        attributes: span.resource.attributes,
      },
      status: span.status,
      timestamp: hrTimeToMicroseconds(span.startTime),
      traceId: span.spanContext().traceId,
      traceState: span.spanContext().traceState?.serialize(),
    }
  }

  private sendSpans(spans: ReadableSpan[], done?: (result: ExportResult) => void): void {
    for (const span of spans) {
      const type = LevelLabels[span.attributes['logfire.level_num'] as keyof typeof LevelLabels] ?? 'info'

      const { attributes, name, ...rest } = this.exportInfo(span)
      console.log(
        `%cLogfire %c${type}`,
        'background-color: #E520E9; color: #FFFFFF',
        `background-color: ${Colors[`on-${type}`]}; color: ${Colors[type]}`,
        name,
        attributes,
        rest
      )
    }
    if (done) {
      done({ code: ExportResultCode.SUCCESS })
    }
  }
}

/**
 * `onStart` runs for every span, so a URL attribute that is not an absolute URL must not throw out of
 * it and break the caller's span creation. Anything unparseable leaves the span as it was.
 */
function parseUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/**
 * The OpenTelemetry HTTP span conventions forbid the URL path in the span name, because it makes one
 * name per URL. The name gains a target only from an application-supplied template; the concrete
 * path goes to the message, as the Python SDK does for HTTP spans.
 *
 * Registered apart from `LogfireSpanProcessor` because tail sampling replays that processor's
 * `onStart` when it keeps a trace, possibly after the span ended, and an ended span ignores
 * `setAttribute`.
 */
export class HttpSpanNameProcessor implements SpanProcessor {
  private readonly getUrlTemplate: GetUrlTemplate | undefined

  constructor(getUrlTemplate?: GetUrlTemplate) {
    this.getUrlTemplate = getUrlTemplate
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  onEnd(_span: ReadableSpan): void {
    // Naming happens at start only.
  }

  onStart(span: Span, _parentContext: Context): void {
    // A span from `logfire.span()` and friends already has a message and a name of its own.
    if ('logfire.msg_template' in span.attributes) {
      return
    }
    // The fetch and XHR instrumentations emit `url.full` and `http.request.method` under the stable
    // HTTP conventions, and `http.url` and `http.method` under the old ones.
    const method = span.attributes[ATTR_HTTP_REQUEST_METHOD] ?? span.attributes[ATTR_HTTP_METHOD]
    const url = parseUrl(span.attributes[ATTR_URL_FULL] ?? span.attributes[ATTR_HTTP_URL])
    if (typeof method !== 'string' || url === undefined) {
      return
    }

    span.setAttribute('logfire.msg', `${span.name} ${url.pathname}`)

    let template: unknown
    try {
      template = this.getUrlTemplate?.(url, method)
    } catch {
      return
    }
    if (typeof template === 'string' && template !== '') {
      span.setAttribute(ATTR_URL_TEMPLATE, template)
      span.updateName(`${span.name} ${template}`)
    }
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}

/**
 * The user interaction instrumentation records the target element's XPath. In the span name it makes
 * one name per element, so the name stays the event type and the XPath goes to the message.
 *
 * Registered apart from `LogfireSpanProcessor` for the same reason as `HttpSpanNameProcessor`.
 */
export class InteractionSpanNameProcessor implements SpanProcessor {
  private readonly getDestinationPath: (url: URL) => string | undefined

  /**
   * @param getDestinationPath Returns the navigation destination path for the message, or `undefined`
   * to leave it out. The browser SDK passes the session `urlAttributes` path, so the application's URL
   * policy also covers the message.
   */
  constructor(getDestinationPath: (url: URL) => string | undefined = (url) => url.pathname) {
    this.getDestinationPath = getDestinationPath
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  onEnd(_span: ReadableSpan): void {
    // Naming happens at start only.
  }

  onStart(span: Span, _parentContext: Context): void {
    if ('logfire.msg_template' in span.attributes) {
      return
    }
    const eventType = span.attributes[ATTR_EVENT_TYPE]
    const targetXPath = span.attributes[ATTR_TARGET_XPATH]
    if (typeof eventType !== 'string' || eventType === '' || typeof targetXPath !== 'string') {
      return
    }
    span.updateName(eventType)
    const message = targetXPath === '' ? eventType : `${eventType} ${targetXPath}`
    span.setAttribute('logfire.msg', message)

    // When a listener changes the history, the instrumentation renames the active span to
    // `Navigation: <path><hash><search>`, which puts the path back in the name. The destination path
    // goes to the message instead, without the query and fragment, as for HTTP spans.
    const updateName = span.updateName.bind(span)
    span.updateName = (name: string): Span => {
      if (!name.startsWith(NAVIGATION_NAME_PREFIX)) {
        return updateName(name)
      }
      const [rawPath = ''] = name.slice(NAVIGATION_NAME_PREFIX.length).split(/[?#]/u)
      const path = this.destinationPath(rawPath)
      // A listener can navigate more than once, so a destination left out replaces an earlier one.
      span.setAttribute('logfire.msg', path === undefined || path === '' ? message : `${message} → ${path}`)
      return span
    }
  }

  private destinationPath(rawPath: string): string | undefined {
    try {
      // The instrumentation renames the span right after the history change, so the current location
      // is the destination. The callback gets the whole URL, as it does for the page attributes.
      const url = new URL(getCurrentHref() ?? 'http://localhost/')
      if (url.pathname !== rawPath) {
        // Setting the pathname keeps a path such as `//x` from parsing as a host.
        url.pathname = rawPath
        url.search = ''
        url.hash = ''
      }
      return this.getDestinationPath(url)
    } catch {
      return undefined
    }
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}

export class LogfireSpanProcessor implements SpanProcessor {
  private readonly console?: SpanProcessor
  private readonly wrapped: SpanProcessor

  constructor(wrapped: SpanProcessor, enableConsole: boolean) {
    if (enableConsole) {
      this.console = new SimpleSpanProcessor(new LogfireConsoleSpanExporter())
    }
    this.wrapped = wrapped
  }

  async forceFlush(): Promise<void> {
    await this.console?.forceFlush()
    return this.wrapped.forceFlush()
  }

  onEnd(span: ReadableSpan): void {
    // Serialization has to happen when `logfire.span` and friends create the span, because the
    // OpenTelemetry API rejects non-primitive attribute values. Scrubbing primitives here also covers
    // instrumentation spans, attributes set after creation, events, and links.
    const recordedXPath = span.attributes[ATTR_TARGET_XPATH]
    scrubOriginalValues(span, () => {
      scrubSpanForExport(span, { isSafeKey: isBrowserSafeAttribute, namespacePrefixes: BROWSER_SESSION_ATTRIBUTE_PREFIXES })
    })
    scrubInteractionMessage(span, recordedXPath)
    this.console?.onEnd(span)
    this.wrapped.onEnd(span)
  }

  onStart(span: Span, parentContext: Context): void {
    this.console?.onStart(span, parentContext)
    this.wrapped.onStart(span, parentContext)
  }

  async shutdown(): Promise<void> {
    await this.console?.shutdown()
    return this.wrapped.shutdown()
  }
}
