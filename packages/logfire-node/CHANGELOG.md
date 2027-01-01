# logfire

## 0.28.3

### Patch Changes

- 35d7c9a: Keep data and credentials with the configuration, project, and host they belong to:
  
  - When `shutdown()` runs out of time, uploads that go on in the background use the credentials the token provider gave last. The provider is not called again for them. Data is dropped if it had not returned a token yet.
  - Managed variables use the host of a linked self-hosted project with `sendToLogfire: false` too, as they do with `LOGFIRE_SEND_TO_LOGFIRE=false`. With an API key and no base URL, `configure()` then reads the credentials file, and throws if the file is not valid.
  - `createLogfireAPIClient()` treats a blank `apiKey` or `baseUrl` as unset, and reads `LOGFIRE_API_KEY` or `LOGFIRE_BASE_URL` instead.
  - Counters, gauges, and histograms of an earlier configuration record nothing after a new `configure()` call, or after the flush of `shutdown()`.
  - Requests that a server receives while `shutdown()` flushes are traced with the settings of the HTTP instrumentation, such as `ignoreIncomingRequestHook`, and with the sampling decision of the caller. The span of a request that takes longer than the flush is not sent.
  - Without a `baseUrl` and `LOGFIRE_BASE_URL`, `createLogfireAPIClient()` also uses the host of a linked self-hosted project. It reads the credentials file for this, and throws if the file is not valid.
- 35d7c9a: Apply settings that `configure()` receives from a class instance. Options from getters and methods of the class count like the properties of a plain object, also in `variables`, `fleet`, `sampling`, `scrubbing`, and the settings of each package in `nodeAutoInstrumentations`. An option that such a class sets now takes precedence over its environment variable.
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
  - logfire@0.30.3

## 0.28.2

### Patch Changes

- 0b51a55: Send two kinds of data that `shutdown()` lost:
  
  - The last metric collection includes the Node.js runtime metrics (`nodejs.eventloop.*` and `v8js.*`), so a process that ends before the first periodic export reports them. The same applies to the earlier configuration when `configure()` runs again.
  - A `fetch` request that is in progress when `shutdown()` starts, and completes during its flush, gets its client span. Requests that start during the flush are still not traced.
  
  When the metrics endpoint is slow, `shutdown()` stops waiting for such requests after half of the remaining timeout, so that the spans which ended by then are still sent in time.
  
  When several flushes fail, the `AggregateError` of `shutdown()` now lists each error directly. Before, it could hold them in a second `AggregateError`.

## 0.28.1

### Patch Changes

- Updated dependencies [f6bf0dd]
  - logfire@0.30.2

## 0.28.0

### Minor Changes

- 3be524d: Give each `configure()` call its own lifetime, and end processes cleanly:
  
  - A new `configure()` ends recording for the tracers, loggers, and open spans of the earlier configuration, and its built-in metric reader reports what the application's own instruments measured up to that point. Readers from `metrics.additionalReaders` report until they have shut down.
  - What the earlier configuration has queued is sent to its own destination with the credentials it already used, and its token provider is not called again. Data queued before the provider first returned a token is dropped, so call `await shutdown()` before `configure()` to send everything. The requests that `configure()` starts for this are not traced.
  - `shutdown()` disables the instrumentations, keeps context in place until its flush is done, and records nothing after that. A `configure()` call made in the meantime keeps its managed variables settings and the span processors and instrumentations it reuses.
  - `distributedTracing: false` applies to a propagator that the application registered before `configure()` too: it writes outgoing headers, does not read incoming ones, and is put back on `shutdown()`.
  - `SIGTERM` ends the process after the last data is sent, also when a dependency uses the `signal-exit` package. With an application `SIGTERM` handler, managed variables keep their last values and stop their update stream, so that the process can end.
  - An unhandled rejection caused by the exports that the process hooks start is logged as a diagnostic.
- 3be524d: Prepare span values in one order for processors, the console, and export:
  
  - `additionalSpanProcessors` receive scrubbed spans at span end with every sampling configuration, tail sampling included.
  - `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` and `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT` apply to span values after scrubbing.
  - Console output shows the IDs of parent and linked spans without their trace state, and prints one array entry per line.
  - SDK diagnostics show the name, status, and scrubbed message of an error.
- 3be524d: Follow the configuration that the application wrote:
  
  - An instrumentation instance passed through `instrumentations` replaces the automatic one for the same package, together with its `nodeAutoInstrumentations` configuration. A passed mysql2 instance gets `maskStatement: true` unless it sets that option.
  - For a project linked to a self-hosted Logfire through its credentials file, managed variables use that host, as telemetry does. Set `variables.baseUrl` to use another one.
  - A blank `advanced.baseUrl` or `variables.baseUrl` counts as unset, and `variables: { config: undefined }` selects remote variables.

