---
'@pydantic/logfire-browser': patch
---

Apply the URL policy of `configureFrontend()` to more copies of a URL. Query strings, fragments, and credentials are also removed from:

- a message whose template names a URL attribute, such as `{url.full}` or `{page.url}`
- `http.url`, `url.full`, `http.target`, and `http.referrer` inside a recorded object, where `url.query` and `url.fragment` are left out
- the messages and stack traces of failed report evaluators

With `captureUrlQueryAndFragment: true`, all of them are kept. Browser console output no longer includes the trace state.
