import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { exportTailEventsToLogfire } from './exportTailEventsToLogfire'

const env = { LOGFIRE_BASE_URL: 'https://logfire.test', LOGFIRE_TOKEN: 'test-token' }

const fetchMock = vi.fn<typeof fetch>()

function traceEntry(name: string, padding = ''): { resourceSpans: unknown[] } {
  return { resourceSpans: [{ resource: {}, scopeSpans: [{ spans: [{ name, padding }] }] }] }
}

function sentSpans(): string[][] {
  return fetchMock.mock.calls.map(([, init]) => {
    const body = JSON.parse(init?.body as string) as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] }
    return body.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans.map((span) => span.name)))
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => Promise.resolve(new Response('ok')))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('exportTailEventsToLogfire', () => {
  it('sends every trace of a batch in one request', async () => {
    const response = await exportTailEventsToLogfire(
      [
        { logs: [{ message: ['started'] }, { message: [traceEntry('a')] }, { message: [traceEntry('b')] }] },
        { logs: [] },
        { logs: [{ message: [traceEntry('c')] }, { message: [{ resourceSpans: 'not a trace' }] }] },
      ],
      env
    )

    expect(response?.status).toBe(200)
    expect(sentSpans()).toEqual([['a', 'b', 'c']])
  })

  it('sends nothing for a batch without traces', async () => {
    expect(await exportTailEventsToLogfire([{ logs: [{ message: ['started'] }] }], env)).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('splits a large batch, sends all of it, and returns the first response that is not successful', async () => {
    const failed = new Response('too busy', { status: 503 })
    fetchMock.mockImplementation(async () => Promise.resolve(fetchMock.mock.calls.length === 1 ? failed : new Response('ok')))
    const padding = 'x'.repeat(1_500_000)

    const response = await exportTailEventsToLogfire(
      [{ logs: ['a', 'b', 'c'].map((name) => ({ message: [traceEntry(name, padding)] })) }],
      env
    )

    expect(sentSpans()).toEqual([['a', 'b'], ['c']])
    expect(response).toBe(failed)
    expect(await response?.text()).toBe('too busy')
  })

  it('sends the remaining requests when one of them throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    fetchMock.mockRejectedValueOnce(new Error('connection lost'))
    const padding = 'x'.repeat(3_000_000)

    const response = await exportTailEventsToLogfire([{ logs: ['a', 'b'].map((name) => ({ message: [traceEntry(name, padding)] })) }], env)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(response).toBeUndefined()
    expect(error).toHaveBeenCalledTimes(1)
  })
})
