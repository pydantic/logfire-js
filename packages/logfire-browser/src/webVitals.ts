import type { Attributes, Tracer } from '@opentelemetry/api'
import { diag } from '@opentelemetry/api'
import type {
  AttributionReportOpts,
  INPAttributionReportOpts,
  MetricWithAttribution,
  onCLS,
  onFCP,
  onINP,
  onLCP,
  onTTFB,
} from 'web-vitals/attribution'

import type { BrowserWebVitalsMetricOptions, BrowserWebVitalsMetricRecorder } from './browserMetrics'
import type { BrowserSessionManager } from './browserSession'
import type { RouteHandoffTracker } from './routeHandoffs'
import { normalizeScriptEntry } from './scriptAttributes'

import { setOwn } from './ownRecord'
import { routeClockLcp } from './routeHandoffs'
import { getSelector } from './webVitalSelector'
import { generateDefaultTarget, generateStableDefaultTarget, splitWebVitalTarget } from './webVitalTarget'

const LOGFIRE_SPAN_TYPE_KEY = 'logfire.span_type'
const ATTR_LOGFIRE_PAGE_ROUTE = 'logfire.page.route'
const ATTR_LOGFIRE_PAGE_URL_FULL = 'logfire.page.url.full'
const ATTR_LOGFIRE_PAGE_URL_PATH = 'logfire.page.url.path'

export interface BrowserWebVitalsOptions {
  /**
   * Report metric changes instead of only final reportable values.
   * Defaults to false.
   */
  reportAllChanges?: boolean
  /**
   * Report Web Vitals separately for supported browser-detected soft
   * navigations. Defaults to false. Currently supported in Chromium 151+.
   */
  reportSoftNavs?: boolean
  /**
   * Measure each document LCP from the start of the route that painted it.
   * A route that redirects to another route before the first `keydown` or
   * `click` reports a `route_handoff` span with the time it held the screen.
   * When the winning paint belongs to a later route, the LCP span carries
   * that route, a value from that route's start, and the browser's value in
   * `web_vital.lcp.document_value`. Web Vitals metrics keep the browser's
   * value. Defaults to false.
   */
  routeClock?: boolean
  /**
   * Customize how DOM targets are stringified by `web-vitals/attribution`.
   * Defaults to `component:<name>` for an element that has, or is inside an
   * element that has, a `data-logfire-component` attribute. A function that
   * returns `undefined` falls back to the CSS selector that `web-vitals`
   * generates, so `() => undefined` reports that selector for every element.
   */
  generateTarget?: (element: Node | null) => string | undefined
  /**
   * Leave ids that a framework generates at render time, such as a React
   * `useId` id, out of the CSS selector of a target. It applies where the
   * target is a selector: an element with no component name, and an element
   * for which `generateTarget` returns `undefined`. A selector with no
   * generated id in it does not change. Defaults to false.
   */
  stableSelectors?: boolean
  /**
   * Whether INP attribution should include processed event entries internally.
   * Defaults to false to reduce memory pressure; entries are not exported as
   * span attributes either way.
   */
  includeProcessedEventEntries?: boolean
  /**
   * Emit native OTel metrics in parallel with spans. Requires configured
   * browser metrics transport.
   */
  metrics?: boolean | BrowserWebVitalsMetricOptions
}

export interface BrowserWebVitalsHandle {
  shutdown: () => Promise<void>
}

interface WebVitalsAttributionModule {
  onCLS: typeof onCLS
  onFCP: typeof onFCP
  onINP: typeof onINP
  onLCP: typeof onLCP
  onTTFB: typeof onTTFB
}

/** The configuration that Web Vitals report to. The observers live as long as the page. */
export interface BrowserWebVitalsOwner {
  active: boolean
  /** Metrics of a navigation that started before this time belong to an earlier configuration. */
  since: number
  /** The same for the metric recorder, whose account can differ. Defaults to `since`. */
  metricsSince?: number
}

interface BrowserWebVitalsStartOptions extends BrowserWebVitalsOptions {
  /** Set by a caller that can shut down before this module has loaded. */
  owner?: BrowserWebVitalsOwner
  metricRecorder?: BrowserWebVitalsMetricRecorder
  routeHandoffs?: RouteHandoffTracker | undefined
  sessionManager?: BrowserSessionManager
  tracer: Tracer
}

