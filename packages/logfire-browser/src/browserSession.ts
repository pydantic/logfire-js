import type { BrowserWebVitalsOptions } from './webVitals'
import type { BrowserLongAnimationFramesOptions } from './longAnimationFrames'
import type { BrowserFrustrationOptions } from './interactionFrustration'

import { setOwn } from './ownRecord'
import { PageRouteHistory } from './pageRoutes'
import { claimSession, isSessionOfUnknownOwner } from './telemetryOwner'
import type { TelemetryOwner } from './telemetryOwner'

export const BROWSER_SESSION_ACTIVITY_WRITE_DELAY_MS = 1_000
const MAX_SESSION_ATTRIBUTES = 20
const MAX_SESSION_ATTRIBUTE_STRING_CODE_POINTS = 200
const SESSION_ATTRIBUTE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/u
// A long single-page session can visit many URLs. Web Vitals report for the
// current and recent navigations only, so older entries are not needed.

export type BrowserSessionAttributeValue = string | number | boolean
export type BrowserSessionAttributesInput = Record<string, BrowserSessionAttributeValue | undefined>
export type BrowserSessionAttributes = Record<string, BrowserSessionAttributeValue>

export interface BrowserSessionUrlAttributes {
  full?: string
  path?: string
}

export interface BrowserUser {
  /** Opaque application user id. */
  id: string
  /** Optional display name. This is PII when provided. */
  name?: string
  /** Optional email address. This is PII when provided. */
  email?: string
}

export interface BrowserSessionOptions {
  /**
   * Returns the application's current normalized, low-cardinality route name.
   * The callback is evaluated independently for every new browser span.
   */
  getRouteName?: () => string | undefined
  /**
   * Returns the application's current user for each new browser span. The
   * value is client-asserted context, not authentication or authorization.
   */
  getUser?: () => BrowserUser | undefined
  /**
   * Returns low-cardinality, non-PII dimensions to snapshot once per browser
   * session. Invalid or oversized entries are omitted.
   */
  getSessionAttributes?: () => BrowserSessionAttributesInput
  /**
   * Session inactivity timeout. Defaults to 30 minutes. Replay startup touches
   * the session once before lazy loading; subsequent replay events only peek
   * and do not refresh inactivity. Span starts are the ongoing automatic
   * activity, and getBrowserSessionId() explicitly touches the session.
   */
  idleTimeoutMs?: number
  /**
   * Hard cap on one browser session. Defaults to 2 hours.
   */
  maxDurationMs?: number
  /**
   * Storage key for tests or advanced embedding. Defaults to
   * `lf_browser_session`.
   */
  storageKey?: string
  /**
   * Controls URL attributes stamped on session/RUM spans. Defaults to emitting
   * `logfire.page.url.full = window.location.origin + window.location.pathname`
   * and `logfire.page.url.path = window.location.pathname`. Set to false to suppress URL
   * attributes, or return custom values (including the raw URL if required).
   */
  urlAttributes?: false | ((url: URL) => BrowserSessionUrlAttributes)
}

export interface BrowserSessionState {
  id: string
  startedAt: number
  lastActivityAt: number
  sessionAttributes?: BrowserSessionAttributes
  /** The destinations that the session belongs to, as fingerprints. A record from an earlier version has none. */
  destination?: string
  replayDestination?: string
}

export interface RUMOptions {
  /** Opt-in frustration heuristics. Dead-click detection is experimental and disabled by default. */
  frustration?: boolean | BrowserFrustrationOptions
  /**
   * Enable browser session identity and session/page span attributes.
   */
  session?: boolean | BrowserSessionOptions
  /**
   * Enable browser Web Vitals reporting.
   */
  webVitals?: boolean | BrowserWebVitalsOptions
  /**
   * Enable sampled Long Animation Frame diagnostics and foreground summaries.
   */
  longAnimationFrames?: boolean | BrowserLongAnimationFramesOptions
}

