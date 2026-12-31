---
'@pydantic/logfire-browser': minor
---

Keep the data of one browser configuration apart from the next one on the same page:

- `cleanup()` stops recording before it returns. Until now, replay, interactions, and manual spans were recorded until the last uploads finished.
- A configuration with another URL, Logfire token, `rum.session.storageKey`, or `tracePersistence.key` starts a new browser session. It does not report the document load, Web Vitals, or long frames from before the switch. A change of only the metrics URL or headers leaves the earlier measurements out of the Web Vitals metrics.
- `configureFrontend()` copies the token, so a later change to the options object does not affect queued data. Header callbacks run once for each batch, and a retry sends the same headers. A callback that failed runs again for the retry. To change the account behind a callback, await `cleanup()` before the change and call `configure()` after it: `forceFlush()` alone leaves metric totals and buffered traces for the next account. `configure()` also calls `traceExporterHeaders` and `metricExporterHeaders` once.
- Relative trace and metric URLs are resolved when `configure()` runs, so a later route change does not move them.
- `cleanup()` restores the shared options that the configuration set, such as `scrubbing`, `minLevel`, `baggage`, and `errorFingerprinting`. Pass them to each `configure()` call.
- A page that closes while `cleanup()` waits for the last replay upload still sends its spans.
- `forceFlush()` includes a click span whose event is still being dispatched.
- `sessionReplay.stop()` ends the recording at once, also after a `flush()` that is still uploading, and `start()` inside a session callback starts one recording.
- `sessionReplay.stop({ discard: true })` before replay has loaded leaves a mark for earlier pages of the tab that recorded a replay. With a replay package that reads the mark, a page restored from the back/forward cache does not resume its recording.
- With no active configuration, a retained tracer keeps the active span of the application's own provider as the parent.
