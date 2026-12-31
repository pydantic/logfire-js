---
'@pydantic/otel-cf-workers': patch
---

Change which spans and values Cloudflare Workers export:

- A span ignores changes that the application makes after it has ended, as in the OpenTelemetry SDK. This includes the events of messages that a queue handler acknowledges or retries after it has returned. Span processors, tail samplers, post-processors and exporters can still change it.
- When invocations share a `BatchTraceSpanProcessor`, a span whose parent belongs to another invocation is exported with the invocation whose context it was started in. The processor releases the spans of invocations that the runtime stopped.
- URLs in the text of exceptions and status messages are recorded without the user name and password, as in `url.full`.
- In spans for Durable Object storage and KV operations, arrays and objects that are nested in a list of keys are recorded as `[array]` and `[object]`.