export interface BrowserSessionManagerOptions extends BrowserSessionOptions {
  /** Internal. A stored session with another destination is not continued. */
  owner?: Pick<TelemetryOwner, 'destination' | 'opaque' | 'replayDestination'> | undefined
  /**
   * Internal injection point for tests and unusual embedding environments.
   */
  storage?: Storage | null
  /**
   * Internal injection point for deterministic tests.
   */
  now?: () => number
  /**
   * Internal injection point for deterministic tests.
   */
  generateId?: () => string
  /**
   * Internal injection point for deterministic tests. Must share the
   * performance timeline that Web Vitals navigation start times use.
   */
  performanceNow?: () => number
  /**
   * Internal injection point for deterministic tests. Returns the start times
   * of the browser-detected soft navigations so far.
   */
  softNavigationStartTimes?: () => readonly number[]
}

export const DEFAULT_BROWSER_SESSION_OPTIONS: {
  idleTimeoutMs: number
  maxDurationMs: number
  storageKey: string
} = {
  idleTimeoutMs: 30 * 60_000,
  maxDurationMs: 2 * 60 * 60_000,
  storageKey: 'lf_browser_session',
}

function getDefaultSessionStorage(): Storage | null {
  try {
    return (globalThis as { sessionStorage?: Storage }).sessionStorage ?? null
  } catch {
    return null
  }
}

// Routers do not match on the query string, and applications often remove it
// with `history.replaceState` after load. The fragment stays because hash
// routers match on it.
function routeUrlKey(url: URL): string {
  return `${url.origin}${url.pathname}${url.hash}`
}

function readSoftNavigationStartTimes(): number[] {
  try {
    return globalThis.performance.getEntriesByType('soft-navigation').map((entry) => entry.startTime)
  } catch {
    return []
  }
}

function generateBrowserSessionId(): string {
  const cryptoApi = (globalThis as { crypto?: Crypto & { randomUUID?: () => string } }).crypto
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }

  if (typeof cryptoApi?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    cryptoApi.getRandomValues(bytes)
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  }

  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}

function isBrowserSessionState(value: unknown): value is BrowserSessionState {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const maybeSession = value as Partial<BrowserSessionState>
  return (
    typeof maybeSession.id === 'string' &&
    maybeSession.id.length > 0 &&
    typeof maybeSession.startedAt === 'number' &&
    Number.isFinite(maybeSession.startedAt) &&
    typeof maybeSession.lastActivityAt === 'number' &&
    Number.isFinite(maybeSession.lastActivityAt)
  )
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.hasOwn(value, key)
}

function hasAtMostCodePoints(value: string, maximum: number): boolean {
  let count = 0
  for (const codePoint of value) {
    count += codePoint.length > 0 ? 1 : 0
    if (count > maximum) {
      return false
    }
  }
  return true
}

function normalizeBrowserSessionAttributes(value: unknown): BrowserSessionAttributes {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return Object.freeze({})
  }

  let prototype: object | null
  try {
    prototype = Object.getPrototypeOf(value) as object | null
  } catch {
    return Object.freeze({})
  }
  if (prototype !== Object.prototype && prototype !== null) {
    return Object.freeze({})
  }

  let keys: string[]
  try {
    keys = Object.keys(value)
  } catch {
    return Object.freeze({})
  }

  const attributes: BrowserSessionAttributes = {}
  let accepted = 0
  for (const key of keys) {
    if (!SESSION_ATTRIBUTE_KEY_PATTERN.test(key)) {
      continue
    }

    let attributeValue: unknown
    try {
      attributeValue = Reflect.get(value, key)
    } catch {
      continue
    }

    const valid =
      typeof attributeValue === 'boolean' ||
      (typeof attributeValue === 'number' && Number.isFinite(attributeValue)) ||
      (typeof attributeValue === 'string' && hasAtMostCodePoints(attributeValue, MAX_SESSION_ATTRIBUTE_STRING_CODE_POINTS))
    if (!valid) {
      continue
    }

    setOwn(attributes, key, attributeValue as BrowserSessionAttributeValue)
    accepted += 1
    if (accepted === MAX_SESSION_ATTRIBUTES) {
      break
    }
  }
  return Object.freeze(attributes)
}

