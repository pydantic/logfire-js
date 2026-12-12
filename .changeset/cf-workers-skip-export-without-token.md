---
'@pydantic/logfire-cf-workers': patch
---

Stop sending spans to Logfire from `instrument()` and `instrumentDO()` when no `LOGFIRE_TOKEN` is set. Logfire rejected every one of those exports, so each request logged `OTLPExporterError: Exporter received a statusCode: 400`. A warning is now logged once instead, and console output and `additionalSpanProcessors` still receive every span. Setting `baseUrl` or `LOGFIRE_BASE_URL` keeps exporting without a token, for example to a proxy that adds authentication.
