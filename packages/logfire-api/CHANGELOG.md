# @pydantic/logfire-api

## 0.30.3

### Patch Changes

- 35d7c9a: Read errors only from what describes them.
  
  - Lines of a message no longer count for the fingerprint when the message was changed after the stack trace was read, or when the stack trace contains the stack trace of another error. Fingerprints change only for errors that this affects.
  - `reportError()` ignores attributes named `exception.type`, `logfire.exception.fingerprint`, and `logfire.debug_ids`, and all other names that describe the error, also when the SDK does not record them itself.
  - A deeply nested array in the `message`, `code`, or `name` of an error is recorded as `[array]`. Converting it to text could block the event loop.
- 35d7c9a: Make online evaluation use less memory and scrub its records in every setup.
  
  - Calls, evaluators and sinks that never settle no longer keep the spans, arguments and output of the call in memory.
  - `gen_ai.evaluation.result` events are scrubbed before they are emitted, also when the application registered its own `LoggerProvider`.
  - The baggage of a call is scrubbed once instead of once per result, and calls with many results let other work run between the events.
  - Numbered baggage keys no longer take the place of the evaluation name and score when an event reaches the attribute limit.
  - The span of an evaluator that starts after another `configure()` call is no longer sent to the new configuration, except in the browser.
- 35d7c9a: Scrub the names of properties, and more of the places where a name and its value are apart.
  
  - A property name that can hold a sensitive value itself is replaced, such as `password=abc`, `session:9f8e7d`, or a URL with credentials. Field names, routes, hosts, packages, and short names such as `Session count` are kept. When several names get the same replacement, the later ones are numbered. A scrubbing callback is also called for such a name, with the name as the value.
  - The connections of a Node.js `https.Agent` are recorded under their host and port, without the TLS options that Node.js adds to the name.
  - A text value next to an error text that contains a sensitive word is redacted, as in `{ error: 'password is too short', value }`. More members count as values and names, such as `originalValue`, `rejected`, `newValue`, and `attribute`. An error text that quotes the value of a sensitive field is redacted.
  - A list of alternating header names and values is recognized under any name, not only as `rawHeaders`.
  - A message field that walks into a nested object, such as `{http.url}` for `{ http: { url } }`, or into a list, is scrubbed like the attribute. Names of the semantic conventions are exempt only as top-level attributes.
  - A sensitive name that JSON spells with escapes is also found when the JSON is only a part of a text, such as the first line of a stack trace.
  - A property name of more than 1,000,000 characters in an object is recorded as `[long name]`.
- 35d7c9a: Keep managed variable defaults the same for every caller, also when they hold class instances. After a failed lookup or render, `get()` now rebuilds the instances through the codec, and it no longer returns the original. The text of a default that holds class instances, getters, or functions is read once, when you define the variable, so a later change to that object does not change its text. The text of any other object default is read once too, at the latest when the codec parses a managed value, because a codec can put a part of the default into that value, as `{ ...DEFAULTS, ...value }` does. What a caller adds to that part no longer becomes a template in that default. Assign a new object to change such a default.
  
  Regex conditions now match in time proportional to the length of the value, except patterns with look-around, back-references, modifier groups, or very large repeat counts.
  
  Resolution spans scrub the value and the error also without a runtime package, and withhold a value whose variable has a sensitive name behind an alias. `get()` accepts `attributes` that are not an object, and the update stream does not follow redirects.

## 0.30.2

### Patch Changes

- f6bf0dd: Send evals spans to Logfire when the application registered its own global OpenTelemetry tracer provider before it configured the browser SDK. The spans go to the same place as other Logfire spans and no longer to the application's provider. If evaluators read `spanTree`, also pass `spanProcessors: [getEvalsSpanProcessor()]` to the browser `configure()`: a processor on the application's provider alone records only the spans that the application creates there.

## 0.30.1

### Patch Changes

- 19e0c81: Run the traced function also when a scrubbing callback throws. Spans, logs, `instrument()`, and `withOnlineEvaluation()` record `[Scrubbing failed]` in place of the value that the callback received, keep the other attributes, and report the failure to the OpenTelemetry diagnostic logger. The report does not contain the error, because its message can quote the value.

## 0.30.0

### Minor Changes

- 88bcc92: Record errors and attributes in the same way in every setup.
  
  - `reportError()`, `span()`, and `instrument()` scrub the exception event and the span status themselves. This works with or without a runtime package such as `@pydantic/logfire-node`.
  - Attributes passed to `reportError()` no longer replace `exception.message`, `exception.stacktrace`, or `exception.cause`.
  - Text passed in place of an attributes object is recorded as `logfire.invalid_attributes`. More than 1,000 attributes with numeric names are collected there too.
  - Attributes named `logfire.scrubbed`, `logfire.json_schema`, `logfire.null_args`, and `logfire.pending_parent_id` are ignored, because the SDK writes them.
  - At most ten causes of an error are recorded, and exception text is cut to 65,536 characters, also in the message and the stack trace of each cause. Other properties of a cause are not cut. Of a text longer than 262,144 characters, only the start and the last stack frames are read and recorded, and a scrubbing callback gets only that part. When it returns a changed text that is longer than 1,000 characters, or that still contains the end of that part, `[Scrubbed]` is recorded.
  - Baggage values are scrubbed before they are cut to 1,000 characters.
  - A scrubbing callback that returns an object without a text form no longer makes the call throw. `[Scrubbing failed]` is recorded instead.
  - An error whose stack trace is longer than 10,000,000 characters is recorded without its stack trace and its fingerprint, because reading them needs a second copy of the text in memory. A cause with such a stack trace loses only its own. The safe key `exception.stacktrace` turns this off for the stack trace.
- 88bcc92: Record errors and argument names in evals in the same way as `span()` and `instrument()`.
  
  - A span of a failing case, task, evaluator, or online call has an error status, the error level, and `exception.cause`. At most ten causes are recorded, and exception text, also of each cause, is scrubbed and then cut to 65,536 characters. These spans have no error fingerprint, so a failing case does not open an issue.
  - The exported error text of evaluator and report evaluator failures has the same limit. The local report keeps the full text.
  - An error thrown by `teardown` after the case failed is recorded as an event. The status and the cause of the span stay those of the first error.
  - `logfire.json_schema` of a passing case and of an experiment describes all attributes of the span. Before, the attributes set at the end replaced the schema of the inputs.
  - A thrown value that cannot be read or converted to text is reported as `Unknown error`. Before, it could end the run or lose the other evaluators' results.
  
  **Behavior changes** in `withOnlineEvaluation()`:
  
  - The wrapped function keeps the `length` of the original.
  - With `extractArgs: ['user_id']`, the span no longer records the arguments after the listed names. With `extractArgs: true`, it leaves out arguments whose parameter cannot be read, such as those after a default value with a regular expression, and destructured arrays. Evaluators still receive all arguments, those without a name as `arg1`, `arg2`, and so on.
  - `context.inputs` uses parameter names for more functions: methods, arrow functions without parentheses such as `async text => ...`, and functions with default values or a rest parameter. An evaluator that received the bare value from such a function now receives an object. Pass `extractArgs: false` to keep positional values.
