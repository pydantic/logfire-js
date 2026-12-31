---
'@pydantic/otel-cf-workers': patch
---

Change which spans and values Cloudflare Workers export:

- A span ignores changes that the code of a request makes with its setters after it has ended, and writes one warning per isolate to the console. The events of messages that a queue handler acknowledges or retries after it has returned are not recorded either. Span processors, tail samplers, post-processors and exporters can still change it. If a handler calls `forceFlush()` of a custom span processor that changes spans there, run it with tracing suppressed, as the README shows.
- When invocations share a `BatchTraceSpanProcessor`, a span whose parent belongs to another invocation is exported with the invocation whose context it was started in. The processor releases the spans of invocations that the runtime stopped.
- URLs in the text of exceptions and status messages are recorded without the user name and password, as in `url.full`.
- In spans for Durable Object storage and KV operations, arrays and objects that are nested in a list of keys are recorded as `[array]` and `[object]`.
- Span processors run with tracing suppressed in `onStart` too, as in `onEnd`, so calls that they make there create no spans.
