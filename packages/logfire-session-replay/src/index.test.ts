/**
 * @vitest-environment jsdom
 */
/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/require-await, no-empty-function, vitest/require-mock-type-parameters */
import { gunzipSync, strFromU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

import * as captureMod from './capture'
import { startSessionReplay } from './index'
import * as recorderMod from './recorder'
import { CHUNK_ENVELOPE_VERSION, CustomTag, EventType, IncrementalSource, MouseInteractions } from './types'
import type { ChunkEnvelope, RrwebEvent, SessionReplayConfig } from './types'

let captured: recorderMod.RecorderOptions
let handle: {
  stop: Mock<() => void>
  addCustomEvent: Mock<(tag: string, payload: unknown) => void>
  takeFullSnapshot: Mock<() => void>
}
let handles: (typeof handle)[]

const fullSnapshot: RrwebEvent = { type: EventType.FullSnapshot, data: { node: {} }, timestamp: 1 }
const click: RrwebEvent = {
  type: EventType.IncrementalSnapshot,
  data: { source: IncrementalSource.MouseInteraction, type: MouseInteractions.Click },
  timestamp: 2,
}

function emit(event: RrwebEvent): void {
  captured.emit(event)
}

function emitActivity(event: RrwebEvent): void {
  captured.beforeUserActivity?.()
  captured.emit(event)
}

beforeEach(() => {
  sessionStorage.clear()
  handles = []
  vi.spyOn(recorderMod, 'startRecording').mockImplementation((options) => {
    captured = options
    handle = {
      stop: vi.fn<() => void>(),
      addCustomEvent: vi.fn<(tag: string, payload: unknown) => void>(),
      takeFullSnapshot: vi.fn<() => void>(),
    }
    handles.push(handle)
    return handle
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('startSessionReplay environment and sampling gates', () => {
  it('is a no-op in non-browser environments', () => {
    const { calls, fetchImpl } = recordingFetch()
    const start = vi.spyOn(recorderMod, 'startRecording')
    vi.stubGlobal('window', undefined)
    vi.stubGlobal('document', undefined)

    const replay = startSessionReplay(baseConfig(fetchImpl))

    expect(replay.recording).toBe(false)
    expect(replay.mode).toBe('off')
    expect(replay.getSessionId()).toBe('')
    expect(replay.getRecordingId()).toBe('')
    expect(start).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it("keeps a lightweight controller when sampling resolves to 'off'", async () => {
    const { fetchImpl } = recordingFetch()
    const start = vi.spyOn(recorderMod, 'startRecording')
    const replay = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 0, random: () => 0.99 }))
    expect(replay.recording).toBe(false)
    expect(replay.mode).toBe('off')
    expect(start).not.toHaveBeenCalled()
    await replay.stop()
  })

  it('records one session in ten in full and buffers the rest for errors by default', async () => {
    const { fetchImpl } = recordingFetch()
    const { onErrorSampleRate: _onErrorSampleRate, sessionSampleRate: _sessionSampleRate, ...config } = baseConfig(fetchImpl)

    const fullReplay = startSessionReplay({ ...config, getSessionId: () => 'default-full', random: () => 0.09 })
    expect(fullReplay.mode).toBe('full')
    await fullReplay.stop()

    const bufferedReplay = startSessionReplay({ ...config, getSessionId: () => 'default-buffer', random: () => 0.1 })
    expect(bufferedReplay.mode).toBe('buffer')
    await bufferedReplay.stop()
  })

  it('keeps sampling mode stable across page loads for the same session id', async () => {
    const { fetchImpl } = recordingFetch()
    const firstReplay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => 'external-session',
        onErrorSampleRate: 0,
        random: () => 0.1,
        sessionSampleRate: 0.5,
      })
    )
    expect(firstReplay.mode).toBe('full')
    await firstReplay.stop()

    const random = vi.fn(() => 0.99)
    const secondReplay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => 'external-session',
        onErrorSampleRate: 0,
        random,
        sessionSampleRate: 0.5,
      })
    )

    expect(secondReplay.mode).toBe('full')
    expect(random).not.toHaveBeenCalled()
    await secondReplay.stop()
  })

  it('persists off sampling decisions for the same session id', async () => {
    const { fetchImpl } = recordingFetch()
    const firstReplay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => 'sampled-out-session',
        onErrorSampleRate: 0,
        random: () => 0.99,
        sessionSampleRate: 0.5,
      })
    )
    expect(firstReplay.mode).toBe('off')
    await firstReplay.stop()

    const random = vi.fn(() => 0)
    const secondReplay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => 'sampled-out-session',
        onErrorSampleRate: 0,
        random,
        sessionSampleRate: 0.5,
      })
    )

    expect(secondReplay.mode).toBe('off')
    expect(random).not.toHaveBeenCalled()
    await secondReplay.stop()
  })
})

describe('startSessionReplay controller ownership', () => {
  it('rejects a second active controller without disturbing the owner and releases on stop', async () => {
    const { fetchImpl } = recordingFetch()
    const first = startSessionReplay(baseConfig(fetchImpl))

    expect(() => startSessionReplay(baseConfig(fetchImpl))).toThrow(
      'logfire session replay: a replay controller is already active in this page'
    )
    expect(handles[0]!.stop).not.toHaveBeenCalled()

    await first.stop()
    const next = startSessionReplay(baseConfig(fetchImpl))
    expect(next.recording).toBe(true)
    await next.stop()
  })

  it('holds the page lease while the current session is sampled off', async () => {
    const { fetchImpl } = recordingFetch()
    const first = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 0, random: () => 1 }))

    expect(first.recording).toBe(false)
    expect(() => startSessionReplay(baseConfig(fetchImpl))).toThrow(/controller is already active/u)

    await first.stop()
    const next = startSessionReplay(baseConfig(fetchImpl))
    await next.stop()
  })

  it('coordinates duplicate module instances through the shared page lease', async () => {
    const { fetchImpl } = recordingFetch()
    const first = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 0, random: () => 1 }))
    vi.resetModules()
    const duplicateModule = await import('./index')

    expect(() => duplicateModule.startSessionReplay(baseConfig(fetchImpl))).toThrow(/controller is already active/u)
    await first.stop()
  })

  it('releases the lease and installed resources after initial setup failure', async () => {
    const { fetchImpl } = recordingFetch()
    const stopConsole = vi.fn<() => void>()
    vi.spyOn(captureMod, 'captureConsole').mockReturnValue(stopConsole)
    vi.spyOn(captureMod, 'captureNetwork').mockImplementationOnce(() => {
      throw new Error('network capture setup failed')
    })

    expect(() =>
      startSessionReplay(baseConfig(fetchImpl, { captureConsole: true, captureNetwork: true, captureNavigation: false }))
    ).toThrow('network capture setup failed')
    expect(handles[0]!.stop).toHaveBeenCalledTimes(1)
    expect(stopConsole).toHaveBeenCalledTimes(1)

    const next = startSessionReplay(baseConfig(fetchImpl))
    await next.stop()
  })

  it('releases the lease when rrweb returns no usable recorder stop handle', async () => {
    const { fetchImpl } = recordingFetch()
    vi.mocked(recorderMod.startRecording).mockImplementationOnce(() => {
      throw new Error('logfire session replay: rrweb failed to start recording')
    })

    expect(() => startSessionReplay(baseConfig(fetchImpl))).toThrow('logfire session replay: rrweb failed to start recording')

    const next = startSessionReplay(baseConfig(fetchImpl))
    expect(next.recording).toBe(true)
    await next.stop()
  })

  it('retains the lease after a later activation failure and retries only for a new session', async () => {
    vi.useFakeTimers()
    let sessionId = 'session-a'
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId }))
    vi.mocked(recorderMod.startRecording).mockImplementationOnce(() => {
      throw new Error('later recorder failure')
    })

    sessionId = 'session-b'
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    expect(replay.recording).toBe(false)
    expect(() => startSessionReplay(baseConfig(fetchImpl))).toThrow(/controller is already active/u)

    sessionId = 'session-c'
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    expect(replay.recording).toBe(true)
    await replay.stop()
  })
})

