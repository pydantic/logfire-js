---
title: Agent Sandboxes
description: Run untrusted agent code in Logfire Agent Sandboxes from Node.js with @pydantic/logfire-agent-sandboxes.
---

# Agent Sandboxes

Logfire Agent Sandboxes run Python code that your agents write in isolated, remote
[Pydantic Monty](https://pydantic.dev/docs/monty/) sandboxes hosted by Logfire, and send the result back to your
application. The code never runs in your process. Give it access to application services through host functions,
and to persistent files through volumes mounted by a profile.

`@pydantic/logfire-agent-sandboxes` connects to them from Node.js. It returns a `MontyRemote` pool from
`@pydantic/monty` that is already set up with your API key, your Logfire region, and the current trace context.

## Before you start

You need a Logfire API key with the **Run code in this project's agent sandboxes** permission
(`project:execute_agent_sandboxes`). In your project, go to **Settings → API Keys → New API Key**, select that
permission, and create the key. Agent Sandboxes accept only project API keys that aren't personal.

Set it as the `LOGFIRE_API_KEY` environment variable where your application runs:

```bash
export LOGFIRE_API_KEY='your-api-key'
```

The key also selects the data region your sandboxes run in, so you don't need to configure a URL.

## Install

```bash
npm install @pydantic/logfire-agent-sandboxes @pydantic/monty@^1.5.0
```

`@pydantic/monty` is a peer dependency. Version 1.5.0 or later is required, because Logfire serves Agent Sandboxes over gRPC and that is the first version with the gRPC client. Import sessions, session errors, and helpers such as `CollectString` from it directly.

## Run your first snippet

```ts
import { agentSandboxes } from '@pydantic/logfire-agent-sandboxes'

await using pool = await agentSandboxes()
await using session = await pool.checkout()
console.log(await session.feedRun('sum([20, 21, 1])')) // 42
```

No connection is made until `pool.checkout()`, which gives you a session with its own sandbox. Variables and functions
defined in one `feedRun()` call are available in later calls on the same session.

`await using` is JavaScript's
[explicit resource management](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/await_using),
supported in Node.js 24 and TypeScript 5.2 and later. It works like Python's `async with`: when the enclosing block
exits, normally or by an exception, JavaScript awaits the value's `Symbol.asyncDispose` method. For a session, that
returns its sandbox to the pool. For the pool, it closes the pool. Values are disposed in reverse order, so the session
closes before the pool. The `await` is for that cleanup, not for creating the value: `await agentSandboxes()` and
`await pool.checkout()` are separate awaits on the right-hand side. Without `await using`, close them in `finally`:

```ts
const pool = await agentSandboxes()
try {
  const session = await pool.checkout()
  try {
    console.log(await session.feedRun('sum([20, 21, 1])'))
  } finally {
    await session.close()
  }
} finally {
  await pool.close()
}
```

## Let sandbox code call your functions

Pass your own functions in `externalLookup`. Sandbox code calls them by name, and each call runs in your application.
Expose only the functions the code needs. Profile-mounted volumes provide a separate way to access persistent files.

```ts
import { agentSandboxes } from '@pydantic/logfire-agent-sandboxes'
import { CollectString } from '@pydantic/monty'

const output = new CollectString()
await using pool = await agentSandboxes()
await using session = await pool.checkout()
const result = await session.feedRun("print('Checking the weather')\nget_weather('London')", {
  externalLookup: { get_weather: (city: string) => `Sunny in ${city}` },
  printCallback: output,
})
console.log(result) // Sunny in London
console.log(output.output) // Checking the weather
```

Host functions can also be `async`.

## Share files through a profile

A **volume** stores files independently of a sandbox session. A **profile** selects which volumes a session can
access. A **mount** connects a volume to a path inside the sandbox, such as `/data`, with read-only or read-write access.
Use volumes for input datasets or artifacts that another session needs to read.

### Create the volume and profile

Agent Sandboxes must be enabled for your project. Managing profiles and volumes requires permission to edit project
information. Create and manage them in the hosted UI. The SDK uses your execution API key to start sessions with
an existing profile; it does not create volumes, profiles, or mounts.

1. Open **Agent Sandboxes > Volumes**, select **Create volume**, and name it `Shared files`.
2. Open **Profiles**, select **Create profile**, and name it `File writer`.
3. Select **Mounts** on that profile. Select the volume, enter `/data` as the mount path, choose **Read and write**,
   and select **Mount volume**.
4. Open the profile's action menu and select **Copy profile ID**. Set that ID in your application's environment:

   ```bash
   export SANDBOX_PROFILE_ID='your-profile-id'
   ```

Use the profile ID, not its display name. The profile and the execution API key must belong to the same project.
If the **Profiles** or **Volumes** tab is missing, check that Agent Sandboxes is enabled and ask support to confirm
availability for your deployment.

### Write and read a file

> This example writes a file in Logfire's hosted storage. Use a test volume and synthetic data while trying it.

With `LOGFIRE_API_KEY` and `SANDBOX_PROFILE_ID` set, run:

```ts
import { agentSandboxes } from '@pydantic/logfire-agent-sandboxes'

const profileId = process.env.SANDBOX_PROFILE_ID
if (!profileId) throw new Error('Set SANDBOX_PROFILE_ID to the copied profile ID')

await using pool = await agentSandboxes()
{
  await using writer = await pool.checkout({ profile: profileId, ephemeral: true })
  await writer.feedRun("from pathlib import Path\nPath('/data/shared.txt').write_text('shared volume bytes')")
}
{
  await using reader = await pool.checkout({ profile: profileId, ephemeral: true })
  console.log(await reader.feedRun("from pathlib import Path\nPath('/data/shared.txt').read_text()"))
}
```

Expected output:

```text
shared volume bytes
```

The second session can read the first session's file even though both sessions are ephemeral. `ephemeral` controls
saved interpreter state, not volume storage.

### Give readers read-only access

1. In **Profiles**, create a second profile named `File reader`.
2. Select **Mounts**, select the same `Shared files` volume, enter `/data`, choose **Read only**, and select **Mount volume**.
3. Copy this profile's ID and set it as `SANDBOX_READER_PROFILE_ID` in your application's environment.

Use that ID for reader sessions:

```ts
import { agentSandboxes } from '@pydantic/logfire-agent-sandboxes'

const readerProfileId = process.env.SANDBOX_READER_PROFILE_ID
if (!readerProfileId) throw new Error('Set SANDBOX_READER_PROFILE_ID to the read-only profile ID')

await using pool = await agentSandboxes()
await using reader = await pool.checkout({ profile: readerProfileId, ephemeral: true })
console.log(await reader.feedRun("from pathlib import Path\nPath('/data/shared.txt').read_text()"))
```

This prints `shared volume bytes` without granting the session permission to change the file.

### Verify access and persistence

- A session with the read-only profile can read `/data/shared.txt`. Writing to it raises `PermissionError`.
- **Unmount** removes a profile's access without deleting the files. Mounting the volume at another path preserves
  them. Start a new session after changing mounts.
- Interpreter snapshots preserve Python state. Load a snapshot into a fresh session. It reads the volume's current
  files; it does not undo file changes or recover deleted files.
- Deleting a volume removes access to its files for every profile that mounts it. Physical cleanup completes asynchronously.

A profile can mount at most 16 volumes. Mount paths must be absolute and must not overlap. Hosted volumes support
read-only and read-write access. They are not an attachment to an existing S3 bucket or a directory on your machine.
Populate files by writing through a mounted sandbox, passing input data through your application as needed.

If a checkout reports that a writable volume is busy, your project may allow only one writer at a time. Close the
existing writer before trying a new checkout. A read-only profile lets readers access the volume without claiming
write access.

## Persist, snapshot, and fork sessions

Sessions are saved by the server under `session.sessionId` when the connection closes, unless you check them out with
`pool.checkout({ ephemeral: true })`. To continue from saved state, call `session.loadSession(id)` on a new session.
`session.dump()` returns a snapshot ID you can load the same way, and loading one ID in several sessions forks it into
independent branches. Saved sessions and snapshots are kept for 7 days.

## Use with the Vercel AI SDK

An agent can write one Python program that calls its tools, instead of calling them one model turn at a time.
`codeMode()` from `@pydantic/logfire-ai-sdk-code-mode` turns AI SDK tools into typed async Python functions in a sandbox
session and gives the model one `run_code` tool to call them from.

```bash
npm install @pydantic/logfire-ai-sdk-code-mode ai zod
```

```ts
import type { LanguageModel } from 'ai'

import { codeMode } from '@pydantic/logfire-ai-sdk-code-mode'
import { generateText, stepCountIs, tool } from 'ai'
import { z } from 'zod'

const getWeather = tool({
  description: 'Get the weather for a city.',
  inputSchema: z.object({ city: z.string() }),
  outputSchema: z.object({ city: z.string(), forecast: z.string() }),
  execute: async ({ city }) => ({ city, forecast: 'Sunny' }),
})

export async function askAgent(model: LanguageModel, prompt: string): Promise<string> {
  await using code = codeMode({ tools: { get_weather: getWeather } })
  const { text } = await generateText({
    model,
    prompt,
    tools: code.tools,
    // The default is one step, which ends the run before the model sees the result of run_code.
    stopWhen: stepCountIs(10),
  })
  return text
}
```

The model sees the tools only as Python signatures in the `run_code` description, so do not also pass them to
`generateText`. Tools that should stay direct can be spread in next to `code.tools`. Give each tool an `outputSchema`,
so the model knows what a call returns. Sandbox code chooses the arguments, so define tool schemas with zod 4.6.6 or
later: earlier versions validate every element of an oversized array before checking its length
([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).

One `codeMode()` object is one sandbox session, kept like a REPL for every `run_code` call it serves, so create one per
agent run. The session joins the trace that is active when you call `codeMode()`.

`codeMode()` is synchronous and starts nothing: it checks out the session on the first `run_code` call, from
`agentSandboxes()` unless you pass `sandboxes`. `await using code = codeMode(...)` only means that when `askAgent`
returns or throws, JavaScript awaits `code[Symbol.asyncDispose]()`, which closes the session, and the pool too if
`codeMode()` created it. It is the same as calling `await code.close()` in a `finally` block:

```ts
const code = codeMode({ tools: { get_weather: getWeather } })
try {
  const { text } = await generateText({ model, prompt, tools: code.tools, stopWhen: stepCountIs(10) })
  return text
} finally {
  await code.close()
}
```

With `streamText`, the function returns before the stream is read, so a block-scoped close would end the session too
early. Call `code.closeWhenDone(result)` instead, which closes once the stream finishes, fails or is aborted. A session
also ends after `idleTimeout` milliseconds without a call (default 300,000, five minutes).

Calling a tool from the sandbox skips the AI SDK's own call handling. These parts of it do not apply to calls that
sandbox code makes:

- `experimental_refineToolInput`, tool-call repair, per-tool timeouts, and hooks such as `onToolExecutionStart`. Put a
  check that must run for every call in the tool's `execute` or in `approval`.
- The AI SDK's telemetry settings. Set `codeMode()`'s own `telemetry` option too.

`codeMode()` takes approval, context and telemetry as options:

- `context`: each tool's context, keyed by tool name, as `toolsContext`. For context that differs per call, such as the
  current user, put the same shape under `run_code` in the call's own `toolsContext`:
  `toolsContext: { run_code: { get_weather: { userId } } }`. Its entries replace `context` for that call, and
  `approval` functions see them too. An invalid context fails the call, and the details go to the trace only.
- `approval`: the same shape as `toolApproval`, without the `'user-approval'` status, because nothing in the sandbox
  can wait for a person. An async function can ask one itself and return `'approved'` or `'denied'`, within
  `limits.timeout`. Tools with `needsApproval` are rejected. A function that throws denies the call, and its error goes
  to the trace only. Its `messages` do not contain the calls that sandbox code already made.
- `telemetry`: what is recorded of each call that sandbox code makes. By default, that is a Logfire span with the call's
  arguments. `{ recordInputs: false }` leaves the arguments out, but an error message can still repeat them.
  `{ isEnabled: false }` records nothing, including the errors of `approval` functions and invalid contexts.
- Sandbox code gets what `execute` returns, so a tool with `toModelOutput` is rejected rather than having its
  filtering bypassed.
- `limits`: a wall-clock `timeout` per snippet that includes time spent waiting on tools (in milliseconds, default 30,000), and caps
  on nested calls, concurrent calls, and the sizes of code, results and tool input and output, for each call and
  for all calls of a snippet together (`toolBytes`, default 100 MB). Two limits are fixed: values
  can be nested 200 levels deep, and 100 sleeps can wait at the same time.
- `osPolicy`: Monty's clock, time zone, sleep and randomness settings. By default, as in pydantic-ai, code has no
  clock or randomness (`datetime.now()` and `random` raise an error), and sleeps wait on your server within the
  snippet's `timeout`. Set `datetime` and `randomStart` to `'system'` to give code the sandbox's clock and random
  seeding, or set `datetime` to a `Date` to freeze the clock. The `run_code` description tells the model whether it
  has a clock. With `sleep: 'system'`, Monty's client waits on your server instead, where an abort and the limit
  on waiting sleeps do not reach: each sleep is cut short at `sleepSystemMax` (10 seconds by default), and a snippet
  whose sleeps add up to more than `timeout` gets a `TimeoutError`.
- `onToolError`: replaces a tool's error message before the sandbox, the model or a span sees it. By default
  messages pass through, cut to `limits.outputBytes`. A result that has no JSON form, such as a bigint or a
  cycle, is not a tool error, so it does not go through `onToolError`.
- A tool result is sent to the sandbox as JSON. A `Map` becomes a dict and a `Set` becomes a list. Arguments that JSON
  cannot carry to a tool are refused: `nan`, and the keys `__proto__` and `constructor.prototype`.

If you pass your own `sandboxes`, set its `requestTimeout`, which Monty takes in seconds, above `limits.timeout`, so that a long snippet gets the
time-limit message instead of a dropped connection. `codeMode()` does this for the pool it creates.

To define an agent once and call it for each request, use `withCodeMode()`. It takes the `ToolLoopAgent` settings and
the `codeMode()` options, and returns a `ToolLoopAgent` whose model gets `run_code` next to the agent's direct tools:

```ts
import { withCodeMode } from '@pydantic/logfire-ai-sdk-code-mode'
import { stepCountIs } from 'ai'

const agent = withCodeMode({ model, stopWhen: stepCountIs(10) }, { tools: { get_weather: getWeather } })

const { text } = await agent.generate({ prompt })
```

Each `generate()` or `stream()` call gets its own sandbox session and closes it when the call ends, including on error
and abort, so Python state lasts for one call. A run that pauses for a tool approval resumes in a new call, with a fresh
session. The agent works with `createAgentUIStreamResponse()`, and earlier `run_code` results in the conversation
history reach the model the same way as with `codeMode()`. Without `sandboxes`, the agent creates one
`agentSandboxes()` pool on first use and shares it across calls; close it with `await agent.close()` when your
application shuts down.

`prepareCall` can limit the tools of one call. If it returns `tools` without `run_code`, that call has no code mode, so
spread the tools it receives to keep it: `tools: { ...settings.tools, extra }`.

Calls that sandbox code makes follow the agent's `telemetry` setting, also one that `prepareCall` returns. Set
`telemetry` in the `codeMode()` options to override it.

The agent is shared between requests, so request data such as the current user must not go into its fixed options.
Pass it as the call's `options`, and turn it into the sandbox tools' context in the agent's `prepareCall`, under
`run_code`:

```ts
const agent = withCodeMode(
  {
    model,
    stopWhen: stepCountIs(10),
    callOptionsSchema: z.object({ userId: z.string() }),
    prepareCall: ({ options, ...settings }) => ({
      ...settings,
      toolsContext: { ...settings.toolsContext, run_code: { get_orders: { userId: options.userId } } },
    }),
  },
  { tools: { get_orders: getOrders } }
)

await agent.generate({ prompt, options: { userId: session.userId } })
```

[`examples/agent-sandboxes-ai-sdk`](https://github.com/pydantic/logfire-js/tree/main/examples/agent-sandboxes-ai-sdk)
is a complete agent over a larger data set, with a smoke test.

## Tracing

Each checkout sends the trace context that is active when you call `pool.checkout()`, so the spans Logfire records for
the session join your application's trace. This works with any OpenTelemetry setup that registers a W3C trace context
propagator, including [`@pydantic/logfire-node`](packages/node.md).

The code you run, its inputs, host function arguments and results, and printed output are sent to Logfire's servers to
be executed. Session state is stored for up to 7 days unless the session is ephemeral.

## Options

`agentSandboxes()` accepts every `MontyRemote` pool option, plus:

| Option   | Default                                             | Description                                                                       |
| -------- | --------------------------------------------------- | --------------------------------------------------------------------------------- |
| `apiKey` | `LOGFIRE_API_KEY`                                   | API key with the `project:execute_agent_sandboxes` scope.                         |
| `url`    | `https://<region host>`, or from `LOGFIRE_BASE_URL` | `https://` or `http://` URL of the sandboxes server, no path, query, or fragment. |

The most common pool options:

- `maxProcesses`: the maximum number of sessions open at once (defaults to the number of CPUs). Further checkouts wait.
- `checkoutTimeout`: seconds `checkout()` waits for a free slot before rejecting. Defaults to waiting forever.
- `requestTimeout`: the maximum number of seconds for one call, such as `feedRun()` (default 10). Logfire requires a
  finite value; do not pass `null`.
- `metadata`: a function that returns extra gRPC request metadata (headers) for each checkout. Its entries are merged
  over the Logfire `authorization` entry and win on conflicts. Names are matched case-insensitively. `connectHeaders`,
  its former name, still works but is deprecated.

## Troubleshooting

The package exports `AgentSandboxError` for SDK configuration errors and as the base class for
`AgentSandboxRefusedError` and `AgentSandboxConnectionError`. Refused checkouts expose `statusCode`, `statusMessage`,
and `reason`, with the original `MontyRefusedError` on `cause`. Other pool creation or checkout failures raise
`AgentSandboxConnectionError`, with the message `Agent Sandboxes could not connect to <url>: <inner message>` and
the original error on `cause`. Errors from operations on a checked-out session pass through unchanged.

- **``AgentSandboxError: Agent Sandboxes require a Logfire API key with the `project:execute_agent_sandboxes` scope.``**:
  no API key was found. Set `LOGFIRE_API_KEY` or pass `apiKey`.
- **`AgentSandboxRefusedError: Agent Sandboxes refused the session: unauthenticated`**: the server rejected the API
  key. Use a project API key, not a personal key, with the **Run code in this project's agent sandboxes** permission
  (`project:execute_agent_sandboxes`). Check that the key is correct, hasn't been deleted, matches the URL's region,
  and that Agent Sandboxes are enabled for the project. The same checks apply to `PERMISSION_DENIED`.
- **`AgentSandboxError: Agent Sandboxes URL must use http://<host> or https://<host> with no path, query or fragment.`**:
  `url` or `LOGFIRE_BASE_URL` is invalid. Remove any path, including the old `/monty-ws/` path, query, or fragment.
  Pass only the scheme and host, such as `https://logfire-us.pydantic.dev`.
- **`MontyCrashedError` with `timedOut: true`**: the call took longer than `requestTimeout`. Pass a larger finite value.
