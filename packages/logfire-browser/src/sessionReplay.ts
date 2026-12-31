import type { Tracer } from '@opentelemetry/api'
import { diag } from '@opentelemetry/api'
import { ATTRIBUTES_SDK_INTERNAL_KEY, Level, logfireApiConfig, markSdkInternalError, serializeAttributes } from 'logfire'

import type { BaseScrubber } from 'logfire'
import type { BrowserSessionManager, BrowserUser } from './browserSession'
import type { BrowserMetricsOptions } from './browserMetrics'
import { callHeaderCallback } from './headerCallbacks'
import { assertBrowserReplayUrl, createTelemetryUrlPatterns } from './telemetryUrls'

import type { SessionReplayConfig as PeerSessionReplayConfig } from '@pydantic/logfire-session-replay'

export type MaybePromise<T> = T | Promise<T>

export interface BrowserSessionReplayRuntime {
  readonly recording: boolean
  readonly mode: 'full' | 'buffer' | 'off'
  /** Absent from replay packages older than 0.9. */
  readonly uploading?: boolean | undefined
  getSessionId(): string
  /** Absent from replay packages older than 0.6. */
  captureError?(error: unknown, options?: { timestamp?: number }): void
  /** Present in replay packages that separate a DOM recording from its RUM session. */
  getRecordingId?(): string
  flush(): Promise<void>
  /** Replay packages without `start()` ignore `discard` and upload buffered events. */
  stop(options?: BrowserSessionReplayStopOptions): Promise<void>
}

export interface BrowserSessionReplayStopOptions {
  /**
   * Drop buffered events and queued chunks instead of uploading them, for withdrawn consent. A
   * request already on the wire completes. An older replay package without `start()` ignores it.
   */
  discard?: boolean
}

export interface BrowserSessionReplayControl {
  readonly recording: boolean
  readonly mode: 'full' | 'buffer' | 'off'
  readonly uploading?: boolean | undefined
  captureError(error: unknown, options?: { timestamp?: number }): void
  getRecordingId?(): string
  flush(): Promise<void>
  stop(options?: BrowserSessionReplayStopOptions): Promise<void>
}

export interface BrowserSessionReplayPackageConfig {
  replayUrl: string
  headers?: () => MaybePromise<Record<string, string>>
  token?: string | (() => MaybePromise<string>)
  getSessionId?: () => string | undefined
  getSessionAttributes?: () => Record<string, string | number | boolean | undefined>
  sessionSampleRate?: number
  onErrorSampleRate?: number
  maskAllText?: boolean
  maskAllInputs?: boolean
  maskAllImages?: boolean
  maskTextSelector?: string
  blockSelector?: string
  flushIntervalMs?: number
  maxBufferBytes?: number
  /** Minimum recording duration before a replay is uploaded. Defaults to 10 seconds. */
  minSessionDurationMs?: number
  /** Static replay identity and anonymous fallback for a live identity getter. */
  distinctId?: string
  /** Explicit live replay identity. This takes precedence over rum.session.getUser. */
  getDistinctId?: () => string | undefined
  /** Current user snapshotted into each replay chunk. The browser SDK passes rum.session.getUser. */
  getUser?: () => BrowserUser | undefined
  captureConsole?: boolean
  captureNetwork?: boolean
  captureNavigation?: boolean
  captureGlobalErrors?: boolean
  ignoreUrlPatterns?: RegExp[]
  scrubber?: Required<Pick<BaseScrubber, 'scrubText'>>
  redactUrlPatterns?: RegExp[]
  transformUrl?: (url: string) => string
  onError?: (error: unknown) => void
  fetchImpl?: typeof fetch
}

export interface BrowserSessionReplayModule {
  startSessionReplay(config: BrowserSessionReplayPackageConfig): BrowserSessionReplayRuntime
}

/**
 * Browser session replay options (Beta).
 */
