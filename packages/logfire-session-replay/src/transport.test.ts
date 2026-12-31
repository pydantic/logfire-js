/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/require-await, @typescript-eslint/strict-void-return, vitest/require-mock-type-parameters, vitest/expect-expect, vitest/no-conditional-expect */
import { gzipSync, gunzipSync, strFromU8, strToU8 } from 'fflate'
import { describe, expect, it, vi } from 'vitest'

import { ReplayTransport, SEQ_STORAGE_KEY } from './transport'
import { CHUNK_ENVELOPE_VERSION, EventType, IncrementalSource, MouseInteractions } from './types'
import { ReplayUploadError } from './uploadError'
import type { ChunkEnvelope, ResolvedSessionReplayConfig, RrwebEvent } from './types'

const meta: RrwebEvent = {
  type: EventType.Meta,
  data: { href: 'https://app.example.com/orders', height: 720, width: 1_280 },
  timestamp: 0,
}
const fullSnapshot: RrwebEvent = { type: EventType.FullSnapshot, data: { node: {} }, timestamp: 1 }
const click: RrwebEvent = {
  type: EventType.IncrementalSnapshot,
  data: { source: IncrementalSource.MouseInteraction, type: MouseInteractions.Click },
  timestamp: 2,
}
const mutation: RrwebEvent = {
  type: EventType.IncrementalSnapshot,
  data: { source: IncrementalSource.Mutation },
  timestamp: 3,
}
const REPLAY_UPLOAD_TIMEOUT_MS = 10_000

function isBranded(error: unknown): boolean {
  return (error as Record<symbol, unknown>)[Symbol.for('logfire.sdk.internal')] === true
}

function makeConfig(fetchImpl: typeof fetch): ResolvedSessionReplayConfig {
  return {
    replayUrl: 'https://app.example.com/replay-proxy',
    headers: undefined,
    token: undefined,
    getSessionId: undefined,
    getSessionAttributes: undefined,
    sessionSampleRate: 1,
    onErrorSampleRate: 1,
    maskAllText: true,
    maskAllInputs: true,
    maskAllImages: true,
    maskTextSelector: '',
    blockSelector: '',
    flushIntervalMs: 5_000,
    maxBufferBytes: 1_000_000,
    minSessionDurationMs: 0,
    sessionIdleTimeoutMs: 1_000,
    maxSessionDurationMs: 10_000,
    distinctId: 'user-1',
    getDistinctId: undefined,
    getUser: undefined,
    captureConsole: true,
    captureNetwork: true,
    captureNavigation: true,
    captureGlobalErrors: true,
    ignoreUrlPatterns: [],
    redactUrlPatterns: [],
    transformUrl: undefined,
    onError: undefined,
    fetchImpl,
    now: () => 1_000,
    random: () => 0,
  }
}

function recordingFetch() {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return { ok: true, status: 202 } as Response
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function decodeBody(body: BodyInit | null | undefined): ChunkEnvelope {
  return JSON.parse(strFromU8(gunzipSync(body as Uint8Array))) as ChunkEnvelope
}

it('starts a new chunk at a checkpoint and preserves its Meta and FullSnapshot pair', async () => {
  const { calls, fetchImpl } = recordingFetch()
  const transport = new ReplayTransport(makeConfig(fetchImpl), 'checkpoint-session', 'full', null, immediateCompression())
  transport.add(meta)
  transport.add(fullSnapshot)
  transport.add(click)
  const nextMeta = { ...meta, timestamp: 300_000 }
  const nextSnapshot = { ...fullSnapshot, timestamp: 300_001 }
  transport.add(nextMeta)
  transport.add(nextSnapshot)
  transport.add({ ...mutation, timestamp: 300_010 })
  await transport.flush()
  expect(calls).toHaveLength(2)
  expect(decodeBody(calls[0]!.init.body).events).toEqual([meta, fullSnapshot, click])
  expect(decodeBody(calls[1]!.init.body).events).toEqual([nextMeta, nextSnapshot, { ...mutation, timestamp: 300_010 }])
  await transport.shutdown()
})

it('does not flush a checkpoint Meta without its FullSnapshot at the byte threshold', async () => {
  const { calls, fetchImpl } = recordingFetch()
  const config = { ...makeConfig(fetchImpl), maxBufferBytes: 1 }
  const transport = new ReplayTransport(config, 'tiny-checkpoint', 'full', null, immediateCompression())
  transport.add(meta)
  expect(calls).toEqual([])
  transport.add(fullSnapshot)
  await transport.shutdown()
  expect(calls).toHaveLength(1)
  expect(decodeBody(calls[0]!.init.body).events).toEqual([meta, fullSnapshot])
})

function immediateCompression() {
  return {
    gzip: async (input: Uint8Array): Promise<Uint8Array> => gzipSync(input),
    gzipSync,
  }
}

function timedTransport(fetchImpl: typeof fetch, sessionId: string, overrides: Partial<ResolvedSessionReplayConfig> = {}) {
  return new ReplayTransport(
    { ...makeConfig(fetchImpl), ...overrides, now: () => Date.now() },
    sessionId,
    'full',
    null,
    immediateCompression()
  )
}

function pseudoRandomText(length: number, seed: number): string {
  let state = seed >>> 0
  let value = ''
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    value += alphabet.charAt((state >>> 24) % alphabet.length)
  }
  return value
}

function largeEvent(timestamp: number, seed: number, length = 30_000): RrwebEvent {
  return {
    type: EventType.IncrementalSnapshot,
    data: { text: pseudoRandomText(length, seed) },
    timestamp,
  }
}

