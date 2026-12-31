---
'logfire': patch
---

Keep tail sampling stable when the application's own code fails or logs:

- A `sampling.tail` callback no longer runs again for a log, or for a span that starts or ends, while it is running. These are exported when their trace is kept.
- A span processor that throws on one buffered span no longer stops the other buffered spans, or the span that made the decision.
