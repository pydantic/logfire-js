# @pydantic/logfire-ai-sdk-code-mode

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
