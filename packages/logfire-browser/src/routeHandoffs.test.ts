/** @vitest-environment jsdom */
import type { Tracer } from '@opentelemetry/api'
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { BrowserSessionManager } from './browserSession'
import type { RouteHandoffEndSignal, RouteHandoffEnvironment, RouteHandoffTracker } from './routeHandoffs'

import { resetRouteHandoffsForTests, routeClockLcp, startRouteHandoffs } from './routeHandoffs'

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

beforeEach(() => {
  resetRouteHandoffsForTests()
})

function createHarness(
  options: {
    startsHidden?: boolean
    activationStart?: number
    startUrl?: string
    prerendered?: boolean
    documentInput?: boolean
    inputSeen?: boolean
    sessionManager?: BrowserSessionManager
  } = {}
) {
  let currentUrl = new URL(`https://app.example${options.startUrl ?? '/auth/callback?code=secret&state=secret'}`)
  let time = 0
  const deferred: (() => void)[] = []
  let notifyNavigation: (() => void) | undefined
  let notifyEnd: ((signal: RouteHandoffEndSignal) => boolean) | undefined
  let activate: (() => void) | undefined
  let activationStart = options.prerendered === true ? 0 : (options.activationStart ?? 0)
  let hidden = options.startsHidden ?? false
  const spans: RecordedSpan[] = []
  const sessionManager =
    options.sessionManager ??
    ({
      getRouteName: (url?: URL) => (url === undefined ? undefined : ROUTES[url.pathname]),
      getUrlAttributes: (url: URL) => ({ full: `${url.origin}${url.pathname}`, path: url.pathname }),
    } as unknown as BrowserSessionManager)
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
  const environment: Partial<RouteHandoffEnvironment> = {
    now: () => time,
    getUrl: () => currentUrl,
    subscribeNavigation(onNavigate) {
      notifyNavigation = onNavigate
      return () => {
        notifyNavigation = undefined
      }
    },
    activationStart: () => activationStart,
    startsHidden: () => hidden,
    inputSeen: () => options.inputSeen ?? false,
    whenActivated(onActivated) {
      if (options.prerendered !== true) {
        onActivated()
        return () => undefined
      }
      activate = onActivated
      return () => {
        activate = undefined
      }
    },
    defer: (callback) => {
      deferred.push(callback)
    },
  }
  if (options.documentInput !== true) {
    environment.subscribeEnd = (onEnd) => {
      notifyEnd = onEnd
      return () => {
        notifyEnd = undefined
      }
    }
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
    endDocument(inputTime?: number) {
      notifyEnd?.(inputTime === undefined ? {} : { inputTime })
    },
    traverse(traversal: 'certain' | 'possible') {
      return notifyEnd?.({ traversal })
    },
    traverseAt(at: number) {
      time = at
      return notifyEnd?.({ traversal: 'certain' })
    },
    activate(at: number) {
      time = at
      activationStart = options.activationStart ?? at
      activate?.()
    },
    hide() {
      hidden = true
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
      // The element is added now, so the page on screen at the call added it.
      ...(paintTime === undefined ? {} : { lcpEntry: { startTime: paintTime, element: addedElement() } }),
      resourceLoadDuration: 300,
      elementRenderDelay: 3000,
    },
  }
}

function addedElement(): Element {
  const element = document.createElement('div')
  document.body.append(element)
  return element
}

