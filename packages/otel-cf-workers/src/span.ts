import type { Attributes, AttributeValue, Exception, HrTime, Link, Span, SpanContext, SpanStatus, TimeInput } from '@opentelemetry/api'
import { context, SpanKind, SpanStatusCode } from '@opentelemetry/api'
import type { InstrumentationScope } from '@opentelemetry/core'
import { hrTimeDuration, isAttributeValue, isTimeInput, isTracingSuppressed, sanitizeAttributes } from '@opentelemetry/core'
import type { Resource } from '@opentelemetry/resources'
import type { ReadableSpan, TimedEvent } from '@opentelemetry/sdk-trace-base'
import { ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE, ATTR_EXCEPTION_TYPE } from '@opentelemetry/semantic-conventions'

import { getActiveConfig } from './config.js'

type OnSpanEnd = (span: Span) => void

interface SpanInit {
  attributes: unknown
  name: string
  onEnd: OnSpanEnd
  resource: Resource
  scope: InstrumentationScope
  spanContext: SpanContext
  parentSpanContext?: SpanContext
  links?: Link[]
  parentSpanId?: string
  spanKind?: SpanKind
  startTime?: TimeInput
}

let warnedIgnoredChange = false

function transformExceptionAttributes(exception: Exception): Attributes {
  const attributes: Attributes = {}
  if (typeof exception === 'string') {
    attributes[ATTR_EXCEPTION_MESSAGE] = exception
  } else {
    if (exception.code !== undefined) {
      attributes[ATTR_EXCEPTION_TYPE] = String(exception.code)
    } else if (exception.name !== undefined && exception.name !== '') {
      attributes[ATTR_EXCEPTION_TYPE] = exception.name
    }
    if (exception.message !== undefined && exception.message !== '') {
      attributes[ATTR_EXCEPTION_MESSAGE] = exception.message
    }
    if (exception.stack !== undefined && exception.stack !== '') {
      attributes[ATTR_EXCEPTION_STACKTRACE] = exception.stack
    }
  }
  for (const key of [ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE]) {
    const text = attributes[key]
    if (typeof text === 'string') {
      attributes[key] = withoutUrlCredentials(text)
    }
  }
  return attributes
}

