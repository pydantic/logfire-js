import type { Attributes, Tracer } from '@opentelemetry/api'
import { diag } from '@opentelemetry/api'

import type { BrowserSessionManager } from './browserSession'

import { addListener, getDescendants, getDocumentElement, getParentNode, getVisibilityState, removeListener } from './domAccess'
import { observeFrustrationNavigations } from './frustrationNavigation'
import { setOwn } from './ownRecord'

const ATTR_LOGFIRE_PAGE_ROUTE = 'logfire.page.route'
const ATTR_LOGFIRE_PAGE_URL_FULL = 'logfire.page.url.full'
const ATTR_LOGFIRE_PAGE_URL_PATH = 'logfire.page.url.path'

export const ROUTE_HANDOFF_SPAN_NAME = 'route_handoff'

// The LCP thresholds of `web-vitals` (`LCPThresholds`). This module runs before the lazy
// `web-vitals` import, so it keeps its own copy.
const LCP_GOOD_MS = 2500
const LCP_POOR_MS = 4000

// A redirect chain longer than this is a loop, not a sequence of handoffs.
const MAX_PAGES = 20

interface HandoffPage {
  route: string | undefined
  url: URL | undefined
  startedAt: number
  /** Later URLs of the same route, such as `/projects/2` after `/projects/1`, and when each started. */
  laterUrls?: { url: URL | undefined; at: number }[]
}

// A page can change its URL without a new route. This returns the URL the page showed at `time`.
function pageUrlAt(page: HandoffPage, time: number): URL | undefined {
  let url = page.url
  for (const change of page.laterUrls ?? []) {
    if (change.at <= time) {
      url = change.url
    }
  }
  return url
}

export interface RouteHandoffTracker {
  /** The page on screen at `time` on the performance clock, and its position. Position 0 is the landing page. */
  pageAt(time: number): { index: number; page: HandoffPage } | undefined
  /** The route of the landing page, if the SDK observed one. */
  landingRoute(): string | undefined
  /** The route of the page at `index`. The landing page can learn its route after `configure()`. */
  routeAt(index: number): string | undefined
  /** How many handoffs happened before the first input. */
  handoffCount(): number
  /** The page at `index`. */
  pageByIndex(index: number): HandoffPage | undefined
  /**
   * The position of the page that added `element` to the DOM. `undefined` means unknown, because
   * the tracker does not observe the DOM or the report has no element. A detached element (`null`)
   * and an element that was in the DOM before `configure()` belong to the landing page.
   */
  pageThatAdded(element: Element | null | undefined): number | undefined
  /** When a Back or Forward press ended the period, on the performance clock. */
  traversedAt(): number | undefined
  stop(): void
}

export interface RouteHandoffEnvironment {
  now: () => number
  getUrl: () => URL | undefined
  /** Calls `onNavigate` synchronously for each URL change. Returns a function that stops it. */
  subscribeNavigation: (onNavigate: () => void) => () => void
  /**
   * Calls `onEnd` at the first trusted `keydown` or `click`, at a history traversal such as the Back
   * button, and when the document becomes hidden. It stops when `onEnd` returns true. Returns a
   * function that stops it.
   */
  subscribeEnd: (onEnd: (signal: RouteHandoffEndSignal) => boolean) => () => void
  /** True if the document already had its first input, for example before a second `configure()`. */
  inputSeen: () => boolean
  activationStart: () => number
  startsHidden: () => boolean
  /** Calls `onActivated` once the document is active, at once for a document that is not prerendered. Returns a function that cancels it. */
  whenActivated: (onActivated: () => void) => () => void
  defer: (callback: () => void) => void
}

export interface RouteHandoffEndSignal {
  /** The time of the trusted input on the performance clock. */
  inputTime?: number
  /**
   * `certain` for a history traversal. `possible` for a `popstate` event without the Navigation
   * API, which a hash navigation also fires.
   */
  traversal?: 'certain' | 'possible'
}

