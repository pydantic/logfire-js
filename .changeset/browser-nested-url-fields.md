---
'@pydantic/logfire-browser': patch
---

Make URL settings, callbacks, and browser sessions behave the same in more cases:

- The URL policy of `configureFrontend()` also covers a message whose template field reads a URL from inside an object, such as `{url.full}` with `{ url: { full } }`. When the policy would remove a part of that URL, the message becomes its template. The attribute does not change.
- A request that an asynchronous trace header callback makes after an `await` no longer causes requests without end. After two batches in a row that contain only spans from such lookups, the SDK uses the latest headers again.
- A `rum.session` callback that logs from a promise no longer blocks the page. In one browser task the SDK calls these callbacks at most about 1,000 times and then uses the values from earlier in that task.