- 88bcc92: Record only named arguments in `instrument()`, and keep the `length` of the function.
  
  **Behavior change:** with `extractArgs: ['user_id']`, arguments after the listed names are no longer recorded as `arg1`, `arg2`, and so on. List a name for every argument to record. With `extractArgs: true`, methods, default values, rest parameters, and arrow functions such as `id => ...` are now recognized, and arguments without a parameter are left out. A destructured object such as `({ id }) => ...` is recorded by position, for example as `arg0`, and scrubbed by its own keys. It is left out when the pattern contains a sensitive name and scrubbing by the keys of the object may not cover the value: in a renamed or nested pattern such as `({ p: password }) => ...`, for an object that is not a plain one, and for a number or boolean. Destructured arrays are left out. When a default value cannot be read from the source of the function, such as a regular expression, the arguments after that parameter are left out. When no parameter can be read, no arguments are recorded.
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

### Patch Changes

- 88bcc92: Make requests of the hosted datasets and managed variables clients stricter:
  
  - Redirects of requests to the datasets API, and of requests that fetch the variables, are not followed. Set `baseUrl` or `LOGFIRE_BASE_URL` to the final URL of the API.
  - An empty dataset, case, or variable id, `.`, and `..` are rejected before a request is sent, because they resolve to another endpoint.
  - An API key with characters that an HTTP header cannot hold is reported with a message that does not repeat the key.
  - `serializeValue` receives a shortened `context.path` when the path of the parent value is longer than 500 characters.
- 88bcc92: Compute error fingerprints only from the stack frames. Lines of a message that resemble a frame, and the query and fragment of a page URL, no longer change the fingerprint. At most ten causes and fifty errors count.
  
  Fingerprints change for the errors that this affects, so Logfire can open a new issue for them. Other fingerprints stay the same.
- 88bcc92: Make evals results export and print as intended when their text is long, wrapped in an object, or named by a sensitive key.
  
  - An evaluator that returns a `String`, `Number` or `Boolean` object, such as the result of Hono's `html` helper, now gives one result. Before, a `String` object gave one label per character.
  - Scrubbing now also covers evals text that is moved away from its key or cut. This applies to `ConfusionMatrixEvaluator` classes read from a sensitive label or metadata key, online labels and reasons with a sensitive result name, as on case spans, label text in the experiment averages, and `Contains` reasons that show only part of the output. The class labels are also scrubbed in the local report. Matrix rows and counts do not change. A shortened `Contains` reason now names the matched word, as in `(includes 'password')`, or gives only the length of the text.
  - With `recordReturn`, the return value is scrubbed when it is recorded, before span processors see it.
  - A baggage entry with several scrubbing matches is replaced as a whole on online evaluation records, so records stay small when a call has many results. Matches that a scrubbing callback replaces are not counted.
  - Online evaluation results are exported only while the logger provider that was registered when the call started is still in place. Call `waitForEvaluations()` before `shutdown()` or another `configure()` to export all of them. Sinks still receive every result.
  - `renderReport()` pads columns to at most 200 characters, so one very long cell no longer widens every row. The report and `progress: true` print control characters as escapes, and mark the continuation lines of an error message with `|`.
  - Syntax errors in a dataset file no longer quote the source when the file has text that scrubbing would redact. A YAML error still gives the reason, the line and the column. A JSON error gives a position when the engine reports one.
- 88bcc92: Export the pending copy of a span after the task that starts the span, so it includes attributes that request hooks and later span processors change. A span that ends in the same task has no pending copy. `forceFlush()` exports waiting copies first.
- 88bcc92: Use the configured scrubbing options in every copy of the package in a process, for example when an instrumentation file loads the ES module build and the application loads the CommonJS build. A copy that is configured itself keeps its own options.
- 88bcc92: Scrub each error message in `exception.stacktrace` as one value. A message of several lines that contains a sensitive word is replaced as a whole. Lines that only resemble a stack frame, such as `at password reset 12:30:45`, count as part of the message.
- 88bcc92: Keep tail sampling stable when the application's own code fails or logs:
  
  - A `sampling.tail` callback no longer runs again for a log, or for a span that starts or ends, while it is running. These are exported when their trace is kept.
  - A span processor that throws on one buffered span no longer stops the other buffered spans, or the span that made the decision.

## 0.29.1

### Patch Changes

- b2e6cbd: Apply the browser SDK's `scrubbing` settings to replay error messages, stack messages, and opt-in console arguments. Replay checks multiline messages together, omits object fields whose names match, and masks the entire console argument list when a match spans a call. Replacement text does not quote the match. A scrubbing callback applies to single strings and JSON values. Replay checks the complete JSON text and the combined arguments without it and masks any match there. Length limits apply after scrubbing and URL redaction, so both read complete lines, up to 65,536 characters past a limit. Update the browser and replay packages together.
  
  Standalone replay uses Logfire's default patterns and accepts a new `scrubber` option, an object with a `scrubText(path, text)` method. Logfire's own scrubbers now have this method. It is optional on `BaseScrubber`, so existing custom scrubbers still compile, but replay replaces error and console text with `[Scrubbed]` when the browser SDK's scrubber does not have it.
  
  Browser tracing and replay also remove queries that contain quotes or angle brackets, and queries on more relative URLs and WebSocket URLs, from error text.

## 0.29.0

### Minor Changes

- 3106ef5: Make managed variable rendering stricter and more predictable.
  
  - The result of a function default or function override is plain text. `@{...}@` and `{{...}}` in it are not composed or rendered. If you return templates from a function, move the template to a static default or a provider value. A function result cannot name a field inside a `{{...}}` tag; use `{{lookup inputs "@{name}@"}}`.
  - Variable templates support the built-in `if`, `unless`, `each`, `with`, and `lookup` helpers. Partials, decorators, `log`, and helpers registered on the shared Handlebars instance are not available. A value that uses partials, decorators, or a helper with arguments falls back to the code default. A helper without arguments, such as `{{currentYear}}`, renders as an empty string, so pass its text as an input.
  - Composition and rendering have fixed limits for output, loop iterations, reference lookups, and input size. A value that exceeds a limit falls back to the code default.
  - A regex condition does not apply to an attribute value longer than 512 characters, and a rollout uses the first 4,096 characters of a targeting key.
  - `render()` on the result of a template variable returns the rendered value.
  - Fallbacks return a copy of the code default.
  - `defineTemplateVar().get()` resolves with `value: undefined` when rendering fails and the function default throws.
  - Variable warnings and errors no longer quote variable text.
  - A span scrubs the value of a variable whose name matches a scrubbing pattern, such as `session_greeting`, and scrubs a composed value like the variable it came from.
  - Composition inserts all text of a function result without HTML escaping, also array items and the object keys from `@key`. Escape the resolved value before you insert it into HTML.

## 0.28.6

### Patch Changes

