# @pydantic/logfire-cf-workers

## 2.4.4

### Patch Changes

- 35d7c9a: `instrument()`, `instrumentInProcess()`, `instrumentDO()` and `instrumentTail()` apply options that a configuration class defines as getters, such as `handlers` or `sampling`. They were ignored before.
  
  `instrumentTail()` writes a large trace as several log messages of at most 512 spans and about 1 MB, instead of one message that has to be built in memory at once.
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
  - logfire@0.30.3
  - @pydantic/otel-cf-workers@2.3.2

## 2.4.3

### Patch Changes

- 86eadab: **Check your code if a handler, work in `ctx.waitUntil()` or a Durable Object calls `forceFlush()` of a custom span processor that buffers spans and changes or redacts them there with setters such as `setAttribute()`.** Those changes are now ignored, so the original values are exported, unless you run the call with tracing suppressed: `context.with(suppressTracing(context.active()), () => processor.forceFlush())`. This applies to processors in `additionalSpanProcessors`. The README of `@pydantic/otel-cf-workers` has the complete example. Flushes that the SDK starts itself, and direct changes to `span.attributes`, work as before.
- 86eadab: `exportTailEventsToLogfire()` sends every trace in a batch of tail events. Traces are combined into requests of about 4 million characters, so a large batch takes several requests. The function returns the first response that is not successful, or else the last one.
- Updated dependencies [f6bf0dd]
- Updated dependencies [86eadab]
- Updated dependencies [86eadab]
  - logfire@0.30.2
  - @pydantic/otel-cf-workers@2.3.1

## 2.4.2

### Patch Changes

- Updated dependencies [19e0c81]
  - logfire@0.30.1

## 2.4.1

### Patch Changes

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

## 2.4.0

### Minor Changes

- 21b3b4e: Make email header capture opt-in for Cloudflare Workers, as it already is for request and response headers. Email handler spans no longer record every message header as `email.header.<name>`. To keep the headers you use, select them with the new `handlers.email.captureHeaders` option, for example `['subject']`, or set it to `true` for all headers. The recipient and the `Message-Id` are still recorded.

### Patch Changes

- 21b3b4e: Run `additionalSpanProcessors` before the export for every span. The last span of a trace was exported before they received it, so edits made in `onEnd` were missing from it. With `@pydantic/logfire-cf-workers`, these processors now receive that span before scrubbing, like every other span and as documented.
  
  The name of a `fetch` handler span now follows its `url.path` attribute when a post-processor or span processor changes it, and a name set with `updateName()` in the handler is kept.
- 21b3b4e: Do not follow redirects when exporting from Cloudflare Workers. The exporters report a redirect as a failed export, so set `LOGFIRE_BASE_URL`, `baseUrl`, or the exporter `url` to the final URL of the endpoint. The console exporter of `@pydantic/logfire-cf-workers` no longer prints the trace state of a span, its parent, and its links.
- Updated dependencies [b2e6cbd]
- Updated dependencies [21b3b4e]
- Updated dependencies [21b3b4e]
- Updated dependencies [21b3b4e]
- Updated dependencies [21b3b4e]
- Updated dependencies [21b3b4e]
- Updated dependencies [21b3b4e]
  - logfire@0.29.1
  - @pydantic/otel-cf-workers@2.3.0

## 2.3.12

### Patch Changes

- Updated dependencies [3106ef5]
  - logfire@0.29.0

## 2.3.11

### Patch Changes

- Updated dependencies [97dcdf3]
  - logfire@0.28.6

## 2.3.10

### Patch Changes

- Updated dependencies [3aa147b]
  - logfire@0.28.5

## 2.3.9

### Patch Changes

- Updated dependencies [3fb7d83]
  - logfire@0.28.4

## 2.3.8

### Patch Changes

- Updated dependencies [8c37e40]
  - logfire@0.28.3

## 2.3.7

### Patch Changes

- Updated dependencies [08f7455]
  - logfire@0.28.2

## 2.3.6

### Patch Changes

- Updated dependencies [f1ee3ad]
  - logfire@0.28.1

## 2.3.5

### Patch Changes

- Updated dependencies [553fdc3]
  - logfire@0.28.0

## 2.3.4

### Patch Changes

- 63fa180: Trim Logfire credentials and endpoint overrides before choosing a region or sending a request. Treat blank API keys as missing, and use the effective managed-variable API key for both authorization and region selection. Skip blank Node.js minimum levels and Node.js and Worker deployment environment labels. In Node.js, empty OpAMP settings no longer trigger a Fleet configuration-change warning when their effective values stay the same.
- Updated dependencies [63fa180]
- Updated dependencies [63fa180]
  - logfire@0.27.0

