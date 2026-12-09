---
'@pydantic/logfire-browser': minor
---

Stop putting the URL path in fetch and XHR span names, as the OpenTelemetry HTTP span conventions require. A path in the name made one span name per URL, which breaks grouping, autocomplete, and alerting by span name. The name is now the method only, such as `GET` or `HTTP GET`, and the span message shows the method and the concrete path, such as `HTTP GET /projects/42`. The new `getUrlTemplate` option adds a low-cardinality template to the name, such as `HTTP GET /projects/{id}`, and sets it as `url.template`.

**Behavior change:** this affects every application that has fetch or XHR auto-instrumentation on. New request spans no longer have the path in their name, so a query, alert, or dashboard that matches the path in `span_name` stops matching them. Filter on `url.full` or `http.url` instead, or set `getUrlTemplate` and filter on `url.template`. The URL attributes do not change. Data recorded by earlier versions keeps the old names, so a query over a time range that includes them must match both forms.
