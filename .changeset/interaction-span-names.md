---
'@pydantic/logfire-browser': minor
---

Stop putting the target element's XPath in user interaction span names. An XPath in the name made one span name per element, which breaks grouping, autocomplete, and alerting by span name. The name is now the event type only, such as `click`, and the span message shows the event type and the XPath, such as `click //*[@id="save"]`. The XPath stays in `target_xpath`. When a listener changes the URL with the History API, the instrumentation no longer renames the span to `Navigation: <path>`. The name stays the event type, and the message adds the destination path, such as `click //*[@id="open"] → /projects/123`.

**Behavior change:** this affects every application that has user interaction auto-instrumentation on. New interaction spans no longer have the XPath in their name, so a query, alert, or dashboard that matches the XPath in `span_name` stops matching them. Filter on `target_xpath` instead. Queries that match `Navigation:` span names must filter on the message instead. The `event_type` and `target_xpath` attributes do not change. Data recorded by earlier versions keeps the old names, so a query over a time range that includes them must match both forms.
