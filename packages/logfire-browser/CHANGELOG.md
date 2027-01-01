# @pydantic/logfire-browser

## 0.46.0

### Minor Changes

- 35d7c9a: Follow the application's own configuration when two parts of it overlap:
  
  - An instrumentation in `instrumentations` replaces the automatic one for the same package, including its `autoInstrumentations` options. Until now both recorded, so a request or click could have two spans, and the options of the passed instance, such as `ignoreUrls`, did not apply to the automatic one.
  - On the same page, a second `configure()` starts a new browser session when the trace headers come from a function that `configure()` cannot read, because it cannot know whether the account is the same. The session still continues after a page load.

### Patch Changes

- 35d7c9a: Keep the span of an online evaluator with the configuration under which the evaluated call started. If that configuration has ended when the evaluator starts, its span is not recorded, instead of going to the next configuration.
- 35d7c9a: Make URL settings, callbacks, and browser sessions behave the same in more cases:
  
  - The URL policy of `configureFrontend()` also covers a message whose template field reads a URL from inside an object, such as `{url.full}` with `{ url: { full } }`. When the policy would remove a part of that URL, the message becomes its template, also after a scrubbing callback changed the attribute. The attribute does not change.
  - A request that an asynchronous trace header callback makes after an `await` no longer causes requests without end. From the second batch in a row that contains only spans started during such lookups, the SDK uses the latest headers again. After failed lookups it does so from the sixth batch. This includes requests of the `headers` and `token` callbacks of session replay, which could cause trace exports and replay uploads in turn on an idle page. For those, also update `@pydantic/logfire-session-replay` to a version after 0.16.0.
  - A `rum.session` callback that logs from a promise no longer blocks the page. After 5,000 calls in one browser task the SDK uses the values from earlier in that task.
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
  - logfire@0.30.3

## 0.45.0

### Minor Changes

- f6bf0dd: Apply the browser URL settings to every place that repeats a page or request URL:
  
  - `rum.session.urlAttributes` also applies to `http.url` and `url.full` on click and document-load spans, and to the `script.source_url` attributes when the script is inline. With `urlAttributes: false`, or when the callback returns no `full` value, these attributes are left out.
  - An application span that is active during a route change keeps its name. It is no longer renamed to `Navigation: <url>`. The message of the click span still shows the destination.
  - The message of a fetch, XHR, or click span follows a URL or XPath that a hook rewrites after the span started.
  - On a `data:` or `blob:` page, `logfire.page.url.full` contains only the scheme, and `logfire.page.url.path` is not set.
  - `session.id` and `logfire.session_replay.*` are exempt from scrubbing only with the value that the SDK set. A value that the application sets under these keys is scrubbed; add the key to `scrubbing.safeKeys` to keep it.
  - Web Vital metric attributes leave out `http.referrer`, `http.target`, `url.query`, `url.fragment`, `url.original`, and every key that ends in `.url`.
  - Web Vital targets: a component name is scrubbed before it is cut to 100 characters. A component name, id, or class list of more than 1,000 characters is not used. Page markup named like a DOM property no longer changes the selector.
- f6bf0dd: Keep the data of one browser configuration apart from the next one on the same page:
  
  - `cleanup()` stops recording before it returns. Until now, replay, interactions, and manual spans were recorded until the last uploads finished.
  - A configuration with another URL, Logfire token, `rum.session.storageKey`, or `tracePersistence.key` starts a new browser session. It does not report the document load, Web Vitals, or long frames from before the switch. A change of only the metrics URL or headers leaves the earlier measurements out of the Web Vitals metrics.
  - `configureFrontend()` copies the token, so a later change to the options object does not affect queued data. Header callbacks run once for each batch, and a retry sends the same headers. A callback that failed runs again for the retry. To change the account behind a callback, await `cleanup()` before the change and call `configure()` after it: `forceFlush()` alone leaves metric totals and buffered traces for the next account. `configure()` also calls `traceExporterHeaders` and `metricExporterHeaders` once.
  - Relative trace and metric URLs are resolved when `configure()` runs, so a later route change does not move them.
  - `cleanup()` restores the shared options that the configuration set, such as `scrubbing`, `minLevel`, `baggage`, and `errorFingerprinting`. Pass them to each `configure()` call.
  - A page that closes while `cleanup()` waits for the last replay upload still sends its spans.
  - `forceFlush()` includes a click span whose event is still being dispatched.
  - `sessionReplay.stop()` ends the recording at once, also after a `flush()` that is still uploading, and `start()` inside a session callback starts one recording.
  - `sessionReplay.stop({ discard: true })` before replay has loaded leaves a mark for earlier pages of the tab that recorded a replay. With a replay package that reads the mark, a page restored from the back/forward cache does not resume its recording.
  - With no active configuration, a retained tracer keeps the active span of the application's own provider as the parent.

### Patch Changes

- f6bf0dd: Bound the work that browser instrumentation does, and keep its errors out of the application:
  
  - A span that a `rum.session` callback starts does not run the callbacks again. It belongs to the same session and has no values from them.
  - The synchronous part of a trace or metric header callback runs without tracing, so a token request there is not exported as a span.
  - Global error capture reports a burst of up to 100 errors and then one each second until the errors slow down. An error that a report throws goes to the OpenTelemetry diagnostic logger.
  - A span that cannot be serialized fails only its own batch in a document-hide flush or `forceFlush()`, and the promise settles at once.
  - A relative `sessionReplay.replayUrl` is accepted on `srcdoc`, `blob:`, and `about:` pages.
  - Relative telemetry URLs work on pages with a very long URL.
  - Page markup named like a document property no longer changes how the SDK reads the document.
  - The `errors` profile reads the HTTP status code from client spans only. A log with an `http.status_code` attribute of 500 does not keep its trace.
- f6bf0dd: Apply the URL policy of `configureFrontend()` to more copies of a URL. Query strings, fragments, and credentials are also removed from:
  
  - a message whose template has a field with such a URL, such as `opened {url.full}`. The message then shows its template, and the attribute has the sanitized URL. Messages with a URL that has nothing to remove do not change.
  - `url.full`, `http.target`, `http.referrer`, and names that end in `.url`, such as `http.url`, inside a recorded object, where `url.query` and `url.fragment` are left out. Incomplete JSON text that contains one of these keys is redacted as a whole.
  - the messages and stack traces of failed report evaluators
  
  With `captureUrlQueryAndFragment: true`, all of them are kept. Browser console output no longer includes the trace state.
- f6bf0dd: Send evals spans to Logfire when the application registered its own global OpenTelemetry tracer provider before it configured the browser SDK. The spans go to the same place as other Logfire spans and no longer to the application's provider. If evaluators read `spanTree`, also pass `spanProcessors: [getEvalsSpanProcessor()]` to the browser `configure()`: a processor on the application's provider alone records only the spans that the application creates there.
- Updated dependencies [f6bf0dd]
- Updated dependencies [dda1935]
- Updated dependencies [dda1935]
- Updated dependencies [dda1935]
- Updated dependencies [dda1935]
- Updated dependencies [dda1935]
  - logfire@0.30.2
  - @pydantic/logfire-session-replay@0.16.0

## 0.44.11

### Patch Changes

- Updated dependencies [19e0c81]
  - logfire@0.30.1

## 0.44.10

### Patch Changes

