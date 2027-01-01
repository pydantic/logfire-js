# @pydantic/logfire-session-replay

## 0.16.1

### Patch Changes

- 35d7c9a: Stop uploads that only the replay credentials cause. When a `token` or `headers` function made a request, replay recorded that request and uploaded it, which called the function again, also on an idle page. A request or console message that starts while replay waits for the function now goes with the next upload instead of scheduling one. If the function leaves requests running after it returns, add their addresses to `ignoreUrlPatterns`.
- 35d7c9a: Mask the `model-value` and `modelvalue` attributes of custom elements like `value`. Vue custom elements can copy the text that a user types to them.
- 35d7c9a: Record stylesheet URLs the same way whatever the page address is, and limit the length of URLs in every configuration.
  
  - A same-origin URL in a stylesheet keeps its own query, such as `?v=4`, also when the page query starts with the same text. Replay removes a query that holds a `/`. It also removes a query on the path of the page, of its base address, or of a recorded frame, if the query of that address holds a `/`.
  - The recorded form of a reference such as `url(#blur)` no longer depends on the page fragment, or on a path segment that `transformUrl` hides.
  - URLs longer than 4,096 characters keep only the scheme with `redactUrlPatterns: []` too. This includes URLs that the browser makes long by resolving them against a long page address.
  - The page address is also removed where `url()` is inside a string, a comment, or an invalid rule of a stylesheet.
  - With `maskAllImages: false`, a stylesheet value where an escape joins a word with `url(` is recorded as invalid, as browsers treat it.
  - The documentation says what an application must do when `headers` or `token` depends on the account: return an ID from `getUser` (or from `getDistinctId`, without `getUser`) that changes at the same time as the credentials, or stop replay before either changes and start it again after both have changed.

## 0.16.0

### Minor Changes

- dda1935: Apply one set of masking rules to page text, metadata, and links, also when a script changes them during a recording.
  
  - Text masking covers the page title and text directly in a shadow root. A text selector that matches a shadow host includes its shadow root.
  - The `<meta>` elements that a snapshot leaves out, such as descriptions and social tags, have empty `content` when a script adds them later.
  - A link to an element of the page is recorded as the page address and the element ID.
  
  **Behavior change:** with `maskAllImages`, icon links, prefetch links, and other links that can load an image have a placeholder address. Malformed URLs, and URLs longer than 4,096 characters, are recorded as their scheme only. `data:` URLs have no length limit.
- dda1935: Make stopping, flushing, and error reporting more predictable.
  
  - `stop({ discard: true })` also applies to earlier pages of the tab that the browser restores when the user goes back.
  - `stop()` takes effect when a callback calls it, also while a new session starts.
  - `getSessionId()` returns the last session ID after `stop()`.
  - `flush()` resolves when the buffered events and the queued chunks are sent, or after 30 seconds.
  - Periodic full snapshots run after the page's own call. Replay waits longer after each failed snapshot, up to one minute.
  
  **Behavior change:** `onError` is called at most once a minute for each distinct message, for at most ten messages a minute, and not for errors that occur while it runs. Upload errors are always reported.
- dda1935: **Behavior change:** string values from `getSessionAttributes()` pass through the `scrubber` and URL redaction. When a key or a value matches a sensitive pattern, such as the key `auth_provider`, the value is `[Scrubbed]`. Use a `scrubber` with a callback to keep a match.
- dda1935: Read stylesheets with the token rules of CSS Syntax when `maskAllImages` is on, so that every form of an image address gets the placeholder: in nested blocks, in `if()` and other functions, in custom properties, and across the text nodes of one `<style>` element. The work is proportional to the length of the stylesheet.
  
  **Behavior change:** comments, and strings that look like a URL outside image values, such as `content: "https://..."` or `img[src="/a.png"]`, are empty in the recording. Declarations that the browser ignores as malformed are left out. Of the `data:` URLs, only embedded images and fonts stay.
  
  **Behavior change:** `redactUrlPatterns` and `transformUrl` also apply to the font, import, and image URLs that stay in a stylesheet. Redaction keeps a query of the URL's own, such as `?v=4`, unless the query holds a `/`, or the URL has the origin of the page and the page query starts with the same text.
