# @pydantic/logfire-session-replay

Browser session replay recorder for Logfire.

Session replay is in beta and available on every Logfire plan. Its API and
behavior can change between releases. See [Pricing](https://pydantic.dev/pricing)
for the replay units that each plan includes.

This package records rrweb events, batches them into Logfire replay chunks, and
uploads gzip-compressed JSON envelopes to a replay upload endpoint. It is
standalone on purpose: `@rrweb/record` and `fflate` are not dependencies of the core
`logfire` API package or `@pydantic/logfire-browser`.

## Usage

Prefer a backend replay proxy for browser applications. The SDK posts to:

```text
{replayUrl}/{sessionId}?seq={seq}
```

Example:

```ts
import { startSessionReplay } from '@pydantic/logfire-session-replay'

const replay = startSessionReplay({
  replayUrl: '/logfire/replay',
  headers: () => ({
    'X-CSRF-Token': getCsrfToken(),
  }),

  sessionSampleRate: 0.1,
  onErrorSampleRate: 1,

  // These are the privacy-safe defaults; they are shown for emphasis.
  maskAllText: true,
  maskAllInputs: true,
  maskAllImages: true,
  blockSelector: '[data-logfire-block]',

  distinctId: currentUser?.id,
  getSessionAttributes: () => ({
    account_tier: currentAccount.tier,
    beta_user: currentUser.isBeta,
  }),
  getSessionId: () => getSharedBrowserSessionId(),
})

await replay.flush()
await replay.stop()
```

### OpenTelemetry fetch and XHR instrumentation

When standalone replay runs alongside OpenTelemetry browser HTTP
instrumentation, configure ignores in both directions. Replay's
`ignoreUrlPatterns` must include the trace, metric, and replay upload endpoints
so those requests are not recorded as replay events. OpenTelemetry fetch and
XHR `ignoreUrls` must include the replay upload URL so replay uploads do not
create HTTP spans.

```ts
const telemetryUrls = [/\/client-traces(?:[?#]|$)/, /\/client-metrics(?:[?#]|$)/]
const replayUploads = [/\/client-replay\/[^/?#]+(?:\?|$)/]

getWebAutoInstrumentations({
  '@opentelemetry/instrumentation-fetch': {
    ignoreUrls: replayUploads,
  },
  '@opentelemetry/instrumentation-xml-http-request': {
    ignoreUrls: replayUploads,
  },
})

startSessionReplay({
  replayUrl: '/client-replay',
  ignoreUrlPatterns: [...telemetryUrls, ...replayUploads],
})
```

The replay fetch wrapper preserves OpenTelemetry's `fetch.__original` exporter
escape hatch when OpenTelemetry is installed first. That protects direct
exporter bypass, but it cannot infer your independently configured endpoints;
the bidirectional ignore lists are still required in either startup order.

Your proxy should forward the compressed request body and these headers to
Logfire replay ingest:

- `Content-Type: application/json`
- `Content-Encoding: gzip`

The decompressed body shape is:

```ts
{
  version: 1,
  meta: {
    seq,
    firstTimestamp,
    lastTimestamp,
    eventCount,
    clickCount,
    keypressCount,
    errorCount,
    hasFullSnapshot,
    urls,
    distinctId,
    user,
    sessionAttributes,
  },
  events,
}
```

`getSessionAttributes` is snapshotted once for every replay session. Keys must
match `^[a-z][a-z0-9_]{0,63}$`; at most 20 entries are retained. Values must be
booleans, finite numbers, or strings no longer than 200 Unicode code points.
Invalid entries are omitted, and callback failures are reported through
`onError` without stopping replay. The optional `meta.sessionAttributes` field
is omitted when the snapshot is empty. Keep these dimensions low-cardinality
and free of personal or sensitive data. String values pass through the
`scrubber` and URL redaction. When the key or the value matches a sensitive
pattern, such as the key `auth_provider`, the value is `[Scrubbed]`. Numbers and
booleans are kept.

`getUser` is called when replay starts to buffer events, once a second while it
records, and when a chunk is sent, so it must be cheap. The optional `meta.user` field keeps
only a non-empty `id`, `name`, and `email` from its result; name and email are
optional personal data, so return them only when replay viewers need them.
`meta.user` is omitted when the callback is absent, returns no user, or throws;
failures are reported through `onError`. Without `getDistinctId`, the same
snapshot's `id` is also sent as `meta.distinctId`. With `getDistinctId`, the
two values are reported independently. Receivers that do not recognize
`meta.user` can ignore it; the envelope version is unchanged.

Buffered events are sent with the user at the time of sending. When the user
changes from one known user to another, replay drops the buffered events and takes
a new full snapshot. If `headers` or `token` is a function, replay also drops
queued chunks and retries of the earlier user, because the function can return the
credentials of the new user. A sign-in from an anonymous visit
and a sign-out keep the events. With `getDistinctId` and no `getUser`, replay
cannot tell an anonymous ID from a user, so every change of the ID counts as a
change of user. To keep the last events of a user who
signs out, call `await replay.flush()` before you change the user or the
credentials.

Replay reads `headers` and a `token` function when it sends a chunk, not when it
records the events, and it cannot tell the token of another account from a
refreshed token.

A request or console message that starts while replay waits for these callbacks is
recorded, but it waits for the next upload instead of scheduling one. Otherwise a
callback that requests a token would cause the next upload itself. Replay cannot
recognize work that a callback leaves running after it returns, such as a token
refresh in the background, or a change that it makes to the page. Add the address of
such a request to `ignoreUrlPatterns`, or an idle page can keep uploading.

If the credentials depend on the user or the tenant:

- Set `getUser`, or `getDistinctId` if you do not use `getUser`. Without them, events
  that were recorded for one account can be sent with the credentials of the next one.
  While `getUser` returns a user, only the ID of that user counts.
- Return an ID that changes whenever the credentials change to another account. If one
  user can switch tenant, include the tenant in the ID, such as `acme:42`.
- Change the ID and the credentials at the same time. If the credentials change first,
  events of the earlier account are sent with the new credentials. If the ID changes
  first, events of the new account are sent with the old credentials.
- If you cannot return such an ID, or cannot change both at the same time, call
  `await replay.stop()` before either changes. After both have changed, start replay
  again with a new `startSessionReplay()` call. Do the same for a sign-out if the
  credentials change then, because a sign-out keeps the recorded events. `flush()`
  is not sufficient: replay that waits for an error, or for `minSessionDurationMs`,
  keeps its buffer.

## Startup Errors

`startSessionReplay()` throws when the recorder cannot start on the page.
Wrap the call in `try`/`catch` if code after it must run. The browser SDK
integration already does this. Later errors go to `onError`.

## Consent

To record only after the user consents, create the replay with
`autoStart: false`. Until `start()` is called, the replay attaches no rrweb
observers or listeners, makes no sampling decision, writes nothing to
`sessionStorage` or `localStorage`, drops errors passed to `captureError()`, and
sends nothing.

```ts
const replay = startSessionReplay({ replayUrl: '/logfire/replay', autoStart: false })

// When the user consents:
await replay.start()

// When the user withdraws consent:
await replay.stop({ discard: true })
```

`start()` is idempotent, and a no-op on a replay that started automatically or
was stopped. `stop()` is final: the replay does not restart, and a new
`startSessionReplay()` call can take over the page. `stop({ discard: true })`
detaches the recorder, drops buffered events and queued chunks, and starts no
further upload or retry; a request already on the wire completes, and the
dropped chunks are not reported to `onError`. It also withdraws a recording
that an earlier graceful `stop()`, a page hide, or a session change is still
uploading. The replay's own identifiers (recording id, sampling mode, sequence
record) stay in `sessionStorage` and `localStorage`; they hold no recorded
content.

