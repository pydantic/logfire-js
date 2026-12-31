/**
 * @vitest-environment jsdom
 */
import { trace } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-web'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

import { configureFrontend, span as logfireSpan } from './index'
import type { FrontendConfigOptions } from './index'

const exported = vi.hoisted((): { attributes: Record<string, unknown>; name: string }[] => [])

vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    export(spans: ReadableSpan[], resultCallback: (result: { code: number }) => void): void {
      exported.push(...spans.map(({ attributes, name }) => ({ attributes: { ...attributes }, name })))
      resultCallback({ code: 0 })
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

const redactShareToken = (url: URL) => {
  const path = url.pathname.replace(/^\/share\/[^/]+/u, '/share/-')
  return { full: `${url.origin}${path}`, path }
}

const navigationEntry = { fetchStart: 1, loadEventEnd: 9, name: `${location.origin}/share/abc123`, responseEnd: 4 }

let cleanup: (() => Promise<void>) | undefined

beforeEach(() => {
  exported.length = 0
  history.replaceState(null, '', '/share/abc123?view=full')
  document.body.replaceChildren()
  // jsdom has no navigation entry, and the document load instrumentation reports nothing without one.
  const getEntriesByType = performance.getEntriesByType.bind(performance)
  vi.spyOn(performance, 'getEntriesByType').mockImplementation((type) =>
    type === 'navigation' ? [navigationEntry as unknown as PerformanceNavigationTiming] : getEntriesByType(type)
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup?.()
  cleanup = undefined
  history.replaceState(null, '', '/')
})

function start(options: Partial<FrontendConfigOptions> = {}): void {
  cleanup = configureFrontend({
    autoInstrumentations: {
      '@opentelemetry/instrumentation-fetch': { enabled: false },
      '@opentelemetry/instrumentation-xml-http-request': { enabled: false },
    },
    baseUrl: 'https://example.test',
    rum: { session: { urlAttributes: redactShareToken }, webVitals: false },
    scrubbing: {},
    token: 'frontend-token',
    ...options,
  })
}

async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 5)
  })
}

async function finish() {
  await settle()
  await cleanup?.()
  cleanup = undefined
  return exported
}

function clickButton(onClick: () => void = () => undefined): void {
  const button = document.createElement('button')
  button.id = 'save'
  document.body.append(button)
  button.addEventListener('click', onClick)
  button.click()
}

it('applies the page URL callback to the page URL of click and document load spans', async () => {
  start()
  clickButton()

  const spans = await finish()
  const urls = spans
    .filter(({ name }) => ['click', 'documentLoad', 'documentFetch'].includes(name))
    .map((s) => [s.name, s.attributes['http.url']])
  expect(new Map(urls as [string, unknown][])).toEqual(
    new Map([
      ['documentFetch', `${location.origin}/share/-`],
      ['documentLoad', `${location.origin}/share/-`],
      ['click', `${location.origin}/share/-`],
    ])
  )
})

it('removes the page URL of click and document load spans when page URL attributes are off', async () => {
  start({ rum: { session: { urlAttributes: false }, webVitals: false } })
  clickButton()

  const spans = await finish()
  expect(spans.filter(({ name }) => name === 'click')).toHaveLength(1)
  expect(spans.filter(({ attributes }) => 'http.url' in attributes)).toEqual([])
})

it('keeps the name of an application span that is active when the history changes', async () => {
  start({ autoInstrumentations: true })
  clickButton(() => {
    logfireSpan('open project', {
      callback: () => {
        history.pushState(null, '', '/projects/7?invite=abc123#members')
      },
    })
    trace.getTracer('app').startActiveSpan('raw', (raw) => {
      history.pushState(null, '', '/projects/8?invite=abc123#members')
      raw.end()
    })
  })

  const names = (await finish()).map(({ name }) => name)
  expect(names).toContain('open project')
  expect(names).toContain('raw')
  expect(names.filter((name) => name.startsWith('Navigation'))).toEqual([])
})

it('builds the request message from the URL that the span exports', async () => {
  vi.stubGlobal('fetch', async () => Promise.resolve(new Response('ok')))
  try {
    start({
      autoInstrumentations: {
        '@opentelemetry/instrumentation-fetch': {
          requestHook: (requestSpan) => {
            requestSpan.setAttribute('http.url', 'https://api.example/shares/-')
          },
        },
      },
    })
    await fetch('https://api.example/shares/abc123')
    await new Promise((resolve) => {
      setTimeout(resolve, 350)
    })
  } finally {
    vi.unstubAllGlobals()
  }
  const request = (await finish()).find(({ name }) => name === 'HTTP GET')
  expect(request?.attributes['http.url']).toBe('https://api.example/shares/-')
  expect(request?.attributes['logfire.msg']).toBe('HTTP GET /shares/-')
})