let startupPromise: Promise<void> | undefined
let currentMetricRecorder: BrowserWebVitalsMetricRecorder | undefined
let currentTracer: Tracer | undefined
let currentOwner: BrowserWebVitalsOwner | undefined
let currentSessionManager: BrowserSessionManager | undefined
let currentRouteHandoffs: RouteHandoffTracker | undefined
let registeredObserverOptions: ObserverOptions | undefined
let observerOptionsDuringStartup: ObserverOptions | undefined
const registeredWebVitals = new Set<WebVitalName>()

type WebVitalName = 'CLS' | 'FCP' | 'INP' | 'LCP' | 'TTFB'

interface ObserverOptions {
  generateTarget: BrowserWebVitalsOptions['generateTarget']
  includeProcessedEventEntries: boolean
  reportAllChanges: boolean | undefined
  reportSoftNavs: boolean | undefined
  stableSelectors: boolean
}

interface ReportOptionSource {
  generateTarget?: BrowserWebVitalsOptions['generateTarget']
  includeProcessedEventEntries?: boolean | undefined
  reportAllChanges?: boolean | undefined
  reportSoftNavs?: boolean | undefined
  stableSelectors?: boolean | undefined
}

function createHandle(
  metricRecorder: BrowserWebVitalsMetricRecorder | undefined,
  sessionManager: BrowserSessionManager | undefined,
  routeHandoffs: RouteHandoffTracker | undefined,
  tracer: Tracer,
  owner: BrowserWebVitalsOwner
): BrowserWebVitalsHandle {
  let shutdownCalled = false
  return {
    async shutdown() {
      if (shutdownCalled) {
        return Promise.resolve()
      }
      shutdownCalled = true
      owner.active = false
      metricRecorder?.shutdown()
      if (currentMetricRecorder === metricRecorder) {
        currentMetricRecorder = undefined
      }
      if (currentTracer === tracer) {
        currentTracer = undefined
      }
      if (currentSessionManager === sessionManager) {
        currentSessionManager = undefined
      }
      if (currentRouteHandoffs === routeHandoffs) {
        currentRouteHandoffs = undefined
      }
      if (currentOwner === owner) {
        currentOwner = undefined
      }
      return Promise.resolve()
    },
  }
}

function setPrimitiveAttribute(attributes: Attributes, key: string, value: unknown): void {
  if (typeof value === 'string' || typeof value === 'boolean') {
    setOwn(attributes, key, value)
    return
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    setOwn(attributes, key, value)
  }
}

function resolveGenerateTarget(options: ReportOptionSource): NonNullable<BrowserWebVitalsOptions['generateTarget']> {
  const { generateTarget } = options
  if (generateTarget === undefined) {
    return options.stableSelectors === true ? generateStableDefaultTarget : generateDefaultTarget
  }
  return (node) => {
    const target = generateTarget(node)
    if (target !== undefined) {
      return target
    }
    const selector = getSelector(node, options.stableSelectors === true)
    return selector === '' ? undefined : selector
  }
}

function createBaseReportOptions(options: ReportOptionSource = {}): AttributionReportOpts {
  const reportOptions: AttributionReportOpts = {}
  if (options.reportAllChanges !== undefined) {
    reportOptions.reportAllChanges = options.reportAllChanges
  }
  if (options.reportSoftNavs !== undefined) {
    reportOptions.reportSoftNavs = options.reportSoftNavs
  }
  reportOptions.generateTarget = resolveGenerateTarget(options)
  return reportOptions
}

function createInpReportOptions(options: ReportOptionSource = {}): INPAttributionReportOpts {
  return {
    ...createBaseReportOptions(options),
    includeProcessedEventEntries: options.includeProcessedEventEntries ?? false,
  }
}