`stop({ discard: true })` also leaves a mark in `sessionStorage`. A replay that was never started leaves it only if the tab has recorded before. The browser can restore an earlier page of the tab when the user
goes back. That page finds the mark and does not resume its recording. The mark
does not reach other tabs, so stop the replay in each open tab.

## Direct Token Escape Hatch

For trusted runtimes or explicitly accepted advanced browser usage, you can
send directly to Logfire ingest with a write token:

```ts
startSessionReplay({
  replayUrl: 'https://logfire-us.pydantic.dev/v1/replay',
  token: '<project-write-token>',
})
```

Normal browser applications should not expose project write tokens in bundles.
Use `replayUrl + headers` with a backend proxy when possible.

## Lifecycle Delivery

`flush()` resolves when the buffered events and the chunks already queued are
sent, or after 30 seconds. Retries continue in the background after that.

`onError` is called at most once a minute for each distinct message, and for at
most ten distinct messages a minute. Upload errors are always reported. Errors
that occur while `onError` runs are not reported.

Replay events use the configured `flushIntervalMs` while the user is active (5
seconds by default). After 30 seconds without recorded pointer, input, touch,
scroll, media, resize, drag, or selection activity, background events use the
greater of `flushIntervalMs` and 60 seconds. New user activity restores the
configured cadence. After five minutes without activity, background events use
the greater of `flushIntervalMs` and five minutes. After the replay reaches its
minimum duration, reaching `maxBufferBytes` still flushes immediately.

