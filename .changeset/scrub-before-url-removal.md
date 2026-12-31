---
"@pydantic/logfire-browser": patch
---

Apply scrubbing patterns to error text and `*.url` attributes as recorded, before `configureFrontend()` removes URL credentials, queries, and fragments. Exception events, stack traces, and span status messages are now redacted consistently with the span's own attributes. An application attribute whose name ends in `.url` is now redacted as a whole when its query matches a scrubbing pattern.
