---
'@pydantic/logfire-ai-sdk-code-mode': patch
---

Keep code mode's limits in force for values, errors and waits that they did not cover.

- Tool results, tool arguments and snippet results stop being converted as soon as they pass their size limit, also when they repeat shared values or use large dict keys. Values nested more than 200 levels deep are refused.
- Tool and validation errors are cut before they are kept or sent to the sandbox. A tool error is cut to `limits.outputBytes`, and an error whose message is not a string no longer ends the run.
- Tool arguments that a direct AI SDK call cannot carry are refused: `nan`, and the keys `__proto__` and `constructor.prototype`.
- The list of started calls in an error no longer shows the start of a long text that scrubbing would redact as a whole.
- An approval function that throws denies the call. The error is recorded in the trace instead of being shown to the model.
- An abort, `close()` or the time limit now also stops calls that wait behind tools that block the event loop, and an abort or `close()` stops a call that waits for a free sandbox.
- A snippet can have at most 100 sleeps waiting at the same time.
- An `osPolicy` key set to `undefined` keeps its default.
