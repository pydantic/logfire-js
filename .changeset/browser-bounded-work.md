---
'@pydantic/logfire-browser': patch
---

Bound the work that browser instrumentation does, and keep its errors out of the application:

- A span that a `rum.session` callback starts does not run the callbacks again. It belongs to the same session and has no values from them.
- The synchronous part of a trace or metric header callback runs without tracing, so a token request there is not exported as a span.
- Global error capture reports a burst of up to 100 errors and then one each second until the errors slow down. An error that a report throws goes to the OpenTelemetry diagnostic logger.
- A span that cannot be serialized fails only its own batch in a document-hide flush or `forceFlush()`, and the promise settles at once.
- A relative `sessionReplay.replayUrl` is accepted on `srcdoc`, `blob:`, and `about:` pages.
- Relative telemetry URLs work on pages with a very long URL.
- Page markup named like a document property no longer changes how the SDK reads the document.
- The `errors` profile reads the HTTP status code from client spans only. A log with an `http.status_code` attribute of 500 does not keep its trace.
