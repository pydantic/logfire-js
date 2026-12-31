---
'@pydantic/otel-cf-workers': patch
---

Keep more of the Workers runtime's behavior in instrumented code:

- `fetch`, `scheduled`, `queue` and `email` handlers are called with the exported object as `this`, so a handler can be an instance of a class with private fields. `bind()` on an instrumented handler sets its `this`.
- An application can replace `ctx.waitUntil`, also in a Durable Object. The export of the spans uses the runtime's own `waitUntil`.
- `ctx.storage` of a Durable Object, its methods, `sql` and `kv` are the same objects on every read.
- When a head sampler, tail sampler or span processor throws, the request and the code that starts or ends a span continue. The first failure of each kind is written to the console. A span whose head sampler throws counts as not head sampled, so the tail sampler decides whether its trace is exported. A trace whose tail sampler throws is not exported.
