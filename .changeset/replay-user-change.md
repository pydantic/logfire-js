---
'@pydantic/logfire-session-replay': minor
---

**Behavior change:** when `getUser()` or `getDistinctId()` changes from one known user to another, replay drops the buffered events and takes a new full snapshot. Queued chunks are dropped only when `headers` or `token` is a function. Call `flush()` before you switch users to keep the last events. With `getUser()`, a sign-in from an anonymous visit and a sign-out keep the events. With `getDistinctId()` alone, every change of the ID counts as a change of user. Replay calls `getUser()` about once a second, so keep it cheap.
