/**
 * @vitest-environment jsdom
 */
import { setTimeout as delay } from 'node:timers/promises'

import { gunzipSync, strFromU8 } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { startSessionReplay } from './index'
import { CustomTag } from './types'
import type { ChunkEnvelope, SessionReplayConfig } from './types'

const FLUSH_INTERVAL_MS = 10

let stop: (() => Promise<void>) | undefined

afterEach(async () => {
  await stop?.()
  stop = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function start(config: Partial<SessionReplayConfig>) {
  const chunks: ChunkEnvelope[] = []
  const replay = startSessionReplay({
    fetchImpl: async (_url, init) => {
      chunks.push(JSON.parse(strFromU8(gunzipSync(init?.body as Uint8Array))) as ChunkEnvelope)
      return Promise.resolve(new Response(null, { status: 200 }))
    },
    flushIntervalMs: FLUSH_INTERVAL_MS,
    minSessionDurationMs: 0,
    replayUrl: 'https://ingest.test/replay',
    sessionSampleRate: 1,
    ...config,
  })
  stop = async () => replay.stop()
  const requests = () =>
    chunks.flatMap(({ events }) => events).filter((event) => (event.data as { tag?: string }).tag === CustomTag.Network)
  return { chunks, replay, requests }
}

async function requestWithXhr(url: string): Promise<string> {
  return new Promise((resolve) => {
    const request = new XMLHttpRequest()
    request.open('GET', url)
    request.addEventListener('load', () => {
      resolve('token')
    })
    request.addEventListener('error', () => {
      resolve('token')
    })
    request.send()
  })
}

describe('requests of a credential callback', () => {
  it.each<[string, Partial<SessionReplayConfig>]>([
    ['a token request', { token: async () => (await window.fetch('/token')).text() }],
    [
      'a token request after a wait',
      {
        token: async () => {
          await delay(1)
          return (await window.fetch('/token')).text()
        },
      },
    ],
    [
      'a failed request for headers',
      {
        headers: async () => {
          await window.fetch('/fail').catch(() => undefined)
          return {}
        },
      },
    ],
    ['a token request with XMLHttpRequest', { token: async () => requestWithXhr('data:text/plain,token') }],
    [
      'a console message',
      {
        captureConsole: true,
        token: async () => {
          console.debug('token')
          return Promise.resolve('token')
        },
      },
    ],
  ])('does not upload again only because of %s', async (_name, config) => {
    vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    vi.stubGlobal('fetch', async (url: string) =>
      url === '/fail' ? Promise.reject(new Error('offline')) : Promise.resolve(new Response('token'))
    )
    const { chunks } = start(config)
    await delay(FLUSH_INTERVAL_MS * 20)
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.length).toBeLessThanOrEqual(2)
  })

  it('uploads the snapshot of a new user that a token request finds', async () => {
    let user = { id: 'one' }
    vi.stubGlobal('fetch', async () => {
      user = { id: 'two' }
      return Promise.resolve(new Response('token'))
    })
    const { chunks } = start({ getUser: () => user, token: async () => (await window.fetch('/token')).text() })
    await delay(FLUSH_INTERVAL_MS * 20)
    expect(chunks.map(({ meta }) => meta.user?.id)).toContain('two')
  })

  it('sends the token request with the next upload', async () => {
    vi.stubGlobal('fetch', async () => Promise.resolve(new Response('token')))
    const { chunks, replay, requests } = start({ token: async () => (await window.fetch('/token')).text() })
    await delay(FLUSH_INTERVAL_MS * 5)
    expect(requests().length).toBe(0)
    await replay.flush()
    expect(requests().length).toBe(1)
    const before = chunks.length
    await window.fetch('/data')
    await delay(FLUSH_INTERVAL_MS * 5)
    expect(chunks.length).toBe(before + 1)
  })

  it('uploads later requests after a token callback fails', async () => {
    vi.stubGlobal('fetch', async () => Promise.resolve(new Response('token')))
    let calls = 0
    const { requests } = start({
      token: async () => {
        calls++
        return calls === 1 ? Promise.reject(new Error('no token')) : Promise.resolve('token')
      },
      onError: () => undefined,
    })
    await delay(FLUSH_INTERVAL_MS * 3)
    await window.fetch('/data')
    await vi.waitFor(() => {
      expect(requests().length).toBe(1)
    }, 5_000)
  })
})
