---
'@pydantic/logfire-browser': minor
---

Apply the browser URL settings to every place that repeats a page or request URL:

- `rum.session.urlAttributes` also applies to `http.url` and `url.full` on click and document-load spans, and to the `script.source_url` attributes when the script is inline. With `urlAttributes: false`, or when the callback returns no `full` value, these attributes are left out.
- An application span that is active during a route change keeps its name. It is no longer renamed to `Navigation: <url>`. The message of the click span still shows the destination.
- The message of a fetch, XHR, or click span follows a URL or XPath that a hook rewrites after the span started.
- On a `data:` or `blob:` page, `logfire.page.url.full` contains only the scheme, and `logfire.page.url.path` is not set.
- `session.id` and `logfire.session_replay.*` are exempt from scrubbing only with the value that the SDK set. A value that the application sets under these keys is scrubbed; add the key to `scrubbing.safeKeys` to keep it.
- Web Vital metric attributes leave out `http.referrer`, `http.target`, `url.query`, `url.fragment`, `url.original`, and every key that ends in `.url`.
- Web Vital targets: a component name is scrubbed before it is cut to 100 characters. A component name, id, or class list of more than 1,000 characters is not used. Page markup named like a DOM property no longer changes the selector.
