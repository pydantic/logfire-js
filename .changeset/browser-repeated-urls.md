---
'@pydantic/logfire-browser': patch
---

Apply the URL policy of `configureFrontend()` to more copies of a URL. Query strings, fragments, and credentials are also removed from:

- a message whose template has a field with such a URL, such as `opened {url.full}`. The message then shows its template, and the attribute has the sanitized URL. Messages with a URL that has nothing to remove do not change.
- `url.full`, `http.target`, `http.referrer`, and names that end in `.url`, such as `http.url`, inside a recorded object, where `url.query` and `url.fragment` are left out. Incomplete JSON text that contains one of these keys is redacted as a whole.
- the messages and stack traces of failed report evaluators

With `captureUrlQueryAndFragment: true`, all of them are kept. Browser console output no longer includes the trace state.
