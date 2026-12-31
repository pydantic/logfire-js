---
'@pydantic/otel-cf-workers': patch
---

Apply Cloudflare Workers configuration as written:

- Calling `instrument()` again with the same handler object returns a new handler and leaves the configuration of the first one in place. Use the returned handler.
- Options that a configuration class defines as methods or getters are applied.
- `propagation.extract()` and `propagation.inject()` report an error from the propagator to the OpenTelemetry diagnostic logger instead of throwing it.
- Acronyms in names of outgoing `cf` properties are kept as one word: `userJWT` is recorded as `cf.user_jwt` instead of `cf.user_j_w_t`.
- The warning about a span started outside an instrumented handler no longer contains the span name.