describe('startSessionReplay full mode', () => {
  it.each([false, true])('uses fresh recording ids with a shared RUM session (storage blocked: %s)', async (blocked) => {
    // Opener tabs can clone both keys. A reinitialized recorder must not adopt
    // that upload identity even if persisting a new sequence is impossible.
    const clonedSequence = JSON.stringify({ id: 'shared-rum-session', seq: 7 })
    sessionStorage.setItem('lf_session_replay_seq', clonedSequence)
    if (blocked) {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('storage unavailable')
      })
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('storage unavailable')
      })
    }
    const { calls, fetchImpl } = recordingFetch()
    const recordingIds: string[] = []
    for (let index = 0; index < 2; index += 1) {
      const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'shared-rum-session' }))
      try {
        expect(replay.getSessionId()).toBe('shared-rum-session')
        const recordingId = replay.getRecordingId()
        expect(recordingId).not.toBe('shared-rum-session')
        expect(recordingId).not.toBe('')
        recordingIds.push(recordingId)
        emit(fullSnapshot)
        // eslint-disable-next-line no-await-in-loop -- each recorder is shut down before starting another.
        await replay.flush()
      } finally {
        // eslint-disable-next-line no-await-in-loop -- release the page's recorder lease.
        await replay.stop()
      }
      if (!blocked) {
        sessionStorage.setItem('lf_session_replay_seq', clonedSequence)
        sessionStorage.setItem('lf_session_replay_recording_owner', 'cloned-live-owner')
      }
    }
    expect(new Set(recordingIds).size).toBe(2)
    expect(calls.map((call) => call.url)).toEqual(recordingIds.map((id) => `https://app.example.com/replay/${id}?seq=0`))
  })

  it('does not expose the old recording id after the RUM session changes', async () => {
    let sessionId = 'first-rum-session'
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId }))
    try {
      const firstId = replay.getRecordingId()
      expect(firstId).not.toBe('')
      sessionId = 'second-rum-session'
      expect(replay.getRecordingId()).toBe('')
      emitActivity(click)
      await replay.flush()
      expect(replay.getRecordingId()).not.toBe('')
      expect(replay.getRecordingId()).not.toBe(firstId)
    } finally {
      await replay.stop()
    }
  })

  it('continues a released tab replay at the next persisted sequence', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const first = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'same-rum-session' }))
    const recordingId = first.getRecordingId()
    emit(fullSnapshot)
    await first.stop()
    const second = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'same-rum-session' }))
    try {
      expect(second.getRecordingId()).toBe(recordingId)
      emit(fullSnapshot)
      await second.flush()
      expect(calls.map((call) => call.url)).toEqual([
        `https://app.example.com/replay/${recordingId}?seq=0`,
        `https://app.example.com/replay/${recordingId}?seq=1`,
      ])
    } finally {
      await second.stop()
    }
  })

  it.each([
    ['throw', 'stop'],
    ['discard', 'stop'],
    ['throw', 'pagehide'],
    ['discard', 'pagehide'],
  ])('does not resume a stale sequence after storage writes %s during %s', async (failureMode, lifecycle) => {
    sessionStorage.setItem(
      'lf_session_replay_recording',
      JSON.stringify({ id: 'existing-replay', rumSessionId: 'same-rum-session', startedAt: 1_000 })
    )
    sessionStorage.setItem('lf_session_replay_seq', JSON.stringify({ id: 'existing-replay', seq: 9 }))
    const { calls, fetchImpl } = recordingFetch()
    const first = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'same-rum-session' }))
    expect(first.getRecordingId()).toBe('existing-replay')
    const setItem = sessionStorage.setItem.bind(sessionStorage)
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key, value) => {
      if (key === 'lf_session_replay_seq') {
        if (failureMode === 'throw') {
          throw new DOMException('Quota exceeded', 'QuotaExceededError')
        }
        return
      }
      setItem(key, value)
    })
    emit(fullSnapshot)
    if (lifecycle === 'pagehide') {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    }
    await first.stop()
    write.mockRestore()
    const second = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'same-rum-session' }))
    try {
      expect(second.getRecordingId()).not.toBe('existing-replay')
      emit(fullSnapshot)
      await second.flush()
      expect(calls.map((call) => call.url)).toEqual([
        'https://app.example.com/replay/existing-replay?seq=9',
        `https://app.example.com/replay/${second.getRecordingId()}?seq=0`,
      ])
    } finally {
      await second.stop()
    }
  })

  it('does not restart a cached recorder when stopped before restoration completes', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await replay.stop()
    await replay.flush()
    expect(replay.recording).toBe(false)
    expect(replay.getRecordingId()).toBe('')
    expect(handles).toHaveLength(1)
  })

  it('restores a cached document from the newest persisted sequence and a fresh DOM recorder', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'same-rum-session' }))
    try {
      const recordingId = replay.getRecordingId()
      emit(fullSnapshot)
      await replay.flush()
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      sessionStorage.setItem('lf_session_replay_seq', JSON.stringify({ id: recordingId, seq: 6 }))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      await replay.flush()
      expect(replay.getRecordingId()).toBe(recordingId)
      expect(handles).toHaveLength(2)
      expect(handles[0]?.stop).toHaveBeenCalledOnce()
      emit(fullSnapshot)
      await replay.flush()
      expect(calls.map((call) => call.url)).toEqual([
        `https://app.example.com/replay/${recordingId}?seq=0`,
        `https://app.example.com/replay/${recordingId}?seq=6`,
      ])
    } finally {
      await replay.stop()
    }
  })

  it('stops the restored recording when a pending pagehide upload is rejected with HTTP 401', async () => {
    vi.useFakeTimers()
    const { calls, fetchImpl } = recordingFetch()
    let finishUpload: ((response: Response) => void) | undefined
    vi.mocked(fetchImpl).mockImplementationOnce(
      async () =>
        new Promise<Response>((resolve) => {
          finishUpload = resolve
        })
    )
    const onError = vi.fn<(error: unknown) => void>()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'same-rum-session', onError }))
    try {
      emit(fullSnapshot)
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      await drainMicrotasks()
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      await vi.advanceTimersByTimeAsync(1)
      expect(replay.recording).toBe(true)
      expect(handles).toHaveLength(2)
      emit(fullSnapshot)
      emitActivity(click)

      finishUpload?.(new Response(null, { status: 401 }))
      await vi.advanceTimersByTimeAsync(1)

      expect(replay.recording).toBe(false)
      expect(handles[1]!.stop).toHaveBeenCalledOnce()
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'rejected', status: 401 }))
      emit(fullSnapshot)
      emitActivity(click)
      await replay.flush()
      await vi.advanceTimersByTimeAsync(1_000)
      await replay.stop()
      expect(calls).toEqual([])
    } finally {
      finishUpload?.(new Response(null, { status: 401 }))
      await replay.stop()
    }
  })

  it.each([202, 413])('restores recording before a pending pagehide upload returns HTTP %s', async (status) => {
    vi.useFakeTimers()
    const { calls, fetchImpl } = recordingFetch()
    let finishUpload: ((response: Response) => void) | undefined
    vi.mocked(fetchImpl).mockImplementationOnce(
      async () =>
        new Promise<Response>((resolve) => {
          finishUpload = resolve
        })
    )
    const onError = vi.fn<(error: unknown) => void>()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'same-rum-session', onError }))
    try {
      const recordingId = replay.getRecordingId()
      emit(fullSnapshot)
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      await drainMicrotasks()
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      await vi.advanceTimersByTimeAsync(1)

      expect(replay.recording).toBe(true)
      expect(replay.getRecordingId()).toBe(recordingId)
      expect(handles).toHaveLength(2)
      emit(fullSnapshot)
      emitActivity(click)
      await replay.flush()
      expect(calls.map((call) => call.url)).toEqual([`https://app.example.com/replay/${recordingId}?seq=1`])
      expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, click])

      let stopped = false
      const stop = replay.stop().then(() => {
        stopped = true
      })
      await drainMicrotasks()
      expect(stopped).toBe(false)
      finishUpload?.(new Response(null, { status }))
      await stop
      expect(stopped).toBe(true)
      expect(onError).toHaveBeenCalledTimes(status === 413 ? 1 : 0)
    } finally {
      finishUpload?.(new Response(null, { status }))
      await vi.advanceTimersByTimeAsync(1)
      await replay.stop()
    }
  })

  it('restores recording while a previous session is still shutting down', async () => {
    vi.useFakeTimers()
    const { fetchImpl } = recordingFetch()
    let finishUpload: ((response: Response) => void) | undefined
    vi.mocked(fetchImpl).mockImplementationOnce(
      async () =>
        new Promise<Response>((resolve) => {
          finishUpload = resolve
        })
    )
    let sessionId = 'session-a'
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId }))
    try {
      emit(fullSnapshot)
      sessionId = 'session-b'
      emitActivity(click)
      await vi.waitFor(() => {
        expect(fetchImpl).toHaveBeenCalledOnce()
      })
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      await vi.advanceTimersByTimeAsync(1)

      expect(replay.recording).toBe(true)
      expect(replay.getSessionId()).toBe('session-b')
      expect(handles).toHaveLength(2)
      finishUpload?.(new Response(null, { status: 202 }))
      await vi.advanceTimersByTimeAsync(1)
      expect(handles).toHaveLength(2)
      expect(handles[1]!.stop).not.toHaveBeenCalled()
    } finally {
      finishUpload?.(new Response(null, { status: 202 }))
      await vi.advanceTimersByTimeAsync(1)
      await replay.stop()
    }
  })

  it('rolls over after two hours even when an external RUM session does not rotate', async () => {
    let now = 1_000
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { now: () => now, getSessionId: () => 'persistent-rum-session' }))
    try {
      const firstId = replay.getRecordingId()
      emit(fullSnapshot)
      await replay.flush()
      now += 2 * 60 * 60 * 1_000
      expect(replay.getSessionId()).toBe('persistent-rum-session')
      expect(replay.getRecordingId()).toBe('')
      emitActivity(click)
      await replay.flush()
      const secondId = replay.getRecordingId()
      expect(secondId).not.toBe('')
      expect(secondId).not.toBe(firstId)
      emit(fullSnapshot)
      await replay.flush()
      expect(calls.map((call) => call.url)).toEqual([
        `https://app.example.com/replay/${firstId}?seq=0`,
        `https://app.example.com/replay/${secondId}?seq=0`,
      ])
    } finally {
      await replay.stop()
    }
  })

  it('defaults to a ten-second minimum session duration', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { calls, fetchImpl } = recordingFetch()
    const config = baseConfig(fetchImpl, { flushIntervalMs: 1_000, now: () => Date.now() })
    delete config.minSessionDurationMs
    const replay = startSessionReplay(config)
    emit(fullSnapshot)

    await replay.flush()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(calls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(0)
    const endOfMinimum = { ...click, timestamp: 10_001 }
    emit(endOfMinimum)
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, endOfMinimum])
    await replay.stop()
  })

  it('re-anchors a capped recording when it reaches the minimum duration', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        flushIntervalMs: 1_000,
        maxBufferBytes: 80,
        minSessionDurationMs: 5_000,
        now: () => Date.now(),
      })
    )
    const refreshedSnapshot = { ...fullSnapshot, timestamp: 5_001 }
    handle.takeFullSnapshot.mockImplementation(() => {
      emit(refreshedSnapshot)
    })

    emit(fullSnapshot)
    await vi.advanceTimersByTimeAsync(180)
    emit(click)
    expect(calls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(4_820)
    expect(calls).toHaveLength(0)
    emit({ ...click, timestamp: 5_001 })
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    expect(handle.takeFullSnapshot).toHaveBeenCalledOnce()
    expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, refreshedSnapshot])
    await replay.stop()
  })

  it('reports uploading only once a full recording reaches its minimum duration', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { minSessionDurationMs: 5_000, now: () => Date.now() }))

    emit({ ...fullSnapshot, timestamp: 0 })
    expect(replay.recording).toBe(true)
    expect(replay.mode).toBe('full')
    expect(replay.uploading).toBe(false)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(replay.uploading).toBe(false)

    emit({ ...click, timestamp: 5_000 })
    expect(replay.uploading).toBe(true)
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    await replay.stop()
    expect(replay.uploading).toBe(false)
  })

  it('does not report a buffered recording as uploading until an error promotes it', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 1, random: rng([0.9, 0.1]) }))
    emit(fullSnapshot)
    expect(replay.mode).toBe('buffer')
    expect(replay.uploading).toBe(false)

    replay.captureError(new Error('boom'))
    await replay.flush()
    expect(replay.mode).toBe('full')
    expect(replay.uploading).toBe(true)
    await replay.stop()
  })

  it('retries a failed re-anchor before stopping the recorder', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        maxBufferBytes: 80,
        minSessionDurationMs: 5_000,
      })
    )
    const refreshedSnapshot = { ...fullSnapshot, timestamp: 5_001 }
    const lifecycle: string[] = []
    handle.takeFullSnapshot
      .mockImplementationOnce(() => {
        lifecycle.push('failed re-anchor')
      })
      .mockImplementationOnce(() => {
        lifecycle.push('successful re-anchor')
        emit(refreshedSnapshot)
      })
    handle.stop.mockImplementation(() => {
      lifecycle.push('stop')
    })

    emit(fullSnapshot)
    emit(click)
    emit({ ...click, timestamp: 5_001 })

    expect(handle.takeFullSnapshot).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(0)

    await replay.stop()

    expect(handle.takeFullSnapshot).toHaveBeenCalledTimes(2)
    expect(handle.stop).toHaveBeenCalledOnce()
    expect(lifecycle).toEqual(['failed re-anchor', 'successful re-anchor', 'stop'])
    expect(calls).toHaveLength(1)
    expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot, refreshedSnapshot])
  })

  it('flushes a chunk through the proxy URL and returns an internal session id', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    expect(replay.mode).toBe('full')
    emit(fullSnapshot)
    emit(click)
    await replay.flush()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://app.example.com/replay/${replay.getRecordingId()}?seq=0`)
    const envelope = decodeBody(calls[0]!.init.body)
    expect(envelope.version).toBe(CHUNK_ENVELOPE_VERSION)
    expect(envelope.events).toHaveLength(2)
    expect(envelope.meta.clickCount).toBe(1)
    await replay.stop()
  })

  it('takes a full DOM checkpoint every five minutes in full mode', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    try {
      expect(captured.checkoutEveryNms).toBe(300_000)
    } finally {
      await replay.stop()
    }
  })

  it('allows a minimum duration longer than the checkpoint interval to finish', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { minSessionDurationMs: 600_000 }))
    try {
      expect(captured.checkoutEveryNms).toBe(600_000)
      emit(fullSnapshot)
      emit({ ...click, timestamp: fullSnapshot.timestamp + 300_001 })
      await replay.flush()
      expect(calls).toHaveLength(0)
      // rrweb emits the triggering incremental event before taking its checkpoint.
      emit({ ...click, timestamp: fullSnapshot.timestamp + 600_001 })
      await replay.flush()
      await vi.waitFor(() => {
        expect(calls.length).toBeGreaterThan(0)
      })
    } finally {
      await replay.stop()
    }
  })

  it('uses getDistinctId per flush', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getDistinctId: () => 'signed-in-user' }))
    emit(fullSnapshot)
    await replay.flush()
    expect(decodeBody(calls[0]!.init.body).meta.distinctId).toBe('signed-in-user')
    await replay.stop()
  })

  it('uses external getSessionId and creates a fresh runtime when it changes', async () => {
    let sessionId = 'external-1'
    let accountTier = 'pro'
    const getSessionAttributes = vi.fn(() => ({ account_tier: accountTier }))
    const { calls, fetchImpl } = recordingFetch()
    const start = vi.spyOn(recorderMod, 'startRecording')
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionAttributes, getSessionId: () => sessionId }))
    const firstRecordingId = replay.getRecordingId()
    expect(replay.getSessionId()).toBe('external-1')
    emit(fullSnapshot)

    accountTier = 'enterprise'
    sessionId = 'external-2'
    emitActivity(click)
    expect(replay.recording).toBe(false)
    await replay.flush()
    expect(replay.recording).toBe(true)
    expect(start).toHaveBeenCalledTimes(2)
    const secondRecordingId = replay.getRecordingId()
    expect(secondRecordingId).not.toBe(firstRecordingId)
    emit(fullSnapshot)
    await replay.flush()
    await replay.stop()

    expect(calls.map((call) => call.url)).toEqual([
      `https://app.example.com/replay/${firstRecordingId}?seq=0`,
      `https://app.example.com/replay/${secondRecordingId}?seq=0`,
    ])
    expect(calls.map((call) => decodeBody(call.init.body).meta.sessionAttributes)).toEqual([
      { account_tier: 'pro' },
      { account_tier: 'enterprise' },
    ])
    expect(getSessionAttributes).toHaveBeenCalledTimes(2)
  })

  it('stays stopped when a callback calls stop() while a new session starts', async () => {
    vi.useFakeTimers()
    const { calls, fetchImpl } = recordingFetch()
    let sessionId = 'session-a'
    const stops: Promise<void>[] = []
    const replay: ReturnType<typeof startSessionReplay> = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionAttributes: () => {
          if (sessionId === 'session-b') {
            stops.push(replay.stop({ discard: true }))
          }
          return {}
        },
        getSessionId: () => sessionId,
      })
    )
    sessionId = 'session-b'
    await vi.advanceTimersByTimeAsync(1_000)
    await Promise.all(stops)

    expect(stops).toHaveLength(1)
    expect(replay.recording).toBe(false)
    expect(handles.map((item) => item.stop.mock.calls.length)).toEqual(handles.map(() => 1))
    emitActivity(fullSnapshot)
    emitActivity(click)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(0)
  })

  it('scrubs session attributes and redacts the URLs in them', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionAttributes: () => ({
          account_tier: 'pro',
          api_key: 'marker',
          authenticated: true,
          landing_page: 'https://app.example.com/join?code=marker',
          note: 'password=marker',
          seats: 3,
        }),
      })
    )
    emit(fullSnapshot)
    await replay.flush()
    expect(decodeBody(calls[0]!.init.body).meta.sessionAttributes).toEqual({
      account_tier: 'pro',
      api_key: '[Scrubbed]',
      authenticated: true,
      landing_page: 'https://app.example.com/join',
      note: '[Scrubbed]',
      seats: 3,
    })
    await replay.stop()
  })

  it('returns the last session id after stop() without starting a session', async () => {
    const { fetchImpl } = recordingFetch()
    let now = 1_000
    const replay = startSessionReplay(baseConfig(fetchImpl, { now: () => now }))
    const sessionId = replay.getSessionId()
    await replay.stop()
    const stored = JSON.stringify(Object.entries(sessionStorage))
    now += 24 * 60 * 60 * 1_000

    expect(replay.getSessionId()).toBe(sessionId)
    expect(JSON.stringify(Object.entries(sessionStorage))).toBe(stored)
  })

  it('starts a new recording before an error when the user has changed', async () => {
    const { calls, fetchImpl } = recordingFetch()
    let user = { id: 'user-a' }
    const replay = startSessionReplay(baseConfig(fetchImpl, { getUser: () => user, onErrorSampleRate: 1, sessionSampleRate: 0 }))
    handle.takeFullSnapshot.mockImplementation(() => {
      emit({ ...fullSnapshot, timestamp: 100 })
    })
    handle.addCustomEvent.mockImplementation((tag, payload) => {
      emit({ type: EventType.Custom, data: { tag, payload }, timestamp: 101 })
    })
    emit(fullSnapshot)
    emit(click)
    user = { id: 'user-b' }
    replay.captureError(new Error('failed'))
    await replay.flush()

    const bodies = calls.map((call) => decodeBody(call.init.body))
    expect(bodies.map((body) => [body.meta.user?.id, body.events.map((event) => event.timestamp)])).toEqual([['user-b', [100, 101]]])
    await replay.stop()
  })

  it('does not call onError for errors that occur while it runs', async () => {
    const { fetchImpl } = recordingFetch()
    const onError = vi.fn(() => {
      handle.addCustomEvent.getMockImplementation()?.('from onError', {})
    })
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => 'session', onError }))
    let failures = 0
    handle.addCustomEvent.mockImplementation(() => {
      failures++
      captured.onError?.(new Error(`failure ${String(failures)}`))
    })
    captured.onError?.(new Error('first'))
    expect(onError).toHaveBeenCalledTimes(1)
    await replay.stop()
  })

  it('handles the rejection of an async onError', async () => {
    const { fetchImpl } = recordingFetch()
    const onError = vi.fn(async () => Promise.reject(new Error('reporting failed')))
    const replay = startSessionReplay(baseConfig(fetchImpl, { onError: onError as unknown as (error: unknown) => void }))
    const unhandled = vi.fn<() => void>()
    process.on('unhandledRejection', unhandled)
    try {
      captured.onError?.(new Error('first'))
      await new Promise((resolve) => {
        setTimeout(resolve, 5)
      })
      expect(onError).toHaveBeenCalledTimes(1)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
      await replay.stop()
    }
  })

  it('reports a repeated error at most once a minute, and few distinct ones', async () => {
    const { fetchImpl } = recordingFetch()
    let now = 1_000
    const onError = vi.fn<(error: unknown) => void>()
    const replay = startSessionReplay(baseConfig(fetchImpl, { now: () => now, onError }))
    for (let index = 0; index < 100; index++) {
      captured.onError?.(new Error('same'))
    }
    expect(onError).toHaveBeenCalledTimes(1)
    for (let index = 0; index < 100; index++) {
      captured.onError?.(new Error(`distinct ${String(index)}`))
    }
    expect(onError).toHaveBeenCalledTimes(10)
    now += 60_000
    captured.onError?.(new Error('same'))
    expect(onError).toHaveBeenCalledTimes(11)
    await replay.stop()
  })

  it('does not upload rotation-only sessions during 24 hours of inactivity', async () => {
    vi.useFakeTimers()
    let now = 0
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        maxSessionDurationMs: 24 * 60 * 60 * 1_000,
        now: () => now,
        sessionIdleTimeoutMs: 30 * 60 * 1_000,
      })
    )
    emit(fullSnapshot)
    await replay.flush()
    expect(calls).toHaveLength(1)

    for (let rotation = 0; rotation < 48; rotation += 1) {
      now += 30 * 60 * 1_000 + 1
      // eslint-disable-next-line no-await-in-loop -- each rotation must settle before advancing the session clock again.
      await vi.advanceTimersByTimeAsync(1_000)
      emit(fullSnapshot)
    }
    await replay.flush()

    expect(handles).toHaveLength(49)
    expect(calls).toHaveLength(1)
    await replay.stop()
    expect(calls).toHaveLength(1)
  })

  it('releases a rotated full session on the first interaction', async () => {
    vi.useFakeTimers()
    let sessionId = 'external-1'
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId }))
    const firstRecordingId = replay.getRecordingId()
    emit(fullSnapshot)
    await replay.flush()

    sessionId = 'external-2'
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    emit(fullSnapshot)
    const secondRecordingId = replay.getRecordingId()
    await replay.flush()
    expect(calls).toHaveLength(1)

    emitActivity(click)
    await replay.flush()

    expect(calls.map((call) => call.url)).toEqual([
      `https://app.example.com/replay/${firstRecordingId}?seq=0`,
      `https://app.example.com/replay/${secondRecordingId}?seq=0`,
    ])
    expect(decodeBody(calls[1]!.init.body).events).toEqual([fullSnapshot, click])
    await replay.stop()
  })

  it('holds a session that a background mutation rotates before the session monitor runs', async () => {
    vi.useFakeTimers()
    let sessionId = 'external-1'
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId }))
    const firstRecordingId = replay.getRecordingId()
    emit(fullSnapshot)
    await replay.flush()

    const mutation: RrwebEvent = { type: EventType.IncrementalSnapshot, data: { source: IncrementalSource.Mutation }, timestamp: 3 }
    sessionId = 'external-2'
    emit(mutation)
    await replay.flush()
    expect(handles).toHaveLength(2)
    const secondRecordingId = replay.getRecordingId()
    emit(fullSnapshot)
    emit(mutation)
    await vi.advanceTimersByTimeAsync(60_000)
    await replay.flush()
    expect(replay.uploading).toBe(false)
    expect(calls).toHaveLength(1)

    emitActivity(click)
    await replay.flush()

    expect(calls.map((call) => call.url)).toEqual([
      `https://app.example.com/replay/${firstRecordingId}?seq=0`,
      `https://app.example.com/replay/${secondRecordingId}?seq=0`,
    ])
    expect(decodeBody(calls[1]!.init.body).events).toEqual([fullSnapshot, mutation, click])
    await replay.stop()
  })

  it('uploads a released rotated session on the active cadence', async () => {
    vi.useFakeTimers()
    let now = 0
    let sessionId = 'external-1'
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId, now: () => now }))
    emit(fullSnapshot)
    await replay.flush()

    sessionId = 'external-2'
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    emit(fullSnapshot)

    now = 5 * 60_000
    emitActivity(click)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2)
    })

    expect(decodeBody(calls[1]!.init.body).events).toEqual([fullSnapshot, click])
    await replay.stop()
  })

  it('discards a held session that is superseded at the first interaction', async () => {
    vi.useFakeTimers()
    let sessionId = 'external-1'
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId }))
    const firstRecordingId = replay.getRecordingId()
    emit(fullSnapshot)
    await replay.flush()

    sessionId = 'external-2'
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    emit(fullSnapshot)

    sessionId = 'external-3'
    emitActivity(click)
    await replay.flush()
    const thirdRecordingId = replay.getRecordingId()
    emit(fullSnapshot)
    emitActivity(click)
    await replay.flush()

    expect(calls.map((call) => call.url)).toEqual([
      `https://app.example.com/replay/${firstRecordingId}?seq=0`,
      `https://app.example.com/replay/${thirdRecordingId}?seq=0`,
    ])
    await replay.stop()
  })

  it('flushes recent activity after five seconds', async () => {
    vi.useFakeTimers()
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    const sessionId = replay.getRecordingId()
    emit(fullSnapshot)
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1)
    })
    expect(calls[0]!.url).toBe(`https://app.example.com/replay/${sessionId}?seq=0`)
    expect(decodeBody(calls[0]!.init.body).events).toEqual([fullSnapshot])
    await replay.stop()
    expect(calls).toHaveLength(1)
  })

  it('resolves sampling independently when external sessions rotate through full, off, and buffer', async () => {
    vi.useFakeTimers()
    let sessionId = 'session-full'
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => sessionId,
        sessionSampleRate: 0.5,
        onErrorSampleRate: 0.5,
        random: rng([0.1, 0.9, 0.9, 0.9, 0.1]),
      })
    )
    expect(replay.mode).toBe('full')

    sessionId = 'session-off'
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    expect(replay.mode).toBe('off')
    expect(replay.recording).toBe(false)

    sessionId = 'session-buffer'
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    expect(replay.mode).toBe('buffer')
    expect(replay.recording).toBe(true)
    await replay.stop()
  })

  it('resolves sampling independently when internal sessions expire through full, off, and buffer', async () => {
    vi.useFakeTimers()
    let now = 0
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        maxSessionDurationMs: 10_000,
        now: () => now,
        onErrorSampleRate: 0.5,
        random: rng([0.1, 0.9, 0.9, 0.9, 0.1]),
        sessionIdleTimeoutMs: 100,
        sessionSampleRate: 0.5,
      })
    )
    const fullSessionId = replay.getSessionId()
    expect(replay.mode).toBe('full')

    now = 200
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    const offSessionId = replay.getSessionId()
    expect(offSessionId).not.toBe(fullSessionId)
    expect(replay.mode).toBe('off')
    expect(replay.recording).toBe(false)

    now = 400
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    expect(replay.getSessionId()).not.toBe(offSessionId)
    expect(replay.mode).toBe('buffer')
    expect(replay.recording).toBe(true)
    await replay.stop()
  })
})

