# @pydantic/otel-cf-workers

## 2.3.2

### Patch Changes

- 35d7c9a: The instrumentation uses less memory and time when spans end faster than they can be exported.
  
  - Finished spans of one trace are limited to about 32 MB, which is about 30,000 small spans, and spans that wait for a request in flight to about 32 MB in addition to the limit of 10,000 spans. In a Durable Object, about 5,000 calls with one span each can wait, instead of 10,000. Spans with errors are kept before others, and a warning in the console says once that spans were dropped.
  - Calls of a Durable Object share a `waitUntil()` for their export, instead of one each that stays pending until the endpoint answers. This does not cover a configuration function that creates a custom exporter or span processor for each call.
  - Overlapping invocations share `forceFlush()` calls of every span processor, not only of a `SimpleSpanProcessor`. After a processor did not finish in 30 seconds, later invocations wait at most 5 seconds for it, except one every 30 seconds, until it finishes again. Exports through such a processor that take longer can be cut off by the runtime.
  - The attribute for a `cf` property of an outgoing request keeps the name that the application uses if the conversion to snake case would split a sensitive word, for example `cf.APIkey` instead of `cf.ap_ikey`. Scrubbing recognizes such names.
  - Memory no longer grows with each request in a Worker that has bindings.
  - Spans that end in `waitUntil()` no longer slow each other down while many exports wait.

## 2.3.1

### Patch Changes

- 86eadab: Keep more of the Workers runtime's behavior in instrumented code:
  
  - `fetch`, `scheduled`, `queue` and `email` handlers are called with the exported object as `this`, so a handler can be an instance of a class with private fields. `bind()` on an instrumented handler sets its `this`.
  - An application can replace `ctx.waitUntil`, also in a Durable Object. The export of the spans uses the runtime's own `waitUntil`.
  - `ctx.storage` of a Durable Object, its methods, `sql` and `kv` are the same objects on every read.
  - When a head sampler, tail sampler or span processor throws, the request and the code that starts or ends a span continue. The first failure of each kind is written to the console. A span whose head sampler throws counts as not head sampled, so the tail sampler decides whether its trace is exported. A trace whose tail sampler throws is not exported.
- 86eadab: **Check your code if a handler, work in `ctx.waitUntil()` or a Durable Object calls `forceFlush()` of a custom span processor that buffers spans and changes or redacts them there with setters such as `setAttribute()`.** Those changes are now ignored, so the original values are exported, unless you run the call with tracing suppressed: `context.with(suppressTracing(context.active()), () => processor.forceFlush())`. The README has the complete example. Flushes that the SDK starts itself, and direct changes to `span.attributes`, work as before.
  
  Change which spans and values Cloudflare Workers export:
  
  - A span ignores changes that the code of a request makes with its setters after it has ended, and writes one warning per isolate to the console. The events of messages that a queue handler acknowledges or retries after it has returned are not recorded either. Span processors, tail samplers, post-processors and exporters can still change it.
  - When invocations share a `BatchTraceSpanProcessor`, a span whose parent belongs to another invocation is exported with the invocation whose context it was started in. The processor releases the spans of invocations that the runtime stopped.
  - URLs in the text of exceptions and status messages are recorded without the user name and password, as in `url.full`. A password with an unescaped `/`, `?`, `#` or space is not recognized.
  - In spans for Durable Object storage and KV operations, arrays and objects that are nested in a list of keys are recorded as `[array]` and `[object]`.
  - Span processors run with tracing suppressed in `onStart` too, as in `onEnd`, so calls that they make there create no spans.

## 2.3.0

### Minor Changes