function createBaseAttributes(metric: MetricWithAttribution): Attributes {
  const attributes: Attributes = { [LOGFIRE_SPAN_TYPE_KEY]: 'log' }
  setPrimitiveAttribute(attributes, 'web_vital.name', metric.name)
  setPrimitiveAttribute(attributes, 'web_vital.value', metric.value)
  setPrimitiveAttribute(attributes, 'web_vital.delta', metric.delta)
  setPrimitiveAttribute(attributes, 'web_vital.id', metric.id)
  setPrimitiveAttribute(attributes, 'web_vital.rating', metric.rating)
  setPrimitiveAttribute(attributes, 'web_vital.navigation_type', metric.navigationType)
  setPrimitiveAttribute(attributes, 'web_vital.navigation_id', metric.navigationId)
  setPrimitiveAttribute(attributes, 'web_vital.navigation_interaction_id', metric.navigationInteractionId)
  setPrimitiveAttribute(attributes, 'web_vital.navigation_start_time', metric.navigationStartTime)
  return attributes
}

function readTarget(value: unknown): ReturnType<typeof splitWebVitalTarget> {
  // Only the default generateTarget adds a selector, so a target from the application stays as it is.
  const options = registeredObserverOptions ?? observerOptionsDuringStartup
  return options?.generateTarget === undefined ? splitWebVitalTarget(value) : { target: value }
}

// web-vitals gives a placeholder TTFB of 0 to each soft navigation and each back/forward cache
// restore, which have no request to time. The navigation type is the test, because a prerendered
// document has a real 0.
function hasNoDocumentRequest(metric: MetricWithAttribution): boolean {
  return metric.navigationType === 'soft-navigation' || metric.navigationType === 'back-forward-cache'
}

function createMetricAttributes(metric: MetricWithAttribution, sessionManager: BrowserSessionManager | undefined): Attributes {
  const attributes = createBaseAttributes(metric)

  switch (metric.name) {
    case 'LCP': {
      const { attribution } = metric
      const { selector, target } = readTarget(attribution.target)
      setPrimitiveAttribute(attributes, 'web_vital.lcp.target', target)
      setPrimitiveAttribute(attributes, 'web_vital.lcp.element', target)
      setPrimitiveAttribute(attributes, 'web_vital.lcp.target_selector', selector)
      setPrimitiveAttribute(attributes, 'web_vital.lcp.url', attribution.url)
      if (!hasNoDocumentRequest(metric)) {
        setPrimitiveAttribute(attributes, 'web_vital.lcp.time_to_first_byte', attribution.timeToFirstByte)
      }
      setPrimitiveAttribute(attributes, 'web_vital.lcp.resource_load_delay', attribution.resourceLoadDelay)
      setPrimitiveAttribute(attributes, 'web_vital.lcp.resource_load_duration', attribution.resourceLoadDuration)
      setPrimitiveAttribute(attributes, 'web_vital.lcp.element_render_delay', attribution.elementRenderDelay)
      break
    }
    case 'INP': {
      const { attribution } = metric
      const { selector, target } = readTarget(attribution.interactionTarget)
      setPrimitiveAttribute(attributes, 'web_vital.inp.target', target)
      setPrimitiveAttribute(attributes, 'web_vital.inp.target_selector', selector)
      setPrimitiveAttribute(attributes, 'web_vital.inp.interaction_type', attribution.interactionType)
      setPrimitiveAttribute(attributes, 'web_vital.inp.interaction_time', attribution.interactionTime)
      setPrimitiveAttribute(attributes, 'web_vital.inp.input_delay', attribution.inputDelay)
      setPrimitiveAttribute(attributes, 'web_vital.inp.processing_duration', attribution.processingDuration)
      setPrimitiveAttribute(attributes, 'web_vital.inp.presentation_delay', attribution.presentationDelay)
      setPrimitiveAttribute(attributes, 'web_vital.inp.load_state', attribution.loadState)
      const script = normalizeScriptEntry(attribution.longestScript?.entry, sessionManager?.pageUrlPolicy)
      if (script !== undefined) {
        setPrimitiveAttribute(attributes, 'web_vital.inp.script.source_url', script.sourceUrl)
        setPrimitiveAttribute(attributes, 'web_vital.inp.script.function_name', script.functionName)
        setPrimitiveAttribute(attributes, 'web_vital.inp.script.invoker_type', script.invokerType)
        setPrimitiveAttribute(attributes, 'web_vital.inp.script.duration', script.duration)
      }
      break
    }
    case 'CLS': {
      const { attribution } = metric
      const { selector, target } = readTarget(attribution.largestShiftTarget)
      setPrimitiveAttribute(attributes, 'web_vital.cls.largest_shift_target', target)
      setPrimitiveAttribute(attributes, 'web_vital.cls.largest_shift_target_selector', selector)
      setPrimitiveAttribute(attributes, 'web_vital.cls.largest_shift_time', attribution.largestShiftTime)
      setPrimitiveAttribute(attributes, 'web_vital.cls.largest_shift_value', attribution.largestShiftValue)
      setPrimitiveAttribute(attributes, 'web_vital.cls.load_state', attribution.loadState)
      break
    }
    case 'FCP': {
      const { attribution } = metric
      if (!hasNoDocumentRequest(metric)) {
        setPrimitiveAttribute(attributes, 'web_vital.fcp.time_to_first_byte', attribution.timeToFirstByte)
      }
      setPrimitiveAttribute(attributes, 'web_vital.fcp.first_byte_to_fcp', attribution.firstByteToFCP)
      setPrimitiveAttribute(attributes, 'web_vital.fcp.load_state', attribution.loadState)
      break
    }
    case 'TTFB': {
      const { attribution } = metric
      setPrimitiveAttribute(attributes, 'web_vital.ttfb.waiting_duration', attribution.waitingDuration)
      setPrimitiveAttribute(attributes, 'web_vital.ttfb.cache_duration', attribution.cacheDuration)
      setPrimitiveAttribute(attributes, 'web_vital.ttfb.dns_duration', attribution.dnsDuration)
      setPrimitiveAttribute(attributes, 'web_vital.ttfb.connection_duration', attribution.connectionDuration)
      setPrimitiveAttribute(attributes, 'web_vital.ttfb.request_duration', attribution.requestDuration)
      break
    }
    default:
      break
  }

  return attributes
}