describe('ReplayTransport full mode', () => {
  it('is committed only once nothing holds back its uploads', () => {
    const { fetchImpl } = recordingFetch()
    const held = new ReplayTransport(
      makeConfig(fetchImpl),
      'sess-held',
      'full',
      null,
      immediateCompression(),
      {},
      { holdUntilActivity: true }
    )
    expect(held.isCommitted()).toBe(false)
    held.releaseHeld(() => undefined)
    expect(held.isCommitted()).toBe(true)

    const unbound = new ReplayTransport(
      makeConfig(fetchImpl),
      'sess-unbound',
      'full',
      null,
      immediateCompression(),
      {},
      { awaitBinding: true }
    )
    // The pending lock only defers sequence reservation; the buffered events still upload.
    expect(unbound.isCommitted()).toBe(true)

    const buffered = new ReplayTransport(makeConfig(fetchImpl), 'sess-buffer', 'buffer', null, immediateCompression())
    expect(buffered.isCommitted()).toBe(false)

    const gated = new ReplayTransport(
      { ...makeConfig(fetchImpl), minSessionDurationMs: 5_000 },
      'sess-gated',
      'full',
      null,
      immediateCompression()
    )
    expect(gated.isCommitted()).toBe(false)
    held.discard()
    expect(held.isCommitted()).toBe(false)
  })

  it('retains metadata when releasing a complete held session', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      makeConfig(fetchImpl),
      'sess-held-complete',
      'full',
      null,
      immediateCompression(),
      {},
      { holdUntilActivity: true }
    )
    transport.start()
    transport.add(meta)
    transport.add(fullSnapshot)

    const takeFullSnapshot = vi.fn<() => void>()
    transport.releaseHeld(takeFullSnapshot)
    transport.add(click)
    await transport.shutdown()

    expect(takeFullSnapshot).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    const envelope = decodeBody(calls[0]!.init.body)
    expect(envelope.events).toEqual([meta, fullSnapshot, click])
    expect(envelope.meta.urls).toEqual(['https://app.example.com/orders'])
  })

  it('keeps a rotated session bounded and unshipped until activity', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const firstIncremental = { ...click, timestamp: 2 }
    const secondIncremental = { ...click, timestamp: 3 }
    const replacementMeta = {
      ...meta,
      data: { href: 'https://app.example.com/account', height: 720, width: 1_280 },
      timestamp: 9,
    }
    const replacementSnapshot = { ...fullSnapshot, timestamp: 10 }
    const releasedClick = { ...click, timestamp: 11 }
    const maxBufferBytes =
      strToU8(JSON.stringify(meta)).byteLength +
      strToU8(JSON.stringify(fullSnapshot)).byteLength +
      strToU8(JSON.stringify(firstIncremental)).byteLength
    const transport = new ReplayTransport(
      { ...makeConfig(fetchImpl), maxBufferBytes },
      'sess-held',
      'full',
      null,
      immediateCompression(),
      {},
      { holdUntilActivity: true }
    )
    transport.start()
    transport.add(meta)
    transport.add(fullSnapshot)
    transport.add(firstIncremental)
    transport.add(secondIncremental)
    await transport.flush({ keepalive: true })
    expect(calls).toHaveLength(0)

    transport.releaseHeld(() => {
      transport.add(replacementMeta)
      transport.add(replacementSnapshot)
    })
    transport.add(releasedClick)
    await transport.shutdown()

    expect(calls).toHaveLength(1)
    const envelope = decodeBody(calls[0]!.init.body)
    expect(envelope.events).toEqual([replacementMeta, replacementSnapshot, releasedClick])
    expect(envelope.meta.urls).toEqual(['https://app.example.com/account'])
  })

  it('discards an unreleased rotated session on shutdown', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      makeConfig(fetchImpl),
      'sess-held-stop',
      'full',
      null,
      immediateCompression(),
      {},
      {
        holdUntilActivity: true,
      }
    )
    transport.start()
    transport.add(fullSnapshot)

    await transport.shutdown()

    expect(calls).toHaveLength(0)
  })

  it('uploads one gzipped envelope to the proxy URL with seq=0', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-1', 'full', null)
    transport.add(fullSnapshot)
    transport.add(click)
    await transport.flush()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://app.example.com/replay-proxy/sess-1?seq=0')
    expect(calls[0]!.init.headers).toEqual({
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    })

    const envelope = decodeBody(calls[0]!.init.body)
    expect(envelope.version).toBe(CHUNK_ENVELOPE_VERSION)
    expect(envelope.events).toHaveLength(2)
    expect(envelope.meta.clickCount).toBe(1)
    expect(envelope.meta.hasFullSnapshot).toBe(true)
    expect(envelope.meta.distinctId).toBe('user-1')
    expect(envelope.meta).not.toHaveProperty('traceIds')
  })

  it('copies one session snapshot into every chunk and omits an empty snapshot', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const sessionAttributes = { account_tier: 'pro', beta_user: true }
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-dimensions', 'full', null, immediateCompression(), sessionAttributes)
    sessionAttributes.account_tier = 'changed'
    transport.add(fullSnapshot)
    await transport.flush()
    transport.add(click)
    await transport.flush()

    expect(calls.map((call) => decodeBody(call.init.body).meta.sessionAttributes)).toEqual([
      { account_tier: 'pro', beta_user: true },
      { account_tier: 'pro', beta_user: true },
    ])

    const emptyRecording = recordingFetch()
    const emptyTransport = new ReplayTransport(makeConfig(emptyRecording.fetchImpl), 'sess-empty', 'full', null, immediateCompression(), {})
    emptyTransport.add(fullSnapshot)
    await emptyTransport.flush()
    expect(decodeBody(emptyRecording.calls[0]!.init.body).meta).not.toHaveProperty('sessionAttributes')
  })

  it('merges async headers and direct token auth', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const config: ResolvedSessionReplayConfig = {
      ...makeConfig(fetchImpl),
      headers: async () => ({ 'X-CSRF': 'csrf-token', authorization: 'Bearer stale-token' }),
      token: async () => 'write-token',
    }
    const transport = new ReplayTransport(config, 'sess-token', 'full', null)
    transport.add(fullSnapshot)
    await transport.flush()

    expect(calls[0]!.init.headers).toEqual({
      Authorization: 'Bearer write-token',
      'X-CSRF': 'csrf-token',
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    })
  })

  it.each([
    ['a string', 'write-token\n'],
    ['a provider', async () => '  write-token\r\n'],
  ])('trims whitespace around a direct token from %s', async (_source, token) => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), token }, 'sess-trim-token', 'full', null)
    transport.add(fullSnapshot)
    await transport.flush()

    expect(calls[0]!.init.headers).toEqual({
      Authorization: 'Bearer write-token',
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    })
  })

  it('keeps caller Authorization headers when the direct token is only whitespace', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      { ...makeConfig(fetchImpl), headers: async () => ({ authorization: 'Bearer caller-token' }), token: '\n' },
      'sess-blank-token',
      'full',
      null
    )
    transport.add(fullSnapshot)
    await transport.flush()

    expect(calls[0]!.init.headers).toEqual({
      authorization: 'Bearer caller-token',
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    })
  })

  it('keeps caller Authorization headers when the direct token is empty', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      {
        ...makeConfig(fetchImpl),
        headers: async () => ({ authorization: 'Bearer caller-token' }),
        token: async () => '',
      },
      'sess-header-token',
      'full',
      null
    )
    transport.add(fullSnapshot)
    await transport.flush()

    expect(calls[0]!.init.headers).toEqual({
      authorization: 'Bearer caller-token',
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    })
  })

  it('uses getDistinctId over static distinctId when provided', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), getDistinctId: () => 'signed-in-user' }, 'sess-x', 'full', null)
    transport.add(fullSnapshot)
    await transport.flush()
    expect(decodeBody(calls[0]!.init.body).meta.distinctId).toBe('signed-in-user')
  })

  describe('user context', () => {
    async function flushChunks(config: Partial<ResolvedSessionReplayConfig>, chunks: number, between?: (index: number) => void) {
      const { calls, fetchImpl } = recordingFetch()
      const transport = new ReplayTransport({ ...makeConfig(fetchImpl), ...config }, 'sess-user', 'full', null, immediateCompression())
      for (let index = 0; index < chunks; index++) {
        between?.(index)
        // Replay starts each user from a snapshot.
        transport.add(fullSnapshot)
        // eslint-disable-next-line no-await-in-loop -- each flush must produce its own chunk before the user changes.
        await transport.flush()
      }
      return calls.map((call) => decodeBody(call.init.body).meta)
    }

    it('reports an id-only user and derives distinctId from the same snapshot', async () => {
      const [meta] = await flushChunks({ getUser: () => ({ id: 'user-a' }) }, 1)
      expect(meta?.user).toEqual({ id: 'user-a' })
      expect(meta?.distinctId).toBe('user-a')
    })

    it('reports a full user and drops fields outside id, name and email', async () => {
      const getUser = () => ({ id: 'user-a', name: 'Ada', email: 'ada@example.com', role: 'admin', token: 'secret' })
      const [meta] = await flushChunks({ getUser }, 1)
      expect(meta?.user).toEqual({ id: 'user-a', name: 'Ada', email: 'ada@example.com' })
    })

    it('omits user on anonymous chunks and keeps the static distinctId', async () => {
      const [meta] = await flushChunks({ getUser: () => undefined }, 1)
      expect(meta).not.toHaveProperty('user')
      expect(meta?.distinctId).toBe('user-1')
    })

    it('follows login, a user switch, and logout across chunks', async () => {
      const users = [undefined, { id: 'user-a', name: 'Ada' }, { id: 'user-b', email: 'bo@example.com' }, undefined]
      let current: (typeof users)[number]
      const metas = await flushChunks({ distinctId: '', getUser: () => current }, users.length, (index) => {
        current = users[index]
      })
      expect(metas.map((meta) => meta.user)).toEqual([
        undefined,
        { id: 'user-a', name: 'Ada' },
        { id: 'user-b', email: 'bo@example.com' },
        undefined,
      ])
      expect(metas.map((meta) => meta.distinctId)).toEqual([undefined, 'user-a', 'user-b', undefined])
    })

    it('takes user and distinctId from one snapshot when a chunk is sent', async () => {
      const users = [undefined, { id: 'user-a' }, { id: 'user-b' }]
      let calls = 0
      const [meta] = await flushChunks({ getUser: () => users[calls++] }, 1)
      expect(calls).toBe(2)
      expect(meta?.user).toEqual({ id: 'user-a' })
      expect(meta?.distinctId).toBe('user-a')
    })

    it.each(['full', 'buffer'] as const)('starts a new recording for the next user in %s mode', async (mode) => {
      vi.useFakeTimers()
      try {
        const { calls, fetchImpl } = recordingFetch()
        let user: { id: string } | undefined = { id: 'user-a' }
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user },
          'sess-switch',
          mode,
          null,
          immediateCompression(),
          {},
          {
            takeFullSnapshot: () => {
              transport.add({ ...meta, timestamp: 100 })
              transport.add({ ...fullSnapshot, timestamp: 101 })
            },
          }
        )
        transport.add(fullSnapshot)
        transport.add(click)
        user = undefined
        expect(transport.discardOtherUser()).toBe(false)
        user = { id: 'user-b' }
        expect(transport.discardOtherUser()).toBe(true)
        await vi.advanceTimersByTimeAsync(0)
        transport.add({ ...click, timestamp: 102 })
        await transport.triggerFlush()

        const bodies = calls.map((call) => decodeBody(call.init.body))
        expect(bodies.map((body) => body.events.map((event) => event.timestamp))).toEqual([[100, 101, 102]])
        expect(bodies.map((body) => body.meta.user)).toEqual([{ id: 'user-b' }])
      } finally {
        vi.useRealTimers()
      }
    })

    it('starts with the checkpoint when it arrives after a change of user', async () => {
      const { calls, fetchImpl } = recordingFetch()
      let user = { id: 'user-a' }
      const transport = new ReplayTransport(
        { ...makeConfig(fetchImpl), getUser: () => user },
        'sess-switch-checkpoint',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      transport.add(click)
      user = { id: 'user-b' }
      transport.add({ ...meta, timestamp: 100 })
      transport.add({ ...fullSnapshot, timestamp: 101 })
      await transport.flush()
      expect(calls.map((call) => decodeBody(call.init.body).events.map((event) => event.timestamp))).toEqual([[100, 101]])
      await transport.shutdown()
    })

    it('stops the retries of a chunk when the user changes', async () => {
      vi.useFakeTimers()
      try {
        const sent: { authorization: string | null; user: unknown }[] = []
        const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
          sent.push({ authorization: new Headers(init?.headers).get('authorization'), user: decodeBody(init?.body as BodyInit).meta.user })
          return new Response(null, { status: sent.length === 1 ? 503 : 202 })
        }) as unknown as typeof fetch
        let user = { id: 'user-a' }
        const errors: unknown[] = []
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, onError: (error) => errors.push(error), token: () => `token-${user.id}` },
          'sess-retry-switch',
          'full',
          null,
          immediateCompression(),
          {},
          {
            takeFullSnapshot: () => {
              transport.add(meta)
              transport.add(fullSnapshot)
            },
          }
        )
        transport.add(fullSnapshot)
        const flushed = transport.flush()
        await vi.advanceTimersByTimeAsync(0)
        expect(sent).toHaveLength(1)
        user = { id: 'user-b' }
        await vi.advanceTimersByTimeAsync(10_000)
        await flushed
        await transport.flush()
        expect(errors).toHaveLength(1)
        expect(sent).toEqual([
          { authorization: 'Bearer token-user-a', user: { id: 'user-a' } },
          { authorization: 'Bearer token-user-b', user: { id: 'user-b' } },
        ])
        await transport.shutdown()
      } finally {
        vi.useRealTimers()
      }
    })

    it('stops the retries of a chunk that was queued after a sign-out when the next user signs in', async () => {
      vi.useFakeTimers()
      try {
        const authorizations: (string | null)[] = []
        const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
          authorizations.push(new Headers(init?.headers).get('authorization'))
          return new Response(null, { status: 503 })
        }) as unknown as typeof fetch
        let user: { id: string } | undefined = { id: 'user-a' }
        const transport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, token: () => `token-${user?.id ?? 'none'}` },
          'sess-sign-out-switch',
          'full',
          null,
          immediateCompression()
        )
        transport.add(fullSnapshot)
        user = undefined
        const flushed = transport.flush()
        await vi.advanceTimersByTimeAsync(0)
        user = { id: 'user-b' }
        await vi.advanceTimersByTimeAsync(30_000)
        await flushed
        expect(authorizations).toEqual(['Bearer token-none'])
        await transport.shutdown()
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([false, true])('sends no chunk when the user changes while the headers resolve (keepalive: %s)', async (keepalive) => {
      const { calls, fetchImpl } = recordingFetch()
      let user = { id: 'user-a' }
      let resolveHeaders: ((headers: Record<string, string>) => void) | undefined
      const errors: unknown[] = []
      const transport = new ReplayTransport(
        {
          ...makeConfig(fetchImpl),
          getUser: () => user,
          headers: async () =>
            new Promise((resolve) => {
              resolveHeaders = resolve
            }),
          onError: (error) => errors.push(error),
          token: () => `token-${user.id}`,
        },
        'sess-slow-headers',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      const flushed = transport.flush({ keepalive })
      await vi.waitFor(() => {
        expect(resolveHeaders).toBeDefined()
      })
      user = { id: 'user-b' }
      resolveHeaders?.({})
      await flushed
      expect(calls).toEqual([])
      expect(errors).toHaveLength(1)
      transport.discard()
    })

    it('snapshots the page once for an error that arrives while a user snapshot is due', async () => {
      vi.useFakeTimers()
      try {
        const { calls, fetchImpl } = recordingFetch()
        let user = { id: 'user-a' }
        const takeFullSnapshot = vi.fn(() => {
          transport.add(meta)
          transport.add(fullSnapshot)
        })
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, now: () => Date.now() },
          'sess-error-in-wait',
          'full',
          null,
          immediateCompression(),
          {},
          { takeFullSnapshot }
        )
        transport.add(fullSnapshot)
        user = { id: 'user-b' }
        transport.discardOtherUser()
        await vi.advanceTimersByTimeAsync(0)
        user = { id: 'user-c' }
        transport.discardOtherUser()
        expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
        transport.discardOtherUser(true)
        transport.add(click)
        expect(takeFullSnapshot).toHaveBeenCalledTimes(2)
        await transport.flush()
        expect(calls.map((call) => decodeBody(call.init.body).events)).toEqual([[meta, fullSnapshot, click]])
        transport.discard()
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([0, 9_000])('records after an error during quick user changes in buffer mode (minimum duration: %i)', async (minimum) => {
      vi.useFakeTimers()
      try {
        const { calls, fetchImpl } = recordingFetch()
        let user = { id: 'user-a' }
        const snapshot = () => {
          transport.add({ ...meta, timestamp: Date.now() })
          transport.add({ ...fullSnapshot, timestamp: Date.now() })
        }
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, minSessionDurationMs: minimum, now: () => Date.now() },
          'sess-buffer-changes',
          'buffer',
          null,
          immediateCompression(),
          {},
          { takeFullSnapshot: snapshot }
        )
        snapshot()
        // The second error comes too soon for a snapshot of its own.
        for (const id of ['user-b', 'user-c']) {
          user = { id }
          transport.discardOtherUser(true)
        }
        await transport.triggerFlush()
        const clicks: number[] = []
        for (let index = 0; index < 16; index++) {
          // eslint-disable-next-line no-await-in-loop -- the events follow each other in time.
          await vi.advanceTimersByTimeAsync(1_000)
          clicks.push(Date.now())
          transport.add({ ...click, timestamp: Date.now() })
        }
        await transport.flush()
        const events = calls.flatMap((call) => decodeBody(call.init.body).events)
        expect(events.slice(0, 2).map((event) => event.type)).toEqual([meta.type, fullSnapshot.type])
        const uploaded = new Set(events.filter((event) => event.type === click.type).map((event) => event.timestamp))
        // The new snapshot is due five seconds after the first one.
        expect(clicks.slice(5).filter((time) => !uploaded.has(time))).toEqual([])
        transport.discard()
      } finally {
        vi.useRealTimers()
      }
    })

    it('keeps the events of a new user until the recording is bound', async () => {
      const { calls, fetchImpl } = recordingFetch()
      let user = { id: 'user-a' }
      const transport: ReplayTransport = new ReplayTransport(
        { ...makeConfig(fetchImpl), getUser: () => user },
        'sess-binding-change',
        'full',
        null,
        immediateCompression(),
        {},
        {
          awaitBinding: true,
          takeFullSnapshot: () => {
            transport.add(meta)
            transport.add(fullSnapshot)
          },
        }
      )
      transport.add(fullSnapshot)
      user = { id: 'user-b' }
      expect(transport.discardOtherUser(true)).toBe(true)
      transport.add(click)
      transport.bind({ initialSeq: 0, onFailure: () => undefined, write: () => true })
      await transport.flush()
      expect(calls.flatMap((call) => decodeBody(call.init.body).events)).toEqual([meta, fullSnapshot, click])
      transport.discard()
    })

    it.each(['throws', 'records nothing'])('uploads no events before a snapshot when the first one for a new user %s', async (failure) => {
      vi.useFakeTimers()
      try {
        const { calls, fetchImpl } = recordingFetch()
        let user = { id: 'user-a' }
        let attempts = 0
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, now: () => Date.now() },
          'sess-failed-user-snapshot',
          'buffer',
          null,
          immediateCompression(),
          {},
          {
            takeFullSnapshot: () => {
              attempts++
              if (attempts > 1) {
                transport.add(meta)
                transport.add(fullSnapshot)
              } else if (failure === 'throws') {
                throw new Error('snapshot failed')
              }
            },
          }
        )
        transport.add(fullSnapshot)
        user = { id: 'user-b' }
        transport.discardOtherUser(true)
        await transport.triggerFlush()
        transport.add(click)
        await transport.flush()
        expect(calls).toEqual([])
        await vi.advanceTimersByTimeAsync(5_000)
        transport.add(click)
        await transport.flush()
        expect(calls.flatMap((call) => decodeBody(call.init.body).events)).toEqual([meta, fullSnapshot, click])
        transport.discard()
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([
      ['same user', 'user-a', [2, 3]],
      ['another user', 'user-b', []],
    ])('ends with the events of one user when reading the user stops the recording: %s', async (_name, nextUser, expected) => {
      const { calls, fetchImpl } = recordingFetch()
      const onError = vi.fn()
      let id = 'user-a'
      let stopped: Promise<void> | undefined
      let stopOnRead = false
      const transport: ReplayTransport = new ReplayTransport(
        {
          ...makeConfig(fetchImpl),
          getUser: () => {
            if (stopOnRead) {
              stopOnRead = false
              id = nextUser
              stopped = transport.shutdown()
            }
            return { id }
          },
          onError,
        },
        'sess-stop-in-callback',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      transport.add(click)
      stopOnRead = true
      await transport.flush()
      await stopped
      expect(calls.flatMap((call) => decodeBody(call.init.body).events.map((event) => event.type))).toEqual(expected)
      expect(onError).not.toHaveBeenCalled()
    })

    it('uploads no events before a snapshot when the one for the binding fails', async () => {
      vi.useFakeTimers()
      try {
        const { calls, fetchImpl } = recordingFetch()
        const onError = vi.fn()
        let user = { id: 'user-a' }
        let fails = true
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, now: () => Date.now(), onError },
          'sess-failed-binding-snapshot',
          'full',
          null,
          immediateCompression(),
          {},
          {
            awaitBinding: true,
            takeFullSnapshot: () => {
              if (fails) {
                throw new Error('snapshot failed')
              }
              transport.add(meta)
              transport.add(fullSnapshot)
            },
          }
        )
        transport.add(fullSnapshot)
        user = { id: 'user-b' }
        transport.discardOtherUser()
        transport.bind({ initialSeq: 0, onFailure: () => undefined, write: () => true })
        expect(onError).toHaveBeenCalledTimes(1)
        transport.add(click)
        await transport.flush()
        expect(calls).toEqual([])
        fails = false
        await vi.advanceTimersByTimeAsync(60_000)
        transport.add(click)
        await transport.flush()
        expect(calls.flatMap((call) => decodeBody(call.init.body).events)).toEqual([meta, fullSnapshot, click])
        transport.discard()
      } finally {
        vi.useRealTimers()
      }
    })

    it('takes a snapshot when the first event after a flush belongs to another user', async () => {
      vi.useFakeTimers()
      try {
        const { calls, fetchImpl } = recordingFetch()
        let user = { id: 'user-a' }
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, now: () => Date.now() },
          'sess-change-after-flush',
          'full',
          null,
          immediateCompression(),
          {},
          {
            takeFullSnapshot: () => {
              transport.add(meta)
              transport.add(fullSnapshot)
            },
          }
        )
        transport.add(fullSnapshot)
        await transport.flush()
        user = { id: 'user-b' }
        transport.add(click)
        await vi.advanceTimersByTimeAsync(0)
        transport.add(click)
        await transport.flush()
        const chunks = calls.map((call) => decodeBody(call.init.body))
        expect(chunks.map((chunk) => [chunk.meta.user?.id, chunk.events])).toEqual([
          ['user-a', [fullSnapshot]],
          ['user-b', [meta, fullSnapshot, click]],
        ])
        transport.discard()
      } finally {
        vi.useRealTimers()
      }
    })

    it('never mixes two known users, whatever the order of calls', async () => {
      vi.useFakeTimers()
      try {
        for (let run = 0; run < 600; run++) {
          // eslint-disable-next-line no-await-in-loop -- the runs share the fake clock.
          expect({ mixed: await mixedUsers(run), run }).toEqual({ mixed: [], run })
        }
      } finally {
        vi.useRealTimers()
      }
    }, 30_000)

    it('starts no request when the last read of the user withdraws the recording', async () => {
      const { calls, fetchImpl } = recordingFetch()
      let headersResolved = false
      const transport: ReplayTransport = new ReplayTransport(
        {
          ...makeConfig(fetchImpl),
          getUser: () => {
            if (headersResolved) {
              transport.withdraw()
            }
            return { id: 'user-a' }
          },
          headers: () => {
            headersResolved = true
            return {}
          },
        },
        'sess-withdraw-in-callback',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      await transport.flush()
      expect(headersResolved).toBe(true)
      expect(calls).toEqual([])
    })

    it('sends nothing when reading the user discards the recording', async () => {
      const { calls, fetchImpl } = recordingFetch()
      const transport: ReplayTransport = new ReplayTransport(
        {
          ...makeConfig(fetchImpl),
          getUser: () => {
            if (discards) {
              transport.discard()
            }
            return { id: 'user-a' }
          },
        },
        'sess-discard-in-callback',
        'full',
        null,
        immediateCompression()
      )
      let discards = false
      transport.add(fullSnapshot)
      discards = true
      await transport.flush()
      expect(calls).toEqual([])
    })

    it('reads the user once when that read checks for another user', () => {
      const { fetchImpl } = recordingFetch()
      let reads = 0
      const transport: ReplayTransport = new ReplayTransport(
        {
          ...makeConfig(fetchImpl),
          getUser: () => {
            reads++
            transport.discardOtherUser(true)
            return { id: 'user-a' }
          },
        },
        'sess-check-in-callback',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      reads = 0
      expect(transport.discardOtherUser(true)).toBe(false)
      expect(reads).toBe(1)
      transport.discard()
    })

    it('sends a full buffer once when reading the user records an event', async () => {
      const { calls, fetchImpl } = recordingFetch()
      const onError = vi.fn()
      const transport: ReplayTransport = new ReplayTransport(
        {
          ...makeConfig(fetchImpl),
          getUser: () => {
            transport.add(click)
            return { id: 'user-a' }
          },
          maxBufferBytes: 1,
          onError,
        },
        'sess-recording-callback',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      await transport.flush()
      expect(onError).not.toHaveBeenCalled()
      const events = calls.flatMap((call) => decodeBody(call.init.body).events)
      expect(events.filter((event) => event.type === fullSnapshot.type)).toEqual([fullSnapshot])
      transport.discard()
    })

    it('takes no user snapshot that is due after another snapshot arrived', async () => {
      vi.useFakeTimers()
      try {
        const { fetchImpl } = recordingFetch()
        let user = { id: 'user-a' }
        const takeFullSnapshot = vi.fn(() => {
          transport.add(meta)
          transport.add(fullSnapshot)
        })
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, minSessionDurationMs: 60_000, now: () => Date.now() },
          'sess-late-timer',
          'full',
          null,
          immediateCompression(),
          {},
          { takeFullSnapshot }
        )
        transport.add(fullSnapshot)
        for (const id of ['user-b', 'user-c']) {
          user = { id }
          transport.discardOtherUser(true)
        }
        expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
        transport.add(meta)
        transport.add(fullSnapshot)
        transport.add(click)
        await vi.advanceTimersByTimeAsync(10_000)
        expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
        transport.discard()
      } finally {
        vi.useRealTimers()
      }
    })

    it('limits the snapshots for errors when the user id differs on every read', () => {
      const { fetchImpl } = recordingFetch()
      let reads = 0
      const takeFullSnapshot = vi.fn(() => {
        transport.add(meta)
        transport.add(fullSnapshot)
      })
      const transport: ReplayTransport = new ReplayTransport(
        { ...makeConfig(fetchImpl), getUser: () => ({ id: `user-${String(++reads)}` }) },
        'sess-unstable',
        'full',
        null,
        immediateCompression(),
        {},
        { takeFullSnapshot }
      )
      transport.add(fullSnapshot)
      for (let index = 0; index < 20; index++) {
        transport.discardOtherUser(true)
        transport.add(click)
      }
      expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
      transport.discard()
    })

    it('snapshots the page soon after a user change drops a queued chunk', async () => {
      vi.useFakeTimers()
      try {
        const fetchImpl = vi.fn(async () => new Response(null, { status: 503 })) as unknown as typeof fetch
        let user = { id: 'user-a' }
        const takeFullSnapshot = vi.fn(() => {
          transport.add(meta)
          transport.add(fullSnapshot)
        })
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user, now: () => Date.now(), token: () => user.id },
          'sess-dropped-chunk',
          'full',
          null,
          immediateCompression(),
          {},
          { takeFullSnapshot }
        )
        transport.add(fullSnapshot)
        user = { id: 'user-b' }
        transport.discardOtherUser()
        await vi.advanceTimersByTimeAsync(0)
        const flushed = transport.flush()
        await vi.advanceTimersByTimeAsync(0)
        user = { id: 'user-c' }
        await vi.advanceTimersByTimeAsync(6_000)
        await flushed
        expect(takeFullSnapshot).toHaveBeenCalledTimes(2)
        transport.discard()
      } finally {
        vi.useRealTimers()
      }
    })

    it('snapshots the page for each user when users change in quick succession', async () => {
      vi.useFakeTimers()
      try {
        const { fetchImpl } = recordingFetch()
        let user = { id: 'user-a' }
        const takeFullSnapshot = vi.fn(() => {
          transport.add(meta)
          transport.add(fullSnapshot)
        })
        const transport: ReplayTransport = new ReplayTransport(
          { ...makeConfig(fetchImpl), getUser: () => user },
          'sess-two-switches',
          'full',
          null,
          immediateCompression(),
          {},
          { takeFullSnapshot }
        )
        transport.add(fullSnapshot)
        user = { id: 'user-b' }
        expect(transport.discardOtherUser()).toBe(true)
        await vi.advanceTimersByTimeAsync(0)
        user = { id: 'user-c' }
        expect(transport.discardOtherUser()).toBe(true)
        await vi.advanceTimersByTimeAsync(5_000)
        expect(takeFullSnapshot).toHaveBeenCalledTimes(2)
        transport.discard()
      } finally {
        vi.useRealTimers()
      }
    })

    it('keeps the events when only an anonymous distinct id replaces a user, or the reverse', () => {
      const { fetchImpl } = recordingFetch()
      let user: { id: string } | undefined
      const transport = new ReplayTransport(
        { ...makeConfig(fetchImpl), getDistinctId: () => user?.id ?? 'anonymous-1', getUser: () => user },
        'sess-anonymous',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      user = { id: 'user-a' }
      expect(transport.discardOtherUser()).toBe(false)
      user = undefined
      expect(transport.discardOtherUser()).toBe(false)
      user = { id: 'user-b' }
      expect(transport.discardOtherUser()).toBe(true)
      transport.discard()
    })

    it('calls getUser once for an event when getUser adds an event itself', () => {
      const { fetchImpl } = recordingFetch()
      const getUser = vi.fn(() => {
        transport.add(click)
        return { id: 'user-a' }
      })
      const transport: ReplayTransport = new ReplayTransport(
        { ...makeConfig(fetchImpl), getUser },
        'sess-reentry',
        'full',
        null,
        immediateCompression()
      )
      transport.add(click)
      expect(getUser).toHaveBeenCalledTimes(1)
      transport.discard()
    })

    it('resolves flush() after 30 seconds while the endpoint keeps failing', async () => {
      vi.useFakeTimers()
      try {
        const fetchImpl = vi.fn(async () => new Response(null, { status: 503 })) as unknown as typeof fetch
        const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-bound', 'full', null, immediateCompression())
        transport.add(fullSnapshot)
        const first = transport.flush()
        await vi.advanceTimersByTimeAsync(1_000)
        transport.add(meta)
        transport.add(fullSnapshot)
        const settled = vi.fn()
        const second = transport.flush().then(settled)
        await vi.advanceTimersByTimeAsync(29_999)
        expect(settled).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(settled).toHaveBeenCalledTimes(1)
        await Promise.all([first, second])
        transport.withdraw()
      } finally {
        vi.useRealTimers()
      }
    })

    it('keeps the events from before a sign-in', async () => {
      const { calls, fetchImpl } = recordingFetch()
      const session: { user?: { id: string } } = {}
      const transport = new ReplayTransport(
        { ...makeConfig(fetchImpl), getUser: () => session.user },
        'sess-login',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      session.user = { id: 'user-a' }
      transport.add(click)
      await transport.flush()
      expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, click])
    })

    it('keeps an explicit getDistinctId separate from user.id', async () => {
      const [meta] = await flushChunks({ getDistinctId: () => 'replay-identity', getUser: () => ({ id: 'user-a' }) }, 1)
      expect(meta?.distinctId).toBe('replay-identity')
      expect(meta?.user).toEqual({ id: 'user-a' })
    })

    it('omits user and reports the error when the callback fails', async () => {
      const failure = new Error('user lookup failed')
      const onError = vi.fn()
      const [meta] = await flushChunks(
        {
          getUser: () => {
            throw failure
          },
          onError,
        },
        1
      )
      expect(meta).not.toHaveProperty('user')
      expect(meta?.distinctId).toBe('user-1')
      expect(onError).toHaveBeenCalledWith(failure)
    })

    it('keeps the user of the recorded events when an earlier upload delays delivery', async () => {
      let releaseFirst: ((response: Response) => void) | undefined
      const bodies: BodyInit[] = []
      const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(init?.body as BodyInit)
        if (bodies.length === 1) {
          return new Promise<Response>((resolve) => {
            releaseFirst = resolve
          })
        }
        return { ok: true, status: 202 } as Response
      }) as unknown as typeof fetch
      let user: { id: string } | undefined = { id: 'user-a' }
      const transport = new ReplayTransport(
        { ...makeConfig(fetchImpl), getUser: () => user },
        'sess-queued',
        'full',
        null,
        immediateCompression()
      )

      transport.add(fullSnapshot)
      const firstFlush = transport.flush()
      await vi.waitFor(() => {
        expect(bodies).toHaveLength(1)
      })
      transport.add(click)
      const secondFlush = transport.flush()
      user = { id: 'user-b' }
      releaseFirst?.({ ok: true, status: 202 } as Response)
      await Promise.all([firstFlush, secondFlush])

      expect(bodies.map((body) => decodeBody(body).meta.user)).toEqual([{ id: 'user-a' }, { id: 'user-a' }])
      expect(bodies.map((body) => decodeBody(body).meta.distinctId)).toEqual(['user-a', 'user-a'])
    })

    it('leaves metadata unchanged without getUser', async () => {
      const [meta] = await flushChunks({}, 1)
      expect(meta).not.toHaveProperty('user')
      expect(meta?.distinctId).toBe('user-1')
    })
  })

  it('waits in flush() for chunks that are still queued or in flight', async () => {
    let respond: (() => void) | undefined
    const fetchImpl = vi.fn(
      async () =>
        new Promise<Response>((resolve) => {
          respond = () => {
            resolve({ ok: true, status: 202 } as Response)
          }
        })
    ) as unknown as typeof fetch
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-wait', 'full', null, immediateCompression())
    transport.add(fullSnapshot)
    const first = transport.flush()
    let settled = false
    const second = transport.flush().then(() => {
      settled = true
    })
    await vi.waitFor(() => {
      expect(respond).toBeDefined()
    })
    expect(settled).toBe(false)
    respond?.()
    await Promise.all([first, second])
    expect(settled).toBe(true)
  })

  it('auto-flushes when the buffer crosses maxBufferBytes', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), maxBufferBytes: 80 }, 'sess-cap', 'full', null)
    transport.add(fullSnapshot)
    expect(calls).toHaveLength(0)
    transport.add(click)
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    expect(decodeBody(calls[0]!.init.body).events.map((event) => event.timestamp)).toEqual([1, 2])
    await transport.shutdown()
    expect(calls).toHaveLength(1)
  })

  it('waits until the minimum session duration before uploading', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const transport = timedTransport(fetchImpl, 'sess-minimum', {
        flushIntervalMs: 1_000,
        minSessionDurationMs: 5_000,
      })
      transport.start()
      transport.add(fullSnapshot)

      await transport.flush({ keepalive: true })
      await vi.advanceTimersByTimeAsync(4_999)
      expect(calls).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
      const endOfMinimum = { ...mutation, timestamp: 5_001 }
      transport.add(endOfMinimum)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, endOfMinimum])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards a replay stopped before the minimum session duration', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const transport = timedTransport(fetchImpl, 'sess-short', { minSessionDurationMs: 5_000 })
      transport.start()
      transport.add(fullSnapshot)

      await vi.advanceTimersByTimeAsync(4_999)
      await transport.shutdown()
      await vi.advanceTimersByTimeAsync(1)

      expect(calls).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds a buffer-limit flush until the minimum session duration', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const refreshedSnapshot = { ...fullSnapshot, timestamp: 5_001 }
      const takeFullSnapshot = vi.fn()
      const transport = new ReplayTransport(
        { ...makeConfig(fetchImpl), maxBufferBytes: 80, minSessionDurationMs: 5_000, now: () => Date.now() },
        'sess-short-cap',
        'full',
        null,
        immediateCompression(),
        {},
        { takeFullSnapshot }
      )
      takeFullSnapshot.mockImplementation(() => {
        transport.add(refreshedSnapshot)
      })
      transport.start()
      transport.add(fullSnapshot)
      await vi.advanceTimersByTimeAsync(180)
      transport.add(click)

      expect(calls).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(4_819)
      expect(calls).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(0)
      transport.add({ ...mutation, timestamp: 5_001 })
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(takeFullSnapshot).toHaveBeenCalledOnce()
      expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, refreshedSnapshot])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a failed minimum-duration snapshot refresh without losing the valid prefix', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = recordingFetch()
      const refreshedSnapshot = { ...fullSnapshot, timestamp: 5_001 }
      const takeFullSnapshot = vi.fn()
      const transport = new ReplayTransport(
        { ...makeConfig(fetchImpl), maxBufferBytes: 80, minSessionDurationMs: 5_000, now: () => Date.now() },
        'sess-refresh-retry',
        'full',
        null,
        immediateCompression(),
        {},
        { takeFullSnapshot }
      )
      takeFullSnapshot
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(() => {
          transport.add(refreshedSnapshot)
        })

      transport.start()
      transport.add(fullSnapshot)
      transport.add(click)
      transport.add({ ...mutation, timestamp: 5_001 })

      expect(takeFullSnapshot).toHaveBeenCalledOnce()
      expect(calls).toHaveLength(0)

      // Each event would otherwise serialize the whole page again.
      for (let index = 0; index < 100; index++) {
        transport.add({ ...mutation, timestamp: 5_002 })
      }
      expect(takeFullSnapshot).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(60_000)
      expect(takeFullSnapshot).toHaveBeenCalledOnce()

      transport.add({ ...mutation, timestamp: 5_002 })
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(takeFullSnapshot).toHaveBeenCalledTimes(2)
      expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, refreshedSnapshot])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards a buffer-limit replay stopped before the minimum session duration', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const transport = timedTransport(fetchImpl, 'sess-short-cap', {
        maxBufferBytes: 80,
        minSessionDurationMs: 5_000,
      })
      transport.start()
      transport.add(fullSnapshot)
      await vi.advanceTimersByTimeAsync(180)
      transport.add(click)

      await transport.shutdown()
      await vi.advanceTimersByTimeAsync(4_820)

      expect(calls).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('measures the minimum from a replacement full snapshot', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      { ...makeConfig(fetchImpl), minSessionDurationMs: 5_000 },
      'sess-replaced-anchor',
      'full',
      null,
      immediateCompression()
    )
    const replacementSnapshot = { ...fullSnapshot, timestamp: 4_000 }
    const tooEarly = { ...mutation, timestamp: 5_001 }
    const endOfMinimum = { ...mutation, timestamp: 9_000 }

    transport.start()
    transport.add(fullSnapshot)
    transport.add(replacementSnapshot)
    transport.add(tooEarly)
    await transport.flush()
    expect(calls).toHaveLength(0)

    transport.add(endOfMinimum)
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    expect(decodeBody(calls[0]!.init.body).events).toEqual([replacementSnapshot, tooEarly, endOfMinimum])
    await transport.shutdown()
  })

  it('uses UTF-8 bytes rather than UTF-16 code units for the buffer threshold', async () => {
    const event = { ...click, data: { text: 'é🚀'.repeat(20) } } satisfies RrwebEvent
    const json = JSON.stringify(event)
    const utf8Bytes = strToU8(json).byteLength
    expect(utf8Bytes).toBeGreaterThan(json.length)

    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), maxBufferBytes: utf8Bytes }, 'sess-utf8', 'full', null)
    transport.add(event)
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    await transport.shutdown()
  })

  it('increments seq on each non-empty flush', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-1', 'full', null)
    transport.add(fullSnapshot)
    await transport.flush()
    await transport.flush()
    transport.add(click)
    await transport.flush()
    expect(calls.map((call) => call.url)).toEqual([
      'https://app.example.com/replay-proxy/sess-1?seq=0',
      'https://app.example.com/replay-proxy/sess-1?seq=1',
    ])
  })

  it('backs off background uploads while idle and resumes quickly on user activity', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const transport = timedTransport(fetchImpl, 'sess-adaptive')
      transport.start()
      transport.add(fullSnapshot)
      await vi.advanceTimersByTimeAsync(5_000)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })

      vi.setSystemTime(31_000)
      transport.add(mutation)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(calls).toHaveLength(1)

      transport.add(click)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(2)
      })
      expect(decodeBody(calls[1]!.init.body).events).toEqual([mutation, click])

      vi.setSystemTime(72_000)
      transport.add(mutation)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(calls).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(3)
      })
      expect(decodeBody(calls[2]!.init.body).events).toEqual([mutation])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses a five-minute cadence after five minutes without activity', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const transport = timedTransport(fetchImpl, 'sess-deep-idle')
      transport.start()

      vi.setSystemTime(5 * 60_000)
      transport.add(mutation)
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
      expect(calls).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(decodeBody(calls[0]!.init.body).events).toEqual([mutation])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not postpone a deep-idle upload when more background events arrive', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const transport = timedTransport(fetchImpl, 'sess-deep-idle-deadline')
      transport.start()

      vi.setSystemTime(5 * 60_000)
      transport.add(mutation)
      await vi.advanceTimersByTimeAsync(4 * 60_000)
      const laterMutation = { ...mutation, timestamp: 4 }
      transport.add(laterMutation)

      await vi.advanceTimersByTimeAsync(60_000 - 1)
      expect(calls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(decodeBody(calls[0]!.init.body).events).toEqual([mutation, laterMutation])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores the active cadence when activity resumes during deep idle', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const transport = timedTransport(fetchImpl, 'sess-deep-idle-activity')
      transport.start()

      vi.setSystemTime(5 * 60_000)
      transport.add(mutation)
      await vi.advanceTimersByTimeAsync(60_000)
      transport.add(click)

      await vi.advanceTimersByTimeAsync(4_999)
      expect(calls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(decodeBody(calls[0]!.init.body).events).toEqual([mutation, click])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes at the buffer limit during deep idle without a later timer upload', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const maxBufferBytes = strToU8(JSON.stringify(fullSnapshot)).byteLength + strToU8(JSON.stringify(mutation)).byteLength
      const transport = timedTransport(fetchImpl, 'sess-deep-idle-cap', { maxBufferBytes })
      transport.start()

      vi.setSystemTime(5 * 60_000)
      transport.add(fullSnapshot)
      transport.add(mutation)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, mutation])

      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(calls).toHaveLength(1)
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not shorten a configured flush interval while idle', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(31_000)
      const { calls, fetchImpl } = recordingFetch()
      const transport = timedTransport(fetchImpl, 'sess-slow-cadence', { flushIntervalMs: 90_000 })
      transport.start()
      vi.setSystemTime(62_000)
      transport.add(mutation)

      await vi.advanceTimersByTimeAsync(89_999)
      expect(calls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(decodeBody(calls[0]!.init.body).events).toEqual([mutation])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ReplayTransport retries', () => {
  it('retries transient failures', async () => {
    let attempts = 0
    const fetchImpl = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) {
        throw new Error('network down')
      }
      return { ok: true, status: 202 } as Response
    }) as unknown as typeof fetch
    const onError = vi.fn()
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-r', 'full', null)
    transport.add(fullSnapshot)
    await transport.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(onError).not.toHaveBeenCalled()
  })

  it('does not retry 4xx responses and reports the error', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 400 }) as Response) as unknown as typeof fetch
    const onError = vi.fn()
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-r', 'full', null)
    transport.add(fullSnapshot)
    await transport.flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('does not retry keepalive flushes', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down')
    }) as unknown as typeof fetch
    const onError = vi.fn()
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-r', 'full', null)
    transport.add(fullSnapshot)
    await transport.flush({ keepalive: true })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('aborts a stalled lifecycle upload and releases flush completion', async () => {
    vi.useFakeTimers()
    try {
      let uploadSignal: AbortSignal | undefined
      const fetchImpl = vi.fn(
        async (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            uploadSignal = init?.signal ?? undefined
            uploadSignal?.addEventListener(
              'abort',
              () => {
                const reason: unknown = uploadSignal?.reason
                reject(reason instanceof Error ? reason : new Error('replay upload aborted'))
              },
              { once: true }
            )
          })
      ) as unknown as typeof fetch
      const onError = vi.fn()
      const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-timeout', 'full', null)
      transport.add(fullSnapshot)

      const flush = transport.flush({ keepalive: true })
      await vi.advanceTimersByTimeAsync(REPLAY_UPLOAD_TIMEOUT_MS)
      await flush

      expect(uploadSignal?.aborted).toBe(true)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledOnce()
      const reported = onError.mock.calls[0]?.[0] as ReplayUploadError
      expect(reported).toBeInstanceOf(ReplayUploadError)
      expect(reported).toMatchObject({ reason: 'unconfirmed', seq: 0 })
      expect((reported.cause as Error).message).toBe('replay upload timed out after 10000ms')
      expect(isBranded(reported)).toBe(true)
      expect(isBranded(reported.cause)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts a keepalive flush while an ordinary upload is still in flight', async () => {
    let releaseFirst: ((response: Response) => void) | undefined
    let callCount = 0
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirst = resolve
        })
      }
      return { ok: true, status: 202 } as Response
    })
    const fetchImpl = fetchMock as unknown as typeof fetch
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-pagehide', 'full', null)
    transport.add(fullSnapshot)
    const ordinaryFlush = transport.flush()
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    transport.add(click)
    const keepaliveFlush = transport.flush({ keepalive: true })
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })
    expect(fetchMock.mock.calls[1]?.[1]?.keepalive).toBe(true)

    releaseFirst?.({ ok: true, status: 202 } as Response)
    await Promise.all([ordinaryFlush, keepaliveFlush])
  })

  it('batches highly compressible events using their encoded size', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const sessionAttributes = { account_tier: 'pro', beta_user: true }
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-large', 'full', null, undefined, sessionAttributes)
    const largeEvent = {
      type: EventType.IncrementalSnapshot,
      data: { text: 'x'.repeat(50_000) },
      timestamp: 10,
    } satisfies RrwebEvent
    transport.add({ ...largeEvent, timestamp: 10 })
    transport.add({ ...largeEvent, timestamp: 20 })
    transport.add({ ...largeEvent, timestamp: 30 })

    await transport.flush({ keepalive: true })

    expect(calls.map((call) => call.url)).toEqual(['https://app.example.com/replay-proxy/sess-large?seq=0'])
    expect(calls.map((call) => call.init.keepalive)).toEqual([true])
    expect(calls.map((call) => decodeBody(call.init.body).events.map((event) => event.timestamp))).toEqual([[10, 20, 30]])
    expect(decodeBody(calls[0]!.init.body).meta.sessionAttributes).toEqual(sessionAttributes)
  })
})