Normal recording takes a full-DOM checkpoint on the first recorded incremental
event after five minutes since the previous full snapshot. The checkpoint runs
right after that event, outside the page's own call. When a page cannot be
serialized, replay tries again after one second, and then waits up to a minute
between attempts. Each checkpoint
starts a new upload chunk with its `Meta` and `FullSnapshot` pair. This does not
change the upload cadence. Error-buffered recording retains its two-minute
checkpoint interval. If `minSessionDurationMs` exceeds five minutes, normal
recording uses that longer checkpoint interval so replacement snapshots cannot
restart the minimum-duration gate before it completes.

Replays must contain at least `minSessionDurationMs` of recorded events (10
seconds by default) before they are uploaded. While waiting, events stay
buffered. The initial `Meta` and `FullSnapshot` anchor is retained even when it
exceeds `maxBufferBytes`; later events are kept only while the estimated buffer
remains within the limit. After an overflow, a fresh full snapshot re-anchors
the recording when the minimum is reached. Stopping the recorder before the
minimum discards the recording. Set the option to `0` when an application must
upload a shorter replay.

Sessions created only by background timeout monitoring remain held until the
next user activity. Calling `flush()`, hiding the page, or stopping the recorder
before that activity discards the held session instead of uploading an idle-only
replay.

After a replay reaches the minimum duration, full mode requests best-effort
keepalive uploads when the page becomes hidden or receives `pagehide`.
Lifecycle chunks start independently of an
ordinary upload that is still in flight. The transport admits the earliest
contiguous prefix whose compressed bodies fit its 48,000-byte aggregate budget
across its own unfinished keepalive requests. Remaining lifecycle chunks are
attempted once as normal requests.

That budget is deliberately below the browser limit, but the browser quota is
shared with other unfinished keepalive requests on the page. It cannot guarantee
delivery after page freeze or termination. One individually oversized replay
event also cannot be split safely.

`headers` and functional `token` values are resolved during each upload. An
asynchronous credential callback can therefore delay the final request beyond
the browser's page-freeze boundary. Prefer synchronously available proxy
credentials. Before a controlled navigation, call `flush()` early enough to
reach `minSessionDurationMs`, or explicitly set the minimum to `0` when delivery
of shorter replays is critical.

Ordinary uploads use the browser's `CompressionStream('gzip')`. Replay does not
create blob workers or require a Trusted Types policy. If native compression is
unavailable or fails, replay uses synchronous gzip and remembers the fallback
for that transport. Lifecycle uploads also use synchronous gzip so the request
can start before the page freezes. Synchronous compression uses the main thread.
Both paths send the same gzip-compressed JSON envelope format.

## Upload Failures

