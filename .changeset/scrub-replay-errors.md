---
'@pydantic/logfire-browser': patch
'@pydantic/logfire-session-replay': patch
---

Scrub sensitive data in replay error messages, stacks, and opt-in console arguments. Update both packages to apply the browser SDK's scrubbing settings to replay. Browser tracing and replay also redact more relative URLs and queries containing quotes or angle brackets.
