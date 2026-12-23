---
'logfire': patch
---

Prevent a non-string log message from causing the entire OTLP JSON batch to be rejected. Passing an `Error` to a log helper records the exception under the name `Error`, including errors from iframes. Other non-string messages use `Invalid log message` and keep the original value in a scrubbed attribute when possible. Empty strings use the same fallback name and template.

Caller-supplied `logfire.span_type` attributes can no longer bypass scrubbing in manual logs and spans.