describe('startSessionReplay errors', () => {
  it('surfaces window errors and promise rejections as custom events', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    const error = new Error('boom')
    error.stack = 'STACK'
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom', filename: 'app.js', error }))
    dispatchRejection('plain')

    expect(handle.addCustomEvent).toHaveBeenCalledWith(CustomTag.Error, {
      message: 'boom',
      source: 'app.js',
      stack: 'STACK',
    })
    expect(handle.addCustomEvent).toHaveBeenCalledWith(CustomTag.Error, { message: 'plain', stack: undefined })
    await replay.stop()
  })

  it('retains the last-known session id when an external callback throws', async () => {
    vi.useFakeTimers()
    let calls = 0
    const onError = vi.fn<() => void>()
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => {
          calls += 1
          if (calls > 1) {
            throw new Error('session callback failed')
          }
          return 'stable-session'
        },
        onError,
      })
    )

    expect(replay.getSessionId()).toBe('stable-session')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(replay.getSessionId()).toBe('stable-session')
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'session callback failed' }))
    await replay.stop()
  })

  it('records only the type of an object value, never its fields', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))

    replay.captureError({ api_key: 'secret-key', password: 'secret-password' })
    dispatchRejection({ message: { token: 'secret-token' } })
    dispatchRejection(['secret-entry'])

    const messages = handle.addCustomEvent.mock.calls
      .filter(([tag]) => tag === CustomTag.Error)
      .map(([, payload]) => (payload as { message: string }).message)
    expect(messages).toEqual(['[object Object]', '[object Object]', '[object Array]'])
    await replay.stop()
  })

  it('records an error event for a value whose getters throw', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    const hostile = Object.defineProperties(
      {},
      {
        message: { get: () => raise() },
        stack: { get: () => raise() },
        [Symbol.toStringTag]: { get: () => raise() },
      }
    )

    replay.captureError(hostile)
    dispatchRejection(Object.defineProperty({}, Symbol.toStringTag, { get: () => raise() }))

    const payloads = handle.addCustomEvent.mock.calls.filter(([tag]) => tag === CustomTag.Error).map(([, payload]) => payload)
    expect(payloads).toEqual([{ message: '[object Object]' }, { message: '[object Object]' }])
    await replay.stop()
  })

  it('coerces non-string rejection messages', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))

    dispatchRejection({ message: 42, stack: 'STACK' })
    expect(handle.addCustomEvent).toHaveBeenCalledWith(CustomTag.Error, { message: '42', stack: 'STACK' })
    await replay.stop()
  })
})