- 88bcc92: Scrub values that are described by something next to them, and keep the size of scrubbed output bounded.
  
  **Behavior changes:** more values are redacted, and a few are now kept.
  
  - In an object that keeps a sensitive name and its value in separate members, such as `{ loc: ['body', 'password'], input }` or `{ name: 'password', value }`, the value is redacted and the other members are kept. The members that count as values are `actual`, `data`, `input`, `received`, `rejectedValue`, `value`, and `values`. A sensitive `name` or `label` redacts text in the `data`, `input`, or `values` next to it, also in a list. An object there, also as JSON text, is scrubbed by its own names and text, so the input of a tool call such as `{ name: 'create_session', input: { user: 'ann' } }` is kept. Also redacted are the value of a `[name, value]` entry in a list, the argument after a flag such as `--password`, and the matching values in `rawHeaders`. The name in such a list stays readable when it has no digits and matches no custom pattern; otherwise it is scrubbed like other text.
  - A `{field}` in a message template is redacted by the name of the field, as the attribute is. Numbers and booleans are kept.
  - `db.query.text` and `db.statement` are scrubbed for Redis, Valkey, Memcached, DynamoDB, Cloudflare KV, and Durable Objects. SQL text is still exempt.
  - Attribute names that are exempt from scrubbing, such as `http.url`, are exempt only as attributes, not inside a nested value.
  - `String` objects and byte arrays are checked as text. `pass_word` and `pass-word` count as `password`.
  - Requests, sockets, and other event emitters are recorded without their `_` fields, and nested emitters as their class name, such as `[Socket]`.
  - Text that matches an `extraPatterns` entry with regular expression syntax is replaced with `[Scrubbed due to 'custom pattern']`, without quoting the match. A value that consists only of the match is no longer exempt.
  - `logfire.scrubbed` lists at most 100 redactions. Values with more than 1,000,000 members are replaced, sparse arrays are recorded as an object of their members, and a message template prints arrays nested more than 20 levels deep as `[array]`.
  - In a message, a sensitive name next to JSON text redacts the whole text, as it does in the attributes.
  - An `extraPatterns` entry with regular expression syntax that also matches a default word, such as `.*word` and `password`, no longer hides that word in a name.
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
  - logfire@0.30.0

## 0.44.9

### Patch Changes

- b2e6cbd: Apply the browser SDK's `scrubbing` settings to replay error messages, stack messages, and opt-in console arguments. Replay checks multiline messages together, omits object fields whose names match, and masks the entire console argument list when a match spans a call. Replacement text does not quote the match. A scrubbing callback applies to single strings and JSON values. Replay checks the complete JSON text and the combined arguments without it and masks any match there. Length limits apply after scrubbing and URL redaction, so both read complete lines, up to 65,536 characters past a limit. Update the browser and replay packages together.
  
  Standalone replay uses Logfire's default patterns and accepts a new `scrubber` option, an object with a `scrubText(path, text)` method. Logfire's own scrubbers now have this method. It is optional on `BaseScrubber`, so existing custom scrubbers still compile, but replay replaces error and console text with `[Scrubbed]` when the browser SDK's scrubber does not have it.
  
  Browser tracing and replay also remove queries that contain quotes or angle brackets, and queries on more relative URLs and WebSocket URLs, from error text.
- Updated dependencies [b2e6cbd]
- Updated dependencies [b2e6cbd]
  - @pydantic/logfire-session-replay@0.15.0
  - logfire@0.29.1

## 0.44.8

### Patch Changes

- Updated dependencies [3106ef5]
  - logfire@0.29.0

## 0.44.7

### Patch Changes

- Updated dependencies [97dcdf3]
  - logfire@0.28.6

## 0.44.6

### Patch Changes

- 666f8f7: Apply scrubbing patterns to error text and `*.url` attributes as recorded, before `configureFrontend()` removes URL credentials, queries, and fragments. Exception events, stack traces, and span status messages are now redacted consistently with the span's own attributes. An application attribute whose name ends in `.url` is now redacted as a whole when its query matches a scrubbing pattern.

## 0.44.5

### Patch Changes

- 5eb5edf: Remove URL credentials, queries, and fragments from frontend error messages, nested causes, span status messages, and HTTP status text by default. Protect relative script URLs and inline script data in browser and replay stack traces.
  
  Replay now clears `srcdoc` and `ping` attributes and masks `content` attributes when text masking is enabled.
- 5eb5edf: Replace `web_vital.inp.script.invoker` with `web_vital.inp.script.invoker_type` to avoid recording raw URLs and element IDs. Update queries that use the old field to group by invoker type instead. The normalized script URL remains available in `web_vital.inp.script.source_url`.

## 0.44.4

### Patch Changes

- 3aa147b: Avoid unnecessary trace retries when exporter cleanup fails, when live exports need a recovery slot, or when concurrent recovery encounters a header error. An upload can still be delivered twice if its acknowledgment is lost.
- 3aa147b: Keep application listeners and click tracing working when the browser prevents changes to the History API. Click messages can omit the navigation destination in these browsers. If the browser locks event listener methods, skip tracing that would prevent listeners from being removed. Registering the same callback for capture and bubble now keeps each registration independent.
- Updated dependencies [3aa147b]
  - logfire@0.28.5

## 0.44.3

### Patch Changes

- Updated dependencies [3fb7d83]
  - logfire@0.28.4

## 0.44.2

### Patch Changes

- Updated dependencies [8c37e40]
  - logfire@0.28.3

## 0.44.1

### Patch Changes

- efbbd4f: Keep user interaction span messages under the same redaction as their attributes. Since 0.44.0 the message shows the target element's XPath and, after a History API navigation, the destination path. Neither went through the redaction that applies elsewhere:
  
  - The default scrubbing patterns redacted `target_xpath` when an element id contained words such as `password`, `auth`, or `session`, but the message still exported the raw XPath. An id built from application data, such as `password=customer-secret`, reached the message unredacted. The message now shows the same redacted value as the attribute, such as `click [Scrubbed due to 'password']`. A filter on `target_xpath` still misses such elements. If your element ids never hold sensitive data, add `target_xpath` to `scrubbing.safeKeys` to keep the XPath in both places.
  - The destination path in the message, such as `click //*[@id="open"] → /projects/123`, was the raw pathname. A `rum.session.urlAttributes` callback that redacts capability paths, such as share or device links, did not apply to it. The message now uses the callback's `path` value, the same value as `logfire.page.url.path`. With `urlAttributes: false`, or when the callback returns no path, the message has no destination path.

## 0.44.0

### Minor Changes

- 1cd0c9c: Stop putting the target element's XPath in user interaction span names. An XPath in the name made one span name per element, which breaks grouping, autocomplete, and alerting by span name. The name is now the event type only, such as `click`, and the span message shows the event type and the XPath, such as `click //*[@id="save"]`. The XPath stays in `target_xpath`. When a listener changes the URL with the History API, the instrumentation no longer renames the span to `Navigation: <path>`. The name stays the event type, and the message adds the destination path, such as `click //*[@id="open"] → /projects/123`.
  
  **Behavior change:** this affects every application that has user interaction auto-instrumentation on. New interaction spans no longer have the XPath in their name, so a query, alert, or dashboard that matches the XPath in `span_name` stops matching them. Filter on `target_xpath` instead. Queries that match `Navigation:` span names must filter on the message instead. The `event_type` and `target_xpath` attributes do not change. Data recorded by earlier versions keeps the old names, so a query over a time range that includes them must match both forms.

## 0.43.1

### Patch Changes

- Updated dependencies [08f7455]
  - logfire@0.28.2

## 0.43.0

### Minor Changes

- dde972f: Stop putting the URL path in fetch and XHR span names, as the OpenTelemetry HTTP span conventions require. A path in the name made one span name per URL, which breaks grouping, autocomplete, and alerting by span name. The name is now the method only, such as `GET` or `HTTP GET`, and the span message shows the method and the concrete path, such as `HTTP GET /projects/42`. The new `getUrlTemplate` option adds a low-cardinality template to the name, such as `HTTP GET /projects/{id}`, and sets it as `url.template`.
  
  **Behavior change:** this affects every application that has fetch or XHR auto-instrumentation on. New request spans no longer have the path in their name, so a query, alert, or dashboard that matches the path in `span_name` stops matching them. Filter on `url.full` or `http.url` instead, or set `getUrlTemplate` and filter on `url.template`. The URL attributes do not change. Data recorded by earlier versions keeps the old names, so a query over a time range that includes them must match both forms.

## 0.42.3

### Patch Changes

- Updated dependencies [f1ee3ad]
  - logfire@0.28.1

## 0.42.2

### Patch Changes

- Updated dependencies [553fdc3]
  - logfire@0.28.0

## 0.42.1

### Patch Changes

- 0318837: Link rage, dead, and slow clicks from the first seconds of a recording to their replay. A full recording links spans only after it passes its minimum duration, so a signal from a click before then had no `logfire.session_replay.id`, and Logfire left it out of the replay's frustration counts, filters, and timeline. The SDK now holds such a signal until the recording passes the minimum, then adds the replay attributes. If the recording ends first, or the page hides, the SDK reports the signal without the link, as before.

