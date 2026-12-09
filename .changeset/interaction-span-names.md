---
'@pydantic/logfire-browser': minor
---

Stop putting the target element's XPath in user interaction span names. An XPath in the name made one span name per element, which breaks grouping, autocomplete, and alerting by span name. The name is now the event type only, such as `click`, and the span message shows the event type and the XPath, such as `click //*[@id="save"]`. The XPath stays in `target_xpath`.

**Behavior change:** this affects every application that has user interaction auto-instrumentation on. New interaction spans no longer have the XPath in their name, so a query, alert, or dashboard that matches the XPath in `span_name` stops matching them. Filter on `target_xpath` instead. The `event_type` and `target_xpath` attributes do not change. Data recorded by earlier versions keeps the old names, so a query over a time range that includes them must match both forms.
