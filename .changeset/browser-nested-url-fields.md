---
'@pydantic/logfire-browser': patch
---

Make URL settings, callbacks, and browser sessions behave the same in more cases:

- The URL policy of `configureFrontend()` also covers a message whose template field reads a URL from inside an object, such as `{url.full}` with `{ url: { full } }`. When the policy would remove a part of that URL, the message becomes its template, also after a scrubbing callback changed the attribute. The attribute does not change.
- A request that an asynchronous trace header callback makes after an `await` no longer causes requests without end. From the second batch in a row that contains only spans started during such lookups, the SDK uses the latest headers again. After failed lookups it does so from the sixth batch. This includes requests of the `headers` and `token` callbacks of session replay, which could cause trace exports and replay uploads in turn on an idle page. For those, also update `@pydantic/logfire-session-replay` to a version after 0.16.0.
- A `rum.session` callback that logs from a promise no longer blocks the page. After 5,000 calls in one browser task the SDK uses the values from earlier in that task.