## 0.42.0

### Minor Changes

- eefbb93: Add `rum.webVitals.routeClock`. A route that redirects to another route before the first input, such as a sign-in callback, now reports a `route_handoff` span with the time it held the screen. When a later route painted the largest element, the LCP span carries that route and a value measured from that route's start, and it keeps the browser's value in `web_vital.lcp.document_value`. Web Vitals metrics keep the browser's value. The option is off by default.

## 0.41.7

### Patch Changes

- Updated dependencies [63fa180]
- Updated dependencies [63fa180]
  - logfire@0.27.0

## 0.41.6

### Patch Changes

- Updated dependencies [c7e5fcc]
  - logfire@0.26.5

## 0.41.5

### Patch Changes

- Updated dependencies [4a5cc45]
  - logfire@0.26.4

## 0.41.4

### Patch Changes

- Updated dependencies [9b571d5]
  - logfire@0.26.3

## 0.41.3

### Patch Changes

- Updated dependencies [4848119]
  - @pydantic/logfire-session-replay@0.14.0

## 0.41.2

### Patch Changes

- 19a7b90: Warn about a `sampling.head` outside `0` to `1` or `NaN` and keep every trace. Before, a head above `1` or `NaN` kept every trace and a negative head dropped every trace, with no sign of the mistake. The Node SDK throws for such a value; the browser SDK warns through the OpenTelemetry diagnostic logger instead, so a mistake in the option cannot stop the page that calls `configure()`.
- Updated dependencies [134b53b]
  - logfire@0.26.2

## 0.41.1

### Patch Changes

- 28286fe: Stop setting a time to first byte of `0` on the FCP and LCP spans of soft navigations and back/forward cache restores. Neither has a document request to time, so the `web-vitals` library fills the `timeToFirstByte` part of the FCP and LCP attribution with a placeholder `0`. The SDK copied that placeholder to `web_vital.fcp.time_to_first_byte` and `web_vital.lcp.time_to_first_byte`, so an average or percentile of those attributes read lower than the value for real document requests.
  
  **Behavior change:** this affects every application that has `rum.webVitals` on, because each back/forward cache restore reports FCP and LCP in browsers that measure them. Soft navigations are affected only with `reportSoftNavs: true`. The `web_vital.fcp` and `web_vital.lcp` spans of these two navigation types no longer have a `web_vital.fcp.time_to_first_byte` or `web_vital.lcp.time_to_first_byte` attribute, so the attribute is `NULL` in a query. Averages and percentiles of the attribute rise to the value for real document requests. A filter such as `time_to_first_byte = 0` no longer matches these spans, and an expression that adds or subtracts the attribute gives `NULL` for them unless you wrap the attribute in `COALESCE(..., 0)`. The other parts still add up to `web_vital.value`, because the removed part was `0`. Data recorded by earlier versions keeps the `0` readings: exclude them with `web_vital.navigation_type NOT IN ('soft-navigation', 'back-forward-cache')`. The FCP and LCP values, the other attribution attributes, and the histograms do not change. A document load still carries the attribute, and a prerendered document still reports its real `0`.

## 0.41.0

### Minor Changes

- d685120: Add `rum.webVitals.stableSelectors`, and keep the CSS selector of a Web Vital target that has a component name.
  
  `web-vitals` ends the selector of a target at the first element that has an id. When a framework generates that id at render time, such as a React `useId` id (`:r1:`, `«r1»`, `_r_1_`) or a library id built on one (`radix-:r1:`), the selector is different on each page view and does not group. With `stableSelectors: true`, the SDK treats an element with a generated id as an element with no id, so `#:r1:>span` becomes `#app>div.card>span`. The documentation lists the detected ids and the limits.
  
  A target that is reported as `component:<name>` now also has its CSS selector in `web_vital.lcp.target_selector`, `web_vital.inp.target_selector`, or `web_vital.cls.largest_shift_target_selector`.
  
  **Behavior change:** none for the target attributes until an application sets `stableSelectors: true`. With the option on, a selector that held a generated id is replaced by a selector without it, so new records for those elements no longer match the selectors stored earlier. A selector with no generated id in it stays the same, character for character. A hand-written id that looks generated is also left out: one that holds a React-style token, such as `tab-:r2:`, or one that starts with `radix`, `headlessui`, or `react-aria` and ends with a number, such as `radix-demo-2`. The `target_selector` attributes are new and appear only on records whose target is a `data-logfire-component` name; an application that passes its own `rum.webVitals.generateTarget` gets none.

## 0.40.1

### Patch Changes

- ade61a6: Stop reporting a time to first byte of `0` for back/forward cache restores. When the browser restores a page from the back/forward cache, the `web-vitals` library emits a placeholder TTFB of `0`, because a restore has no document request to time. The SDK recorded that placeholder as a `web_vital.ttfb` span and as a `logfire.browser.web_vital.ttfb` histogram point, so TTFB averages and percentiles read lower than the real value. By default the histogram has no `web_vital.navigation_type` attribute, so a metric query could not exclude those points.
  
  **Behavior change:** this affects every application that has `rum.webVitals` on. A back/forward cache restore now gives no `web_vital.ttfb` span and no TTFB histogram point, so the number of TTFB records drops, and TTFB averages and percentiles rise to the value for real document requests. The size of the change depends on how often your pages are restored from the back/forward cache. Data recorded by earlier versions keeps the `0` readings: exclude them from span queries with `web_vital.navigation_type != 'back-forward-cache'`. Histogram points recorded by earlier versions can be separated only if they carry `web_vital.navigation_type`, which needs `reportSoftNavs` or a `rum.webVitals.metrics.attributes` callback that adds it. Without that attribute, expect a step up in TTFB charts at the upgrade. LCP, INP, CLS, and FCP are still reported for a restore, and a history navigation that loads the document again (`back-forward`) still reports its TTFB.

## 0.40.0

### Minor Changes

- b21d321: Give Web Vital targets a stable name with a `data-logfire-component` attribute. The SDK reports the element behind LCP, INP, and the largest layout shift (`web_vital.lcp.target`, `web_vital.inp.target`, `web_vital.cls.largest_shift_target`) as the CSS selector that `web-vitals` generates. That selector holds class names and generated ids, such as `#:r1:>span`, so the same element gets a different value between builds and page views and does not group. An element that has the attribute, or is inside an element that has it, is now reported as `component:<name>`, for example `component:MessageList`.
  
  **Behavior change:** none until an application adds the attribute. An element with no named ancestor keeps the same CSS selector as before, and an application that passes its own `rum.webVitals.generateTarget` is not affected, because that function replaces the default naming. After an application adds the attribute, new records for the named elements hold `component:<name>` and not a selector, so they no longer match the selectors stored earlier for those elements. To keep CSS selectors for every element, pass `generateTarget: () => undefined`.

### Patch Changes

- 1c00811: Stop reporting a time to first byte of `0` for soft navigations. With `rum.webVitals.reportSoftNavs` on, the `web-vitals` library emits a placeholder TTFB of `0` for each soft navigation, because a route change inside a single-page application has no document request to time. The SDK recorded that placeholder as a `web_vital.ttfb` span and as a `logfire.browser.web_vital.ttfb` histogram point, so every TTFB average or percentile that did not exclude `web_vital.navigation_type = 'soft-navigation'` read lower than the real value.
  
  **Behavior change:** this affects only applications that set `reportSoftNavs: true`. They now get no `web_vital.ttfb` span and no TTFB histogram point for a soft navigation, so the number of TTFB records drops and TTFB averages and percentiles no longer include those `0` readings. A query that already excludes soft navigations returns the same result. Data recorded by earlier versions keeps the `0` readings, so keep that filter for time ranges that include them. LCP, INP, CLS, and FCP are still reported for soft navigations.

## 0.39.0

### Minor Changes

- 68d4231: Let applications start session replay only after the user consents. With `autoStart: false`, replay records, stores, and sends nothing, and keeps no reported errors, until `start()` is called; the browser SDK does not load the replay package before then either (`cleanup.sessionReplay.start()`). `stop({ discard: true })` handles withdrawn consent: it detaches the recorder and drops buffered and queued replay data instead of uploading it. A `stop()` while the replay package is still loading now keeps the recorder from starting at all, where it previously attached and then stopped it.