- dda1935: **Behavior change:** when `getUser()` or `getDistinctId()` changes from one known user to another, replay drops the buffered events and takes a new full snapshot. Queued chunks are dropped only when `headers` or `token` is a function. Call `flush()` before you switch users to keep the last events. With `getUser()`, a sign-in from an anonymous visit and a sign-out keep the events. With `getDistinctId()` alone, every change of the ID counts as a change of user. Replay calls `getUser()` about once a second, so keep it cheap.

## 0.15.0

### Minor Changes

- b2e6cbd: Mask input and option values in replay snapshots, DOM updates, and interactions when `maskAllInputs` is on, which is the default.
  
  **Behavior change:** with `maskAllInputs: true`, replay now also masks the `value` and `current-value` attributes of custom elements such as `<text-field>`, hides checked states, and omits direct interactions with checkboxes, radio buttons, and select controls. Playback can show a default option regardless of the user's selection. Set `maskAllInputs: false` only if you intend to capture form values and choices.
- b2e6cbd: Apply the browser SDK's `scrubbing` settings to replay error messages, stack messages, and opt-in console arguments. Replay checks multiline messages together, omits object fields whose names match, and masks the entire console argument list when a match spans a call. Replacement text does not quote the match. A scrubbing callback applies to single strings and JSON values. Replay checks the complete JSON text and the combined arguments without it and masks any match there. Length limits apply after scrubbing and URL redaction, so both read complete lines, up to 65,536 characters past a limit. Update the browser and replay packages together.
  
  Standalone replay uses Logfire's default patterns and accepts a new `scrubber` option, an object with a `scrubText(path, text)` method. Logfire's own scrubbers now have this method. It is optional on `BaseScrubber`, so existing custom scrubbers still compile, but replay replaces error and console text with `[Scrubbed]` when the browser SDK's scrubber does not have it.
  
  Browser tracing and replay also remove queries that contain quotes or angle brackets, and queries on more relative URLs and WebSocket URLs, from error text.

## 0.14.3

### Patch Changes

- 5eb5edf: Remove URL credentials, queries, and fragments from frontend error messages, nested causes, span status messages, and HTTP status text by default. Protect relative script URLs and inline script data in browser and replay stack traces.
  
  Replay now clears `srcdoc` and `ping` attributes and masks `content` attributes when text masking is enabled.

## 0.14.2

### Patch Changes

- 3ffa731: Resolve relative fetch and XMLHttpRequest URLs against the document base so replay path redaction works on pages with a `<base>` element.

## 0.14.1

### Patch Changes

- 8562a4f: Keep recording after a RUM session rotation when the browser grants the new recording's lock late. A new recording's lock no longer has a wait bound, because no other document can hold it; a late grant used to end recording for the rest of the session.

## 0.14.0

### Minor Changes

- 4848119: Mask image URLs in stylesheets when `maskAllImages` is on. Before, a replay recorded with the privacy defaults kept every `background-image: url(...)` and other image URL from `<style>` elements, inlined linked stylesheets, and CSSOM changes, so a recording could still hold avatar or signed-object URLs. The recorder now replaces each `url()` value, and each string in `image-set()` and `src()`, with the gray placeholder that masked images use, and keeps the rest of the rule. This covers full snapshots, added nodes, text and attribute mutations, `insertRule()`, `replace()`, `replaceSync()`, `style.setProperty()`, and adopted stylesheets. Stylesheets keep `@font-face` sources, `@import` and `@namespace` URLs, and `data:` URLs. A reference to an element of the page, such as `url(#blur)`, is recorded as `#blur`.
  
  **Behavior change:** with the default `maskAllText: true`, CSS background images and other stylesheet images now show as gray placeholders in replays. Set `maskAllImages: false` to record them again.

