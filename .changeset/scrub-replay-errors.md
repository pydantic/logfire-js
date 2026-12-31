---
'logfire': patch
'@pydantic/logfire-browser': patch
'@pydantic/logfire-session-replay': minor
---

Apply the browser SDK's `scrubbing` settings to replay error messages, stack messages, and opt-in console arguments. Replay checks multiline messages together, omits object fields whose names match, and masks the entire console argument list when a match spans a call. Replacement text does not quote the match. A scrubbing callback applies to single strings and JSON values. Replay checks the complete JSON text and the combined arguments without it and masks any match there. Length limits apply after scrubbing and URL redaction, so both read complete lines, up to 65,536 characters past a limit. Update the browser and replay packages together.

Standalone replay uses Logfire's default patterns and accepts a new `scrubber` option, an object with a `scrubText(path, text)` method. Logfire's own scrubbers now have this method. It is optional on `BaseScrubber`, so existing custom scrubbers still compile, but replay replaces error and console text with `[Scrubbed]` when the browser SDK's scrubber does not have it.

Browser tracing and replay also remove queries that contain quotes or angle brackets, and queries on more relative URLs and WebSocket URLs, from error text.