- 97dcdf3: Require `js-yaml` 4.3.3 or later, so that a crafted YAML eval dataset can no longer exhaust memory ([GHSA-2xrw-5p2q-h55j](https://github.com/advisories/GHSA-2xrw-5p2q-h55j)).

## 0.28.5

### Patch Changes

- 3aa147b: Report DOM exceptions by name in exception events. For example, a missing node now appears as `NotFoundError` instead of `8`.

## 0.28.4

### Patch Changes

- 3fb7d83: Normalize Windows file paths in exception fingerprints, so frames under `src/` or `node_modules/` group the same way as on other platforms. Existing fingerprints of errors raised on Windows can change once.

## 0.28.3

### Patch Changes

- 8c37e40: Prevent a non-string log message from causing the entire OTLP JSON batch to be rejected. Passing an `Error` to a log helper records the exception under the name `Error`, including errors from iframes. Other non-string messages use `Invalid log message` and keep the original value in a scrubbed attribute when possible. Empty strings use the same fallback name and template.
  
  Caller-supplied `logfire.span_type` attributes can no longer bypass scrubbing in manual logs and spans.

## 0.28.2

### Patch Changes

- 08f7455: Require `logfire-cli` 0.1.22 or later, so `npx logfire init` refuses to write a project write token into a credentials file that Git already tracks.

## 0.28.1

### Patch Changes

- f1ee3ad: Apply format specs in message templates, so `{value:.2f}` formats the number instead of falling back to the raw template.

## 0.28.0

### Minor Changes

- 553fdc3: Replace the JavaScript CLI with the native Logfire CLI. `npx logfire` now runs the `logfire-cli` package, installed as an optional dependency, so commands such as `npx logfire wizard` are available. If optional dependencies are skipped or the platform is unsupported, the SDK still works but `npx logfire` reports that the CLI is unavailable. Update scripts that use the old commands: `projects use/new` becomes `init use/new --name`, `projects list` becomes `mcp projects`, `clean` becomes `project clean`, and `read-tokens create` becomes `token read` for the connected project. There is no `--save` option or exact replacement for `projects status`. Run `npx logfire auth` again to store your login in the OS credential store. Existing project credentials still work.

## 0.27.0

### Minor Changes

- 63fa180: Treat a blank `LOGFIRE_SEND_TO_LOGFIRE` as unset. With the `if-token-present` default, Node.js now exports when a write token is available, including one from local project credentials. If you use a blank value to disable export, set `LOGFIRE_SEND_TO_LOGFIRE=false` before upgrading.

### Patch Changes

- 63fa180: Trim Logfire credentials and endpoint overrides before choosing a region or sending a request. Treat blank API keys as missing, and use the effective managed-variable API key for both authorization and region selection. Skip blank Node.js minimum levels and Node.js and Worker deployment environment labels. In Node.js, empty OpAMP settings no longer trigger a Fleet configuration-change warning when their effective values stay the same.

## 0.26.5

### Patch Changes

- c7e5fcc: Prevent OpenTelemetry baggage from setting reserved online evaluation and Logfire log attributes, while preserving `logfire.variables.*` labels.

## 0.26.4

### Patch Changes

- 4a5cc45: Stop scrubbing SQL text in `db.query.text`. The scrubber's safe keys had drifted from the Python SDK, so a pg or mysql span lost its query whenever a table name matched a pattern, such as `llm_credentials` or `human_sessions`. The safe keys now also include `error.type`, `event.name`, `rpc.method`, and the `gen_ai` attributes for tool names, tool call IDs, token counts, models, the provider, and the conversation ID, as in the Python SDK.

## 0.26.3

### Patch Changes

- 9b571d5: Send pending spans under tail sampling for every span whose trace is not buffered. Tail sampling does not buffer a trace continued from a remote parent, such as a request carrying `traceparent` from a browser or another service. It passed the spans of such a trace to the exporter but not to its pending-span processor, so a long request and the spans inside it did not show in the Logfire live view until they ended. They now get their pending spans when they start, as spans of a kept trace do. A span that starts after its kept trace's root ended now gets one too.

## 0.26.2

### Patch Changes

- 134b53b: Treat a blank `LOGFIRE_BASE_URL` as unset, so the base URL falls back to local credentials or the token's region instead of becoming empty

## 0.26.1

### Patch Changes

- 3a779ab: Report a timeout or dropped connection while reading a platform API response as a timeout or failed request, not as invalid JSON.
- 1545bce: Fix equality evaluators accepting objects with different enumerable keys when the corresponding values are undefined.
- 1cee829: Keep `reportError` and `span` from throwing when an error's `message`, `name` or `stack` getter throws, so the span still ends with an error status and the original error is rethrown.
- 35edb41: Stop a throwing tail sampling callback from failing the application code that started or ended the span. The error goes to `diag.error` and that span makes no sampling decision.
- 3f486ec: Read a token's region from its prefix, so a token whose suffix format this version does not recognise still goes to its own region instead of silently falling back to US.

## 0.26.0

### Minor Changes

- d967f55: Let a consumer of browser telemetry separate SDK failures from application errors without matching message text.
  
  Exception spans for errors that `@pydantic/logfire-browser` and `@pydantic/logfire-session-replay` raise about themselves now carry `logfire.sdk.internal = true`, whether the error reaches `reportError()` through global error capture or through the application's `sessionReplay.onError` callback. A failing `span()` or `instrument()` callback that throws such an error is marked too, and so is the `Session replay upload was not confirmed` log. Errors from application code carry no attribute, including an error that an application callback throws into the SDK.

## 0.25.1

### Patch Changes

- 6ab7b5a: Require zod 4.6.6 or later. Earlier versions validate every element of an oversized constrained collection before checking its bounds, so a large input can exhaust memory ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).

## 0.25.0

### Minor Changes

- b0fa53a: Record which build produced each exception, so Logfire can resolve minified and bundled stack traces to original source.
  
  - Exception spans and their `exception` events carry `logfire.debug_ids`, a JSON string mapping each file URL in the stack to the debug ID that a source map inject step registered in `globalThis._logfireDebugIds` (or the vendor-neutral `globalThis._debugIds`). This covers `reportError()`, failing `span()` and `instrument()` callbacks, browser global error and unhandled rejection handlers, Node process hooks, and exceptions that instrumentations record. Without a registered debug ID, spans are unchanged. `logfire` exports `DebugIdSpanProcessor` for custom tracer providers.
  - When `serviceVersion` is not set, the browser, Node and Workers SDKs use the release identifier the inject step stamped into the bundle (`globalThis._logfireRelease`). Source map resolution needs a real per-build version, such as the commit SHA or release tag. The browser's `0.0.1` fallback is deprecated and is removed in the next major version.
  - `@pydantic/logfire-node` adds `enableSourceMaps`, which calls `process.setSourceMapsEnabled(true)` so a service that ships `.map` files next to its code records stack traces with original files and lines, without uploading maps. Do not combine it with `source-map-support`.

## 0.24.0

### Minor Changes

- fa16e89: Let applications declare attribute keys that scrubbing leaves alone.
  
  Scrubbing checks attribute values as well as keys and runs on every exported span, including spans created with the OpenTelemetry tracer directly. An application that records code-defined labels, such as a step name containing `auth` or `session`, had them redacted, and the only way around it was a `callback` that kept each match.
  
  The `scrubbing` option now accepts `safeKeys` (exact attribute keys) and `safeKeyPrefixes` (key prefixes such as `app.checkout.`). Neither the key nor the value of a matching top-level attribute is scrubbed, on span, span event, span link and log record attributes, in message template fields, and in the attributes passed to the API helpers. Nested keys, span status messages and log bodies are still scrubbed. An empty prefix is rejected, since it would exempt every key. The browser SDK forwards both options and keeps exempting its own session and URL attributes.

## 0.23.4

### Patch Changes

- 1d7eaf5: Require dependency versions that are free of known security advisories. `@pydantic/logfire-node` now needs `@opentelemetry/auto-instrumentations-node` 0.79.0 or later, because earlier releases bundle database instrumentations that record the database username in `db.user` on every span (GHSA for pg, mysql, mysql2, knex, mongoose, tedious, oracledb, and cassandra-driver). `logfire` now needs `handlebars` 4.7.10 or later, so dependency scanners no longer flag the 4.7.9 advisories.

## 0.23.3

### Patch Changes

- 93e84cf: Apply scrubbing to every exported span, not only to the attributes passed to `logfire.span`, `logfire.info`, and the other API helpers. Spans from automatic instrumentation, attributes set after a span starts, span event attributes, span link attributes, span status messages, and Node.js log records are now scrubbed before export. Cloudflare Workers tail mode (`instrumentTail`) now scrubs too and accepts the `scrubbing` option.
  
  Exception messages are now scrubbed consistently. Before, the `exception.message` attribute could be redacted while the same message stayed in the exception event, the span status, and the first line of the stack trace. The message and `Caused by` lines of `exception.stacktrace` are now scrubbed too; stack frame lines are kept.
  
  In the browser, values of custom session attributes (`logfire.session.*`) are scrubbed too, matching only the application's own attribute name against the patterns. `configureFrontend` now removes query strings and fragments from every attribute whose key ends in `.url` (such as `web_vital.lcp.url`) and from the URLs in exception stack traces. Session replay applies `redactUrlPatterns` to error messages, sources, and stacks, and to console arguments, and `sessionReplay.captureGlobalErrors` is passed to the replay recorder when browser global error capture is off.

## 0.23.2

### Patch Changes

- 3374365: Stop a `Contains` mismatch reason from failing or flattening on a value `JSON.stringify` cannot represent.
  
  `truncatedRepr` read `.length` off the result outside its own try, so an output property whose
  value is `undefined` reported an evaluator failure instead of the mismatch it had found. A `BigInt`
  anywhere in the output threw, and the `String(value)` fallback rendered the whole object as
  `[object Object]`, losing every other field. Both now go through `attributeJsonReplacer`, the same
  replacer the attribute seam applies.
- 348e8d5: Scrub OAuth-style token names (`access_token`, `refresh_token`, `id_token`, `bearer_token`), `logfire_token`, `passphrase`, `signing_key`, `hmac_key`, and Logfire token values (`pylf_v1_...`) from attributes by default, matching the Python SDK's default scrubbing patterns. camelCase keys such as `userIdToken` are scrubbed too. As in the Python SDK, string values that contain these phrases are also redacted, so a message like `'Failed to refresh access token'` is now scrubbed. A bare `token` and LLM usage fields such as `max_tokens` are still left alone.

## 0.23.1

### Patch Changes

- b85bf8c: Fix fresh installs failing with `ERESOLVE` since the OpenTelemetry JS 3.0 release. The OpenTelemetry dependency ranges now stop before `@opentelemetry/api` 1.10, `@opentelemetry/auto-instrumentations-node` 0.82, `@opentelemetry/auto-instrumentations-web` 0.69 and `@opentelemetry/instrumentation-user-interaction` 0.68, which require the 3.0 line. A new install resolves to the 1.9 / 2.x / 0.2xx line again. Support for OpenTelemetry JS 3.0 will follow in a later release.

## 0.23.0

### Minor Changes

- 9b493c5: Keep spans of a dropped trace out of the export when they start after the trace was dropped. Tail sampling exported such a span unconditionally, so a healthy trace whose root ended early, such as a click whose handler ran after the click span ended, leaked its later spans. Such a span is now buffered and exported only when it, or a span after it, meets the sampling criteria. `logfireApiConfig.onReportError` is a new hook that receives the original error of every `reportError()` call; the browser SDK uses it to connect reported errors to session replay.

## 0.22.10

### Patch Changes

- d0c4d99: Require `js-yaml` 4.3.2 or newer so YAML datasets loaded through `logfire/evals` get the fix that bounds CPU use for crafted merge keys (GHSA-2883-xcg3-v3hh).

## 0.22.9

### Patch Changes

- 040bc80: Keep the confusion matrix when a case output holds a `BigInt`.
  
  `ConfusionMatrixEvaluator` built its axis labels with a bare `JSON.stringify`, which throws on a
  `BigInt` at any depth. `runEvaluators` catches that, so a task returning a large integer id or
  token count lost the entire analysis to a report-evaluator failure. A top-level `BigInt` now joins
  the other primitives, and everything else goes through `attributeJsonReplacer`, the replacer the
  attribute seam already applies.
- 4bd7930: Skip a case whose label key is absent instead of scoring it as a negative.
  
  The threshold-sweeping report evaluators (PrecisionRecall, ROCAUC, KS) looked up the user's score
  and positive keys with a bare index read, which finds the inherited member for a key naming an
  `Object.prototype` member. The `labels` branch is the one that does not also type-check the value,
  so an absent label resolved to the inherited function and `Boolean(undefined)` recorded the case as
  ground-truth negative rather than skipping it, computing the metric over fabricated ground truth.
  All four lookups now read own properties.

## 0.22.8

### Patch Changes

- ef5e6e3: Carry a task's own return value through the evals output seams. `renderReport` crashed the whole report when a case's output or inputs held a BigInt (which `JSON.stringify` throws on) or was `undefined` (which it refuses to stringify); `recordReturn` lost the entire return value to one BigInt field. Both now serialize under the same replacer the attribute seam applies, so a BigInt survives as an exact number or decimal string and a `void` task renders as `undefined` in its cell.
- 7ffee54: Keep both ends when truncating a message field or baggage value. `truncateString` kept only the head, but the tail is usually what tells two long values apart — an asset hash at the end of a URL, an ID at the end of a path — and Python's `truncate_string` already keeps both halves around a middle ellipsis for the same fields. Both cuts respect surrogate pairs.

## 0.22.7

### Patch Changes

- 4d26af7: Keep a BigInt attribute instead of discarding it. `JSON.stringify` throws on a BigInt, so an attribute holding one anywhere — a nested `id` field took the whole surrounding object with it — collapsed to `[unserializable]`. A BigInt now follows the same rule as oversized number integers: sent as a number while the carrying double is exact, as its exact decimal string beyond that.
- 5269001: Give every concurrent eval case its own task-run context on the first `Dataset.evaluate` of a process. The `AsyncLocalStorage` probe marked itself done before awaiting its dynamic import, so cases starting while the import was in flight fell through to the shared single-slot fallback and their `setEvalAttribute` / `incrementEvalMetric` calls were silently dropped. The probe is now cached as a promise every caller awaits.

## 0.22.6

### Patch Changes

- 2b0d673: Send a number OTLP cannot represent as a string: a non-finite number nested inside an attribute (it previously reached the wire as `null`, indistinguishable from an actual null; a top-level one was already sent as a string), and a top-level integer outside signed 64-bit range (it previously claimed an OTLP `intValue` width the field does not have). Both match Python's `prepare_otlp_attribute`; an oversized integer is printed in its exact decimal form and warns once per process.
- 92f0868: Handle names that collide with `Object.prototype` members everywhere user-controlled keys meet plain records. A variable, label, rollout weight, or attribute named `__proto__` was silently dropped by the store, the config normalizer, the push API, and the attribute scrubber; a lookup of an unconfigured name such as `constructor` or `valueOf` found the inherited member and misreported the resolution. Records are now built through Maps or `Object.fromEntries` and read with own-property lookups throughout the variables runtime and attribute serialization.

## 0.22.5

### Patch Changes

- b6345f6: Report a non-JSON device-auth response instead of crashing with a parse error. A proxy or captive portal answering `200` with an HTML page made `logfire auth` fail with `SyntaxError: Unexpected token '<'`. `requestDeviceCode` now says the response was not JSON, and the poll treats an unparseable body the same way it already treats a rejected request, by retrying and giving up on the fourth failure.
- 12a9f8c: Read `LOGFIRE_BASE_URL` in the CLI. The SDK already resolves its endpoint from that variable and the docs present it as the way to reach a self-hosted Logfire, but the CLI only looked at `--base-url` and `--region`, so `logfire whoami` and the other commands still called the public API. Either flag continues to take precedence, and a blank value is ignored rather than rejected.
- e2a2692: Check Set members and Map entries in the `Contains` evaluator. A task returning a `Set` or `Map` produced a failing assertion whose reason read `Output {}`, because both fell through to the object branch and were checked for property names. A record value is now paired against a `Map` key by key, matching how pydantic-evals pairs it against a dict.
- b6ac808: Record an absolute `schemaPath` relative to the dataset file in `Dataset.toFile`. The absolute path was written verbatim into `$schema` and into the `yaml-language-server` comment, so a dataset committed from one machine pointed at a directory that exists nowhere else and the schema silently stopped resolving. A path outside the dataset's own directory is still written as given.
- f25ccd9: Reject an environment value that is neither a recognised boolean nor, for `LOGFIRE_SEND_TO_LOGFIRE`, the `if-token-present` sentinel, instead of guessing. `LOGFIRE_DISTRIBUTED_TRACING=yes` silently turned distributed tracing off and `LOGFIRE_CONSOLE=on` silently turned the console off, because anything unrecognised fell through to false; `LOGFIRE_SEND_TO_LOGFIRE=yes` fell through to `Boolean()` and turned sending on. All three now fail with the variable name and the value, matching `_check_bool` in the Python SDK. Unset and blank values keep their current meaning.
- 69dea10: Keep an evaluator result whose name collides with `Object.prototype`. The duplicate-name check read the bucket with `existing[name]`, which finds the inherited member, so a result named `toString` or `__proto__` looked like a repeat and was renamed to `toString_2`, and writing a genuine `__proto__` name ran the inherited setter instead of storing the result. The check now uses `Object.hasOwn` and the write defines an own property.
- 62e470f: Restore the data directory's `.gitignore` when credentials are written after `logfire clean`. The rule was only seeded when the directory was created, so re-authenticating into a directory that `clean` had emptied wrote `logfire_credentials.json` with no ignore rule covering it. A directory holding anything besides the files Logfire writes itself is still left alone.
- bdbaf82: Record a `CaseLifecycle` constructor error as a case failure instead of rejecting the whole experiment. The lifecycle was instantiated before the case span and outside the try that turns a case error into a `ReportCaseFailure`, so one throwing constructor made `Dataset.evaluate` reject and every completed case's results were lost.
- e4a42d5: Send a non-finite numeric attribute as a string. `NaN`, `Infinity` and `-Infinity` were passed through as OTLP doubles, and since JSON has no spelling for them they serialized to `null`, so the value was lost. They are now sent the way the message template already renders them, matching the Python SDK's `prepare_otlp_attribute`.
- 0458fd2: Reject a non-positive or fractional `maxConcurrency` on `OnlineEvaluator`. A limit of `0` built a semaphore with no permits, so the evaluator never ran, every attempt was reported as hitting the concurrency limit, and the sink still received a payload with no results. `Dataset.evaluate` already rejects the same value.
- 248aeb5: Look up evaluator names as own properties of a plain-object registry in `decodeEvaluator` and `decodeReportEvaluator`. A name read from a dataset file previously resolved through the prototype chain, so `constructor` returned `Object` and was constructed into something that is not an evaluator, while `toString` failed with `Cls is not a constructor` instead of the unknown-name error.
- f7da71a: Forward `forceFlush` and `shutdown` from `TailSamplingProcessor` to its deferred processor. The processor owns that instance, so nothing else flushes or shuts it down, and it was left running at shutdown.
- 4fc005e: Keep a task-run attribute or metric whose name is an `Object.prototype` member. Metric names are sliced off span attribute keys in `extractMetrics`, so a provider's usage payload chooses them. A name of `__proto__` was dropped entirely, and one like `toString` read the inherited function back, turning the metric into a string and reporting a non-numeric mean in the averages block.
- 5c5d15d: Warn when a Logfire token names a region this version does not recognise. The region was silently ignored and the US endpoint used, so a token minted for a newer region shipped its data to the wrong place with no signal. Tokens with a known region, tokens minted before regions existed, and values that are not Logfire tokens are unaffected.

## 0.22.4

### Patch Changes

- 2226a59: Count a score, metric or label named `__proto__`, and a label value of `__proto__`, in report averages. Those names come from evaluator output and were assigned into plain objects, so the inherited `__proto__` setter swallowed them: the bucket disappeared and the remaining label values were renormalised as if it had never existed. The aggregation code now tallies through a shared `Map`-backed accumulator, so every key is stored as an own property.

## 0.22.3

### Patch Changes

- 8f6c307: Generate a dataset JSON Schema that matches the evaluator forms the loader accepts. The schema only described `{Name: {kwargs}}`, so the short form `{Equals: 1}` that `Dataset.toText`/`toObject` writes failed validation in an editor, while a bare `Equals` validated even though constructing it with no arguments throws.
- 8e2d6b3: Round-trip the `EqualsExpected` evaluation name and let `Dataset.jsonSchema()` receive `primaryArgKeys`. `{EqualsExpected: 'x'}` decoded through the positional path and silently dropped the name (Python's dataclass accepts it positionally), and the instance schema API could not express the primary-arg option that `fromObject` already honours.
- 00c584f: Keep online-evaluation sinks running when OTel emission fails for one evaluator. Emission ran unguarded before the sinks, so an evaluator whose spec could not be JSON-serialized threw out of the whole dispatch: the other evaluators' results never reached the sink, and the configured `onError` was never called because the dispatch promise is discarded.
- 396b738: Report a failing online-evaluation sink through the `onError` configured on each evaluator. Evaluators that share a sink are batched into one submit call, and the batch resolved a single handler from the first evaluator, so a handler set on any other evaluator in the batch never fired. The same resolution applies on the default-sink path, where a per-evaluator handler was skipped in favour of the config-level one.
- bf2df6d: Keep `TailSamplingProcessor` trace state until the root has ended and every started span has ended, so a span still running when the root closes is no longer exported unconditionally through the unbuffered path. This is a deliberate divergence from the Python SDK, which pops the buffer at root end and passes late spans through, bounding memory by accepting that behaviour; the upstream side is tracked in pydantic/logfire#2273. Two consequences of the longer lifetime: a late span in a sampled trace now reaches the deferred processor rather than only the wrapped one, and a late span can still flip a trace to sampled after its root ended below a duration threshold, replaying the whole trace. Retention past root end is capped at 1000 traces, after which the oldest degrades to the previous passthrough behaviour rather than pinning memory.
- a8d2736: Match OTel's exclusive TraceIdRatioBasedSampler bound in `checkTraceIdRatio`. An accumulation equal to `floor(rate * 0xffffffff)` was sampled; the OTel JS sampler's comparison is `<`, so the 0.5 threshold ID `7fffffff` followed by 24 zeros is now dropped.

## 0.22.2

### Patch Changes

- b334f97: Stop dropping a baggage entry whose key names an inherited object member. `applyBaggage` tested for a conflict with `in`, so a `baggage` header carrying `toString` or `constructor` had that entry silently left off the emitted `gen_ai.evaluation.result` event.
- 4ced7fe: Reject an option value that is really the next flag in every CLI command. `read-tokens` already refused it, but the global options, `whoami`, `projects` and `clean` each had their own copy of the check without that guard, so `logfire clean --data-dir --logs` took `--logs` as the directory name and silently dropped the flag. The four copies are gone; there is one shared helper.
- df17ff9: Keep an own `__proto__` key when normalizing values for `pushEvaluationDataset`. Assigning into a plain object invoked the `__proto__` setter instead of creating a property, so a JSON-parsed case value carrying that key had it silently dropped from the pushed dataset.
- 3d5c543: Compare the contents of Dates, RegExps, Sets and Maps in the `Equals` and `EqualsExpected` evaluators. `deepEqual` only compared own enumerable keys, and those types keep their contents in internal slots, so any two of them matched each other and a wrong `Date` passed as equal to the expected one.
- 320d760: Omit `gen_ai.evaluation.explanation` on an evaluator failure that carries no message, instead of emitting an empty string. pydantic-evals leaves the attribute off in that case, so a failure from `throw new Error()` no longer records an explanation that is not one.
- 8ee48bd: Identify the V8 stack header by matching the error's own name and message, so a message containing a frame-shaped `x@y:1:2` no longer leaks into the exception fingerprint as a fake frame.
- c07dbea: Keep the top stack frame when fingerprinting an error in Firefox or Safari. Frame parsing dropped the first line of `error.stack` to skip V8's `Error: message` header, but those engines have no header line, so the frame that identifies the error was discarded and two unrelated errors sharing the frame below it received the same `logfire.exception.fingerprint`.
- ba8fe33: Read `LOGFIRE_SEND_TO_LOGFIRE=0` and `f` as disabled instead of falling through to string truthiness, matching the boolean spellings the Python SDK accepts.
- 9c6538e: Match structured attributes in span queries. `hasAttributes` compared the span attribute with `===`, so a query for an object or an array never matched: OTel carries an object as the JSON string `serializeAttributes` wrote, and an array as a real array, and neither is `===` a fresh query value. `HasMatchingSpan` and `SpanTree.any`/`find`/`first` now compare structurally and decode a JSON string attribute first, the way pydantic-evals does.
- 83cf913: Stop reporting item fields inside an `each` or `with` block as missing template inputs. `variablesValidate` collected bare paths from a block body and checked them against the root `templateInputsSchema`, so `{{#each items}}{{name}}{{/each}}` was flagged for `name` even though the template renders correctly.
- eca8805: Record the exception on the span when a zone.js-style promise returned from a `span()` callback rejects. Native promise rejections already recorded the error and set the span status to `ERROR`, but the zone.js branch only ended the span, so in Angular applications a failing span looked successful and carried no exception.
- cd89805: Record the failure on the span when a zone.js-style thenable's `then` throws before any settlement handler runs, instead of ending the span with an OK status.

## 0.22.1

### Patch Changes

- 6a44751: Report an evaluator failure when a case evaluator returns `NaN` or `Infinity` instead of recording it as a score. A single non-finite score made the mean for that key `NaN` across the whole experiment, and pydantic-evals rejects these values outright.

## 0.22.0

### Minor Changes

- 4962803: Add `logfire projects status` to show what telemetry has actually reached the linked project, one row per service. It reads a read token saved by the new `logfire read-tokens create --save`, which stores the token in `.logfire/read_token.json` instead of printing it, so verifying your own setup never puts a token in a terminal, a CI log, or an agent's transcript.

## 0.21.10

### Patch Changes

- d55df7a: Stop `Contains` leaving a lone surrogate in a truncated failure reason. The reason string was cut on UTF-16 code units at both ends, so an astral character straddling either boundary lost half of itself, and the resulting reason is not valid UTF-8 once the evaluation result is serialized.
- dcdd0a8: List each evaluator once in the dataset JSON schema. An evaluator that was both registered and passed through `customEvaluators` produced two identical `oneOf` branches, and `oneOf` requires exactly one match, so a dataset file naming that evaluator failed to validate against its own schema.
- 3a1be2e: Treat a null `expected_output` as missing in `EqualsExpected`. A dataset case written with `expected_output: null` produced a failing assertion instead of no assertion, which is what pydantic-evals records and what #219 already settled for the confusion matrix.
- b2d6e2e: Stop recording zero-valued eval metrics that pydantic-evals omits. Span-tree metric extraction now goes through the same increment path as `incrementEvalMetric`, so a provider reporting `gen_ai.usage.cached_tokens: 0` no longer invents a `cached_tokens: 0` metric on the case.
- f3d3427: Stop `instrument` with `recordReturn` rethrowing when the returned value has a throwing `then` getter. Detecting a thenable reads `then`, which runs caller code, so a successful call could surface to the caller as a thrown error and be recorded on the span as a failure. The probe now treats a throwing getter as not thenable.
- 5bfe645: Stop `renderReport` leaving a lone surrogate in a truncated cell. Inputs and outputs were cut on UTF-16 code units at 30, so an astral character straddling that boundary kept only its high half, and the returned report string is no longer valid UTF-8.
- c188c07: Encode an evaluator whose only argument is a list in the long form. `new Equals({ value: [1, 2] })` previously serialized to the short form `{Equals: [1, 2]}`, which reads back as two positional arguments and rebuilt the evaluator with the wrong ones. It now serializes to `{Equals: {value: [1, 2]}}`. Existing files that already contain the short form are unaffected by this change and still decode as positional arguments.
- 487eaa8: Stop `truncateString` splitting a surrogate pair. Truncation cut on UTF-16 code units, so a message value or baggage value long enough to be truncated with an astral character straddling the boundary kept only the high half, leaving a lone surrogate that is not valid UTF-8 once the attribute is serialized. The whole character is dropped instead.

## 0.21.9

### Patch Changes

- 4e0af13: Run the `logfire` CLI when the bin is invoked through a symlink. The entrypoint check compared `import.meta.url` against `process.argv[1]` verbatim, but Node resolves the module URL to the real path while leaving `argv[1]` as the literal invocation path. Any symlink between the two made the check fail, so the command exited 0 without printing anything and without running. `argv[1]` is now resolved before the comparison.

  This affected every install whose invocation path crossed a symlink: `npm install` and Yarn, where the bin itself is a symlink; pnpm with `node-linker=hoisted`; and pnpm workspace links, where the shim points through a symlinked package directory. Only pnpm's default isolated layout and `pnpm add -g` escaped, because their shims target the physical path.

- 4e0af13: Report the correct package version at runtime. `PACKAGE_VERSION` was read from the ambient `npm_package_version` environment variable at build time, which resolves to whichever `package.json` the build was started from. Releases run `pnpm run build` from the repository root, so published artifacts were stamped with the private root version `1.0.0` instead of their own: `logfire@0.21.8` reported `Running Logfire 1.0.0` from `logfire --version` and `logfire info`, and sent `logfire-js/1.0.0` as its CLI user agent. `@pydantic/logfire-browser` reported the same wrong value as the `telemetry.sdk.version` resource attribute on every browser span.

  Each package now reads the version from its own `package.json`, matching what `@pydantic/logfire-node`, `@pydantic/logfire-cf-workers`, and `@pydantic/otel-cf-workers` already did.

## 0.21.8

### Patch Changes

- d6631a8: Keep every entry of an evaluator result map that happens to contain a `value` key. A map such as `{ value: 0.8, confidence: 0.9 }` was read as a single `EvaluationReason`, so it produced one result named after the evaluator and the sibling keys were dropped without warning. A result map and an `EvaluationReason` are now told apart by shape rather than by key names alone: a lone `EvaluationReason` must carry only `value` and `reason`, with a scalar `value` and a string or absent `reason`. Key names by themselves were not enough, because `{ value: 0.8, reason: 0.9 }` is a legal map of scores.
- 099f79b: Honour `LOGFIRE_SEND_TO_LOGFIRE=false`. The environment variable arrives as a string and was passed to `Boolean()`, and `Boolean('false')` is `true`, so the documented way to turn sending off left it on. Setting `sendToLogfire: false` in code was unaffected. `true`, `false` and `if-token-present` are now normalized once and matched explicitly, case-insensitively and trimmed, so a differently cased sentinel no longer falls through to truthiness either.
- 49752da: Stop a pending SSE reconnect backoff from holding a Node process open. The remote variable provider unrefs its polling and debounce timers, but the reconnect backoff used a plain `setTimeout`. That backoff doubles up to a minute while the stream is unreachable, so after `shutdown()` the process could stay alive until it elapsed.

## 0.21.7

### Patch Changes

- 4d4eb0a: Expand references in a referenced variable's value when they follow an even backslash run. The fast-path guard in `expandReferenceSerializedValue` tested the JSON-encoded text with a single-character lookbehind, so any `@{ref}@` preceded by a literal backslash was treated as escaped. A value such as `\\@{inner}@` therefore skipped composition entirely and `inner` was left unexpanded and absent from `composedFrom`, even though the same string expands when it appears at the top level.
- b9783a0: Treat a null `expected_output` as missing in `ConfusionMatrixEvaluator` instead of as a class named `"null"`. A case with no expected output added a phantom row and column to the matrix, while a case with a null `output` was dropped, so the same absent value was counted on one axis and ignored on the other.
- 7c294b8: Report an invalid `Date` in a pushed evaluation dataset as a `DatasetConfigurationError` instead of a bare `RangeError`. `normalizeHostedJsonValue` called `toISOString()` on any `Date`, which throws `RangeError: Invalid time value` for an unparseable one, losing the field, case and path that every other unsupported value reports and bypassing the `serializeValue` hook that can convert it.
- 89a8eba: Stop a throwing `progress` callback from discarding an entire `Dataset.evaluate()` run. The callback ran unguarded inside the `Promise.all` over cases, so one throw rejected `evaluate()` and lost the results of every case that had already finished, along with the report evaluators, analyses, averages and the experiment span's closing attributes. An async callback was worse: its rejection escaped as an unhandled rejection, which terminates the process under Node's default. Progress reporting is now best effort for both, and logs the failure instead.
- a6ee773: Report `PrecisionRecallEvaluator` as not computable when every case shares one class. With only positive cases it returned an AUC of 1, and with only negative cases an AUC of 0, so a dataset that carries no signal read as a perfect or a worthless model. `ROCAUCEvaluator` and `KolmogorovSmirnovEvaluator` already return `NaN` and no curve for the same input.

## 0.21.6

### Patch Changes

- 82eae91: Match Python's `format(value, 'g')` when rendering numeric evaluation values in the `gen_ai.evaluation.result` log body. Values between 1e-6 and 1e-4 now use scientific notation as Python does instead of long fixed-point decimals, a value whose sixth significant digit rounds away no longer emits a stray trailing decimal point (for example `-10515.` for `-10515.04`), and rounding now runs on the binary double with half-to-even ties, so `1 / 512` renders as `0.00195312`, `0.1234555` as `0.123455`, and `Number.MIN_VALUE` as `4.94066e-324`.

## 0.21.5

### Patch Changes

- 33182ce: Match CPython's `repr()` when rendering string evaluation values in the `gen_ai.evaluation.result` log body. Values containing an apostrophe but no double quote now switch to double quotes instead of escaping the apostrophe, and control characters such as newlines and tabs are escaped rather than emitted literally, which previously broke the single-line body across multiple lines.

## 0.21.4

### Patch Changes

- 44cd981: Internal reliability improvements to `LogfireRemoteVariableProvider`:

  - SSE reconnects now immediately fetch fresh config to recover changes missed while the stream was down (first connection is unaffected).
  - Backoff is only reset by SSE-framed lines (comments or named fields), not by arbitrary bytes, preventing a permanent 1 req/s reconnect loop against misbehaving proxies that return short HTTP error bodies.
  - Polling interval uses ±10% uniform jitter to spread load across instances; the freshness guard is adjusted to `0.9 × interval` so jitter-early polls are not silently dropped.
  - Variable fetches use `If-None-Match` / `304 Not Modified` when the server sends an `ETag`, skipping body parsing and config replacement on unchanged responses while still advancing the freshness timestamp.
  - A single 2s debounced follow-up `refresh` is scheduled after each SSE variable event to coalesce bursts and survive short platform cache lag.

## 0.21.3

### Patch Changes

- d2d6461: Fix tail sampling duration for span end events. `TailSamplingSpanInfo.duration` was computed from the span's start time even when the span was ending, so a trace whose slowness happened inside the ending span (for example a root span with no later children) never crossed `durationThreshold` and was dropped. End events now use the span's end time, matching Python Logfire's behavior.

## 0.21.2

### Patch Changes

- 3a9687b: `logfire` now requires `js-yaml >=4.3.0` so consumers resolve the patched YAML merge-key handling.

  `@pydantic/logfire-node` now requires `@opentelemetry/sdk-node >=0.220.0 <0.300.0` so consumers resolve the patched Jaeger propagation dependency while retaining the existing SDK upper bound.

## 0.21.1

### Patch Changes

- f0a67f1: Upgrade the internal dataset validation dependency to Zod 4.

## 0.21.0

### Minor Changes

- 38fb2d4: Expose OpenTelemetry `SpanKind` in the manual span APIs. `span()`, `startSpan()`, `startPendingSpan()`, and `instrument()` accept an optional `kind` that is forwarded to the tracer, and pending span placeholders keep the kind of their real span. Omitting `kind` continues to produce `INTERNAL` spans.

### Patch Changes

- ecdfcf1: Fix nested field access in message templates. `{a.b}` previously resolved every path segment against the top-level attribute record, so it either fell back to the raw template or silently rendered an unrelated top-level attribute that shared the trailing segment name. Nested paths now walk into the attribute value, matching Python Logfire, and literal dotted attribute keys like `http.method` keep their existing precedence. Field lookups now use `Object.hasOwn`, so prototype members like `{user.toString}` no longer resolve. Index-style bracket syntax such as `{a[0]}` was never supported; when no literal attribute key matches, it previously rendered the string `undefined` and now warns and falls back to the raw template. An attribute whose literal key contains brackets (e.g. `'a[0]': value`) keeps resolving, as it did before.

## 0.20.1

### Patch Changes

- 22bd8ec: Add npm bugs metadata for the Logfire package.
- 22bd8ec: Include `Error.cause` chains in recorded exception stacktraces and as structured `exception.cause` attributes.
- ed748fb: Update OpenTelemetry dependency floors to 2.8.0 / 0.219.0 across published packages.

## 0.20.0

### Minor Changes

- 0c0045c: Add managed variable composition and template rendering to `logfire/vars`.

  Variables can now reference other variables with `@{name}@`, expose composition metadata on resolved values, render `{{}}` placeholders through `ResolvedVariable.render()`, and use the new `defineTemplateVar()` / `templateVar` API for compose-and-render prompt/config values. Variable configs also support `template_inputs_schema`, `templateMismatchPolicy`, structured validation diagnostics, strict/non-strict push blocking results, context override composition, and Python-parity fallback behavior for provider values and code defaults. The `logfire/vars/reference-syntax` subpath exposes the browser-safe composition reference parser for UI hints and editor integrations.

## 0.19.0

### Minor Changes

- f4ea331: Add a Node-only `npx logfire` CLI for authentication, project selection/creation, read-token creation, local credential cleanup, `whoami`, and runtime info. The CLI writes Python-compatible global auth tokens and local `.logfire/logfire_credentials.json` project credentials.

  `@pydantic/logfire-node` now reads local project credentials when no explicit token and no `LOGFIRE_TOKEN` are configured, while browser and worker packages remain credential-file free.

## 0.18.0

### Minor Changes

- b0661cd: Add a hosted datasets API client for managing Logfire datasets and cases from trusted JavaScript runtimes.

  The core client is available from `logfire/datasets` with explicit API-key configuration. Node.js applications can use `@pydantic/logfire-node/datasets` for a helper that reads `LOGFIRE_API_KEY` and `LOGFIRE_BASE_URL`. The evaluation dataset bridge is covered by the companion hosted evaluation datasets changeset.

- b0661cd: Add high-level hosted evaluation dataset helpers for pushing local eval datasets to Logfire and fetching hosted datasets back into executable local `Dataset` instances.

## 0.17.0

### Minor Changes

- 45c545d: Add opt-in baggage projection for Logfire JS manual span attributes.
- 45c545d: Add a core `instrument(fn, options?)` wrapper for manual function spans.
- 45c545d: Add richer bounded JSON schema metadata for serialized object and array attributes, with `jsonSchema` modes for rich, legacy broad, or disabled schema metadata.
- 45c545d: Add configurable minimum-level filtering for manual Logfire telemetry.
- 45c545d: Add `reportError()` options for tags and parent spans, and allow reporting unknown caught values.
- 45c545d: Add scoped manual API clients with `withTags()` and `withSettings()` for reusable tags and default levels.

## 0.16.0

### Minor Changes

- db97858: Add a shared `PendingSpanProcessor` and enable Node to emit pending spans for non-tail-sampled Logfire spans.

### Patch Changes

- db97858: Enable pending spans for tail-sampled Node traces without exporting pending placeholders for dropped traces.
- db97858: Add a shared `startPendingSpan()` helper for explicit pending placeholders without enabling automatic Browser pending spans.

## 0.15.2

### Patch Changes

- 585db46: Broaden OpenTelemetry 0.x catalog ranges so consumers can resolve patched OTel minors between Logfire releases.

## 0.15.1

### Patch Changes

- 0a41b45: Update OpenTelemetry peer dependency ranges to the latest JS releases, including the patched Node SDK and auto-instrumentation versions for GHSA-q7rr-3cgh-j5r3.

## 0.15.0

### Minor Changes

- 08ecf7f: Add managed variables support through the `logfire/vars` subpath, including local and remote providers, async variable resolution, targeting contexts, overrides, config validation, and push/pull helpers. Node configuration now supports `apiKey`, `LOGFIRE_API_KEY`, and managed variable provider configuration.

## 0.14.0

### Minor Changes

- b6e76c2: Add evals support — offline + online evaluations.

  A new `logfire/evals` subpath exports `Dataset`, `Case`, `Evaluator`, built-in evaluators (`Equals`, `EqualsExpected`, `Contains`, `IsInstance`, `MaxDuration`, `HasMatchingSpan`, `LLMJudge`), report-level evaluators (`ConfusionMatrixEvaluator`, `PrecisionRecallEvaluator`, `ROCAUCEvaluator`, `KolmogorovSmirnovEvaluator`), and `withOnlineEvaluation` for runtime monitoring.

  Emitted OTel spans, log events, and report analyses are wire-compatible with the Python `pydantic-evals` package, so experiments, cases, report-level charts, and live evaluations show up automatically in the Logfire web UI without any additional configuration. Datasets serialize to / deserialize from the same YAML and JSON format Python uses (`Dataset.toFile` / `Dataset.fromFile`, `Dataset.jsonSchema()`), with filesystem helpers supported in Node, Bun, and Deno.

  `logfire.configure()` now auto-installs the evals span-tree processor; users on a custom `TracerProvider` can install it manually with `getEvalsSpanProcessor()` from `logfire/evals`.

## 0.13.2

### Patch Changes

- 51f8ad5: Upgrade the published OpenTelemetry dependency ranges to patched versions and move
  the Cloudflare workers integration to `@pydantic/otel-cf-workers@1.0.0-rc.55`.

## 0.13.1

### Patch Changes

- 894cf8e: Record exceptions on spans when callbacks throw or reject

  `span()` now automatically records exception details (event, ERROR status, log level, fingerprint) when the callback throws synchronously or the returned promise rejects, matching the Python SDK's behavior.

## 0.13.0

### Minor Changes

- 1b4d704: Add trace sampling support (head + tail)

  Implements a two-layer sampling system matching the Python SDK:

  - Head sampling: probabilistic sampling at trace creation via `ParentBasedSampler`
  - Tail sampling: callback-based sampling with span buffering via `TailSamplingProcessor`
  - `SamplingOptions` type, `SpanLevel` class, `checkTraceIdRatio`, and `levelOrDuration` factory in `logfire-api`
  - `LOGFIRE_TRACE_SAMPLE_RATE` env var support in `logfire-node`

## 0.12.0

### Minor Changes

- 56f5bbb: Add `errorFingerprinting` configuration option to control error fingerprint computation

  Error fingerprinting enables grouping similar errors in the Logfire backend. However, minified browser code produces unstable fingerprints because function names are mangled, causing the same logical error to generate different fingerprints across deployments.

  - Added `errorFingerprinting` option to `LogfireApiConfigOptions`
  - Browser SDK now defaults to `errorFingerprinting: false`
  - Node SDK keeps the default `errorFingerprinting: true`
  - Users can override the default in either SDK via the `configure()` options

## 0.11.1

### Patch Changes

- 9f03df2: Fix phantom dependencies

## 0.11.0

### Minor Changes

- 28eb056: BREAKING CHANGE: Package renamed from `@pydantic/logfire-api` to `logfire`.

  This change makes the core API package easier to use with a simpler, unscoped name.

  **Migration Guide**:

  - Update package.json: Change `"@pydantic/logfire-api"` to `"logfire"`
  - Update imports: Change `from '@pydantic/logfire-api'` to `from 'logfire'`
  - Run `npm install` to update lockfiles

  The package functionality remains identical. This is purely a naming change.

  **Why this change?**
  The core API package is used across all runtimes (Node, browser, Cloudflare Workers) and deserves the simpler package name. The Node.js-specific SDK with auto-instrumentation is now `@pydantic/logfire-node`.

## 0.9.0

### Minor Changes

- 03df4fb: Add default export to packages. Using the default import is equivalent to the star import.

## 0.8.2

### Patch Changes

- 8c57b16: Do not format span_name

## 0.8.1

### Patch Changes

- 4c22f71: Externalize the context manager, to avoid zone.js patching

## 0.8.0

### Minor Changes

- f29a18b: Support Zone.js promises

## 0.7.0

### Minor Changes

- 2f2f859: Improve nested span API
  - Add convenient 2 argument overload for `span`.
  - Support `parentSpan` option to nest spans manually.

## 0.6.1

### Patch Changes

- 421b666: Fix async parent span timing

## 0.6.0

### Minor Changes

- 71f46db: Auto-close spans opened with logfire.span

## 0.5.0

### Minor Changes

- 478e045: Experimental browser support

## 0.4.2

### Patch Changes

- fac89ec: logfire.reportError - documentation and setting correct span type
- fac89ec: Document and slightly enhance the `reportError` function.

## 0.4.1

### Patch Changes

- cd2ac40: Fix attribute serialization

## 0.4.0

### Minor Changes

- dc0a537: Support for EU tokens. Support span message formatting.

## 0.3.0

### Minor Changes

- 6fa1410: API updates, fixes for span kind

## 0.2.1

### Patch Changes

- 838ba5d: Fix packages publish settings.

## 0.2.0

### Minor Changes

- 0f0ce8f: Initial release.