### Patch Changes

- Updated dependencies [19e0c81]
  - logfire@0.30.1

## 0.27.11

### Patch Changes

- 88bcc92: Export the pending copy of a span after the task that starts the span, so it includes attributes that request hooks and later span processors change. A span that ends in the same task has no pending copy. `forceFlush()` exports waiting copies first.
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

## 0.27.10

### Patch Changes

- Updated dependencies [b2e6cbd]
  - logfire@0.29.1

## 0.27.9

### Patch Changes

- Updated dependencies [3106ef5]
  - logfire@0.29.0

## 0.27.8

### Patch Changes

- Updated dependencies [97dcdf3]
  - logfire@0.28.6

## 0.27.7

### Patch Changes

- e103cb2: Give the spans for uncaught exceptions and unhandled rejections constant names, so error messages reach Logfire only in the fields that scrubbing covers. Before, a crash span took its name, `logfire.msg`, and `logfire.msg_template` from the error's message, and used the names below only for an empty message or a value that is not an `Error`. Now they are always `Uncaught error` for an uncaught exception and `Unhandled promise rejection` for an unhandled rejection. The message and stack trace stay in the exception attributes and the exception event.
  
  Update saved queries, alerts, and dashboards that match these spans by the error message in the span name: match on `exception.message` instead.
  
  SDK diagnostics (`diagLogLevel`) for these two hooks no longer print the error.

## 0.27.6

### Patch Changes

- Updated dependencies [3aa147b]
  - logfire@0.28.5

## 0.27.5

### Patch Changes

- Updated dependencies [3fb7d83]
  - logfire@0.28.4

## 0.27.4

### Patch Changes

- Updated dependencies [8c37e40]
  - logfire@0.28.3

## 0.27.3

### Patch Changes

- Updated dependencies [08f7455]
  - logfire@0.28.2

## 0.27.2

### Patch Changes

- Updated dependencies [f1ee3ad]
  - logfire@0.28.1

## 0.27.1

### Patch Changes

- Updated dependencies [553fdc3]
  - logfire@0.28.0

## 0.27.0

### Minor Changes

- 63fa180: Treat a blank `LOGFIRE_SEND_TO_LOGFIRE` as unset. With the `if-token-present` default, Node.js now exports when a write token is available, including one from local project credentials. If you use a blank value to disable export, set `LOGFIRE_SEND_TO_LOGFIRE=false` before upgrading.

### Patch Changes

- 63fa180: Trim Logfire credentials and endpoint overrides before choosing a region or sending a request. Treat blank API keys as missing, and use the effective managed-variable API key for both authorization and region selection. Skip blank Node.js minimum levels and Node.js and Worker deployment environment labels. In Node.js, empty OpAMP settings no longer trigger a Fleet configuration-change warning when their effective values stay the same.
- Updated dependencies [63fa180]
- Updated dependencies [63fa180]
  - logfire@0.27.0

## 0.26.3

### Patch Changes

- Updated dependencies [c7e5fcc]
  - logfire@0.26.5

## 0.26.2

### Patch Changes

- 085fe3e: Keep mysql2 bound parameter values out of query text by default. `db.query.text` is not scrubbed, and the mysql2 instrumentation can format bound parameter values into it, so secrets passed as parameters could reach Logfire. The mysql2 instrumentation now runs with `maskStatement: true`, which leaves parameters as `?` and also masks quoted strings and numbers written into the SQL on a best-effort basis. Set `maskStatement: false` under `nodeAutoInstrumentations['@opentelemetry/instrumentation-mysql2']` to keep literals.

## 0.26.1

### Patch Changes

- Updated dependencies [4a5cc45]
  - logfire@0.26.4

## 0.26.0

### Minor Changes

- 6e86b32: Let applications turn off single process listeners. `advanced.processHooks` now also takes an object with `beforeExit`, `sigterm`, `uncaughtException` and `unhandledRejection` keys, and a key that is left out stays on. For example, `{ sigterm: false }` lets the application's own `SIGTERM` handler drain work and export what it records, while Logfire keeps reporting uncaught exceptions and unhandled rejections. `true` and `false` keep their meaning.
- 569d99e: Keep telemetry running while an application's `SIGTERM` handler drains work. When the application has its own `SIGTERM` listener, the SDK's listener now flushes instead of shutting the SDK down, so spans the handler records after waiting for timers or I/O are exported. The application owns shutdown: call `shutdown()` at the end of the handler before `process.exit()`, or let the event loop empty so `beforeExit` shuts the SDK down. When the SDK's listener is the only one, it still shuts down and re-emits the signal.