## 2.3.3

### Patch Changes

- Updated dependencies [c7e5fcc]
  - logfire@0.26.5

## 2.3.2

### Patch Changes

- Updated dependencies [4a5cc45]
  - logfire@0.26.4

## 2.3.1

### Patch Changes

- Updated dependencies [9b571d5]
  - logfire@0.26.3

## 2.3.0

### Minor Changes

- 9fa3f69: Support Durable Object classes that extend `DurableObject` from `cloudflare:workers` in `instrumentDO()`. These classes previously failed to construct. RPC methods and WebSocket handlers now run with the Logfire configuration active and get their own spans, so `logfire.info()` inside them no longer throws `Config is undefined`. Spans started outside any instrumented handler, such as in a Durable Object class that is not wrapped with `instrumentDO()`, are now dropped with a one-time warning instead of throwing.
  
  Stubs from `getByName()` on an instrumented Durable Object binding now propagate trace context like stubs from `get()`. Instrumented stubs stay the runtime's own objects with only `fetch` replaced, so reading an RPC property such as `await stub.value` returns the value instead of a function.
  
  In `@pydantic/otel-cf-workers`, the class returned by `instrumentDO()` now has the instance type `DurableObject | Rpc.DurableObjectBranded`, so classes without `fetch` are accepted. TypeScript code that calls `fetch()` on an instance of the returned class needs a cast to `DurableObject`.

### Patch Changes

- Updated dependencies [9fa3f69]
  - @pydantic/otel-cf-workers@2.2.0

## 2.2.4

### Patch Changes

- Updated dependencies [134b53b]
  - logfire@0.26.2

## 2.2.3

### Patch Changes

- Updated dependencies [3a779ab]
- Updated dependencies [1545bce]
- Updated dependencies [1cee829]
- Updated dependencies [d7a4f7f]
- Updated dependencies [35edb41]
- Updated dependencies [3f486ec]
  - logfire@0.26.1
  - @pydantic/otel-cf-workers@2.1.7

## 2.2.2

### Patch Changes

- Updated dependencies [d967f55]
  - logfire@0.26.0

## 2.2.1

### Patch Changes

- Updated dependencies [6ab7b5a]
  - logfire@0.25.1

## 2.2.0

### Minor Changes

- b0fa53a: Record which build produced each exception, so Logfire can resolve minified and bundled stack traces to original source.
  
  - Exception spans and their `exception` events carry `logfire.debug_ids`, a JSON string mapping each file URL in the stack to the debug ID that a source map inject step registered in `globalThis._logfireDebugIds` (or the vendor-neutral `globalThis._debugIds`). This covers `reportError()`, failing `span()` and `instrument()` callbacks, browser global error and unhandled rejection handlers, Node process hooks, and exceptions that instrumentations record. Without a registered debug ID, spans are unchanged. `logfire` exports `DebugIdSpanProcessor` for custom tracer providers.
  - When `serviceVersion` is not set, the browser, Node and Workers SDKs use the release identifier the inject step stamped into the bundle (`globalThis._logfireRelease`). Source map resolution needs a real per-build version, such as the commit SHA or release tag. The browser's `0.0.1` fallback is deprecated and is removed in the next major version.
  - `@pydantic/logfire-node` adds `enableSourceMaps`, which calls `process.setSourceMapsEnabled(true)` so a service that ships `.map` files next to its code records stack traces with original files and lines, without uploading maps. Do not combine it with `source-map-support`.

### Patch Changes

- Updated dependencies [b0fa53a]
  - logfire@0.25.0

## 2.1.0

### Minor Changes

- fa16e89: Let applications declare attribute keys that scrubbing leaves alone.
  
  Scrubbing checks attribute values as well as keys and runs on every exported span, including spans created with the OpenTelemetry tracer directly. An application that records code-defined labels, such as a step name containing `auth` or `session`, had them redacted, and the only way around it was a `callback` that kept each match.
  
  The `scrubbing` option now accepts `safeKeys` (exact attribute keys) and `safeKeyPrefixes` (key prefixes such as `app.checkout.`). Neither the key nor the value of a matching top-level attribute is scrubbed, on span, span event, span link and log record attributes, in message template fields, and in the attributes passed to the API helpers. Nested keys, span status messages and log bodies are still scrubbed. An empty prefix is rejected, since it would exempt every key. The browser SDK forwards both options and keeps exempting its own session and URL attributes.

