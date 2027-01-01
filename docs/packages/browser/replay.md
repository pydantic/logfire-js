---
title: Session replay
description: Record browser sessions, choose privacy settings, and handle replay lifecycle and uploads.
---

# Session replay

Session replay is in beta and available on every Logfire plan. Its API and
behavior can change between releases. See [Pricing](https://pydantic.dev/pricing)
for the replay units that each plan includes.

Install the optional replay package:

```bash
npm install @pydantic/logfire-session-replay
```

Pass the replay integration to `configureFrontend()`. The integration
keeps the recorder out of the initial application bundle:

```ts
import * as logfire from '@pydantic/logfire-browser'
import { sessionReplayIntegration } from '@pydantic/logfire-session-replay/integration'

const cleanup = logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
  sessionReplay: sessionReplayIntegration(),
})
```

## Sampling

By default, replay records one session in ten in full (`sessionSampleRate: 0.1`).
It buffers every other session in memory and uploads it only if an error occurs
(`onErrorSampleRate: 1`). Each uploaded recording counts toward your replay
usage, so choose the full-session rate from your traffic:

| Sessions per day  | `sessionSampleRate` |
| ----------------- | ------------------- |
| Fewer than 10,000 | `0.25`              |
| 10,000 to 100,000 | `0.1`               |
| More than 100,000 | `0.01`              |

Record every session in development:

```ts
logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
  sessionReplay: sessionReplayIntegration({
    sessionSampleRate: location.hostname === 'localhost' ? 1 : 0.1,
  }),
})
```

## Privacy controls

Replay masks all rendered text, input values, and images by default, leaves console
capture off, and removes query strings and fragments from captured page,
fetch/XHR, and navigation URLs, from DOM URL attributes such as `href`, `src`,
and `srcset`, and from the URLs in error messages, sources, and stacks and in
console arguments. URLs with an opaque scheme, such as `mailto:` and `data:`,
keep only the scheme. An `href` that points to a plain element id in the same page,
such as SVG `<use href="#icon">` or `<a href="#section">`, keeps that fragment
when the recording holds that element, so that sprite icons and anchors replay;
references into blocked content and hash routes such as `#/reset?token=...` are still redacted. Inline styles that could reference a URL (through `url`,
`image-set`, `src(`, or a CSS escape) are removed whole, so such elements can
lose background images or other styling in replays. Error messages and stacks are
limited to 1,024 and 8,192 characters. Network and navigation capture remain
enabled. These replay-package defaults are inherited when browser options are
omitted.

Replay applies the browser SDK's `scrubbing` settings to error messages, stack
messages, and console arguments before URL redaction. Replay also checks
console arguments together with format substitutions applied. Stack frames retain file
paths and locations. Setting `scrubbing: false` disables sensitive-data
scrubbing for both spans and replay. URL redaction is independent.

Replay replaces sensitive text with `[Scrubbed]` and omits object fields whose
names match sensitive patterns. When a JSON value matches, replay masks the
whole argument because that value can label a sibling. A scrubbing callback decides
what happens to a match in a single string or JSON value. Replay then checks the
complete JSON text, and all arguments of a call together, without the callback
and masks any match. A callback can therefore keep a match in JSON only if the
pattern does not match the complete text, for example because it is anchored. Replay checks multiline
messages together between stack frames. A message repeated in the stack
uses the same sanitized text. Replay keeps recognized frame-only stacks and
withholds ambiguous stacks for sensitive multiline messages. Relative URLs in
error and console text resolve against the page origin to avoid adding private
page paths. Replay applies its length limits after this step. It reads up to
65,536 characters past a limit to complete the line, so a match later in a long
line also counts. Very long lines that pack many URLs
together without spaces can be withheld as a whole.

Update the browser and replay packages together. Older browser SDKs do
not forward scrubbing settings, so updated replay uses its own defaults.
Older replay packages do not apply the browser's scrubber. If the browser
passes an older scrubber without `scrubText`, replay withholds the text.

Replay captures up to ten console arguments. When scrubbing or URL redaction
is active, a sensitive, truncated, or omitted argument masks the entire
multi-argument call. A label and its value can appear in separate arguments.
Replay reads plain data properties without invoking getters or serialization
hooks. For an `Error` logged to the console, replay uses a stored stack
string. If the browser exposes the stack through a getter, replay uses
the stored message or `[Omitted]`. Objects that contain unsupported values or cycles, exceed 32 levels
of nesting, or serialize to more than 1,024 UTF-16 code units appear as
`[Omitted]`.

`maskAllInputs` defaults to true. It masks input and option values in
snapshots and updates, including hidden fields, cleared textarea content,
and the text of options without explicit values. Button, submit, and reset
input labels follow `maskAllText`, which also defaults to true.

Custom elements such as `<text-field>` follow the same setting: replay masks
their `value`, `current-value`, `model-value`, and `modelvalue` attributes. This
also applies to components that use `value` for something else, such as a progress
bar. Use `blockSelector` for a component that writes typed text to another attribute. A custom element
with `type` set to `button`, `submit`, or `reset` follows `maskAllText`.

Input masking hides checked states and direct interactions with radio
buttons, checkboxes, select controls, their labels, ARIA options, switches,
and checkable menu items. Select and option values all appear as `***`.
Playback can show a default option regardless of the user's selection. Set `maskAllInputs: false` to record values and checked states.
Pointer movement and other page changes can still reveal choices.
Use `blockSelector` to exclude sensitive sections.

Images follow text masking: with the default `maskAllText: true`, replay also
masks images (`maskAllImages` defaults to the value of `maskAllText`). Before
upload, it replaces the sources of `img` elements, `input type="image"`, SVG
`<image>` (`href` and `xlink:href`), and links that can load an image, such as
icons, prefetch links, and image preload links, with a gray placeholder, and empties `srcset` (which covers `<picture>` sources), video
`poster`, and `background` attributes. This applies to the full snapshot and to
later DOM changes. A masked image has the natural size of the image it
replaces, including one that loads after it was recorded, so playback lays it
out as the page did, and later size changes still apply. Inline styles that could reference a URL,
such as a CSS background, are removed whole, even with `redactUrlPatterns: []`.
In stylesheets, each image URL is replaced with the placeholder and the rest of
the rule is kept. Other strings that look like a URL, and comments, are emptied.
Stylesheets keep `@font-face` sources, `@import` and `@namespace` URLs, and
`data:` images and fonts. A cross-origin stylesheet that the page
cannot read is recorded as a link, so playback loads it with its image URLs.
Video and audio sources, `<object>`, and `<embed>` are not covered, so their
URLs are recorded and load in playback; use `blockSelector` for them. Set `maskAllImages: false` to record image URLs while text stays
masked.

Replay clears `srcdoc` and `ping` in snapshots and later DOM updates, even
when text masking and URL redaction are off. Embedded HTML can contain a
second copy of private text, and playback does not need link tracking URLs.

Input masking also covers hidden inputs. Text masking also covers the
text-bearing attributes `title`, `alt`, `content`, `aria-label`, `placeholder`, and
similar, button labels set through `value`, and `data-*` attributes. UI state
and theme attributes such as `data-state`, `data-orientation`, and `data-theme`,
and `data-*` values that are empty, `true`, or `false`, are kept so that open
menus, selected items, and themes replay as the user saw them.

Use `blockSelector` to omit a subtree. Set `maskAllText: false` only when
visible text recording is acceptable; `maskTextSelector` can then selectively
mask sensitive text, but it does not mask attributes. `captureConsole: true` is
an explicit opt-in, and `redactUrlPatterns: []` explicitly restores raw replay
URLs of up to 4,096 characters; longer ones keep only the scheme. Masking does not scrub other DOM attributes, stylesheet content, or
arbitrary custom-event payloads, so those values still require
application-side care.

Paths can also carry private values, such as reset tokens or email addresses.
Use `transformUrl` to rewrite each page, navigation, network, and DOM attribute
URL after the built-in redaction. By default, replay resolves relative fetch
and XMLHttpRequest URLs against the document base URL (including any
`<base href>`) before calling `transformUrl`. Replay search shows the rewritten
URLs. `transformUrl` does not run on URLs inside error messages, stacks, or console arguments.

```ts
const cleanup = logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
  sessionReplay: sessionReplayIntegration({
    transformUrl: (url) => url.replace(/\/reset-password\/[^/]+/u, '/reset-password/:token'),
  }),
})
```

## Record sessions with errors

Use the [errors and replay profile](errors.md#errors-and-replay-profile) to
buffer a session and upload it when an error occurs. For automatic tracing and
performance data alongside replay, keep the default browser profile.

## Recording identity

`sessionReplay` implies default RUM session behavior. Browser spans keep their
RUM `session.id`. Each tab replay has a separate upload/playback identifier in
`logfire.session_replay.id`. Same-tab reloads and navigations continue that replay;
new tabs start separate replays, even when they share a RUM session. Replays
roll over after at most two hours, and with the RUM session after its idle
timeout. Spans started while replay records in `buffer` mode, or in `full` mode
once it has passed its minimum duration and uploads, include
`logfire.session_replay.active` and `logfire.session_replay.mode`. Spans from a
visit that ends before the minimum duration are not marked, because that visit
uploads no replay. Those active
attributes are truthful best-effort annotations. Link a marked span to its
recording using `logfire.session_replay.id`, falling back to `session.id` for
older SDK recordings. Spans emitted before replay startup do not have a recording
link. Replay chunks do not include per-trace correlation metadata.

The standalone recorder's `getSessionId()` still returns its RUM session.
Use `getRecordingId()` for its current upload/playback ID; it returns an empty
string when no recorder is active or during a session transition. Deploy Platform
support for this attribute before upgrading the SDK.

New tabs count as separate billable replays; same-tab reloads do not. If browser
storage is unavailable or its saved sequence cannot be safely resumed, the SDK
starts a new replay rather than risking a sequence collision. Upgrade both
`@pydantic/logfire-browser` and `@pydantic/logfire-session-replay` together so
browser spans carry the new recording link.

Browser-session inactivity currently means span inactivity: replay startup
initializes and touches the session once before loading the recorder, but
subsequent replay events only peek at the session id and do not refresh the
timeout. Span starts are the ongoing automatic activity;
`getBrowserSessionId()` also explicitly touches the session.

## Identify users

Each replay chunk snapshots `rum.session.getUser()` once and reports its `id`,
`name`, and `email` as `meta.user`, so recordings can be displayed and searched
by the same user as spans. Name and email are optional personal data; omit
them from `getUser` unless replay viewers need them. Other fields of the
returned object are not sent, and the user is never written to rrweb events or
`sessionStorage`. `meta.user` is omitted when `getUser` is not configured,
returns no user, or throws, and later chunks follow login, logout, and user
switches.

When the user changes from one known user to another, replay drops the buffered
events and takes a new full snapshot. Chunks that wait for a retry are dropped too
if `headers` or `token` is a function. If you configure `getDistinctId` and no
`getUser`, every change of the ID counts as a change of user. To keep the last events of a user who
signs out, call `await cleanup.sessionReplay?.flush()` before you change the user
or the credentials.

Replay reads `headers` and a `token` function when it sends a chunk, and it cannot
tell the token of another account from a refreshed token. If the credentials
depend on the user or the tenant, return an ID from `getUser`, or from
`getDistinctId` if you do not use `getUser`, that changes at the same
time as the credentials. If one user can switch tenant, include the tenant in the ID.
Without such an ID, or when one changes before the other, events of one account can be
sent with the credentials of another. If you cannot change both at the same time, call
`await cleanup.sessionReplay?.stop()` before either changes. After both have changed,
replay starts again with the next page load, or after `await cleanup()` and a new
`configureFrontend()` call. Do the same for a sign-out if the credentials change then,
because a sign-out keeps the recorded events.

When `sessionReplay.getDistinctId` is not configured, replay uses the same
snapshot's `id` as `meta.distinctId`, so replay rows and span `user.id` agree.
An explicit `getDistinctId` remains authoritative, and `distinctId` and
`user.id` are then reported independently. A static `sessionReplay.distinctId`
remains the fallback while the selected live getter returns `undefined`.

See [Routes, users, and sessions](identity.md) to configure `getUser` and session attributes.

## Consent

If your application needs consent before it collects any browser telemetry,
call `configureFrontend()` only after the user consents. Nothing is loaded,
recorded, or sent before that call.

If tracing may start at once and only replay needs consent, set
`autoStart: false`. Replay then does not load its package, records nothing,
writes nothing to storage, and keeps no reported errors until you call
`sessionReplay.start()` on the configuration handle:

```ts
const cleanup = logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
  sessionReplay: sessionReplayIntegration({ autoStart: false }),
})

// When the user consents to replay:
await cleanup.sessionReplay?.start()

// When the user withdraws consent:
await cleanup.sessionReplay?.stop({ discard: true })
```

`start()` is safe to call more than once and while the replay package is still
loading. A `stop()` before replay has loaded keeps the recorder from starting.
`stop({ discard: true })` drops buffered events and queued chunks instead of
uploading them, even after an earlier `stop()` that is still uploading; a
request already on the wire completes. Replay's own identifiers, such as the
recording id, stay in `sessionStorage` and `localStorage`; they hold no recorded
content. A stopped replay does not restart in that page, so a later consent
takes effect on the next page load, or after `await cleanup()` and a new
`configureFrontend()` call.

If the user goes back to an earlier page of the tab, that page does not resume
its recording either. Other open tabs keep recording until you stop them.

Upgrade `@pydantic/logfire-browser` and `@pydantic/logfire-session-replay`
together. An older browser SDK ignores `autoStart: false` and records at once,
and an older replay package ignores `discard` and uploads the buffered events
as `stop()` does.

If the application clears `sessionStorage` on logout, call
`stop({ discard: true })` first, and keep the `lf_session_replay_withdrawn` key
when you clear the rest. It tells earlier pages of the tab, which the browser
can restore on Back, to stop recording.

## Flush and stop

Use the cleanup handle returned by configuration when you need to flush or stop
recording. Keep it separate from application startup.

Replays shorter than `minSessionDurationMs` are not uploaded (10 seconds by
default). An earlier flush remains buffered until the minimum is reached, and
stopping earlier discards the replay. Set `minSessionDurationMs: 0` only when
shorter replays must be delivered.

```ts
// The property exists synchronously whenever sessionReplay is configured.
await cleanup.sessionReplay?.flush()
await cleanup.sessionReplay?.stop() // replay only; tracing remains active
await cleanup() // full SDK cleanup
```

Before lazy replay startup completes, after startup failure, and after replay is
stopped, the facade reports `mode: 'off'` and `recording: false`. Its `stop()`
method is idempotent and generation-scoped. Session identity remains available
through `getBrowserSessionId()`, not the replay facade.

## Uploads and limits

After a replay reaches the minimum duration, hiding the document or receiving
`pagehide` makes a bounded best-effort start of the earliest compressed chunks.
Its 48,000-byte aggregate
budget is shared across its own unfinished keepalive requests, while the
browser's keepalive quota is also shared with unrelated page traffic. Delivery
after page freeze or termination is therefore not guaranteed. Functional
`headers` and `token` values are resolved for every upload; an asynchronous
resolver can finish too late for a lifecycle request. The generated frontend
application headers are synchronous and work for these uploads.

Ordinary replay uploads automatically fall back to synchronous gzip if a
restrictive Content Security Policy blocks the compressor worker. The fallback
preserves the batch and is remembered for the active replay controller, but it
may briefly use the main thread.

Ordinary replay uploads are retried with the same sequence number and bytes for
up to 30 seconds per chunk after network errors, timeouts, `408`, `425`, `429`,
and `5xx` responses. The in-memory queue holds at most about 2 MB. When a chunk
is still lost, `sessionReplay.onError` receives a `ReplayUploadError` with the
lost `seq`, the dependent `droppedSeqs`, and a `reason` of `unconfirmed`,
`rejected`, or `not-sent`. Replay then takes a fresh full snapshot so playback
resumes correctly after the gap. Queued chunks do not survive a page close or
reload. A `4xx` rejection other than `408`, `413`, `425`, or `429`, such as a
revoked token or a usage block, stops replay for the page instead: the recorder
detaches and the facade reports `recording: false`.

For a separate replay destination or an authenticated proxy, see
[Advanced configuration](advanced.md#separate-replay-destination).
Recording ownership and storage fallback behavior are covered in
[Recording ownership](advanced.md#recording-ownership).

## Troubleshooting

When testing replay locally, browser privacy extensions or ad blockers may block
requests or dynamic imports whose URLs contain terms such as `session-replay`.
If replay fails to start with `ERR_BLOCKED_BY_CLIENT`, test in a clean profile
or disable the extension for the local app. Vite workspace examples may also
need to load `@rrweb/record`'s browser ESM build
(`@rrweb/record/dist/record.js`) rather than its CommonJS build when importing
unpublished workspace output directly.

To find and inspect recordings, see the [Session Replays guide](https://pydantic.dev/docs/logfire/observe/session-replays/).
