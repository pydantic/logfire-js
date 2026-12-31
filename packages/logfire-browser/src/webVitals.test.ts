/* eslint-disable import/first */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

type WebVitalName = 'CLS' | 'FCP' | 'INP' | 'LCP' | 'TTFB'

interface WebVitalRegistration {
  callback: (metric: unknown) => void
  options: unknown
}

const mocks = vi.hoisted(() => {
  type MockWebVitalName = 'CLS' | 'FCP' | 'INP' | 'LCP' | 'TTFB'
  interface MockSpan {
    attributes: Record<string, unknown>
    endCalls: number
    name: string
    end: () => void
    setAttributes: (attributes: Record<string, unknown>) => MockSpan
  }

  const registrations: Record<MockWebVitalName, WebVitalRegistration[]> = {
    CLS: [],
    FCP: [],
    INP: [],
    LCP: [],
    TTFB: [],
  }
  const spans: MockSpan[] = []
  const diagErrors: unknown[][] = []
  const diagWarnings: unknown[][] = []
  const tracerNames: string[] = []
  let startSpanErrorMessage: string | undefined
  let registrationErrorMessage: string | undefined
  let registrationErrorName: MockWebVitalName | undefined

  return {
    diagErrors,
    diagWarnings,
    get startSpanErrorMessage() {
      return startSpanErrorMessage
    },
    set startSpanErrorMessage(message: string | undefined) {
      startSpanErrorMessage = message
    },
    register(name: MockWebVitalName, callback: (metric: unknown) => void, options: unknown) {
      if (registrationErrorMessage !== undefined && (registrationErrorName === undefined || registrationErrorName === name)) {
        const message = registrationErrorMessage
        registrationErrorMessage = undefined
        registrationErrorName = undefined
        throw new Error(message)
      }
      registrations[name].push({ callback, options })
    },
    registrations,
    reset() {
      for (const registrationsForMetric of Object.values(registrations)) {
        registrationsForMetric.length = 0
      }
      spans.length = 0
      diagErrors.length = 0
      diagWarnings.length = 0
      tracerNames.length = 0
      startSpanErrorMessage = undefined
      registrationErrorMessage = undefined
      registrationErrorName = undefined
    },
    spans,
    get registrationErrorMessage() {
      return registrationErrorMessage
    },
    set registrationErrorMessage(message: string | undefined) {
      registrationErrorMessage = message
    },
    get registrationErrorName() {
      return registrationErrorName
    },
    set registrationErrorName(name: MockWebVitalName | undefined) {
      registrationErrorName = name
    },
    startSpan(name: string) {
      if (startSpanErrorMessage !== undefined) {
        throw new Error(startSpanErrorMessage)
      }

      const span: MockSpan = {
        attributes: {},
        endCalls: 0,
        name,
        end() {
          this.endCalls++
        },
        setAttributes(attributes) {
          Object.assign(this.attributes, attributes)
          return this
        },
      }
      spans.push(span)
      return span
    },
    tracerNames,
  }
})

vi.mock('@opentelemetry/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  diag: {
    error: (...args: unknown[]) => {
      mocks.diagErrors.push(args)
    },
    warn: (...args: unknown[]) => {
      mocks.diagWarnings.push(args)
    },
  },
}))

vi.mock('web-vitals/attribution', () => ({
  onCLS: (callback: (metric: unknown) => void, options: unknown) => {
    mocks.register('CLS', callback, options)
  },
  onFCP: (callback: (metric: unknown) => void, options: unknown) => {
    mocks.register('FCP', callback, options)
  },
  onINP: (callback: (metric: unknown) => void, options: unknown) => {
    mocks.register('INP', callback, options)
  },
  onLCP: (callback: (metric: unknown) => void, options: unknown) => {
    mocks.register('LCP', callback, options)
  },
  onTTFB: (callback: (metric: unknown) => void, options: unknown) => {
    mocks.register('TTFB', callback, options)
  },
}))

import { BrowserSessionManager } from './browserSession'
import { observeNavigatedPages, resetBrowserWebVitalsForTests, startBrowserWebVitals } from './webVitals'
import { generateDefaultTarget, generateStableDefaultTarget } from './webVitalTarget'

const webVitalNames: WebVitalName[] = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB']

function getRegistration(name: WebVitalName): WebVitalRegistration {
  const registration = mocks.registrations[name][0]
  if (registration === undefined) {
    throw new Error(`expected ${name} to be registered`)
  }
  return registration
}

function report(name: WebVitalName, metric: unknown): void {
  getRegistration(name).callback(metric)
}

function createMetric(name: WebVitalName, attribution: Record<string, unknown>): Record<string, unknown> {
  return {
    attribution,
    delta: 12,
    entries: [{ name: 'entry-object' }],
    id: `${name.toLowerCase()}-1`,
    name,
    navigationId: 1,
    navigationType: 'navigate',
    rating: 'good',
    value: 123,
  }
}

const originalLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location')

function setLocation(href: string): void {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href },
  })
}

function createMetricRecorder() {
  return {
    record: vi.fn<(metric: unknown, requiredAttributes?: Record<string, unknown>) => void>(),
    shutdown: vi.fn<() => void>(),
  }
}

function createTracer(name = 'logfire-web-vitals') {
  return {
    startSpan: (spanName: string) => {
      mocks.tracerNames.push(name)
      return mocks.startSpan(spanName)
    },
  }
}

async function startWebVitals(options: Omit<Parameters<typeof startBrowserWebVitals>[0], 'tracer'> = {}, tracer = createTracer()) {
  return startBrowserWebVitals({
    ...options,
    tracer: tracer as never,
  })
}

