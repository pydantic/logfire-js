import type { BaseScrubber } from '../../logfire-api/src/AttributeScrubber'

export interface RrwebEvent {
  type: number
  data: unknown
  timestamp: number
}

export const EventType = {
  DomContentLoaded: 0,
  Load: 1,
  FullSnapshot: 2,
  IncrementalSnapshot: 3,
  Meta: 4,
  Custom: 5,
  Plugin: 6,
} as const

export const IncrementalSource = {
  Mutation: 0,
  MouseMove: 1,
  MouseInteraction: 2,
  Scroll: 3,
  ViewportResize: 4,
  Input: 5,
  TouchMove: 6,
  MediaInteraction: 7,
  StyleSheetRule: 8,
  Drag: 12,
  StyleDeclaration: 13,
  Selection: 14,
  AdoptedStyleSheet: 15,
} as const

export const MouseInteractions = {
  MouseUp: 0,
  MouseDown: 1,
  Click: 2,
  ContextMenu: 3,
  DblClick: 4,
} as const

export const CustomTag = {
  Error: 'logfire.error',
  Console: 'logfire.console',
  Network: 'logfire.network',
  Navigation: 'logfire.navigation',
} as const

export const CHUNK_ENVELOPE_VERSION = 1 as const

export type MaybePromise<T> = T | Promise<T>
export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug'
export type SamplingMode = 'full' | 'buffer' | 'off'
export type SessionAttributeValue = string | number | boolean
export type SessionAttributesInput = Record<string, SessionAttributeValue | undefined>
export type SessionAttributes = Record<string, SessionAttributeValue>

export interface ConsolePayload {
  level: ConsoleLevel
  args: string[]
  source?: string
}

export interface NetworkPayload {
  method: string
  url: string
  status: number
  durationMs: number
  failed?: boolean
  reqBytes?: number
  resBytes?: number
}

export interface NavigationPayload {
  url: string
  kind: 'push' | 'replace' | 'pop'
}

/** User identity reported by the application. Name and email are optional personal data. */
export interface ReplayUser {
  id: string
  name?: string
  email?: string
}

export interface ChunkMeta {
  seq: number
  firstTimestamp: number
  lastTimestamp: number
  eventCount: number
  clickCount: number
  keypressCount: number
  errorCount: number
  hasFullSnapshot: boolean
  urls: string[]
  distinctId?: string
  user?: ReplayUser
  sessionAttributes?: SessionAttributes
}

export interface ChunkEnvelope {
  version: typeof CHUNK_ENVELOPE_VERSION
  meta: ChunkMeta
  events: RrwebEvent[]
}

/**
 * Session replay recorder configuration (Beta).
 */
export interface SessionReplayConfig {
  /**
   * Browser-safe replay upload endpoint, either direct Logfire ingest with a
   * restricted frontend application token or an application-owned proxy. The
   * SDK posts to `${replayUrl}/${recordingId}?seq=${seq}`. A replay continues
   * across same-tab reloads/navigations; a new tab gets a separate recording id.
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
   * Authorization entry returned by `headers`, then sets
   * `Authorization: Bearer ${token}`. Only restricted frontend application
   * tokens are safe in browsers.
   *
   * A function is read at each upload, after the events were recorded. Replay
   * cannot tell a new account from a refreshed token. So when the token depends
   * on the account, also return an id from `getUser` (or from `getDistinctId`,
   * when `getUser` is not set) that changes at the same time as the token. If
   * they cannot change at the same time, await `stop()` before either changes,
   * because the last upload reads the token too, and start replay again after
   * both have changed. Do so before a sign-out as well: a sign-out keeps the
   * recorded events. Replay starts again only with a new `startSessionReplay()`.
   */
  token?: string | (() => MaybePromise<string>)
  /**
   * Optional external session id source. The browser SDK integration should
   * pass its RUM session id here. This controls sampling and session rotation;
   * it is not used as the upload/playback id (see `getRecordingId()`). Return a
   * new id once the session goes idle: replay does not apply
   * `sessionIdleTimeoutMs` to an external id.
   */
  getSessionId?: () => string | undefined
  /**
   * Returns low-cardinality, non-PII dimensions to snapshot once per replay
   * session. Invalid or oversized entries are omitted. String values are
   * scrubbed, and URLs in them are redacted.
   */
  getSessionAttributes?: () => SessionAttributesInput

  /**
   * Start recording at once. Defaults to true. With `false`, nothing is recorded, sampled, stored, or
   * uploaded until `start()` is called, for example after the user consents to replay.
   */
  autoStart?: boolean

  /** Probability of recording each new browser session in full. */
  sessionSampleRate?: number
  /** Probability of buffering each otherwise-unsampled session for uncaught error promotion. */
  onErrorSampleRate?: number

