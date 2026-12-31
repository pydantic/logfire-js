---
'@pydantic/logfire-browser': minor
---

Follow the application's own configuration when two parts of it overlap:

- An instrumentation in `instrumentations` replaces the automatic one for the same package, including its `autoInstrumentations` options. Until now both recorded, so a request or click could have two spans, and the options of the passed instance, such as `ignoreUrls`, did not apply to the automatic one.
- On the same page, a second `configure()` starts a new browser session when the trace headers come from a function that `configure()` cannot read, because it cannot know whether the account is the same. The session still continues after a page load.