Ordinary uploads wait in an in-memory queue and are sent in sequence order.
Network errors, timeouts, `408`, `425`, `429`, and `5xx` responses are retried
with the same sequence number and the same compressed bytes. The backoff starts
at 500 ms, doubles up to 8 s, and uses jitter. Each chunk has a 30-second retry
budget that includes the time of its requests. `Retry-After` on `429` and `503`
can lengthen a wait, never shorten it, and is honored while it fits that budget.
Other `4xx` responses are not retried. The receiver must accept a repeated
`(sessionId, seq)` as the same chunk, because a retry can follow a request that
the server stored but whose response was lost.

The queue holds at most 2,000,000 bytes, or twice `maxBufferBytes` when that is
larger. It counts uncompressed events until they are compressed, and compressed
bodies afterwards. An empty queue always admits the next batch, even when that
batch is larger than the limit, because an initial full snapshot can exceed it
and must not be lost. Otherwise, a batch that does not fit is discarded without
a sequence number, and the chunks already queued are still delivered.

A lost chunk is reported to `onError` as a `ReplayUploadError`:

- `reason`: `'unconfirmed'` when retries ran out after a request reached the
  network (the server may still hold the chunk), `'rejected'` for a terminal
  HTTP status, or `'not-sent'` when no request left the browser (full queue,
  compression failure, or a failing `headers` or `token` callback).
- `seq`: the lost chunk, or `undefined` for a batch the full queue rejected.
- `droppedSeqs`: later chunks that were discarded without upload because they
  depended on the lost one.
- `status`, `sessionId`, and `cause`.

After a loss, replay discards the events that depend on the missing DOM state
and takes a fresh full snapshot, so playback resumes correctly after the gap.
Chunks that already start from a later full snapshot are kept. Replay takes at
most one of these recovery snapshots per minute.

A `4xx` rejection other than `408`, `413`, `425`, or `429`, such as a revoked
token or a usage block (`401`, `402`, `403`), would also reject every later
chunk. Replay then reports the
`ReplayUploadError`, drops the queued chunks, and stops as `stop()` does: the
recorder detaches and no further snapshots or uploads are made in this page.

`stop()` gives each unsent chunk one last attempt and resolves within about 10
seconds, even when uploads hang. The queue lives in memory only: chunks that are
still queued when the page closes or reloads are lost, and a reloaded page does
not retry them.

## Privacy

Replay clears `srcdoc` and `ping` in snapshots and later DOM updates, even
when text masking and URL redaction are off. Embedded HTML can contain a
second copy of private text, and playback does not need link tracking URLs.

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

`maskAllText` also masks the text-bearing attributes
`title`, `alt`, `content`, `aria-label`, `aria-description`, `aria-placeholder`,
`aria-roledescription`, `aria-valuetext`, `label`, `placeholder`, the value of
`button`, `submit`, and `reset` inputs, and `data-*` attributes. So that styled
states and themes replay correctly, `data-*` values that are empty, `true`, or
`false` are kept, as are the attributes `data-state`, `data-orientation`,
`data-side`, `data-align`, `data-placement`, `data-popper-placement`,
`data-disabled`, `data-highlighted`, `data-selected`,
`data-active`, `data-slot`, `data-variant`,
`data-size`, `data-theme`, and `data-bs-theme`. The recorder also disables canvas recording
and font collection, skips inlined images and cross-origin iframe recording,
omits nonvisual DOM metadata, throttles pointer, scroll, and media sampling,
never captures request or response bodies, and leaves console capture off
(`captureConsole: false`).
Network and navigation capture remain on, but query strings and fragments are
removed from rrweb page metadata, captured network/navigation URLs, and URL
attributes (`href`, `src`, `srcset`, `poster`, `data`, `xlink:href`, and
similar) by the default `redactUrlPatterns` value. URLs with an opaque scheme,
such as `mailto:`, `tel:`, `data:`, and `blob:`, keep only the scheme. So do
malformed URLs, and URLs longer than 4,096 characters other than `data:` URLs. An
`href` or `xlink:href` that points to a plain element id in the same page,
such as SVG `<use href="#icon">` or `<a href="#section">`, keeps that fragment,
when the recording holds the element with that id, because it loads nothing
and reveals no more than the recorded DOM does. A reference to a missing
element, or to one inside `blockSelector` or `rr-block` content, is redacted.
An anchor is recorded as the page URL, with its query removed, plus the
fragment, whatever query the anchor itself has. Fragments with `/`, `?`, `=`, or other characters, such as hash
routes, are still redacted. `transformUrl` runs on the result, fragment
included. An inline
`style` value that could reference a URL, because it contains `url`,
`image-set`, `src(`, or a backslash escape, is removed whole, so such elements
can lose background images or other styling in replays. This also applies when
only `transformUrl` is set, and not with `redactUrlPatterns: []` alone. A snapshot leaves out `<meta>` elements such as
descriptions and social tags. When a script adds one
later, its `content` is emptied. Replay envelope `meta.urls` contains those same sanitized captured
URLs. Error messages and stacks in replay error events are limited to 1,024 and
8,192 characters.

