/// <reference types="@cloudflare/workers-types" />
import { configureLogfireApi } from 'logfire'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { instrumentInProcess } from './index'

const fetchMock = vi.fn<typeof fetch>(async () => Promise.resolve(new Response('ok')))

beforeEach(() => {
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('scheduler', { wait: async () => Promise.resolve() })
})

afterEach(() => {
  configureLogfireApi({ scrubbing: {} })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a scrubbing callback that throws', () => {
  it.each([false, true])('does not fail the request, and the spans are not sent unscrubbed (console: %s)', async (printToConsole) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const callback = vi.fn<() => never>(() => {
      throw new Error('callback failed')
    })
    const handler = instrumentInProcess(
      { fetch: () => new Response('ok') },
      {
        console: printToConsole,
        handlers: { fetch: { captureHeaders: { request: ['cookie'] } } },
        instrumentation: { instrumentGlobalCache: false },
        scrubbing: { callback },
        service: { name: 'callbacks' },
      }
    ) as unknown as { fetch: (...args: unknown[]) => Promise<Response> }
    const waiting: Promise<unknown>[] = []
    const ctx = { waitUntil: (promise: Promise<unknown>) => waiting.push(promise) }

    const response = await handler.fetch(
      new Request('https://app.test/', { headers: { cookie: 'id=1' } }),
      { LOGFIRE_TOKEN: 'test-token' },
      ctx
    )
    await Promise.all(waiting)

    expect(response.status).toBe(200)
    expect(callback).toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(log.mock.calls).toContainEqual(['Error sending spans to exporter:', new Error('callback failed')])
    expect(JSON.stringify(log.mock.calls)).not.toContain('id=1')
  })
})
