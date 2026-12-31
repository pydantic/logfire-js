---
'@pydantic/otel-cf-workers': minor
'@pydantic/logfire-cf-workers': patch
---

Run `additionalSpanProcessors` before the export for every span. The last span of a trace was exported before they received it, so edits made in `onEnd` were missing from it. With `@pydantic/logfire-cf-workers`, these processors now receive that span before scrubbing, like every other span and as documented.

The name of a `fetch` handler span now follows its `url.path` attribute when a post-processor or span processor changes it, and a name set with `updateName()` in the handler is kept.
