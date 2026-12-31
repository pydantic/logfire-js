---
'@pydantic/logfire-cf-workers': patch
---

**Check your code if a handler, work in `ctx.waitUntil()` or a Durable Object calls `forceFlush()` of a custom span processor that buffers spans and changes or redacts them there with setters such as `setAttribute()`.** Those changes are now ignored, so the original values are exported, unless you run the call with tracing suppressed: `context.with(suppressTracing(context.active()), () => processor.forceFlush())`. This applies to processors in `additionalSpanProcessors`. The README of `@pydantic/otel-cf-workers` has the complete example. Flushes that the SDK starts itself, and direct changes to `span.attributes`, work as before.