### Patch Changes

- Updated dependencies [68d4231]
  - @pydantic/logfire-session-replay@0.13.0

## 0.38.0

### Minor Changes

- 5a363fd: Mask images in session replays by default, so a replay no longer records the URLs of the images a user saw, and playback no longer loads those images from their original hosts. The new `maskAllImages` option follows `maskAllText` unless it is set explicitly. Before upload, the recorder replaces image sources with a gray placeholder in full snapshots and DOM changes: `img` and `input type="image"` sources, `srcset`, `<picture>` sources, SVG `<image>` links, video posters, `background` attributes, and image preload links. A masked image has the natural size of the image it replaces, including one that loads after it was recorded, so playback lays it out as the page did. Inline styles that could reference a URL, such as CSS backgrounds, are removed even with `redactUrlPatterns: []`. Stylesheets, video and audio sources, `<object>`, and `<embed>` are not covered.
  
  **Behavior change:** with the default `maskAllText: true`, replays now show placeholders where images were. To record image URLs again while text stays masked, set `maskAllImages: false`. Recordings made with `maskAllText: false` are unchanged unless `maskAllImages: true` is set.

### Patch Changes

- Updated dependencies [5a363fd]
  - @pydantic/logfire-session-replay@0.12.0

## 0.37.0

### Minor Changes

- f317488: Accept `tracePersistence: true` to turn on trace recovery with default settings. An empty options object (`{}`) was the only way to turn it on, and it did not read as an opt-in. `{}` and `{ key }` still work.

## 0.36.0

### Minor Changes

- 5ff079d: Add opt-in recovery for trace requests cancelled by same-origin navigation, including requests already in flight. Set `tracePersistence: {}` to retain scrubbed requests in sessionStorage and retry them from the next instrumented document with their original span IDs and timestamps.
  
  Recovery is disabled by default because lost acknowledgments can cause duplicate delivery, including during ordinary navigation. Retention is bounded to 32 requests, 2 MiB, and five minutes, and excludes request headers and credentials. Recovery requires Web Crypto, Web Locks, and available session storage. It is isolated by endpoint and configured headers; use `tracePersistence.key` to isolate proxy destinations selected by other state. Background retries do not delay forceFlush or take priority over new exports.
  
  The newest chunk sized for keepalive is excluded from recovery to avoid replaying successful unload uploads. That chunk can be lost if keepalive fails or its shared budget is exhausted. Other requests can still be duplicated after an acknowledgment is lost.

## 0.35.1

### Patch Changes

- Updated dependencies [3a779ab]
- Updated dependencies [1545bce]
- Updated dependencies [1cee829]
- Updated dependencies [35edb41]
- Updated dependencies [3f486ec]
  - logfire@0.26.1

## 0.35.0

### Minor Changes

- d967f55: Let a consumer of browser telemetry separate SDK failures from application errors without matching message text.
  
  Exception spans for errors that `@pydantic/logfire-browser` and `@pydantic/logfire-session-replay` raise about themselves now carry `logfire.sdk.internal = true`, whether the error reaches `reportError()` through global error capture or through the application's `sessionReplay.onError` callback. A failing `span()` or `instrument()` callback that throws such an error is marked too, and so is the `Session replay upload was not confirmed` log. Errors from application code carry no attribute, including an error that an application callback throws into the SDK.

### Patch Changes

- Updated dependencies [d967f55]
  - logfire@0.26.0
  - @pydantic/logfire-session-replay@0.11.0

## 0.34.1

### Patch Changes

- Updated dependencies [6ab7b5a]
  - logfire@0.25.1

## 0.34.0

### Minor Changes

- b0fa53a: Record which build produced each exception, so Logfire can resolve minified and bundled stack traces to original source.
  
  - Exception spans and their `exception` events carry `logfire.debug_ids`, a JSON string mapping each file URL in the stack to the debug ID that a source map inject step registered in `globalThis._logfireDebugIds` (or the vendor-neutral `globalThis._debugIds`). This covers `reportError()`, failing `span()` and `instrument()` callbacks, browser global error and unhandled rejection handlers, Node process hooks, and exceptions that instrumentations record. Without a registered debug ID, spans are unchanged. `logfire` exports `DebugIdSpanProcessor` for custom tracer providers.
  - When `serviceVersion` is not set, the browser, Node and Workers SDKs use the release identifier the inject step stamped into the bundle (`globalThis._logfireRelease`). Source map resolution needs a real per-build version, such as the commit SHA or release tag. The browser's `0.0.1` fallback is deprecated and is removed in the next major version.
  - `@pydantic/logfire-node` adds `enableSourceMaps`, which calls `process.setSourceMapsEnabled(true)` so a service that ships `.map` files next to its code records stack traces with original files and lines, without uploading maps. Do not combine it with `source-map-support`.

### Patch Changes

- Updated dependencies [b0fa53a]
  - logfire@0.25.0

## 0.33.1

### Patch Changes

- 60f72af: Record one session in ten by default instead of every session, so replay usage and the privacy exposure stay proportionate when a rate is not chosen.
  
  - **Behavior change:** `sessionSampleRate` now defaults to `0.1` (was `1`). `onErrorSampleRate` stays `1`, so every other session is buffered and uploaded if an error occurs. Before, the error buffer never applied, because every session was already recorded in full. To keep recording every session, set `sessionSampleRate: 1`.
  - The replay docs now recommend a rate for each traffic level and show how to record every session in development.
- Updated dependencies [60f72af]
  - @pydantic/logfire-session-replay@0.10.0

## 0.33.0

### Minor Changes

- fa16e89: Let applications declare attribute keys that scrubbing leaves alone.
  
  Scrubbing checks attribute values as well as keys and runs on every exported span, including spans created with the OpenTelemetry tracer directly. An application that records code-defined labels, such as a step name containing `auth` or `session`, had them redacted, and the only way around it was a `callback` that kept each match.
  
  The `scrubbing` option now accepts `safeKeys` (exact attribute keys) and `safeKeyPrefixes` (key prefixes such as `app.checkout.`). Neither the key nor the value of a matching top-level attribute is scrubbed, on span, span event, span link and log record attributes, in message template fields, and in the attributes passed to the API helpers. Nested keys, span status messages and log bodies are still scrubbed. An empty prefix is rejected, since it would exempt every key. The browser SDK forwards both options and keeps exempting its own session and URL attributes.

### Patch Changes

- Updated dependencies [fa16e89]
  - logfire@0.24.0

## 0.32.2

### Patch Changes

- 5ce9e62: Keep errors from page nodes that the page script cannot access out of the application's global error handler.
  
  In Firefox, a node that the page script cannot access, such as one a browser extension inserted, throws `Permission denied to access property "..."` when it is read. Session replay could throw `Permission denied to access property "nodeType"` from rrweb's mutation handling on every DOM change, and the click instrumentation could throw `Permission denied to access property "localName"` when it built the target's XPath. Both reached `window.onerror`.
  
  - Session replay now registers an rrweb error handler. rrweb drops errors from its observer callbacks and keeps recording, and the `onError` option receives each distinct message once.
  - The browser SDK skips the span for an interaction whose target the instrumentation cannot read, and logs one diagnostic warning.

## 0.32.1

### Patch Changes

- b52cc46: Stop session replay when uploads can no longer succeed, and link spans only to replays that exist.
  
  - After a `4xx` rejection that every later chunk would also get (other than `408`, `413`, `425`, and `429`), such as a revoked token or a usage block (`401`, `402`, `403`), replay stops and detaches the recorder. Before, each tab serialized a full DOM snapshot for another rejected upload about once a minute until it closed.
  - Browser replay now follows the RUM session's idle timeout, so a tab that goes idle starts a new replay with its new RUM session.
  - The replay handle has a new `uploading` getter. The browser SDK marks spans with `logfire.session_replay.mode: 'full'` only once the recording passes its minimum duration and uploads, so visits that end earlier no longer point at replays that were never uploaded.
- Updated dependencies [b52cc46]
  - @pydantic/logfire-session-replay@0.9.0

## 0.32.0

### Minor Changes