Replay checks error messages, stack messages, and console arguments for
sensitive data before removing URLs so query labels can protect related values.
It also checks console arguments together with format substitutions applied.
Standalone replay uses Logfire's default sensitive-data patterns. Stack frames keep
file paths and locations. The browser integration uses the browser SDK's
configured scrubber, including `scrubbing: false`. Standalone callers can
supply a `scrubber` that implements `scrubText(path, text)`. If that method is
missing or throws, replay withholds the text. URL redaction and
input masking work independently of scrubbing.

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

`maskAllImages` defaults to the value of `maskAllText`, so images are masked by
default. Before upload, the recorder replaces the image sources of `img`
(`src`), `input type="image"` (`src`), SVG `<image>` and `<feImage>` (`href` and
`xlink:href`, with any namespace prefix), and links that can load an image, such
as `rel="icon"`, `rel="prefetch"`, and `rel="preload" as="image"` (`href`), with a
gray `data:` placeholder, and empties `srcset`, `imagesrcset`, `poster`, and `background`.
Every recorded `img` gets a placeholder `src`, also one whose source came from
`srcset` or a `<picture>` source alone. This applies to full snapshots, added
nodes, and attribute mutations. An attribute mutation finds its element through
rrweb's mirror; when the element is unknown, its `src` is masked anyway.

An `img` placeholder is a gray SVG with the image's natural size, so playback
lays it out as the page laid out the image: its `width` and `height`
attributes, CSS, responsive layout, and later changes to them still apply. An
image that is still loading, such as a lazy image or one a script adds, gets a
`src` mutation with its sized placeholder once it loads. Until then, and for an
image that never loads, the placeholder is a 1x1 gray PNG, which takes the size
the image's attributes and CSS give it. `input type="image"` and SVG `<image>`
placeholders are always the 1x1 PNG; an SVG `<image>` is sized by its own
`width` and `height` attributes.

With `maskAllImages`, an inline `style` that could reference a URL is removed
whole, as described below, even with `redactUrlPatterns: []`.

In stylesheets, the recorder replaces each image URL with the gray PNG
placeholder and keeps the rest of the rule, so its other declarations still
apply in playback. An image URL is a `url()` value, or a string in a function
that can take one, such as `image-set()`. Any other string that looks like a URL,
a path, or an image file name is emptied, for example in `content` or in an
attribute selector. This covers `<style>` elements, linked stylesheets
that rrweb can read and inline, and rules that a script changes through the
CSSOM: `insertRule()`, `replace()`, `replaceSync()`, `style.setProperty()`,
and adopted stylesheets. Stylesheets keep `@font-face` sources and `@import`
and `@namespace` URLs, which load no image, and `data:` images and fonts, which
load nothing from the network. A reference to an element of the page, such as
`url(#blur)`, is recorded as `#blur`. In a linked stylesheet, rrweb resolves
such a reference against the stylesheet address, so the recorder masks it.
Comments are emptied. A declaration that the browser ignores as malformed gets the
invalid value `!`, so playback ignores it too. Class names are recorded as
written, also when a utility class holds a URL. The recorder reads the text nodes of one
`<style>` element as one stylesheet, so an image URL split across two text
nodes is still replaced. A linked stylesheet that rrweb cannot
read, such as a cross-origin one without CORS, stays a link to its address,
and playback loads it with its image URLs. A string that a custom property holds, such as `--avatar: "/a.png"`,
can become an image URL through `var()` in a rule that the recorder does not
see. So a custom property string that looks like a URL, a path, a query, or an
image file name is masked, in stylesheets and in inline styles.