export interface RouteHandoffOptions {
  sessionManager: BrowserSessionManager
  tracer: Tracer
  environment?: Partial<RouteHandoffEnvironment>
}

function readCurrentUrl(): URL | undefined {
  try {
    const href = (globalThis as { location?: { href?: string } }).location?.href
    return href === undefined || href === '' ? undefined : new URL(href)
  } catch {
    return undefined
  }
}

function readActivationStart(): number {
  try {
    const [entry] = globalThis.performance.getEntriesByType('navigation') as (PerformanceEntry & { activationStart?: number })[]
    const activationStart = entry?.activationStart
    return typeof activationStart === 'number' && Number.isFinite(activationStart) && activationStart > 0 ? activationStart : 0
  } catch {
    return 0
  }
}

function readStartsHidden(): boolean {
  const doc = (globalThis as { document?: Document & { prerendering?: boolean } }).document
  if (doc === undefined) {
    return true
  }
  // A prerendered document is hidden until activation, and web-vitals measures it from activation.
  return getVisibilityState(doc) === 'hidden' && doc.prerendering !== true
}

function whenDocumentActivated(onActivated: () => void): () => void {
  const doc = (globalThis as { document?: Document & { prerendering?: boolean } }).document
  if (doc?.prerendering !== true) {
    onActivated()
    return () => undefined
  }
  const listener = () => {
    onActivated()
  }
  addListener(doc, 'prerenderingchange', listener, { capture: true, once: true })
  return () => {
    removeListener(doc, 'prerenderingchange', listener, true)
  }
}

// web-vitals stops observing LCP at the first trusted `keydown` or `click`, and when the page is
// hidden. A route change before that point is the application's own redirect. A route change after
// it follows the user, and `reportSoftNavs` owns those navigations.
// The first input ends the period for the whole document, also for a tracker that a later
// `configure()` starts.
let documentInputSeen = false

// One tracker serves the document. A later `configure()` gets none, so it keeps the document clock
// and cannot restart the chain from a later page.
let documentTrackerStarted = false

export function resetRouteHandoffsForTests(): void {
  documentInputSeen = false
  documentTrackerStarted = false
}

function readInputSeen(): boolean {
  if (documentInputSeen) {
    return true
  }
  try {
    // Chromium buffers the first input of the document, so a late `configure()` can see it.
    return globalThis.performance.getEntriesByType('first-input').length > 0
  } catch {
    return false
  }
}

function subscribeDocumentEnd(onEnd: (signal: RouteHandoffEndSignal) => boolean): () => void {
  const target = globalThis as unknown as Partial<Pick<Window, 'addEventListener' | 'removeEventListener'>>
  const doc = (globalThis as { document?: Document }).document
  if (target.addEventListener === undefined || target.removeEventListener === undefined || doc === undefined) {
    return () => undefined
  }
  const end = (signal: RouteHandoffEndSignal) => {
    if (onEnd(signal)) {
      stop()
    }
  }
  // A synthetic `element.click()` from application code does not end LCP observation in web-vitals.
  const onInput = (event: Event) => {
    if (event.isTrusted) {
      documentInputSeen = true
      end({ inputTime: event.timeStamp })
    }
  }
  const onVisibilityChange = () => {
    if (getVisibilityState(doc) === 'hidden') {
      end({})
    }
  }
  // A Back or Forward press follows the user, so it ends the period like an input.
  const navigation = (globalThis as { navigation?: EventTarget }).navigation
  const onEntryChange = (event: Event) => {
    if ((event as Event & { navigationType?: string }).navigationType === 'traverse') {
      end({ traversal: 'certain' })
    }
  }
  const onPopState = () => {
    end({ traversal: 'possible' })
  }
  const stop = () => {
    target.removeEventListener?.('keydown', onInput, true)
    target.removeEventListener?.('click', onInput, true)
    target.removeEventListener?.('visibilitychange', onVisibilityChange, true)
    navigation?.removeEventListener('currententrychange', onEntryChange)
    target.removeEventListener?.('popstate', onPopState)
  }
  if (navigation === undefined) {
    target.addEventListener('popstate', onPopState)
  } else {
    navigation.addEventListener('currententrychange', onEntryChange)
  }
  target.addEventListener('keydown', onInput, true)
  target.addEventListener('click', onInput, true)
  // web-vitals reports LCP from a window capture listener when the page is hidden. This listener is
  // on the window too, and the SDK adds it before the lazy web-vitals import, so it runs first.
  target.addEventListener('visibilitychange', onVisibilityChange, true)
  return stop
}

