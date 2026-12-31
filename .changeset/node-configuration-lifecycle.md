---
'@pydantic/logfire-node': minor
---

Give each `configure()` call its own lifetime, and end processes cleanly:

- A new `configure()` ends recording for the tracers, loggers, and open spans of the earlier configuration, and its built-in metric reader reports what the application's own instruments measured up to that point. Readers from `metrics.additionalReaders` report until they have shut down.
- What the earlier configuration has queued is sent to its own destination with the credentials it already used, and its token provider is not called again. Data queued before the provider first returned a token is dropped, so call `await shutdown()` before `configure()` to send everything. The requests that `configure()` starts for this are not traced.
- `shutdown()` disables the instrumentations, keeps context in place until its flush is done, and records nothing after that. A `configure()` call made in the meantime keeps its managed variables settings and the span processors and instrumentations it reuses.
- `distributedTracing: false` applies to a propagator that the application registered before `configure()` too: it writes outgoing headers, does not read incoming ones, and is put back on `shutdown()`.
- `SIGTERM` ends the process after the last data is sent, also when a dependency uses the `signal-exit` package. With an application `SIGTERM` handler, managed variables keep their last values and stop their update stream, so that the process can end.
- An unhandled rejection caused by the exports that the process hooks start is logged as a diagnostic.