## 0.25.0

### Minor Changes

- 9b571d5: Let applications own process shutdown. `configure()` installs listeners for `beforeExit`, `SIGTERM`, `uncaughtExceptionMonitor` and `unhandledRejection`. Its `SIGTERM` listener runs before a handler the application registers later and shuts the SDK down, so spans that handler recorded while it drained work, after waiting for timers or I/O, were lost, and its `unhandledRejection` listener kept Node from crashing. Set `advanced.processHooks: false` to install none of them; pass it on every `configure()` call. The application then calls `shutdown()` at the end of its own shutdown, and Node's default crash on an unhandled rejection applies. The default is unchanged.

### Patch Changes

- Updated dependencies [9b571d5]
  - logfire@0.26.3

## 0.24.0

### Minor Changes

- 5487d49: `configure()` now throws when `sampling.head` is outside `0` to `1` or is `NaN`, instead of keeping every trace for a value above `1` or `NaN` and dropping every trace for a negative one

### Patch Changes

- 134b53b: Treat a blank `LOGFIRE_BASE_URL` as unset, so the base URL falls back to local credentials or the token's region instead of becoming empty
- 3db06cb: Trim whitespace around the value a `token` provider function returns. A trailing newline, such as one left by reading a secret file, made Node reject the `Authorization` header and drop every export.
- Updated dependencies [134b53b]
  - logfire@0.26.2

## 0.23.1

### Patch Changes

- 3c7ea50: Report uncaught exceptions and unhandled rejections whose value is not an `Error`, such as `throw 'boom'`, `Promise.reject(null)`, or an error whose `message` getter throws. They now get a span named `Uncaught error` or `Unhandled promise rejection`, the same names the browser package uses.

## 0.23.0

### Minor Changes

- 2008307: `distributedTracing: false` now ignores all incoming context, including W3C baggage, instead of only trace context. Outgoing requests still carry trace context and baggage. This matches the Python SDK.

### Patch Changes

- f40d840: Trim whitespace around a string token from `configure({ token })` or `LOGFIRE_TOKEN`. A token with a trailing newline, as secret stores often write it, used to lose its region and fall back to the US endpoint, and its export requests failed with an invalid `Authorization` header. A blank `configure({ token })` now counts as unset, so `LOGFIRE_TOKEN` and local credentials apply, as they do for a blank `LOGFIRE_TOKEN`.
- Updated dependencies [3a779ab]
- Updated dependencies [1545bce]
- Updated dependencies [1cee829]
- Updated dependencies [35edb41]
- Updated dependencies [3f486ec]
  - logfire@0.26.1

## 0.22.0

### Minor Changes

- 60b41cb: Add `configure({ fleet })` to manage the SDK from Logfire Fleet, with the optional `@pydantic/logfire-fleet-otel` peer dependency.

### Patch Changes

- bcd72a4: `metrics: false` no longer leaves the OpenTelemetry NodeSDK to build an OTLP metric reader from `OTEL_METRICS_EXPORTER`, which sent metrics to `localhost:4318` and could stall `shutdown()` for seconds.

## 0.21.2

### Patch Changes

- Updated dependencies [d967f55]
  - logfire@0.26.0

## 0.21.1

### Patch Changes

- Updated dependencies [6ab7b5a]
  - logfire@0.25.1

## 0.21.0

### Minor Changes

- b0fa53a: Record which build produced each exception, so Logfire can resolve minified and bundled stack traces to original source.
  
  - Exception spans and their `exception` events carry `logfire.debug_ids`, a JSON string mapping each file URL in the stack to the debug ID that a source map inject step registered in `globalThis._logfireDebugIds` (or the vendor-neutral `globalThis._debugIds`). This covers `reportError()`, failing `span()` and `instrument()` callbacks, browser global error and unhandled rejection handlers, Node process hooks, and exceptions that instrumentations record. Without a registered debug ID, spans are unchanged. `logfire` exports `DebugIdSpanProcessor` for custom tracer providers.
  - When `serviceVersion` is not set, the browser, Node and Workers SDKs use the release identifier the inject step stamped into the bundle (`globalThis._logfireRelease`). Source map resolution needs a real per-build version, such as the commit SHA or release tag. The browser's `0.0.1` fallback is deprecated and is removed in the next major version.
  - `@pydantic/logfire-node` adds `enableSourceMaps`, which calls `process.setSourceMapsEnabled(true)` so a service that ships `.map` files next to its code records stack traces with original files and lines, without uploading maps. Do not combine it with `source-map-support`.

