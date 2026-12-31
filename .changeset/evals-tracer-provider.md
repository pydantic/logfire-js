---
'logfire': patch
'@pydantic/logfire-browser': patch
---

Send evals spans to Logfire when the application registered its own global OpenTelemetry tracer provider before it configured the browser SDK. The spans go to the same place as other Logfire spans and no longer to the application's provider. An evals span processor on that provider still records the spans of the application, but not the spans of the evals run.