describe('browser Web Vitals reporting', () => {
  beforeEach(() => {
    mocks.reset()
    resetBrowserWebVitalsForTests()
  })

  afterEach(() => {
    resetBrowserWebVitalsForTests()
    if (originalLocationDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'location')
    } else {
      Object.defineProperty(globalThis, 'location', originalLocationDescriptor)
    }
  })

  it('registers all Web Vitals callbacks with shared options', async () => {
    const generateTarget = () => 'custom-target'

    await startWebVitals({
      generateTarget,
      includeProcessedEventEntries: true,
      reportAllChanges: true,
      reportSoftNavs: true,
    })

    for (const name of webVitalNames) {
      expect(mocks.registrations[name]).toHaveLength(1)
    }
    expect(getRegistration('LCP').options).toEqual({
      generateTarget: expect.any(Function) as unknown,
      reportAllChanges: true,
      reportSoftNavs: true,
    })
    expect(getRegistration('INP').options).toEqual({
      generateTarget: expect.any(Function) as unknown,
      includeProcessedEventEntries: true,
      reportAllChanges: true,
      reportSoftNavs: true,
    })
  })

  it('defaults to component targets and to no INP processed event entries', async () => {
    await startWebVitals()
    await startWebVitals()

    expect(getRegistration('INP').options).toEqual({
      generateTarget: generateDefaultTarget,
      includeProcessedEventEntries: false,
    })
    expect(getRegistration('LCP').options).toEqual({ generateTarget: generateDefaultTarget })
    expect(getRegistration('CLS').options).toEqual({ generateTarget: generateDefaultTarget })
    expect(mocks.diagWarnings).toEqual([])
  })

  it('uses the stable default target with stableSelectors and no generateTarget', async () => {
    await startWebVitals({ stableSelectors: true })

    expect(getRegistration('LCP').options).toEqual({ generateTarget: generateStableDefaultTarget })
    expect(getRegistration('INP').options).toEqual({
      generateTarget: generateStableDefaultTarget,
      includeProcessedEventEntries: false,
    })
  })

  it('uses the stable selector where a custom generateTarget returns undefined', async () => {
    const generatedIdNode = { classList: ['card'], id: ':r1:', nodeName: 'DIV', nodeType: 1, parentNode: { nodeType: 9 } }
    const stableIdNode = { ...generatedIdNode, id: 'app' }
    const generateTarget = (node: Node | null) => (node === null ? 'custom-target' : undefined)

    await startWebVitals({ generateTarget, stableSelectors: true })

    const { generateTarget: registered } = getRegistration('LCP').options as { generateTarget: (node: unknown) => string | undefined }
    expect(registered(null)).toBe('custom-target')
    expect(registered(generatedIdNode)).toBe('div.card')
    expect(registered(stableIdNode)).toBe('#app')
  })

  it('uses its own selector where a custom generateTarget returns undefined without stableSelectors', async () => {
    const node = { classList: ['card'], id: '', nodeName: 'DIV', nodeType: 1, parentNode: { nodeType: 9 } }

    await startWebVitals({ generateTarget: () => undefined })

    const { generateTarget: registered } = getRegistration('LCP').options as { generateTarget: (node: unknown) => string | undefined }
    expect(registered(node)).toBe('div.card')
    expect(registered(null)).toBeUndefined()
  })

  it('warns when a later startup changes stableSelectors', async () => {
    await startWebVitals({ stableSelectors: true })
    await startWebVitals()

    expect(getRegistration('LCP').options).toEqual({ generateTarget: generateStableDefaultTarget })
    expect(mocks.diagWarnings).toEqual([
      ['logfire-browser: Web Vitals observer options are fixed by the first successful startup; ignoring changed options'],
    ])
  })

  it('does not register duplicate observers in one page lifecycle', async () => {
    await startWebVitals({ reportAllChanges: true, reportSoftNavs: true })
    await startWebVitals({ reportAllChanges: false, reportSoftNavs: false })

    for (const name of webVitalNames) {
      expect(mocks.registrations[name]).toHaveLength(1)
    }
    expect(getRegistration('LCP').options).toEqual({
      generateTarget: generateDefaultTarget,
      reportAllChanges: true,
      reportSoftNavs: true,
    })
    expect(mocks.diagWarnings).toEqual([
      ['logfire-browser: Web Vitals observer options are fixed by the first successful startup; ignoring changed options'],
    ])
  })

  it('retries after the first observer startup fails', async () => {
    mocks.registrationErrorMessage = 'observer startup failed'

    await expect(startWebVitals({ reportAllChanges: true })).rejects.toThrow('observer startup failed')
    await expect(startWebVitals({ reportAllChanges: false })).resolves.toBeDefined()

    for (const name of webVitalNames) {
      expect(mocks.registrations[name]).toHaveLength(1)
    }
    expect(getRegistration('LCP').options).toEqual({ generateTarget: generateDefaultTarget, reportAllChanges: false })
  })

  it('retries only missing observers after a partial startup failure', async () => {
    const failedMetricRecorder = createMetricRecorder()
    const retryMetricRecorder = createMetricRecorder()
    const metric = createMetric('LCP', {
      resourceLoadDelay: 10,
      resourceLoadDuration: 20,
      target: '#hero img',
      timeToFirstByte: 40,
    })
    mocks.registrationErrorName = 'INP'
    mocks.registrationErrorMessage = 'INP observer startup failed'

    await expect(startWebVitals({ metricRecorder: failedMetricRecorder, reportAllChanges: true })).rejects.toThrow(
      'INP observer startup failed'
    )
    report('LCP', metric)
    expect(failedMetricRecorder.shutdown).toHaveBeenCalledTimes(1)
    expect(failedMetricRecorder.record).not.toHaveBeenCalled()
    expect(mocks.spans).toHaveLength(0)

    await expect(startWebVitals({ metricRecorder: retryMetricRecorder, reportAllChanges: false })).resolves.toBeDefined()
    report('LCP', metric)

    for (const name of webVitalNames) {
      expect(mocks.registrations[name]).toHaveLength(1)
      expect(getRegistration(name).options).toEqual(
        name === 'INP'
          ? { generateTarget: generateDefaultTarget, includeProcessedEventEntries: false, reportAllChanges: true }
          : { generateTarget: generateDefaultTarget, reportAllChanges: true }
      )
    }
    expect(retryMetricRecorder.record).toHaveBeenCalledWith(metric)
    expect(mocks.spans).toHaveLength(1)
    expect(mocks.diagWarnings).toEqual([
      ['logfire-browser: Web Vitals observer options are fixed by the first successful startup; ignoring changed options'],
    ])
  })

  it('records Web Vitals through the configured metric recorder', async () => {
    const metricRecorder = createMetricRecorder()
    const metric = createMetric('LCP', {
      resourceLoadDelay: 10,
      resourceLoadDuration: 20,
      target: '#hero img',
      timeToFirstByte: 40,
    })

    const handle = await startWebVitals({ metricRecorder })

    report('LCP', metric)

    expect(metricRecorder.record).toHaveBeenCalledWith(metric)
    expect(mocks.spans).toHaveLength(1)
    expect(mocks.spans[0]?.attributes).toMatchObject({
      'web_vital.lcp.target': '#hero img',
      'web_vital.value': 123,
    })

    await handle.shutdown()
    expect(metricRecorder.shutdown).toHaveBeenCalledTimes(1)
  })

  it('drops a metric whose navigation started before the current owner', async () => {
    const metricRecorder = createMetricRecorder()
    const lcp = createMetric('LCP', { resourceLoadDelay: 10, resourceLoadDuration: 20, target: '#hero img', timeToFirstByte: 40 })
    await startWebVitals({ metricRecorder, owner: { active: true, since: 500 } })

    report('LCP', { ...lcp, navigationStartTime: 0 })
    report('LCP', { ...lcp, navigationStartTime: 499 })
    expect(metricRecorder.record).not.toHaveBeenCalled()
    expect(mocks.spans).toEqual([])

    report('LCP', { ...lcp, navigationStartTime: 500 })
    expect(metricRecorder.record).toHaveBeenCalledTimes(1)
    expect(mocks.spans).toHaveLength(1)
  })

  it('keeps a metric from before a change of the metric account out of the recorder only', async () => {
    const metricRecorder = createMetricRecorder()
    const lcp = createMetric('LCP', { resourceLoadDelay: 10, resourceLoadDuration: 20, target: '#hero img', timeToFirstByte: 40 })
    await startWebVitals({ metricRecorder, owner: { active: true, metricsSince: 500, since: 0 } })

    report('LCP', { ...lcp, navigationStartTime: 0 })
    expect(metricRecorder.record).not.toHaveBeenCalled()
    expect(mocks.spans).toHaveLength(1)

    report('LCP', { ...lcp, navigationStartTime: 500 })
    expect(metricRecorder.record).toHaveBeenCalledTimes(1)
    expect(mocks.spans).toHaveLength(2)
  })

  it('does not take over reporting when its owner shut down before this module loaded', async () => {
    const metricRecorder = createMetricRecorder()
    await startWebVitals({ metricRecorder, owner: { active: false, since: 0 } }, createTracer('closed'))

    expect(metricRecorder.shutdown).toHaveBeenCalledTimes(1)
    expect(mocks.registrations.LCP).toHaveLength(0)
  })

  it('uses the latest metric recorder when duplicate startup is requested', async () => {
    const firstMetricRecorder = createMetricRecorder()
    const secondMetricRecorder = createMetricRecorder()
    const metric = createMetric('FCP', { firstByteToFCP: 85, loadState: 'dom-interactive', timeToFirstByte: 42 })

    await startWebVitals({ metricRecorder: firstMetricRecorder }, createTracer('first-tracer'))
    await startWebVitals({ metricRecorder: secondMetricRecorder }, createTracer('second-tracer'))
    report('FCP', metric)

    for (const name of webVitalNames) {
      expect(mocks.registrations[name]).toHaveLength(1)
    }
    expect(firstMetricRecorder.record).not.toHaveBeenCalled()
    expect(secondMetricRecorder.record).toHaveBeenCalledWith(metric)
    expect(mocks.tracerNames).toEqual(['second-tracer'])
  })

  it('labels metrics from the effective soft-navigation observer after a changed startup request', async () => {
    const firstMetricRecorder = createMetricRecorder()
    const secondMetricRecorder = createMetricRecorder()
    const metric = {
      ...createMetric('FCP', { firstByteToFCP: 85, loadState: 'complete', timeToFirstByte: 0 }),
      navigationType: 'soft-navigation',
    }

    await startWebVitals({ metricRecorder: firstMetricRecorder, reportSoftNavs: true })
    await startWebVitals({ metricRecorder: secondMetricRecorder, reportSoftNavs: false })
    report('FCP', metric)

    expect(firstMetricRecorder.record).not.toHaveBeenCalled()
    expect(secondMetricRecorder.record).toHaveBeenCalledWith(metric, {
      'web_vital.navigation_type': 'soft-navigation',
    })
  })

  it('does not report the placeholder TTFB of a soft navigation', async () => {
    const metricRecorder = createMetricRecorder()

    await startWebVitals({ metricRecorder, reportSoftNavs: true })
    report('TTFB', {
      ...createMetric('TTFB', { waitingDuration: 0 }),
      navigationType: 'soft-navigation',
      value: 0,
    })

    expect(mocks.spans).toEqual([])
    expect(metricRecorder.record).not.toHaveBeenCalled()
  })

  it('reports a document TTFB of 0 and the FCP of a soft navigation', async () => {
    const metricRecorder = createMetricRecorder()
    const ttfb = { ...createMetric('TTFB', { waitingDuration: 0 }), navigationType: 'prerender', value: 0 }
    const fcp = {
      ...createMetric('FCP', { firstByteToFCP: 85, loadState: 'complete', timeToFirstByte: 0 }),
      navigationType: 'soft-navigation',
      value: 85,
    }

    await startWebVitals({ metricRecorder, reportSoftNavs: true })
    report('TTFB', ttfb)
    report('FCP', fcp)

    expect(mocks.spans.map((span) => [span.name, span.attributes['web_vital.value']])).toEqual([
      ['web_vital.ttfb', 0],
      ['web_vital.fcp', 85],
    ])
    expect(metricRecorder.record.mock.calls).toEqual([
      [ttfb, { 'web_vital.navigation_type': 'prerender' }],
      [fcp, { 'web_vital.navigation_type': 'soft-navigation' }],
    ])
  })

  it('does not report the placeholder TTFB of a back/forward cache restore', async () => {
    const metricRecorder = createMetricRecorder()

    await startWebVitals({ metricRecorder })
    report('TTFB', {
      ...createMetric('TTFB', {
        cacheDuration: 0,
        connectionDuration: 0,
        dnsDuration: 0,
        requestDuration: 0,
        waitingDuration: 0,
      }),
      entries: [],
      navigationType: 'back-forward-cache',
      value: 0,
    })

    expect(mocks.spans).toEqual([])
    expect(metricRecorder.record).not.toHaveBeenCalled()
  })

  it('reports the TTFB of a history navigation and the FCP and LCP of a back/forward cache restore', async () => {
    const metricRecorder = createMetricRecorder()
    const ttfb = { ...createMetric('TTFB', { waitingDuration: 3 }), navigationType: 'back-forward', value: 240 }
    const fcp = {
      ...createMetric('FCP', { firstByteToFCP: 31, loadState: 'complete', timeToFirstByte: 0 }),
      entries: [],
      navigationType: 'back-forward-cache',
      value: 31,
    }
    const lcp = {
      ...createMetric('LCP', { elementRenderDelay: 31, resourceLoadDelay: 0, resourceLoadDuration: 0, timeToFirstByte: 0 }),
      entries: [],
      navigationType: 'back-forward-cache',
      value: 31,
    }

    await startWebVitals({ metricRecorder })
    report('TTFB', ttfb)
    report('FCP', fcp)
    report('LCP', lcp)

    expect(
      mocks.spans.map((span) => [span.name, span.attributes['web_vital.navigation_type'], span.attributes['web_vital.value']])
    ).toEqual([
      ['web_vital.ttfb', 'back-forward', 240],
      ['web_vital.fcp', 'back-forward-cache', 31],
      ['web_vital.lcp', 'back-forward-cache', 31],
    ])
    expect(metricRecorder.record.mock.calls).toEqual([[ttfb], [fcp], [lcp]])
  })

  it.each(['soft-navigation', 'back-forward-cache'] as const)(
    'omits the placeholder time to first byte from the FCP and LCP of a %s',
    async (navigationType) => {
      const metricRecorder = createMetricRecorder()
      const fcp = {
        ...createMetric('FCP', { firstByteToFCP: 31, loadState: 'complete', timeToFirstByte: 0 }),
        navigationType,
        value: 31,
      }
      const lcp = {
        ...createMetric('LCP', { elementRenderDelay: 21, resourceLoadDelay: 4, resourceLoadDuration: 6, timeToFirstByte: 0 }),
        navigationType,
        value: 31,
      }

      await startWebVitals({ metricRecorder })
      report('FCP', fcp)
      report('LCP', lcp)

      const subparts = mocks.spans.map((span) =>
        Object.fromEntries(Object.entries(span.attributes).filter(([key]) => key.startsWith(`${span.name}.`)))
      )
      expect(subparts).toEqual([
        { 'web_vital.fcp.first_byte_to_fcp': 31, 'web_vital.fcp.load_state': 'complete' },
        {
          'web_vital.lcp.element_render_delay': 21,
          'web_vital.lcp.resource_load_delay': 4,
          'web_vital.lcp.resource_load_duration': 6,
        },
      ])
      // The histogram recorder receives the metric as web-vitals reported it.
      expect(metricRecorder.record.mock.calls.map(([metric]) => (metric as { attribution: unknown }).attribution)).toEqual([
        { firstByteToFCP: 31, loadState: 'complete', timeToFirstByte: 0 },
        { elementRenderDelay: 21, resourceLoadDelay: 4, resourceLoadDuration: 6, timeToFirstByte: 0 },
      ])
    }
  )

  it.each(['navigate', 'prerender', 'back-forward'] as const)(
    'keeps a time to first byte of 0 on the FCP and LCP of a %s document',
    async (navigationType) => {
      await startWebVitals()
      report('FCP', {
        ...createMetric('FCP', { firstByteToFCP: 85, loadState: 'complete', timeToFirstByte: 0 }),
        navigationType,
        value: 85,
      })
      report('LCP', {
        ...createMetric('LCP', { elementRenderDelay: 85, resourceLoadDelay: 0, resourceLoadDuration: 0, timeToFirstByte: 0 }),
        navigationType,
        value: 85,
      })

      expect(mocks.spans.map((span) => span.attributes[`${span.name}.time_to_first_byte`])).toEqual([0, 0])
    }
  )

  it('attaches a metric recorder after Web Vitals already started without metrics', async () => {
    const metricRecorder = createMetricRecorder()
    const beforeRecorder = createMetric('FCP', { firstByteToFCP: 85, loadState: 'dom-interactive', timeToFirstByte: 42 })
    const afterRecorder = createMetric('TTFB', { waitingDuration: 1 })

    await startWebVitals()
    report('FCP', beforeRecorder)

    await startWebVitals({ metricRecorder })
    report('TTFB', afterRecorder)

    for (const name of webVitalNames) {
      expect(mocks.registrations[name]).toHaveLength(1)
    }
    expect(metricRecorder.record).toHaveBeenCalledTimes(1)
    expect(metricRecorder.record).toHaveBeenCalledWith(afterRecorder)
  })

  it('does not let an older handle shutdown clear a newer metric recorder', async () => {
    const firstMetricRecorder = createMetricRecorder()
    const secondMetricRecorder = createMetricRecorder()
    const metric = createMetric('LCP', {
      resourceLoadDelay: 10,
      resourceLoadDuration: 20,
      target: '#hero img',
      timeToFirstByte: 40,
    })

    const firstHandle = await startWebVitals({ metricRecorder: firstMetricRecorder }, createTracer('first-tracer'))
    const secondHandle = await startWebVitals({ metricRecorder: secondMetricRecorder }, createTracer('second-tracer'))

    await firstHandle.shutdown()
    report('LCP', metric)

    expect(firstMetricRecorder.shutdown).toHaveBeenCalledTimes(1)
    expect(firstMetricRecorder.record).not.toHaveBeenCalled()
    expect(secondMetricRecorder.record).toHaveBeenCalledWith(metric)
    expect(mocks.tracerNames).toEqual(['second-tracer'])

    await secondHandle.shutdown()
    report('LCP', metric)

    expect(secondMetricRecorder.shutdown).toHaveBeenCalledTimes(1)
    expect(secondMetricRecorder.record).toHaveBeenCalledTimes(1)
    expect(mocks.spans).toHaveLength(1)
    expect(mocks.diagErrors).toEqual([])
  })

  it('creates a span with base attributes for each report', async () => {
    await startWebVitals()

    report('FCP', createMetric('FCP', { firstByteToFCP: 85, loadState: 'dom-interactive', timeToFirstByte: 42 }))

    expect(mocks.tracerNames).toEqual(['logfire-web-vitals'])
    expect(mocks.spans).toHaveLength(1)
    expect(mocks.spans[0]?.name).toBe('web_vital.fcp')
    expect(mocks.spans[0]?.endCalls).toBe(1)
    expect(mocks.spans[0]?.attributes).toMatchObject({
      'logfire.span_type': 'log',
      'web_vital.delta': 12,
      'web_vital.id': 'fcp-1',
      'web_vital.name': 'FCP',
      'web_vital.navigation_id': 1,
      'web_vital.navigation_type': 'navigate',
      'web_vital.rating': 'good',
      'web_vital.value': 123,
    })
  })

  it('uses navigation-time URL context and omits an unobserved soft-navigation route', async () => {
    setLocation('https://example.com/settings')
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => '/settings',
      storage: null,
    })
    await startWebVitals({ sessionManager })

    report('FCP', {
      ...createMetric('FCP', { firstByteToFCP: 85, loadState: 'complete', timeToFirstByte: 42 }),
      navigationId: 42,
      navigationInteractionId: 84,
      navigationStartTime: 1234,
      navigationType: 'soft-navigation',
      navigationURL: 'https://example.com/products/123?token=secret#details',
    })

    expect(mocks.spans[0]?.attributes).toMatchObject({
      'logfire.page.url.full': 'https://example.com/products/123',
      'logfire.page.url.path': '/products/123',
      'web_vital.navigation_id': 42,
      'web_vital.navigation_interaction_id': 84,
      'web_vital.navigation_start_time': 1234,
      'web_vital.navigation_type': 'soft-navigation',
    })
    expect(mocks.spans[0]?.attributes).not.toHaveProperty('logfire.page.route')
  })

  it('does not combine an unobserved document navigation URL with a callback-time route', async () => {
    setLocation('https://example.com/settings')
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => '/settings',
      storage: null,
    })
    await startWebVitals({ sessionManager })

    report('FCP', {
      ...createMetric('FCP', { firstByteToFCP: 85, loadState: 'complete', timeToFirstByte: 42 }),
      navigationURL: 'https://example.com/home?token=secret#details',
    })

    expect(mocks.spans[0]?.attributes).toMatchObject({
      'logfire.page.url.full': 'https://example.com/home',
      'logfire.page.url.path': '/home',
    })
    expect(mocks.spans[0]?.attributes).not.toHaveProperty('logfire.page.route')
  })

  it('uses the route observed for a document navigation after a later navigation', async () => {
    let route = '/products/:id'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      storage: null,
    })
    sessionManager.getRouteName(new URL('https://example.com/products/123#details'))
    route = '/settings'
    setLocation('https://example.com/settings')
    await startWebVitals({ sessionManager })

    report('CLS', {
      ...createMetric('CLS', { largestShiftValue: 0.1, loadState: 'complete' }),
      navigationURL: 'https://example.com/products/123?token=secret#details',
    })

    expect(mocks.spans[0]?.attributes).toMatchObject({
      'logfire.page.route': '/products/:id',
      'logfire.page.url.path': '/products/123',
    })
  })

  it('uses the callback route when the document navigation URL is still current', async () => {
    setLocation('https://example.com/products/123')
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => '/products/:id',
      storage: null,
    })
    await startWebVitals({ sessionManager })

    report('LCP', {
      ...createMetric('LCP', { target: '#hero' }),
      navigationURL: 'https://example.com/products/123?utm_source=mail',
    })

    expect(mocks.spans[0]?.attributes).toMatchObject({ 'logfire.page.route': '/products/:id' })
  })

  it('uses the route observed for a soft navigation', async () => {
    let route = '/products/:id'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      storage: null,
    })
    sessionManager.getRouteName(new URL('https://example.com/products/123'))
    route = '/settings'
    setLocation('https://example.com/settings')
    await startWebVitals({ sessionManager })

    report('INP', {
      ...createMetric('INP', { interactionTarget: '#buy' }),
      navigationType: 'soft-navigation',
      navigationURL: 'https://example.com/products/123',
    })

    expect(mocks.spans[0]?.attributes).toMatchObject({ 'logfire.page.route': '/products/:id' })
  })

  it('keeps hash-router routes apart', async () => {
    let route = '/projects/:id'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      storage: null,
    })
    sessionManager.getRouteName(new URL('https://example.com/#/projects/1'))
    route = '/settings'
    sessionManager.getRouteName(new URL('https://example.com/#/settings'))
    setLocation('https://example.com/#/settings')
    await startWebVitals({ sessionManager })

    report('LCP', {
      ...createMetric('LCP', { target: '#hero' }),
      navigationURL: 'https://example.com/#/projects/1',
    })

    expect(mocks.spans[0]?.attributes).toMatchObject({ 'logfire.page.route': '/projects/:id' })
  })

  it('keeps the document route but forgets soft-navigation pages beyond the latest 50', async () => {
    let now = 0
    let route = '/first'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      performanceNow: () => now,
      storage: null,
    })
    sessionManager.getRouteName(new URL('https://example.com/first'))
    route = '/items/:id'
    for (let index = 0; index <= 50; index++) {
      now = (index + 1) * 100
      sessionManager.getRouteName(new URL(`https://example.com/items/${String(index)}`))
    }
    setLocation('https://example.com/items/50')
    await startWebVitals({ reportSoftNavs: true, sessionManager })

    const cls = createMetric('CLS', { largestShiftValue: 0.1, loadState: 'complete' })
    report('CLS', { ...cls, navigationURL: 'https://example.com/first' })
    report('CLS', { ...cls, navigationStartTime: 90, navigationType: 'soft-navigation', navigationURL: 'https://example.com/items/0' })
    report('CLS', { ...cls, navigationStartTime: 5_090, navigationType: 'soft-navigation', navigationURL: 'https://example.com/items/50' })

    expect(mocks.spans.map((span) => span.attributes['logfire.page.route'])).toEqual(['/first', undefined, '/items/:id'])
  })

  it('keeps the first route observed while the document URL was current', async () => {
    let route: string | undefined = undefined
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      storage: null,
    })
    sessionManager.getRouteName(new URL('https://example.com/projects/123'))
    route = '/projects/:id'
    sessionManager.getRouteName(new URL('https://example.com/projects/123'))
    route = '/projects/:id/settings-modal'
    sessionManager.getRouteName(new URL('https://example.com/projects/123'))
    setLocation('https://example.com/projects/123')
    await startWebVitals({ sessionManager })

    for (const name of ['LCP', 'CLS', 'INP'] as const) {
      report(name, { ...createMetric(name, {}), navigationURL: 'https://example.com/projects/123' })
    }

    expect(mocks.spans.map((span) => span.attributes['logfire.page.route'])).toEqual(['/projects/:id', '/projects/:id', '/projects/:id'])
  })

  it('keeps the document route after a later visit to the same URL', async () => {
    let route = '/products/:id'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      storage: null,
    })
    sessionManager.getRouteName(new URL('https://example.com/products/123'))
    route = '/settings'
    sessionManager.getRouteName(new URL('https://example.com/settings'))
    route = '/products/:id/compare'
    sessionManager.getRouteName(new URL('https://example.com/products/123'))
    setLocation('https://example.com/products/123')
    await startWebVitals({ sessionManager })

    report('CLS', { ...createMetric('CLS', {}), navigationURL: 'https://example.com/products/123' })

    expect(mocks.spans[0]?.attributes['logfire.page.route']).toBe('/products/:id')
  })

  it('omits the document route when the document URL was first observed on a later visit', async () => {
    let route = '/products/:id/compare'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      performanceNow: () => 3_000,
      softNavigationStartTimes: () => [1_000, 2_000],
      storage: null,
    })
    sessionManager.getRouteName(new URL('https://example.com/products/123'))
    route = '/settings'
    setLocation('https://example.com/settings')
    await startWebVitals({ sessionManager })

    report('CLS', { ...createMetric('CLS', {}), navigationURL: 'https://example.com/products/123' })

    expect(mocks.spans[0]?.attributes).not.toHaveProperty('logfire.page.route')
  })

  it('bounds a soft-navigation visit by the start of the next soft navigation', async () => {
    let now = 0
    let route = '/home'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      performanceNow: () => now,
      softNavigationStartTimes: () => [1_000, 2_000, 3_000],
      storage: null,
    })
    const navigate = (href: string, nextRoute: string, at: number): void => {
      now = at
      route = nextRoute
      sessionManager.getRouteName(new URL(href))
    }
    navigate('https://example.com/home', '/home', 0)
    navigate('https://example.com/login-redirect', '/login-redirect', 1_010)
    navigate('https://example.com/products/123', '/products/:id', 1_020)
    navigate('https://example.com/settings', '/settings', 2_500)
    navigate('https://example.com/products/123', '/products/:id/compare', 3_010)
    setLocation('https://example.com/products/123')
    await startWebVitals({ reportSoftNavs: true, sessionManager })

    const softNavigation = (navigationStartTime: number, navigationURL: string) => ({
      ...createMetric('INP', {}),
      navigationStartTime,
      navigationType: 'soft-navigation',
      navigationURL,
    })
    report('INP', softNavigation(1_000, 'https://example.com/products/123'))
    report('INP', softNavigation(2_000, 'https://example.com/account'))

    expect(mocks.spans.map((span) => span.attributes['logfire.page.route'])).toEqual(['/products/:id', undefined])
  })

  it('matches each soft-navigation visit to the same URL by its start time', async () => {
    let now = 0
    let route = '/home'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      performanceNow: () => now,
      storage: null,
    })
    const navigate = (href: string, nextRoute: string, at: number): void => {
      now = at
      route = nextRoute
      sessionManager.getRouteName(new URL(href))
    }
    navigate('https://example.com/home', '/home', 0)
    navigate('https://example.com/products/123', '/products/:id', 1_000)
    navigate('https://example.com/settings', '/settings', 2_000)
    navigate('https://example.com/products/123', '/products/:id/compare', 3_000)
    setLocation('https://example.com/products/123')
    await startWebVitals({ reportSoftNavs: true, sessionManager })

    const softNavigation = (navigationStartTime: number) => ({
      ...createMetric('INP', {}),
      navigationStartTime,
      navigationType: 'soft-navigation',
      navigationURL: 'https://example.com/products/123',
    })
    report('INP', softNavigation(990))
    report('INP', softNavigation(2_990))

    expect(mocks.spans.map((span) => span.attributes['logfire.page.route'])).toEqual(['/products/:id', '/products/:id/compare'])
  })

  it('omits document page context when a historical navigation URL cannot be sanitized', async () => {
    setLocation('https://example.com/settings')
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => '/settings',
      storage: null,
      urlAttributes: () => {
        throw new Error('URL resolver failed')
      },
    })
    await startWebVitals({ sessionManager })

    report('FCP', {
      ...createMetric('FCP', { firstByteToFCP: 85, loadState: 'complete', timeToFirstByte: 42 }),
      navigationURL: 'https://example.com/home',
    })

    const pageAttributes = Object.fromEntries(
      Object.entries(mocks.spans[0]?.attributes ?? {}).filter(([key]) => key.startsWith('logfire.page.'))
    )
    expect(pageAttributes).toEqual({})
  })

  it.each([
    {
      expected: {
        'logfire.page.route': '/settings',
        'logfire.page.url.full': 'https://example.com/settings',
        'logfire.page.url.path': '/settings',
      },
      navigationType: 'navigate',
      resolverThrows: false,
    },
    {
      expected: { 'logfire.page.route': '/settings' },
      navigationType: 'navigate',
      resolverThrows: true,
    },
    { expected: {}, navigationType: 'soft-navigation', resolverThrows: false },
    { expected: {}, navigationType: 'soft-navigation', resolverThrows: true },
  ] as const)(
    'contains page context for $navigationType with throwing resolver $resolverThrows',
    async ({ expected, navigationType, resolverThrows }) => {
      setLocation('https://example.com/settings')
      const sessionManager = new BrowserSessionManager({
        getRouteName: () => '/settings',
        storage: null,
        ...(resolverThrows
          ? {
              urlAttributes: () => {
                throw new Error('URL resolver failed')
              },
            }
          : {}),
      })
      await startWebVitals({ sessionManager })

      report('FCP', {
        ...createMetric('FCP', { firstByteToFCP: 85, loadState: 'complete', timeToFirstByte: 42 }),
        navigationType,
        navigationURL: 'not a URL',
      })

      const pageAttributes = Object.fromEntries(
        Object.entries(mocks.spans[0]?.attributes ?? {}).filter(([key]) => key.startsWith('logfire.page.'))
      )
      expect(pageAttributes).toEqual(expected)
    }
  )

  it('reports an LCP painted after a route handoff on the painted route and its clock', async () => {
    setLocation('https://example.com/projects/1')
    const sessionManager = new BrowserSessionManager({ getRouteName: () => '/projects/:id', storage: null })
    const landing = { route: '/auth/callback', url: new URL('https://example.com/auth/callback?code=secret'), startedAt: 0 }
    const destination = { route: '/projects/:id', url: new URL('https://example.com/projects/1?tab=live'), startedAt: 1800 }
    await startWebVitals({
      sessionManager,
      routeHandoffs: {
        pageAt: (time) => (time >= destination.startedAt ? { index: 1, page: destination } : { index: 0, page: landing }),
        landingRoute: () => landing.route,
        routeAt: (index) => (index === 0 ? landing.route : destination.route),
        pageByIndex: (index) => (index === 0 ? landing : destination),
        pageThatAdded: () => 1,
        traversedAt: () => undefined,
        handoffCount: () => 1,
        stop: () => undefined,
      },
    })

    report('LCP', {
      ...createMetric('LCP', {
        elementRenderDelay: 3000,
        lcpEntry: { startTime: 5400 },
        resourceLoadDelay: 900,
        resourceLoadDuration: 300,
        target: 'component:live-view-row',
        timeToFirstByte: 1200,
      }),
      navigationURL: 'https://example.com/auth/callback?code=secret',
      rating: 'poor',
      value: 5400,
    })

    const attributes = mocks.spans[0]?.attributes
    expect(attributes).toMatchObject({
      'logfire.page.route': '/projects/:id',
      'logfire.page.url.full': 'https://example.com/projects/1',
      'logfire.page.url.path': '/projects/1',
      'web_vital.lcp.clock': 'route',
      'web_vital.lcp.document_value': 5400,
      'web_vital.lcp.element_render_delay': 3000,
      'web_vital.lcp.handed_off': true,
      'web_vital.lcp.landing_route': '/auth/callback',
      'web_vital.lcp.page_index': 1,
      'web_vital.lcp.resource_load_delay': 300,
      'web_vital.lcp.resource_load_duration': 300,
      'web_vital.rating': 'needs-improvement',
      'web_vital.value': 3600,
    })
    expect(attributes).not.toHaveProperty('web_vital.delta')
    expect(attributes).not.toHaveProperty('web_vital.lcp.time_to_first_byte')
  })

  it('maps LCP attribution from target and emits the compatibility element alias', async () => {
    await startWebVitals()

    report(
      'LCP',
      createMetric('LCP', {
        element: 'old-platform-field',
        elementRenderDelay: 30,
        lcpEntry: { entryType: 'largest-contentful-paint' },
        resourceLoadDelay: 10,
        resourceLoadDuration: 20,
        target: '#hero img',
        timeToFirstByte: 40,
        url: 'https://cdn.example.com/hero.png',
      })
    )

    expect(mocks.spans[0]?.attributes).toMatchObject({
      'web_vital.lcp.element': '#hero img',
      'web_vital.lcp.element_render_delay': 30,
      'web_vital.lcp.resource_load_delay': 10,
      'web_vital.lcp.resource_load_duration': 20,
      'web_vital.lcp.target': '#hero img',
      'web_vital.lcp.time_to_first_byte': 40,
      'web_vital.lcp.url': 'https://cdn.example.com/hero.png',
    })
    expect(Object.values(mocks.spans[0]?.attributes ?? {}).every((value) => ['boolean', 'number', 'string'].includes(typeof value))).toBe(
      true
    )
  })

  it('reports the selector that a component target carries in a separate attribute', async () => {
    await startWebVitals()

    report('LCP', createMetric('LCP', { target: 'component:Hero\n#:r1:>img' }))
    report('INP', createMetric('INP', { interactionTarget: 'component:Form\nbutton.submit' }))
    report('CLS', createMetric('CLS', { largestShiftTarget: 'component:Banner\ndiv.banner' }))

    expect(mocks.spans[0]?.attributes).toMatchObject({
      'web_vital.lcp.element': 'component:Hero',
      'web_vital.lcp.target': 'component:Hero',
      'web_vital.lcp.target_selector': '#:r1:>img',
    })
    expect(mocks.spans[1]?.attributes).toMatchObject({
      'web_vital.inp.target': 'component:Form',
      'web_vital.inp.target_selector': 'button.submit',
    })
    expect(mocks.spans[2]?.attributes).toMatchObject({
      'web_vital.cls.largest_shift_target': 'component:Banner',
      'web_vital.cls.largest_shift_target_selector': 'div.banner',
    })
  })

  it('reports no selector attribute for a target that is not a component name', async () => {
    await startWebVitals()

    report('LCP', createMetric('LCP', { target: '#hero img' }))
    report('INP', createMetric('INP', { interactionTarget: 'custom\ntarget' }))

    expect(mocks.spans[0]?.attributes).not.toHaveProperty('web_vital.lcp.target_selector')
    expect(mocks.spans[1]?.attributes).toMatchObject({ 'web_vital.inp.target': 'custom\ntarget' })
    expect(mocks.spans[1]?.attributes).not.toHaveProperty('web_vital.inp.target_selector')
  })

  it('keeps a target from a custom generateTarget as it is', async () => {
    await startWebVitals({ generateTarget: () => 'component:Card\nprimary' })

    report('LCP', createMetric('LCP', { target: 'component:Card\nprimary' }))

    expect(mocks.spans[0]?.attributes).toMatchObject({
      'web_vital.lcp.element': 'component:Card\nprimary',
      'web_vital.lcp.target': 'component:Card\nprimary',
    })
    expect(mocks.spans[0]?.attributes).not.toHaveProperty('web_vital.lcp.target_selector')
  })

  it('maps INP, CLS, FCP, and TTFB attribution primitives', async () => {
    await startWebVitals()

    report(
      'INP',
      createMetric('INP', {
        inputDelay: 3,
        interactionTarget: 'button.submit',
        interactionTime: 100,
        interactionType: 'pointer',
        loadState: 'complete',
        presentationDelay: 5,
        processedEventEntries: [{ entryType: 'event' }],
        processingDuration: 4,
      })
    )
    report(
      'CLS',
      createMetric('CLS', {
        largestShiftEntry: { entryType: 'layout-shift' },
        largestShiftTarget: 'main article',
        largestShiftTime: 200,
        largestShiftValue: 0.12,
        loadState: 'complete',
      })
    )
    report('FCP', createMetric('FCP', { firstByteToFCP: 85, loadState: 'dom-interactive', timeToFirstByte: 42 }))
    report(
      'TTFB',
      createMetric('TTFB', {
        cacheDuration: 2,
        connectionDuration: 4,
        dnsDuration: 3,
        navigationEntry: { entryType: 'navigation' },
        requestDuration: 5,
        waitingDuration: 1,
      })
    )

    expect(mocks.spans[0]?.attributes).toMatchObject({
      'web_vital.inp.input_delay': 3,
      'web_vital.inp.interaction_time': 100,
      'web_vital.inp.interaction_type': 'pointer',
      'web_vital.inp.load_state': 'complete',
      'web_vital.inp.presentation_delay': 5,
      'web_vital.inp.processing_duration': 4,
      'web_vital.inp.target': 'button.submit',
    })
    expect(mocks.spans[1]?.attributes).toMatchObject({
      'web_vital.cls.largest_shift_target': 'main article',
      'web_vital.cls.largest_shift_time': 200,
      'web_vital.cls.largest_shift_value': 0.12,
      'web_vital.cls.load_state': 'complete',
    })
    expect(mocks.spans[2]?.attributes).toMatchObject({
      'web_vital.fcp.first_byte_to_fcp': 85,
      'web_vital.fcp.load_state': 'dom-interactive',
      'web_vital.fcp.time_to_first_byte': 42,
    })
    expect(mocks.spans[3]?.attributes).toMatchObject({
      'web_vital.ttfb.cache_duration': 2,
      'web_vital.ttfb.connection_duration': 4,
      'web_vital.ttfb.dns_duration': 3,
      'web_vital.ttfb.request_duration': 5,
      'web_vital.ttfb.waiting_duration': 1,
    })
    for (const span of mocks.spans) {
      expect(Object.values(span.attributes).every((value) => ['boolean', 'number', 'string'].includes(typeof value))).toBe(true)
    }
  })

  it('maps the normalized INP culprit script only when attribution provides one', async () => {
    const metricRecorder = createMetricRecorder()
    await startWebVitals({ metricRecorder })
    const functionName = 'f'.repeat(201)

    const attributedMetric = createMetric('INP', {
      inputDelay: 3,
      interactionTarget: 'button.submit',
      interactionTime: 100,
      interactionType: 'pointer',
      loadState: 'complete',
      longestScript: {
        entry: {
          duration: 87,
          invoker: 'HTMLButtonElement.onclick',
          invokerType: 'event-listener',
          sourceFunctionName: functionName,
          sourceURL: 'https://cdn.example.com/app.js?user=secret#handler',
        },
        intersectingDuration: 45,
        subpart: 'processing-duration',
      },
      presentationDelay: 5,
      processingDuration: 4,
    })
    const unattributedMetric = createMetric('INP', {
      inputDelay: 1,
      interactionTarget: 'input',
      interactionTime: 200,
      interactionType: 'keyboard',
      loadState: 'complete',
      presentationDelay: 2,
      processingDuration: 3,
    })

    report('INP', attributedMetric)
    report('INP', unattributedMetric)

    expect(mocks.spans[0]?.attributes).toMatchObject({
      'web_vital.inp.script.duration': 87,
      'web_vital.inp.script.function_name': 'f'.repeat(200),
      'web_vital.inp.script.invoker_type': 'event-listener',
      'web_vital.inp.script.source_url': 'https://cdn.example.com/app.js',
    })
    expect(Object.keys(mocks.spans[1]?.attributes ?? {}).some((key) => key.startsWith('web_vital.inp.script.'))).toBe(false)
    expect(metricRecorder.record).toHaveBeenNthCalledWith(1, attributedMetric)
    expect(metricRecorder.record).toHaveBeenNthCalledWith(2, unattributedMetric)
  })

  it.each([
    ['classic-script', 'https://cdn.example.com/app.js?token=secret#handler', 'classic-script'],
    ['module-script', 'https://cdn.example.com/module.js?token=secret#handler', 'module-script'],
    ['event-listener', 'BUTTON#client-123.onclick', 'event-listener'],
    ['event-listener', 'IMG[src="https://example.com/image?token=secret#part"].onload', 'event-listener'],
    ['unknown', 'https://example.com/?token=secret', undefined],
    [undefined, 'https://example.com/?token=secret', undefined],
  ])('exports only the validated INP invoker type for %s (%s)', async (invokerType, invoker, expected) => {
    await startWebVitals()

    report('INP', createMetric('INP', { longestScript: { entry: { duration: 87, invoker, invokerType } } }))

    const attributes = mocks.spans[0]?.attributes
    expect(attributes?.['web_vital.inp.script.duration']).toBe(87)
    expect(attributes?.['web_vital.inp.script.invoker_type']).toBe(expected)
    expect(attributes).not.toHaveProperty(['web_vital.inp.script.invoker'])
  })

  it('skips undefined attribution values', async () => {
    await startWebVitals()

    report(
      'LCP',
      createMetric('LCP', {
        elementRenderDelay: undefined,
        resourceLoadDelay: 10,
        resourceLoadDuration: 20,
        target: undefined,
        timeToFirstByte: 40,
        url: undefined,
      })
    )

    expect(mocks.spans[0]?.attributes).not.toHaveProperty('web_vital.lcp.element')
    expect(mocks.spans[0]?.attributes).not.toHaveProperty('web_vital.lcp.element_render_delay')
    expect(mocks.spans[0]?.attributes).not.toHaveProperty('web_vital.lcp.target')
    expect(mocks.spans[0]?.attributes).not.toHaveProperty('web_vital.lcp.url')
  })

  it('reports callback errors through diagnostics', async () => {
    mocks.startSpanErrorMessage = 'cannot start span'
    await startWebVitals()

    expect(() => {
      report('TTFB', createMetric('TTFB', { waitingDuration: 1 }))
    }).not.toThrow()

    expect(mocks.diagErrors).toHaveLength(1)
    expect(mocks.diagErrors[0]?.[0]).toBe('logfire-browser: failed to report Web Vital')
    expect(mocks.diagErrors[0]?.[1]).toBeInstanceOf(Error)
    expect((mocks.diagErrors[0]?.[1] as Error | undefined)?.message).toBe('cannot start span')
  })

  it('reports metric recorder errors through diagnostics without affecting spans', async () => {
    const metricRecorder = {
      record: vi.fn<(metric: unknown) => void>(() => {
        throw new Error('metric recorder failed')
      }),
      shutdown: vi.fn<() => void>(),
    }
    await startWebVitals({ metricRecorder })

    expect(() => {
      report('TTFB', createMetric('TTFB', { waitingDuration: 1 }))
    }).not.toThrow()

    expect(mocks.spans).toHaveLength(1)
    expect(mocks.diagErrors).toHaveLength(1)
    expect(mocks.diagErrors[0]?.[0]).toBe('logfire-browser: failed to report Web Vital metric')
    expect((mocks.diagErrors[0]?.[1] as Error | undefined)?.message).toBe('metric recorder failed')
  })
})