## 0.13.2

### Patch Changes

- 579919a: Trim whitespace around the session replay `token`, whether it is a string or a function. A trailing newline, such as one left by reading a secret file or an environment template, made the browser reject the `Authorization` header and fail every upload. A token that is only whitespace now counts as empty, so a caller's own `Authorization` header is kept.

## 0.13.1

### Patch Changes

- f16771e: Keep same-document element references such as SVG `<use href="#icon">` and `<a href="#section">` in replays, so inline SVG sprite icons no longer render blank under the default URL redaction. Fragments that look like hash routes or parameters, such as `#/reset?token=...`, are still removed.

## 0.13.0

### Minor Changes

- 68d4231: Let applications start session replay only after the user consents. With `autoStart: false`, replay records, stores, and sends nothing, and keeps no reported errors, until `start()` is called; the browser SDK does not load the replay package before then either (`cleanup.sessionReplay.start()`). `stop({ discard: true })` handles withdrawn consent: it detaches the recorder and drops buffered and queued replay data instead of uploading it. A `stop()` while the replay package is still loading now keeps the recorder from starting at all, where it previously attached and then stopped it.

## 0.12.0

### Minor Changes

- 5a363fd: Mask images in session replays by default, so a replay no longer records the URLs of the images a user saw, and playback no longer loads those images from their original hosts. The new `maskAllImages` option follows `maskAllText` unless it is set explicitly. Before upload, the recorder replaces image sources with a gray placeholder in full snapshots and DOM changes: `img` and `input type="image"` sources, `srcset`, `<picture>` sources, SVG `<image>` links, video posters, `background` attributes, and image preload links. A masked image has the natural size of the image it replaces, including one that loads after it was recorded, so playback lays it out as the page did. Inline styles that could reference a URL, such as CSS backgrounds, are removed even with `redactUrlPatterns: []`. Stylesheets, video and audio sources, `<object>`, and `<embed>` are not covered.
  
  **Behavior change:** with the default `maskAllText: true`, replays now show placeholders where images were. To record image URLs again while text stays masked, set `maskAllImages: false`. Recordings made with `maskAllText: false` are unchanged unless `maskAllImages: true` is set.

## 0.11.1

### Patch Changes

- 0eebb88: Compress replay uploads without blob workers so recording works under enforced Trusted Types. Use native gzip streams when available, with synchronous gzip for older browsers, compression failures, and page-exit uploads.

## 0.11.0

### Minor Changes

- d967f55: Let a consumer of browser telemetry separate SDK failures from application errors without matching message text.
  
  Exception spans for errors that `@pydantic/logfire-browser` and `@pydantic/logfire-session-replay` raise about themselves now carry `logfire.sdk.internal = true`, whether the error reaches `reportError()` through global error capture or through the application's `sessionReplay.onError` callback. A failing `span()` or `instrument()` callback that throws such an error is marked too, and so is the `Session replay upload was not confirmed` log. Errors from application code carry no attribute, including an error that an application callback throws into the SDK.

## 0.10.0

### Minor Changes

- 60f72af: Record one session in ten by default instead of every session, so replay usage and the privacy exposure stay proportionate when a rate is not chosen.
  
  - **Behavior change:** `sessionSampleRate` now defaults to `0.1` (was `1`). `onErrorSampleRate` stays `1`, so every other session is buffered and uploaded if an error occurs. Before, the error buffer never applied, because every session was already recorded in full. To keep recording every session, set `sessionSampleRate: 1`.
  - The replay docs now recommend a rate for each traffic level and show how to record every session in development.

## 0.9.1

### Patch Changes

