---
'logfire': patch
'@pydantic/logfire-browser': patch
---

Send evals spans to Logfire when the application registered its own global OpenTelemetry tracer provider before it configured the browser SDK. The spans go to the same place as other Logfire spans and no longer to the application's provider. If evaluators read `spanTree`, also pass `spanProcessors: [getEvalsSpanProcessor()]` to the browser `configure()`: a processor on the application's provider alone records only the spans that the application creates there.
