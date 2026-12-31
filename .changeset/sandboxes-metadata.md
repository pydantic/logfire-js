---
'@pydantic/logfire-agent-sandboxes': minor
---

Send the trace context with each checkout, without OpenTelemetry baggage. Pass values of your own through `metadata`. A checkout goes ahead without propagated values that gRPC cannot carry.