export interface BrowserSessionReplayOptions {
  /**
   * Loads @pydantic/logfire-session-replay. Applications that do not enable
   * replay never need their bundler to resolve the optional peer.
   */
  load: () => MaybePromise<BrowserSessionReplayModule>
  /**
   * Browser-safe replay upload endpoint, either direct Logfire ingest or an
   * application-owned proxy.
   */
  replayUrl: string
  /**
   * Headers added to each replay upload. Direct Logfire ingest uses the same
   * restricted frontend application headers as traces and metrics. When the
   * headers belong to an account, the rule for `token` applies to them too.
   */
  headers?: () => MaybePromise<Record<string, string>>
  /**
   * Convenience token source. A non-empty value removes any case-insensitive
   * Authorization entry returned by `headers`, then sets `Authorization: Bearer`.
   * Only restricted frontend application tokens are safe in browsers.
   *
   * A function is read at each upload, after the events were recorded. Replay
   * cannot tell a new account from a refreshed token. So when the token depends
   * on the account, also return an id from `rum.session.getUser` (or from
   * `getDistinctId`, when `getUser` is not set) that changes at the same time as
   * the token. If they cannot change at the same time, await `stop()` before
   * either changes, because the last upload reads the token too, and start replay
   * again after both have changed. Do so before a sign-out as well: a sign-out
   * keeps the recorded events. Replay starts again only with a new `configure()`.
   *
   * Replay cannot recognize a request that continues after the function returns,
   * such as a token refresh in the background. Add its address to
   * `ignoreUrlPatterns`, or an idle page can keep uploading. With version 0.16.0
   * or earlier of the replay package, add the address of every request that the
   * function makes. This applies to `headers` too.
   */
  token?: string | (() => MaybePromise<string>)
  /**
   * Load and start replay with the rest of the SDK. Defaults to true. With
   * `false`, replay is not loaded, records nothing, and keeps no reported
   * errors until `sessionReplay.start()` is called on the configure handle, for
   * example after the user consents to replay.
   */
  autoStart?: boolean

  sessionSampleRate?: number
  onErrorSampleRate?: number

  maskAllText?: boolean
  /** Mask form values and omit checkbox and radio states and interactions. Defaults to true. */
  maskAllInputs?: boolean
  /**
   * Replace recorded image sources with a placeholder before upload. Defaults to the value of
   * `maskAllText`. An older replay package ignores it and records image URLs.
   */
  maskAllImages?: boolean
  maskTextSelector?: string
  blockSelector?: string

  flushIntervalMs?: number
  maxBufferBytes?: number
  /** Minimum recording duration before a replay is uploaded. Defaults to 10 seconds. */
  minSessionDurationMs?: number

  /** Static replay identity and anonymous fallback for a live identity getter. */
  distinctId?: string
  /** Explicit live replay identity. This takes precedence over rum.session.getUser. */
  getDistinctId?: () => string | undefined

  captureConsole?: boolean
  captureNetwork?: boolean
  captureNavigation?: boolean
  /**
   * Whether the replay recorder installs its own uncaught error listeners. Browser global error
   * capture replaces them with forwarded errors, so this only applies when that capture is off.
   */
  captureGlobalErrors?: boolean
  ignoreUrlPatterns?: RegExp[]
  redactUrlPatterns?: RegExp[]
  /**
   * Rewrites each replay page, navigation, network, and DOM attribute URL after
   * `redactUrlPatterns` has removed its query and fragment, for example to
   * replace a token or email in the path.
   */
  transformUrl?: (url: string) => string

  onError?: (error: unknown) => void
  fetchImpl?: typeof fetch
}

export type BrowserSessionReplaySpanMode = 'full' | 'buffer'

export interface BrowserSessionReplaySpanState {
  active: true
  mode: BrowserSessionReplaySpanMode
  recordingId?: string
}

export class BrowserSessionReplayState {
  private replay: BrowserSessionReplayControl | undefined

  setReplay(replay: BrowserSessionReplayControl): void {
    this.replay = replay
  }

  clear(): void {
    this.replay = undefined
  }