describe('ReplayTransport compression fallback', () => {
  it('recovers from an async gzip setup throw, memoizes it, and preserves both envelopes', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const asyncGzip = vi.fn(() => {
      throw new Error('native compression unavailable')
    }) as (input: Uint8Array) => Promise<Uint8Array>
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-csp', 'full', null, { gzip: asyncGzip, gzipSync })

    transport.add(fullSnapshot)
    await transport.flush()
    transport.add(click)
    await transport.flush()

    expect(asyncGzip).toHaveBeenCalledTimes(1)
    expect(calls.map((call) => decodeBody(call.init.body).events)).toEqual([[fullSnapshot], [click]])
  })

  it('recovers from an async gzip rejection without reporting it', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const onError = vi.fn()
    const asyncGzip = vi.fn(async () => {
      throw new Error('native stream failed')
    })
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-csp', 'full', null, {
      gzip: asyncGzip,
      gzipSync,
    })
    transport.add(fullSnapshot)
    await transport.flush()

    expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot])
    expect(onError).not.toHaveBeenCalled()
  })

  it.each(['missing', 'constructor failure', 'stream failure'] as const)('falls back when native compression has %s', async (failure) => {
    const native = vi.fn(function () {
      if (failure === 'constructor failure') {
        throw new Error('unsupported')
      }
      return new TransformStream({
        transform() {
          throw new Error('stream failed')
        },
      })
    })
    vi.stubGlobal('CompressionStream', failure === 'missing' ? undefined : native)
    try {
      const { calls, fetchImpl } = recordingFetch()
      const onError = vi.fn()
      const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-native', 'full', null)
      transport.add(fullSnapshot)
      await transport.flush()
      transport.add(click)
      await transport.flush()
      expect(calls.map((call) => decodeBody(call.init.body).events)).toEqual([[fullSnapshot], [click]])
      expect(onError).not.toHaveBeenCalled()
      expect(native).toHaveBeenCalledTimes(failure === 'missing' ? 0 : 1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports once and sends nothing when async and sync compression both fail', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const onError = vi.fn()
    const asyncGzip = vi.fn(() => {
      throw new Error('native compression failed')
    }) as (input: Uint8Array) => Promise<Uint8Array>
    const syncGzip = vi.fn(() => {
      throw new Error('sync compressor failed')
    }) as unknown as typeof gzipSync
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-csp', 'full', null, {
      gzip: asyncGzip,
      gzipSync: syncGzip,
    })
    transport.add(fullSnapshot)

    await expect(transport.flush()).resolves.toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('ReplayTransport lifecycle keepalive budget', () => {
  it('starts an admitted contiguous prefix before responses and sends excess once without keepalive', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const releases: (() => void)[] = []
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      return new Response(null, { status: 202 })
    }) as unknown as typeof fetch
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-budget', 'full', null, immediateCompression())
    transport.add(largeEvent(10, 1))
    transport.add(largeEvent(20, 2))
    transport.add(largeEvent(30, 3))

    const flush = transport.flush({ keepalive: true })
    await vi.waitFor(() => {
      expect(calls).toHaveLength(3)
    })
    const sizes = calls.map((call) => (call.init.body as Uint8Array).byteLength)
    expect(calls.map((call) => call.init.keepalive)).toEqual([true, true, false])
    expect(sizes[0]! + sizes[1]!).toBeLessThanOrEqual(48_000)
    expect(sizes[0]! + sizes[1]! + sizes[2]!).toBeGreaterThan(48_000)
    expect(calls.map((call) => call.url)).toEqual([
      'https://app.example.com/replay-proxy/sess-budget?seq=0',
      'https://app.example.com/replay-proxy/sess-budget?seq=1',
      'https://app.example.com/replay-proxy/sess-budget?seq=2',
    ])
    expect(calls.map((call) => decodeBody(call.init.body).events.map((event) => event.timestamp))).toEqual([[10], [20], [30]])

    for (const release of releases) {
      release()
    }
    await flush
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('shares reservations across overlapping flushes and reclaims them only after response-body cancellation', async () => {
    let releaseCancellation!: () => void
    const cancellationGate = new Promise<void>((resolve) => {
      releaseCancellation = resolve
    })
    const keepaliveFlags: (boolean | undefined)[] = []
    let heldResponses = 0
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      keepaliveFlags.push(init?.keepalive)
      if (heldResponses < 3) {
        heldResponses += 1
        return new Response(
          new ReadableStream({
            cancel: async () => cancellationGate,
          }),
          { status: 202 }
        )
      }
      return new Response(null, { status: 202 })
    }) as unknown as typeof fetch
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-overlap', 'full', null, immediateCompression())

    transport.add(largeEvent(10, 1))
    transport.add(largeEvent(20, 2))
    const first = transport.flush({ keepalive: true })
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })
    transport.add(largeEvent(30, 3))
    const overlapping = transport.flush({ keepalive: true })
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })
    expect(keepaliveFlags).toEqual([true, false])

    releaseCancellation()
    await Promise.all([first, overlapping])
    transport.add(largeEvent(40, 4))
    await transport.flush({ keepalive: true })
    expect(keepaliveFlags).toEqual([true, false, true])
  })

  it('retains a reservation when response completion cannot be confirmed', async () => {
    const keepaliveFlags: (boolean | undefined)[] = []
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      keepaliveFlags.push(init?.keepalive)
      return new Response(
        new ReadableStream({
          cancel: () => {
            throw new Error('completion unknown')
          },
        }),
        { status: 202 }
      )
    }) as unknown as typeof fetch
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-unknown', 'full', null, immediateCompression())
    transport.add(largeEvent(10, 1))
    transport.add(largeEvent(20, 2))
    await transport.flush({ keepalive: true })
    transport.add(largeEvent(30, 3))
    await transport.flush({ keepalive: true })
    expect(keepaliveFlags).toEqual([true, false])
  })

  it.each(['credentials', 'network'] as const)('reclaims pre-completion capacity after %s failure', async (failure) => {
    const keepaliveFlags: (boolean | undefined)[] = []
    let attempts = 0
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      keepaliveFlags.push(init?.keepalive)
      attempts += 1
      if (failure === 'network' && attempts === 1) {
        throw new Error('network down')
      }
      return new Response(null, { status: 202 })
    }) as unknown as typeof fetch
    const headers = vi.fn(async () => {
      attempts += failure === 'credentials' ? 1 : 0
      if (failure === 'credentials' && attempts === 1) {
        throw new Error('credentials unavailable')
      }
      return {}
    })
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), headers }, 'sess-reclaim', 'full', null, immediateCompression())

    transport.add(largeEvent(10, 1))
    await transport.flush({ keepalive: true })
    // The lost first chunk requires a new anchor before later events upload.
    transport.add(fullSnapshot)
    transport.add(largeEvent(20, 2))
    await transport.flush({ keepalive: true })
    expect(keepaliveFlags).toHaveLength(failure === 'network' ? 2 : 1)
    expect(keepaliveFlags.at(-1)).toBe(true)
  })

  it('attempts an over-budget lifecycle 429 once and reports it once', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL, _init?: RequestInit) => new Response(null, { status: 429, headers: { 'retry-after': '1' } })
    )
    const fetchImpl = fetchMock as unknown as typeof fetch
    const onError = vi.fn()
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-once', 'full', null, immediateCompression())
    transport.add(largeEvent(10, 1, 70_000))
    await transport.flush({ keepalive: true })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[1]?.keepalive).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
  })
})

