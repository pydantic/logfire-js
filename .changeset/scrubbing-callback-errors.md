---
'logfire': patch
---

Run the traced function also when a scrubbing callback throws. Spans, logs, `instrument()`, and `withOnlineEvaluation()` record `[Scrubbing failed]` in place of the value that the callback received, keep the other attributes, and report the error to the OpenTelemetry diagnostic logger.
