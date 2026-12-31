---
'@pydantic/logfire-session-replay': minor
---

**Behavior change:** string values from `getSessionAttributes()` pass through the `scrubber` and URL redaction. When a key or a value matches a sensitive pattern, such as the key `auth_provider`, the value is `[Scrubbed]`. Use a `scrubber` with a callback to keep a match.