describe('ReplayTransport Retry-After policy', () => {
  async function expectRetryAfter(header: string | null, delayMs: number, now = '1994-11-06T08:49:36.000Z'): Promise<void> {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(now))
    try {
      let attempts = 0
      const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => {
        attempts += 1
        return attempts === 1
          ? new Response(null, header === null ? { status: 429 } : { status: 429, headers: { 'retry-after': header } })
          : new Response(null, { status: 202 })
      })
      const fetchImpl = fetchMock as unknown as typeof fetch
      const sessionAttributes = { account_tier: 'pro' }
      const transport = new ReplayTransport(
        makeConfig(fetchImpl),
        'sess-retry-after',
        'full',
        null,
        immediateCompression(),
        sessionAttributes
      )
      transport.add(fullSnapshot)
      const flush = transport.flush()
      await vi.advanceTimersByTimeAsync(0)
      if (delayMs > 0) {
        expect(fetchImpl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(delayMs - 1)
        expect(fetchImpl).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
      } else {
        expect(fetchImpl).toHaveBeenCalledTimes(2)
      }
      await flush
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls.map((call) => decodeBody(call[1]?.body).meta.sessionAttributes)).toEqual([
        sessionAttributes,
        sessionAttributes,
      ])
    } finally {
      vi.useRealTimers()
    }
  }

  it.each([
    ['1', 1_000],
    ['Sun, 06 Nov 1994 08:49:37 GMT', 1_000],
    ['Sunday, 06-Nov-94 08:49:37 GMT', 1_000],
    ['Sun Nov  6 08:49:37 1994', 1_000],
    // A past date or zero must not skip the backoff.
    ['Sun, 06 Nov 1994 08:49:35 GMT', 500],
    ['0', 500],
  ] as const)('honors Retry-After %s', async (header, delayMs) => {
    await expectRetryAfter(header, delayMs)
  })

  it('applies the RFC850 more-than-50-years rollback', async () => {
    await expectRetryAfter('Sunday, 06-Nov-77 08:49:37 GMT', 500, '2026-07-13T00:00:00.000Z')
  })

  it.each(['Sun, 31 Feb 1994 08:49:37 GMT', '1994-11-06T08:49:37Z', 'tomorrow', '+1', '1.5', '999999999999999999999999999999'])(
    'uses ordinary backoff for invalid Retry-After %s',
    async (header) => {
      await expectRetryAfter(header, 500)
    }
  )

  it('honors Retry-After beyond ten seconds while it fits the retry budget', async () => {
    await expectRetryAfter('11', 11_000)
  })

  it('keeps backing off when a rate-limited endpoint keeps sending Retry-After: 0', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(async () => new Response(null, { status: 429, headers: { 'retry-after': '0' } })) as unknown as typeof fetch
      const onError = vi.fn()
      const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-zero', 'full', null, immediateCompression())
      transport.add(fullSnapshot)
      const flush = transport.flush()
      await vi.advanceTimersByTimeAsync(30_000)
      await flush

      expect(fetchImpl).toHaveBeenCalledTimes(7)
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'unconfirmed', seq: 0, status: 429 }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps the last attempt so a chunk settles within the retry budget', async () => {
    vi.useFakeTimers()
    try {
      let attempts = 0
      const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        attempts += 1
        if (attempts === 1) {
          return new Response(null, { status: 429, headers: { 'retry-after': '29' } })
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'))
          })
        })
      }) as unknown as typeof fetch
      const onError = vi.fn()
      const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-cap', 'full', null, immediateCompression())
      transport.add(fullSnapshot)
      let settled = false
      const flush = transport.flush().then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(29_999)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await flush

      expect(settled).toBe(true)
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'unconfirmed', seq: 0 }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry early when Retry-After exceeds the remaining retry budget', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(async () => new Response(null, { status: 429, headers: { 'retry-after': '31' } })) as unknown as typeof fetch
      const onError = vi.fn()
      const transport = new ReplayTransport({ ...makeConfig(fetchImpl), onError }, 'sess-long', 'full', null, immediateCompression())
      transport.add(fullSnapshot)
      await transport.flush()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'unconfirmed', seq: 0, status: 429 }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off exponentially, exhausts the 30s budget, and refreshes credentials', async () => {
    vi.useFakeTimers()
    try {
      const bodies: Uint8Array[] = []
      const urls: string[] = []
      const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
        urls.push(String(url))
        bodies.push(init?.body as Uint8Array)
        return new Response(null, { status: 429 })
      }) as unknown as typeof fetch
      const token = vi.fn(async () => 'fresh-token')
      const headers = vi.fn(async () => ({ 'X-Attempt': String(token.mock.calls.length + 1) }))
      const onError = vi.fn()
      const transport = new ReplayTransport(
        { ...makeConfig(fetchImpl), token, headers, onError },
        'sess-exhausted',
        'full',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      const flush = transport.flush()
      // Attempts at 0, 0.5, 1.5, 3.5, 7.5, 15.5 and 23.5 seconds; the next 8s wait would pass 30s.
      const attemptTimes = [500, 1_500, 3_500, 7_500, 15_500, 23_500]
      let elapsed = 0
      for (const [index, attemptTime] of attemptTimes.entries()) {
        // eslint-disable-next-line no-await-in-loop -- each step checks the schedule before the next attempt.
        await vi.advanceTimersByTimeAsync(attemptTime - elapsed - 1)
        expect(fetchImpl).toHaveBeenCalledTimes(index + 1)
        // eslint-disable-next-line no-await-in-loop -- each step checks the schedule before the next attempt.
        await vi.advanceTimersByTimeAsync(1)
        expect(fetchImpl).toHaveBeenCalledTimes(index + 2)
        elapsed = attemptTime
      }
      await flush

      expect(fetchImpl).toHaveBeenCalledTimes(7)
      expect(token).toHaveBeenCalledTimes(7)
      expect(headers).toHaveBeenCalledTimes(7)
      expect(urls).toEqual(Array(7).fill('https://app.example.com/replay-proxy/sess-exhausted?seq=0'))
      expect(bodies.map((body) => Array.from(body))).toEqual(Array(7).fill(Array.from(bodies[0]!)))
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'unconfirmed', seq: 0, status: 429 }))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ReplayTransport buffer mode', () => {
  it('preserves observed session duration across periodic checkout snapshots', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      { ...makeConfig(fetchImpl), minSessionDurationMs: 180_000 },
      'sess-long-minimum',
      'buffer',
      null,
      immediateCompression()
    )
    const checkoutSnapshot = { ...fullSnapshot, timestamp: 120_001 }
    const qualifyingEvent = { ...mutation, timestamp: 180_001 }

    transport.add(fullSnapshot)
    transport.add(checkoutSnapshot)
    transport.add(qualifyingEvent)
    expect(calls).toHaveLength(0)

    await transport.triggerFlush()

    expect(calls).toHaveLength(1)
    expect(decodeBody(calls[0]!.init.body).events).toEqual([checkoutSnapshot, qualifyingEvent])
    await transport.shutdown()
  })

  it('waits until the minimum session duration after error promotion', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { calls, fetchImpl } = recordingFetch()
      const transport = new ReplayTransport(
        {
          ...makeConfig(fetchImpl),
          minSessionDurationMs: 5_000,
          now: () => Date.now(),
        },
        'sess-short-error',
        'buffer',
        null,
        immediateCompression()
      )
      transport.add(fullSnapshot)
      await vi.advanceTimersByTimeAsync(1_000)

      await transport.triggerFlush()
      await vi.advanceTimersByTimeAsync(3_999)
      expect(calls).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(0)
      const endOfMinimum = { ...mutation, timestamp: 5_001 }
      transport.add(endOfMinimum)
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1)
      })
      expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, endOfMinimum])
      await transport.shutdown()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-anchors a capped error buffer when it is promoted', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const refreshedSnapshot = { ...fullSnapshot, timestamp: 5_001 }
    const takeFullSnapshot = vi.fn()
    const transport = new ReplayTransport(
      { ...makeConfig(fetchImpl), maxBufferBytes: 80, minSessionDurationMs: 5_000 },
      'sess-capped-error',
      'buffer',
      null,
      immediateCompression(),
      {},
      { takeFullSnapshot }
    )
    takeFullSnapshot.mockImplementation(() => {
      transport.add(refreshedSnapshot)
    })

    transport.add(fullSnapshot)
    transport.add(click)
    transport.add({ ...mutation, timestamp: 5_001 })
    await transport.triggerFlush()

    expect(takeFullSnapshot).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(1)
    expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, refreshedSnapshot])
    await transport.shutdown()
  })

  it('does not upload until triggered', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-2', 'buffer', null)
    transport.add(fullSnapshot)
    transport.add(click)
    await transport.flush()
    expect(calls).toHaveLength(0)

    await transport.triggerFlush()
    expect(calls).toHaveLength(1)
    expect(decodeBody(calls[0]!.init.body).events).toHaveLength(2)
  })

  it('drops buffered events before the latest full snapshot', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'sess-3', 'buffer', null)
    const latestMeta = {
      ...meta,
      data: { href: 'https://app.example.com/latest', height: 720, width: 1_280 },
      timestamp: 9,
    }
    transport.add(meta)
    transport.add(fullSnapshot)
    transport.add(click)
    transport.add(latestMeta)
    transport.add({ ...fullSnapshot, timestamp: 10 })
    await transport.triggerFlush()
    const envelope = decodeBody(calls[0]!.init.body)
    expect(envelope.events.map((event) => event.timestamp)).toEqual([9, 10])
    expect(envelope.meta.urls).toEqual(['https://app.example.com/latest'])
  })

  it('keeps the earliest contiguous incrementals within the buffer cap', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const firstIncremental = { ...click, timestamp: 2 }
    const secondIncremental = { ...click, timestamp: 3 }
    const maxBufferBytes = strToU8(JSON.stringify(fullSnapshot)).byteLength + strToU8(JSON.stringify(firstIncremental)).byteLength
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), maxBufferBytes }, 'sess-cap-buffer', 'buffer', null)
    transport.add(click)
    transport.add(fullSnapshot)
    transport.add(firstIncremental)
    transport.add(secondIncremental)

    await transport.triggerFlush()

    expect(decodeBody(calls[0]!.init.body).events.map((event) => event.timestamp)).toEqual([1, 2])
  })

  it('drops incremental events that exceed the cap and retains an oversized anchor alone', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const oversizedIncremental = { ...click, timestamp: 4, data: { text: 'x'.repeat(100) } }
    const transport = new ReplayTransport({ ...makeConfig(fetchImpl), maxBufferBytes: 10 }, 'sess-oversized', 'buffer', null)
    transport.add(oversizedIncremental)
    transport.add(fullSnapshot)
    transport.add(oversizedIncremental)
    await transport.triggerFlush()

    expect(decodeBody(calls[0]!.init.body).events.map((event) => event.timestamp)).toEqual([1])
  })
})