- 21b3b4e: Make email header capture opt-in for Cloudflare Workers, as it already is for request and response headers. Email handler spans no longer record every message header as `email.header.<name>`. To keep the headers you use, select them with the new `handlers.email.captureHeaders` option, for example `['subject']`, or set it to `true` for all headers. The recipient and the `Message-Id` are still recorded.
- 21b3b4e: Send Cloudflare Workers spans in fewer, smaller requests:
  
  - Traces that complete while an upload is in flight are sent together in the next one. Logs written in `ctx.waitUntil()` and calls to one Durable Object no longer make one request each.
  - A large trace is split into requests of at most 512 spans and about 4 MB.
  - When more than 10,000 spans wait for an upload, new traces are dropped with a warning once per isolate.
  
  The export no longer starts a timer in Durable Objects, which could stall an object that waits on its own timer in `blockConcurrencyWhile()`. In a Worker handler, the end of an invocation no longer waits for uploads that another invocation started, and it waits at most 30 seconds for a custom span processor to flush.
  
  Requests that an exporter or span processor makes while exporting are no longer traced, which could make a `fetch`-based exporter export its own requests without end.
- 21b3b4e: Run `additionalSpanProcessors` before the export for every span. The last span of a trace was exported before they received it, so edits made in `onEnd` were missing from it. With `@pydantic/logfire-cf-workers`, these processors now receive that span before scrubbing, like every other span and as documented.
  
  The name of a `fetch` handler span now follows its `url.path` attribute when a post-processor or span processor changes it, and a name set with `updateName()` in the handler is kept.

### Patch Changes

- 21b3b4e: Apply Cloudflare Workers configuration as written:
  
  - Calling `instrument()` again with the same handler object returns a new handler and leaves the configuration of the first one in place. Use the returned handler.
  - Options that a configuration class defines as methods or getters are applied.
  - `propagation.extract()` and `propagation.inject()` report an error from the propagator to the OpenTelemetry diagnostic logger instead of throwing it.
  - Acronyms in names of outgoing `cf` properties are kept as one word: `userJWT` is recorded as `cf.user_jwt` instead of `cf.user_j_w_t`.
  - The warning about a span started outside an instrumented handler no longer contains the span name.
- 21b3b4e: Do not follow redirects when exporting from Cloudflare Workers. The exporters report a redirect as a failed export, so set `LOGFIRE_BASE_URL`, `baseUrl`, or the exporter `url` to the final URL of the endpoint. The console exporter of `@pydantic/logfire-cf-workers` no longer prints the trace state of a span, its parent, and its links.
- 21b3b4e: Keep the behavior of the Cloudflare runtime in instrumented code:
  
  - Instrumented bindings, D1 statements, and Durable Objects can be converted to a string again, and members inherited from `Object.prototype` are no longer traced or callable as Durable Object methods.
  - `fetch` keeps the `encodeResponseBody` option.
  - Storage, KV, D1, and Analytics Engine calls no longer fail when the SDK cannot describe their arguments, such as `storage.put()` with a `null` key or `kv.get()` with `null` options.
  - `instrumentDO()` keeps a `ctx` or `env` that the class replaced with its own value. Bindings read from such an `env` are not traced.

## 2.2.0

### Minor Changes

- 9fa3f69: Support Durable Object classes that extend `DurableObject` from `cloudflare:workers` in `instrumentDO()`. These classes previously failed to construct. RPC methods and WebSocket handlers now run with the Logfire configuration active and get their own spans, so `logfire.info()` inside them no longer throws `Config is undefined`. Spans started outside any instrumented handler, such as in a Durable Object class that is not wrapped with `instrumentDO()`, are now dropped with a one-time warning instead of throwing.
  
  Stubs from `getByName()` on an instrumented Durable Object binding now propagate trace context like stubs from `get()`. Instrumented stubs stay the runtime's own objects with only `fetch` replaced, so reading an RPC property such as `await stub.value` returns the value instead of a function.
  
  In `@pydantic/otel-cf-workers`, the class returned by `instrumentDO()` now has the instance type `DurableObject | Rpc.DurableObjectBranded`, so classes without `fetch` are accepted. TypeScript code that calls `fetch()` on an instance of the returned class needs a cast to `DurableObject`.

## 2.1.7

### Patch Changes

- d7a4f7f: Preserve synchronous return values and exceptions from Durable Object storage methods such as `transactionSync`, while retaining span completion and error recording for asynchronous methods.