  /**
   * Mask all rendered DOM text and text-bearing attributes such as `title`, `alt`, `aria-label`,
   * `placeholder`, and `data-*`. Defaults to true.
   */
  maskAllText?: boolean
  /** Mask form values and omit checkbox and radio states and interactions. Defaults to true. */
  maskAllInputs?: boolean
  /**
   * Replace image sources with a gray placeholder before upload, so playback loads no recorded
   * image. Covers `img` and `input type="image"` sources, `srcset`, `<picture>` sources, SVG
   * `<image>` links, video posters, `background` attributes, links that can load an image, inline
   * styles that could reference a URL, and image URLs in readable stylesheets. Stylesheets keep
   * `@font-face` sources, `@import` and `@namespace` URLs, and embedded images and fonts. Video and audio
   * sources, `<object>`, and `<embed>` are not covered. Defaults to the value of `maskAllText`.
   */
  maskAllImages?: boolean
  maskTextSelector?: string
  blockSelector?: string

  /** Batching interval while the user is active. Defaults to 5 seconds. */
  flushIntervalMs?: number
  maxBufferBytes?: number

  /** Minimum recording duration before a replay is uploaded. Defaults to 10 seconds. */
  minSessionDurationMs?: number
  sessionIdleTimeoutMs?: number
  /** Maximum recording duration before the session ID rotates. Defaults to 2 hours. */
  maxSessionDurationMs?: number

  distinctId?: string
  getDistinctId?: () => string | undefined
  /**
   * Returns the current user, snapshotted for every chunk as `meta.user`. Only
   * a non-empty `id`, `name` and `email` are kept; name and email are optional
   * personal data. Without `getDistinctId`, the same snapshot's `id` becomes
   * `meta.distinctId`. Also called about once a second: when one known user replaces another,
   * events that were not sent yet are dropped.
   */
  getUser?: () => ReplayUser | undefined

  captureConsole?: boolean
  captureNetwork?: boolean
  captureNavigation?: boolean
  /**
   * Listen for uncaught `error` and `unhandledrejection` events, add them to the replay, and
   * promote an error-sampled buffer. Defaults to true. The browser SDK turns this off when it
   * captures global errors itself and forwards them through `captureError()`.
   */
  captureGlobalErrors?: boolean
  ignoreUrlPatterns?: RegExp[]
  /** Scrubber for error and console text and session attributes. Defaults to Logfire's standard sensitive-data patterns. */
  scrubber?: Required<Pick<BaseScrubber, 'scrubText'>>
  redactUrlPatterns?: RegExp[]
  /**
   * Rewrites each page, navigation, network, and DOM attribute URL after `redactUrlPatterns` has
   * removed its query and fragment, for example to replace a token or email in the path. URLs inside
   * error messages, stacks, and console arguments keep the built-in redaction only. When it throws,
   * the URL keeps the built-in redaction and `onError` receives the error.
   */
  transformUrl?: (url: string) => string

  /** Receives upload errors, and each distinct other error at most once a minute. */
  onError?: (error: unknown) => void
  fetchImpl?: typeof fetch
  now?: () => number
  random?: () => number
}

export interface ResolvedSessionReplayConfig {
  replayUrl: string
  headers: (() => MaybePromise<Record<string, string>>) | undefined
  token: string | (() => MaybePromise<string>) | undefined
  getSessionId: (() => string | undefined) | undefined
  getSessionAttributes: (() => SessionAttributesInput) | undefined
  sessionSampleRate: number
  onErrorSampleRate: number
  maskAllText: boolean
  maskAllInputs: boolean
  maskAllImages: boolean
  maskTextSelector: string
  blockSelector: string
  flushIntervalMs: number
  maxBufferBytes: number
  minSessionDurationMs: number
  sessionIdleTimeoutMs: number
  maxSessionDurationMs: number
  distinctId: string
  getDistinctId: (() => string | undefined) | undefined
  getUser: (() => ReplayUser | undefined) | undefined
  captureConsole: boolean
  captureNetwork: boolean
  captureNavigation: boolean
  captureGlobalErrors: boolean
  ignoreUrlPatterns: RegExp[]
  scrubber?: SessionReplayConfig['scrubber']
  redactUrlPatterns: RegExp[]
  transformUrl: ((url: string) => string) | undefined
  onError: ((error: unknown) => void) | undefined
  fetchImpl: typeof fetch
  now: () => number
  random: () => number
}

export const DEFAULTS = {
  sessionSampleRate: 0.1,
  onErrorSampleRate: 1,
  maskAllText: true,
  maskAllInputs: true,
  maskTextSelector: '',
  blockSelector: '',
  flushIntervalMs: 5_000,
  maxBufferBytes: 1_000_000,
  minSessionDurationMs: 10_000,
  sessionIdleTimeoutMs: 1_800_000,
  maxSessionDurationMs: 7_200_000,
  distinctId: '',
  captureConsole: false,
  captureNetwork: true,
  captureNavigation: true,
  captureGlobalErrors: true,
  redactUrlPatterns: [/.+/u] as RegExp[],
} as const