- 19ea2d8: Give session replay more control over the URLs and page text it records.
  
  The new `transformUrl` option rewrites each replay page, navigation, network, and DOM attribute URL after query and fragment removal, so applications can replace tokens or email addresses in paths. The rewritten URLs are also the ones replay search shows. `@pydantic/logfire-browser` forwards the option from `sessionReplay`.
  
  URL redaction now also covers the `srcset`, `imagesrcset`, `poster`, `data`, `xlink:href`, `background`, and `cite` attributes. Inline styles that could reference a URL, through `url`, `image-set`, `src(`, or a CSS escape, are removed whole, so such elements can lose background images or other styling in replays. URLs with an opaque scheme, such as `mailto:`, `tel:`, `data:`, and `blob:`, now keep only the scheme instead of their content.
  
  `maskAllInputs` now masks hidden input values. `maskAllText` now masks the text-bearing attributes `title`, `alt`, `aria-label`, `placeholder`, and similar, button labels set through `value`, and `data-*` attributes, except common UI state and theme attributes such as `data-state` and `data-theme` and the values `true` and `false`. Replay error messages and stacks are limited to 1,024 and 8,192 characters.

### Patch Changes

- Updated dependencies [19ea2d8]
  - @pydantic/logfire-session-replay@0.8.0

## 0.31.2

### Patch Changes

- Updated dependencies [1d7eaf5]
  - logfire@0.23.4

## 0.31.1

### Patch Changes

- 93e84cf: Apply scrubbing to every exported span, not only to the attributes passed to `logfire.span`, `logfire.info`, and the other API helpers. Spans from automatic instrumentation, attributes set after a span starts, span event attributes, span link attributes, span status messages, and Node.js log records are now scrubbed before export. Cloudflare Workers tail mode (`instrumentTail`) now scrubs too and accepts the `scrubbing` option.
  
  Exception messages are now scrubbed consistently. Before, the `exception.message` attribute could be redacted while the same message stayed in the exception event, the span status, and the first line of the stack trace. The message and `Caused by` lines of `exception.stacktrace` are now scrubbed too; stack frame lines are kept.
  
  In the browser, values of custom session attributes (`logfire.session.*`) are scrubbed too, matching only the application's own attribute name against the patterns. `configureFrontend` now removes query strings and fragments from every attribute whose key ends in `.url` (such as `web_vital.lcp.url`) and from the URLs in exception stack traces. Session replay applies `redactUrlPatterns` to error messages, sources, and stacks, and to console arguments, and `sessionReplay.captureGlobalErrors` is passed to the replay recorder when browser global error capture is off.
- Updated dependencies [93e84cf]
  - logfire@0.23.3

## 0.31.0

### Minor Changes

- fa27344: Send the newest spans first when an application calls `forceFlush()`, like the document-hide flush does. `forceFlush()` now sends the newest spans in a small keepalive request and the older spans in a second request started at the same time. Before, it sent the whole buffer in one request. Once a page has loaded, that request is too large for `keepalive`, so an unload soon after could cancel it, together with the record the application flushed it for. An application can now call `forceFlush()` after the end of a page-load measurement, not only after its start. `batchSpanProcessorConfig.documentHideKeepaliveBytes` sets the size of the first request for both flushes.
  
  Both flushes now split only when the trace exporter has two free request slots, and otherwise send one request. Before, a document-hide flush with only one free slot, for example with `traceExporterConfig.concurrencyLimit: 1`, lost its older spans, because the exporter rejected the second request.

## 0.30.0

### Minor Changes

- 8a7e6da: Add opt-in rage-click detection and experimental slow/dead-click heuristics, with session context and optional replay correlation.

### Patch Changes

- f5448dc: Add the URL path to fetch and XHR span names again with current OpenTelemetry instrumentations. Since `@opentelemetry/instrumentation-fetch` and `instrumentation-xml-http-request` 0.221, these spans have `url.full` instead of `http.url`, so a fresh install named them only by method, for example `GET` instead of `GET /api/thing`. The span processor now reads `url.full` first and falls back to `http.url`.
- 2ebfe0a: Serialize and retry hidden-tab replay uploads in keepalive-sized chunks, pack page-close chunks into the keepalive budget by compressed size, and export structured replay upload failures through the browser SDK.
- Updated dependencies [3374365]
- Updated dependencies [348e8d5]
  - logfire@0.23.2

## 0.29.0

### Minor Changes

- 0a3dafd: Stop losing the older spans of a page that unloads soon after it loads. The document-hide flush sends the newest spans first in a small keepalive request, and it now starts the request for the older spans in the same task. Before, it waited for the first response, which an unloading page never receives, so the older spans were never sent. On a page that redirects at once, such as a redirect to a login page, that dropped almost every span except the newest. The flush now needs two free export slots, so an exporter with `concurrencyLimit: 1` rejects the second request.
  
  Add `forceFlush()`, which exports the buffered spans of the active configuration at once. Call it after a record that must arrive even if the page unloads soon after, such as the start of a page-load measurement.

## 0.28.1

### Patch Changes

- b85bf8c: Fix fresh installs failing with `ERESOLVE` since the OpenTelemetry JS 3.0 release. The OpenTelemetry dependency ranges now stop before `@opentelemetry/api` 1.10, `@opentelemetry/auto-instrumentations-node` 0.82, `@opentelemetry/auto-instrumentations-web` 0.69 and `@opentelemetry/instrumentation-user-interaction` 0.68, which require the 3.0 line. A new install resolves to the 1.9 / 2.x / 0.2xx line again. Support for OpenTelemetry JS 3.0 will follow in a later release.
- Updated dependencies [b85bf8c]
  - logfire@0.23.1

## 0.28.0

### Minor Changes

- c157b5d: Group React Router, TanStack Router, and Vue Router pages by route without a handwritten `getRouteName`. Each helper returns the callback for `rum.session.getRouteName` and reports the route template of the current URL, such as `/projects/:id`, or `/*` for a URL that no route matches:
  
  - `reactRouterRouteName({ routes, matchRoutes, basename })` from `@pydantic/logfire-browser/react-router`, for `createBrowserRouter` and `<BrowserRouter>`, tested with React Router 7 and 8.
  - `tanStackRouterRouteName(router)` from `@pydantic/logfire-browser/tanstack-router`, tested with TanStack's React router. It reads only the router core that the Solid and Vue routers share.
  - `vueRouterRouteName(router)` from `@pydantic/logfire-browser/vue-router`, tested with Vue Router 4 and 5.
  
  The helpers add no router dependency. They match the current URL instead of the router's rendered state, so spans that start while a back or forward navigation loads get the new route. The documented recipes they replace reported the previous route during that time, and the TanStack Router recipe reported `/` for every page of an application with a `basepath`.

## 0.27.0

### Minor Changes

- dfd8b27: Let one document at a time write a session replay recording. A duplicated tab could continue another tab's recording and upload different events under the same sequence numbers, which the Platform rejects, so the recording lost events. A document now uploads under a recording only while it holds that recording's Web Lock, and continues from the sequence that a record shared through `localStorage` confirms. A copy whose recording another tab holds starts a new recording after up to one second. Recording still starts at once. Until a continued recording's lock is granted, `getRecordingId()` returns an empty string and spans have no recording link. The lock is released at `pagehide`, so pages stay eligible for the back-forward cache. Browsers without Web Locks or writable `localStorage` keep the previous behavior.

### Patch Changes

- Updated dependencies [dfd8b27]
  - @pydantic/logfire-session-replay@0.7.0

## 0.26.0

### Minor Changes

- 9b493c5: Report browser errors and keep the replays around them without application-owned listeners or a custom sampler.
  
  - `configure()` and `configureFrontend()` now report uncaught errors and unhandled promise rejections as error-level spans named `Uncaught error` and `Unhandled promise rejection`. Resource load failures are not reported. An error object that the application already reported, for example before rethrowing it or from its own `window` `error` listener, is reported once. Pass `captureGlobalErrors: false` to turn global capture off.
  - Every `reportError()` call now adds the error to an active session replay and promotes an error-buffered replay, so a handled error gets a replay, not only an uncaught one. Up to 10 errors reported before replay has loaded are held and added when it starts, with the time they occurred, so an error during page startup still promotes the replay. The browser SDK turns off the replay package's own global error listeners, so an uncaught error appears in the replay once.
  - `configureFrontend({ profile: 'errors' })` sets defaults for errors and replay without performance data: it exports only traces with an error-level span, an error status, or an HTTP 5xx response; turns off Web Vitals, their metrics, and document-load spans; and records replay only for sessions with an error. Options passed explicitly take precedence.
  - The automatic click span now ends when the last listener for the click returns, or throws, instead of when the first one returns. The first listener is often a library's capture listener, such as the replay recorder's, so the span ended before the application's handler ran, and tail sampling decided the trace without the handler's work. A click whose first listener threw also never ended its span.
