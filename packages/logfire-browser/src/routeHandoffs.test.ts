import type { Tracer } from '@opentelemetry/api'
import { describe, expect, it } from 'vite-plus/test'

import type { BrowserSessionManager } from './browserSession'
import type { RouteHandoffEnvironment, RouteHandoffTracker } from './routeHandoffs'

import { routeClockLcp, startRouteHandoffs } from './routeHandoffs'

const ROUTES: Record<string, string> = {
  '/auth/callback': '/auth/callback',
  '/': '/',
  '/projects/1': '/projects/:id',
  '/projects/2': '/projects/:id',
  '/settings': '/settings',
}

interface RecordedSpan {
  name: string
  attributes: Record<string, unknown>
}

function createHarness(options: { startsHidden?: boolean; activationStart?: number; startUrl?: string } = {}) {
  let currentUrl = new URL(`https://app.example${options.startUrl ?? '/auth/callback?code=secret&state=secret'}`)
  let time = 0
  const deferred: (() => void)[] = []
  let notifyNavigation: (() => void) | undefined
  let notifyEnd: (() => void) | undefined
  const spans: RecordedSpan[] = []
  const sessionManager = {
    getRouteName: (url?: URL) => (url === undefined ? undefined : ROUTES[url.pathname]),
    getUrlAttributes: (url: URL) => ({ full: `${url.origin}${url.pathname}`, path: url.pathname }),
  } as unknown as BrowserSessionManager
  const tracer = {
    startSpan(name: string) {
      const span: RecordedSpan = { name, attributes: {} }
      spans.push(span)
      return {
        setAttributes(attributes: Record<string, unknown>) {
          Object.assign(span.attributes, attributes)
        },
        end() {
          return undefined
        },
      }
    },
  } as unknown as Tracer
  const environment: RouteHandoffEnvironment = {
    now: () => time,
    getUrl: () => currentUrl,
    subscribeNavigation(onNavigate) {
      notifyNavigation = onNavigate
      return () => {
        notifyNavigation = undefined
      }
    },
    subscribeEnd(onEnd) {
      notifyEnd = onEnd
      return () => {
        notifyEnd = undefined
      }
    },
    activationStart: () => options.activationStart ?? 0,
    startsHidden: () => options.startsHidden ?? false,
    defer: (callback) => {
      deferred.push(callback)
    },
  }
  const tracker = startRouteHandoffs({ sessionManager, tracer, environment })
  return {
    sessionManager,
    spans,
    tracker,
    navigate(path: string, at: number) {
      time = at
      currentUrl = new URL(`https://app.example${path}`)
      notifyNavigation?.()
    },
    settle() {
      for (const callback of deferred.splice(0)) {
        callback()
      }
    },
    endDocument() {
      notifyEnd?.()
    },
    get listening() {
      return notifyNavigation !== undefined
    },
  }
}

function lcpMetric(paintTime: number | undefined, extra: Partial<{ value: number; navigationType: string }> = {}) {
  return {
    value: extra.value ?? paintTime ?? 0,
    ...(extra.navigationType === undefined ? {} : { navigationType: extra.navigationType }),
    attribution: {
      ...(paintTime === undefined ? {} : { lcpEntry: { startTime: paintTime } }),
      resourceLoadDuration: 300,
      elementRenderDelay: 3000,
    },
  }
}

function started(tracker: RouteHandoffTracker | undefined): RouteHandoffTracker {
  if (tracker === undefined) {
    throw new Error('expected a route handoff tracker')
  }
  return tracker
}