describe('ReplayTransport sequence persistence', () => {
  it('resumes seq across page loads for the same session id', async () => {
    const storage = memoryStorage()
    const { calls, fetchImpl } = recordingFetch()
    const page1 = new ReplayTransport(makeConfig(fetchImpl), 'S', 'full', storage)
    page1.add(fullSnapshot)
    await page1.flush()
    page1.add(click)
    await page1.flush()

    const page2 = new ReplayTransport(makeConfig(fetchImpl), 'S', 'full', storage)
    page2.add(fullSnapshot)
    await page2.flush()

    expect(calls.map((call) => call.url)).toEqual([
      'https://app.example.com/replay-proxy/S?seq=0',
      'https://app.example.com/replay-proxy/S?seq=1',
      'https://app.example.com/replay-proxy/S?seq=2',
    ])
    expect(storage.getItem(SEQ_STORAGE_KEY)).toBe(JSON.stringify({ id: 'S', seq: 3 }))
  })
})

describe('ReplayTransport shared sequence record', () => {
  function sequenceRecord(log: string[], initialSeq: number, accept: (seq: number) => boolean = () => true) {
    const onFailure = vi.fn()
    return {
      binding: {
        initialSeq,
        write: (seq: number) => {
          log.push(`write:${String(seq)}`)
          return accept(seq)
        },
        onFailure,
      },
      onFailure,
    }
  }

  function loggingFetch(log: string[]) {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      log.push(`fetch:${new URL(String(url)).search}`)
      return { ok: true, status: 202 } as Response
    }) as unknown as typeof fetch
    return fetchImpl
  }

  it('starts at the shared sequence and confirms each reservation before the chunk is sent', async () => {
    const log: string[] = []
    const { binding, onFailure } = sequenceRecord(log, 5)
    const transport = new ReplayTransport(
      makeConfig(loggingFetch(log)),
      'R',
      'full',
      memoryStorage(),
      immediateCompression(),
      {},
      {
        sequenceRecord: binding,
      }
    )

    transport.add(fullSnapshot)
    await transport.flush()
    transport.add(click)
    await transport.flush()

    expect(log).toEqual(['write:6', 'fetch:?seq=5', 'write:7', 'fetch:?seq=6'])
    expect(onFailure).not.toHaveBeenCalled()
  })

  it('sends nothing more under the recording after the record rejects a reservation', async () => {
    const log: string[] = []
    const { binding, onFailure } = sequenceRecord(log, 0, (seq) => seq < 2)
    const transport = new ReplayTransport(
      makeConfig(loggingFetch(log)),
      'R',
      'full',
      memoryStorage(),
      immediateCompression(),
      {},
      {
        sequenceRecord: binding,
      }
    )

    transport.add(fullSnapshot)
    await transport.flush()
    transport.add(click)
    await transport.flush()
    transport.add(mutation)
    await transport.flush()

    expect(log).toEqual(['write:1', 'fetch:?seq=0', 'write:2'])
    expect(onFailure).toHaveBeenCalledTimes(1)
  })

  it('sends no keepalive chunk when the record rejects its reservation', async () => {
    const log: string[] = []
    const { binding, onFailure } = sequenceRecord(log, 3, () => false)
    const transport = new ReplayTransport(
      makeConfig(loggingFetch(log)),
      'R',
      'full',
      memoryStorage(),
      immediateCompression(),
      {},
      {
        sequenceRecord: binding,
      }
    )

    transport.add(fullSnapshot)
    await transport.flush({ keepalive: true })

    expect(log).toEqual(['write:4'])
    expect(onFailure).toHaveBeenCalledTimes(1)
  })
})

