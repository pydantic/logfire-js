/** @vitest-environment jsdom */
import type { ReadableSpan } from '@opentelemetry/sdk-trace-web'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { configure, forceFlush, info } from './index'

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
  await cleanup?.()
  cleanup = undefined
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