describe('startSessionReplay buffer mode', () => {
  it('buffers until an error triggers upload', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 1, random: rng([0.9, 0.1]) }))
    expect(replay.mode).toBe('buffer')
    expect(captured.checkoutEveryNms).toBe(120_000)
    emit(fullSnapshot)
    await replay.flush()
    expect(calls).toHaveLength(0)

    window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }))
    expect(replay.mode).toBe('full')
    const recordingId = replay.getRecordingId()
    await replay.stop()
    expect(calls.map((call) => call.url)).toEqual([`https://app.example.com/replay/${recordingId}?seq=0`])
  })

  it('promotes a buffered replay for an error passed to captureError', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 1, random: rng([0.9, 0.1]) }))
    emit(fullSnapshot)
    const error = new Error('handled')
    error.stack = 'STACK'

    replay.captureError(error)

    expect(replay.mode).toBe('full')
    expect(handle.addCustomEvent).toHaveBeenCalledWith(CustomTag.Error, { message: 'handled', stack: 'STACK' })
    const recordingId = replay.getRecordingId()
    await replay.stop()
    expect(calls.map((call) => call.url)).toEqual([`https://app.example.com/replay/${recordingId}?seq=0`])
  })

  it('records when a later captured error occurred', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 1, random: rng([0.9, 0.1]) }))

    replay.captureError('startup failed', { timestamp: 500 })

    expect(replay.mode).toBe('full')
    expect(handle.addCustomEvent).toHaveBeenCalledWith(CustomTag.Error, { message: 'startup failed', timestamp: 500 })
    await replay.stop()
  })

  it('adds an error object once when it is both captured and uncaught', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 1, random: rng([0.9, 0.1]) }))
    const error = new Error('reported, then rethrown')

    replay.captureError(error)
    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }))
    replay.captureError(error)

    expect(handle.addCustomEvent.mock.calls.filter(([tag]) => tag === CustomTag.Error)).toHaveLength(1)
    await replay.stop()
  })

  it('leaves global errors to the caller when captureGlobalErrors is false', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, { captureGlobalErrors: false, sessionSampleRate: 0, onErrorSampleRate: 1, random: rng([0.9, 0.1]) })
    )
    emit(fullSnapshot)

    window.dispatchEvent(new ErrorEvent('error', { message: 'uncaught' }))
    dispatchRejection(new Error('rejected'))

    expect(replay.mode).toBe('buffer')
    expect(handle.addCustomEvent).not.toHaveBeenCalledWith(CustomTag.Error, expect.anything())
    await replay.stop()
    expect(calls).toHaveLength(0)
  })

  it('does not treat resource load failures as unhandled JavaScript errors', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { sessionSampleRate: 0, onErrorSampleRate: 1, random: rng([0.9, 0.1]) }))
    emit(fullSnapshot)
    const image = document.createElement('img')
    document.body.append(image)

    image.dispatchEvent(new Event('error'))

    expect(replay.mode).toBe('buffer')
    expect(handle.addCustomEvent).not.toHaveBeenCalledWith(CustomTag.Error, expect.anything())
    await replay.stop()
    expect(calls).toHaveLength(0)
    image.remove()
  })

  it('persists full mode after an error promotes a buffered replay', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => 'buffered-session',
        onErrorSampleRate: 1,
        random: rng([0.9, 0.1]),
        sessionSampleRate: 0,
      })
    )
    expect(replay.mode).toBe('buffer')
    emit(fullSnapshot)

    window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }))
    expect(replay.mode).toBe('full')
    await replay.stop()
    expect(calls).toHaveLength(1)

    const random = vi.fn(() => 0.99)
    const nextReplay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => 'buffered-session',
        onErrorSampleRate: 1,
        random,
        sessionSampleRate: 0,
      })
    )
    expect(nextReplay.mode).toBe('full')
    expect(random).not.toHaveBeenCalled()
    await nextReplay.stop()
  })

  it('does not promote or flush after custom-event handling deactivates the runtime', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        onErrorSampleRate: 1,
        random: rng([0.9, 0.1]),
        sessionSampleRate: 0,
      })
    )
    handle.addCustomEvent.mockImplementationOnce(() => {
      replay.stop().catch(() => undefined)
    })

    window.dispatchEvent(new ErrorEvent('error', { message: 'deactivate during error capture' }))
    await replay.stop()

    expect(calls).toHaveLength(0)
  })

  it('does not leak error promotion into a later session sampling decision', async () => {
    vi.useFakeTimers()
    let sessionId = 'promoted-session'
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionId: () => sessionId,
        onErrorSampleRate: 0.5,
        random: rng([0.9, 0.1, 0.9, 0.9]),
        sessionSampleRate: 0.5,
      })
    )
    expect(replay.mode).toBe('buffer')
    window.dispatchEvent(new ErrorEvent('error', { message: 'promote this session' }))
    expect(replay.mode).toBe('full')

    sessionId = 'sampled-off-session'
    await vi.advanceTimersByTimeAsync(1_000)
    await replay.flush()
    expect(replay.mode).toBe('off')
    expect(replay.recording).toBe(false)
    await replay.stop()
  })
})

