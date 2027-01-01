---
'@pydantic/logfire-session-replay': patch
---

Record stylesheet URLs the same way whatever the page address is, and limit the length of URLs in every configuration.

- A same-origin URL in a stylesheet keeps its own query, such as `?v=4`, also when the page query starts with the same text. Replay removes a query that holds a `/`. It also removes a query on the path of the page, of its base address, or of a recorded frame, if the query of that address holds a `/`.
- The recorded form of a reference such as `url(#blur)` no longer depends on the page fragment, or on a path segment that `transformUrl` hides.
- URLs longer than 4,096 characters keep only the scheme with `redactUrlPatterns: []` too. This includes URLs that the browser makes long by resolving them against a long page address.
- The page address is also removed where `url()` is inside a string, a comment, or an invalid rule of a stylesheet.
- With `maskAllImages: false`, a stylesheet value where an escape joins a word with `url(` is recorded as invalid, as browsers treat it.
- The documentation says what an application must do when `headers` or `token` depends on the account: return an ID from `getUser` (or from `getDistinctId`, without `getUser`) that changes at the same time as the credentials, or stop replay before either changes and start it again after both have changed.
