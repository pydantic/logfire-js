---
'logfire': minor
---

Record errors and attributes in the same way in every setup.

- `reportError()`, `span()`, and `instrument()` scrub the exception event and the span status themselves. This works with or without a runtime package such as `@pydantic/logfire-node`.
- Attributes passed to `reportError()` no longer replace `exception.message`, `exception.stacktrace`, or `exception.cause`.
- Text passed in place of an attributes object is recorded as `logfire.invalid_attributes`. More than 1,000 attributes with numeric names are collected there too.
- Attributes named `logfire.scrubbed`, `logfire.json_schema`, `logfire.null_args`, and `logfire.pending_parent_id` are ignored, because the SDK writes them.
- At most ten causes of an error are recorded, and exception text is cut to 65,536 characters, also in the message and the stack trace of each cause. Other properties of a cause are not cut. Of a text longer than 262,144 characters, only the start and the last stack frames are read and recorded, and a scrubbing callback gets only that part. When it returns a changed text that is longer than 1,000 characters, or that still contains the end of that part, `[Scrubbed]` is recorded.
- Baggage values are scrubbed before they are cut to 1,000 characters.
- A scrubbing callback that returns an object without a text form no longer makes the call throw. `[Scrubbing failed]` is recorded instead.
- An error whose stack trace is longer than 10,000,000 characters is recorded without its stack trace and its fingerprint, because reading them needs a second copy of the text in memory. A cause with such a stack trace loses only its own. The safe key `exception.stacktrace` turns this off for the stack trace.