describe('ReplayTransport awaiting its sequence binding', () => {
  function binding(log: string[], initialSeq: number) {
    return {
      initialSeq,
      write: (seq: number) => {
        log.push(`write:${String(seq)}`)
        return true
      },
      onFailure: vi.fn(),
    }
  }

  it('reserves and sends nothing before bind, then sends the buffered events at the bound sequence', async () => {
    const log: string[] = []
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      makeConfig(fetchImpl),
      'R',
      'full',
      memoryStorage(),
      immediateCompression(),
      {},
      {
        awaitBinding: true,
      }
    )

    transport.add(meta)
    transport.add(fullSnapshot)
    transport.add(click)
    await transport.flush()
    expect(calls).toEqual([])
    expect(log).toEqual([])
    expect(transport.canResumeSequence()).toBe(true)

    transport.bind(binding(log, 4))
    await transport.flush()

    expect(log).toEqual(['write:5'])
    expect(calls.map((call) => call.url)).toEqual(['https://app.example.com/replay-proxy/R?seq=4'])
    expect(decodeBody(calls[0]?.init.body).events.map((event) => event.type)).toEqual([
      EventType.Meta,
      EventType.FullSnapshot,
      EventType.IncrementalSnapshot,
    ])
  })

  it('sends nothing when a user-activity release happens before bind', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const takeFullSnapshot = vi.fn()
    const transport = new ReplayTransport(
      makeConfig(fetchImpl),
      'R',
      'full',
      memoryStorage(),
      immediateCompression(),
      {},
      {
        awaitBinding: true,
        holdUntilActivity: true,
        takeFullSnapshot,
      }
    )

    transport.add(fullSnapshot)
    transport.releaseHeld(takeFullSnapshot)
    transport.add(click)
    await transport.flush()

    expect(calls).toEqual([])
  })

  it('owes nothing at shutdown before bind', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      makeConfig(fetchImpl),
      'R',
      'full',
      memoryStorage(),
      immediateCompression(),
      {},
      {
        awaitBinding: true,
      }
    )

    transport.add(fullSnapshot)
    await transport.shutdown({ keepalive: true })
    transport.bind(binding([], 0))
    await transport.flush()

    expect(calls).toEqual([])
  })

  it('takes a fresh snapshot at bind when the pending buffer dropped events', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const takeFullSnapshot = vi.fn()
    const config = { ...makeConfig(fetchImpl), maxBufferBytes: 200 }
    const transport = new ReplayTransport(
      config,
      'R',
      'full',
      memoryStorage(),
      immediateCompression(),
      {},
      {
        awaitBinding: true,
        takeFullSnapshot,
      }
    )

    transport.add(fullSnapshot)
    transport.add({ ...mutation, data: { source: IncrementalSource.Mutation, text: 'x'.repeat(500) } })
    transport.bind(binding([], 0))

    expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
  })
})

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    clear: () => {
      values.clear()
    },
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => {
      values.delete(key)
    },
    setItem: (key, value) => {
      values.set(key, value)
    },
    get length() {
      return values.size
    },
  }
}