// Without the Navigation API, the shared observer sees only `pushState` and `replaceState`. A hash
// router can redirect through `location.hash`, so the tracker also listens for hash changes. A
// duplicate notification in the same task is harmless, because one is pending at a time. A history
// traversal ends the period instead, so it is not a navigation here.
function subscribeRouteNavigations(onNavigate: () => void): () => void {
  const stopHistory = observeFrustrationNavigations(onNavigate)
  const target = globalThis as unknown as Partial<Pick<Window, 'addEventListener' | 'removeEventListener'>>
  if (target.addEventListener === undefined || target.removeEventListener === undefined) {
    return stopHistory
  }
  const listener = () => {
    onNavigate()
  }
  target.addEventListener('hashchange', listener)
  return () => {
    stopHistory()
    target.removeEventListener?.('hashchange', listener)
  }
}

function defaultEnvironment(): RouteHandoffEnvironment {
  return {
    now: () => globalThis.performance.now(),
    getUrl: readCurrentUrl,
    subscribeNavigation: subscribeRouteNavigations,
    subscribeEnd: subscribeDocumentEnd,
    inputSeen: readInputSeen,
    activationStart: readActivationStart,
    startsHidden: readStartsHidden,
    whenActivated: whenDocumentActivated,
    defer: (callback) => {
      setTimeout(callback, 0)
    },
  }
}

// A URL is compared without its query string, because the query string of a redirect page can
// change without a new page, and it can carry secrets.
function urlKey(url: URL | undefined): string | undefined {
  return url === undefined ? undefined : `${url.origin}${url.pathname}${url.hash}`
}

// Two routes are compared by name. If either page has no route name, for example because the
// router was not ready yet, the pages are compared by origin and path. The hash is left out,
// because an in-page anchor is not a new page. So a hash router needs route names.
function isSamePage(previous: HandoffPage, next: HandoffPage): boolean {
  if (previous.route !== undefined && next.route !== undefined) {
    return previous.route === next.route
  }
  const path = (url: URL | undefined) => (url === undefined ? undefined : `${url.origin}${url.pathname}`)
  return path(previous.url) === path(next.url)
}

function pageUrlAttributes(sessionManager: BrowserSessionManager | undefined, url: URL | undefined): Attributes {
  const attributes: Attributes = {}
  if (url === undefined || sessionManager === undefined) {
    return attributes
  }
  try {
    const urlAttributes = sessionManager.getUrlAttributes(url)
    if (urlAttributes !== undefined) {
      setOwn(attributes, ATTR_LOGFIRE_PAGE_URL_FULL, urlAttributes.full)
      setOwn(attributes, ATTR_LOGFIRE_PAGE_URL_PATH, urlAttributes.path)
    }
  } catch {
    // A consumer URL callback must not suppress the report.
  }
  return attributes
}

/**
 * Records the pages that a document shows before the first input. Each page that hands the screen
 * to another route before then gets a `route_handoff` span, sent when the handoff happens.
 * Returns `undefined` for a document that starts hidden, as web-vitals reports no LCP for it.
 */