function lcpOf(element: Element | null, paintTime: number) {
  const metric = lcpMetric(paintTime)
  return { ...metric, attribution: { ...metric.attribution, lcpEntry: { startTime: paintTime, element } } }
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

  it('resolves a pending redirect at the first input, before the input can navigate', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 700)
    harness.endDocument()
    harness.navigate('/settings', 900)
    harness.settle()

    expect(harness.spans.map((span) => span.attributes['route_handoff.to_route'])).toEqual(['/projects/:id'])
  })

  it('starts a prerendered document at activation and ignores redirects before it', () => {
    const harness = createHarness({ prerendered: true, activationStart: 5000 })
    harness.navigate('/', 1000)
    harness.settle()

    expect(started(harness.tracker).handoffCount()).toBe(0)
    expect(harness.listening).toBe(false)

    harness.activate(5000)
    harness.navigate('/projects/1', 5600)
    harness.settle()

    expect(harness.spans.map((span) => [span.attributes['logfire.page.route'], span.attributes['route_handoff.duration']])).toEqual([
      ['/', 600],
    ])
  })

  it('keeps tracking after a synthetic click and stops at a trusted one', () => {
    const addEventListener = vi.spyOn(window, 'addEventListener')
    const harness = createHarness({ documentInput: true })
    const clickListener = addEventListener.mock.calls.find(([type]) => type === 'click')?.[1]
    addEventListener.mockRestore()

    window.dispatchEvent(new MouseEvent('click'))
    expect(harness.listening).toBe(true)

    // jsdom cannot create a trusted event, so only the trust flag is doubled.
    const trusted = new Proxy(new MouseEvent('click'), {
      get: (target, key) => (key === 'isTrusted' ? true : (Reflect.get(target, key, target) as unknown)),
    })
    if (typeof clickListener !== 'function') {
      throw new Error('expected a click listener')
    }
    clickListener.call(window, trusted)
    expect(harness.listening).toBe(false)
  })

  it('times a redirect at its own URL change, not at an earlier query update in the same task', () => {
    const harness = createHarness()
    harness.navigate('/auth/callback', 100)
    harness.navigate('/projects/1', 1500)
    harness.settle()

    expect(harness.spans.map((span) => span.attributes['route_handoff.duration'])).toEqual([1500])
  })

  it('keeps the clock of a route across its URL changes and reports the URL of each moment', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 1000)
    harness.settle()
    harness.navigate('/projects/2', 2000)
    harness.settle()
    const tracker = started(harness.tracker)

    expect(tracker.handoffCount()).toBe(1)
    expect(routeClockLcp(lcpMetric(1500), tracker, harness.sessionManager)?.attributes['logfire.page.url.path']).toBe('/projects/1')
    const late = routeClockLcp(lcpMetric(2500), tracker, harness.sessionManager)?.attributes
    expect([late?.['logfire.page.url.path'], late?.['web_vital.value']]).toEqual(['/projects/2', 1500])

    harness.navigate('/settings', 3000)
    harness.settle()
    expect(harness.spans.map((span) => span.attributes['logfire.page.url.path'])).toEqual(['/auth/callback', '/projects/2'])
  })

  it('keeps the clock of a page whose route name becomes available later', () => {
    const harness = createHarness({ startUrl: '/unnamed?code=secret' })
    ROUTES['/unnamed'] = '/unnamed'
    try {
      harness.navigate('/unnamed', 1000)
      harness.settle()
    } finally {
      Reflect.deleteProperty(ROUTES, '/unnamed')
    }

    expect(harness.spans).toEqual([])
    expect(started(harness.tracker).handoffCount()).toBe(0)
    expect(started(harness.tracker).landingRoute()).toBe('/unnamed')
  })

  it('does not report a navigation that an earlier application input listener started', () => {
    const harness = createHarness()
    harness.navigate('/settings', 900)
    harness.endDocument(900)
    harness.settle()

    expect(harness.spans).toEqual([])
  })

  it('does not track a document that already had its first input', () => {
    expect(createHarness({ inputSeen: true }).tracker).toBeUndefined()
  })

  it('records a query-only URL change of the same route', () => {
    const harness = createHarness()
    harness.navigate('/projects/1?tab=overview', 1000)
    harness.settle()
    harness.navigate('/projects/1?tab=live', 2000)
    harness.settle()

    const sessionManager = {
      getRouteName: (url?: URL) => harness.sessionManager.getRouteName(url),
      getUrlAttributes: (url: URL) => ({ full: url.href, path: url.pathname }),
    } as unknown as BrowserSessionManager
    expect(routeClockLcp(lcpMetric(2500), started(harness.tracker), sessionManager)?.attributes['logfire.page.url.full']).toBe(
      'https://app.example/projects/1?tab=live'
    )
  })

  it('names a landing page whose route the session manager learned after configure', () => {
    let route: string | undefined
    const sessionManager = new BrowserSessionManager({ getRouteName: () => route, storage: null })
    const harness = createHarness({ sessionManager })
    // The router becomes ready, and a span on the landing page records its route.
    route = '/auth/callback'
    sessionManager.getRouteName(new URL('https://app.example/auth/callback?code=secret&state=secret'))
    route = '/projects/:id'
    harness.navigate('/projects/1', 1800)
    harness.settle()

    expect(harness.spans.map((span) => span.attributes['logfire.page.route'])).toEqual(['/auth/callback'])
    expect(routeClockLcp(lcpMetric(1200), started(harness.tracker), sessionManager)?.attributes['logfire.page.route']).toBe(
      '/auth/callback'
    )
    expect(routeClockLcp(lcpMetric(1200), started(harness.tracker), sessionManager)?.remove).toEqual([])
  })

  it('reports a hash redirect from a landing page whose route name arrived late', () => {
    let route: string | undefined
    const sessionManager = new BrowserSessionManager({ getRouteName: () => route, storage: null })
    const harness = createHarness({ sessionManager, startUrl: '/#/callback' })
    route = '/callback'
    sessionManager.getRouteName(new URL('https://app.example/#/callback'))
    route = '/home'
    harness.navigate('/#/home', 700)
    harness.settle()

    expect(harness.spans.map((span) => [span.attributes['logfire.page.route'], span.attributes['route_handoff.to_route']])).toEqual([
      ['/callback', '/home'],
    ])
  })

  it('does not count a hash change of a page without a route name as a handoff', () => {
    const harness = createHarness({ startUrl: '/pricing' })
    harness.navigate('/pricing#plans', 2800)
    harness.settle()

    expect(harness.spans).toEqual([])
  })

  it('ends at a history traversal, which is not a handoff', () => {
    const harness = createHarness()
    harness.navigate('/settings', 900)
    harness.traverse('certain')
    harness.settle()

    expect(harness.spans).toEqual([])
    expect(harness.listening).toBe(false)
  })

  it('keeps tracking at a popstate that changed only the hash', () => {
    const harness = createHarness({ startUrl: '/' })
    harness.navigate('/#/home', 300)

    expect(harness.traverse('possible')).toBe(false)
    expect(harness.listening).toBe(true)
  })

  it('starts one tracker per document', () => {
    createHarness()

    expect(createHarness().tracker).toBeUndefined()
  })

  it('discards a pending redirect on an explicit stop', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 700)
    started(harness.tracker).stop()
    harness.navigate('/settings', 900)
    harness.settle()

    expect(harness.spans).toEqual([])
  })

  it('reports a hash redirect, and resolves a pending redirect when the page becomes hidden', () => {
    window.history.replaceState({}, '', '/#/callback')
    const routes: Record<string, string> = { '#/callback': '/callback', '#/home': '/home' }
    const spans: RecordedSpan[] = []
    const tracker = startRouteHandoffs({
      sessionManager: {
        getRouteName: (url?: URL) => (url === undefined ? undefined : routes[url.hash]),
        getUrlAttributes: (url: URL) => ({ full: `${url.origin}${url.pathname}`, path: url.pathname }),
      } as unknown as BrowserSessionManager,
      tracer: {
        startSpan(name: string) {
          const span: RecordedSpan = { name, attributes: {} }
          spans.push(span)
          return {
            setAttributes: (attributes: Record<string, unknown>) => Object.assign(span.attributes, attributes),
            end: () => undefined,
          }
        },
      } as unknown as Tracer,
      environment: { defer: () => undefined },
    })
    try {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
      window.history.replaceState({}, '', '/#/home')
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    } finally {
      Reflect.deleteProperty(document, 'visibilityState')
      tracker?.stop()
    }

    expect(spans.map((span) => [span.attributes['logfire.page.route'], span.attributes['route_handoff.to_route']])).toEqual([
      ['/callback', '/home'],
    ])
  })

  it('measures the landing page from activation for a prerendered document', () => {
    const harness = createHarness({ activationStart: 5000 })
    harness.navigate('/projects/1', 5600)
    harness.settle()

    expect(harness.spans.map((span) => span.attributes['route_handoff.duration'])).toEqual([600])
  })

  it('stops a prerendered document that activates in a hidden tab', () => {
    const harness = createHarness({ prerendered: true })
    harness.hide()
    harness.activate(5000)
    harness.navigate('/projects/1', 5600)
    harness.settle()

    expect(harness.spans).toEqual([])
    expect(harness.listening).toBe(false)
  })

  it('does not track a document that starts hidden', () => {
    const harness = createHarness({ startsHidden: true })

    expect(harness.tracker).toBeUndefined()
    expect(harness.listening).toBe(false)
  })
})

