---
'logfire': patch
---

Run the traced function also when a scrubbing callback throws. Spans, logs, `instrument()`, and `withOnlineEvaluation()` record `[Scrubbing failed]` in place of the value that the callback received, keep the other attributes, and report the failure to the OpenTelemetry diagnostic logger. The report does not contain the error, because its message can quote the value.