  getState(): BrowserSessionReplaySpanState | undefined {
    const mode = this.replay?.mode
    if (this.replay?.recording !== true || (mode !== 'full' && mode !== 'buffer')) {
      return undefined
    }
    // A full recording can end before its minimum duration and upload nothing. Only full spans
    // link to a replay, so buffer spans stay marked.
    if (mode === 'full' && this.replay.uploading === false) {
      return undefined
    }

    const recordingId = this.replay.getRecordingId?.()
    // A new recorder has no recording id during rotation. Do not link spans
    // from the new RUM session to the recorder that is still shutting down.
    if (recordingId?.length === 0) {
      return undefined
    }
    return { active: true, mode, ...(recordingId === undefined ? {} : { recordingId }) }
  }

  /**
   * Returns the id of a full recording that has not passed its minimum duration yet. `getState()`
   * does not link spans to such a recording, because it can still end without an upload.
   */
  getPendingRecordingId(): string | undefined {
    const replay = this.replay
    if (replay?.recording !== true || replay.mode !== 'full' || replay.uploading !== false) {
      return undefined
    }
    const recordingId = replay.getRecordingId?.()
    return recordingId === undefined || recordingId.length === 0 ? undefined : recordingId
  }
}

interface BrowserSessionReplayTelemetryOptions {
  scrubber?: BaseScrubber
  /** The browser SDK captures global errors and forwards them through `captureError()`. */
  capturesGlobalErrors?: boolean
  /** Whether replay was stopped while the package loaded, in which case it must not start. */
  isStopped?: () => boolean
  metricUrl?: BrowserMetricsOptions['metricUrl'] | undefined
  /** Belongs to the configuration, so it reports an upload that fails while the configuration shuts down. */
  tracer: Tracer
  traceUrl: string
}

type ReplayConfigComparable = Omit<PeerSessionReplayConfig, 'maxSessionDurationMs' | 'now' | 'random' | 'sessionIdleTimeoutMs'>
type ReplayConfigAssignable = BrowserSessionReplayPackageConfig extends ReplayConfigComparable ? true : never
function assertReplayConfigAssignable(_value: ReplayConfigAssignable): void {
  return undefined
}
assertReplayConfigAssignable(true)

// Shared with `@pydantic/logfire-session-replay`, which writes the same mark once it runs.
const REPLAY_RECORDING_STORAGE_KEY = 'lf_session_replay_recording'
const REPLAY_WITHDRAWAL_STORAGE_KEY = 'lf_session_replay_withdrawn'

/**
 * Leaves the mark of withdrawn consent when the replay package has not started and cannot do it.
 * The browser can restore an earlier page of the tab whose recorder still runs. That recorder stops
 * when the mark changed. A tab that never recorded has no such page, and nothing is stored.
 */
