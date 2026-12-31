---
'@pydantic/logfire-session-replay': minor
---

Make stopping, flushing, and error reporting more predictable.

- `stop({ discard: true })` also applies to earlier pages of the tab that the browser restores when the user goes back.
- `stop()` takes effect when a callback calls it, also while a new session starts.
- `getSessionId()` returns the last session ID after `stop()`.
- `flush()` resolves when the buffered events and the queued chunks are sent, or after 30 seconds.
- Periodic full snapshots run after the page's own call. Replay waits longer after each failed snapshot, up to one minute.

**Behavior change:** `onError` is called at most once a minute for each distinct message, for at most ten messages a minute, and not for errors that occur while it runs. Upload errors are always reported.