export function startRouteHandoffs(options: RouteHandoffOptions): RouteHandoffTracker | undefined {
  const environment = { ...defaultEnvironment(), ...options.environment }
  const { sessionManager, tracer } = options
  if (documentTrackerStarted) {
    return undefined
  }
  // A `configure()` that cannot track also claims the document, so a later one cannot start a
  // chain from a later page with the document start as its clock.
  documentTrackerStarted = true
  if (environment.startsHidden() || environment.inputSeen()) {
    return undefined
  }

  // A prerendered document starts tracking at activation. The user did not see a redirect during
  // prerendering, and web-vitals measures LCP from activation.
  const pages: HandoffPage[] = []
  let ended = false
  let pendingAt: number | undefined
  let pendingUrlKey: string | undefined
  let stopActivation: (() => void) | undefined
  let stopNavigation: (() => void) | undefined
  let stopEnd: (() => void) | undefined

  // Until the first input, the tracker records which page added each DOM node. A paint of an
  // element that an earlier page added belongs to that page, even if it paints after the handoff.
  const addedBy = new WeakMap<Node, number>()
  let domObserver: MutationObserver | undefined
  // A moved node keeps the page that first added it. So each added subtree marks its descendants,
  // and the tree that exists at the start belongs to the landing page. One batch reads the final
  // tree, so a node that an earlier subtree of the batch covered needs no walk of its own. Nested
  // additions then cost one walk, not one walk for each level.
  const markOwner = (node: Node, index: number, covered: Set<Node>) => {
    if (covered.has(node)) {
      return
    }
    covered.add(node)
    if (!addedBy.has(node)) {
      addedBy.set(node, index)
    }
    if (node instanceof Element) {
      for (const descendant of getDescendants(node)) {
        covered.add(descendant)
        if (!addedBy.has(descendant)) {
          addedBy.set(descendant, index)
        }
      }
    }
  }
  // A node added after a URL change waits until the route is read. Then it belongs to the next page
  // if the URL change started one, and to the current page if not. A framework can render the next
  // route in a microtask or in an earlier task than the deferred read.
  let pendingNodes: Node[] = []
  const recordAddedNodes = (records: MutationRecord[]) => {
    const covered = new Set<Node>()
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (pendingAt === undefined) {
          markOwner(node, pages.length - 1, covered)
        } else {
          pendingNodes.push(node)
        }
      }
    }
  }
  const assignPendingNodes = () => {
    const nodes = pendingNodes
    pendingNodes = []
    const covered = new Set<Node>()
    for (const node of nodes) {
      markOwner(node, pages.length - 1, covered)
    }
  }
  const takeDomRecords = () => {
    if (domObserver !== undefined) {
      recordAddedNodes(domObserver.takeRecords())
    }
  }
  const observeDom = () => {
    const doc = (globalThis as { document?: Document }).document
    const root = doc === undefined ? null : getDocumentElement(doc)
    if (typeof MutationObserver !== 'function' || root === null) {
      return
    }
    try {
      markOwner(root, 0, new Set())
      domObserver = new MutationObserver(recordAddedNodes)
      domObserver.observe(root, { childList: true, subtree: true })
    } catch (error) {
      domObserver = undefined
      diag.error('logfire-browser: failed to observe route handoff DOM changes', error)
    }
  }
  let domObserved = false
  let traversalTime: number | undefined

  const stopListening = () => {
    takeDomRecords()
    domObserver?.disconnect()
    domObserver = undefined
    stopActivation?.()
    stopActivation = undefined
    stopNavigation?.()
    stopNavigation = undefined
    stopEnd?.()
    stopEnd = undefined
  }

  // A route callback can start to answer after `configure()`, for example when it reads a router
  // that does not exist yet. The session manager remembers the route that it later saw for the
  // document URL, so the landing page uses that route.
  const routeAt = (index: number): string | undefined => {
    const page = pages[index]
    if (page === undefined || page.route !== undefined || index !== 0 || page.url === undefined) {
      return page?.route
    }
    try {
      return sessionManager.getNavigationRouteName(page.url)
    } catch {
      return undefined
    }
  }

  const reportHandoff = (from: HandoffPage, index: number, to: HandoffPage) => {
    try {
      const attributes: Attributes = {
        'logfire.span_type': 'log',
        'route_handoff.duration': to.startedAt - from.startedAt,
        'route_handoff.index': index,
        ...pageUrlAttributes(sessionManager, pageUrlAt(from, Number.POSITIVE_INFINITY)),
      }
      const fromRoute = routeAt(index)
      if (fromRoute !== undefined) {
        setOwn(attributes, ATTR_LOGFIRE_PAGE_ROUTE, fromRoute)
      }
      if (to.route !== undefined) {
        setOwn(attributes, 'route_handoff.to_route', to.route)
      }
      const span = tracer.startSpan(ROUTE_HANDOFF_SPAN_NAME)
      try {
        span.setAttributes(attributes)
      } finally {
        span.end()
      }
    } catch (error) {
      diag.error('logfire-browser: failed to report a route handoff', error)
    }
  }

  // The route is read one task after the URL change, because some routers change the URL before
  // the route. The handoff time is the URL change, when the previous page stopped owning the screen.
  const resolvePending = () => {
    takeDomRecords()
    resolvePendingPage()
    assignPendingNodes()
  }

  const resolvePendingPage = () => {
    const at = pendingAt
    pendingAt = undefined
    if (at === undefined || pages.length >= MAX_PAGES) {
      return
    }
    const url = environment.getUrl()
    const next: HandoffPage = { route: sessionManager.getRouteName(url), url, startedAt: at }
    const previous = pages[pages.length - 1]
    if (previous === undefined) {
      return
    }
    // The landing page can learn its route after `configure()`, so the comparison uses that route.
    previous.route ??= routeAt(pages.length - 1)
    if (isSamePage(previous, next)) {
      // The page keeps its clock. Its route name can become available, and its URL can change.
      previous.route ??= next.route
      previous.laterUrls ??= []
      const laterUrls = previous.laterUrls
      // The full URL is compared here, because a `urlAttributes` callback can keep the query string.
      if (pageUrlAt(previous, at)?.href !== url?.href && laterUrls.length < MAX_PAGES) {
        laterUrls.push({ url, at })
      }
      return
    }
    pages.push(next)
    reportHandoff(previous, pages.length - 2, next)
  }

  const start = () => {
    if (ended) {
      return
    }
    // A prerendered document can activate in a hidden tab. web-vitals then reports no LCP.
    if (environment.startsHidden()) {
      ended = true
      stopListening()
      return
    }
    const landingUrl = environment.getUrl()
    pages.push({ route: sessionManager.getRouteName(landingUrl), url: landingUrl, startedAt: environment.activationStart() })
    observeDom()
    domObserved = domObserver !== undefined
    stopNavigation = environment.subscribeNavigation(() => {
      if (ended) {
        return
      }
      // The handoff time is the last URL change to a new path before the deferred read. An earlier
      // query-string update in the same task does not start the next page.
      const key = urlKey(environment.getUrl())
      if (pendingAt === undefined) {
        // Nodes added before this URL change belong to the page that is on screen now.
        takeDomRecords()
        pendingAt = environment.now()
        pendingUrlKey = key
        environment.defer(resolvePending)
      } else if (key !== pendingUrlKey) {
        pendingAt = environment.now()
        pendingUrlKey = key
      }
    })
  }

  // The end listener starts before activation. On a prerendered document, web-vitals adds its own
  // hide listener at activation, so this one still runs first.
  const onEnd = ({ inputTime, traversal }: RouteHandoffEndSignal): boolean => {
    if (traversal === 'possible' && isHashNavigation()) {
      // A `popstate` event that changed only the hash can be a hash redirect. The `hashchange`
      // listener reports it.
      return false
    }
    ended = true
    stopListening()
    if (traversal !== undefined) {
      traversalTime = environment.now()
    }
    if (pages.length === 0) {
      return true
    }
    if (traversal !== undefined) {
      // The pending navigation is the traversal itself, or it was overwritten by the traversal.
      pendingAt = undefined
    } else if (inputTime !== undefined && pendingAt !== undefined && pendingAt >= inputTime) {
      // An application listener that runs before this one can navigate in response to the input.
      // That navigation follows the user, so it is not a handoff.
      pendingAt = undefined
    }
    // Most input handlers of the application run after this capture listener and can navigate.
    // So a redirect that started before the input resolves now, before its URL can change.
    resolvePending()
    return true
  }

  const isHashNavigation = (): boolean => {
    const page = pages.at(-1)
    const previous = page === undefined ? undefined : pageUrlAt(page, Number.POSITIVE_INFINITY)
    const current = environment.getUrl()
    if (previous === undefined || current === undefined) {
      return false
    }
    return (
      previous.origin === current.origin &&
      previous.pathname === current.pathname &&
      previous.search === current.search &&
      previous.hash !== current.hash
    )
  }

  try {
    stopEnd = environment.subscribeEnd(onEnd)
    stopActivation = environment.whenActivated(() => {
      stopActivation = undefined
      try {
        start()
      } catch (error) {
        ended = true
        stopListening()
        diag.error('logfire-browser: failed to observe route handoffs', error)
      }
    })
  } catch (error) {
    stopListening()
    diag.error('logfire-browser: failed to observe route handoffs', error)
    return undefined
  }

  return {
    pageAt(time) {
      for (let index = pages.length - 1; index >= 0; index--) {
        const page = pages[index]
        if (page !== undefined && page.startedAt <= time) {
          return { index, page }
        }
      }
      return pages[0] === undefined ? undefined : { index: 0, page: pages[0] }
    },
    landingRoute() {
      return routeAt(0)
    },
    routeAt,
    handoffCount() {
      return Math.max(pages.length - 1, 0)
    },
    stop() {
      ended = true
      // An explicit stop discards a pending redirect. Its URL can change before the deferred read.
      pendingAt = undefined
      assignPendingNodes()
      stopListening()
    },
    traversedAt() {
      return traversalTime
    },
    pageByIndex(index) {
      return pages[index]
    },
    pageThatAdded(element) {
      if (!domObserved || element === undefined) {
        return undefined
      }
      if (element === null) {
        return 0
      }
      takeDomRecords()
      for (let node: Node | null = element; node !== null; node = getParentNode(node)) {
        const index = addedBy.get(node)
        if (index !== undefined) {
          return index
        }
      }
      return 0
    },
  }
}