### Patch Changes

- Updated dependencies [fa16e89]
  - logfire@0.24.0

## 2.0.28

### Patch Changes

- Updated dependencies [1d7eaf5]
  - logfire@0.23.4

## 2.0.27

### Patch Changes

- 93e84cf: Apply scrubbing to every exported span, not only to the attributes passed to `logfire.span`, `logfire.info`, and the other API helpers. Spans from automatic instrumentation, attributes set after a span starts, span event attributes, span link attributes, span status messages, and Node.js log records are now scrubbed before export. Cloudflare Workers tail mode (`instrumentTail`) now scrubs too and accepts the `scrubbing` option.
  
  Exception messages are now scrubbed consistently. Before, the `exception.message` attribute could be redacted while the same message stayed in the exception event, the span status, and the first line of the stack trace. The message and `Caused by` lines of `exception.stacktrace` are now scrubbed too; stack frame lines are kept.
  
  In the browser, values of custom session attributes (`logfire.session.*`) are scrubbed too, matching only the application's own attribute name against the patterns. `configureFrontend` now removes query strings and fragments from every attribute whose key ends in `.url` (such as `web_vital.lcp.url`) and from the URLs in exception stack traces. Session replay applies `redactUrlPatterns` to error messages, sources, and stacks, and to console arguments, and `sessionReplay.captureGlobalErrors` is passed to the replay recorder when browser global error capture is off.
- Updated dependencies [93e84cf]
  - logfire@0.23.3

## 2.0.26

### Patch Changes

- Updated dependencies [bbc4362]
- Updated dependencies [3374365]
- Updated dependencies [348e8d5]
  - @pydantic/otel-cf-workers@2.1.6
  - logfire@0.23.2

## 2.0.25

### Patch Changes

- Updated dependencies [b85bf8c]
  - logfire@0.23.1
  - @pydantic/otel-cf-workers@2.1.5

## 2.0.24

### Patch Changes

- Updated dependencies [9b493c5]
  - logfire@0.23.0

## 2.0.23

### Patch Changes

- Updated dependencies [d0c4d99]
  - logfire@0.22.10

## 2.0.22

### Patch Changes

- 07cf8b6: Send each Cloudflare Worker request's spans to the exporter, resource, and propagator from that request's resolved config. Before, the first request in an isolate fixed these for all later requests. A `ResolveConfigFn` that picked a destination or service name per request or trigger could then send one tenant's telemetry to another tenant's collector. `@pydantic/logfire-cf-workers` reads its config only from `env`, so it was not affected in practice. It now also copies `additionalSpanProcessors` instead of appending the console exporter to the caller's array on every request.
- Updated dependencies [07cf8b6]
  - @pydantic/otel-cf-workers@2.1.4

## 2.0.21

### Patch Changes

- Updated dependencies [040bc80]
- Updated dependencies [4bd7930]
  - logfire@0.22.9

## 2.0.20

### Patch Changes

- Updated dependencies [ef5e6e3]
- Updated dependencies [7ffee54]
  - logfire@0.22.8

## 2.0.19

### Patch Changes

- Updated dependencies [4d26af7]
- Updated dependencies [5269001]
  - logfire@0.22.7

## 2.0.18

### Patch Changes

- a68833f: Keep a span attribute named like an `Object.prototype` member. The Workers span stored attributes by plain assignment, so `setAttribute('__proto__', …)` silently dropped a primitive value and replaced the attribute record's prototype for an array value; the Logfire post-processor then lost the same key again through `Object.assign`. Both now write own properties.
- Updated dependencies [a68833f]
- Updated dependencies [2b0d673]
- Updated dependencies [92f0868]
  - @pydantic/otel-cf-workers@2.1.3
  - logfire@0.22.6

## 2.0.17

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

## 2.0.16

### Patch Changes

- Updated dependencies [2226a59]
  - logfire@0.22.4

## 2.0.15

### Patch Changes

- Updated dependencies [8f6c307]
- Updated dependencies [8e2d6b3]
- Updated dependencies [00c584f]
- Updated dependencies [396b738]
- Updated dependencies [bf2df6d]
- Updated dependencies [a8d2736]
  - logfire@0.22.3

## 2.0.14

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

## 2.0.13

### Patch Changes

- Updated dependencies [6a44751]
  - logfire@0.22.1

## 2.0.12

### Patch Changes

