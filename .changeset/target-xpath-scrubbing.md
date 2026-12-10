---
'@pydantic/logfire-browser': patch
---

Keep user interaction span messages under the same redaction as their attributes. Since 0.44.0 the message shows the target element's XPath and, after a History API navigation, the destination path. Neither went through the redaction that applies elsewhere:

- The default scrubbing patterns redacted `target_xpath` when an element id contained words such as `password`, `auth`, or `session`, but the message still exported the raw XPath. An id built from application data, such as `password=customer-secret`, reached the message unredacted. The message now shows the same redacted value as the attribute, such as `click [Scrubbed due to 'password']`. A filter on `target_xpath` still misses such elements. If your element ids never hold sensitive data, add `target_xpath` to `scrubbing.safeKeys` to keep the XPath in both places.
- The destination path in the message, such as `click //*[@id="open"] → /projects/123`, was the raw pathname. A `rum.session.urlAttributes` callback that redacts capability paths, such as share or device links, did not apply to it. The message now uses the callback's `path` value, the same value as `logfire.page.url.path`. With `urlAttributes: false`, or when the callback returns no path, the message has no destination path.
