import { NoopScrubber } from 'logfire'
import { diag, trace } from '@opentelemetry/api'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { BrowserSessionManager } from './browserSession'
import { BrowserSessionReplayState, startBrowserSessionReplay } from './sessionReplay'
import type { BrowserSessionReplayModule, BrowserSessionReplayPackageConfig, BrowserSessionReplayRuntime } from './sessionReplay'

const replayStartupDiagnostic =
  'logfire-browser: failed to start session replay; install @pydantic/logfire-session-replay and verify sessionReplay config'

class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>()

  get length(): number {
    return this.items.size
  }

  clear(): void {
    this.items.clear()
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null
  }

  removeItem(key: string): void {
    this.items.delete(key)
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value)
  }
}

function createManager(): BrowserSessionManager {
  return new BrowserSessionManager({
    generateId: () => 'browser-session-1',
    now: () => 1_000,
    storage: new MemoryStorage(),
    storageKey: 'test-session',
  })
}

function createReplayRuntime(overrides: Partial<BrowserSessionReplayRuntime> = {}): BrowserSessionReplayRuntime {
  let stopCalls = 0
  return {
    mode: 'full',
    recording: true,
    flush: async () => Promise.resolve(),
    getSessionId: () => 'browser-session-1',
    stop: async () => {
      stopCalls += 1
      await Promise.resolve()
    },
    ...overrides,
    get stopCalls() {
      return stopCalls
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('startBrowserSessionReplay', () => {
  it.each([
    {
      name: 'legacy attribute-only scrubber',
      scrubber: { SAFE_KEYS: [], scrubValue: NoopScrubber.scrubValue.bind(NoopScrubber) },
      disabled: false,
      expected: '[Scrubbed]',
    },
    { name: 'explicit opt-out', scrubber: NoopScrubber, disabled: true, expected: 'fixture' },
  ])('forwards the replay text policy for $name', async ({ scrubber, disabled, expected }) => {
    const startSessionReplay = vi.fn<BrowserSessionReplayModule['startSessionReplay']>(() => createReplayRuntime())
    const replay = await startBrowserSessionReplay(
      { load: () => ({ startSessionReplay }), replayUrl: '/logfire/replay' },
      createManager(),
      new BrowserSessionReplayState(),
      { tracer: trace.getTracer('test'), traceUrl: '/v1/traces', scrubber }
    )
    try {
      const adapter = startSessionReplay.mock.calls[0]?.[0].scrubber
      expect(adapter?.scrubText(['message'], 'fixture')).toBe(expected)
      expect(adapter).toHaveProperty('textScrubbingDisabled', disabled)
    } finally {
      await replay?.stop()
    }
  })

  it('contains a failing recording-id getter without breaking span correlation', async () => {
    const failure = new Error('recording id unavailable')
    const onError = vi.fn<(error: unknown) => void>()
    const state = new BrowserSessionReplayState()
    const runtime = createReplayRuntime({
      getRecordingId: () => {
        throw failure
      },
    })
    const replay = await startBrowserSessionReplay(
      { load: () => ({ startSessionReplay: () => runtime }), onError, replayUrl: '/logfire/replay' },
      createManager(),
      state,
      { tracer: trace.getTracer('test'), traceUrl: '/v1/traces' }
    )
    try {
      expect(state.getState()).toBeUndefined()
      expect(replay?.getRecordingId?.()).toBe('')
      expect(onError).toHaveBeenCalledWith(failure)
    } finally {
      await replay?.stop()
    }
  })

  it('forwards the current recording id through the runtime facade', async () => {
    let recordingId = 'recording-1'
    const state = new BrowserSessionReplayState()
    const runtime = createReplayRuntime({ getRecordingId: () => recordingId })
    const replay = await startBrowserSessionReplay(
      { load: () => ({ startSessionReplay: () => runtime }), replayUrl: '/logfire/replay' },
      createManager(),
      state,
      { tracer: trace.getTracer('test'), traceUrl: '/v1/traces' }
    )
    expect(replay?.getRecordingId?.()).toBe('recording-1')
    expect(state.getState()).toEqual({ active: true, mode: 'full', recordingId: 'recording-1' })
    recordingId = ''
    expect(state.getState()).toBeUndefined()
    recordingId = 'recording-2'
    expect(state.getState()).toEqual({ active: true, mode: 'full', recordingId: 'recording-2' })
    await replay?.stop()
    expect(state.getState()).toBeUndefined()
  })

  it('marks spans as full only once the recording uploads', async () => {
    let uploading: boolean | undefined = false
    let mode: 'full' | 'buffer' = 'full'
    const state = new BrowserSessionReplayState()
    const runtime: BrowserSessionReplayRuntime = {
      get mode() {
        return mode
      },
      recording: true,
      get uploading() {
        return uploading
      },
      flush: async () => Promise.resolve(),
      getSessionId: () => 'browser-session-1',
      stop: async () => Promise.resolve(),
    }
    await startBrowserSessionReplay(
      { load: () => ({ startSessionReplay: () => runtime }), replayUrl: '/logfire/replay' },
      createManager(),
      state,
      {
        tracer: trace.getTracer('test'),
        traceUrl: '/logfire/traces',
      }
    )

    expect(state.getState()).toBeUndefined()
    mode = 'buffer'
    expect(state.getState()).toEqual({ active: true, mode: 'buffer' })
    mode = 'full'
    uploading = true
    expect(state.getState()).toEqual({ active: true, mode: 'full' })
    // Replay packages without the getter keep marking full spans.
    uploading = undefined
    expect(state.getState()).toEqual({ active: true, mode: 'full' })
  })

  it('loads replay, passes browser-owned config, and reads the session id without touching it', async () => {
    const manager = createManager()
    const touchSpy = vi.spyOn(manager, 'touch')
    const getSessionSpy = vi.spyOn(manager, 'getSession')
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayRuntime = createReplayRuntime()
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: vi.fn<(config: BrowserSessionReplayPackageConfig) => BrowserSessionReplayRuntime>((config) => {
        replayConfig = config
        return replayRuntime
      }),
    }
    const headers = () => ({ 'X-CSRF': 'csrf-token' })
    const getDistinctId = () => 'user-1'
    const transformUrl = (url: string) => url.replace('/users/jane', '/users/:id')
    const fetchImpl = vi.fn<typeof fetch>()
    const onError = vi.fn<(error: unknown) => void>()
    const replayState = new BrowserSessionReplayState()

    const replay = await startBrowserSessionReplay(
      {
        blockSelector: '.private',
        captureConsole: false,
        captureNavigation: false,
        captureNetwork: true,
        distinctId: 'static-user',
        fetchImpl,
        flushIntervalMs: 2_000,
        getDistinctId,
        headers,
        ignoreUrlPatterns: [/\/custom-ignore/u],
        load: () => replayModule,
        maskAllImages: true,
        maskAllInputs: false,
        maskAllText: false,
        maskTextSelector: '.secret',
        maxBufferBytes: 123_456,
        minSessionDurationMs: 5_000,
        onError,
        onErrorSampleRate: 0.5,
        redactUrlPatterns: [/\/redact/u],
        replayUrl: '/logfire/replay',
        sessionSampleRate: 0.25,
        token: 'direct-token',
        transformUrl,
      },
      manager,
      replayState,
      {
        metricUrl: '/logfire/metrics',
        tracer: trace.getTracer('test'),
        traceUrl: '/logfire/traces',
      }
    )

    expect(replay).toBeDefined()
    expect(replayState.getState()).toEqual({ active: true, mode: 'full' })
    expect(replayConfig).toMatchObject({
      blockSelector: '.private',
      captureConsole: false,
      captureNavigation: false,
      captureNetwork: true,
      distinctId: 'static-user',
      fetchImpl,
      flushIntervalMs: 2_000,
      getDistinctId,
      maskAllImages: true,
      maskAllInputs: false,
      maskAllText: false,
      maskTextSelector: '.secret',
      maxBufferBytes: 123_456,
      minSessionDurationMs: 5_000,
      onErrorSampleRate: 0.5,
      redactUrlPatterns: [/\/redact/u],
      replayUrl: '/logfire/replay',
      sessionSampleRate: 0.25,
      token: 'direct-token',
      transformUrl,
    })
    expect(replayConfig?.headers?.()).toEqual({ 'X-CSRF': 'csrf-token' })
    expect(replayConfig).not.toHaveProperty('sessionIdleTimeoutMs')
    expect(replayConfig).not.toHaveProperty('maxSessionDurationMs')
    const reportedError = new Error('reported by replay')
    replayConfig?.onError?.(reportedError)
    expect(onError).toHaveBeenCalledWith(reportedError)
    const hostileError = new Error('hostile replay error')
    Object.defineProperty(hostileError, 'name', {
      get: () => {
        throw new Error('unreadable name')
      },
    })
    expect(() => replayConfig?.onError?.(hostileError)).not.toThrow()
    expect(onError).toHaveBeenLastCalledWith(hostileError)
    expect(replayConfig?.ignoreUrlPatterns?.some((pattern) => pattern.test('/logfire/traces'))).toBe(true)
    expect(replayConfig?.ignoreUrlPatterns?.some((pattern) => pattern.test('/logfire/metrics'))).toBe(true)
    expect(replayConfig?.ignoreUrlPatterns?.some((pattern) => pattern.test('/logfire/replay/browser-session-1?seq=0'))).toBe(true)
    expect(replayConfig?.ignoreUrlPatterns?.some((pattern) => pattern.test('/custom-ignore'))).toBe(true)

    expect(touchSpy).toHaveBeenCalledTimes(1)
    expect(replayConfig?.getSessionId?.()).toBe('browser-session-1')
    expect(replayConfig?.getSessionId?.()).toBe('browser-session-1')
    expect(replayConfig?.getSessionAttributes?.()).toEqual({})
    expect(touchSpy).toHaveBeenCalledTimes(1)
    expect(getSessionSpy).toHaveBeenCalledTimes(2)
  })

  it('rotates the replay session id once the browser session goes idle', async () => {
    let now = 1_000
    let id = 0
    const manager = new BrowserSessionManager({
      generateId: () => {
        id += 1
        return `browser-session-${id.toString()}`
      },
      idleTimeoutMs: 60_000,
      now: () => now,
      storage: new MemoryStorage(),
      storageKey: 'test-session',
    })
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: (config) => {
        replayConfig = config
        return createReplayRuntime()
      },
    }

    await startBrowserSessionReplay({ load: () => replayModule, replayUrl: '/logfire/replay' }, manager, new BrowserSessionReplayState(), {
      tracer: trace.getTracer('test'),
      traceUrl: '/logfire/traces',
    })

    now += 60_000
    expect(replayConfig?.getSessionId?.()).toBe('browser-session-1')
    now += 1
    expect(replayConfig?.getSessionId?.()).toBe('browser-session-2')
    expect(manager.peekSessionId()).toBe('browser-session-2')
  })

  it('passes the browser session snapshot to replay without touching the session again', async () => {
    const manager = new BrowserSessionManager({
      generateId: () => 'browser-session-1',
      getSessionAttributes: () => ({ account_tier: 'pro', beta_user: true }),
      now: () => 1_000,
      storage: new MemoryStorage(),
      storageKey: 'test-session',
    })
    const touchSpy = vi.spyOn(manager, 'touch')
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: (config) => {
        replayConfig = config
        return createReplayRuntime()
      },
    }

    await startBrowserSessionReplay({ load: () => replayModule, replayUrl: '/logfire/replay' }, manager, new BrowserSessionReplayState(), {
      tracer: trace.getTracer('test'),
      traceUrl: '/logfire/traces',
    })

    expect(replayConfig?.getSessionAttributes?.()).toEqual({
      account_tier: 'pro',
      beta_user: true,
    })
    expect(touchSpy).toHaveBeenCalledTimes(1)
  })

  it('forwards a fresh non-touching snapshot after browser-session reset', async () => {
    let id = 0
    let tier = 'pro'
    const manager = new BrowserSessionManager({
      generateId: () => {
        id += 1
        return `browser-session-${id.toString()}`
      },
      getSessionAttributes: () => ({ account_tier: tier }),
      now: () => 1_000,
      storage: new MemoryStorage(),
      storageKey: 'test-session',
    })
    const touchSpy = vi.spyOn(manager, 'touch')
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: (config) => {
        replayConfig = config
        return createReplayRuntime()
      },
    }

    await startBrowserSessionReplay({ load: () => replayModule, replayUrl: '/logfire/replay' }, manager, new BrowserSessionReplayState(), {
      tracer: trace.getTracer('test'),
      traceUrl: '/logfire/traces',
    })
    const touchCallsAfterStartup = touchSpy.mock.calls.length
    expect(replayConfig?.getSessionAttributes?.()).toEqual({ account_tier: 'pro' })

    tier = 'enterprise'
    manager.reset()

    expect(replayConfig?.getSessionId?.()).toBe('browser-session-2')
    expect(replayConfig?.getSessionAttributes?.()).toEqual({ account_tier: 'enterprise' })
    expect(replayConfig?.getSessionAttributes?.()).toEqual({ account_tier: 'enterprise' })
    expect(touchSpy).toHaveBeenCalledTimes(touchCallsAfterStartup)
  })

  it('passes the live span user to replay so it can derive distinctId from the same snapshot', async () => {
    let user: { id: string; name?: string; email?: string; role?: string } | undefined
    const manager = new BrowserSessionManager({
      generateId: () => 'browser-session-1',
      getUser: () => user,
      now: () => 1_000,
      storage: new MemoryStorage(),
      storageKey: 'test-session',
    })
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: (config) => {
        replayConfig = config
        return createReplayRuntime()
      },
    }

    await startBrowserSessionReplay(
      { distinctId: 'anonymous', load: () => replayModule, replayUrl: '/logfire/replay' },
      manager,
      new BrowserSessionReplayState(),
      { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
    )

    expect(replayConfig?.getDistinctId).toBeUndefined()
    expect(replayConfig?.getUser?.()).toBeUndefined()
    user = { id: 'user-a', name: 'Ada', email: 'ada@example.com', role: 'admin' }
    expect(replayConfig?.getUser?.()).toEqual({ id: 'user-a', name: 'Ada', email: 'ada@example.com' })
    user = { id: 'user-b' }
    expect(replayConfig?.getUser?.()).toEqual({ id: 'user-b' })
    user = undefined
    expect(replayConfig?.getUser?.()).toBeUndefined()
    expect(replayConfig?.distinctId).toBe('anonymous')
  })

  it('omits the replay user when the span user callback fails', async () => {
    const manager = new BrowserSessionManager({
      getUser: () => {
        throw new Error('user lookup failed')
      },
      storage: null,
    })
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: (config) => {
        replayConfig = config
        return createReplayRuntime()
      },
    }

    await startBrowserSessionReplay({ load: () => replayModule, replayUrl: '/logfire/replay' }, manager, new BrowserSessionReplayState(), {
      tracer: trace.getTracer('test'),
      traceUrl: '/logfire/traces',
    })

    expect(replayConfig?.getUser?.()).toBeUndefined()
  })

  it('preserves an explicit replay identity getter over the span user', async () => {
    const explicitGetDistinctId = () => 'replay-user'
    const manager = new BrowserSessionManager({
      getUser: () => ({ id: 'span-user' }),
      storage: null,
    })
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: (config) => {
        replayConfig = config
        return createReplayRuntime()
      },
    }

    await startBrowserSessionReplay(
      { getDistinctId: explicitGetDistinctId, load: () => replayModule, replayUrl: '/logfire/replay' },
      manager,
      new BrowserSessionReplayState(),
      { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
    )

    expect(replayConfig?.getDistinctId).toBe(explicitGetDistinctId)
    expect(replayConfig?.getDistinctId?.()).toBe('replay-user')
    expect(replayConfig?.getUser?.()).toEqual({ id: 'span-user' })
  })

  it('leaves privacy options absent so the replay package owns safe defaults', async () => {
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: (config) => {
        replayConfig = config
        return createReplayRuntime()
      },
    }

    await startBrowserSessionReplay(
      { load: () => replayModule, replayUrl: '/logfire/replay' },
      createManager(),
      new BrowserSessionReplayState(),
      { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
    )

    expect(replayConfig).not.toHaveProperty('maskAllText')
    expect(replayConfig).not.toHaveProperty('maskAllImages')
    expect(replayConfig).not.toHaveProperty('maskTextSelector')
    expect(replayConfig).not.toHaveProperty('redactUrlPatterns')
    expect(replayConfig).not.toHaveProperty('transformUrl')
  })

  it('forwards explicit raw-data privacy opt-ins unchanged', async () => {
    let replayConfig: BrowserSessionReplayPackageConfig | undefined
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: (config) => {
        replayConfig = config
        return createReplayRuntime()
      },
    }

    await startBrowserSessionReplay(
      {
        load: () => replayModule,
        maskAllText: false,
        maskTextSelector: '.secret',
        redactUrlPatterns: [],
        replayUrl: '/logfire/replay',
      },
      createManager(),
      new BrowserSessionReplayState(),
      { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
    )

    expect(replayConfig).toMatchObject({
      maskAllText: false,
      maskTextSelector: '.secret',
      redactUrlPatterns: [],
    })
  })

  it.each([
    [false, undefined, undefined],
    [false, false, false],
    [false, true, true],
    [true, undefined, false],
    [true, true, false],
  ])(
    'with browser global error capture %s and replay captureGlobalErrors %s, passes %s to replay',
    async (capturesGlobalErrors, captureGlobalErrors, expected) => {
      let replayConfig: BrowserSessionReplayPackageConfig | undefined
      const replayModule: BrowserSessionReplayModule = {
        startSessionReplay: (config) => {
          replayConfig = config
          return createReplayRuntime()
        },
      }

      await startBrowserSessionReplay(
        { load: () => replayModule, replayUrl: '/logfire/replay', ...(captureGlobalErrors === undefined ? {} : { captureGlobalErrors }) },
        createManager(),
        new BrowserSessionReplayState(),
        { capturesGlobalErrors, tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
      )

      expect(replayConfig?.captureGlobalErrors).toBe(expected)
    }
  )

  it('clears replay state when the wrapped replay is stopped once', async () => {
    const replayState = new BrowserSessionReplayState()
    let stopCalls = 0
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: () =>
        createReplayRuntime({
          stop: async () => {
            stopCalls += 1
            return Promise.resolve()
          },
        }),
    }

    const replay = await startBrowserSessionReplay(
      { load: () => replayModule, replayUrl: '/logfire/replay' },
      createManager(),
      replayState,
      { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
    )

    expect(replayState.getState()).toEqual({ active: true, mode: 'full' })
    await replay?.stop()
    await replay?.stop()
    expect(stopCalls).toBe(1)
    expect(replayState.getState()).toBeUndefined()
  })

  it('keeps dynamic replay state while sampling moves from off to active and back', async () => {
    const replayState = new BrowserSessionReplayState()
    let mode: BrowserSessionReplayRuntime['mode'] = 'off'
    let recording = false
    const runtime: BrowserSessionReplayRuntime = {
      get mode() {
        return mode
      },
      get recording() {
        return recording
      },
      flush: async () => Promise.resolve(),
      getSessionId: () => 'browser-session-1',
      stop: async () => Promise.resolve(),
    }
    const replayModule: BrowserSessionReplayModule = {
      startSessionReplay: () => runtime,
    }

    const replay = await startBrowserSessionReplay(
      { load: () => replayModule, replayUrl: '/logfire/replay' },
      createManager(),
      replayState,
      { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
    )

    expect(replay?.mode).toBe('off')
    expect(replayState.getState()).toBeUndefined()
    mode = 'buffer'
    recording = true
    expect(replayState.getState()).toEqual({ active: true, mode: 'buffer' })
    mode = 'off'
    recording = false
    expect(replayState.getState()).toBeUndefined()
    await replay?.stop()
  })

  it('reports startup failures without throwing', async () => {
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const onError = vi.fn<(error: unknown) => void>()
    const replayState = new BrowserSessionReplayState()
    replayState.setReplay({ captureError: () => undefined, ...createReplayRuntime() })
    const error = new Error('missing peer')

    const replay = await startBrowserSessionReplay(
      {
        load: async () => Promise.reject(error),
        onError,
        replayUrl: '/logfire/replay',
      },
      createManager(),
      replayState,
      { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
    )

    expect(replay).toBeUndefined()
    expect(replayState.getState()).toBeUndefined()
    expect(diagError).toHaveBeenCalledWith(replayStartupDiagnostic, error)
    expect(onError).toHaveBeenCalledWith(error)
  })

  it.each([
    ['', 'logfire-browser: sessionReplay.replayUrl must be a non-empty browser URL'],
    ['/', 'logfire-browser: sessionReplay.replayUrl must use a non-root path'],
    ['/logfire/replay?token=x', 'logfire-browser: sessionReplay.replayUrl must not contain a query or fragment'],
    ['/logfire/replay#fragment', 'logfire-browser: sessionReplay.replayUrl must not contain a query or fragment'],
  ])('contains invalid browser replay URL %s before loading the optional package', async (replayUrl, errorMessage) => {
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const load = vi.fn<() => BrowserSessionReplayModule>()
    const onError = vi.fn<(error: unknown) => void>()

    await expect(
      startBrowserSessionReplay({ load, onError, replayUrl }, createManager(), new BrowserSessionReplayState(), {
        tracer: trace.getTracer('test'),
        traceUrl: '/logfire/traces',
      })
    ).resolves.toBeUndefined()

    expect(load).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    const reportedError = onError.mock.calls[0]?.[0]
    expect(reportedError).toBeInstanceOf(Error)
    expect((reportedError as Error).message).toBe(errorMessage)
    expect(onError).toHaveBeenCalledWith(reportedError)
    expect(diagError).toHaveBeenCalledWith(replayStartupDiagnostic, reportedError)
  })

  it('does not let a throwing startup error callback reject replay startup handling', async () => {
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const error = new Error('missing peer')

    await expect(
      startBrowserSessionReplay(
        {
          load: async () => Promise.reject(error),
          onError: () => {
            throw new Error('consumer callback failed')
          },
          replayUrl: '/logfire/replay',
        },
        createManager(),
        new BrowserSessionReplayState(),
        { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
      )
    ).resolves.toBeUndefined()
    expect(diagError).toHaveBeenCalledWith(replayStartupDiagnostic, error)
  })

  it('contains hostile runtime getters and rejected browser error reporters', async () => {
    const onError = vi.fn<() => void>(() => Promise.reject(new Error('reporter failed')) as unknown as void)
    const replayState = new BrowserSessionReplayState()
    const replay = await startBrowserSessionReplay(
      {
        load: () => ({
          startSessionReplay: () => ({
            get mode(): 'full' | 'buffer' | 'off' {
              throw new Error('mode unavailable')
            },
            get recording(): boolean {
              throw new Error('recording unavailable')
            },
            flush: async () => Promise.reject(new Error('flush failed')),
            getSessionId: () => {
              throw new Error('session unavailable')
            },
            stop: async () => Promise.reject(new Error('stop failed')),
          }),
        }),
        onError,
        replayUrl: '/logfire/replay',
      },
      createManager(),
      replayState,
      { tracer: trace.getTracer('test'), traceUrl: '/logfire/traces' }
    )

    expect(replay).toBeDefined()
    expect(() => replay?.mode).not.toThrow()
    expect(() => replay?.recording).not.toThrow()
    await expect(replay?.flush()).resolves.toBeUndefined()
    await expect(replay?.stop()).resolves.toBeUndefined()
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(onError).toHaveBeenCalled()
  })
})