describe('ReplayTransport upload recovery', () => {
  const anchorMeta: RrwebEvent = { ...meta, timestamp: 100 }
  const anchorSnapshot: RrwebEvent = { ...fullSnapshot, timestamp: 101 }

  function scriptedFetch(respond: (seq: number, attempt: number) => Response | Promise<Response>) {
    const calls: { seq: number; body: Uint8Array }[] = []
    const attempts = new Map<number, number>()
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const seq = Number(new URL(String(url)).searchParams.get('seq'))
      const attempt = (attempts.get(seq) ?? 0) + 1
      attempts.set(seq, attempt)
      calls.push({ seq, body: init?.body as Uint8Array })
      return respond(seq, attempt)
    }) as unknown as typeof fetch
    return { calls, fetchImpl }
  }

  function accepted(): Response {
    return new Response(null, { status: 202 })
  }

  function recoveringTransport(
    fetchImpl: typeof fetch,
    overrides: Partial<ResolvedSessionReplayConfig> = {},
    compression = immediateCompression(),
    onPermanentRejection?: () => void
  ) {
    const onError = vi.fn()
    const holder: { transport?: ReplayTransport } = {}
    const takeFullSnapshot = vi.fn(() => {
      holder.transport!.add(anchorMeta)
      holder.transport!.add(anchorSnapshot)
    })
    const transport = new ReplayTransport(
      { ...makeConfig(fetchImpl), now: () => Date.now(), onError, ...overrides },
      'sess-recover',
      'full',
      null,
      compression,
      {},
      { takeFullSnapshot, ...(onPermanentRejection === undefined ? {} : { onPermanentRejection }) }
    )
    holder.transport = transport
    return { onError, takeFullSnapshot, transport }
  }

  function timestamps(body: Uint8Array): number[] {
    return decodeBody(body as BodyInit).events.map((event) => event.timestamp)
  }

  it('reports an exhausted chunk and re-anchors before later events upload', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((seq) => {
        if (seq === 1) {
          throw new TypeError('Failed to fetch')
        }
        return accepted()
      })
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      await transport.flush()
      transport.add(mutation)
      const lost = transport.flush()
      await vi.advanceTimersByTimeAsync(10_000)
      // Recorded while seq=1 is still retrying, so it depends on the lost chunk.
      transport.add({ ...mutation, timestamp: 50 })
      await vi.advanceTimersByTimeAsync(20_000)
      await lost

      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ droppedSeqs: [], name: 'ReplayUploadError', reason: 'unconfirmed', seq: 1, sessionId: 'sess-recover' })
      )
      expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
      transport.add({ ...click, timestamp: 102 })
      await transport.flush()

      const delivered = calls.filter((call) => call.seq !== 1)
      expect(delivered.map((call) => call.seq)).toEqual([0, 2])
      expect(timestamps(delivered[1]!.body)).toEqual([100, 101, 102])
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a lost acknowledgement with the same seq and bytes', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((_seq, attempt) => {
        if (attempt === 1) {
          throw new TypeError('Failed to fetch')
        }
        return accepted()
      })
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      const flush = transport.flush()
      await vi.advanceTimersByTimeAsync(500)
      await flush
      await vi.advanceTimersByTimeAsync(0)

      expect(calls.map((call) => call.seq)).toEqual([0, 0])
      expect(Array.from(calls[1]!.body)).toEqual(Array.from(calls[0]!.body))
      expect(onError).not.toHaveBeenCalled()
      expect(takeFullSnapshot).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([408, 425, 429, 500, 502, 503])('retries status %i', async (status) => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((_seq, attempt) => (attempt === 1 ? new Response(null, { status }) : accepted()))
      const { onError, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      const flush = transport.flush()
      await vi.advanceTimersByTimeAsync(499)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await flush

      expect(calls).toHaveLength(2)
      expect(onError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('honors Retry-After on 503', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((_seq, attempt) =>
        attempt === 1 ? new Response(null, { status: 503, headers: { 'retry-after': '2' } }) : accepted()
      )
      const { transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      const flush = transport.flush()
      await vi.advanceTimersByTimeAsync(1_999)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await flush
      expect(calls).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry a chunk-scoped 413 and re-anchors', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch(() => new Response(null, { status: 413 }))
      const onPermanentRejection = vi.fn()
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl, {}, undefined, onPermanentRejection)
      transport.add(fullSnapshot)
      await transport.flush()
      await vi.advanceTimersByTimeAsync(0)

      expect(calls).toHaveLength(1)
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'rejected', seq: 0, status: 413 }))
      expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
      expect(onPermanentRejection).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([400, 401, 402, 403, 404, 409, 422])('stops sending and resyncing after a permanent %i rejection', async (status) => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch(() => new Response(null, { status }))
      const onPermanentRejection = vi.fn()
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl, {}, undefined, onPermanentRejection)
      transport.add(fullSnapshot)
      await transport.flush()
      await vi.advanceTimersByTimeAsync(0)

      expect(onPermanentRejection).toHaveBeenCalledOnce()
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ droppedSeqs: [], reason: 'rejected', seq: 0, status }))
      transport.add({ ...meta, timestamp: 40 })
      transport.add({ ...fullSnapshot, timestamp: 41 })
      await transport.flush()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(calls).toHaveLength(1)
      expect(takeFullSnapshot).not.toHaveBeenCalled()
      expect(transport.isCommitted()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops queued chunks, including later anchors, after a permanent rejection', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((seq) => (seq === 0 ? new Response(null, { status: 401 }) : accepted()))
      const onPermanentRejection = vi.fn()
      const { onError, transport } = recoveringTransport(fetchImpl, {}, undefined, onPermanentRejection)
      transport.add(fullSnapshot)
      const lost = transport.flush()
      transport.add({ ...mutation, timestamp: 39 })
      const dependent = transport.flush()
      transport.add({ ...meta, timestamp: 40 })
      transport.add({ ...fullSnapshot, timestamp: 41 })
      const anchored = transport.flush()
      await Promise.all([lost, dependent, anchored])
      await vi.advanceTimersByTimeAsync(0)

      expect(calls.map((call) => call.seq)).toEqual([0])
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ droppedSeqs: [1, 2], reason: 'rejected', seq: 0, status: 401 })
      )
      expect(onPermanentRejection).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries header failures before the request and keeps the seq', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch(() => accepted())
      let headerCalls = 0
      const headers = vi.fn(async () => {
        headerCalls += 1
        if (headerCalls <= 2) {
          throw new Error('credentials unavailable')
        }
        return {}
      })
      const { onError, transport } = recoveringTransport(fetchImpl, { headers })
      transport.add(fullSnapshot)
      const flush = transport.flush()
      await vi.advanceTimersByTimeAsync(1_500)
      await flush

      expect(calls.map((call) => call.seq)).toEqual([0])
      expect(onError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    [
      'rejecting headers',
      {
        headers: async () => {
          throw new Error('headers unavailable')
        },
      },
    ],
    [
      'throwing headers',
      {
        headers: () => {
          throw new Error('headers unavailable')
        },
      },
    ],
    [
      'rejecting token',
      {
        token: async () => {
          throw new Error('token unavailable')
        },
      },
    ],
  ] as const)('reports %s that never recover as not-sent', async (_name, overrides) => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch(() => accepted())
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl, overrides)
      transport.add(fullSnapshot)
      const flush = transport.flush()
      await vi.advanceTimersByTimeAsync(30_000)
      await flush
      await vi.advanceTimersByTimeAsync(0)

      expect(calls).toHaveLength(0)
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'not-sent', seq: 0 }))
      expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('delivers queued chunks in order with their original bytes after an outage', async () => {
    vi.useFakeTimers()
    try {
      const outageEnd = Date.now() + 20_000
      const { calls, fetchImpl } = scriptedFetch(() => {
        if (Date.now() < outageEnd) {
          throw new TypeError('Failed to fetch')
        }
        return accepted()
      })
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      const first = transport.flush()
      await vi.advanceTimersByTimeAsync(5_000)
      transport.add(click)
      const second = transport.flush()
      await vi.advanceTimersByTimeAsync(5_000)
      transport.add(mutation)
      const third = transport.flush()
      await vi.advanceTimersByTimeAsync(20_000)
      await Promise.all([first, second, third])

      expect(onError).not.toHaveBeenCalled()
      expect(takeFullSnapshot).not.toHaveBeenCalled()
      expect(calls.slice(-3).map((call) => call.seq)).toEqual([0, 1, 2])
      const firstBodies = calls.filter((call) => call.seq === 0).map((call) => Array.from(call.body))
      expect(firstBodies.length).toBeGreaterThan(1)
      expect(new Set(firstBodies.map((body) => body.join(','))).size).toBe(1)
      expect(calls.slice(-3).map((call) => timestamps(call.body))).toEqual([[1], [2], [3]])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['hung upload', 'stalled compressor'] as const)(
    'rejects a batch that would overflow the queue during a %s and keeps queued chunks',
    async (stall) => {
      vi.useFakeTimers()
      try {
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        const { calls, fetchImpl } = scriptedFetch(async () => {
          if (stall === 'hung upload') {
            await gate
          }
          return accepted()
        })
        const compression = {
          gzip: async (input: Uint8Array) => {
            await gate
            return gzipSync(input)
          },
          gzipSync,
        }
        const { onError, takeFullSnapshot, transport } = recoveringTransport(
          fetchImpl,
          { maxBufferBytes: 1_000_000 },
          stall === 'stalled compressor' ? compression : immediateCompression()
        )
        transport.add(fullSnapshot)
        transport.add(largeEvent(10, 1, 700_000))
        const first = transport.flush()
        transport.add(largeEvent(20, 2, 700_000))
        const second = transport.flush()
        transport.add(largeEvent(30, 3, 700_000))
        const rejected = transport.flush()
        await vi.advanceTimersByTimeAsync(0)

        expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ droppedSeqs: [], reason: 'not-sent', seq: undefined }))
        await vi.advanceTimersByTimeAsync(0)
        expect(takeFullSnapshot).toHaveBeenCalledTimes(1)

        release()
        await Promise.all([first, second, rejected])
        await transport.flush()

        expect(calls.map((call) => call.seq)).toEqual([0, 1, 2])
        expect(calls.map((call) => timestamps(call.body))).toEqual([[1, 10], [20], [100, 101]])
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('admits a second full batch while a large-buffer upload is in flight', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { calls, fetchImpl } = scriptedFetch(async () => {
      await gate
      return accepted()
    })
    const { onError, transport } = recoveringTransport(fetchImpl, { maxBufferBytes: 4_000_000 })
    transport.add(fullSnapshot)
    transport.add(largeEvent(10, 1, 2_500_000))
    const first = transport.flush()
    transport.add(largeEvent(20, 2, 2_500_000))
    const second = transport.flush()
    release()
    await Promise.all([first, second])

    expect(onError).not.toHaveBeenCalled()
    expect(calls.map((call) => call.seq)).toEqual([0, 1])
  })

  it('keeps flush order when compression promises finish in reverse order', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch(() => accepted())
      let compressions = 0
      const compression = {
        gzip: async (input: Uint8Array) =>
          new Promise<Uint8Array>((resolve) => {
            compressions += 1
            setTimeout(
              () => {
                resolve(gzipSync(input))
              },
              compressions === 1 ? 300 : 1
            )
          }),
        gzipSync,
      }
      const { transport } = recoveringTransport(fetchImpl, {}, compression)
      transport.add(fullSnapshot)
      const first = transport.flush()
      transport.add(click)
      const second = transport.flush()
      transport.add(mutation)
      const third = transport.flush()
      await vi.advanceTimersByTimeAsync(1_000)
      await Promise.all([first, second, third])

      expect(calls.map((call) => call.seq)).toEqual([0, 1, 2])
      expect(calls.map((call) => timestamps(call.body))).toEqual([[1], [2], [3]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops only dependent chunks after a lost chunk and keeps the next anchor', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((seq) => {
        if (seq === 0) {
          throw new TypeError('Failed to fetch')
        }
        return accepted()
      })
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      const first = transport.flush()
      transport.add(mutation)
      const dependent = transport.flush()
      transport.add({ ...meta, timestamp: 40 })
      transport.add({ ...fullSnapshot, timestamp: 41 })
      const anchor = transport.flush()
      transport.add({ ...click, timestamp: 42 })
      const afterAnchor = transport.flush()
      transport.add({ ...mutation, timestamp: 43 })
      await vi.advanceTimersByTimeAsync(30_000)
      await Promise.all([first, dependent, anchor, afterAnchor])
      await vi.advanceTimersByTimeAsync(0)
      await transport.flush()

      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ droppedSeqs: [1], reason: 'unconfirmed', seq: 0 }))
      expect(takeFullSnapshot).not.toHaveBeenCalled()
      const delivered = calls.filter((call) => call.seq !== 0)
      expect(delivered.map((call) => call.seq)).toEqual([2, 3, 4])
      expect(delivered.map((call) => timestamps(call.body))).toEqual([[40, 41], [42], [43]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the dependent chunk before a queued checkpoint without dropping the checkpoint', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((seq) => (seq === 0 ? new Response(null, { status: 413 }) : accepted()))
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      const lost = transport.flush()
      transport.add({ ...mutation, timestamp: 39 })
      transport.add({ ...meta, timestamp: 40 })
      transport.add({ ...fullSnapshot, timestamp: 41 })
      transport.add({ ...click, timestamp: 42 })
      const anchored = transport.flush()
      await Promise.all([lost, anchored])
      await vi.advanceTimersByTimeAsync(0)

      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ droppedSeqs: [1], reason: 'rejected', seq: 0 }))
      expect(takeFullSnapshot).not.toHaveBeenCalled()
      expect(calls.filter((call) => call.seq !== 0).map((call) => [call.seq, timestamps(call.body)])).toEqual([[2, [40, 41, 42]]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('trims an upload whose compression is still running when an earlier lifecycle chunk is lost', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch(async (seq) => {
        if (seq === 0) {
          await new Promise((resolve) => {
            setTimeout(resolve, 10)
          })
          throw new TypeError('Failed to fetch')
        }
        return accepted()
      })
      const compression = {
        gzip: async (input: Uint8Array) =>
          new Promise<Uint8Array>((resolve) => {
            setTimeout(() => {
              resolve(gzipSync(input))
            }, 100)
          }),
        gzipSync,
      }
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl, {}, compression)
      transport.add(fullSnapshot)
      const lifecycle = transport.flush({ keepalive: true })
      transport.add({ ...mutation, timestamp: 39 })
      transport.add({ ...meta, timestamp: 40 })
      transport.add({ ...fullSnapshot, timestamp: 41 })
      transport.add({ ...click, timestamp: 42 })
      const ordinary = transport.flush()
      await vi.advanceTimersByTimeAsync(1_000)
      await Promise.all([lifecycle, ordinary])

      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ droppedSeqs: [1], reason: 'unconfirmed', seq: 0 }))
      expect(takeFullSnapshot).not.toHaveBeenCalled()
      expect(calls.filter((call) => call.seq !== 0).map((call) => [call.seq, timestamps(call.body)])).toEqual([[2, [40, 41, 42]]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start another attempt when a delayed backoff outlasts the retry budget', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch(() => {
        throw new TypeError('Failed to fetch')
      })
      const { onError, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      const flush = transport.flush()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toHaveLength(1)
      // Simulates a background tab that fires the 500ms backoff timer 31 seconds late.
      vi.setSystemTime(Date.now() + 31_000)
      await vi.advanceTimersByTimeAsync(500)
      await flush

      expect(calls).toHaveLength(1)
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'unconfirmed', seq: 0 }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a buffered anchor instead of taking a new snapshot', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((seq) => (seq === 0 ? new Response(null, { status: 413 }) : accepted()))
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      const lost = transport.flush()
      transport.add(click)
      transport.add({ ...meta, timestamp: 40 })
      transport.add({ ...fullSnapshot, timestamp: 41 })
      transport.add({ ...mutation, timestamp: 42 })
      await lost
      await vi.advanceTimersByTimeAsync(0)
      await transport.flush()

      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'rejected', seq: 0 }))
      expect(takeFullSnapshot).not.toHaveBeenCalled()
      expect(calls.filter((call) => call.seq !== 0).map((call) => [call.seq, timestamps(call.body)])).toEqual([[2, [40, 41, 42]]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes at most one resync snapshot per minute', async () => {
    vi.useFakeTimers()
    try {
      const { fetchImpl } = scriptedFetch(() => new Response(null, { status: 413 }))
      const takeFullSnapshot = vi.fn()
      const onError = vi.fn()
      const transport = new ReplayTransport(
        { ...makeConfig(fetchImpl), now: () => Date.now(), onError },
        'sess-rate',
        'full',
        null,
        immediateCompression(),
        {},
        { takeFullSnapshot }
      )
      transport.add(fullSnapshot)
      await transport.flush()
      await vi.advanceTimersByTimeAsync(0)
      expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'replay resync snapshot produced no full snapshot' }))
      expect(isBranded(onError.mock.lastCall?.[0])).toBe(true)

      await vi.advanceTimersByTimeAsync(59_999)
      expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(takeFullSnapshot).toHaveBeenCalledTimes(2)
      transport.discard()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-anchors after a lost lifecycle chunk when recording continues', async () => {
    vi.useFakeTimers()
    try {
      const { calls, fetchImpl } = scriptedFetch((seq) => {
        if (seq === 0) {
          throw new TypeError('Failed to fetch')
        }
        return accepted()
      })
      const { onError, takeFullSnapshot, transport } = recoveringTransport(fetchImpl)
      transport.add(fullSnapshot)
      await transport.flush({ keepalive: true })
      transport.add(click)
      await vi.advanceTimersByTimeAsync(0)
      await transport.flush()

      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'unconfirmed', seq: 0 }))
      expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
      expect(calls.map((call) => call.seq)).toEqual([0, 1])
      expect(timestamps(calls[1]!.body)).toEqual([100, 101])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ReplayTransport background delivery', () => {
  it('retries a hidden-tab 503 with identical bytes before sending the next chunk', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(
        async (_url: string | URL, _init?: RequestInit) =>
          new Response(null, { status: fetchMock.mock.calls.length === 1 ? 503 : 202, headers: { 'retry-after': '2' } })
      )
      const onError = vi.fn()
      const transport = timedTransport(fetchMock as unknown as typeof fetch, 'background-retry', { onError })
      transport.add(fullSnapshot)
      const first = transport.flush({ background: true })
      await vi.advanceTimersByTimeAsync(0)
      transport.add(mutation)
      const second = transport.flush({ background: true })
      await vi.advanceTimersByTimeAsync(1_999)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await Promise.all([first, second])
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        'https://app.example.com/replay-proxy/background-retry?seq=0',
        'https://app.example.com/replay-proxy/background-retry?seq=0',
        'https://app.example.com/replay-proxy/background-retry?seq=1',
      ])
      expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual(fetchMock.mock.calls[1]?.[1]?.body)
      expect(fetchMock.mock.calls.map(([, init]) => init?.keepalive)).toEqual([true, true, true])
      expect(onError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('wakes a sleeping hidden-tab retry for one final pagehide attempt', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(
        async (_url: string | URL, _init?: RequestInit) => new Response(null, { status: 503, headers: { 'retry-after': '2' } })
      )
      const onError = vi.fn()
      const transport = timedTransport(fetchMock as unknown as typeof fetch, 'background-final', { onError })
      transport.add(fullSnapshot)
      const hidden = transport.flush({ background: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const pagehide = transport.flush({ keepalive: true })
      await vi.advanceTimersByTimeAsync(0)
      await Promise.all([hidden, pagehide])
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls.map(([, init]) => init?.keepalive)).toEqual([true, true])
      expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual(fetchMock.mock.calls[1]?.[1]?.body)
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0]?.[0]).toMatchObject({ reason: 'unconfirmed', seq: 0, status: 503 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends the queued hidden-tab tail on pagehide without duplicating active or promoted uploads', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => {
      await gate
      return new Response(null, { status: 202 })
    })
    const transport = new ReplayTransport(
      makeConfig(fetchMock as unknown as typeof fetch),
      'background-tail',
      'full',
      null,
      immediateCompression()
    )
    transport.add(fullSnapshot)
    const first = transport.flush({ background: true })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    transport.add(mutation)
    const second = transport.flush({ background: true })
    const pagehide = transport.flush({ keepalive: true })
    const duplicatePagehide = transport.flush({ keepalive: true })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://app.example.com/replay-proxy/background-tail?seq=0',
      'https://app.example.com/replay-proxy/background-tail?seq=1',
    ])
    expect(fetchMock.mock.calls.map(([, init]) => init?.keepalive)).toEqual([true, true])
    release()
    await Promise.all([first, second, pagehide, duplicatePagehide])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('bounds raw lifecycle batches even when they compress below the keepalive budget', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(
      { ...makeConfig(fetchImpl), maxBufferBytes: 2_000_000 },
      'raw-bound',
      'full',
      null,
      immediateCompression()
    )
    for (let timestamp = 0; timestamp < 4; timestamp++) {
      transport.add({ type: EventType.IncrementalSnapshot, data: { text: 'x'.repeat(300_000) }, timestamp })
    }
    await transport.flush({ keepalive: true })
    expect(calls).toHaveLength(2)
    expect(calls.map((call) => decodeBody(call.init.body).events.map((event) => event.timestamp))).toEqual([[0, 1, 2], [3]])
    expect(calls.every((call) => (call.init.body as Uint8Array).byteLength < 48_000)).toBe(true)
  })

  it('reserves pagehide keepalive capacity for queued sequences before the buffered tail', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => {
      await gate
      return new Response(null, { status: 202 })
    })
    const transport = new ReplayTransport(
      makeConfig(fetchMock as unknown as typeof fetch),
      'prefix-priority',
      'full',
      null,
      immediateCompression()
    )
    transport.add(fullSnapshot)
    const first = transport.flush({ background: true })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    transport.add(largeEvent(10, 1, 50_000))
    const queued = transport.flush({ background: true })
    transport.add(largeEvent(20, 2, 50_000))
    const pagehide = transport.flush({ keepalive: true })
    try {
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(3)
      })
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        'https://app.example.com/replay-proxy/prefix-priority?seq=0',
        'https://app.example.com/replay-proxy/prefix-priority?seq=1',
        'https://app.example.com/replay-proxy/prefix-priority?seq=2',
      ])
      expect(fetchMock.mock.calls.map(([, init]) => init?.keepalive)).toEqual([true, true, false])
    } finally {
      release()
      await Promise.all([first, queued, pagehide])
    }
  })

  it('sends a pagehide prefix without waiting for its native compression', async () => {
    let finishCompression!: () => void
    const compression = {
      gzip: async (input: Uint8Array) =>
        new Promise<Uint8Array>((resolve) => {
          finishCompression = () => {
            resolve(gzipSync(input))
          }
        }),
      gzipSync,
    }
    const { calls, fetchImpl } = recordingFetch()
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'compression-prefix', 'full', null, compression)
    transport.add(fullSnapshot)
    const ordinary = transport.flush()
    transport.add(mutation)
    await transport.flush({ keepalive: true })
    await ordinary
    expect(calls.map((call) => call.url)).toEqual([
      'https://app.example.com/replay-proxy/compression-prefix?seq=0',
      'https://app.example.com/replay-proxy/compression-prefix?seq=1',
    ])
    expect(calls.map((call) => call.init.keepalive)).toEqual([true, true])
    finishCompression()
    await transport.shutdown()
    expect(calls).toHaveLength(2)
  })

  it('reserves keepalive for a sleeping retry before a newer pagehide chunk', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(
        async (_url: string | URL, _init?: RequestInit) =>
          new Response(null, { status: fetchMock.mock.calls.length === 1 ? 503 : 202, headers: { 'retry-after': '2' } })
      )
      const transport = timedTransport(fetchMock as unknown as typeof fetch, 'retry-priority')
      transport.add(fullSnapshot)
      transport.add(largeEvent(10, 1, 50_000))
      const hidden = transport.flush({ background: true })
      await vi.advanceTimersByTimeAsync(0)
      transport.add(largeEvent(20, 2, 50_000))
      const pagehide = transport.flush({ keepalive: true })
      await vi.advanceTimersByTimeAsync(0)
      await Promise.all([hidden, pagehide])
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        'https://app.example.com/replay-proxy/retry-priority?seq=0',
        'https://app.example.com/replay-proxy/retry-priority?seq=0',
        'https://app.example.com/replay-proxy/retry-priority?seq=1',
      ])
      expect(fetchMock.mock.calls.map(([, init]) => init?.keepalive)).toEqual([true, true, false])
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for promoted pagehide uploads during shutdown instead of aborting them immediately', async () => {
    vi.useFakeTimers()
    try {
      let releaseFirst!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        if (fetchMock.mock.calls.length === 1) {
          await gate
        } else {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 1_000)
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                reject(new Error('upload aborted'))
              },
              { once: true }
            )
          })
        }
        return new Response(null, { status: 202 })
      })
      const onError = vi.fn()
      const transport = timedTransport(fetchMock as unknown as typeof fetch, 'shutdown-pagehide', { onError })
      transport.add(fullSnapshot)
      const first = transport.flush({ background: true })
      await vi.advanceTimersByTimeAsync(0)
      transport.add(mutation)
      const queued = transport.flush({ background: true })
      const pagehide = transport.flush({ keepalive: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      releaseFirst()
      await vi.advanceTimersByTimeAsync(0)
      let stopped = false
      const stop = transport.shutdown().then(() => {
        stopped = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(stopped).toBe(false)
      expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1_000)
      await Promise.all([first, queued, pagehide, stop])
      expect(onError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
  it('splits a hidden-tab tail above the keepalive budget into queued keepalive chunks', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    // A real Response confirms completion, which releases each keepalive reservation.
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return new Response(null, { status: 202 })
    }) as unknown as typeof fetch
    const transport = new ReplayTransport(makeConfig(fetchImpl), 'background-split', 'full', null, immediateCompression())
    transport.add(fullSnapshot)
    transport.add(largeEvent(10, 1))
    transport.add(largeEvent(20, 2))
    transport.add(largeEvent(30, 3))
    await transport.flush({ background: true })
    expect(calls.map((call) => call.url)).toEqual([
      'https://app.example.com/replay-proxy/background-split?seq=0',
      'https://app.example.com/replay-proxy/background-split?seq=1',
      'https://app.example.com/replay-proxy/background-split?seq=2',
    ])
    expect(calls.map((call) => call.init.keepalive)).toEqual([true, true, true])
    expect(calls.map((call) => decodeBody(call.init.body).events.map((event) => event.timestamp))).toEqual([[1, 10], [20], [30]])
    expect(calls.map((call) => decodeBody(call.init.body).meta.seq)).toEqual([0, 1, 2])
    expect(calls.every((call) => (call.init.body as Uint8Array).byteLength <= 48_000)).toBe(true)
  })

  it('gives queued hidden-tab chunks keepalive final attempts when pagehide follows', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => {
      await gate
      return new Response(null, { status: 202 })
    })
    const transport = new ReplayTransport(
      makeConfig(fetchMock as unknown as typeof fetch),
      'background-pagehide',
      'full',
      null,
      immediateCompression()
    )
    transport.add(fullSnapshot)
    transport.add(largeEvent(10, 1))
    transport.add(largeEvent(20, 2))
    transport.add(largeEvent(30, 3))
    const hidden = transport.flush({ background: true })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    const pagehide = transport.flush({ keepalive: true })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://app.example.com/replay-proxy/background-pagehide?seq=0',
      'https://app.example.com/replay-proxy/background-pagehide?seq=1',
      'https://app.example.com/replay-proxy/background-pagehide?seq=2',
    ])
    expect(fetchMock.mock.calls.map(([, init]) => init?.keepalive)).toEqual([true, true, false])
    release()
    await Promise.all([hidden, pagehide])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('drops queued hidden-tab chunks that depend on a lost chunk', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL, _init?: RequestInit) => new Response(null, { status: fetchMock.mock.calls.length === 1 ? 413 : 202 })
    )
    const onError = vi.fn()
    const transport = new ReplayTransport(
      { ...makeConfig(fetchMock as unknown as typeof fetch), onError },
      'background-loss',
      'full',
      null,
      immediateCompression()
    )
    transport.add(fullSnapshot)
    transport.add(largeEvent(10, 1))
    transport.add(largeEvent(20, 2))
    transport.add(largeEvent(30, 3))
    await transport.flush({ background: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ droppedSeqs: [1, 2], reason: 'rejected', seq: 0, status: 413 })
  })

  it('sends the pagehide tail after the keepalive budget as one unsplit chunk', async () => {
    const { calls, fetchImpl } = recordingFetch()
    let compressedBytes = 0
    const compression = {
      ...immediateCompression(),
      gzipSync: ((input: Uint8Array) => {
        compressedBytes += input.byteLength
        return gzipSync(input)
      }) as typeof gzipSync,
    }
    const transport = new ReplayTransport(
      { ...makeConfig(fetchImpl), maxBufferBytes: 2_000_000 },
      'pagehide-tail',
      'full',
      null,
      compression
    )
    transport.add(fullSnapshot)
    for (let index = 0; index < 40; index++) {
      transport.add(largeEvent(10 + index, index + 7, 25_000))
    }
    await transport.flush({ keepalive: true })
    const timestamps = calls.flatMap((call) => decodeBody(call.init.body).events.map((event) => event.timestamp))
    expect(timestamps).toEqual([1, ...Array.from({ length: 40 }, (_, index) => 10 + index)])
    expect(calls.map((call) => call.init.keepalive)).toEqual([true, false])
    expect((calls[0]!.init.body as Uint8Array).byteLength).toBeLessThanOrEqual(48_000)
    // Each byte is compressed about twice: once while packing the prefix, once for the unsplit tail.
    expect(compressedBytes).toBeLessThan(2.5 * 1_000_000)
  })
})

