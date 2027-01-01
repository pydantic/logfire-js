---
'logfire': patch
---

Read errors only from what describes them.

- Lines of a message no longer count for the fingerprint when the message was changed after the stack trace was read, or when the stack trace contains the stack trace of another error. Fingerprints change only for errors that this affects.
- `reportError()` ignores attributes named `exception.type`, `logfire.exception.fingerprint`, and `logfire.debug_ids`, and all other names that describe the error, also when the SDK does not record them itself.
- A deeply nested array in the `message`, `code`, or `name` of an error is recorded as `[array]`. Converting it to text could block the event loop.