Not covered: `<video>`, `<audio>`, and `<source>` `src`, `<object>`, and
`<embed>`; block them with `blockSelector` when their URLs are private. Set
`maskAllImages: false` to keep image URLs while text stays masked. Element
attributes are then still subject to `redactUrlPatterns`.

rrweb resolves relative URLs in a stylesheet against the page address. Where a
pattern in `redactUrlPatterns` matches, the recorder removes the credentials and
the query that such a URL takes over from the page. A query of the URL's own, such
as `?v=4`, stays, because the font or stylesheet can depend on it. Replay removes
a query that holds a `/`. If the query of the page, of its base address, or of a
recorded frame holds a `/`, replay also removes the query of a URL with the same path,
because it can come from that address. A query that stays is recorded as the
stylesheet has it, whatever the page query is.
`transformUrl` also runs on the stylesheet URLs that are kept.

Paths can also carry private values, such as reset tokens or email addresses.
Use `transformUrl` to rewrite them. It runs after `redactUrlPatterns` on page
metadata, navigation and network URLs, and DOM URL attributes, so it also
applies to `meta.urls`. `transformUrl` does not run on URLs inside error messages, stacks, or console
arguments. When `transformUrl` throws, the
URL keeps the built-in redaction and `onError` receives the error.

```ts
startSessionReplay({
  replayUrl: '/replay',
  transformUrl: (url) => url.replace(/\/reset-password\/[^/]+/u, '/reset-password/:token'),
})
```

Use `blockSelector` to omit entire DOM subtrees. Set `maskAllText: false` only
when visible text recording is acceptable; `maskTextSelector` can then retain
selective text masking. Set `captureConsole: true` only after auditing console
arguments. An explicit `redactUrlPatterns: []` restores raw captured page,
network, and navigation URLs, except that URLs longer than 4,096 characters still
keep only the scheme. `captureNetwork` and `captureNavigation` can
disable those capture classes completely.

Text attribute masking applies only with `maskAllText: true`; a selective
`maskTextSelector` masks text nodes only. A selector or `rr-mask` class on a
shadow host also masks the text in its shadow root. Masking does not scrub other DOM
attributes, stylesheet content, or arbitrary custom-event payloads. Avoid
placing secrets there, block affected subtrees, and sanitize custom events
before recording them.

## Sampling

The recorder uses a Sentry-style two-rate model:

- `sessionSampleRate`: records the current browser session continuously
- `onErrorSampleRate`: for sessions not selected by `sessionSampleRate`, keeps
  an in-memory replay buffer and promotes it for an uncaught `window.error` or
  `unhandledrejection`, or for an error passed to `captureError()`

The defaults are `sessionSampleRate: 0.1` and `onErrorSampleRate: 1`: one
session in ten is recorded in full, and every other session is buffered and
uploaded only if an error occurs. Each uploaded recording counts toward your
replay usage, so choose the full-session rate from your traffic: about `0.25`
below 10,000 sessions per day, `0.1` up to 100,000, and `0.01` above that. Use
`sessionSampleRate: 1` in development so every local session is recorded.

Buffer mode is bounded by `maxBufferBytes`, measured as the UTF-8 byte sum of
event JSON before envelope metadata and compression. It keeps the latest full
snapshot and the earliest contiguous incremental events that fit; later
incrementals are dropped until rrweb emits another full snapshot. Incrementals
before an anchor or larger than the cap are dropped. If one full snapshot is
larger than the cap, that snapshot is retained alone so promoted replay remains
playable.

