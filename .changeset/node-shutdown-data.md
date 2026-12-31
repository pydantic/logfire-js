---
'@pydantic/logfire-node': patch
---

Send two kinds of data that `shutdown()` lost:

- The last metric collection includes the Node.js runtime metrics (`nodejs.eventloop.*` and `v8js.*`), so a process that ends before the first periodic export reports them. The same applies to the earlier configuration when `configure()` runs again.
- A `fetch` request that is in progress when `shutdown()` starts, and completes during its flush, gets its client span. Requests that start during the flush are still not traced.

When the metrics endpoint is slow, `shutdown()` stops waiting for such requests after half of the remaining timeout, so that the spans which ended by then are still sent in time.

When several flushes fail, the `AggregateError` of `shutdown()` now lists each error directly. Before, it could hold them in a second `AggregateError`.
