/** @vitest-environment jsdom */
import type { ReadableSpan } from '@opentelemetry/sdk-trace-web'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { configure, forceFlush, info } from './index'
import { resetProviderLifecycleForTests } from './providerLifecycle'

const sent = vi.hoisted((): string[][] => [])

// The test environment resolves the Node build of the exporter. Like the browser build, this one
// asks for the headers each time it sends a batch.
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    private readonly headers: () => Promise<Record<string, string>>

    constructor(config: { headers: () => Promise<Record<string, string>> }) {
      this.headers = config.headers
    }

    export(spans: ReadableSpan[], resultCallback: (result: { code: number }) => void): void {
      sent.push(spans.map((span) => span.name))
      this.headers().then(
        () => {
          resultCallback({ code: 0 })
        },
        () => {
          resultCallback({ code: 1 })
        }
      )
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

let cleanup: (() => Promise<void>) | undefined

afterEach(async () => {
  await cleanup?.().catch(() => undefined)
  cleanup = undefined
  resetProviderLifecycleForTests()
  sent.length = 0
})

it.each(['traceExporterHeaders', 'traceExporterConfig.headers'] as const)('does not trace the work of %s', async (option) => {
  const refresh = () => {
    info('token refresh')
    return {}
  }
  cleanup = configure({
    traceUrl: '/client-traces',
    ...(option === 'traceExporterHeaders'
      ? { traceExporterHeaders: refresh }
      : { traceExporterConfig: { headers: async () => Promise.resolve(refresh()) } }),
  })

  info('action')
  await forceFlush()
  await forceFlush()
  await forceFlush()

  expect(sent).toEqual([['action']])
})

it.each([
  ['resolves', async () => Promise.resolve({ Authorization: 'token' })],
  ['rejects', async () => Promise.reject(new Error('offline'))],
] as const)('stops asking for headers when only the lookups themselves record spans and the lookup %s', async (_, settle) => {
  let lookups = 0
  cleanup = configure({
    traceUrl: '/client-traces',
    traceExporterConfig: {
      headers: async () => {
        lookups += 1
        await Promise.resolve()
        info('token refresh')
        return settle()
      },
    },
  })

  info('action')
  for (let flush = 0; flush < 10; flush += 1) {
    // eslint-disable-next-line no-await-in-loop -- each flush sends what the lookup of the flush before it recorded
    await forceFlush().catch(() => undefined)
  }

  expect(sent).toEqual([['action'], ['token refresh'], ['token refresh']])
  expect(lookups).toBe(2)

  info('action')
  await forceFlush().catch(() => undefined)
  expect(lookups).toBe(3)
})

it('asks for the headers of each batch that holds an application span', async () => {
  let lookups = 0
  cleanup = configure({
    traceUrl: '/client-traces',
    traceExporterConfig: {
      headers: async () => {
        lookups += 1
        await Promise.resolve()
        info('token refresh')
        return { Authorization: 'token' }
      },
    },
  })

  for (let flush = 0; flush < 5; flush += 1) {
    info('action')
    // eslint-disable-next-line no-await-in-loop -- one batch for each flush
    await forceFlush()
  }

  expect(lookups).toBe(5)
})
