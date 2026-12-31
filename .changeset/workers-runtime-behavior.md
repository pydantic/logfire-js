---
'@pydantic/otel-cf-workers': patch
---

Keep the behavior of the Cloudflare runtime in instrumented code:

- Instrumented bindings, D1 statements, and Durable Objects can be converted to a string again, and members inherited from `Object.prototype` are no longer traced or callable as Durable Object methods.
- `fetch` keeps the `encodeResponseBody` option.
- Storage, KV, D1, and Analytics Engine calls no longer fail when the SDK cannot describe their arguments, such as `storage.put()` with a `null` key or `kv.get()` with `null` options.
- `instrumentDO()` keeps a `ctx` or `env` that the class replaced with its own value. Bindings read from such an `env` are not traced.
