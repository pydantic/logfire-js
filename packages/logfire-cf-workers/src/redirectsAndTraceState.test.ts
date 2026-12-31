import { TraceState } from '@opentelemetry/core'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { exportTailEventsToLogfire } from './exportTailEventsToLogfire'
import { LogfireCloudflareConsoleSpanExporter } from './LogfireCloudflareConsoleSpanExporter'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('exportTailEventsToLogfire', () => {
  it('returns a redirect instead of following it, and warns', async () => {
    const redirect = new Response(null, { headers: { location: 'https://sso.test/' }, status: 302 })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(redirect)
    vi.stubGlobal('fetch', fetchMock)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const response = await exportTailEventsToLogfire([{ logs: [{ message: [{ resourceSpans: [] }] }] }], {
      LOGFIRE_BASE_URL: 'https://logfire.test',
      LOGFIRE_TOKEN: 'test-token',
    })

    expect(response).toBe(redirect)
    expect(fetchMock.mock.lastCall?.[1]?.redirect).toBe('manual')
    expect(warn.mock.calls).toEqual([
      ['Logfire responded with a redirect (statusCode: 302), which is not followed. Set LOGFIRE_BASE_URL to the final URL.'],
    ])
  })
})

describe('LogfireCloudflareConsoleSpanExporter', () => {
  it('prints parent and link contexts without their trace state', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const traceState = new TraceState('vendor=visitor-42')
    const remote = { isRemote: true, spanId: 'b7ad6b7169203331', traceFlags: 1, traceId: '0af7651916cd43dd8448eb211c80319c' }
    const span = {
      attributes: {},
      duration: [0, 0],
      events: [],
      instrumentationScope: { name: 'test' },
      kind: 0,
      links: [{ attributes: { reason: 'retry' }, context: { ...remote, traceState } }],
      name: 'handler',
      parentSpanContext: { ...remote, traceState },
      resource: { attributes: {} },
      spanContext: () => ({ ...remote, traceState }),
      startTime: [0, 0],
      status: { code: 0 },
    } as unknown as ReadableSpan

    new LogfireCloudflareConsoleSpanExporter().export([span], () => undefined)

    const details = JSON.parse(log.mock.calls[5]?.[0] as string) as Record<string, unknown>
    expect(details['parentSpanContext']).toEqual(remote)
    expect(details['links']).toEqual([{ attributes: { reason: 'retry' }, context: remote }])
    expect(JSON.stringify(log.mock.calls)).not.toContain('visitor-42')
  })
})