Sampling is resolved and persisted independently for each session id. When the
session id rotates, the returned handle updates its `mode` and `recording`
properties. A sampled-off session keeps only a lightweight session-id monitor;
it does not start rrweb or patch console, network, or navigation globals, and a
later sampled session can begin recording without reloading the page.

Pass a caught error to `replay.captureError(error)` to add it to the replay and
promote the buffer, as an uncaught error does. For an error that occurred
earlier, pass `{ timestamp }` in epoch milliseconds; the error event records it. An error object is added once,
even when it is also uncaught later. `console.error` does not promote the buffer.

Set `captureGlobalErrors: false` when another layer listens for uncaught errors
and forwards them through `captureError()`. The replay then installs no `error`
or `unhandledrejection` listeners.

`stop()` is awaitable and flushes the final chunk before resolving.

## Correlation

Use `getSessionId` to share a session id with another SDK layer. The
`@pydantic/logfire-browser` integration passes its browser RUM session id through
this hook when top-level `sessionReplay` is configured. Other integrations must
record the same value as `session.id` on their browser spans so Logfire
can correlate those spans with the replay over its time bounds. Replay does not
apply `sessionIdleTimeoutMs` to an external id, so return a new id once the
session goes idle.

`uploading` is `true` once a `full` recording has passed `minSessionDurationMs`
and uploads what it records. Before that, the visit can still end without a
replay, so mark spans as replayed only while `uploading` is `true`.

## Browser SDK Integration

Most browser applications should enable replay through
`@pydantic/logfire-browser` instead of calling `startSessionReplay()` directly:

```ts
import * as logfire from '@pydantic/logfire-browser'
import { sessionReplayIntegration } from '@pydantic/logfire-session-replay/integration'

logfire.configure({
  traceUrl: '/logfire-proxy/v1/traces',
  serviceName: 'browser-app',
  sessionReplay: {
    ...sessionReplayIntegration(),
    replayUrl: '/logfire-proxy/v1/replay',
  },
})
```

The browser package owns RUM session identity, span correlation attributes, and
cleanup ordering. It also reports uncaught errors as spans and passes every
`reportError()` call to `captureError()`, so a handled error that the
application reports promotes an error-buffered replay. Call `startSessionReplay()` directly only for standalone or
advanced integrations that do not use `@pydantic/logfire-browser`.

## Local Development Notes

Browser privacy extensions or ad blockers may block requests or dynamic imports
whose URLs contain terms such as `session-replay`. If replay fails to start with
`ERR_BLOCKED_BY_CLIENT`, test in a clean profile or disable the extension for
the local app.

When a Vite workspace example imports unpublished package output directly from
`dist`, make sure `@rrweb/record` resolves to its browser ESM build
(`@rrweb/record/dist/record.js`). Resolving it to `record.cjs` can fail at runtime
because that build does not provide the named `record` export used by this
package.

### Background delivery

Hidden-tab flushes share the serial upload queue and retry budget with ordinary
flushes, including `Retry-After` handling for 429 and 503 responses. A hidden
tab can be frozen or discarded without a `pagehide`, so its buffered events are
split at event boundaries into chunks whose compressed envelope fits the 48 KB
keepalive budget. Each request uses keepalive while the aggregate budget allows.
A single event that does not fit uses ordinary fetch.

On `pagehide`, the SDK gives queued, unsent chunks and buffered events immediate
best-effort attempts. Buffered events are packed at event boundaries into the
remaining keepalive budget using their compressed envelope size, with a 1 MB raw
batching ceiling. Events left once the budget is spent go in one ordinary
request. Page-close attempts do not retry, and browser termination can still
lose data.

The browser SDK exports `ReplayUploadError` outcomes as warning records with
`replay.upload.reason`, `replay.upload.status_code`, `replay.recording_id`,
`replay.chunk.seq`, and `replay.upload.dropped_seqs`. These use the configured
trace exporter and its sampling policy; delivery after page termination is not
guaranteed. `unconfirmed` means the server might have stored the chunk. The
standalone recorder reports the same structured errors through `onError`.
