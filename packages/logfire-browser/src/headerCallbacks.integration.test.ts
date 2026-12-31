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
  ['resolves', async () => Promise.resolve({ Authorization: 'token' }), 2],
  ['rejects', async () => Promise.reject(new Error('offline')), 6],
] as const)('stops asking for headers when only the lookups themselves record spans and the lookup %s', async (_, settle, expected) => {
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

  expect(sent).toEqual([['action'], ...Array.from({ length: expected }, () => ['token refresh'])])
  expect(lookups).toBe(expected)

  info('action')
  await forceFlush().catch(() => undefined)
  expect(lookups).toBe(expected + 1)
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

it('looks up the headers again for an application span that started during a failed lookup', async () => {
  const finish: ((isOnline: boolean) => void)[] = []
  cleanup = configure({
    traceUrl: '/client-traces',
    traceExporterConfig: {
      headers: async () =>
        new Promise((resolve, reject) => {
          finish.push((isOnline) => {
            if (isOnline) {
              resolve({ Authorization: 'token' })
            } else {
              reject(new Error('offline'))
            }
          })
        }),
    },
  })
  const flushDuringLookup = async (next: string, isOnline: boolean) => {
    const flushed = forceFlush().then(
      () => 'sent',
      () => 'failed'
    )
    const lookup = finish.length
    await vi.waitFor(() => {
      expect(finish.length).toBe(lookup + 1)
    })
    info(next)
    finish.at(-1)?.(isOnline)
    return flushed
  }

  info('first')
  const results = [
    await flushDuringLookup('second', true),
    await flushDuringLookup('third', false),
    await flushDuringLookup('fourth', true),
  ]

  expect(sent).toEqual([['first'], ['second'], ['third']])
  expect(results).toEqual(['sent', 'failed', 'sent'])
})

it('starts the work of an object with a `then` method once for each lookup', async () => {
  let starts = 0
  const lazy = {
    then: (resolve: (headers: Record<string, string>) => void) => {
      starts += 1
      resolve({})
    },
  }
  cleanup = configure({
    traceUrl: '/client-traces',
    traceExporterConfig: { headers: (() => lazy) as unknown as () => Promise<Record<string, string>> },
  })

  info('action')
  await forceFlush()

  expect(starts).toBe(1)
})

it.each(['headers', 'token'] as const)('stops when trace headers and replay %s make requests that cause each other', async (option) => {
  let requests = 0
  const recorded: string[] = []
  let upload: (() => Promise<unknown>) | undefined
  // The request makes a span, and replay records it.
  const requestToken = async () => {
    await Promise.resolve()
    requests += 1
    info('token request')
    recorded.push('token request')
    return 'token'
  }
  const requestHeaders = async () => ({ Authorization: await requestToken() })
  cleanup = configure({
    autoInstrumentations: false,
    captureGlobalErrors: false,
    rum: { session: true },
    sessionReplay: {
      load: async () =>
        Promise.resolve({
          startSessionReplay: (config) => {
            upload = async () => (option === 'token' ? (config.token as () => Promise<string>)() : config.headers?.())
            return {
              flush: async () => Promise.resolve(),
              getSessionId: () => 'replay',
              mode: 'full',
              recording: true,
              stop: async () => Promise.resolve(),
            }
          },
        }),
      replayUrl: 'https://proxy.example/replay',
      ...(option === 'token' ? { token: requestToken } : { headers: requestHeaders }),
    },
    traceExporterConfig: { headers: requestHeaders },
    traceUrl: 'https://proxy.example/traces',
  })
  await vi.waitFor(() => {
    expect(upload).toBeDefined()
  })

  info('action')
  for (let flushes = 0; flushes < 12; flushes += 1) {
    /* eslint-disable no-await-in-loop -- each step handles what the one before caused. */
    await forceFlush()
    if (recorded.length > 0) {
      await upload?.()
      // Replay does not upload for a request of its own callback.
      recorded.length = 0
    }
    /* eslint-enable no-await-in-loop */
  }

  // Two header lookups, and the upload that each of them causes.
  expect(requests).toBe(4)
})