function normalizeBrowserUser(value: unknown): BrowserUser | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }

  try {
    const id: unknown = Reflect.get(value, 'id')
    if (typeof id !== 'string' || id.length === 0) {
      return undefined
    }

    const name: unknown = Reflect.get(value, 'name')
    const email: unknown = Reflect.get(value, 'email')
    return Object.freeze({
      id,
      ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
      ...(typeof email === 'string' && email.length > 0 ? { email } : {}),
    })
  } catch {
    return undefined
  }
}

// Enough for the spans of an ordinary task, and few enough to run without a long pause.
const MAX_CALLBACK_CALLS_IN_TASK = 5_000
// Most tasks start only a few spans and need no timer to find out when they end.
const CALLS_BEFORE_TASK_TIMER = 100

export class BrowserSessionManager {
  private readonly generateId: () => string
  private readonly routeNameCallback: BrowserSessionOptions['getRouteName'] | undefined
  private readonly sessionAttributesCallback: BrowserSessionOptions['getSessionAttributes'] | undefined
  private readonly userCallback: BrowserSessionOptions['getUser'] | undefined
  private readonly idleTimeoutMs: number
  private readonly maxDurationMs: number
  private readonly now: () => number
  private readonly storage: Storage | null
  private readonly storageKey: string
  private readonly urlAttributes: BrowserSessionOptions['urlAttributes'] | undefined
  private readonly sessionChangeListeners = new Set<(session: BrowserSessionState) => void>()
  private readonly pageRoutes = new PageRouteHistory()
  private readonly performanceNow: () => number
  private readonly softNavigationStartTimes: () => readonly number[]
  private memorySession: BrowserSessionState | undefined
  private pendingSession: BrowserSessionState | undefined
  private persistenceTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private readonly owner: BrowserSessionManagerOptions['owner']
  private runningCallback = false
  private recentCalls = 0
  private readonly valuesInTask = new Map<string, unknown>()
  private startingSession: BrowserSessionState | undefined

  constructor(options: BrowserSessionManagerOptions = {}) {
    this.generateId = options.generateId ?? generateBrowserSessionId
    this.routeNameCallback = options.getRouteName
    this.performanceNow = options.performanceNow ?? (() => globalThis.performance.now())
    this.softNavigationStartTimes = options.softNavigationStartTimes ?? readSoftNavigationStartTimes
    this.sessionAttributesCallback = options.getSessionAttributes
    this.userCallback = options.getUser
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_BROWSER_SESSION_OPTIONS.idleTimeoutMs
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_BROWSER_SESSION_OPTIONS.maxDurationMs
    this.now = options.now ?? Date.now
    this.storage = options.storage === undefined ? getDefaultSessionStorage() : options.storage
    this.storageKey = options.storageKey ?? DEFAULT_BROWSER_SESSION_OPTIONS.storageKey
    this.urlAttributes = options.urlAttributes
    this.owner = options.owner
  }

  /**
   * Ends the manager with its configuration. A late timer of an instrumentation can still reach it,
   * and must not run the application's callbacks or write over the next configuration's session.
   */
  close(): void {
    this.flushPendingStorage()
    this.closed = true
  }