- 5ce9e62: Keep errors from page nodes that the page script cannot access out of the application's global error handler.
  
  In Firefox, a node that the page script cannot access, such as one a browser extension inserted, throws `Permission denied to access property "..."` when it is read. Session replay could throw `Permission denied to access property "nodeType"` from rrweb's mutation handling on every DOM change, and the click instrumentation could throw `Permission denied to access property "localName"` when it built the target's XPath. Both reached `window.onerror`.
  
  - Session replay now registers an rrweb error handler. rrweb drops errors from its observer callbacks and keeps recording, and the `onError` option receives each distinct message once.
  - The browser SDK skips the span for an interaction whose target the instrumentation cannot read, and logs one diagnostic warning.

## 0.9.0

### Minor Changes

- b52cc46: Stop session replay when uploads can no longer succeed, and link spans only to replays that exist.
  
  - After a `4xx` rejection that every later chunk would also get (other than `408`, `413`, `425`, and `429`), such as a revoked token or a usage block (`401`, `402`, `403`), replay stops and detaches the recorder. Before, each tab serialized a full DOM snapshot for another rejected upload about once a minute until it closed.
  - Browser replay now follows the RUM session's idle timeout, so a tab that goes idle starts a new replay with its new RUM session.
  - The replay handle has a new `uploading` getter. The browser SDK marks spans with `logfire.session_replay.mode: 'full'` only once the recording passes its minimum duration and uploads, so visits that end earlier no longer point at replays that were never uploaded.

## 0.8.0

### Minor Changes

- 19ea2d8: Give session replay more control over the URLs and page text it records.
  
  The new `transformUrl` option rewrites each replay page, navigation, network, and DOM attribute URL after query and fragment removal, so applications can replace tokens or email addresses in paths. The rewritten URLs are also the ones replay search shows. `@pydantic/logfire-browser` forwards the option from `sessionReplay`.
  
  URL redaction now also covers the `srcset`, `imagesrcset`, `poster`, `data`, `xlink:href`, `background`, and `cite` attributes. Inline styles that could reference a URL, through `url`, `image-set`, `src(`, or a CSS escape, are removed whole, so such elements can lose background images or other styling in replays. URLs with an opaque scheme, such as `mailto:`, `tel:`, `data:`, and `blob:`, now keep only the scheme instead of their content.
  
  `maskAllInputs` now masks hidden input values. `maskAllText` now masks the text-bearing attributes `title`, `alt`, `aria-label`, `placeholder`, and similar, button labels set through `value`, and `data-*` attributes, except common UI state and theme attributes such as `data-state` and `data-theme` and the values `true` and `false`. Replay error messages and stacks are limited to 1,024 and 8,192 characters.

## 0.7.2

### Patch Changes

- 93e84cf: Apply scrubbing to every exported span, not only to the attributes passed to `logfire.span`, `logfire.info`, and the other API helpers. Spans from automatic instrumentation, attributes set after a span starts, span event attributes, span link attributes, span status messages, and Node.js log records are now scrubbed before export. Cloudflare Workers tail mode (`instrumentTail`) now scrubs too and accepts the `scrubbing` option.
  
  Exception messages are now scrubbed consistently. Before, the `exception.message` attribute could be redacted while the same message stayed in the exception event, the span status, and the first line of the stack trace. The message and `Caused by` lines of `exception.stacktrace` are now scrubbed too; stack frame lines are kept.
  
  In the browser, values of custom session attributes (`logfire.session.*`) are scrubbed too, matching only the application's own attribute name against the patterns. `configureFrontend` now removes query strings and fragments from every attribute whose key ends in `.url` (such as `web_vital.lcp.url`) and from the URLs in exception stack traces. Session replay applies `redactUrlPatterns` to error messages, sources, and stacks, and to console arguments, and `sessionReplay.captureGlobalErrors` is passed to the replay recorder when browser global error capture is off.

## 0.7.1

### Patch Changes

- 2ebfe0a: Serialize and retry hidden-tab replay uploads in keepalive-sized chunks, pack page-close chunks into the keepalive budget by compressed size, and export structured replay upload failures through the browser SDK.
- 8a7e6da: Wait for the outgoing replay writer before restoring a cached page, preserving its recording ID and latest chunk sequence.

