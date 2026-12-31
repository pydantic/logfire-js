/** @vitest-environment jsdom */
import type { ReadableSpan } from '@opentelemetry/sdk-trace-web'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { configure, info, startSpan } from './index'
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

let cleanup: BrowserConfigureHandle | undefined
const started: ReadableSpan[] = []

type SessionOptions = Exclude<NonNullable<NonNullable<LogfireConfigOptions['rum']>['session']>, boolean>

afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  started.length = 0
  sessionStorage.clear()
})

function start(session: SessionOptions): void {
  cleanup = configure({
    captureGlobalErrors: false,
    rum: { session },
    spanProcessors: [
      {
        forceFlush: async () => Promise.resolve(),
        onEnd: () => undefined,
        onStart: (span) => {
          started.push(span)
        },
        shutdown: async () => Promise.resolve(),
      },
    ],
    traceUrl: '/client-traces',
  })
}

async function nextTask(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

const STOP_AFTER = 20_000

it.each(['getRouteName', 'getUser', 'urlAttributes'] as const)('lets the page go on when %s logs from a promise', async (name) => {
  let calls = 0
  const logLater = () => {
    calls += 1
    if (calls < STOP_AFTER) {
      queueMicrotask(() => {
        info('from the callback')
      })
    }
    return undefined
  }
  start({ [name]: logLater })

  info('action')
  await nextTask()

  expect(calls).toBeLessThan(STOP_AFTER)
})

it('gives every span of one long task the values of the callbacks', async () => {
  start({
    getRouteName: () => '/orders/{id}',
    getUser: () => ({ id: 'user-1' }),
    urlAttributes: () => ({ full: 'https://shop.example/orders' }),
  })

  for (let index = 0; index < 5_000; index += 1) {
    startSpan('step').end()
    // eslint-disable-next-line no-await-in-loop -- the spans are in one task and in different microtasks
    await Promise.resolve()
  }

  const values = started.map(({ attributes }) =>
    [attributes['logfire.page.route'], attributes['user.id'], attributes['logfire.page.url.full']].join(' ')
  )
  expect(values).toHaveLength(5_000)
  expect(new Set(values)).toEqual(new Set(['/orders/{id} user-1 https://shop.example/orders']))
})