  /**
   * Runs one of the application's callbacks. Every span start calls them, except for a span that one
   * of them starts, which gets no values from them. A callback that logs from a promise starts such a
   * span later, before the browser can do anything else, so the calls in one task are limited. After
   * the limit, the last value for the same `key` is used again.
   */
  private runCallback<T>(callback: () => T, key?: string): T | undefined {
    if (this.runningCallback || this.closed) {
      return undefined
    }
    if (key !== undefined) {
      if (this.recentCalls >= MAX_CALLBACK_CALLS_IN_TASK && this.valuesInTask.has(key)) {
        return this.valuesInTask.get(key) as T | undefined
      }
      this.countCall(key)
    }
    this.runningCallback = true
    try {
      const value = callback()
      if (key !== undefined && this.valuesInTask.has(key)) {
        this.valuesInTask.set(key, value)
      }
      return value
    } finally {
      this.runningCallback = false
    }
  }

  private countCall(key: string): void {
    this.recentCalls += 1
    if (this.recentCalls < CALLS_BEFORE_TASK_TIMER) {
      return
    }
    if (this.recentCalls === CALLS_BEFORE_TASK_TIMER) {
      setTimeout(() => {
        this.recentCalls = 0
        this.valuesInTask.clear()
      }, 0)
    }
    // A callback that throws has no value, and must not run without limit either.
    this.valuesInTask.set(key, undefined)
  }

  getSession(): BrowserSessionState {
    return this.getSessionAt(this.now())
  }

  peekSessionId(): string | undefined {
    return this.memorySession?.id
  }

  peekSessionAttributes(): BrowserSessionAttributes | undefined {
    const attributes = this.memorySession?.sessionAttributes
    return attributes === undefined ? undefined : Object.freeze({ ...attributes })
  }

  getStorageKey(): string {
    return this.storageKey
  }

  onSessionChange(listener: (session: BrowserSessionState) => void): () => void {
    this.sessionChangeListeners.add(listener)
    return () => {
      this.sessionChangeListeners.delete(listener)
    }
  }

  touch(): BrowserSessionState {
    if (this.startingSession !== undefined) {
      return this.startingSession
    }
    const now = this.now()
    const session = this.getSessionAt(now)
    const touchedSession = { ...session, lastActivityAt: now }
    this.setMemorySession(touchedSession)
    this.scheduleWrite(touchedSession)
    return touchedSession
  }

  reset(): BrowserSessionState {
    return this.createSession(this.now())
  }

  flushPendingStorage(): void {
    if (this.persistenceTimer !== undefined) {
      clearTimeout(this.persistenceTimer)
      this.persistenceTimer = undefined
    }
    const pendingSession = this.pendingSession
    this.pendingSession = undefined
    if (pendingSession !== undefined) {
      this.writeSession(pendingSession)
    }
  }

  getUrlAttributes(url: URL): BrowserSessionUrlAttributes | undefined {
    if (this.urlAttributes === false) {
      return undefined
    }

    const { urlAttributes } = this
    if (typeof urlAttributes === 'function') {
      return this.runCallback(() => urlAttributes(url), `url ${url.href}`)
    }

    // The path of a `data:` page is the whole document, so only its scheme is reported.
    if (!url.pathname.startsWith('/')) {
      return { full: url.protocol }
    }
    return {
      full: `${url.origin}${url.pathname}`,
      path: url.pathname,
    }
  }

  /**
   * The application's `urlAttributes` for a page URL that another source recorded, such as an
   * instrumentation. It returns `undefined` for a URL to leave out. There is no policy when the
   * application did not set the option.
   */
  get pageUrlPolicy(): ((url: URL) => string | undefined) | undefined {
    if (this.urlAttributes === undefined) {
      return undefined
    }
    return (url) => {
      try {
        const full: unknown = this.getUrlAttributes(url)?.full
        return typeof full === 'string' ? full : undefined
      } catch {
        return undefined
      }
    }
  }