## 0.7.0

### Minor Changes

- dfd8b27: Let one document at a time write a session replay recording. A duplicated tab could continue another tab's recording and upload different events under the same sequence numbers, which the Platform rejects, so the recording lost events. A document now uploads under a recording only while it holds that recording's Web Lock, and continues from the sequence that a record shared through `localStorage` confirms. A copy whose recording another tab holds starts a new recording after up to one second. Recording still starts at once. Until a continued recording's lock is granted, `getRecordingId()` returns an empty string and spans have no recording link. The lock is released at `pagehide`, so pages stay eligible for the back-forward cache. Browsers without Web Locks or writable `localStorage` keep the previous behavior.

## 0.6.0

### Minor Changes

- cc4c206: Take full-DOM checkpoints every five minutes during normal recording, or at the configured minimum session duration when longer. Start each checkpoint in a new upload chunk so replay viewers can load and seek through smaller playback windows. Error-buffered recording keeps its existing two-minute checkpoint interval.
- f2e4bc5: Give each tab replay an upload/playback ID distinct from its RUM session ID. Preserve it across same-tab reloads and navigations, but start a new replay for another tab or after two hours. Add `getRecordingId()` to the standalone recorder and `logfire.session_replay.id` to browser spans. Start a new replay when its saved sequence cannot be safely resumed.
  
  Requires Platform compatibility readers before upgrading. New tabs produce separate billable replays; same-tab reloads continue the existing replay. The RUM `session.id` attribute and `getSessionId()` remain unchanged; standalone callers linking to playback must use `getRecordingId()`.
- 9b493c5: Let a handled error promote an error-buffered replay. `replay.captureError(error)` adds the error to the replay and promotes the buffer, as an uncaught error does. An error object is added once, even when it is captured and later also uncaught. `captureError(error, { timestamp })` records when an error that is captured later occurred. `captureGlobalErrors: false` removes the replay's own `error` and `unhandledrejection` listeners for integrations that capture global errors themselves, as `@pydantic/logfire-browser` now does. An error event in the replay no longer serializes an object value, such as an object passed to `captureError()` or a rejected object, because replay custom events are not masked; it records only the value's type, such as `[object Object]`.
- 1c7f0e7: Rotate browser and standalone replay session IDs after two hours of active recording by default, instead of four hours. Browser telemetry and integrated replay keep the same session ID when they rotate.
  
  Applications that configure a custom maximum duration retain that setting.

## 0.5.0

### Minor Changes

- f9b75ca: Keep session replays playable after upload failures. Ordinary chunks now wait in a bounded in-memory queue and are retried with the same sequence number and bytes for up to 30 seconds, including after `408`, `425`, `429`, and `5xx` responses. A chunk that is still lost is reported to `onError` as a new `ReplayUploadError` with its `seq`, the `droppedSeqs` that depended on it, and a `reason`. Replay then takes a fresh full snapshot, so later events replay correctly instead of applying to DOM state the server never received. `stop()` now resolves within about 10 seconds, even when uploads hang.

## 0.4.0

### Minor Changes

- 8cd4707: Include the reported user in session replay chunk metadata. Browser spans already carried `user.id`, `user.name`, and `user.email` from `rum.session.getUser()`, but replay chunks carried only `distinctId`, so a replay service could not show who a recording belongs to or find it by email. Each chunk now snapshots the user once into an optional `meta.user` with only `id`, `name`, and `email`, and derives `distinctId` from that same snapshot unless `sessionReplay.getDistinctId` overrides it. Standalone replay users can pass the new `getUser` option.

## 0.3.5

### Patch Changes