### Patch Changes

- Updated dependencies [b0fa53a]
  - logfire@0.25.0

## 0.20.0

### Minor Changes

- fa16e89: Let applications declare attribute keys that scrubbing leaves alone.
  
  Scrubbing checks attribute values as well as keys and runs on every exported span, including spans created with the OpenTelemetry tracer directly. An application that records code-defined labels, such as a step name containing `auth` or `session`, had them redacted, and the only way around it was a `callback` that kept each match.
  
  The `scrubbing` option now accepts `safeKeys` (exact attribute keys) and `safeKeyPrefixes` (key prefixes such as `app.checkout.`). Neither the key nor the value of a matching top-level attribute is scrubbed, on span, span event, span link and log record attributes, in message template fields, and in the attributes passed to the API helpers. Nested keys, span status messages and log bodies are still scrubbed. An empty prefix is rejected, since it would exempt every key. The browser SDK forwards both options and keeps exempting its own session and URL attributes.

### Patch Changes

- Updated dependencies [fa16e89]
  - logfire@0.24.0

## 0.19.2

### Patch Changes

- 1d7eaf5: Require dependency versions that are free of known security advisories. `@pydantic/logfire-node` now needs `@opentelemetry/auto-instrumentations-node` 0.79.0 or later, because earlier releases bundle database instrumentations that record the database username in `db.user` on every span (GHSA for pg, mysql, mysql2, knex, mongoose, tedious, oracledb, and cassandra-driver). `logfire` now needs `handlebars` 4.7.10 or later, so dependency scanners no longer flag the 4.7.9 advisories.
- Updated dependencies [1d7eaf5]
  - logfire@0.23.4

## 0.19.1

### Patch Changes

- 93e84cf: Apply scrubbing to every exported span, not only to the attributes passed to `logfire.span`, `logfire.info`, and the other API helpers. Spans from automatic instrumentation, attributes set after a span starts, span event attributes, span link attributes, span status messages, and Node.js log records are now scrubbed before export. Cloudflare Workers tail mode (`instrumentTail`) now scrubs too and accepts the `scrubbing` option.
  
  Exception messages are now scrubbed consistently. Before, the `exception.message` attribute could be redacted while the same message stayed in the exception event, the span status, and the first line of the stack trace. The message and `Caused by` lines of `exception.stacktrace` are now scrubbed too; stack frame lines are kept.
  
  In the browser, values of custom session attributes (`logfire.session.*`) are scrubbed too, matching only the application's own attribute name against the patterns. `configureFrontend` now removes query strings and fragments from every attribute whose key ends in `.url` (such as `web_vital.lcp.url`) and from the URLs in exception stack traces. Session replay applies `redactUrlPatterns` to error messages, sources, and stacks, and to console arguments, and `sessionReplay.captureGlobalErrors` is passed to the replay recorder when browser global error capture is off.
- Updated dependencies [93e84cf]
  - logfire@0.23.3

## 0.19.0

### Minor Changes

- e9e0922: Add `advanced.pendingSpans` and the `LOGFIRE_PENDING_SPANS` environment variable. Set either to `false` to stop sending pending spans to Logfire.

### Patch Changes

- Updated dependencies [3374365]
- Updated dependencies [348e8d5]
  - logfire@0.23.2

## 0.18.30

### Patch Changes

- b85bf8c: Fix fresh installs failing with `ERESOLVE` since the OpenTelemetry JS 3.0 release. The OpenTelemetry dependency ranges now stop before `@opentelemetry/api` 1.10, `@opentelemetry/auto-instrumentations-node` 0.82, `@opentelemetry/auto-instrumentations-web` 0.69 and `@opentelemetry/instrumentation-user-interaction` 0.68, which require the 3.0 line. A new install resolves to the 1.9 / 2.x / 0.2xx line again. Support for OpenTelemetry JS 3.0 will follow in a later release.
- Updated dependencies [b85bf8c]
  - logfire@0.23.1

## 0.18.29

### Patch Changes

- 361152f: Stop sending duplicate pending spans for spans that finish before their export batch goes out. The OTLP exporter now drops a pending span when its final span is in the same batch, matching the Python SDK. Short spans no longer count twice toward ingestion.

## 0.18.28

### Patch Changes

- Updated dependencies [9b493c5]
  - logfire@0.23.0

## 0.18.27

### Patch Changes

