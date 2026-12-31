---
'logfire': patch
---

Keep tail sampling stable when the application's own code fails or logs:

- A `sampling.tail` callback no longer runs for spans and logs that it starts itself before it returns. They are exported when their trace is kept.
- A span processor that throws on one buffered span no longer stops the other buffered spans, or the span that made the decision.