describe('route clock LCP ownership by the page that added the element', () => {
  it('keeps the document clock for an element the landing page added that painted after the handoff', () => {
    const harness = createHarness()
    const spinner = document.createElement('img')
    document.body.append(spinner)
    harness.navigate('/projects/1', 600)
    harness.settle()

    expect(routeClockLcp(lcpOf(spinner, 900), started(harness.tracker), harness.sessionManager)?.attributes).toEqual({
      'web_vital.lcp.handed_off': true,
      'logfire.page.route': '/auth/callback',
      'logfire.page.url.full': 'https://app.example/auth/callback',
      'logfire.page.url.path': '/auth/callback',
    })
    spinner.remove()
  })

  it('re-clocks an element that the destination added after the handoff', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()
    const heading = document.createElement('h1')
    const text = document.createElement('span')
    heading.append(text)
    document.body.append(heading)

    const change = routeClockLcp(lcpOf(text, 900), started(harness.tracker), harness.sessionManager)
    expect([change?.attributes['logfire.page.route'], change?.attributes['web_vital.value']]).toEqual(['/projects/:id', 300])
    heading.remove()
  })

  it('credits an element added while the URL change waits for its route to the next page', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    const heading = document.createElement('h1')
    document.body.append(heading)
    harness.settle()

    const change = routeClockLcp(lcpOf(heading, 900), started(harness.tracker), harness.sessionManager)
    expect([change?.attributes['logfire.page.route'], change?.attributes['web_vital.value']]).toEqual(['/projects/:id', 300])
    heading.remove()
  })

  it('keeps the document clock for an element added in the same task before the URL change', () => {
    const harness = createHarness()
    const splash = document.createElement('p')
    document.body.append(splash)
    harness.navigate('/projects/1', 600)
    harness.settle()

    expect(
      routeClockLcp(lcpOf(splash, 900), started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']
    ).toBeUndefined()
    splash.remove()
  })

  it('credits an element added during a URL change that keeps the page to that page', () => {
    const harness = createHarness()
    harness.navigate('/auth/callback?step=2', 300)
    const status = document.createElement('p')
    document.body.append(status)
    harness.settle()
    harness.navigate('/projects/1', 600)
    harness.settle()

    expect(
      routeClockLcp(lcpOf(status, 900), started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']
    ).toBeUndefined()
    status.remove()
  })

  it('credits an element added during a URL change that an input cancels to the current page', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    const status = document.createElement('p')
    document.body.append(status)
    harness.endDocument(500)

    expect(harness.tracker?.handoffCount()).toBe(0)
    expect(harness.tracker?.pageThatAdded(status)).toBe(0)
    status.remove()
  })

  it('ends the search for the page of an element when markup shadows the document properties', () => {
    const image = document.body.appendChild(document.createElement('img'))
    // jsdom reads this property itself, so the test shadows it only for the walk.
    let reads = 0
    Object.defineProperty(document, 'documentElement', { configurable: true, value: image })
    try {
      const harness = createHarness()
      Object.defineProperty(document, 'parentNode', {
        configurable: true,
        get: () => {
          reads += 1
          // Bounds the test.
          if (reads > 1_000) {
            throw new Error('the walk does not end')
          }
          return document.body
        },
      })
      expect(harness.tracker?.pageThatAdded(document.body)).toBe(0)
      expect(reads).toBe(0)
    } finally {
      Reflect.deleteProperty(document, 'documentElement')
      Reflect.deleteProperty(document, 'parentNode')
      image.remove()
    }
  })

  it('keeps the document clock for a paint after a Back or Forward press', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()
    const destination = addedElement()
    harness.traverseAt(1000)

    expect(routeClockLcp(lcpOf(destination, 1500), started(harness.tracker), harness.sessionManager)).toEqual({
      attributes: { 'web_vital.lcp.handed_off': true },
      remove: [],
    })
    expect(routeClockLcp(lcpOf(destination, 900), started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']).toBe(
      300
    )
  })

  it('keeps the document clock when the tracker does not know who added the element', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()
    const metric = lcpMetric(900)
    const unknown = { ...metric, attribution: { ...metric.attribution, lcpEntry: { startTime: 900 } } }

    expect(routeClockLcp(unknown, started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']).toBeUndefined()
  })

  it('lets a hidden first configure claim the document', () => {
    expect(createHarness({ startsHidden: true }).tracker).toBeUndefined()
    expect(createHarness().tracker).toBeUndefined()
  })

  it('keeps the owner of an element that the destination moves to another container', () => {
    const harness = createHarness()
    const splash = document.createElement('div')
    const image = document.createElement('img')
    splash.append(image)
    document.body.append(splash)
    harness.navigate('/projects/1', 600)
    harness.settle()
    const destination = document.createElement('main')
    document.body.append(destination)
    destination.append(image)

    expect(
      routeClockLcp(lcpOf(image, 900), started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']
    ).toBeUndefined()
    splash.remove()
    destination.remove()
  })

  it('walks nested additions of one batch once', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()
    const top = document.createElement('div')
    document.body.append(top)
    let parent: Element = top
    for (let depth = 0; depth < 50; depth++) {
      const child = document.createElement('div')
      parent.append(child)
      parent = child
    }
    const walk = vi.spyOn(Element.prototype, 'querySelectorAll')
    harness.navigate('/settings', 800)

    expect(walk).toHaveBeenCalledTimes(1)
    expect(harness.tracker?.pageThatAdded(parent)).toBe(1)
    walk.mockRestore()
    top.remove()
  })

  it('credits a new element that the destination moves in the same task to the destination', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()
    const first = document.createElement('section')
    const second = document.createElement('section')
    document.body.append(first, second)
    const image = document.createElement('img')
    first.append(image)
    second.append(image)

    expect(routeClockLcp(lcpOf(image, 900), started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']).toBe(300)
    first.remove()
    second.remove()
  })

  it('credits a new element inside a moved existing container to the destination', () => {
    const existing = document.createElement('div')
    document.body.append(existing)
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()
    const heading = document.createElement('h1')
    existing.append(heading)
    const destination = document.createElement('main')
    document.body.append(destination)
    destination.append(existing)

    expect(routeClockLcp(lcpOf(heading, 900), started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']).toBe(300)
    destination.remove()
  })

  it('credits an element that existed before configure to the landing page after a move', () => {
    const existing = document.createElement('img')
    document.body.append(existing)
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()
    const destination = document.createElement('main')
    document.body.append(destination)
    destination.append(existing)

    expect(
      routeClockLcp(lcpOf(existing, 900), started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']
    ).toBeUndefined()
    destination.remove()
  })

  it('keeps the document clock for an element that was detached before the report', () => {
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()

    expect(routeClockLcp(lcpOf(null, 900), started(harness.tracker), harness.sessionManager)?.attributes['web_vital.value']).toBeUndefined()
  })

  it('credits an element that existed before configure to the landing page', () => {
    const existing = document.createElement('div')
    document.body.append(existing)
    const harness = createHarness()
    harness.navigate('/projects/1', 600)
    harness.settle()

    expect(routeClockLcp(lcpOf(existing, 900), started(harness.tracker), harness.sessionManager)?.attributes['logfire.page.route']).toBe(
      '/auth/callback'
    )
    existing.remove()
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
      attributes: {
        'web_vital.lcp.handed_off': true,
        'logfire.page.route': '/auth/callback',
        'logfire.page.url.full': 'https://app.example/auth/callback',
        'logfire.page.url.path': '/auth/callback',
      },
      remove: [],
    })
  })

  it('names the landing page the tracker saw, which can follow a redirect during prerendering', () => {
    const harness = createHarness({ prerendered: true })
    harness.navigate('/', 1000)
    harness.activate(5000)
    harness.navigate('/projects/1', 5600)
    harness.settle()

    expect(routeClockLcp(lcpMetric(5300), started(harness.tracker), harness.sessionManager)?.attributes['logfire.page.route']).toBe('/')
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