- Updated dependencies [d0c4d99]
  - logfire@0.22.10

## 0.18.26

### Patch Changes

- 0eee64b: Honor `distributedTracing: false`. Incoming `traceparent` headers were still extracted because NodeSDK fell back to its default propagators; they are now ignored, while outgoing requests still carry trace context. W3C baggage now propagates in both modes, matching the documented baggage behavior.

## 0.18.25

### Patch Changes

- Updated dependencies [040bc80]
- Updated dependencies [4bd7930]
  - logfire@0.22.9

## 0.18.24

### Patch Changes

- d513458: Reject an unreadable `LOGFIRE_TRACE_SAMPLE_RATE` instead of silently exporting everything. A value that failed the parse — `10%`, `-1`, `1.5` — was dropped on the floor, turning head sampling off; `parseFloat` also accepted trailing junk like `0.1x`. `configure()` now throws for anything that does not read as a number between 0 and 1, the same policy the boolean environment variables and the Python SDK already apply. An empty or whitespace-only value is still treated as unset, and an explicit `sampling` option is unaffected by the environment.
- 6f9d7b1: Shut down and flush the batch span processor even when the console processor fails. `LogfireSpanProcessor` awaited its console half first, so a console rejection skipped the batch processor's call — the one that exports whatever spans are still queued. Both calls now start together; a lone failure is rethrown unchanged and two are raised as an `AggregateError`, matching how the SDK's other lifecycle seams report.
- Updated dependencies [ef5e6e3]
- Updated dependencies [7ffee54]
  - logfire@0.22.8

## 0.18.23

### Patch Changes

- f9dedfa: Report every failing flush pipeline from `forceFlush()` instead of only the first. The span processors, log record processors, and metric readers were awaited with `Promise.all`, which rejects on the first failure and leaves the rest unreported. A lone failure is still rethrown as-is; several are raised together as an `AggregateError`, the way `shutdown()` already reports its teardowns.
- Updated dependencies [4d26af7]
- Updated dependencies [5269001]
  - logfire@0.22.7

## 0.18.22

### Patch Changes

- Updated dependencies [2b0d673]
- Updated dependencies [92f0868]
  - logfire@0.22.6

## 0.18.21

### Patch Changes

- f25ccd9: Reject an environment value that is neither a recognised boolean nor, for `LOGFIRE_SEND_TO_LOGFIRE`, the `if-token-present` sentinel, instead of guessing. `LOGFIRE_DISTRIBUTED_TRACING=yes` silently turned distributed tracing off and `LOGFIRE_CONSOLE=on` silently turned the console off, because anything unrecognised fell through to false; `LOGFIRE_SEND_TO_LOGFIRE=yes` fell through to `Boolean()` and turned sending on. All three now fail with the variable name and the value, matching `_check_bool` in the Python SDK. Unset and blank values keep their current meaning.
- 18ab1ca: Report both shutdown failures instead of the first. `shutdown()` awaited the SDK and the variables teardown with `Promise.all`, which rejects on the first failure, so the second error was dropped and the operation it belonged to was left running past the call. Each failure is now recorded as its own operation settles, so an early one survives even when the other teardown outlives the deadline.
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

## 0.18.20

### Patch Changes

- Updated dependencies [2226a59]
  - logfire@0.22.4

## 0.18.19

### Patch Changes

- Updated dependencies [8f6c307]
- Updated dependencies [8e2d6b3]
- Updated dependencies [00c584f]
- Updated dependencies [396b738]
- Updated dependencies [bf2df6d]
- Updated dependencies [a8d2736]
  - logfire@0.22.3

## 0.18.18

### Patch Changes

- e71428a: Accept the boolean environment variable spellings the Python SDK accepts. `LOGFIRE_DISTRIBUTED_TRACING=TRUE` previously matched neither branch and disabled distributed tracing, and `LOGFIRE_CONSOLE` only recognised a lowercase, untrimmed `true`.
- ebf1860: Leave a blank first-class resource option off the resource instead of recording an empty value. `LOGFIRE_ENVIRONMENT=` reached the resource as `deployment.environment.name: ""` on every span, where the Python SDK omits the attribute.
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

## 0.18.17

### Patch Changes

- Updated dependencies [6a44751]
  - logfire@0.22.1

## 0.18.16

### Patch Changes

- Updated dependencies [4962803]
  - logfire@0.22.0

## 0.18.15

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

## 0.18.14

### Patch Changes

- Updated dependencies [4e0af13]
- Updated dependencies [4e0af13]
  - logfire@0.21.9

## 0.18.13

### Patch Changes