describe('navigated page observation', () => {
  let navigation: EventTarget
  let now: number
  let route: string
  let softNavigationStartTimes: number[]
  let sessionManager: BrowserSessionManager

  beforeEach(() => {
    vi.useFakeTimers()
    navigation = new EventTarget()
    Object.defineProperty(globalThis, 'navigation', { configurable: true, value: navigation })
    now = 0
    route = '/home'
    softNavigationStartTimes = []
    sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      performanceNow: () => now,
      softNavigationStartTimes: () => softNavigationStartTimes,
      storage: null,
    })
    setLocation('https://example.com/')
    sessionManager.getRouteName(new URL('https://example.com/'))
  })

  afterEach(() => {
    vi.useRealTimers()
    Reflect.deleteProperty(globalThis, 'navigation')
    if (originalLocationDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'location')
    } else {
      Object.defineProperty(globalThis, 'location', originalLocationDescriptor)
    }
  })

  function changeUrl(href: string, at: number): void {
    now = at
    setLocation(href)
    navigation.dispatchEvent(new Event('currententrychange'))
  }

  it('observes the route that the application sets after changing the URL', () => {
    const remove = observeNavigatedPages(sessionManager)
    softNavigationStartTimes = [100]
    changeUrl('https://example.com/products/123', 110)
    route = '/products/:id'
    vi.advanceTimersByTime(0)
    softNavigationStartTimes = [100, 200]
    route = '/settings'
    changeUrl('https://example.com/settings', 210)
    vi.advanceTimersByTime(0)
    remove()

    expect(sessionManager.getNavigationRouteName(new URL('https://example.com/products/123'), 100)).toBe('/products/:id')
    expect(sessionManager.getNavigationRouteName(new URL('https://example.com/settings'), 200)).toBe('/settings')
  })

  it('observes only the URL the application settles on', () => {
    const remove = observeNavigatedPages(sessionManager)
    softNavigationStartTimes = [100]
    changeUrl('https://example.com/login', 110)
    changeUrl('https://example.com/products/123', 120)
    route = '/products/:id'
    vi.advanceTimersByTime(0)
    remove()

    expect(sessionManager.getNavigationRouteName(new URL('https://example.com/login'), 100)).toBeUndefined()
    expect(sessionManager.getNavigationRouteName(new URL('https://example.com/products/123'), 100)).toBe('/products/:id')
  })

  it('stops observing and cancels a pending observation when removed', () => {
    const remove = observeNavigatedPages(sessionManager)
    softNavigationStartTimes = [100]
    route = '/products/:id'
    changeUrl('https://example.com/products/123', 110)
    remove()
    vi.advanceTimersByTime(0)
    changeUrl('https://example.com/products/123', 120)
    vi.advanceTimersByTime(0)

    expect(sessionManager.getNavigationRouteName(new URL('https://example.com/products/123'), 100)).toBeUndefined()
  })

  it('does nothing without the Navigation API', () => {
    Reflect.deleteProperty(globalThis, 'navigation')
    const remove = observeNavigatedPages(sessionManager)

    expect(vi.getTimerCount()).toBe(0)
    expect(remove).not.toThrow()
  })
})
