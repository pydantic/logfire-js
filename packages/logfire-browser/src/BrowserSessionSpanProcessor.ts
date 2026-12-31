import type { Attributes, Context } from '@opentelemetry/api'
import { INTERACTION_CONTEXT } from './interactionContext'
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-web'

import type { BrowserSessionManager, BrowserSessionState } from './browserSession'
import type { BrowserSessionReplayState } from './sessionReplay'

import { ROUTE_HANDOFF_SPAN_NAME } from './routeHandoffs'

const ATTR_SESSION_ID = 'session.id'
const ATTR_SESSION_REPLAY_ACTIVE = 'logfire.session_replay.active'
const ATTR_SESSION_REPLAY_MODE = 'logfire.session_replay.mode'
const ATTR_SESSION_REPLAY_ID = 'logfire.session_replay.id'
const ATTR_LOGFIRE_PAGE_ROUTE = 'logfire.page.route'
const ATTR_LOGFIRE_PAGE_URL_FULL = 'logfire.page.url.full'
const ATTR_LOGFIRE_PAGE_URL_PATH = 'logfire.page.url.path'
const ATTR_USER_EMAIL = 'user.email'
const ATTR_USER_ID = 'user.id'
const ATTR_USER_NAME = 'user.name'
const LONG_ANIMATION_FRAME_TRACER_NAME = 'logfire-long-animation-frames'
const MAIN_THREAD_WINDOW_SPAN_NAME = 'browser.main_thread_window'
const WEB_VITALS_TRACER_NAME = 'logfire-web-vitals'
const USER_INTERACTION_TRACER_NAME = '@opentelemetry/instrumentation-user-interaction'
const DOCUMENT_LOAD_TRACER_NAME = '@opentelemetry/instrumentation-document-load'
const DOCUMENT_SPAN_NAMES = new Set(['documentLoad', 'documentFetch'])
const URL_ATTRIBUTES = ['http.url', 'url.full']

// Kept apart from the span, because an application can set the same keys itself.
const sdkIdentityAttributes = new WeakMap<object, Attributes>()

/** Whether `key` still has the value that the SDK's own session or replay state gave it. */
export function isSdkIdentityAttribute(span: Pick<ReadableSpan, 'attributes'>, key: string): boolean {
  const recorded = sdkIdentityAttributes.get(span.attributes)
  return recorded !== undefined && Object.hasOwn(recorded, key) && recorded[key] === span.attributes[key]
}

function setIdentityAttributes(span: Span, attributes: Attributes): void {
  span.setAttributes(attributes)
  sdkIdentityAttributes.set(span.attributes, attributes)
}

/** Whether the URL of the span is the URL of the page, which these instrumentations read from `location`. */
function reportsPageUrl({ instrumentationScope, name }: ReadableSpan): boolean {
  return (
    instrumentationScope.name === USER_INTERACTION_TRACER_NAME ||
    (instrumentationScope.name === DOCUMENT_LOAD_TRACER_NAME && DOCUMENT_SPAN_NAMES.has(name))
  )
}

function getCurrentUrl(): URL | undefined {
  const maybeGlobal = globalThis as {
    location?: { href?: string }
    window?: { location?: { href?: string } }
  }

  try {
    const location = maybeGlobal.location ?? maybeGlobal.window?.location
    const href = location?.href
    if (href === undefined || href === '') {
      return undefined
    }
    return new URL(href)
  } catch {
    return undefined
  }
}

function getIdentityAttributes(
  sessionManager: BrowserSessionManager,
  replayState: BrowserSessionReplayState | undefined,
  session: BrowserSessionState
): Attributes {
  const attributes: Attributes = { [ATTR_SESSION_ID]: session.id }
  for (const [key, value] of Object.entries(session.sessionAttributes ?? {})) {
    attributes[`logfire.session.${key}`] = value
  }

  let state: ReturnType<BrowserSessionReplayState['getState']>
  try {
    state = replayState?.getState()
  } catch {
    state = undefined
  }
  if (state !== undefined) {
    attributes[ATTR_SESSION_REPLAY_ACTIVE] = state.active
    attributes[ATTR_SESSION_REPLAY_MODE] = state.mode
    if (state.recordingId !== undefined) {
      attributes[ATTR_SESSION_REPLAY_ID] = state.recordingId
    }
  }

  const user = sessionManager.getUser()
  if (user !== undefined) {
    attributes[ATTR_USER_ID] = user.id
    if (user.name !== undefined) {
      attributes[ATTR_USER_NAME] = user.name
    }
    if (user.email !== undefined) {
      attributes[ATTR_USER_EMAIL] = user.email
    }
  }
  return attributes
}