## 2.1.6

### Patch Changes

- bbc4362: Stop `parseConfig` from mutating the supplied trace config. Reusing one config object across requests with a different exporter each time now exports each request to its own exporter instead of the first request's.

## 2.1.5

### Patch Changes

- b85bf8c: Fix fresh installs failing with `ERESOLVE` since the OpenTelemetry JS 3.0 release. The OpenTelemetry dependency ranges now stop before `@opentelemetry/api` 1.10, `@opentelemetry/auto-instrumentations-node` 0.82, `@opentelemetry/auto-instrumentations-web` 0.69 and `@opentelemetry/instrumentation-user-interaction` 0.68, which require the 3.0 line. A new install resolves to the 1.9 / 2.x / 0.2xx line again. Support for OpenTelemetry JS 3.0 will follow in a later release.

## 2.1.4

### Patch Changes

- 07cf8b6: Send each Cloudflare Worker request's spans to the exporter, resource, and propagator from that request's resolved config. Before, the first request in an isolate fixed these for all later requests. A `ResolveConfigFn` that picked a destination or service name per request or trigger could then send one tenant's telemetry to another tenant's collector. `@pydantic/logfire-cf-workers` reads its config only from `env`, so it was not affected in practice. It now also copies `additionalSpanProcessors` instead of appending the console exporter to the caller's array on every request.

## 2.1.3

### Patch Changes

- a68833f: Keep a span attribute named like an `Object.prototype` member. The Workers span stored attributes by plain assignment, so `setAttribute('__proto__', …)` silently dropped a primitive value and replaced the attribute record's prototype for an array value; the Logfire post-processor then lost the same key again through `Object.assign`. Both now write own properties.

## 2.1.2

### Patch Changes

- 7a364ea: Set the span status to `ERROR` when an email handler throws. The handler recorded the exception on its span but left the status `UNSET`, so a failed email invocation did not read as failed and was missed by error filters, unlike the fetch, alarm, and Durable Object handlers which already set it.
- 36c3b9e: Set the span status to `ERROR` when a queue consumer handler throws. The handler recorded the exception on its span but left the status `UNSET`, so a failed queue batch did not read as failed and was missed by error filters, unlike the fetch, alarm, and email handlers which already set it.
- d2930a6: End the queue producer span when a send rejects, and record the error on it. `instrumentQueueSend` and `instrumentQueueSendBatch` called `span.end()` only after the wrapped call resolved, so a failed `queue.send()` or `queue.sendBatch()` left the span unended and it was never exported, dropping the operation from the trace and hiding the failure. Both now record the exception, set the span status to `ERROR`, and end the span in a `finally` block, matching the queue consumer handler in the same file and the other Cloudflare instrumentations.

## 2.1.1

### Patch Changes

- 6b4a35a: End the Analytics Engine span when a write rejects, and record the error on it. `instrumentAnalyticsEngineDataset` called `span.end()` only on the success path, so a failed `writeDataPoint` left the span unended and it was never exported, losing the operation from the trace and leaving the failure invisible. It now records the exception, sets the span status to `ERROR`, and ends the span in a `finally` block, matching the other Cloudflare instrumentations.

## 2.1.0

### Minor Changes

- 13b5ee7: Send a `logfire-js/<version>` User-Agent when exporting traces, logs, and metrics. The Cloudflare Workers OTLP exporter now sends a default `otel-cf-workers/<version>` identifier and accepts a `userAgent` option that is prepended to it.

## 2.0.0

### Major Changes

- 2b94d89: Stop capturing all Cloudflare Worker request and response headers by default.
  Header span attributes now require explicit opt-in through
  `captureHeaders.request` and `captureHeaders.response`, using case-insensitive
  header name arrays, predicate functions, or `true` when full capture is
  intentionally required.

## 1.0.0

### Patch Changes

