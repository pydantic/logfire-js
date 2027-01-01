---
'@pydantic/otel-cf-workers': patch
---

The instrumentation uses less memory and time when spans end faster than they can be exported.

- Finished spans of one trace are limited to about 32 MB, which is about 30,000 small spans, and spans that wait for a request in flight to about 32 MB in addition to the limit of 10,000 spans. In a Durable Object, about 5,000 calls with one span each can wait, instead of 10,000. Spans with errors are kept before others, and a warning in the console says once that spans were dropped.
- Calls of a Durable Object share a `waitUntil()` for their export, instead of one each that stays pending until the endpoint answers. This does not cover a configuration function that creates a custom exporter or span processor for each call.
- Overlapping invocations share `forceFlush()` calls of every span processor, not only of a `SimpleSpanProcessor`. After a processor did not finish in 30 seconds, later invocations wait at most 5 seconds for it, except one every 30 seconds, until it finishes again. Exports through such a processor that take longer can be cut off by the runtime.
- The attribute for a `cf` property of an outgoing request keeps the name that the application uses if the conversion to snake case would split a sensitive word, for example `cf.APIkey` instead of `cf.ap_ikey`. Scrubbing recognizes such names.
- Memory no longer grows with each request in a Worker that has bindings.
- Spans that end in `waitUntil()` no longer slow each other down while many exports wait.
