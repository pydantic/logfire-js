---
'@pydantic/logfire-browser': minor
---

Stop putting the URL path in fetch and XHR span names, as the OpenTelemetry HTTP span conventions require. A path in the name made one span name per URL, which breaks grouping by span name. The name is now the method only, such as `GET` or `HTTP GET`, and the span message shows the method and path. Use the new `getUrlTemplate` option to add a low-cardinality template, such as `GET /projects/{id}`; the SDK also sets it as `url.template`.

Queries, alerts, or dashboards that match the path in fetch span names must now filter on `url.full` or `http.url`, or on `url.template` after you set `getUrlTemplate`.