- f2e4bc5: Give each tab replay an upload/playback ID distinct from its RUM session ID. Preserve it across same-tab reloads and navigations, but start a new replay for another tab or after two hours. Add `getRecordingId()` to the standalone recorder and `logfire.session_replay.id` to browser spans. Start a new replay when its saved sequence cannot be safely resumed.
  
  Requires Platform compatibility readers before upgrading. New tabs produce separate billable replays; same-tab reloads continue the existing replay. The RUM `session.id` attribute and `getSessionId()` remain unchanged; standalone callers linking to playback must use `getRecordingId()`.
- 9b493c5: Trace the clicks and requests that an application sets up during startup. The browser auto-instrumentations loaded through a dynamic import, so they patched `addEventListener`, `fetch`, and XHR only after `configure()` had returned. A listener registered before the patch, such as the delegated listeners that a framework root registers when it mounts right after configuration, never produced click spans, and requests sent before the patch were not traced. `configure()` and `configureFrontend()` now register the auto-instrumentations before they return, so applications that passed them through `instrumentations` only to register them early can return to `autoInstrumentations`. The auto-instrumentations are part of the main bundle, which adds about 8 kB gzipped for applications that bundle the browser SDK.
- 1c7f0e7: Rotate browser and standalone replay session IDs after two hours of active recording by default, instead of four hours. Browser telemetry and integrated replay keep the same session ID when they rotate.
  
  Applications that configure a custom maximum duration retain that setting.

### Patch Changes

- 59666aa: Keep each page's route on its Web Vitals when the application navigates before anything else observed that page. The SDK learned a page's route only when a span started or a Web Vital reported while its URL was current, so an early client-side navigation, or a quick second one, left Web Vitals without `logfire.page.route`. `configure()` now records the initial page and its route when Web Vitals are enabled, and with `reportSoftNavs` it also records each page the application navigates to, in browsers with the Navigation API (all browsers that report soft navigations).
- Updated dependencies [cc4c206]
- Updated dependencies [f2e4bc5]
- Updated dependencies [9b493c5]
- Updated dependencies [9b493c5]
- Updated dependencies [1c7f0e7]
  - @pydantic/logfire-session-replay@0.6.0
  - logfire@0.23.0

## 0.25.0

### Minor Changes

- 4bc2a78: Export the newest spans first when the document hides, in one request small enough to outlive a navigation. The document-hide flush now listens for `visibilitychange` on `window`, so a span that an application ends in its own `document` listener is part of the flush whenever that listener registered, and for `pagehide` on `window`, where the event is dispatched. `batchSpanProcessorConfig.documentHideKeepaliveBytes` sets the size of the first request.

### Patch Changes

- 364ca24: A click now exports one span, not one span for each event listener that the click reaches. Without Zone.js, the OpenTelemetry user interaction instrumentation started a new click span for every listener and parented it to the span of the previous listener. A single click on a page with many listeners became a deep chain of identical click spans. The automatic user interaction instrumentation now keeps the first span for each event. Every later listener runs in the context of that span, so the spans and requests that a listener starts are still its children. The click span ends when the first listener returns, so its duration does not include the time of later listeners. A user interaction instrumentation that you pass through `instrumentations` keeps the upstream behavior.

## 0.24.3

### Patch Changes

- Updated dependencies [d0c4d99]
  - logfire@0.22.10

## 0.24.2

### Patch Changes

- 782bb85: Document Web Vital spans now carry `logfire.page.route`. Since soft-navigation support, every document Web Vital had a navigation URL, so the SDK omitted the route from all of them. Page loads and their Web Vitals then grouped differently in route-based views. The SDK now remembers the first route that `getRouteName` returned while each navigation's URL was current, and it stamps that route on Web Vitals for the same navigation, including soft navigations and metrics that report after the user navigates away. When no route was observed for a navigation, the attribute is still omitted.

## 0.24.1

### Patch Changes

- Updated dependencies [f9b75ca]
  - @pydantic/logfire-session-replay@0.5.0

## 0.24.0

### Minor Changes

- 8cd4707: Include the reported user in session replay chunk metadata. Browser spans already carried `user.id`, `user.name`, and `user.email` from `rum.session.getUser()`, but replay chunks carried only `distinctId`, so a replay service could not show who a recording belongs to or find it by email. Each chunk now snapshots the user once into an optional `meta.user` with only `id`, `name`, and `email`, and derives `distinctId` from that same snapshot unless `sessionReplay.getDistinctId` overrides it. Standalone replay users can pass the new `getUser` option.

### Patch Changes

- Updated dependencies [8cd4707]
  - @pydantic/logfire-session-replay@0.4.0

## 0.23.0

### Minor Changes

- 0682c94: Allow `configureFrontend` to send session replay to a separate frontend application while traces and metrics stay on the primary destination.

## 0.22.0

### Minor Changes

- bb6100d: Report Web Vitals separately for supported browser-detected soft navigations when `rum.webVitals.reportSoftNavs` is enabled. Web Vital spans now use navigation-time URL context, omit callback-time routes when that historical URL is available, and include navigation identity fields. Optional metrics separate soft-navigation samples with a bounded navigation-type dimension.

## 0.21.1

### Patch Changes

- Updated dependencies [040bc80]
- Updated dependencies [4bd7930]
  - logfire@0.22.9

## 0.21.0

### Minor Changes

- 72ee7e1: Add `configureFrontend()` to configure browser tracing, Web Vitals metrics, and optional session replay with one restricted token and regional URL. Auto-instrumentation and Web Vitals metrics are enabled by default, with capture options remaining customizable. Standard instrumentation URL attributes omit query strings, fragments, and URL credentials by default; full URLs require an explicit opt-in. The optional replay package now provides `sessionReplayIntegration()` to lazy-load the recorder without requiring applications to write their own dynamic import.

### Patch Changes

- 3d50cfd: Increase the default minimum session replay duration from five to ten seconds.

## 0.20.1

### Patch Changes

- Updated dependencies [ef5e6e3]
- Updated dependencies [7ffee54]
  - logfire@0.22.8

## 0.20.0

### Minor Changes

- 724bcd6: Add a first-class browser resource timing detail policy. Summary mode keeps
  document and resource spans while reducing telemetry volume by omitting network
  and DOM phase events; full mode retains them for detailed diagnostics.

## 0.19.2

### Patch Changes

- 5a52742: Keep a metric or session attribute whose name is an `Object.prototype` member. A plain record write to a `__proto__` key runs the inherited setter and silently drops the entry; every user-keyed attribute write in the package now defines an own property instead.
- Updated dependencies [4d26af7]
- Updated dependencies [5269001]
  - logfire@0.22.7

## 0.19.1

### Patch Changes

- 05ac16b: Report an instrumentation `unregister` that throws `undefined` instead of resolving cleanup as if it had succeeded. The accumulator held the raw thrown value as the failure sentinel, so `undefined` read as no failure at all, and a first `null` was overwritten by a later error through `??=`. Failures are now normalized to an `Error` when captured, the way the other error accumulators in the cleanup path already do.
- Updated dependencies [2b0d673]
- Updated dependencies [92f0868]
  - logfire@0.22.6

## 0.19.0

### Minor Changes

- 2940d7d: Report severe browser main-thread congestion with opt-in, sampled Long Animation Frame spans. The browser SDK now emits bounded per-frame diagnostics and foreground window summaries with normalized script attribution, and existing INP spans include the culprit script already identified by `web-vitals`. The new data remains span-only and is not added to metrics.
- 2940d7d: Attach the application's current user to browser spans through `rum.session.getUser`, and use the same live id for session replay when no explicit replay identity getter is configured. User context remains client-asserted, span-only, and outside persisted browser-session state and Web Vitals metric labels.

