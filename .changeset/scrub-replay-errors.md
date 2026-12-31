---
'logfire': patch
'@pydantic/logfire-browser': patch
'@pydantic/logfire-session-replay': patch
---

Scrub replay error messages, stack messages, and opt-in console arguments without including sensitive matches in replacement text. Replay omits sensitive object fields and oversized console objects. Update both browser and replay packages to apply the browser SDK's scrubbing settings. Browser tracing and replay also redact more relative URLs and queries containing quotes or angle brackets.
