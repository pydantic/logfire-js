# @pydantic/logfire-ai-sdk-code-mode

## 0.4.6

### Patch Changes

- 35d7c9a: Code mode uses less host memory and time for large tool arguments and results.
  
  - Results that the code has not awaited yet stay JSON text on the host. The arguments of calls that run together, and the results that arrive together, can need about 1 GB of host memory (or 10 times `limits.toolBytes` or 30 times `limits.toolOutputBytes`, when that is more). A call past that fails with a Python `RuntimeError` that asks the code to wait for fewer calls at a time.
  - Dicts with many integer keys no longer block the event loop for seconds when code mode converts them. It can still take long when Monty's client reads them as keyword arguments (`tool(**values)`), and when the tool's schema copies them, as `z.record()` does.
  - The list of started calls in an error message shows `<scrubbed>` for a value that the scrubber redacts in the `arguments` attribute because of the data around it, such as `{ loc: ['body', 'password'], input: '...' }`. An error about invalid arguments that quotes such a value names the sensitive word at its end, so that the scrubber redacts the error too, or shows only its length.
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
  - logfire@0.30.3
  - @pydantic/logfire-agent-sandboxes@0.3.2

## 0.4.5

### Patch Changes

- Updated dependencies [f6bf0dd]
  - logfire@0.30.2
  - @pydantic/logfire-agent-sandboxes@0.3.1

## 0.4.4

### Patch Changes

- 0f33556: Code mode starts a new sandbox session when Monty ends the worker at its memory limit, for example because a tool result does not fit in the sandbox's memory. The error tells the model that the session was reset and lists the tool calls that already started, so the agent run can continue.
- Updated dependencies [3be524d]
- Updated dependencies [19e0c81]
  - @pydantic/logfire-agent-sandboxes@0.3.0
  - logfire@0.30.1

## 0.4.3

### Patch Changes

- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
- Updated dependencies [88bcc92]
  - logfire@0.30.0
  - @pydantic/logfire-agent-sandboxes@0.2.18

## 0.4.2

### Patch Changes

- Updated dependencies [b2e6cbd]
  - logfire@0.29.1
  - @pydantic/logfire-agent-sandboxes@0.2.17

## 0.4.1

### Patch Changes

- Updated dependencies [3106ef5]
  - logfire@0.29.0
  - @pydantic/logfire-agent-sandboxes@0.2.16

## 0.4.0

### Minor Changes

- 289e4e9: Add `withCodeMode()`, so a `ToolLoopAgent` can be defined once and still give each `generate()` or `stream()` call its own sandbox session, closed when the call ends. Sandbox tools can now get per-call context from `toolsContext.run_code`, for example from an agent's `prepareCall`. Calls that sandbox code makes follow the agent's `telemetry` setting.

## 0.3.1

### Patch Changes

- Updated dependencies [97dcdf3]
  - logfire@0.28.6
  - @pydantic/logfire-agent-sandboxes@0.2.15

## 0.3.0

### Minor Changes

- eb305ae: Keep code mode's limits in force for values, errors and waits that they did not cover.
  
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

## 0.2.11

### Patch Changes

- Updated dependencies [3aa147b]
  - logfire@0.28.5
  - @pydantic/logfire-agent-sandboxes@0.2.14

## 0.2.10

### Patch Changes

- Updated dependencies [3fb7d83]
  - logfire@0.28.4
  - @pydantic/logfire-agent-sandboxes@0.2.13

## 0.2.9

### Patch Changes

- Updated dependencies [8c37e40]
  - logfire@0.28.3
  - @pydantic/logfire-agent-sandboxes@0.2.12

## 0.2.8

### Patch Changes

- Updated dependencies [08f7455]
  - logfire@0.28.2
  - @pydantic/logfire-agent-sandboxes@0.2.11

## 0.2.7

### Patch Changes

- Updated dependencies [f1ee3ad]
  - logfire@0.28.1
  - @pydantic/logfire-agent-sandboxes@0.2.10

## 0.2.6

### Patch Changes

- Updated dependencies [553fdc3]
  - logfire@0.28.0
  - @pydantic/logfire-agent-sandboxes@0.2.9

## 0.2.5

### Patch Changes

- 63fa180: Trim Logfire credentials and endpoint overrides before choosing a region or sending a request. Treat blank API keys as missing, and use the effective managed-variable API key for both authorization and region selection. Skip blank Node.js minimum levels and Node.js and Worker deployment environment labels. In Node.js, empty OpAMP settings no longer trigger a Fleet configuration-change warning when their effective values stay the same.
- Updated dependencies [63fa180]
- Updated dependencies [63fa180]
  - logfire@0.27.0
  - @pydantic/logfire-agent-sandboxes@0.2.8

## 0.2.4

### Patch Changes

- Updated dependencies [c7e5fcc]
  - logfire@0.26.5
  - @pydantic/logfire-agent-sandboxes@0.2.7

## 0.2.3

### Patch Changes

- Updated dependencies [4a5cc45]
  - logfire@0.26.4
  - @pydantic/logfire-agent-sandboxes@0.2.6

## 0.2.2

### Patch Changes

- Updated dependencies [9b571d5]
  - logfire@0.26.3
  - @pydantic/logfire-agent-sandboxes@0.2.5

## 0.2.1

### Patch Changes

- Updated dependencies [134b53b]
  - logfire@0.26.2
  - @pydantic/logfire-agent-sandboxes@0.2.4

## 0.2.0

### Minor Changes

- f8a8a66: Add the `osPolicy` option, so sandbox code can read a real or frozen clock and use random numbers. The default is unchanged: no clock or randomness, as in pydantic-ai.

## 0.1.5

### Patch Changes

- Updated dependencies [3a779ab]
- Updated dependencies [1545bce]
- Updated dependencies [1cee829]
- Updated dependencies [35edb41]
- Updated dependencies [3f486ec]
  - logfire@0.26.1
  - @pydantic/logfire-agent-sandboxes@0.2.3

## 0.1.4

### Patch Changes

- 755c34d: Tool outputs saved by earlier package versions still convert correctly when restoring UI messages.

## 0.1.3

### Patch Changes

- 4d13784: Keep Agent Sandboxes configuration and checkout failures out of model responses and report them through `onError`. Retry capacity failures once, replay safe shutdowns once, and give accurate timeout and lost-session guidance. Unexpected disconnects reset the session and return a model-retryable error.
  
  Successful tool outputs now use `{ result: value }` in UI streams to distinguish them from failed calls. The model still receives the unwrapped value.

## 0.1.2

### Patch Changes

- Updated dependencies [ee912e4]
  - @pydantic/logfire-agent-sandboxes@0.2.2

## 0.1.1

### Patch Changes

- Updated dependencies [d967f55]
  - logfire@0.26.0
  - @pydantic/logfire-agent-sandboxes@0.2.1

## 0.1.0

### Minor Changes

- 75cc0de: Let Vercel AI SDK agents call their tools from Python running in Logfire Agent Sandboxes, in the way pydantic-ai CodeMode does.
  
  `codeMode()` turns AI SDK tools into typed async Python functions in one sandbox session and gives the model one `run_code` tool to call them from. It needs `ai` 7 and `@pydantic/monty` 1.5.0 or later as peer dependencies. It takes tool `approval` and `context`, enforces `limits` on time, nested calls and sizes, and joins the trace that is active when you call it.