- 7378d2b: Move the Cloudflare Worker OpenTelemetry implementation into the monorepo and publish Cloudflare packages as stable ESM-only packages.

  `@pydantic/logfire-cf-workers` now depends on the workspace `@pydantic/otel-cf-workers` package and no longer publishes CommonJS exports or `.d.cts` declarations. `@pydantic/otel-cf-workers` is published from this repository with unified OpenTelemetry catalog dependencies and ESM-only package exports.

## 1.0.0-rc.56

### Patch Changes

- Update OpenTelemetry runtime dependencies to the latest compatible releases.

## 1.0.0-rc.55

### Minor Changes

- aa47737: Upgrade OpenTelemetry dependencies to current releases, move unstable semconv usage behind a local compatibility layer, and migrate emitted database telemetry from `db.system` to `db.system.name` while retaining `rpc.message.id`.

## 1.0.0-rc.54

### Patch Changes

- 08f7145: Support additional span processors while having the default exporter

## 1.0.0-rc.53

### Patch Changes

- 2678626: Make environment config work

## 1.0.0-rc.52

### Minor Changes

- 16a132a: Supports configuration of deployment environment

## 1.0.0-rc.51

### Patch Changes

- 5fcb341: Collect request/response headers in fetch instrumentation
- 879d8ae: Fix parent span propagation

## 1.0.0-rc.50

### Patch Changes

- a2eead3: Upgrade to latest opentelemetry
- a2eead3: Support id generator configuration
- a2eead3: Support scope configuration

## 1.0.0-rc.49

### Minor Changes

- 83fb993: Add support for email handlers
- 82a2ff8: add support for `email` handlers

  Example usage:

  ```ts
  export default {
    async email(message, env, ctx) {
      // this is running in a trace!
    },
  };
  ```

## 1.0.0-rc.48

### Minor Changes

- 150efef: Add initial support for D1 (experimental)

## 1.0.0-rc.47

### Minor Changes

- 0a41148: Complete overhaul of the build system thanks to @Cherry

### Patch Changes

- 1aa4d2c: fix: refactor to modern build tooling and resolve import issues
- d0dcc83: Fix importing issues. Fixes #162

## 1.0.0-rc.46

### Patch Changes

- 7834157: Include correct version number in the outputted telemetry
- 1969866: EXPERIMENTAL: implement withNextSpan(attrs: Attributes) that will includes those attributes in the next span that is created.
  This is useful for adding additional information to spans created by libraries such as when using `fetch` for example.

## 1.0.0-rc.45

### Patch Changes

- 8c9be82: Fix regression in OTLP json encoding (thx @gdaszuta)

## 1.0.0-rc.44

### Patch Changes

- bd0a46a: Upgrade dependencies and make @open-telemetry/api a peer-dependency to guard against different otel api implementations.

## 1.0.0-rc.41

### Patch Changes

- Fix config being undefined in some uninstrumented functions

## 1.0.0-rc.40

### Patch Changes

