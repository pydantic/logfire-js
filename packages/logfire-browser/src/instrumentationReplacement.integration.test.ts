/** @vitest-environment jsdom */
import { FetchInstrumentation } from '@opentelemetry/instrumentation-fetch'
import { UserInteractionInstrumentation } from '@opentelemetry/instrumentation-user-interaction'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-web'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

import { configure, forceFlush } from './index'
import type { BrowserConfigureHandle, LogfireConfigOptions } from './index'

// The test environment has no server to send to.
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    export(_spans: unknown, resultCallback: (result: { code: number }) => void): void {
      resultCallback({ code: 0 })
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

const originalFetch = globalThis.fetch
let cleanup: BrowserConfigureHandle | undefined
let started: ReadableSpan[] = []
let ended: ReadableSpan[] = []

beforeEach(() => {
  started = []
  ended = []
  globalThis.fetch = vi.fn<typeof fetch>(async () => Promise.resolve(new Response('{}')))
})

afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  globalThis.fetch = originalFetch
  document.body.replaceChildren()
})

function start(options: Partial<LogfireConfigOptions>): void {
  cleanup = configure({
    autoInstrumentations: true,
    captureGlobalErrors: false,
    spanProcessors: [
      {
        forceFlush: async () => Promise.resolve(),
        onEnd: (span) => {
          ended.push(span)
        },
        onStart: (span) => {
          started.push(span)
        },
        shutdown: async () => Promise.resolve(),
      },
    ],
    traceUrl: '/client-traces',
    ...options,
  })
}

function requests(): unknown[] {
  return started.map(({ attributes }) => attributes['http.url'] ?? attributes['url.full']).filter((url) => String(url).includes('/api/'))
}

const createFetch = () => new FetchInstrumentation({ ignoreUrls: [/\/api\/private/u] })

it.each<[string, () => NonNullable<LogfireConfigOptions['instrumentations']>]>([
  ['an instance', () => [createFetch()]],
  ['a factory', () => [createFetch]],
  ['a group', () => [[createFetch()]]],
])('records requests once, by the rules of the fetch instrumentation in %s', async (_, instrumentations) => {
  start({ instrumentations: instrumentations() })

  await fetch('https://shop.example/api/private')
  await fetch('https://shop.example/api/orders')

  expect(requests()).toEqual(['https://shop.example/api/orders'])
})

it('keeps the other automatic instrumentations', async () => {
  start({ instrumentations: [createFetch()] })
  const button = document.body.appendChild(document.createElement('button'))
  button.addEventListener('click', () => undefined)

  button.click()
  await forceFlush()

  expect(ended.filter(({ attributes }) => attributes['event_type'] === 'click')).toHaveLength(1)
})

it('records clicks once, by the rules of the user interaction instrumentation in instrumentations', async () => {
  start({ instrumentations: [new UserInteractionInstrumentation({ shouldPreventSpanCreation: () => true })] })
  const button = document.body.appendChild(document.createElement('button'))
  button.addEventListener('click', () => undefined)

  button.click()
  await forceFlush()

  // The upstream instrumentation starts a span that it leaves out, and does not end it.
  expect(ended.filter(({ attributes }) => attributes['event_type'] === 'click')).toEqual([])
})

it('keeps the automatic instrumentation when the group with the configured one fails to start', async () => {
  const failing = new FetchInstrumentation()
  failing.setTracerProvider = () => {
    throw new Error('cannot start')
  }
  start({ instrumentations: [[createFetch(), failing]] })

  await fetch('https://shop.example/api/orders')

  expect(requests()).toEqual(['https://shop.example/api/orders'])
})