- Updated dependencies [4962803]
  - logfire@0.22.0

## 2.0.11

### Patch Changes

- Updated dependencies [d55df7a]
- Updated dependencies [dcdd0a8]
- Updated dependencies [3a1be2e]
- Updated dependencies [b2d6e2e]
- Updated dependencies [f3d3427]
- Updated dependencies [5bfe645]
- Updated dependencies [c188c07]
- Updated dependencies [487eaa8]
  - logfire@0.21.10

## 2.0.10

### Patch Changes

- Updated dependencies [4e0af13]
- Updated dependencies [4e0af13]
  - logfire@0.21.9

## 2.0.9

### Patch Changes

- Updated dependencies [d6631a8]
- Updated dependencies [099f79b]
- Updated dependencies [49752da]
  - logfire@0.21.8

## 2.0.8

### Patch Changes

- Updated dependencies [4d4eb0a]
- Updated dependencies [b9783a0]
- Updated dependencies [7c294b8]
- Updated dependencies [89a8eba]
- Updated dependencies [a6ee773]
  - logfire@0.21.7

## 2.0.7

### Patch Changes

- Updated dependencies [7a364ea]
- Updated dependencies [82eae91]
- Updated dependencies [36c3b9e]
- Updated dependencies [d2930a6]
  - @pydantic/otel-cf-workers@2.1.2
  - logfire@0.21.6

## 2.0.6

### Patch Changes

- Updated dependencies [6b4a35a]
- Updated dependencies [33182ce]
  - @pydantic/otel-cf-workers@2.1.1
  - logfire@0.21.5

## 2.0.5

### Patch Changes

- Updated dependencies [44cd981]
  - logfire@0.21.4

## 2.0.4

### Patch Changes

- 13b5ee7: Send a `logfire-js/<version>` User-Agent when exporting traces, logs, and metrics. The Cloudflare Workers OTLP exporter now sends a default `otel-cf-workers/<version>` identifier and accepts a `userAgent` option that is prepended to it.
- Updated dependencies [13b5ee7]
- Updated dependencies [d2d6461]
  - @pydantic/otel-cf-workers@2.1.0
  - logfire@0.21.3

## 2.0.3

### Patch Changes

- Updated dependencies [3a9687b]
  - logfire@0.21.2

## 2.0.2

### Patch Changes

- Updated dependencies [f0a67f1]
  - logfire@0.21.1

## 2.0.1

### Patch Changes

- Updated dependencies [ecdfcf1]
- Updated dependencies [38fb2d4]
  - logfire@0.21.0

## 2.0.0

### Major Changes

- 2b94d89: Stop capturing all Cloudflare Worker request and response headers by default.
  Header span attributes now require explicit opt-in through
  `captureHeaders.request` and `captureHeaders.response`, using case-insensitive
  header name arrays, predicate functions, or `true` when full capture is
  intentionally required.

### Patch Changes

- Updated dependencies [2b94d89]
  - @pydantic/otel-cf-workers@2.0.0

## 1.0.0

### Major Changes

- 7378d2b: Move the Cloudflare Worker OpenTelemetry implementation into the monorepo and publish Cloudflare packages as stable ESM-only packages.

  `@pydantic/logfire-cf-workers` now depends on the workspace `@pydantic/otel-cf-workers` package and no longer publishes CommonJS exports or `.d.cts` declarations. `@pydantic/otel-cf-workers` is published from this repository with unified OpenTelemetry catalog dependencies and ESM-only package exports.

### Patch Changes

- Updated dependencies [7378d2b]
  - @pydantic/otel-cf-workers@1.0.0

## 0.12.4

### Patch Changes

- ed748fb: Update OpenTelemetry dependency floors to 2.8.0 / 0.219.0 across published packages.
- Updated dependencies [22bd8ec]
- Updated dependencies [22bd8ec]
- Updated dependencies [ed748fb]
  - logfire@0.20.1

## 0.12.3

### Patch Changes

- Updated dependencies [0c0045c]
  - logfire@0.20.0

## 0.12.2

### Patch Changes

- Updated dependencies [f4ea331]
  - logfire@0.19.0

## 0.12.1

### Patch Changes

- Updated dependencies [b0661cd]
- Updated dependencies [b0661cd]
  - logfire@0.18.0

## 0.12.0

### Minor Changes

- 45c545d: Add scoped manual API clients with `withTags()` and `withSettings()` for reusable tags and default levels.

### Patch Changes