- 226d7d3: fix(#143): Inline ts-checked-fsm due to module issues

## 1.0.0-rc.39

### Minor Changes

- 52100b5: [Breaking] Rename durable object fetch, client fetch and service binding spans

### Patch Changes

- 360e3bd: fix: Avoid calling bind on instances of RpcProperty

  This PR inspects the unwrapped value, and if it's constructor is of RpcProperty, it handles binding by returning a different function that calls the RPC property as if it was bound.

  Thanks @JacobMarshallPP !

## 1.0.0-rc.38

### Patch Changes

- 0fdf245: Add back instrumentation of fetch in service bindings

## 1.0.0-rc.37

### Minor Changes

- 285d0c0: [Breaking] Rename some instrumented spans for consistency
- f10e4cd: Add option to disable auto-instrumentation of global fetch and cache API

## 1.0.0-rc.36

### Minor Changes

- 0bfd65c: Export unwrapped global fetch for various advanced use cases

### Patch Changes

- 39d448c: Correctly detect version metadata when tag is an empty string. Also, check for RPC bindings in all cases as `isVersionMetadata` was incorrectly picking up rpc bindings too when searching for version bindings.

## 1.0.0-rc.35

### Patch Changes

- dc8e389: fix: Rename version metadata attribute to match binding name

## 1.0.0-rc.34

### Patch Changes

- 051118f: Add version metadata to attributes if found

## 1.0.0-rc.33

### Patch Changes

- 660e4a7: Prevent incorrect detection of rpc bindings

## 1.0.0-rc.32

### Patch Changes

- 1390b74: fix: Revert import of packge.json breaking module resolution

## 1.0.0-rc.31

### Patch Changes

- 10376e2: fix: Remove publish script to prevent double publish

## 1.0.0-rc.30

### Minor Changes

- c53aafa: Add instrumentation for DO storage alarm methods and deleteAll

### Patch Changes

- d107ae8: Fix telemetry sdk attributes
- c53aafa: Fix DO storage instrumentation extra attributes
- c53aafa: Fix DO storage put when providing an object with multiple values
- 97aa141: Make ResolveConfigFn generic

## 1.0.0-rc.29

### Patch Changes

- 3a3d089: chore: Update @changesets/cli

## 1.0.0-rc.28

### Patch Changes

- ebf918c: chore: Remove pnpm cache in release action

## 1.0.0-rc.27

### Patch Changes

- b51bf4d: chore: Lock @opentelemetry/api at 1.6.x

## 1.0.0-rc.26

### Patch Changes

- a2b04cd: chore: Bump release version

## 1.0.0-rc.25

### Patch Changes

- 8c196ee: fix: Use extensions in all imports

  This fixes unit tests not working due to non-ESM imports.

## 1.0.0-rc.24

### Patch Changes

- 23363aa: fix: Set has_result to false when there is no value returned in kv.getWithMetadata()

## 1.0.0-rc.23

### Patch Changes

- 7a7a46e: chore: Update @cloudflare/workers-types

## 1.0.0-rc.22

### Patch Changes

- 1e46f13: fix: Inline kv.getWithMetadata() attributes to prevent exception

  KVAttributes functions don't have access to other functions, so we
  needed to inline functionality from get(argArray)

## 1.0.0-rc.21

### Patch Changes

- d2f5aa2: fix: correct `cache.hit` attribute (#84)

## 1.0.0-rc.20

### Patch Changes

- Browser Rendering + AI binding send invalid URLs. Disable auto-instrumentation for now.

## 1.0.0-rc.19

### Patch Changes

- Revert upgrade of OTel exporter dependency because it was borked.

## 1.0.0-rc.18

### Patch Changes

- Fix issue with scheduled events and queues not reporting proper durations

## 1.0.0-rc.17

### Patch Changes

- Also have workaround for any other bindings (like AI) that pass in illegal arguments to `fetch`

## 1.0.0-rc.16

### Patch Changes

- Workaround for bug in puppeteer/browser binding. Detect and disable auto-instrumentation for now.

## 1.0.0-rc.15

### Minor Changes

- 8f83b55: Added instrumentation for scheduled handler
- 0195525: [Potentially breaking change] Updated all span names and attributes related to HTTP to the latest semantic conventions
- a1ff053: Add instrumentation for Analytics Engine bindings

### Patch Changes

- a154ddd: Update attr naming convention to db.cf.kv._ and db.cf.do._

## 1.0.0-rc.14

### Patch Changes

- 45547b6: Make instrumentEnv more robust still.
- 21a18f8: Fix bug where multiple calls to the same service_binding/do would only export the first call

## 1.0.0-rc.13

### Patch Changes

- Fix bug with detecting service bindings

## 1.0.0-rc.12

### Patch Changes

- 36ccf33: Properly await the export again.

## 1.0.0-rc.11

### Patch Changes

- 7fd1109: Preliminary support for the fetch method on Service Bindings

## 1.0.0-rc.10

### Patch Changes

- f275a13: Config format is changed so that config.exporter and config.spanProcessors are mutually exclusive.
- 1242ccd: Fixed an issue with instrumentation sometimes failing to be applied.