- 3d50cfd: Increase the default minimum session replay duration from five to ten seconds.
- 72ee7e1: Add `configureFrontend()` to configure browser tracing, Web Vitals metrics, and optional session replay with one restricted token and regional URL. Auto-instrumentation and Web Vitals metrics are enabled by default, with capture options remaining customizable. Standard instrumentation URL attributes omit query strings, fragments, and URL credentials by default; full URLs require an explicit opt-in. The optional replay package now provides `sessionReplayIntegration()` to lazy-load the recorder without requiring applications to write their own dynamic import.

## 0.3.4

### Patch Changes

- 1d5fd32: Enforce the configured minimum against recorded event duration without letting the initial replay buffer grow unbounded.

## 0.3.3

### Patch Changes

- 5a52742: Define session attributes as own properties so a prototype-named key can never run an inherited setter, independent of the key-pattern guard in front of the write.

## 0.3.2

### Patch Changes

- 118b480: Reduce session replay recording and upload overhead by slowing background event
  uploads to one minute after 30 seconds of inactivity, then five minutes after
  five minutes of inactivity. Omit nonvisual DOM metadata and sample pointer and
  scroll activity less frequently. Do not upload replay sessions that rotate
  during inactivity unless an error or later user interaction makes them useful.
  Discard replay sessions shorter than five seconds by default. Use the dedicated
  `@rrweb/record` package for recording.

## 0.3.1

### Patch Changes

- 5c2bd73: Stop a truncated console argument ending in a lone surrogate. Capture cut arguments on UTF-16 code units, so an astral character straddling the limit kept only its high half, leaving text that is not valid UTF-8 once the replay event is sent. The whole character is dropped instead, and the omitted-character count stays accurate.

## 0.3.0

### Minor Changes

- 28a13c0: Remove the experimental `getTraceContext` option and `meta.traceIds` chunk field. Correlate recordings with browser spans through their shared browser session id and replay time bounds.

## 0.2.0

### Minor Changes

- 531fced: Add per-span route names and bounded, per-session custom RUM dimensions to browser spans and session replay metadata.

## 0.1.0

### Minor Changes

- 6760a47: Add opt-in browser `sessionReplay` integration with SDK-owned session correlation, replay state span attributes, optional peer loading, telemetry endpoint suppression, and live replay mode reporting.
- 6760a47: Add a standalone browser session replay package with rrweb recording, gzip chunk uploads, proxy-first replay transport, direct token escape hatch, privacy defaults, sampling, and trace/session correlation hooks.

### Patch Changes

- 6760a47: Preserve callable browser cleanup while exposing generation-scoped session replay lifecycle controls, keep Web Vitals spans available when metrics startup fails, and mark Web Vitals point events as Logfire logs.

  Remove unused pre-stable replay transport, recorder snapshot, and navigation `load` surfaces that were never used or emitted.

- 6760a47: Use privacy-safe browser defaults: omit query strings and fragments from page
  attributes and replay URLs, mask rendered replay text, and disable replay
  console capture unless explicitly enabled.
- 6760a47: Make replay delivery more reliable with bounded concurrent lifecycle uploads,
  CSP-safe compression fallback, `Retry-After` handling, and UTF-8 byte accounting.
- 6760a47: Harden browser RUM and session replay for their stable releases with transactional replay lifecycle handling, per-session sampling, retry-safe optional instrumentation, and finalized page URL and error-promotion contracts.

## 0.1.0-alpha.1

### Patch Changes

- Publish with package-manager dependency rewriting so npm consumers receive concrete `fflate` and `rrweb` dependency ranges instead of workspace catalog protocol references.

## 0.1.0-alpha.0

### Minor Changes

- 63ccc9d: Add opt-in browser `sessionReplay` integration with SDK-owned session correlation, replay state span attributes, optional peer loading, telemetry endpoint suppression, and live replay mode reporting.
- 98118c3: Add a standalone browser session replay package with rrweb recording, gzip chunk uploads, proxy-first replay transport, direct token escape hatch, privacy defaults, sampling, and trace/session correlation hooks.
