---
'logfire': patch
'@pydantic/logfire-node': patch
---

Export the pending copy of a span after the task that starts the span, so it includes attributes that request hooks and later span processors change. A span that ends in the same task has no pending copy. `forceFlush()` exports waiting copies first.
