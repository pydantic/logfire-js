---
'@pydantic/logfire-browser': patch
---

Stop scrubbing the `target_xpath` attribute of user interaction spans. The default scrubbing patterns redacted XPaths that contain words such as `password`, `auth`, `secret`, or `session`, so a click on `//*[@id="password"]` exported `target_xpath` as `[Scrubbed due to 'password']` while the span message still showed the XPath. Filters on `target_xpath`, which 0.44.0 recommends in place of the span name, missed these elements. The XPath holds only element ids and tag positions, never input values, so it is now exported as recorded, the same as the message.