function getCurrentUrl(): URL | undefined {
  const maybeGlobal = globalThis as {
    location?: { href?: string }
    window?: { location?: { href?: string } }
  }

  try {
    const href = (maybeGlobal.location ?? maybeGlobal.window?.location)?.href
    return href === undefined || href === '' ? undefined : new URL(href)
  } catch {
    return undefined
  }
}

function createPageContextAttributes(metric: MetricWithAttribution, sessionManager: BrowserSessionManager | undefined): Attributes {
  const attributes: Attributes = {}
  if (sessionManager === undefined) {
    return attributes
  }

  const isSoftNavigation = metric.navigationType === 'soft-navigation'
  let navigationUrl: URL | undefined
  if (metric.navigationURL !== undefined) {
    try {
      navigationUrl = new URL(metric.navigationURL)
    } catch {
      navigationUrl = undefined
    }
  }
  const currentUrl = getCurrentUrl()
  // Observing the current page first lets a metric that reports while its own
  // page is still current use that page's route.
  const currentRoute = sessionManager.getRouteName(currentUrl)
  const url = navigationUrl ?? (isSoftNavigation ? undefined : currentUrl)
  if (url !== undefined) {
    try {
      const urlAttributes = sessionManager.getUrlAttributes(url)
      setPrimitiveAttribute(attributes, ATTR_LOGFIRE_PAGE_URL_FULL, urlAttributes?.full)
      setPrimitiveAttribute(attributes, ATTR_LOGFIRE_PAGE_URL_PATH, urlAttributes?.path)
    } catch {
      // A consumer URL callback must not suppress the Web Vital report.
    }
  }

  // The callback returns the route at report time. A metric can report after a
  // later navigation, so a historical navigation URL uses the route observed for it.
  if (navigationUrl !== undefined) {
    // web-vitals defaults a missing navigation start time to 0.
    const softNavigationStartTime = isSoftNavigation ? (metric.navigationStartTime ?? 0) : undefined
    setPrimitiveAttribute(
      attributes,
      ATTR_LOGFIRE_PAGE_ROUTE,
      sessionManager.getNavigationRouteName(navigationUrl, softNavigationStartTime)
    )
  } else if (!isSoftNavigation) {
    setPrimitiveAttribute(attributes, ATTR_LOGFIRE_PAGE_ROUTE, currentRoute)
  }
  return attributes
}