function getPageAttributes(sessionManager: BrowserSessionManager, url: URL | undefined): Attributes {
  const attributes: Attributes = {}
  const routeName = sessionManager.getRouteName(url)
  if (routeName !== undefined) {
    attributes[ATTR_LOGFIRE_PAGE_ROUTE] = routeName
  }

  if (url === undefined) {
    return attributes
  }

  let urlAttributes: ReturnType<BrowserSessionManager['getUrlAttributes']>
  try {
    urlAttributes = sessionManager.getUrlAttributes(url)
  } catch {
    urlAttributes = undefined
  }

  if (urlAttributes?.full !== undefined) {
    attributes[ATTR_LOGFIRE_PAGE_URL_FULL] = urlAttributes.full
  }
  if (urlAttributes?.path !== undefined) {
    attributes[ATTR_LOGFIRE_PAGE_URL_PATH] = urlAttributes.path
  }
  return attributes
}

/** The attributes `BrowserSessionSpanProcessor` would add now, for spans that report this moment later. */
export function snapshotBrowserSpanAttributes(
  sessionManager: BrowserSessionManager,
  replayState: BrowserSessionReplayState | undefined,
  session: BrowserSessionState
): Attributes {
  return { ...getIdentityAttributes(sessionManager, replayState, session), ...getPageAttributes(sessionManager, getCurrentUrl()) }
}

export class BrowserSessionSpanProcessor implements SpanProcessor {
  private readonly replayState: BrowserSessionReplayState | undefined
  private readonly sessionManager: BrowserSessionManager

  constructor(sessionManager: BrowserSessionManager, replayState?: BrowserSessionReplayState) {
    this.sessionManager = sessionManager
    this.replayState = replayState
  }

  async forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  onEnd(span: ReadableSpan): void {
    const { pageUrlPolicy } = this.sessionManager
    if (pageUrlPolicy === undefined || !reportsPageUrl(span)) {
      return
    }
    for (const key of URL_ATTRIBUTES) {
      const value = span.attributes[key]
      if (typeof value !== 'string') {
        continue
      }
      let url: URL
      try {
        url = new URL(value)
      } catch {
        // The application replaced the URL with text of its own.
        continue
      }
      const reported = pageUrlPolicy(url)
      if (reported === undefined) {
        Reflect.deleteProperty(span.attributes, key)
      } else {
        span.attributes[key] = reported
      }
    }
  }

  onStart(span: Span, parentContext: Context): void {
    const interaction = parentContext.getValue(INTERACTION_CONTEXT) as Attributes | undefined
    if (interaction !== undefined) {
      setIdentityAttributes(span, interaction)
      return
    }
    const isPeriodicMainThreadWindow =
      span.instrumentationScope.name === LONG_ANIMATION_FRAME_TRACER_NAME && span.name === MAIN_THREAD_WINDOW_SPAN_NAME
    const session = isPeriodicMainThreadWindow ? this.sessionManager.getSession() : this.sessionManager.touch()
    setIdentityAttributes(span, getIdentityAttributes(this.sessionManager, this.replayState, session))

    // Web Vital callbacks can run after a later navigation. Their reporter
    // applies the metric's navigation URL instead of callback-time page state.
    // A route handoff describes the page that handed off, which is no longer the current page.
    if (
      span.instrumentationScope.name === WEB_VITALS_TRACER_NAME &&
      (span.name.startsWith('web_vital.') || span.name === ROUTE_HANDOFF_SPAN_NAME)
    ) {
      return
    }

    span.setAttributes(getPageAttributes(this.sessionManager, getCurrentUrl()))
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