## 0.18.14

### Patch Changes

- Updated dependencies [b6345f6]
- Updated dependencies [12a9f8c]
- Updated dependencies [e2a2692]
- Updated dependencies [b6ac808]
- Updated dependencies [f25ccd9]
- Updated dependencies [69dea10]
- Updated dependencies [62e470f]
- Updated dependencies [bdbaf82]
- Updated dependencies [e4a42d5]
- Updated dependencies [0458fd2]
- Updated dependencies [248aeb5]
- Updated dependencies [f7da71a]
- Updated dependencies [4fc005e]
- Updated dependencies [5c5d15d]
  - logfire@0.22.5

## 0.18.13

### Patch Changes

- Updated dependencies [2226a59]
  - logfire@0.22.4

## 0.18.12

### Patch Changes

- Updated dependencies [8f6c307]
- Updated dependencies [8e2d6b3]
- Updated dependencies [00c584f]
- Updated dependencies [396b738]
- Updated dependencies [bf2df6d]
- Updated dependencies [a8d2736]
  - logfire@0.22.3

## 0.18.11

### Patch Changes

- Updated dependencies [b334f97]
- Updated dependencies [4ced7fe]
- Updated dependencies [df17ff9]
- Updated dependencies [3d5c543]
- Updated dependencies [320d760]
- Updated dependencies [8ee48bd]
- Updated dependencies [c07dbea]
- Updated dependencies [ba8fe33]
- Updated dependencies [9c6538e]
- Updated dependencies [83cf913]
- Updated dependencies [eca8805]
- Updated dependencies [cd89805]
  - logfire@0.22.2

## 0.18.10

### Patch Changes

- 08df271: Stop emitting the duplicate `browser.session.id` span attribute. Browser spans and session replays continue to correlate through `session.id`; spans recorded in full or buffer mode retain the `logfire.session_replay.active` and `logfire.session_replay.mode` markers.

## 0.18.9

### Patch Changes

- Updated dependencies [6a44751]
  - logfire@0.22.1

## 0.18.8

### Patch Changes

- Updated dependencies [4962803]
  - logfire@0.22.0

## 0.18.7

### Patch Changes

- Updated dependencies [d55df7a]
- Updated dependencies [dcdd0a8]
- Updated dependencies [3a1be2e]
- Updated dependencies [b2d6e2e]
- Updated dependencies [f3d3427]
- Updated dependencies [5bfe645]
- Updated dependencies [5c2bd73]
- Updated dependencies [c188c07]
- Updated dependencies [487eaa8]
  - logfire@0.21.10
  - @pydantic/logfire-session-replay@0.3.1

## 0.18.6

### Patch Changes

- 4e0af13: Report the correct package version at runtime. `PACKAGE_VERSION` was read from the ambient `npm_package_version` environment variable at build time, which resolves to whichever `package.json` the build was started from. Releases run `pnpm run build` from the repository root, so published artifacts were stamped with the private root version `1.0.0` instead of their own: `logfire@0.21.8` reported `Running Logfire 1.0.0` from `logfire --version` and `logfire info`, and sent `logfire-js/1.0.0` as its CLI user agent. `@pydantic/logfire-browser` reported the same wrong value as the `telemetry.sdk.version` resource attribute on every browser span.

  Each package now reads the version from its own `package.json`, matching what `@pydantic/logfire-node`, `@pydantic/logfire-cf-workers`, and `@pydantic/otel-cf-workers` already did.

- Updated dependencies [4e0af13]
- Updated dependencies [4e0af13]
  - logfire@0.21.9

## 0.18.5

### Patch Changes

- Updated dependencies [d6631a8]
- Updated dependencies [099f79b]
- Updated dependencies [49752da]
  - logfire@0.21.8

## 0.18.4

### Patch Changes

- 0e98cd5: Keep `http.url` out of Web Vital metric attributes. The low-cardinality guard already dropped `url.full`, but not `http.url`, which is the pre-stable name for the same value and still what the fetch and XHR instrumentations emit, so an attribute callback returning it put a full URL including any query string onto a metric label.
- ad3c43d: Stop `LogfireSpanProcessor.onStart` throwing when a span carries an `http.url` that is not an absolute URL. The processor parsed the attribute with `new URL()` while renaming fetch spans, so a relative or non-string value raised `TypeError: Invalid URL` out of `onStart` and broke span creation for the application. Unparseable values now leave the span name unchanged.
- Updated dependencies [4d4eb0a]
- Updated dependencies [b9783a0]
- Updated dependencies [7c294b8]
- Updated dependencies [89a8eba]
- Updated dependencies [a6ee773]
  - logfire@0.21.7

## 0.18.3

### Patch Changes

- 28a13c0: Remove the experimental `getTraceContext` option and `meta.traceIds` chunk field. Correlate recordings with browser spans through their shared browser session id and replay time bounds.
- Updated dependencies [28a13c0]
  - @pydantic/logfire-session-replay@0.3.0

## 0.18.2

### Patch Changes

- Updated dependencies [82eae91]
  - logfire@0.21.6

## 0.18.1

### Patch Changes

- Updated dependencies [33182ce]
  - logfire@0.21.5

## 0.18.0

### Minor Changes

- 531fced: Add per-span route names and bounded, per-session custom RUM dimensions to browser spans and session replay metadata.

### Patch Changes

- Updated dependencies [531fced]
- Updated dependencies [44cd981]
  - @pydantic/logfire-session-replay@0.2.0
  - logfire@0.21.4

## 0.17.4

### Patch Changes

- Updated dependencies [d2d6461]
  - logfire@0.21.3

## 0.17.3

### Patch Changes

- Updated dependencies [3a9687b]
  - logfire@0.21.2

## 0.17.2

### Patch Changes

- Updated dependencies [f0a67f1]
  - logfire@0.21.1

## 0.17.1

### Patch Changes

- Updated dependencies [ecdfcf1]
- Updated dependencies [38fb2d4]
  - logfire@0.21.0

## 0.17.0

### Minor Changes

- 6760a47: Stabilize browser RUM lifecycle setup with deferred instrumentation factories, opt-in lazy `autoInstrumentations`, provider-owned Web Vitals spans, explicit page URL attributes, and clarified session replay correlation semantics.
- 6760a47: Add opt-in browser RUM session identity and custom span processor configuration.
- 6760a47: Add opt-in native OpenTelemetry histogram metrics for browser Web Vitals. Configure top-level `metrics.metricUrl` and `rum.webVitals.metrics` to emit LCP, INP, CLS, FCP, and TTFB metrics in parallel with existing Web Vital spans.
- 6760a47: Add opt-in browser RUM Web Vitals reporting with `rum.webVitals`, emitting LCP, INP, CLS, FCP, and TTFB as Logfire spans with attribution fields.
- 6760a47: Add opt-in browser `sessionReplay` integration with SDK-owned session correlation, replay state span attributes, optional peer loading, telemetry endpoint suppression, and live replay mode reporting.

### Patch Changes

- 6760a47: Preserve callable browser cleanup while exposing generation-scoped session replay lifecycle controls, keep Web Vitals spans available when metrics startup fails, and mark Web Vitals point events as Logfire logs.

  Remove unused pre-stable replay transport, recorder snapshot, and navigation `load` surfaces that were never used or emitted.

- 6760a47: Make same-page browser reconfiguration deterministic and ownership-safe. Cached tracers and manual Logfire APIs now follow each sequential provider generation, inactive intervals are non-recording, overlapping configurations fail explicitly, and cleanup preserves application-owned OpenTelemetry globals.
- 6760a47: Document safer development proxy examples and clarify that the Python telemetry helpers do not forward browser replay uploads.
- 6760a47: Use privacy-safe browser defaults: omit query strings and fragments from page
  attributes and replay URLs, mask rendered replay text, and disable replay
  console capture unless explicitly enabled.
- 6760a47: Harden browser RUM and session replay for their stable releases with transactional replay lifecycle handling, per-session sampling, retry-safe optional instrumentation, and finalized page URL and error-promotion contracts.
- Updated dependencies [6760a47]
- Updated dependencies [6760a47]
- Updated dependencies [6760a47]
- Updated dependencies [6760a47]
- Updated dependencies [6760a47]
- Updated dependencies [6760a47]
  - @pydantic/logfire-session-replay@0.1.0