export function markReplayWithdrawal(): void {
  try {
    if (sessionStorage.getItem(REPLAY_RECORDING_STORAGE_KEY) !== null) {
      sessionStorage.setItem(REPLAY_WITHDRAWAL_STORAGE_KEY, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`)
    }
  } catch {
    // Without storage, the application has to stop each page itself.
  }
}

export async function startBrowserSessionReplay(
  options: BrowserSessionReplayOptions,
  browserSessionManager: BrowserSessionManager,
  replayState: BrowserSessionReplayState,
  telemetryOptions: BrowserSessionReplayTelemetryOptions
): Promise<BrowserSessionReplayControl | undefined> {
  try {
    assertBrowserReplayUrl(options.replayUrl)
    browserSessionManager.touch()
    const initialSessionId = browserSessionManager.peekSessionId()
    if (initialSessionId === undefined) {
      throw markSdkInternalError(new Error('logfire-browser: sessionReplay requires an active browser session id'))
    }

    const replayModule = await options.load()
    if (telemetryOptions.isStopped?.() === true) {
      return undefined
    }
    const replayConfig = createReplayConfig(options, browserSessionManager, telemetryOptions)
    const replay = replayModule.startSessionReplay(replayConfig)
    const wrappedReplay = wrapReplayRuntime(replay, replayState, options.onError)
    replayState.setReplay(wrappedReplay)
    return wrappedReplay
  } catch (error) {
    replayState.clear()
    diag.error(
      'logfire-browser: failed to start session replay; install @pydantic/logfire-session-replay and verify sessionReplay config',
      error
    )
    safeReportError(options.onError, error)
    return undefined
  }
}

function createReplayConfig(
  options: BrowserSessionReplayOptions,
  browserSessionManager: BrowserSessionManager,
  telemetryOptions: BrowserSessionReplayTelemetryOptions
): BrowserSessionReplayPackageConfig {
  const config: BrowserSessionReplayPackageConfig = {
    // getSession() applies the idle timeout, so an idle tab rotates its replay with its RUM session.
    getSessionId: () => browserSessionManager.getSession().id,
    getSessionAttributes: () => browserSessionManager.peekSessionAttributes() ?? {},
    ignoreUrlPatterns: [
      ...createTelemetryUrlPatterns([
        { kind: 'exact', url: telemetryOptions.traceUrl },
        ...(telemetryOptions.metricUrl === undefined ? [] : [{ kind: 'exact' as const, url: telemetryOptions.metricUrl }]),
        { kind: 'replay-base', url: options.replayUrl },
      ]),
      ...(options.ignoreUrlPatterns ?? []),
    ],
    replayUrl: options.replayUrl,
  }

  if (telemetryOptions.scrubber !== undefined) {
    const { scrubber } = telemetryOptions
    const adapter = {
      scrubText: scrubber.scrubText?.bind(scrubber) ?? (() => '[Scrubbed]'),
      textScrubbingDisabled: 'textScrubbingDisabled' in scrubber && scrubber.textScrubbingDisabled === true,
    }
    config.scrubber = adapter
  }
  if (options.headers !== undefined) {
    const { headers } = options
    config.headers = (): MaybePromise<Record<string, string>> => callHeaderCallback(headers)
  }
  if (options.token !== undefined) {
    const { token } = options
    config.token = typeof token === 'function' ? (): MaybePromise<string> => callHeaderCallback(token) : token
  }
  if (options.sessionSampleRate !== undefined) {
    config.sessionSampleRate = options.sessionSampleRate
  }
  if (options.onErrorSampleRate !== undefined) {
    config.onErrorSampleRate = options.onErrorSampleRate
  }
  if (options.maskAllText !== undefined) {
    config.maskAllText = options.maskAllText
  }
  if (options.maskAllInputs !== undefined) {
    config.maskAllInputs = options.maskAllInputs
  }
  if (options.maskAllImages !== undefined) {
    config.maskAllImages = options.maskAllImages
  }
  if (options.maskTextSelector !== undefined) {
    config.maskTextSelector = options.maskTextSelector
  }
  if (options.blockSelector !== undefined) {
    config.blockSelector = options.blockSelector
  }
  if (options.flushIntervalMs !== undefined) {
    config.flushIntervalMs = options.flushIntervalMs
  }
  if (options.maxBufferBytes !== undefined) {
    config.maxBufferBytes = options.maxBufferBytes
  }
  if (options.minSessionDurationMs !== undefined) {
    config.minSessionDurationMs = options.minSessionDurationMs
  }
  if (options.distinctId !== undefined) {
    config.distinctId = options.distinctId
  }
  if (options.getDistinctId !== undefined) {
    config.getDistinctId = options.getDistinctId
  }
  config.getUser = () => browserSessionManager.getUser()
  if (options.captureConsole !== undefined) {
    config.captureConsole = options.captureConsole
  }
  if (options.captureNetwork !== undefined) {
    config.captureNetwork = options.captureNetwork
  }
  if (options.captureNavigation !== undefined) {
    config.captureNavigation = options.captureNavigation
  }
  if (telemetryOptions.capturesGlobalErrors === true) {
    config.captureGlobalErrors = false
  } else if (options.captureGlobalErrors !== undefined) {
    config.captureGlobalErrors = options.captureGlobalErrors
  }
  if (options.redactUrlPatterns !== undefined) {
    config.redactUrlPatterns = options.redactUrlPatterns
  }
  if (options.transformUrl !== undefined) {
    config.transformUrl = options.transformUrl
  }
  config.onError = (error) => {
    // Keep the recorder optional: inspect its public error shape without a runtime
    // import that would eagerly bundle rrweb. Do not include the payload or cause.
    try {
      if (error instanceof Error && error.name === 'ReplayUploadError' && 'reason' in error && 'sessionId' in error && 'seq' in error) {
        reportUploadWarning(telemetryOptions.tracer, {
          [ATTRIBUTES_SDK_INTERNAL_KEY]: true,
          'replay.upload.reason': error.reason,
          'replay.recording_id': error.sessionId,
          'replay.chunk.seq': error.seq,
          'replay.upload.status_code': 'status' in error ? error.status : undefined,
          'replay.upload.dropped_seqs': 'droppedSeqs' in error ? error.droppedSeqs : [],
          'replay.upload.dependent_drop_count': 'droppedSeqs' in error && Array.isArray(error.droppedSeqs) ? error.droppedSeqs.length : 0,
        })
      }
    } catch {
      // Telemetry and hostile error getters must not prevent the application's callback.
    }
    safeReportError(options.onError, error)
  }
  if (options.fetchImpl !== undefined) {
    config.fetchImpl = options.fetchImpl
  }

  return config
}

const UPLOAD_WARNING = 'Session replay upload was not confirmed'

function reportUploadWarning(tracer: Tracer, attributes: Record<string, unknown>): void {
  if (logfireApiConfig.minLevel !== undefined && logfireApiConfig.minLevel > Level.Warning) {
    return
  }
  const span = tracer.startSpan(UPLOAD_WARNING, {
    attributes: {
      ...serializeAttributes(attributes),
      'logfire.level_num': Level.Warning,
      'logfire.msg': UPLOAD_WARNING,
      'logfire.msg_template': UPLOAD_WARNING,
      'logfire.span_type': 'log',
    },
  })
  span.end()
}

/**
 * Keeps only the message and stack that replay records, so an error held until replay starts does
 * not retain the reported value.
 */
export function snapshotErrorForReplay(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) {
    return error
  }
  try {
    const { message, stack } = error as { message?: unknown; stack?: unknown }
    return {
      ...(typeof message === 'string' ? { message } : {}),
      ...(typeof stack === 'string' ? { stack } : {}),
    }
  } catch {
    return {}
  }
}

function safeReportError(onError: ((error: unknown) => void) | undefined, error: unknown): void {
  try {
    const result = onError?.(error)
    if (isPromiseLike(result)) {
      Promise.resolve(result).catch(() => undefined)
    }
  } catch {
    // Optional replay and consumer reporters must not break browser configuration.
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof value.then === 'function'
}

function wrapReplayRuntime(
  replay: BrowserSessionReplayRuntime,
  replayState: BrowserSessionReplayState,
  onError: ((error: unknown) => void) | undefined
): BrowserSessionReplayControl {
  let stopPromise: Promise<void> | undefined
  const getRecordingId = replay.getRecordingId?.bind(replay)
  return {
    ...(getRecordingId === undefined
      ? {}
      : {
          getRecordingId: () => {
            try {
              return getRecordingId()
            } catch (error) {
              safeReportError(onError, error)
              return ''
            }
          },
        }),
    get mode() {
      try {
        return replay.mode
      } catch (error) {
        safeReportError(onError, error)
        return 'off'
      }
    },
    get recording() {
      try {
        return replay.recording
      } catch (error) {
        safeReportError(onError, error)
        return false
      }
    },
    get uploading() {
      try {
        return replay.uploading
      } catch (error) {
        safeReportError(onError, error)
        return false
      }
    },
    captureError: (error, options) => {
      try {
        if (options === undefined) {
          replay.captureError?.(error)
        } else {
          replay.captureError?.(error, options)
        }
      } catch (captureError) {
        safeReportError(onError, captureError)
      }
    },
    flush: async () => {
      try {
        await replay.flush()
      } catch (error) {
        safeReportError(onError, error)
      }
    },
    stop: async (options) => {
      const stopReplay = async (): Promise<void> => {
        try {
          await (options === undefined ? replay.stop() : replay.stop(options))
        } catch (error) {
          safeReportError(onError, error)
        } finally {
          replayState.clear()
        }
      }
      if (stopPromise === undefined) {
        stopPromise = stopReplay()
      } else if (options?.discard === true) {
        // A discard can follow a graceful stop that is still uploading.
        await stopReplay()
      }
      return stopPromise
    },
  }
}
