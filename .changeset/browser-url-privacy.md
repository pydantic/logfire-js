---
"@pydantic/logfire-browser": patch
"@pydantic/logfire-session-replay": patch
---

Remove URL credentials, queries, and fragments from frontend error messages, nested causes, span status messages, and HTTP status text by default. Protect relative script URLs and inline script data in browser and replay stack traces.

Replay now clears `srcdoc` and `ping` attributes and masks `content` attributes when text masking is enabled.