function reportWebVitalSpan(
  metric: MetricWithAttribution,
  sessionManager: BrowserSessionManager | undefined,
  tracer: Tracer | undefined
): void {
  if (tracer === undefined) {
    diag.error('logfire-browser: failed to report Web Vital', new Error('missing Web Vitals tracer'))
    return
  }

  try {
    const attributes = { ...createMetricAttributes(metric, sessionManager), ...createPageContextAttributes(metric, sessionManager) }
    if (metric.name === 'LCP' && currentRouteHandoffs !== undefined) {
      const change = routeClockLcp(metric, currentRouteHandoffs, sessionManager)
      if (change !== undefined) {
        for (const key of change.remove) {
          Reflect.deleteProperty(attributes, key)
        }
        Object.assign(attributes, change.attributes)
      }
    }
    const span = tracer.startSpan(`web_vital.${metric.name.toLowerCase()}`)
    try {
      span.setAttributes(attributes)
    } finally {
      span.end()
    }
  } catch (error) {
    diag.error('logfire-browser: failed to report Web Vital', error)
  }
}

function reportWebVitalMetric(metric: MetricWithAttribution, metricRecorder: BrowserWebVitalsMetricRecorder | undefined): void {
  if (metricRecorder === undefined) {
    return
  }

  try {
    if (registeredObserverOptions?.reportSoftNavs === true) {
      metricRecorder.record(metric, { 'web_vital.navigation_type': metric.navigationType })
    } else {
      metricRecorder.record(metric)
    }
  } catch (error) {
    diag.error('logfire-browser: failed to report Web Vital metric', error)
  }
}

function reportWebVital(
  metric: MetricWithAttribution,
  metricRecorder: BrowserWebVitalsMetricRecorder | undefined,
  sessionManager: BrowserSessionManager | undefined,
  tracer: Tracer | undefined
): void {
  reportWebVitalSpan(metric, sessionManager, tracer)
  reportWebVitalMetric(metric, metricRecorder)
}

function registerWebVitals(webVitals: WebVitalsAttributionModule, requestedOptions: BrowserWebVitalsStartOptions): void {
  observerOptionsDuringStartup ??= normalizeObserverOptions(requestedOptions)
  const options = observerOptionsDuringStartup
  const reportOptions = createBaseReportOptions(options)
  const report = (metric: MetricWithAttribution) => {
    if (registeredObserverOptions === undefined || currentOwner?.active !== true) {
      return
    }
    // A restore from the back/forward cache and a soft navigation have their own start time. The
    // document navigation has 0.
    const startTime = metric.navigationStartTime ?? 0
    if (startTime < currentOwner.since) {
      return
    }
    if (metric.name === 'TTFB' && hasNoDocumentRequest(metric)) {
      return
    }
    const metricRecorder = startTime < (currentOwner.metricsSince ?? 0) ? undefined : currentMetricRecorder
    reportWebVital(metric, metricRecorder, currentSessionManager, currentTracer)
  }
  const registrations = [
    ['LCP', webVitals.onLCP, reportOptions],
    ['INP', webVitals.onINP, createInpReportOptions(options)],
    ['CLS', webVitals.onCLS, reportOptions],
    ['FCP', webVitals.onFCP, reportOptions],
    ['TTFB', webVitals.onTTFB, reportOptions],
  ] as const
  for (const [name, register, registrationOptions] of registrations) {
    if (registeredWebVitals.has(name)) {
      continue
    }
    register(report, registrationOptions)
    registeredWebVitals.add(name)
  }
  registeredObserverOptions = options
}

/**
 * Web Vitals load lazily, and the application can navigate before the first one reports. A
 * document metric keeps its route only if its page was observed while its URL was current.
 */
export function observeDocumentPage(sessionManager: BrowserSessionManager): void {
  sessionManager.getRouteName(getCurrentUrl())
}

/**
 * A soft-navigation metric keeps its route only if its page was observed while its URL was
 * current, and the application can navigate again before anything else observes it. Browsers that
 * report soft navigations also implement the Navigation API, so this needs no `history` patching.
 */