## 0.17.0-alpha.2

### Minor Changes

- Stabilize browser RUM lifecycle setup with deferred instrumentation factories, opt-in lazy `autoInstrumentations`, provider-owned Web Vitals spans, explicit page URL attributes, and clarified session replay correlation semantics.

## 0.17.0-alpha.1

### Patch Changes

- Updated dependencies
  - @pydantic/logfire-session-replay@0.1.0-alpha.1

## 0.17.0-alpha.0

### Minor Changes

- fc8277f: Add opt-in browser RUM session identity and custom span processor configuration.
- fc8277f: Add opt-in native OpenTelemetry histogram metrics for browser Web Vitals. Configure top-level `metrics.metricUrl` and `rum.webVitals.metrics` to emit LCP, INP, CLS, FCP, and TTFB metrics in parallel with existing Web Vital spans.
- fc8277f: Add opt-in browser RUM Web Vitals reporting with `rum.webVitals`, emitting LCP, INP, CLS, FCP, and TTFB as Logfire spans with attribution fields.
- 63ccc9d: Add opt-in browser `sessionReplay` integration with SDK-owned session correlation, replay state span attributes, optional peer loading, telemetry endpoint suppression, and live replay mode reporting.

### Patch Changes

- Updated dependencies [63ccc9d]
- Updated dependencies [98118c3]
  - @pydantic/logfire-session-replay@0.1.0-alpha.0

## 0.16.4

### Patch Changes

- ed748fb: Update OpenTelemetry dependency floors to 2.8.0 / 0.219.0 across published packages.
- Updated dependencies [22bd8ec]
- Updated dependencies [22bd8ec]
- Updated dependencies [ed748fb]
  - logfire@0.20.1

## 0.16.3

### Patch Changes

- Updated dependencies [0c0045c]
  - logfire@0.20.0

## 0.16.2

### Patch Changes

- Updated dependencies [f4ea331]
  - logfire@0.19.0

## 0.16.1

### Patch Changes

- Updated dependencies [b0661cd]
- Updated dependencies [b0661cd]
  - logfire@0.18.0

## 0.16.0

### Minor Changes

- 45c545d: Add scoped manual API clients with `withTags()` and `withSettings()` for reusable tags and default levels.

### Patch Changes

- 45c545d: Add opt-in baggage projection for Logfire JS manual span attributes.
- 45c545d: Add a core `instrument(fn, options?)` wrapper for manual function spans.
- 45c545d: Add richer bounded JSON schema metadata for serialized object and array attributes, with `jsonSchema` modes for rich, legacy broad, or disabled schema metadata.
- 45c545d: Add configurable minimum-level filtering for manual Logfire telemetry.
- 45c545d: Add `reportError()` options for tags and parent spans, and allow reporting unknown caught values.
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
  - logfire@0.17.0

## 0.15.3

### Patch Changes

- db97858: Make Browser cleanup safe to call repeatedly by sharing one cleanup promise, preserving cleanup order, and avoiding hidden retries after failure.
- db97858: Add a shared `startPendingSpan()` helper for explicit pending placeholders without enabling automatic Browser pending spans.
- Updated dependencies [db97858]
- Updated dependencies [db97858]
- Updated dependencies [db97858]
  - logfire@0.16.0

## 0.15.2

### Patch Changes

- 585db46: Broaden OpenTelemetry 0.x catalog ranges so consumers can resolve patched OTel minors between Logfire releases.
- Updated dependencies [585db46]
  - logfire@0.15.2

## 0.15.1

### Patch Changes

- 0a41b45: Update OpenTelemetry peer dependency ranges to the latest JS releases, including the patched Node SDK and auto-instrumentation versions for GHSA-q7rr-3cgh-j5r3.
- Updated dependencies [0a41b45]
  - logfire@0.15.1

## 0.15.0

### Minor Changes

- 08c513d: Add a typed `resourceAttributes` configure option for setting stable OpenTelemetry resource attributes without using `OTEL_RESOURCE_ATTRIBUTES`.

### Patch Changes

- Updated dependencies [08ecf7f]
  - logfire@0.15.0

## 0.14.3

### Patch Changes

- Updated dependencies [b6e76c2]
  - logfire@0.14.0

## 0.14.2

### Patch Changes

- 51f8ad5: Upgrade the published OpenTelemetry dependency ranges to patched versions and move
  the Cloudflare workers integration to `@pydantic/otel-cf-workers@1.0.0-rc.55`.
- Updated dependencies [51f8ad5]
  - logfire@0.13.2

## 0.14.1

### Patch Changes

- Updated dependencies [894cf8e]
  - logfire@0.13.1

## 0.14.0

### Minor Changes

- 1b4d704: Add trace sampling support (head + tail)

  Implements a two-layer sampling system matching the Python SDK:

  - Head sampling: probabilistic sampling at trace creation via `ParentBasedSampler`
  - Tail sampling: callback-based sampling with span buffering via `TailSamplingProcessor`
  - `SamplingOptions` type, `SpanLevel` class, `checkTraceIdRatio`, and `levelOrDuration` factory in `logfire-api`
  - `LOGFIRE_TRACE_SAMPLE_RATE` env var support in `logfire-node`

### Patch Changes

- Updated dependencies [1b4d704]
  - logfire@0.13.0

## 0.13.0

### Minor Changes

- 56f5bbb: Add `errorFingerprinting` configuration option to control error fingerprint computation

  Error fingerprinting enables grouping similar errors in the Logfire backend. However, minified browser code produces unstable fingerprints because function names are mangled, causing the same logical error to generate different fingerprints across deployments.

  - Added `errorFingerprinting` option to `LogfireApiConfigOptions`
  - Browser SDK now defaults to `errorFingerprinting: false`
  - Node SDK keeps the default `errorFingerprinting: true`
  - Users can override the default in either SDK via the `configure()` options

### Patch Changes

- Updated dependencies [56f5bbb]
  - logfire@0.12.0

## 0.12.3

### Patch Changes

- eeb5801: Update OpenTelemetry dependencies to latest versions

## 0.12.2

### Patch Changes

- 0420b0e: Fix phantom dependency

## 0.12.1

### Patch Changes

- 06fa5d8: Fix logfire-dependency

## 0.12.0

### Minor Changes

- 26db714: Use logfire instead of @pydantic/logfire-api

## 0.11.0

### Minor Changes

- 00ffa94: Use logfire instead of @pydantic/logfire-api

## 0.10.0

### Minor Changes

- 03df4fb: Add default export to packages. Using the default import is equivalent to the star import.

### Patch Changes

- Updated dependencies [03df4fb]
  - @pydantic/logfire-api@0.9.0

## 0.9.1

### Patch Changes

- 258969c: Update READMEs

## 0.9.0

### Minor Changes

- 413ff56: Support logging spans in the console

## 0.8.1

### Patch Changes

- 4c22f71: Externalize the context manager, to avoid zone.js patching
- Updated dependencies [4c22f71]
  - @pydantic/logfire-api@0.8.1

## 0.8.0

### Minor Changes

- f29a18b: Support Zone.js promises

### Patch Changes

- Updated dependencies [f29a18b]
  - @pydantic/logfire-api@0.8.0

## 0.7.0

### Minor Changes

- 2771f37: Support dynamic headers for the proxy URL

## 0.6.0

### Minor Changes

- 763b96a: Improve fetch / click spans

## 0.5.0

### Minor Changes

- 71f46db: Auto-close spans opened with logfire.span

### Patch Changes

- Updated dependencies [71f46db]
  - @pydantic/logfire-api@0.6.0

## 0.4.0

### Minor Changes

- 4d22a69: Support configuration for the trace exporter config

## 0.3.1

### Patch Changes

- 9bab4b9: Add the missing dependency

## 0.3.0

### Minor Changes

- 088af0d: Support environment configuration

## 0.2.0

### Minor Changes

- 478e045: Experimental browser support

### Patch Changes

- 54351e7: Add browser resource attributes
- Updated dependencies [478e045]
  - @pydantic/logfire-api@0.5.0