- 45c545d: Add a core `instrument(fn, options?)` wrapper for manual function spans.
- 45c545d: Add `reportError()` options for tags and parent spans, and allow reporting unknown caught values.
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
  - logfire@0.17.0

## 0.11.11

### Patch Changes

- db97858: Add a shared `startPendingSpan()` helper for explicit pending placeholders without enabling automatic Browser pending spans.
- Updated dependencies [db97858]
- Updated dependencies [db97858]
- Updated dependencies [db97858]
  - logfire@0.16.0

## 0.11.10

### Patch Changes

- 585db46: Broaden OpenTelemetry 0.x catalog ranges so consumers can resolve patched OTel minors between Logfire releases.
- Updated dependencies [585db46]
  - logfire@0.15.2

## 0.11.9

### Patch Changes

- 0a41b45: Update OpenTelemetry peer dependency ranges to the latest JS releases, including the patched Node SDK and auto-instrumentation versions for GHSA-q7rr-3cgh-j5r3.
- Updated dependencies [0a41b45]
  - logfire@0.15.1

## 0.11.8

### Patch Changes

- Updated dependencies [08ecf7f]
  - logfire@0.15.0

## 0.11.7

### Patch Changes

- Updated dependencies [b6e76c2]
  - logfire@0.14.0

## 0.11.6

### Patch Changes

- 51f8ad5: Upgrade the published OpenTelemetry dependency ranges to patched versions and move
  the Cloudflare workers integration to `@pydantic/otel-cf-workers@1.0.0-rc.55`.
- Updated dependencies [51f8ad5]
  - logfire@0.13.2

## 0.11.5

### Patch Changes

- Updated dependencies [894cf8e]
  - logfire@0.13.1

## 0.11.4

### Patch Changes

- Updated dependencies [1b4d704]
  - logfire@0.13.0

## 0.11.3

### Patch Changes

- Updated dependencies [56f5bbb]
  - logfire@0.12.0

## 0.11.2

### Patch Changes

- eeb5801: Update OpenTelemetry dependencies to latest versions

## 0.11.1

### Patch Changes

- 9f03df2: Fix phantom dependencies
- Updated dependencies [9f03df2]
  - logfire@0.11.1

## 0.11.0

### Minor Changes

- 26db714: Use logfire instead of @pydantic/logfire-api

## 0.10.0

### Minor Changes

- 00ffa94: Use logfire instead of @pydantic/logfire-api

## 0.9.0

### Minor Changes

- 03df4fb: Add default export to packages. Using the default import is equivalent to the star import.

### Patch Changes

- Updated dependencies [03df4fb]
  - @pydantic/logfire-api@0.9.0

## 0.8.2

### Patch Changes

- 4ec3564: Diagnostic host message

## 0.8.1

### Patch Changes

- 258969c: Update READMEs

## 0.8.0

### Minor Changes

- 3203828: Support additional span processors for cf workers

## 0.7.0

### Minor Changes

- 5e54d9c: Allow disabling scrubbing
- 0787869: Support console logging of spans for CF workers

## 0.6.0

### Minor Changes

- 71f46db: Auto-close spans opened with logfire.span

### Patch Changes

- Updated dependencies [71f46db]
  - @pydantic/logfire-api@0.6.0

## 0.5.0

### Minor Changes

- 478e045: Experimental browser support

### Patch Changes

- Updated dependencies [478e045]
  - @pydantic/logfire-api@0.5.0

## 0.4.4

### Patch Changes

- df4ac70: Support environment for Cloudflare workers

## 0.4.3

### Patch Changes

- 17dbddd: Re-export instrument function

## 0.4.2

### Patch Changes

- b59e803: Bump to latest otel-cf-workers, fixes span nesting and adds header capturing

## 0.4.1

### Patch Changes

- af427c5: Support for tail worker trace exporting

## 0.4.0

### Minor Changes

- dc0a537: Support for EU tokens. Support span message formatting.

### Patch Changes

- Updated dependencies [dc0a537]
  - @pydantic/logfire-api@0.4.0

## 0.3.0

### Minor Changes

- 6fa1410: API updates, fixes for span kind

### Patch Changes

- Updated dependencies [6fa1410]
  - @pydantic/logfire-api@0.3.0

## 0.2.2

### Patch Changes

- 11c5ac2: Embed microlabs as a dependency

## 0.2.1

### Patch Changes

- 838ba5d: Fix packages publish settings.

## 0.2.0

### Minor Changes

- 0f0ce8f: Initial release.