/** Runs calls in a random order with a fixed seed, and returns what one known user got from another. */
async function mixedUsers(seed: number): Promise<string[]> {
  let state = seed * 7_919 + 1
  const random = (limit: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return Math.floor(state / 256) % limit
  }
  const { calls, fetchImpl } = recordingFetch()
  const users = [undefined, 'user-a', 'user-b', 'user-c']
  let user = users[random(users.length)]
  // Replay cannot see a user who signs in and out between two reads.
  let period = 0
  const seen = new Set<number>()
  const recorded: { period: number; user: string | undefined }[] = []
  const nested: (() => unknown)[] = []
  const add = (type: number) => {
    recorded.push({ period, user })
    transport.add({ data: { index: recorded.length - 1 }, timestamp: Date.now(), type })
  }
  const snapshot = () => {
    add(meta.type)
    add(fullSnapshot.type)
  }
  const transport: ReplayTransport = new ReplayTransport(
    {
      ...makeConfig(fetchImpl),
      getUser: () => {
        nested.pop()?.()
        seen.add(period)
        return user === undefined ? undefined : { id: user }
      },
      minSessionDurationMs: seed % 5 === 0 ? 3_000 : 0,
      now: () => Date.now(),
      ...(seed % 2 === 0 ? { headers: async () => Promise.resolve({}) } : {}),
      ...(seed % 7 === 0 ? { maxBufferBytes: 200 } : {}),
    },
    `sess-random-${String(seed)}`,
    seed % 3 === 0 ? 'buffer' : 'full',
    null,
    immediateCompression(),
    {},
    { takeFullSnapshot: snapshot }
  )
  const event = () => {
    add(click.type)
  }
  const change = () => {
    user = users[random(users.length)]
    period++
  }
  const quiet = [event, event, async () => transport.flush(), async () => transport.flush({ background: true })]
  const actions = [
    ...quiet,
    change,
    change,
    snapshot,
    async () => transport.flush({ keepalive: true }),
    async () => transport.triggerFlush(),
    () => transport.discardOtherUser(),
    () => transport.discardOtherUser(true),
  ]
  const pending: unknown[] = []
  transport.start()
  snapshot()
  for (let step = 0; step < 25; step++) {
    if (random(4) === 0) {
      const callback = quiet[random(quiet.length)]
      nested.push(() => pending.push(callback?.()))
    }
    pending.push(actions[random(actions.length)]?.())
    if (random(2) === 0) {
      // eslint-disable-next-line no-await-in-loop -- the steps follow each other in time.
      await vi.advanceTimersByTimeAsync(random(4) * 1_000)
    }
  }
  nested.length = 0
  pending.push(transport.shutdown())
  await vi.advanceTimersByTimeAsync(60_000)
  await Promise.all(pending)

  const mixed: string[] = []
  let pageUser: string | undefined
  const chunks = calls.map((call) => decodeBody(call.init.body)).sort((a, b) => a.meta.seq - b.meta.seq)
  for (const chunk of chunks) {
    for (const { data, type } of chunk.events) {
      const { index } = data as { index: number }
      const source = recorded[index]
      if (type === meta.type) {
        pageUser = undefined
      }
      if (source?.user === undefined || !seen.has(source.period)) {
        continue
      }
      if (chunk.meta.user !== undefined && chunk.meta.user.id !== source.user) {
        mixed.push(`event ${String(index)} of ${source.user} sent as ${chunk.meta.user.id}`)
      }
      if (pageUser !== undefined && pageUser !== source.user) {
        mixed.push(`event ${String(index)} of ${source.user} applied to the page of ${pageUser}`)
      }
      pageUser = source.user
    }
  }
  return mixed
}