// Where one quoted value ends and another starts. A quote or bracket alone can be part of a password.
const VALUE_END = /(["'])[\\,:;[\]{}()]+\1|>[,;]?</u

// Error messages can contain complete URLs, and `url.full` leaves the credentials out too. The search ends with the
// quoted value, so that it does not run from a URL in JSON to a later email address. It is not part of the first
// pattern, because a repeated group overflows the stack on a very long text.
function withoutUrlCredentials(text: string): string {
  // eslint-disable-next-line require-unicode-regexp -- with the flag, very long text outside the BMP overflows the stack
  return text.replace(/(?<=:\/\/)[^\s/?#]+/g, (authority) => {
    const end = authority.search(VALUE_END)
    if (end === 0) {
      return authority
    }
    return authority.slice(authority.lastIndexOf('@', end === -1 ? authority.length : end - 1) + 1)
  })
}

function millisToHr(millis: number): HrTime {
  return [Math.trunc(millis / 1000), (millis % 1000) * 1e6]
}

function getHrTime(input?: TimeInput): HrTime {
  const now = Date.now()
  if (input === undefined) {
    return millisToHr(now)
  } else if (input instanceof Date) {
    return millisToHr(input.getTime())
  } else if (typeof input === 'number') {
    //TODO: do something with performance.now something
    return millisToHr(input)
  } else if (Array.isArray(input)) {
    return input
  }

  const v: never = input
  throw new Error(`unreachable value: ${JSON.stringify(v)}`)
}

export function isAttributeKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0
}

export class SpanImpl implements Span, ReadableSpan {
  name: string
  private readonly _spanContext: SpanContext
  private readonly onEnd: OnSpanEnd
  readonly parentSpanId?: string
  readonly parentSpanContext?: SpanContext
  readonly kind: SpanKind
  readonly attributes: Attributes
  status: SpanStatus = {
    code: SpanStatusCode.UNSET,
  }
  endTime: HrTime = [0, 0]
  private _duration: HrTime = [0, 0]
  readonly startTime: HrTime
  readonly events: TimedEvent[] = []
  readonly links: Link[]
  readonly resource: Resource
  readonly instrumentationScope: InstrumentationScope
  private _ended: boolean = false
  private _final: boolean = false
  private readonly _droppedAttributesCount: number = 0
  private readonly _droppedEventsCount: number = 0
  private readonly _droppedLinksCount: number = 0

  constructor(init: SpanInit) {
    this.name = init.name
    this._spanContext = init.spanContext
    if (init.parentSpanId !== undefined) {
      this.parentSpanId = init.parentSpanId
    }
    if (init.parentSpanContext !== undefined) {
      this.parentSpanContext = init.parentSpanContext
    }
    this.kind = init.spanKind ?? SpanKind.INTERNAL
    this.attributes = sanitizeAttributes(init.attributes)
    this.startTime = getHrTime(init.startTime)
    this.links = init.links ?? []
    this.resource = init.resource
    this.instrumentationScope = init.scope
    this.onEnd = init.onEnd
  }

  addLink(link: Link): this {
    return this.addLinks([link])
  }
  addLinks(links: Link[]): this {
    if (this.isWritable()) {
      this.links.push(...links)
    }
    return this
  }

  spanContext(): SpanContext {
    return this._spanContext
  }

  setAttribute(key: string, value?: AttributeValue): this {
    if (this.isWritable() && isAttributeKey(key) && isAttributeValue(value)) {
      // Defined as an own property: a plain write to a `__proto__` key runs the inherited setter,
      // which drops a primitive value and replaces the record's prototype for an array value.
      Object.defineProperty(this.attributes, key, { configurable: true, enumerable: true, value, writable: true })
    }
    return this
  }

  setAttributes(attributes: Attributes): this {
    for (const [key, value] of Object.entries(attributes)) {
      this.setAttribute(key, value)
    }
    return this
  }

  addEvent(name: string, attributesOrStartTime?: Attributes | TimeInput, startTime?: TimeInput): this {
    if (!this.isWritable()) {
      return this
    }
    if (isTimeInput(attributesOrStartTime)) {
      startTime = attributesOrStartTime
      attributesOrStartTime = undefined
    }

    const attributes = sanitizeAttributes(attributesOrStartTime)
    const time = getHrTime(startTime)
    this.events.push({ name, attributes, time })
    return this
  }

  setStatus(status: SpanStatus): this {
    if (this.isWritable()) {
      this.status = typeof status.message === 'string' ? { ...status, message: withoutUrlCredentials(status.message) } : status
    }
    return this
  }

  updateName(name: string): this {
    if (this.isWritable()) {
      this.name = name
    }
    return this
  }

  end(endTime?: TimeInput): void {
    if (this._ended) {
      return
    }
    this._ended = true
    this.endTime = getHrTime(endTime)
    this._duration = hrTimeDuration(this.startTime, this.endTime)
    try {
      this.onEnd(this)
    } finally {
      this._final = true
    }
  }

  // Changes by the code of a request are ignored once a span has ended, so that the export does not depend on when it
  // starts. Code that processes or exports spans may still change them. It runs with tracing suppressed, or outside
  // any request, and dropping a change there could undo a redaction.
  private isWritable(): boolean {
    if (!this._final || isTracingSuppressed(context.active()) || getActiveConfig() === undefined) {
      return true
    }
    if (!warnedIgnoredChange) {
      warnedIgnoredChange = true
      console.warn(
        'Logfire: a change to a span was ignored because the span has ended. A span processor that the application flushes itself must run with tracing suppressed to change ended spans. Later changes are ignored without a warning.'
      )
    }
    return false
  }

  isRecording(): boolean {
    return !this._ended
  }

  recordException(exception: Exception, time?: TimeInput): void {
    const attributes = transformExceptionAttributes(exception)
    this.addEvent('exception', attributes, time)
  }

  get duration(): HrTime {
    return this._duration
  }

  get ended(): boolean {
    return this._ended
  }

  get droppedAttributesCount(): number {
    return this._droppedAttributesCount
  }

  get droppedEventsCount(): number {
    return this._droppedEventsCount
  }

  get droppedLinksCount(): number {
    return this._droppedLinksCount
  }
}