export function observeNavigatedPages(sessionManager: BrowserSessionManager): () => void {
  const navigation = (globalThis as { navigation?: Navigation }).navigation
  if (navigation === undefined) {
    return () => undefined
  }

  let pending: ReturnType<typeof setTimeout> | undefined
  const observe = () => {
    pending = undefined
    sessionManager.getRouteName(getCurrentUrl())
  }
  // Some routers change the URL before they update the route, so the route is read one task
  // later. A pending observation is rescheduled, so only the URL the application settles on is
  // observed, and a stale route is never kept for it.
  const onEntryChange = () => {
    clearTimeout(pending)
    pending = setTimeout(observe, 0)
  }
  navigation.addEventListener('currententrychange', onEntryChange)
  return () => {
    clearTimeout(pending)
    navigation.removeEventListener('currententrychange', onEntryChange)
  }
}

export async function startBrowserWebVitals(options: BrowserWebVitalsStartOptions): Promise<BrowserWebVitalsHandle> {
  const owner = options.owner ?? { active: true, since: 0 }
  if (!owner.active) {
    options.metricRecorder?.shutdown()
    return { shutdown: async () => Promise.resolve() }
  }
  if (options.metricRecorder !== undefined) {
    currentMetricRecorder = options.metricRecorder
  }
  currentTracer = options.tracer
  currentSessionManager = options.sessionManager
  currentRouteHandoffs = options.routeHandoffs
  currentOwner = owner

  const observerOptions = normalizeObserverOptions(options)
  if (startupPromise === undefined) {
    const startup = import('web-vitals/attribution')
      .then((webVitals) => {
        registerWebVitals(webVitals, options)
      })
      .catch((error: unknown) => {
        if (startupPromise === startup) {
          startupPromise = undefined
        }
        if (registeredWebVitals.size === 0) {
          observerOptionsDuringStartup = undefined
        }
        throw error
      })
    startupPromise = startup
  }

  try {
    await startupPromise
  } catch (error) {
    owner.active = false
    options.metricRecorder?.shutdown()
    if (currentMetricRecorder === options.metricRecorder) {
      currentMetricRecorder = undefined
    }
    if (currentTracer === options.tracer) {
      currentTracer = undefined
    }
    if (currentSessionManager === options.sessionManager) {
      currentSessionManager = undefined
    }
    if (currentRouteHandoffs === options.routeHandoffs) {
      currentRouteHandoffs = undefined
    }
    if (currentOwner === owner) {
      currentOwner = undefined
    }
    throw error
  }
  if (registeredObserverOptions !== undefined && !sameObserverOptions(registeredObserverOptions, observerOptions)) {
    diag.warn('logfire-browser: Web Vitals observer options are fixed by the first successful startup; ignoring changed options')
  }
  return createHandle(options.metricRecorder, options.sessionManager, options.routeHandoffs, options.tracer, owner)
}

export function resetBrowserWebVitalsForTests(): void {
  startupPromise = undefined
  currentMetricRecorder = undefined
  currentTracer = undefined
  currentOwner = undefined
  currentSessionManager = undefined
  currentRouteHandoffs = undefined
  registeredObserverOptions = undefined
  observerOptionsDuringStartup = undefined
  registeredWebVitals.clear()
}

function normalizeObserverOptions(options: BrowserWebVitalsOptions): ObserverOptions {
  return {
    generateTarget: options.generateTarget,
    includeProcessedEventEntries: options.includeProcessedEventEntries ?? false,
    reportAllChanges: options.reportAllChanges,
    reportSoftNavs: options.reportSoftNavs,
    stableSelectors: options.stableSelectors ?? false,
  }
}

function sameObserverOptions(left: ObserverOptions, right: ObserverOptions): boolean {
  return (
    left.generateTarget === right.generateTarget &&
    left.includeProcessedEventEntries === right.includeProcessedEventEntries &&
    (left.reportAllChanges ?? false) === (right.reportAllChanges ?? false) &&
    (left.reportSoftNavs ?? false) === (right.reportSoftNavs ?? false) &&
    left.stableSelectors === right.stableSelectors
  )
}