  /**
   * Returns the callback's current route. When `currentUrl` is given, the
   * manager also remembers the route for that URL, so a Web Vital that reports
   * after a later navigation can use the route of its own navigation.
   */
  getRouteName(currentUrl?: URL): string | undefined {
    if (this.runningCallback || this.closed) {
      return undefined
    }
    let routeName: string | undefined
    try {
      const value: unknown = this.runCallback(() => this.routeNameCallback?.(), `route ${currentUrl?.href ?? ''}`)
      routeName = typeof value === 'string' ? value : undefined
    } catch {
      routeName = undefined
    }
    if (currentUrl !== undefined) {
      // A page without a route still ends the previous page, so a later visit
      // to an earlier URL is not mistaken for that earlier navigation.
      const at = this.performanceNow()
      this.pageRoutes.observe(routeUrlKey(currentUrl), routeName, at, () =>
        this.softNavigationStartTimes().some((startTime) => startTime <= at)
      )
    }
    return routeName
  }

  /**
   * Returns the first route observed while the navigation to `navigationUrl`
   * was current, or `undefined` when none was observed. Document navigations
   * omit `softNavigationStartTime`.
   */
  getNavigationRouteName(navigationUrl: URL, softNavigationStartTime?: number): string | undefined {
    const key = routeUrlKey(navigationUrl)
    if (softNavigationStartTime === undefined) {
      return this.pageRoutes.documentRoute(key)
    }
    const nextStartTime = Math.min(
      ...this.softNavigationStartTimes().filter((startTime) => startTime > softNavigationStartTime),
      Number.POSITIVE_INFINITY
    )
    return this.pageRoutes.softNavigationRoute(key, softNavigationStartTime, nextStartTime)
  }

  getUser(): BrowserUser | undefined {
    try {
      return normalizeBrowserUser(this.runCallback(() => this.userCallback?.(), 'user'))
    } catch {
      return undefined
    }
  }

  private createSession(now: number): BrowserSessionState {
    const session: BrowserSessionState = {
      id: this.generateId(),
      lastActivityAt: now,
      startedAt: now,
      ...this.ownerFields(),
    }
    if (this.sessionAttributesCallback !== undefined) {
      session.sessionAttributes = this.captureSessionAttributes(session)
    }
    this.flushPendingStorage()
    this.writeSession(session)
    return session
  }

  private getSessionAt(now: number): BrowserSessionState {
    if (this.startingSession !== undefined) {
      return this.startingSession
    }
    if (this.closed && this.memorySession !== undefined) {
      return this.memorySession
    }
    if (this.memorySession !== undefined && !this.isExpired(this.memorySession, now)) {
      return this.memorySession
    }
    const storedSession = this.readSession(now)
    if (storedSession !== undefined && !this.isExpired(storedSession, now)) {
      return storedSession
    }

    return this.createSession(now)
  }

  private isExpired(session: BrowserSessionState, now: number): boolean {
    return now - session.lastActivityAt > this.idleTimeoutMs || now - session.startedAt > this.maxDurationMs
  }

  private readSession(now: number): BrowserSessionState | undefined {
    if (this.storage !== null) {
      try {
        const value = this.storage.getItem(this.storageKey)
        if (value !== null) {
          const parsedValue: unknown = JSON.parse(value)
          if (isBrowserSessionState(parsedValue)) {
            if (!this.ownsSession(parsedValue)) {
              return undefined
            }
            const session = this.prepareStoredSession(parsedValue)
            this.setMemorySession(session)
            if (hasOwn(parsedValue, 'sessionAttributes') || this.sessionAttributesCallback !== undefined) {
              const persisted = this.writeSession(session)
              if (!persisted && !hasOwn(parsedValue, 'sessionAttributes') && this.sessionAttributesCallback !== undefined) {
                const replacementSession = {
                  ...session,
                  id: this.generateId(),
                  lastActivityAt: now,
                  startedAt: now,
                }
                this.writeSession(replacementSession)
                return replacementSession
              }
            }
            return session
          }
        }
      } catch {
        return this.memorySession
      }
    }

    return this.memorySession
  }

  private captureSessionAttributes(session: BrowserSessionState): BrowserSessionAttributes {
    // A span that the callback starts belongs to the session that is starting.
    this.startingSession = session
    try {
      return normalizeBrowserSessionAttributes(this.runCallback(() => this.sessionAttributesCallback?.()))
    } catch {
      return Object.freeze({})
    } finally {
      this.startingSession = undefined
    }
  }