describe('startSessionReplay lifecycle', () => {
  it('flushes keepalive on visibility hidden', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    emit(fullSnapshot)
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await drainMicrotasks()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init.keepalive).toBe(true)
    await replay.stop()
  })

  it('flushes keepalive on pagehide while the document is still visible', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    emit(fullSnapshot)
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    window.dispatchEvent(new PageTransitionEvent('pagehide'))
    await drainMicrotasks()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init.keepalive).toBe(true)
    await replay.stop()
  })

  it('does not let a throwing onError callback escape from transport reporting', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 400 })) as unknown as typeof fetch
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        onError: () => {
          throw new Error('consumer reporter failed')
        },
      })
    )
    emit(fullSnapshot)
    await expect(replay.flush()).resolves.toBeUndefined()
    await expect(replay.stop()).resolves.toBeUndefined()
  })

  it('contains and reports a throwing session attributes callback', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const callbackError = new Error('session dimensions unavailable')
    const onError = vi.fn<(error: unknown) => void>()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        getSessionAttributes: () => {
          throw callbackError
        },
        onError,
      })
    )

    emit(fullSnapshot)
    await replay.flush()
    await replay.stop()

    expect(onError).toHaveBeenCalledExactlyOnceWith(callbackError)
    expect(decodeBody(calls[0]!.init.body).meta).not.toHaveProperty('sessionAttributes')
  })

  it('does not leak a rejected fire-and-forget pagehide flush when onError throws', async () => {
    const uploadError = new Error('pagehide upload failed')
    const onError = vi.fn(() => {
      throw new Error('consumer reporter failed')
    })
    const unhandledRejection = vi.fn<(reason: unknown) => void>()
    process.on('unhandledRejection', unhandledRejection)
    const fetchImpl = vi.fn(async () => {
      throw uploadError
    }) as unknown as typeof fetch
    const replay = startSessionReplay(baseConfig(fetchImpl, { onError }))
    try {
      emit(fullSnapshot)
      window.dispatchEvent(new PageTransitionEvent('pagehide'))
      await vi.waitFor(() => {
        expect(fetchImpl).toHaveBeenCalledTimes(1)
      })
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })

      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ cause: uploadError, reason: 'unconfirmed', seq: 0 }))
      expect(unhandledRejection).not.toHaveBeenCalled()
      await expect(replay.stop()).resolves.toBeUndefined()
    } finally {
      process.off('unhandledRejection', unhandledRejection)
    }
  })

  it('keeps transition state truthful and prevents pending activation when stop races a delayed old-session flush', async () => {
    let sessionId = 'session-old'
    let resolveFetch: ((response: Response) => void) | undefined
    const calls: string[] = []
    const fetchImpl = vi.fn(
      async (url: string | URL) =>
        new Promise<Response>((resolve) => {
          calls.push(String(url))
          resolveFetch = resolve
        })
    ) as unknown as typeof fetch
    const start = vi.spyOn(recorderMod, 'startRecording')
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId }))
    const firstRecordingId = replay.getRecordingId()
    emit(fullSnapshot)

    sessionId = 'session-new'
    emit(click)
    expect(replay.mode).toBe('off')
    expect(replay.recording).toBe(false)
    emit(click)

    let flushSettled = false
    const flushPromise = replay.flush().then(() => {
      flushSettled = true
    })
    const stopPromise = replay.stop()
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })
    expect(flushSettled).toBe(false)

    resolveFetch?.(new Response(null, { status: 202 }))
    await flushPromise
    await stopPromise

    expect(start).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([`https://app.example.com/replay/${firstRecordingId}?seq=0`])
    expect(decodeBody(vi.mocked(fetchImpl).mock.calls[0]![1]?.body).events).toEqual([fullSnapshot])
  })

  it('activates the next session after the old-session final flush fails', async () => {
    let sessionId = 'session-old'
    const onError = vi.fn<(error: unknown) => void>()
    const calls: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL) => {
      calls.push(String(url))
      return new Response(null, { status: calls.length === 1 ? 413 : 202 })
    }) as unknown as typeof fetch
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId, onError }))
    const firstRecordingId = replay.getRecordingId()
    emit(fullSnapshot)

    sessionId = 'session-new'
    emit(click)
    await replay.flush()
    expect(replay.recording).toBe(true)
    const secondRecordingId = replay.getRecordingId()
    expect(onError).toHaveBeenCalledTimes(1)

    emit(fullSnapshot)
    emitActivity(click)
    await replay.flush()
    await replay.stop()
    expect(calls).toEqual([
      `https://app.example.com/replay/${firstRecordingId}?seq=0`,
      `https://app.example.com/replay/${secondRecordingId}?seq=0`,
    ])
  })

  it('awaits the final stop flush and makes repeated stop calls idempotent', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    emit(fullSnapshot)

    await replay.stop()
    await replay.stop()

    expect(handle.stop).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init.keepalive).toBe(false)

    const callsAfterStop = calls.length
    window.dispatchEvent(new ErrorEvent('error', { message: 'late' }))
    await drainMicrotasks()
    expect(calls).toHaveLength(callsAfterStop)
  })

  it('resolves stop within one upload timeout when every upload hangs', async () => {
    const seqs: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL) => {
      seqs.push(new URL(String(url)).searchParams.get('seq')!)
      return new Promise<Response>(() => {})
    }) as unknown as typeof fetch
    const onError = vi.fn<(error: unknown) => void>()
    const replay = startSessionReplay(baseConfig(fetchImpl, { onError }))
    emit(fullSnapshot)
    const flushes = [replay.flush()]
    await vi.waitFor(() => {
      expect(seqs).toEqual(['0'])
    })
    emit(click)
    flushes.push(replay.flush())
    await drainMicrotasks()
    emit({ ...click, timestamp: 3 })

    vi.useFakeTimers()
    let stopped = false
    const stop = replay.stop().then(() => {
      stopped = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect([...seqs].sort()).toEqual(['0', '1', '2'])
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stop
    await Promise.all(flushes)

    expect(handle.stop).toHaveBeenCalledTimes(1)
    expect(
      onError.mock.calls.map(([error]) => {
        const { reason, seq } = error as { reason: string; seq: number }
        return { reason, seq }
      })
    ).toEqual([
      { reason: 'unconfirmed', seq: 0 },
      { reason: 'unconfirmed', seq: 1 },
      { reason: 'unconfirmed', seq: 2 },
    ])
  })

  it('takes a recorder full snapshot after a rejected chunk', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 413 })) as unknown as typeof fetch
    const onError = vi.fn<(error: unknown) => void>()
    const replay = startSessionReplay(baseConfig(fetchImpl, { onError }))
    emit(fullSnapshot)
    await replay.flush()
    expect(handle.takeFullSnapshot).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(handle.takeFullSnapshot).toHaveBeenCalledTimes(1)
    })

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ReplayUploadError', reason: 'rejected', seq: 0, status: 413 }))
    await replay.stop()
  })

  it.each([401, 402, 403])('stops recording and detaches the recorder after a permanent %i rejection', async (status) => {
    vi.useFakeTimers()
    let sessionId = 'session-1'
    const fetchImpl = vi.fn(async () => new Response(null, { status })) as unknown as typeof fetch
    const onError = vi.fn<(error: unknown) => void>()
    const start = vi.mocked(recorderMod.startRecording)
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId, onError }))
    emit(fullSnapshot)
    await replay.flush()
    await vi.advanceTimersByTimeAsync(0)

    expect(replay.recording).toBe(false)
    expect(replay.mode).toBe('off')
    expect(handle.stop).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'ReplayUploadError', reason: 'rejected', status }))

    sessionId = 'session-2'
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(handle.takeFullSnapshot).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalledOnce()
    expect(fetchImpl).toHaveBeenCalledOnce()
    await replay.stop()
  })

  it('stops the controller when the previous recording is rejected after a session rotation', async () => {
    let sessionId = 'session-old'
    const calls: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL) => {
      calls.push(String(url))
      return new Response(null, { status: 401 })
    }) as unknown as typeof fetch
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId, onError: () => undefined }))
    const firstRecordingId = replay.getRecordingId()
    emit(fullSnapshot)

    sessionId = 'session-new'
    emit(click)
    await replay.flush()
    await vi.waitFor(() => {
      expect(replay.recording).toBe(false)
    })
    // The rejection arrives while the old recording shuts down, before the next one starts.
    expect(handles).toHaveLength(1)
    expect(handles[0]!.stop).toHaveBeenCalledOnce()

    emit(fullSnapshot)
    emitActivity(click)
    await replay.flush()
    expect(calls).toEqual([`https://app.example.com/replay/${firstRecordingId}?seq=0`])
  })

  it('honors capture toggles', async () => {
    const { fetchImpl } = recordingFetch()
    const consoleSpy = vi.spyOn(captureMod, 'captureConsole')
    const networkSpy = vi.spyOn(captureMod, 'captureNetwork')
    const navigationSpy = vi.spyOn(captureMod, 'captureNavigation')
    const replay = startSessionReplay(baseConfig(fetchImpl, { captureConsole: false, captureNetwork: false, captureNavigation: false }))

    expect(consoleSpy).not.toHaveBeenCalled()
    expect(networkSpy).not.toHaveBeenCalled()
    expect(navigationSpy).not.toHaveBeenCalled()
    await replay.stop()
  })

  it('applies privacy-safe defaults and preserves selective masking opt-in', async () => {
    const { fetchImpl } = recordingFetch()
    const defaultConfig = baseConfig(fetchImpl)
    delete defaultConfig.captureConsole
    delete defaultConfig.maskAllInputs
    delete defaultConfig.maskAllText
    delete defaultConfig.maskTextSelector
    delete defaultConfig.redactUrlPatterns
    const defaultReplay = startSessionReplay(defaultConfig)

    expect(captured).toMatchObject({
      maskAllImages: true,
      maskAllInputs: true,
      maskAllText: true,
      maskTextSelector: '',
    })
    expect(captured.redactUrlPatterns).toHaveLength(1)
    expect(captured.redactUrlPatterns[0]?.test('https://app.example.test/?token=secret')).toBe(true)
    await defaultReplay.stop()

    const selectiveReplay = startSessionReplay(
      baseConfig(fetchImpl, {
        maskAllText: false,
        maskTextSelector: '.secret',
        redactUrlPatterns: [],
      })
    )
    expect(captured).toMatchObject({
      maskAllImages: false,
      maskAllText: false,
      maskTextSelector: '.secret',
      redactUrlPatterns: [],
    })
    await selectiveReplay.stop()
  })

  it.each([
    { maskAllText: true, maskAllImages: false },
    { maskAllText: false, maskAllImages: true },
  ])('keeps an explicit maskAllImages ($maskAllImages) over maskAllText ($maskAllText)', async (options) => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, options))
    expect(captured).toMatchObject(options)
    await replay.stop()
  })

  it('passes the URL transform to the recorder and captures and reports its errors', async () => {
    const { fetchImpl } = recordingFetch()
    const networkSpy = vi.spyOn(captureMod, 'captureNetwork').mockReturnValue(() => {})
    const navigationSpy = vi.spyOn(captureMod, 'captureNavigation').mockReturnValue(() => {})
    const transformError = new Error('transform failed')
    const onError = vi.fn<(error: unknown) => void>()
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        captureNetwork: true,
        captureNavigation: true,
        onError,
        transformUrl: (url) => {
          if (url.includes('fail')) {
            throw transformError
          }
          return `${url}/transformed`
        },
      })
    )

    const transformUrl = captured.transformUrl
    expect(networkSpy.mock.calls[0]![1].transformUrl).toBe(transformUrl)
    expect(navigationSpy.mock.calls[0]![1]?.transformUrl).toBe(transformUrl)
    expect(transformUrl?.('https://app.example.test/a')).toBe('https://app.example.test/a/transformed')
    expect(() => transformUrl?.('https://app.example.test/fail')).toThrow(transformError)
    expect(() => transformUrl?.('https://app.example.test/fail-again')).toThrow(transformError)
    expect(onError.mock.calls).toEqual([[transformError]])
    expect(Symbol.for('logfire.sdk.internal') in transformError).toBe(false)
    await replay.stop()
  })

  it('does not install console capture by default', async () => {
    const { fetchImpl } = recordingFetch()
    const consoleSpy = vi.spyOn(captureMod, 'captureConsole')
    const config = baseConfig(fetchImpl)
    delete config.captureConsole
    const replay = startSessionReplay(config)

    expect(consoleSpy).not.toHaveBeenCalled()
    await replay.stop()
  })

  it('wires capture modules to rrweb custom events by default', async () => {
    const { fetchImpl } = recordingFetch()
    const consoleSpy = vi.spyOn(captureMod, 'captureConsole').mockReturnValue(() => {})
    const networkSpy = vi.spyOn(captureMod, 'captureNetwork').mockReturnValue(() => {})
    const navigationSpy = vi.spyOn(captureMod, 'captureNavigation').mockReturnValue(() => {})
    const replay = startSessionReplay(baseConfig(fetchImpl, { captureConsole: true, captureNetwork: true, captureNavigation: true }))

    const consoleEmit = consoleSpy.mock.calls[0]![0]
    const networkEmit = networkSpy.mock.calls[0]![0]
    const navigationEmit = navigationSpy.mock.calls[0]![0]
    consoleEmit('console.tag', { value: 1 })
    networkEmit('network.tag', { value: 2 })
    navigationEmit('navigation.tag', { value: 3 })
    expect(handle.addCustomEvent).toHaveBeenCalledWith('console.tag', { value: 1 })
    expect(handle.addCustomEvent).toHaveBeenCalledWith('network.tag', { value: 2 })
    expect(handle.addCustomEvent).toHaveBeenCalledWith('navigation.tag', { value: 3 })
    await replay.stop()
  })
})

