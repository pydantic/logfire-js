---
'@pydantic/otel-cf-workers': patch
'@pydantic/logfire-cf-workers': patch
---

Do not follow redirects when exporting from Cloudflare Workers. The exporters report a redirect as a failed export, so set `LOGFIRE_BASE_URL`, `baseUrl`, or the exporter `url` to the final URL of the endpoint. The console exporter of `@pydantic/logfire-cf-workers` no longer prints the trace state of a span, its parent, and its links.