describe('route handoffs', () => {
  it('reports a handoff span for a route that redirects before the first input', () => {
    const harness = createHarness()
    harness.navigate('/projects/1?tab=live', 1800)
    harness.settle()

    expect(harness.spans).toEqual([
      {
        name: 'route_handoff',
        attributes: {
          'logfire.span_type': 'log',
          'logfire.page.route': '/auth/callback',
          'logfire.page.url.full': 'https://app.example/auth/callback',
          'logfire.page.url.path': '/auth/callback',
          'route_handoff.duration': 1800,
          'route_handoff.index': 0,
          'route_handoff.to_route': '/projects/:id',
        },
      },
    ])
    expect(started(harness.tracker).handoffCount()).toBe(1)
  })

  it('times the handoff at the URL change, not when the route is read', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 1200)
    harness.navigate('/projects/1', 1500)
    harness.settle()

    expect(harness.spans.map((span) => span.attributes['route_handoff.duration'])).toEqual([1200])
  })

  it('reports each page of a redirect chain', () => {
    const harness = createHarness()
    harness.navigate('/', 500)
    harness.settle()
    harness.navigate('/projects/1', 900)
    harness.settle()

    expect(
      harness.spans.map((span) => [
        span.attributes['logfire.page.route'],
        span.attributes['route_handoff.duration'],
        span.attributes['route_handoff.index'],
      ])
    ).toEqual([
      ['/auth/callback', 500, 0],
      ['/', 400, 1],
    ])
  })

  it('ignores a URL change that keeps the route', () => {
    const harness = createHarness({ startUrl: '/projects/1' })
    harness.navigate('/projects/1?tab=live', 400)
    harness.settle()
    harness.navigate('/projects/2', 600)
    harness.settle()

    expect(harness.spans).toEqual([])
    expect(started(harness.tracker).handoffCount()).toBe(0)
  })

  it('stops at the first input, so a later route change is a user navigation', () => {
    const harness = createHarness()
    harness.endDocument()
    harness.navigate('/settings', 4000)
    harness.settle()

    expect(harness.spans).toEqual([])
    expect(harness.listening).toBe(false)
  })

  it('keeps a redirect that started before the first input', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 700)
    harness.endDocument()
    harness.settle()

    expect(harness.spans.map((span) => span.attributes['route_handoff.duration'])).toEqual([700])
  })

  it('measures the landing page from activation for a prerendered document', () => {
    const harness = createHarness({ activationStart: 5000 })
    harness.navigate('/projects/1', 5600)
    harness.settle()

    expect(harness.spans.map((span) => span.attributes['route_handoff.duration'])).toEqual([600])
  })

  it('does not track a document that starts hidden', () => {
    const harness = createHarness({ startsHidden: true })

    expect(harness.tracker).toBeUndefined()
    expect(harness.listening).toBe(false)
  })
})

describe('route clock LCP', () => {
  it('measures a paint on a later page from that page start', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 1800)
    harness.settle()

    expect(routeClockLcp(lcpMetric(5400), started(harness.tracker), harness.sessionManager)).toEqual({
      attributes: {
        'web_vital.lcp.handed_off': true,
        'web_vital.value': 3600,
        'web_vital.rating': 'needs-improvement',
        'web_vital.lcp.clock': 'route',
        'web_vital.lcp.document_value': 5400,
        'web_vital.lcp.resource_load_delay': 300,
        'web_vital.lcp.resource_load_duration': 300,
        'web_vital.lcp.element_render_delay': 3000,
        'web_vital.lcp.page_index': 1,
        'logfire.page.route': '/projects/:id',
        'web_vital.lcp.landing_route': '/auth/callback',
        'logfire.page.url.full': 'https://app.example/projects/1',
        'logfire.page.url.path': '/projects/1',
      },
      remove: ['web_vital.delta', 'web_vital.lcp.time_to_first_byte'],
    })
  })

  it('takes time spent before the page started out of the earliest sub-part first', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 3000)
    harness.settle()

    const change = routeClockLcp(lcpMetric(4000), started(harness.tracker), harness.sessionManager)

    expect([
      change?.attributes['web_vital.value'],
      change?.attributes['web_vital.lcp.resource_load_delay'],
      change?.attributes['web_vital.lcp.resource_load_duration'],
      change?.attributes['web_vital.lcp.element_render_delay'],
      change?.attributes['web_vital.rating'],
    ]).toEqual([1000, 0, 0, 1000, 'good'])
  })

  it('marks a landing-page paint that came before the handoff and keeps its document clock', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 1800)
    harness.settle()

    expect(routeClockLcp(lcpMetric(1200), started(harness.tracker), harness.sessionManager)).toEqual({
      attributes: { 'web_vital.lcp.handed_off': true },
      remove: [],
    })
  })

  it('leaves a report unchanged when no handoff happened', () => {
    const harness = createHarness()

    expect(routeClockLcp(lcpMetric(5400), started(harness.tracker), harness.sessionManager)).toBeUndefined()
  })

  it('leaves a report unchanged when the paint time is unknown', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 1800)
    harness.settle()

    expect(routeClockLcp(lcpMetric(undefined, { value: 5400 }), started(harness.tracker), harness.sessionManager)).toBeUndefined()
  })

  it('leaves soft-navigation and back/forward cache reports unchanged', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 1800)
    harness.settle()
    const tracker = started(harness.tracker)

    expect(routeClockLcp(lcpMetric(5400, { navigationType: 'soft-navigation' }), tracker, harness.sessionManager)).toBeUndefined()
    expect(routeClockLcp(lcpMetric(5400, { navigationType: 'back-forward-cache' }), tracker, harness.sessionManager)).toBeUndefined()
  })
})
