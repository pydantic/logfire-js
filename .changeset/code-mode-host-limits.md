---
'@pydantic/logfire-ai-sdk-code-mode': minor
---

Keep code mode's limits in force for values, errors and waits that they did not cover.

- Tool results, tool arguments and snippet results stop being converted as soon as they pass their size limit, also when they repeat shared values or use large dict keys. Values nested more than 200 levels deep are refused.
- Tool and validation errors are cut before they are kept or sent to the sandbox. A tool error is cut to `limits.outputBytes`, and an error whose message is not a string no longer ends the run.
- Tool arguments that a direct AI SDK call cannot carry are refused: `nan`, and the keys `__proto__` and `constructor.prototype`.
- The list of started calls in an error no longer shows the start of a long text that scrubbing would redact as a whole.
- An approval function that throws denies the call. Its error, and the details of an invalid tool context, are recorded in the trace instead of being shown to the model.
- When a tool error or a traceback is cut, the cut marker names the word that makes the whole text sensitive, so scrubbing redacts what is left. A schema error that is cut is not covered, because the rest of its text is never written.
- The `cause` of a failed snippet's error is a bounded copy when the original is over `limits.outputBytes`.
- A tool assigned to a variable or put in a list can still be called in later code.
- `onToolError` keeps the original error when it returns something other than a string or an error.
- An abort, `close()` or the time limit now also stops calls that wait behind tools that block the event loop, and an abort or `close()` stops a call that waits for a free sandbox. A queued `run_code` call returns at its own abort.
- `limits.timeout` above 2,147,483,647 milliseconds is refused. It stopped every snippet at once.
- A new limit, `limits.toolBytes`, caps the arguments and results of all nested calls in one snippet together. The default is 100 MB, or what one call may use when that is more.
- A new `telemetry` option takes `recordInputs: false`, to leave the arguments of nested calls out of their spans, and `isEnabled: false`, to record no spans. The AI SDK does not pass its own `telemetry` setting to tools.
- A snippet can have at most 100 sleeps waiting at the same time.
- An `osPolicy` key set to `undefined` keeps its default.