- Updated dependencies [d6631a8]
- Updated dependencies [099f79b]
- Updated dependencies [49752da]
  - logfire@0.21.8

## 0.18.12

### Patch Changes

- Updated dependencies [4d4eb0a]
- Updated dependencies [b9783a0]
- Updated dependencies [7c294b8]
- Updated dependencies [89a8eba]
- Updated dependencies [a6ee773]
  - logfire@0.21.7

## 0.18.11

### Patch Changes

- Updated dependencies [82eae91]
  - logfire@0.21.6

## 0.18.10

### Patch Changes

- 7e0aad7: Generate a default `service.instance.id` resource attribute, matching Python Logfire's `fallback_resource_attributes`. The value is a random UUID as 32 lowercase hex characters, stays stable for the lifetime of one `configure()` call, and is shared by traces, metrics, and logs. It is applied at the lowest precedence, so both the `resourceAttributes` option and `OTEL_RESOURCE_ATTRIBUTES` still override it.
- Updated dependencies [33182ce]
  - logfire@0.21.5

## 0.18.9

### Patch Changes

- Updated dependencies [44cd981]
  - logfire@0.21.4

## 0.18.8

### Patch Changes

- 59a6682: Fix `distributedTracing` precedence in Node `configure()`. An explicit `distributedTracing: false` was overridden by `LOGFIRE_DISTRIBUTED_TRACING=true`, while an explicit `true` correctly won over the environment. The code option now always wins, matching every other configure() setting, and an empty `LOGFIRE_DISTRIBUTED_TRACING` value is treated as unset instead of disabling distributed tracing.
- 13b5ee7: Send a `logfire-js/<version>` User-Agent when exporting traces, logs, and metrics. The Cloudflare Workers OTLP exporter now sends a default `otel-cf-workers/<version>` identifier and accepts a `userAgent` option that is prepended to it.
- Updated dependencies [d2d6461]
  - logfire@0.21.3

## 0.18.7

### Patch Changes

- 3a9687b: `logfire` now requires `js-yaml >=4.3.0` so consumers resolve the patched YAML merge-key handling.

  `@pydantic/logfire-node` now requires `@opentelemetry/sdk-node >=0.220.0 <0.300.0` so consumers resolve the patched Jaeger propagation dependency while retaining the existing SDK upper bound.

- Updated dependencies [3a9687b]
  - logfire@0.21.2

## 0.18.6

### Patch Changes

- Updated dependencies [f0a67f1]
  - logfire@0.21.1

## 0.18.5

### Patch Changes

- Updated dependencies [ecdfcf1]
- Updated dependencies [38fb2d4]
  - logfire@0.21.0

## 0.18.4

### Patch Changes