interface RouteClockLcpMetric {
  value: number
  navigationType?: string
  attribution: {
    lcpEntry?: { startTime: number; element?: Element | null }
    resourceLoadDuration?: number
    elementRenderDelay?: number
  }
}

function rateLcp(value: number): 'good' | 'needs-improvement' | 'poor' {
  return value > LCP_POOR_MS ? 'poor' : value > LCP_GOOD_MS ? 'needs-improvement' : 'good'
}

function finiteOrZero(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Returns how a document LCP report changes when its winning paint belongs to a later page.
 * `undefined` means the report stays as it is: no handoff happened, the paint time is unknown, or
 * the metric belongs to a soft navigation or a back/forward cache restore.
 * `remove` lists attributes that do not apply to the page's own clock.
 */
export function routeClockLcp(
  metric: RouteClockLcpMetric,
  tracker: RouteHandoffTracker,
  sessionManager: BrowserSessionManager | undefined
): { attributes: Attributes; remove: string[] } | undefined {
  if (metric.navigationType === 'soft-navigation' || metric.navigationType === 'back-forward-cache') {
    return undefined
  }
  if (tracker.handoffCount() === 0) {
    return undefined
  }
  const paintTime = metric.attribution.lcpEntry?.startTime
  if (typeof paintTime !== 'number' || !Number.isFinite(paintTime)) {
    return undefined
  }
  // web-vitals keeps observing LCP after a Back or Forward press, but the tracker does not. So a
  // later paint keeps the document clock.
  const traversedAt = tracker.traversedAt()
  if (traversedAt !== undefined && paintTime >= traversedAt) {
    return { attributes: { 'web_vital.lcp.handed_off': true }, remove: [] }
  }
  const onScreen = tracker.pageAt(paintTime)
  if (onScreen === undefined) {
    return undefined
  }
  // The page that added the element owns its paint, if that page is earlier than the page on
  // screen. When the tracker cannot tell, the paint belongs to the landing page, which keeps the
  // document clock. So a miss reports a larger value, never a smaller one.
  const addedIndex = tracker.pageThatAdded(metric.attribution.lcpEntry?.element)
  const addedPage = addedIndex === undefined ? undefined : tracker.pageByIndex(addedIndex)
  const landingPage = tracker.pageByIndex(0)
  let owner = onScreen
  if (addedIndex === undefined || addedPage === undefined) {
    if (landingPage === undefined) {
      return undefined
    }
    owner = { index: 0, page: landingPage }
  } else if (addedIndex < onScreen.index) {
    owner = { index: addedIndex, page: addedPage }
  }
  const attributes: Attributes = { 'web_vital.lcp.handed_off': true }
  const remove: string[] = []
  if (owner.index === 0) {
    // The landing page painted its own largest content before it handed off. The report keeps the
    // document clock, and the marker lets a consumer rank the page by its handoff time instead.
    // The landing page can differ from the document URL after a redirect during prerendering.
    applyOwnerPage(attributes, remove, tracker.routeAt(0), true, pageUrlAt(owner.page, paintTime), sessionManager)
    return { attributes, remove }
  }

  const value = Math.max(paintTime - owner.page.startedAt, 0)
  // The sub-parts are re-based on the page's clock, so they still add up to the value. Time spent
  // before the page started is not this page's time, so it leaves the earliest part first.
  const renderDelay = Math.min(finiteOrZero(metric.attribution.elementRenderDelay), value)
  const loadDuration = Math.min(finiteOrZero(metric.attribution.resourceLoadDuration), value - renderDelay)
  const loadDelay = value - renderDelay - loadDuration
  setOwn(attributes, 'web_vital.value', value)
  setOwn(attributes, 'web_vital.rating', rateLcp(value))
  setOwn(attributes, 'web_vital.lcp.clock', 'route')
  setOwn(attributes, 'web_vital.lcp.document_value', metric.value)
  setOwn(attributes, 'web_vital.lcp.resource_load_delay', loadDelay)
  setOwn(attributes, 'web_vital.lcp.resource_load_duration', loadDuration)
  setOwn(attributes, 'web_vital.lcp.element_render_delay', renderDelay)
  setOwn(attributes, 'web_vital.lcp.page_index', owner.index)
  remove.push('web_vital.delta', 'web_vital.lcp.time_to_first_byte')
  const landingRoute = tracker.landingRoute()
  if (landingRoute !== undefined) {
    setOwn(attributes, 'web_vital.lcp.landing_route', landingRoute)
  }
  applyOwnerPage(attributes, remove, tracker.routeAt(owner.index), false, pageUrlAt(owner.page, paintTime), sessionManager)
  return { attributes, remove }
}

function applyOwnerPage(
  attributes: Attributes,
  remove: string[],
  route: string | undefined,
  isLandingPage: boolean,
  url: URL | undefined,
  sessionManager: BrowserSessionManager | undefined
): void {
  if (route !== undefined) {
    setOwn(attributes, ATTR_LOGFIRE_PAGE_ROUTE, route)
  } else if (!isLandingPage) {
    // The page context of the report names the document route. That is the landing page, so the
    // route stays on a landing paint and leaves a later page's paint.
    remove.push(ATTR_LOGFIRE_PAGE_ROUTE)
  }
  const urlAttributes = pageUrlAttributes(sessionManager, url)
  for (const [key, attributeValue] of Object.entries(urlAttributes)) {
    setOwn(attributes, key, attributeValue)
  }
  if (urlAttributes[ATTR_LOGFIRE_PAGE_URL_FULL] === undefined) {
    remove.push(ATTR_LOGFIRE_PAGE_URL_FULL, ATTR_LOGFIRE_PAGE_URL_PATH)
  }
}
