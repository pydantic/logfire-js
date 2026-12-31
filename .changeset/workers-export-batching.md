---
'@pydantic/otel-cf-workers': minor
---

Send Cloudflare Workers spans in fewer, smaller requests:

- Traces that complete while an upload is in flight are sent together in the next one. Logs written in `ctx.waitUntil()` and calls to one Durable Object no longer make one request each.
- A large trace is split into requests of at most 512 spans and about 4 MB.
- When more than 10,000 spans wait for an upload, new traces are dropped with a warning once per isolate.

The export no longer starts a timer in Durable Objects, which could stall an object that waits on its own timer in `blockConcurrencyWhile()`. In a Worker handler, the end of an invocation no longer waits for uploads that another invocation started, and it waits at most 30 seconds for a custom span processor to flush.

Requests that an exporter or span processor makes while exporting are no longer traced, which could make a `fetch`-based exporter export its own requests without end.
