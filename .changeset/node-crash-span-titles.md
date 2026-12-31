---
"@pydantic/logfire-node": patch
---

Give the spans for uncaught exceptions and unhandled rejections constant names, so error messages reach Logfire only in the fields that scrubbing covers. Before, a crash span took its name, `logfire.msg`, and `logfire.msg_template` from the error's message, and used the names below only for an empty message or a value that is not an `Error`. Now they are always `Uncaught error` for an uncaught exception and `Unhandled promise rejection` for an unhandled rejection. The message and stack trace stay in the exception attributes and the exception event.

Update saved queries, alerts, and dashboards that match these spans by the error message in the span name: match on `exception.message` instead.

SDK diagnostics (`diagLogLevel`) for these two hooks no longer print the error.