describe('startSessionReplay config validation', () => {
  it('throws on empty replayUrl', () => {
    const { fetchImpl } = recordingFetch()
    expect(() => startSessionReplay(baseConfig(fetchImpl, { replayUrl: '' }))).toThrow(/replayUrl.*required/u)
  })

  it.each(['https://app.example.com/replay?token=x', '/replay#fragment'])(
    'throws when replayUrl contains a query or fragment: %s',
    (replayUrl) => {
      const { fetchImpl } = recordingFetch()
      expect(() => startSessionReplay(baseConfig(fetchImpl, { replayUrl }))).toThrow(/must not contain a query or fragment/u)
    }
  )

  it('retains standalone root replayUrl support', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { replayUrl: '/' }))
    expect(replay.recording).toBe(true)
    await replay.stop()
  })

  it('throws when fetch is unavailable', () => {
    vi.stubGlobal('fetch', undefined)
    expect(() =>
      startSessionReplay({
        replayUrl: 'https://app.example.com/replay',
        captureConsole: false,
        captureNetwork: false,
        captureNavigation: false,
      })
    ).toThrow(/no `fetch` available/u)
  })
})

describe('consent-gated start', () => {
  it('records, stores, and sends nothing until start()', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const getSessionId = vi.fn(() => 'consent-session')
    const replay = startSessionReplay(baseConfig(fetchImpl, { autoStart: false, getSessionId }))

    replay.captureError(new Error('before consent'))
    await replay.flush()

    expect(recorderMod.startRecording).not.toHaveBeenCalled()
    expect(getSessionId).not.toHaveBeenCalled()
    expect(sessionStorage.length).toBe(0)
    expect(replay.recording).toBe(false)
    expect(replay.mode).toBe('off')
    expect(replay.getSessionId()).toBe('')
    expect(replay.getRecordingId()).toBe('')

    await Promise.all([replay.start(), replay.start()])
    await replay.start()
    expect(recorderMod.startRecording).toHaveBeenCalledTimes(1)
    expect(replay.recording).toBe(true)
    expect(replay.mode).toBe('full')

    emit(fullSnapshot)
    await replay.flush()
    const [upload] = calls
    expect(calls).toHaveLength(1)
    expect(decodeBody(upload?.init.body).events.map((event) => event.type)).toEqual([EventType.FullSnapshot])
    await replay.stop()
  })

  it('treats start() as a no-op on a replay that started automatically', async () => {
    const { fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl))
    await replay.start()
    expect(recorderMod.startRecording).toHaveBeenCalledTimes(1)
    await replay.stop()
  })

  it('never starts after stop(), and releases the page for another replay', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { autoStart: false }))

    await replay.stop({ discard: true })
    await replay.start()

    expect(recorderMod.startRecording).not.toHaveBeenCalled()
    expect(replay.recording).toBe(false)
    expect(calls).toHaveLength(0)
    const next = startSessionReplay(baseConfig(fetchImpl))
    expect(next.recording).toBe(true)
    await next.stop()
  })

  it('detaches the recorder and sends nothing when stop() discards during start()', async () => {
    const { calls, fetchImpl } = recordingFetch()
    const replay = startSessionReplay(baseConfig(fetchImpl, { autoStart: false }))

    const started = replay.start()
    emit(fullSnapshot)
    const stopped = replay.stop({ discard: true })
    await Promise.all([started, stopped])

    expect(handle.stop).toHaveBeenCalledTimes(1)
    expect(replay.recording).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it.each([{ discard: true }, undefined])('applies a stop(%o) that an application callback makes during start()', async (stopOptions) => {
    const { calls, fetchImpl } = recordingFetch()
    let stoppedDuringStart: Promise<void> | undefined
    const replay = startSessionReplay(
      baseConfig(fetchImpl, {
        autoStart: false,
        // Building the controller reads the session id, before start() returns.
        getSessionId: () => {
          stoppedDuringStart ??= replay.stop(stopOptions)
          return 'consent-session'
        },
      })
    )

    await replay.start()
    expect(stoppedDuringStart).toBeDefined()
    await stoppedDuringStart
    emit(fullSnapshot)
    await replay.flush()
    await drainMicrotasks()

    expect(handle.stop).toHaveBeenCalledTimes(1)
    expect(replay.recording).toBe(false)
    expect(replay.mode).toBe('off')
    expect(calls).toHaveLength(0)
    // The stopped replay released the page, so another one can start.
    const next = startSessionReplay(baseConfig(fetchImpl))
    await next.stop()
  })

  it('reports a failed start() and stays stopped', async () => {
    const { fetchImpl } = recordingFetch()
    vi.mocked(recorderMod.startRecording).mockImplementationOnce(() => {
      throw new Error('rrweb failed')
    })
    const replay = startSessionReplay(baseConfig(fetchImpl, { autoStart: false }))

    await expect(replay.start()).rejects.toThrow('rrweb failed')
    await expect(replay.start()).rejects.toThrow('rrweb failed')
    expect(replay.recording).toBe(false)
    const next = startSessionReplay(baseConfig(fetchImpl))
    await next.stop()
  })

  it('drops queued chunks and sends no more when stop() discards with an upload pending', async () => {
    const seqs: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL) => {
      seqs.push(new URL(String(url)).searchParams.get('seq')!)
      return new Promise<Response>(() => {})
    }) as unknown as typeof fetch
    const onError = vi.fn<(error: unknown) => void>()
    const replay = startSessionReplay(baseConfig(fetchImpl, { onError }))
    emit(fullSnapshot)
    const flushes = [replay.flush()]
    await vi.waitFor(() => {
      expect(seqs).toEqual(['0'])
    })
    emit(click)
    flushes.push(replay.flush())
    await drainMicrotasks()
    emit({ ...click, timestamp: 3 })

    vi.useFakeTimers()
    let stopped = false
    const stop = replay.stop({ discard: true }).then(() => {
      stopped = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(stopped).toBe(true)
    await stop
    await vi.advanceTimersByTimeAsync(60_000)
    // The first flush waits for the request on the wire, which this fetch never answers.
    await Promise.all(flushes.slice(1))

    // Only the request that was already on the wire was sent.
    expect(seqs).toEqual(['0'])
    expect(handle.stop).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it('withdraws a recording that a session change is still uploading', async () => {
    const uploads: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const parsed = new URL(String(url))
      uploads.push(`${parsed.pathname.split('/').at(-1) ?? ''}:${parsed.searchParams.get('seq') ?? ''}`)
      return new Promise<Response>(() => {})
    }) as unknown as typeof fetch
    let sessionId = 'first-session'
    const replay = startSessionReplay(baseConfig(fetchImpl, { getSessionId: () => sessionId }))
    const firstRecording = replay.getRecordingId()
    emit(fullSnapshot)
    const flushes = [replay.flush()]
    await vi.waitFor(() => {
      expect(uploads).toEqual([`${firstRecording}:0`])
    })
    emit(click)
    flushes.push(replay.flush())
    await drainMicrotasks()

    vi.useFakeTimers()
    sessionId = 'second-session'
    emit({ ...click, timestamp: 3 })
    const stopped = replay.stop({ discard: true })
    await vi.advanceTimersByTimeAsync(60_000)
    await stopped

    expect(uploads).toEqual([`${firstRecording}:0`])
    expect(replay.recording).toBe(false)
    await Promise.all(flushes.slice(1))
  })

  it.each(['flush', 'pagehide'] as const)(
    'starts no request when consent is withdrawn while upload headers resolve (%s)',
    async (trigger) => {
      let releaseHeaders!: () => void
      const headersGate = new Promise<void>((resolve) => {
        releaseHeaders = resolve
      })
      const headers = vi.fn(async () => {
        await headersGate
        return { 'X-Test': 'consent' }
      })
      const { calls, fetchImpl } = recordingFetch()
      const onError = vi.fn<(error: unknown) => void>()
      const replay = startSessionReplay(baseConfig(fetchImpl, { headers, onError }))
      emit(fullSnapshot)
      const flushed = trigger === 'flush' ? replay.flush() : Promise.resolve()
      if (trigger === 'pagehide') {
        window.dispatchEvent(new PageTransitionEvent('pagehide'))
      }
      await vi.waitFor(() => {
        expect(headers).toHaveBeenCalled()
      })

      const stopped = replay.stop({ discard: true })
      releaseHeaders()
      await Promise.all([flushed, stopped])
      await drainMicrotasks()

      expect(calls).toHaveLength(0)
      expect(onError).not.toHaveBeenCalled()
    }
  )

  it('drops what a graceful stop() has not sent yet when a discarding stop() follows', async () => {
    const seqs: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL) => {
      seqs.push(new URL(String(url)).searchParams.get('seq')!)
      return new Promise<Response>(() => {})
    }) as unknown as typeof fetch
    const replay = startSessionReplay(baseConfig(fetchImpl))
    emit(fullSnapshot)
    const flushes = [replay.flush()]
    await vi.waitFor(() => {
      expect(seqs).toEqual(['0'])
    })
    emit(click)
    flushes.push(replay.flush())
    await drainMicrotasks()

    vi.useFakeTimers()
    const graceful = replay.stop()
    const discarding = replay.stop({ discard: true })
    await vi.advanceTimersByTimeAsync(10_000)
    await Promise.all([graceful, discarding, ...flushes])

    expect(seqs).toEqual(['0'])
  })
})

function baseConfig(fetchImpl: typeof fetch, overrides: Partial<SessionReplayConfig> = {}): SessionReplayConfig {
  return {
    replayUrl: 'https://app.example.com/replay',
    sessionSampleRate: 1,
    onErrorSampleRate: 1,
    random: () => 0,
    now: () => 1_000,
    minSessionDurationMs: 0,
    fetchImpl,
    captureConsole: false,
    captureNetwork: false,
    captureNavigation: false,
    ...overrides,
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

async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index++) {
    // eslint-disable-next-line no-await-in-loop -- this deliberately drains sequential microtasks.
    await Promise.resolve()
  }
}

function rng(values: number[]): () => number {
  let index = 0
  return () => values[index++] ?? 1
}

function raise(): never {
  throw new Error('hostile getter')
}

function dispatchRejection(reason: unknown): void {
  const event = new Event('unhandledrejection') as Event & { reason: unknown }
  event.reason = reason
  window.dispatchEvent(event)
}
