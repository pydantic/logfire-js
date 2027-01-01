# @pydantic/logfire-agent-sandboxes

## 0.3.2

### Patch Changes

- 35d7c9a: `agentSandboxes()` connects to the host of a linked self-hosted project when neither `url` nor `LOGFIRE_BASE_URL` is set. It reads the credentials file for this, and throws if the file is not valid.
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
- Updated dependencies [35d7c9a]
  - logfire@0.30.3

## 0.3.1

### Patch Changes

- Updated dependencies [f6bf0dd]
  - logfire@0.30.2

## 0.3.0

### Minor Changes

- 3be524d: Send the trace context with each checkout, without OpenTelemetry baggage. Pass values of your own through `metadata`. A checkout goes ahead without propagated values that gRPC cannot carry.

### Patch Changes

- Updated dependencies [19e0c81]
  - logfire@0.30.1

## 0.2.18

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

## 0.2.17

### Patch Changes

- Updated dependencies [b2e6cbd]
  - logfire@0.29.1

## 0.2.16

### Patch Changes

- Updated dependencies [3106ef5]
  - logfire@0.29.0

## 0.2.15

### Patch Changes

- Updated dependencies [97dcdf3]
  - logfire@0.28.6

## 0.2.14

### Patch Changes

- Updated dependencies [3aa147b]
  - logfire@0.28.5

## 0.2.13

### Patch Changes

- Updated dependencies [3fb7d83]
  - logfire@0.28.4

## 0.2.12

### Patch Changes

- Updated dependencies [8c37e40]
  - logfire@0.28.3

## 0.2.11

### Patch Changes

- Updated dependencies [08f7455]
  - logfire@0.28.2

## 0.2.10

### Patch Changes

- Updated dependencies [f1ee3ad]
  - logfire@0.28.1

## 0.2.9

### Patch Changes

- Updated dependencies [553fdc3]
  - logfire@0.28.0

## 0.2.8

### Patch Changes

- 63fa180: Trim Logfire credentials and endpoint overrides before choosing a region or sending a request. Treat blank API keys as missing, and use the effective managed-variable API key for both authorization and region selection. Skip blank Node.js minimum levels and Node.js and Worker deployment environment labels. In Node.js, empty OpAMP settings no longer trigger a Fleet configuration-change warning when their effective values stay the same.
- Updated dependencies [63fa180]
- Updated dependencies [63fa180]
  - logfire@0.27.0

## 0.2.7

### Patch Changes

- Updated dependencies [c7e5fcc]
  - logfire@0.26.5

## 0.2.6

### Patch Changes

- Updated dependencies [4a5cc45]
  - logfire@0.26.4

## 0.2.5

### Patch Changes

- Updated dependencies [9b571d5]
  - logfire@0.26.3

## 0.2.4

### Patch Changes

- Updated dependencies [134b53b]
  - logfire@0.26.2

## 0.2.3

### Patch Changes

- Updated dependencies [3a779ab]
- Updated dependencies [1545bce]
- Updated dependencies [1cee829]
- Updated dependencies [35edb41]
- Updated dependencies [3f486ec]
  - logfire@0.26.1

## 0.2.2

### Patch Changes

- ee912e4: Export `AgentSandboxError`, `AgentSandboxRefusedError`, and `AgentSandboxConnectionError`. Wrap every connection and checkout failure in an Agent Sandboxes error with the original error on `cause`. Refusals expose `statusCode`, `statusMessage`, and `reason`, with Logfire configuration and capacity hints when applicable. Errors from operations on checked-out sessions remain unchanged.
  
  Validate explicit and derived server URLs before checkout, and expand the troubleshooting guide with outer error messages, original causes, recovery guidance, and hosted sandbox limits.

## 0.2.1

### Patch Changes

- Updated dependencies [d967f55]
  - logfire@0.26.0

## 0.2.0

### Minor Changes

- 6cdfeac: Connect to Logfire Agent Sandboxes over gRPC, which needs `@pydantic/monty` 1.5.0 or later (the peer dependency is now `^1.5.0`).
  
  `agentSandboxes()` now resolves to a `MontyRemote` pool, the new name of `MontyWebsocket`, and accepts every `MontyRemote` option. The default URL is the root of the region the API key belongs to, such as `https://logfire-us.pydantic.dev`, in place of `wss://<region host>/monty-ws/`. A custom `url` must be an `https://` or `http://` URL with no path. Extra request metadata goes in `metadata`; `connectHeaders`, its former name, still works but is deprecated. Metadata names are lowercased, so an entry such as `Authorization` replaces the Logfire one.

## 0.1.1

### Patch Changes

- Updated dependencies [6ab7b5a]
  - logfire@0.25.1

## 0.1.0

### Minor Changes

- ff9de45: Run untrusted agent code in Logfire Agent Sandboxes from Node.js, matching Python's `logfire.agent_sandboxes()`.
  
  `agentSandboxes()` resolves to a `MontyWebsocket` pool from `@pydantic/monty` (a peer dependency, `^1.4.0`). It authenticates with an API key that has the `project:execute_agent_sandboxes` scope, taken from `apiKey` or `LOGFIRE_API_KEY`. It dials the region the key belongs to (or `LOGFIRE_BASE_URL`, or `url`), and sends the trace context active at each checkout so the session's server spans join the caller's trace. All other `MontyWebsocket` options pass through.