  private ownsSession(session: BrowserSessionState): boolean {
    const matches = (stored: string | undefined, current: string | undefined) =>
      stored === undefined || current === undefined || stored === current
    // Without a session in memory, this manager did not write the stored one.
    if (this.owner !== undefined && this.memorySession === undefined && isSessionOfUnknownOwner(session.id, this.owner)) {
      return false
    }
    return (
      matches(session.destination, this.owner?.destination) &&
      // An application turns replay on and off for one session, for example after consent.
      matches(session.replayDestination, this.owner?.replayDestination)
    )
  }

  private ownerFields(): Pick<BrowserSessionState, 'destination' | 'replayDestination'> {
    const { destination, replayDestination } = this.owner ?? {}
    return { ...(destination === undefined ? {} : { destination }), ...(replayDestination === undefined ? {} : { replayDestination }) }
  }

  private prepareStoredSession(stored: BrowserSessionState): BrowserSessionState {
    const session = { ...stored, ...this.ownerFields() }
    if (hasOwn(session, 'sessionAttributes')) {
      return {
        ...session,
        sessionAttributes: normalizeBrowserSessionAttributes(session.sessionAttributes),
      }
    }
    if (this.sessionAttributesCallback !== undefined) {
      return {
        ...session,
        sessionAttributes: this.captureSessionAttributes(session),
      }
    }
    return session
  }

  private writeSession(session: BrowserSessionState): boolean {
    this.setMemorySession(session)
    if (this.storage === null || this.closed) {
      return false
    }

    try {
      this.storage.setItem(this.storageKey, JSON.stringify(session))
      return true
    } catch {
      // Session identity is best-effort in constrained browser contexts.
      return false
    }
  }

  private scheduleWrite(session: BrowserSessionState): void {
    if (this.closed) {
      return
    }
    this.pendingSession = session
    if (this.persistenceTimer !== undefined) {
      return
    }
    this.persistenceTimer = setTimeout(() => {
      this.persistenceTimer = undefined
      const pendingSession = this.pendingSession
      this.pendingSession = undefined
      if (pendingSession !== undefined) {
        this.writeSession(pendingSession)
      }
    }, BROWSER_SESSION_ACTIVITY_WRITE_DELAY_MS)
  }

  private setMemorySession(session: BrowserSessionState): void {
    const changed = this.memorySession?.id !== session.id
    this.memorySession = session
    if (!changed) {
      return
    }
    if (this.owner !== undefined) {
      claimSession(session.id, this.owner)
    }
    for (const listener of this.sessionChangeListeners) {
      try {
        listener(session)
      } catch {
        // Internal observers must not interfere with browser session state.
      }
    }
  }
}

let configuredBrowserSessionManager: BrowserSessionManager | undefined

export function configureBrowserSession(
  session: RUMOptions['session'] | undefined,
  owner?: BrowserSessionManagerOptions['owner']
): BrowserSessionManager | undefined {
  configuredBrowserSessionManager?.flushPendingStorage()
  if (session === undefined || session === false) {
    configuredBrowserSessionManager = undefined
    return undefined
  }

  const manager = new BrowserSessionManager({ ...(session === true ? {} : session), owner })
  configuredBrowserSessionManager = manager
  return manager
}

export function getBrowserSessionId(): string | undefined {
  return configuredBrowserSessionManager?.touch().id
}

export function clearConfiguredBrowserSession(manager: BrowserSessionManager): void {
  manager.close()
  if (configuredBrowserSessionManager === manager) {
    configuredBrowserSessionManager = undefined
  }
}

export function clearConfiguredBrowserSessionForTests(): void {
  configuredBrowserSessionManager?.flushPendingStorage()
  configuredBrowserSessionManager = undefined
}