- 4a9df3d: Make repeated `configure()` calls — and `configure()` after `shutdown()` — deterministically replace the active SDK. Previously the OpenTelemetry API silently refused the new global registration, so every emission stayed pinned to the first configuration and went dark once it shut down, most visibly under HMR-style dev servers that re-run the entry module (#167). Teardown now unregisters the API globals logfire owns, disables superseded instrumentations, and re-fetches the shared tracer. Also fixed: `shutdown()` and `forceFlush()` no longer hang for 30 seconds when `sendToLogfire` is false and spans are buffered.

## 0.18.3

### Patch Changes

- ce8c66f: Support both legacy and options-object BatchLogRecordProcessor constructor shapes across OpenTelemetry SDK logs releases.

## 0.18.2

### Patch Changes

- ed748fb: Update OpenTelemetry dependency floors to 2.8.0 / 0.219.0 across published packages.
- Updated dependencies [22bd8ec]
- Updated dependencies [22bd8ec]
- Updated dependencies [ed748fb]
  - logfire@0.20.1

## 0.18.1

### Patch Changes

- Updated dependencies [0c0045c]
  - logfire@0.20.0

## 0.18.0

### Minor Changes

- f4ea331: Add a Node-only `npx logfire` CLI for authentication, project selection/creation, read-token creation, local credential cleanup, `whoami`, and runtime info. The CLI writes Python-compatible global auth tokens and local `.logfire/logfire_credentials.json` project credentials.

  `@pydantic/logfire-node` now reads local project credentials when no explicit token and no `LOGFIRE_TOKEN` are configured, while browser and worker packages remain credential-file free.

### Patch Changes

- Updated dependencies [f4ea331]
  - logfire@0.19.0

## 0.17.0

### Minor Changes

- b0661cd: Add a hosted datasets API client for managing Logfire datasets and cases from trusted JavaScript runtimes.

  The core client is available from `logfire/datasets` with explicit API-key configuration. Node.js applications can use `@pydantic/logfire-node/datasets` for a helper that reads `LOGFIRE_API_KEY` and `LOGFIRE_BASE_URL`. The evaluation dataset bridge is covered by the companion hosted evaluation datasets changeset.

- b0661cd: Add high-level hosted evaluation dataset helpers for pushing local eval datasets to Logfire and fetching hosted datasets back into executable local `Dataset` instances.

### Patch Changes

- Updated dependencies [b0661cd]
- Updated dependencies [b0661cd]
  - logfire@0.18.0

## 0.16.0

### Minor Changes

- 45c545d: Add Node object-style console output options for minimum level, tags, and timestamps.

  `console: true` and `LOGFIRE_CONSOLE=true` now use an `info` console minimum by default. Use `console: { minLevel: 'debug' }`
  or `console: { minLevel: 'trace' }` to print lower-severity output locally.

### Patch Changes

- 45c545d: Add opt-in baggage projection for Logfire JS manual span attributes.
- 45c545d: Add a core `instrument(fn, options?)` wrapper for manual function spans.
- 45c545d: Add richer bounded JSON schema metadata for serialized object and array attributes, with `jsonSchema` modes for rich, legacy broad, or disabled schema metadata.
- 45c545d: Add configurable minimum-level filtering for manual Logfire telemetry.
- 45c545d: Read `OTEL_SERVICE_NAME` and `OTEL_SERVICE_VERSION` as Node service metadata fallbacks when the corresponding `LOGFIRE_*`
  environment variables are unset.
- 45c545d: Add `reportError()` options for tags and parent spans, and allow reporting unknown caught values.
- 45c545d: Add scoped manual API clients with `withTags()` and `withSettings()` for reusable tags and default levels.
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
- Updated dependencies [45c545d]
  - logfire@0.17.0

## 0.15.4

### Patch Changes

- db97858: Enable pending spans for tail-sampled Node traces without exporting pending placeholders for dropped traces.
- db97858: Make Node SDK process handlers safe and bounded under signal/error termination.
- db97858: Improve Node lifecycle flushing so `forceFlush()` and `shutdown()` cover all Logfire-managed span, log, evaluation, metric-reader, and additional span processor paths.
- db97858: Add a shared `startPendingSpan()` helper for explicit pending placeholders without enabling automatic Browser pending spans.
- db97858: Add a shared `PendingSpanProcessor` and enable Node to emit pending spans for non-tail-sampled Logfire spans.
- Updated dependencies [db97858]
- Updated dependencies [db97858]
- Updated dependencies [db97858]
  - logfire@0.16.0

## 0.15.3

### Patch Changes

- 585db46: Broaden OpenTelemetry 0.x catalog ranges so consumers can resolve patched OTel minors between Logfire releases.
- Updated dependencies [585db46]
  - logfire@0.15.2

## 0.15.2

### Patch Changes

- 0a41b45: Update OpenTelemetry peer dependency ranges to the latest JS releases, including the patched Node SDK and auto-instrumentation versions for GHSA-q7rr-3cgh-j5r3.
- Updated dependencies [0a41b45]
  - logfire@0.15.1

## 0.15.1

### Patch Changes

- b5300a9: Support async token providers for rotating authorization headers in Node.js.

## 0.15.0

### Minor Changes

- 08ecf7f: Add managed variables support through the `logfire/vars` subpath, including local and remote providers, async variable resolution, targeting contexts, overrides, config validation, and push/pull helpers. Node configuration now supports `apiKey`, `LOGFIRE_API_KEY`, and managed variable provider configuration.
- 08c513d: Add a typed `resourceAttributes` configure option for setting stable OpenTelemetry resource attributes without using `OTEL_RESOURCE_ATTRIBUTES`.

### Patch Changes

- Updated dependencies [08ecf7f]
  - logfire@0.15.0

## 0.14.0

### Minor Changes

- b6e76c2: Add evals support — offline + online evaluations.

  A new `logfire/evals` subpath exports `Dataset`, `Case`, `Evaluator`, built-in evaluators (`Equals`, `EqualsExpected`, `Contains`, `IsInstance`, `MaxDuration`, `HasMatchingSpan`, `LLMJudge`), report-level evaluators (`ConfusionMatrixEvaluator`, `PrecisionRecallEvaluator`, `ROCAUCEvaluator`, `KolmogorovSmirnovEvaluator`), and `withOnlineEvaluation` for runtime monitoring.

  Emitted OTel spans, log events, and report analyses are wire-compatible with the Python `pydantic-evals` package, so experiments, cases, report-level charts, and live evaluations show up automatically in the Logfire web UI without any additional configuration. Datasets serialize to / deserialize from the same YAML and JSON format Python uses (`Dataset.toFile` / `Dataset.fromFile`, `Dataset.jsonSchema()`), with filesystem helpers supported in Node, Bun, and Deno.

  `logfire.configure()` now auto-installs the evals span-tree processor; users on a custom `TracerProvider` can install it manually with `getEvalsSpanProcessor()` from `logfire/evals`.

### Patch Changes

- Updated dependencies [b6e76c2]
  - logfire@0.14.0

## 0.13.2

### Patch Changes

- 51f8ad5: Upgrade the published OpenTelemetry dependency ranges to patched versions and move
  the Cloudflare workers integration to `@pydantic/otel-cf-workers@1.0.0-rc.55`.
- Updated dependencies [51f8ad5]
  - logfire@0.13.2

## 0.13.1

### Patch Changes

- Updated dependencies [894cf8e]
  - logfire@0.13.1

## 0.13.0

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

## 0.12.0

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

## 0.11.6

### Patch Changes

- de8687b: Fix OpenTelemetry peer dependency conflict by upgrading to 0.210.x versions

  The previous configuration declared `@opentelemetry/auto-instrumentations-node@^0.67.0` alongside `@opentelemetry/sdk-node@^0.209.0`, which are incompatible because auto-instrumentations-node@0.67.x requires sdk-node@^0.208.0 internally. Updated all conflicting peer dependencies to 0.210.x to align with auto-instrumentations-node@0.68.0.

## 0.11.5

### Patch Changes

- c9a5685: Fix broken dependency reference in published package (logfire was incorrectly published as "workspace:\*")

## 0.11.4

### Patch Changes

- eeb5801: Update OpenTelemetry dependencies to latest versions

## 0.11.3

### Patch Changes

- 9f03df2: Fix phantom dependencies
- Updated dependencies [9f03df2]
  - logfire@0.11.1

## 0.11.2

### Patch Changes

- 79032ef: Fix Scrubbing configuration. Scrubbing now works even when scope is not set

## 0.11.1

### Patch Changes

- 26db714: Fix publish

## 0.11.0

### Minor Changes

- 28eb056: BREAKING CHANGE: Package renamed from `logfire` to `@pydantic/logfire-node`.

  This change clarifies that this package is the Node.js-specific SDK with OpenTelemetry auto-instrumentation.

  **Migration Guide**:

  - Update package.json: Change `"logfire"` to `"@pydantic/logfire-node"`
  - Update imports: Change `from 'logfire'` to `from '@pydantic/logfire-node'`
  - Run `npm install` to update lockfiles

  The package functionality remains identical. This is purely a naming change.

  **Why this change?**
  The core API package (now simply called `logfire`) is used across all runtimes. The Node.js SDK with auto-instrumentation is a more specialized package and should have a scoped, descriptive name.

### Patch Changes

- Updated dependencies [28eb056]
  - logfire@0.11.0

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

## 0.8.0

### Minor Changes

- 71f46db: Auto-close spans opened with logfire.span

### Patch Changes

- Updated dependencies [71f46db]
  - @pydantic/logfire-api@0.6.0

## 0.7.0

### Minor Changes

- 2a62de6: Support passing additional instrumentations

## 0.6.0

### Minor Changes

- 478e045: Experimental browser support

### Patch Changes

- Updated dependencies [478e045]
  - @pydantic/logfire-api@0.5.0

## 0.5.2

### Patch Changes

- cd2ac40: Fix attribute serialization
- Updated dependencies [cd2ac40]
  - @pydantic/logfire-api@0.4.1

## 0.5.1

### Patch Changes

- 14833ef: Fix typo in interface name

## 0.5.0

### Minor Changes

- e1dc8d0: Allow configuration of node auto instrumentations

## 0.4.1

### Patch Changes

- 8dbb603: Fix for not picking up environment

## 0.4.0

### Minor Changes

- dc0a537: Support for EU tokens. Support span message formatting.
- 65274e3: Support us/eu tokens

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

- a391811: Fix for a peer package

## 0.2.1

### Patch Changes

- 838ba5d: Fix packages publish settings.
- Updated dependencies [838ba5d]
  - @pydantic/logfire-api@0.2.1

## 0.2.0

### Minor Changes

- 0f0ce8f: Initial release.

### Patch Changes

- Updated dependencies [0f0ce8f]
  - @pydantic/logfire-api@0.2.0
