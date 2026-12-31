/** AI SDK agents use `codeMode` and `CodeModeOptions` to run tool-calling Python; `onError` reports Agent Sandboxes failures without exposing their details to models or UI streams. */
import type { Context } from '@opentelemetry/api'
import type { MontySession, OsPolicy, RemoteCheckoutOptions } from '@pydantic/monty'
import type {
  JSONValue,
  StreamTextOnErrorCallback,
  TelemetryOptions,
  Tool,
  ToolApprovalConfiguration,
  ToolExecutionOptions,
  ToolSet,
} from 'ai'

import { context as otelContext } from '@opentelemetry/api'
import { agentSandboxes } from '@pydantic/logfire-agent-sandboxes'
import {
  MontyCrashedError,
  MontyDisconnectError,
  MontyError,
  MontyRefusedError,
  MontyRuntimeError,
  MontyShutdown,
  MontySyntaxError,
  MontyTypingError,
  NOT_HANDLED,
} from '@pydantic/monty'
import { jsonSchema, tool } from 'ai'
import * as logfire from 'logfire'
import { setImmediate as nextLoopTurn, setTimeout as sleep } from 'node:timers/promises'

import type { ApprovalDecision, CodeModeApproval } from './approval'
import type { CodeModeLimits, ResolvedLimits } from './limits'
import type { StartedCall } from './values'

import { decideApproval } from './approval'
import { canCopy, sandboxError, traceError, validate, validationMessage } from './errors'
import { resolveLimits } from './limits'
import { pyIsBuiltin } from './python'
import { argumentMemory, copiedKeyMemory, HeldResults, memoryLimit } from './heldResult'
import { CODE_DESCRIPTION, osRestriction, RESTART_DESCRIPTION, RUN_CODE_TOOL_NAME, runCodeDescription } from './prompt'
import { toolStubs } from './stubs'
import {
  boundedJson,
  byteLength,
  cutMiddle,
  describeStartedCalls,
  forModel,
  fromSandbox,
  MAX_DEPTH,
  preview,
  recordFrom,
  unsupportedInput,
  ValueTooDeepError,
  ValueTooLargeError,
} from './values'

/** Where code runs: a pool such as `agentSandboxes()`, `MontyRemote.create()` or `Monty.create()`. */
export interface Sandboxes {
  checkout(options?: RemoteCheckoutOptions): Promise<MontySession>
  close(): Promise<void>
}

export interface ToolErrorCall {
  toolName: string
  toolCallId: string
  input: unknown
}

export interface CodeModeOptions<TOOLS extends ToolSet, RUNTIME_CONTEXT = unknown> {
  /** The tools sandbox code can call, as typed async Python functions. Do not also pass them to generateText. */
  tools: TOOLS
  /**
   * Where the code runs. Omitted, code mode creates `agentSandboxes()` on the first `run_code` call and closes it
   * in `close()`. A pool you pass is yours to close. Its `requestTimeout`, which Monty takes in seconds, must be above `limits.timeout`, or a long
   * snippet fails with a transport error instead of the time-limit message.
   */
  sandboxes?: Sandboxes
  /**
   * Context for each tool, keyed by tool name, as generateText's `toolsContext`. For context that differs per call,
   * such as the current user, pass the same shape as `run_code`'s own context, `toolsContext: { run_code: { ... } }`
   * in generateText or an agent's `prepareCall`; its entries replace these for that call.
   */
  context?: { [NAME in keyof TOOLS]?: unknown }
  /**
   * Which nested calls may run, in the shape of generateText's `toolApproval`, without `'user-approval'`: nothing in
   * the sandbox can wait for a person. An async function can ask one itself and return `'approved'` or `'denied'`,
   * within `limits.timeout`. From untyped code, a `'user-approval'` status fails the call.
   *
   * A function that throws denies the call. The error goes to the trace, not to the sandbox or the model.
   *
   * `messages` are those of the `run_code` call. They do not contain the calls that sandbox code already made, so a
   * policy that depends on earlier nested calls must record them itself.
   */
  approval?: CodeModeApproval<TOOLS, RUNTIME_CONTEXT>
  /** Passed to `approval` functions; tool execution does not see generateText's `runtimeContext`. */
  runtimeContext?: RUNTIME_CONTEXT
  limits?: CodeModeLimits
  /**
   * What code mode records of nested calls, in the shape of generateText's `telemetry`, which the AI SDK does not pass
   * to tools: set it in both places. Every call gets a Logfire span with its arguments by default. `recordInputs: false`
   * leaves the arguments out; error messages are still recorded and can repeat them. `isEnabled: false` records nothing,
   * so the errors of an `approval` function and of an invalid `context` are then not reported anywhere.
   */
  telemetry?: Pick<TelemetryOptions, 'isEnabled' | 'recordInputs'>
  /**
   * Monty's clock, time zone, sleep and randomness settings, merged key by key over the default, which has no clock
   * or randomness and waits for sleeps on the host (pydantic-ai's policy). For example, `{ datetime: 'system',
   * randomStart: 'system' }` gives code the sandbox's clock and random seeding. The `run_code` description says
   * whether code has a clock and whether sleeps wait. With `sleep: 'system'`, Monty's client waits instead of
   * code mode, also on the host, so an abort and the limit on waiting sleeps do not reach them. Each sleep stops at
   * `sleepSystemMax` (10 seconds by default), and sleeps in one snippet that add up to more than `limits.timeout`
   * raise `TimeoutError`.
   */
  osPolicy?: OsPolicy
  /**
   * Which snippets Monty's type checker sees (default `'first-snippet'`, as pydantic-ai). Monty's checker rejects
   * some valid code, such as a None check on an indexed value, and a model can spend every step trying to satisfy
   * it, so later snippets are not checked once one has passed.
   */
  typeCheck?: 'every-snippet' | 'first-snippet' | 'off'
  /**
   * Milliseconds without a `run_code` call before the session is released (default 300,000; `Infinity` disables). It ends
   * sessions of runs that stopped without `close()`, such as a cancelled stream that nothing else reads. A later
   * call gets a fresh session, and the model is told that earlier state is gone.
   */
  idleTimeout?: number
  /**
   * Replaces the error the sandbox, the model and the trace see when a tool throws. Return a string or an error to
   * replace it, or `undefined` to keep it. By default messages pass through, as in pydantic-ai, cut to
   * `limits.outputBytes`. A result that has no JSON form, such as a bigint or a cycle, is not a tool error, so this is
   * not called for it.
   * Sandbox configuration and infrastructure failures end the agent run instead and do not call this hook.
   */
  onToolError?: (error: unknown, call: ToolErrorCall) => Error | string | undefined
  /**
   * Reports the original Agent Sandboxes infrastructure error once, including on UI routes where the AI SDK does
   * not call its own error handler. Uses the AI SDK's `{ error }` event shape so one handler can be passed to both.
   * The handler is awaited; its exceptions cannot replace the original error.
   */
  onError?: StreamTextOnErrorCallback
}

export interface RunCodeInput {
  code: string
  restart?: boolean | undefined
}

/** `run_code`'s own context, `toolsContext.run_code`: per-call context for the nested tools, keyed by tool name. */
export type RunCodeContext<TOOLS extends ToolSet = ToolSet> = { [NAME in keyof TOOLS]?: unknown } | undefined

export interface CodeMode<TOOLS extends ToolSet = ToolSet> extends AsyncDisposable {
  /** `{ run_code }`, to spread into generateText's or streamText's `tools`. Successful outputs use `{ result: value }`; the output hook unwraps them for the model. */
  readonly tools: { run_code: Tool<RunCodeInput, unknown, RunCodeContext<TOOLS>> }
  /** Ends the session and, if code mode created it, the sandbox pool. Safe to call more than once. */
  close(): Promise<void>
  /**
   * Closes code mode once a streamText result settles, including on error and abort. It reads the result to its end, so
   * the run also continues after the client disconnects. To stop it then, pass the request's signal to streamText as
   * `abortSignal`.
   */
  closeWhenDone(result: { finishReason: PromiseLike<unknown> }): Promise<void>
}

/**
 * Gives an AI SDK agent one `run_code` tool. The model writes Python, the code runs in one sandbox session for the
 * life of this object, and `tools` become typed async functions inside it, so one model step can make many tool
 * calls and keep their results in the sandbox instead of the model's context.
 *
 * Nothing starts here: the session is checked out on the first `run_code` call. Close it when the run ends, with
 * `close()` or with `await using`, which awaits the same cleanup when the enclosing block exits:
 *
 * ```ts
 * await using code = codeMode({ tools })
 * const { text } = await generateText({ model, prompt, tools: code.tools, stopWhen: stepCountIs(10) })
 * ```
 *
 * With `streamText`, use `closeWhenDone(result)` instead, because the block exits before the stream is read.
 * Sandbox setup and checkout failures end the run with the original error; unexpected disconnects become retryable model tool errors.
 */
export function codeMode<TOOLS extends ToolSet, RUNTIME_CONTEXT = unknown>(
  options: CodeModeOptions<TOOLS, RUNTIME_CONTEXT>
): CodeMode<TOOLS> {
  return new CodeModeRuntime(options)
}

/** Carries a developer error past the AI SDK's tool-error catch to `toModelOutput`, which ends the run. */
class SandboxFailure {
  readonly sandboxFailure = true
  readonly #error: unknown

  constructor(error: unknown) {
    this.#error = error
  }

  get error(): unknown {
    return this.#error
  }
}

// Monty raises a host error in the sandbox as the Python exception its `name` names.
function pythonError(name: string, message: string): Error {
  const error = new Error(message)
  error.name = name
  return error
}

function findMontyError(error: unknown): MontyError | undefined {
  let current = error
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current instanceof MontyError) {
      return current
    }
    current = current.cause
  }
  return undefined
}

// Keyword arguments arrive as one trailing object without a prototype; anything before it is positional.
function keywordArguments(name: string, args: unknown[], maxBytes: number): Record<string, unknown> {
  const last = args.at(-1)
  const hasKwargs = typeof last === 'object' && last !== null && Object.getPrototypeOf(last) === null
  if (args.length > (hasKwargs ? 1 : 0)) {
    throw pythonError('TypeError', `${name}() does not accept positional arguments; use keyword arguments`)
  }
  if (!hasKwargs) {
    return {}
  }
  try {
    return fromSandbox(last, maxBytes) as Record<string, unknown>
  } catch (error) {
    if (error instanceof ValueTooLargeError) {
      throw pythonError('ValueError', toolInputTooLarge(name, maxBytes))
    }
    if (error instanceof ValueTooDeepError) {
      throw pythonError('ValueError', `The arguments to ${name}() are nested more than ${String(MAX_DEPTH)} levels deep.`)
    }
    throw error
  }
}

// Port of pydantic-ai `schema_arg_names`. A schema property such as `from` or `user-id` renders as the parameter
// `from_` or `user_id`, which sandbox code passes as a keyword argument. The tool expects the schema name.
function schemaArgNames(kwargs: Record<string, unknown>, renamed: ReadonlyMap<string, string> | undefined): Record<string, unknown> {
  if (renamed === undefined) {
    return kwargs
  }
  return recordFrom(Object.entries(kwargs).map(([key, value]) => [renamed.get(key) ?? key, value]))
}

function toolInputTooLarge(name: string, maxBytes: number): string {
  return `The arguments to ${name}() are more than ${String(maxBytes)} bytes of JSON, over the limit for one call.`
}

const USE_FEWER_BYTES = 'Request less data, or split the work across several `run_code` calls.'

function toolBytesLeft(maxBytes: number): string {
  return `what is left of the ${String(maxBytes)} bytes that tool arguments and results may use per \`run_code\` call`
}

/** The JSON a tool result is sent as. Throws for one over the limits, or with no JSON form, such as a bigint or a cycle. */
function toolOutputJson(output: unknown, maxBytes: number): string {
  const json = boundedJson(output ?? null, maxBytes)
  // A function, a symbol, or a `toJSON()` that returns undefined gives no JSON text, and no error.
  if (json === undefined) {
    throw new TypeError(
      `the result, a ${typeof output === 'object' ? 'value whose toJSON() returns undefined' : typeof output}, has no JSON form`
    )
  }
  return json
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // The abandoned promise may still reject, and nothing else observes it.
    promise.catch(() => undefined)
    throw signal.reason as Error
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason as Error)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort)
    })
  })
}

// Every snippet's signal is aborted when it finishes, so the listener never outlives it.
async function whenAborted(signal: AbortSignal): Promise<'stopped'> {
  if (signal.aborted) {
    return 'stopped'
  }
  return new Promise((resolve) => {
    signal.addEventListener(
      'abort',
      () => {
        resolve('stopped')
      },
      { once: true }
    )
  })
}

// One tool starts per turn of the event loop. A tool that blocks the loop would otherwise start the next waiting call
// before the deadline timer, an abort or close() could run, until no call is left.
class Slots {
  private free: number
  private lastStart: Promise<unknown> = Promise.resolve()
  private readonly waiting: (() => void)[] = []

  constructor(size: number) {
    this.free = size
  }

  async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.free > 0) {
      this.free -= 1
    } else {
      await this.waitForSlot(signal)
    }
    const start = this.lastStart.then(async () => nextLoopTurn())
    this.lastStart = start
    try {
      await untilAborted(start, signal)
    } catch (error) {
      this.release()
      throw error
    }
  }

  private async waitForSlot(signal: AbortSignal): Promise<void> {
    let wake: () => void = () => undefined
    const turn = new Promise<void>((resolve) => {
      wake = resolve
    })
    this.waiting.push(wake)
    try {
      await untilAborted(turn, signal)
    } catch (error) {
      const index = this.waiting.indexOf(wake)
      if (index === -1) {
        // The slot was handed over just as the wait was aborted, so pass it on.
        this.release()
      } else {
        this.waiting.splice(index, 1)
      }
      throw error
    }
  }

  release(): void {
    const next = this.waiting.shift()
    if (next === undefined) {
      this.free += 1
    } else {
      next()
    }
  }
}

function deliveryTooLarge(name: string, isAlone: boolean): Error {
  const [others, advice] = isAlone
    ? ['', 'Request less data.']
    : [' together with the other results that arrived at the same time', 'Wait for fewer calls at a time, or request less data.']
  return pythonError(
    'RuntimeError',
    `The result of ${name}() needs too much memory${others}. The call ran, so do not repeat it to get the same result. ${advice}`
  )
}

// A collector that throws poisons the session when it fails during a host call (Monty 1.4.0), so this one only
// stops collecting at the cap.
class PrintCapture {
  private text = ''
  private bytes = 0
  private truncated = false
  private readonly maxBytes: number

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes
  }

  readonly write = (_stream: 'stderr' | 'stdout', fragment: string): void => {
    if (this.truncated) {
      return
    }
    const size = byteLength(fragment)
    if (this.bytes + size <= this.maxBytes) {
      this.text += fragment
      this.bytes += size
      return
    }
    this.text += Buffer.from(fragment)
      .subarray(0, this.maxBytes - this.bytes)
      .toString()
      .replace(/�$/u, '')
    this.truncated = true
  }

  get output(): string {
    return this.truncated ? `${this.text}\n[printed output cut at ${String(this.maxBytes)} bytes]\n` : this.text
  }

  /** pydantic-ai's `PrintCapture.prepend_to`: what printed before the error, then the error. */
  prependTo(message: string): string {
    const printed = this.output.replace(/\n+$/u, '')
    return printed === '' ? message : `[stdout before error]\n${printed}\n[/stdout before error]\n${message}`
  }
}

// The API takes milliseconds, as JavaScript and the AI SDK do. The model reads seconds, as in pydantic-ai's messages.
function timeoutSeconds(limits: ResolvedLimits): string {
  return String(limits.timeout / 1000)
}

type StopReason = 'aborted' | 'closed' | 'deadline' | 'finished'

/** One `run_code` call: its nested calls, printed output and deadline. */
class Snippet {
  readonly calls: StartedCall[] = []
  printed: PrintCapture
  deadline = Number.POSITIVE_INFINITY
  callCount = 0
  toolBytes = 0
  argumentMemory = 0
  pendingSleeps = 0
  budgetExhausted = false
  stopped: StopReason | undefined
  private readonly controller = new AbortController()
  private timer: NodeJS.Timeout | undefined
  readonly id: string
  readonly limits: ResolvedLimits
  readonly results: HeldResults

  constructor(id: string, limits: ResolvedLimits) {
    this.id = id
    this.results = new HeldResults(memoryLimit(limits), deliveryTooLarge)
    this.limits = limits
    this.printed = new PrintCapture(limits.outputBytes)
  }

  /** Counts host memory for the arguments of a call until the call ends, which gives back `held.bytes`. */
  holdArguments(held: { bytes: number }, bytes: number, pythonName: string): void {
    if (this.argumentMemory + bytes > memoryLimit(this.limits)) {
      throw pythonError(
        'RuntimeError',
        this.argumentMemory === held.bytes
          ? `The arguments to ${pythonName}() need too much memory, so it did not run. Pass less data.`
          : `The arguments to ${pythonName}() need too much memory together with those of the calls that are still running, so it did not run. ` +
              'Wait for some calls before starting others, or pass less data.'
      )
    }
    this.argumentMemory += bytes
    held.bytes += bytes
  }

  releaseArguments(held: { bytes: number }, bytes: number): void {
    this.argumentMemory -= bytes
    held.bytes -= bytes
  }

  /** Starts the clock once the session is ready, so a slow checkout does not count against the code's time. */
  start(): void {
    this.deadline = Date.now() + this.limits.timeout
    this.timer = setTimeout(() => {
      this.stop('deadline')
    }, this.limits.timeout)
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  stop(reason: StopReason): void {
    clearTimeout(this.timer)
    if (this.stopped !== undefined) {
      return
    }
    this.stopped = reason
    const message =
      reason === 'deadline'
        ? `the code passed its ${timeoutSeconds(this.limits)}-second time limit`
        : reason === 'aborted'
          ? 'the agent run was aborted'
          : reason === 'closed'
            ? 'code mode was closed'
            : 'the code had already finished'
    this.controller.abort(pythonError('TimeoutError', `Stopped because ${message}.`))
  }

  reason(): StopReason | undefined {
    return this.stopped
  }

  startedCalls(): string {
    return this.calls.length === 0 ? '' : `\n\n${describeStartedCalls(this.calls)}`
  }
}

// pydantic-ai's `_OS_POLICY`: no clock or randomness, and sleeps on the host, where the snippet deadline bounds them.
const DEFAULT_OS_POLICY: OsPolicy = { datetime: 'call_host', sleep: 'call_host', randomStart: 'call_host' }

// Monty's client watches every pending call again each time the code waits, so many pending sleeps take host memory and
// time out of proportion to the code that starts them.
const MAX_PENDING_SLEEPS = 100

const SUSPENSION_LIMIT = /^suspension limit [0-9]+ exceeded$/u
// Monty ends the whole worker when one allocation, such as a large tool result, passes the memory limit.
const WORKER_OUT_OF_MEMORY = 'the worker exceeded its memory limit'
const SANDBOX_LIMIT_MARKERS = ['time limit exceeded', 'memory limit exceeded', WORKER_OUT_OF_MEMORY, 'suspension limit ']
const TIME_LIMIT_MESSAGE =
  'The code ran longer than its time limit and was stopped, so the session was reset. Re-run any imports, ' +
  'recreate any state you need, and make the code do less work per call.'
const SESSION_RESET_MESSAGE =
  'The sandbox session was replaced. Variables, imports and definitions from earlier calls are gone. ' +
  'Recreate any state you need, but do not replay completed side effects.'

/** pydantic-ai's `_is_duration_exhausted`: Monty attaches no frame to the error that stops a snippet at its limit. */
function isDurationExhausted(error: MontyRuntimeError): boolean {
  return error.traceback().length === 0 && error.display('msg').includes('time limit exceeded')
}

/**
 * Whether Monty stopped the snippet at its memory limit. pydantic-ai keeps the session here, but Monty 1.4 says to
 * discard it after a memory or time limit: execution is not transactional, so the heap and reference counts may be
 * inconsistent (docs/limitations/resource_limits.md). Matching a tool's own error by mistake only costs the REPL state.
 */
function isMemoryExhausted(error: MontyRuntimeError): boolean {
  const message = error.display('msg')
  return (
    error.exception.typeName === 'MemoryError' && (message.startsWith('memory limit exceeded') || message.startsWith(WORKER_OUT_OF_MEMORY))
  )
}

interface Failure {
  message: string
  reset: boolean
}

class CodeModeRuntime<TOOLS extends ToolSet, RUNTIME_CONTEXT> implements CodeMode<TOOLS> {
  readonly tools: { run_code: Tool<RunCodeInput, unknown, RunCodeContext<TOOLS>> }
  private readonly limits: ResolvedLimits
  private readonly idleTimeout: number
  private readonly pythonNames: Map<string, string>
  private readonly schemaArgNames: ReadonlyMap<string, ReadonlyMap<string, string>>
  private readonly typeCheckStubs: string
  private readonly osPolicy: OsPolicy
  private queue: Promise<unknown> = Promise.resolve()
  private poolPromise: Promise<Sandboxes> | undefined
  private sessionPromise: Promise<MontySession> | undefined
  private passedTypeCheck = false
  private expired = false
  private idleTimer: NodeJS.Timeout | undefined
  private current: Snippet | undefined
  private closing: Promise<void> | undefined
  private failure: SandboxFailure | undefined
  private readonly options: CodeModeOptions<TOOLS, RUNTIME_CONTEXT>
  private readonly traceContext: Context
  private readonly slots: Slots

  constructor(options: CodeModeOptions<TOOLS, RUNTIME_CONTEXT>) {
    this.options = options
    this.traceContext = otelContext.active()
    const { tools, sandboxes, idleTimeout = 300_000 } = options
    for (const [name, candidate] of Object.entries(tools)) {
      if (typeof candidate.execute !== 'function') {
        throw new Error(
          `Tool "${name}" has no execute function, so sandbox code cannot call it. Pass it to generateText as a direct tool instead.`
        )
      }
      if ((candidate as { needsApproval?: unknown }).needsApproval !== undefined) {
        throw new Error(`Tool "${name}" sets needsApproval, which code mode cannot enforce. Use the approval option of codeMode() instead.`)
      }
      // Sandbox code gets the raw result, typed by outputSchema. A toModelOutput that hides fields from the model
      // would be bypassed, so such a tool is refused rather than silently exposed.
      if (candidate.toModelOutput !== undefined) {
        throw new Error(
          `Tool "${name}" sets toModelOutput, which code mode cannot apply: sandbox code receives the result that execute returns. ` +
            'Return only what the model may see from execute, or pass the tool to generateText as a direct tool.'
        )
      }
    }
    if (sandboxes === undefined && [undefined, ''].includes(process.env['LOGFIRE_API_KEY']?.trim())) {
      throw new Error(
        'Agent sandboxes require a Logfire API key with the `project:execute_agent_sandboxes` scope. ' +
          'Set the LOGFIRE_API_KEY environment variable, or pass `sandboxes` to codeMode().'
      )
    }
    if (!(idleTimeout > 0)) {
      throw new RangeError(`idleTimeout must be a positive number of milliseconds or Infinity, not ${String(idleTimeout)}.`)
    }
    this.limits = resolveLimits(options.limits)
    // Monty reads a missing key as 'system', so an undefined one must not replace the default.
    const osPolicy = Object.fromEntries(Object.entries(options.osPolicy ?? {}).filter(([, value]) => value !== undefined)) as OsPolicy
    this.osPolicy = { ...DEFAULT_OS_POLICY, ...osPolicy }
    this.slots = new Slots(this.limits.concurrentToolCalls)
    this.idleTimeout = idleTimeout

    const stubs = toolStubs(tools)
    this.typeCheckStubs = stubs.typeCheckStubs
    this.schemaArgNames = stubs.schemaArgNames
    this.pythonNames = new Map(Object.keys(tools).map((name) => [name, name]))
    for (const [pythonName, toolName] of stubs.toolNames) {
      this.pythonNames.set(toolName, pythonName)
    }
    for (const [toolName, pythonName] of this.pythonNames) {
      if (pyIsBuiltin(pythonName)) {
        throw new Error(
          `Tool "${toolName}" becomes the Python function "${pythonName}", which is a Python builtin, so sandbox code would call the builtin instead. Rename the tool.`
        )
      }
    }

    this.tools = {
      // tool() cannot infer a context type that includes undefined, which keeps toolsContext.run_code optional.
      [RUN_CODE_TOOL_NAME]: tool({
        description: runCodeDescription(stubs.typeDefinitions, stubs.functions, osRestriction(this.osPolicy)),
        inputSchema: jsonSchema<RunCodeInput>(
          {
            type: 'object',
            properties: {
              code: { type: 'string', description: CODE_DESCRIPTION },
              restart: { type: 'boolean', description: RESTART_DESCRIPTION },
            },
            required: ['code'],
            additionalProperties: false,
          },
          {
            validate: (value) => {
              const input = value as Partial<RunCodeInput> | null
              const valid =
                typeof input === 'object' &&
                input !== null &&
                typeof input.code === 'string' &&
                (input.restart === undefined || typeof input.restart === 'boolean')
              return valid
                ? { success: true, value: { code: input.code as string, restart: input.restart } }
                : { success: false, error: new TypeError('run_code takes a string `code` and an optional boolean `restart`.') }
            },
          }
        ),
        execute: async (input, toolOptions): Promise<unknown> => {
          const result = await this.enqueue(input, toolOptions)
          return result instanceof SandboxFailure ? result : { result }
        },
        toModelOutput: ({ output }) => {
          if (output instanceof SandboxFailure) {
            throw output.error
          }
          if (
            typeof output === 'object' &&
            output !== null &&
            Object.keys(output).length === 1 &&
            'sandboxFailure' in output &&
            output.sandboxFailure === true
          ) {
            return {
              type: 'text',
              value:
                'Agent Sandboxes infrastructure failed. This call did not complete; a developer must fix the sandbox before a new run.',
            }
          }
          const result =
            typeof output === 'object' &&
            output !== null &&
            !Array.isArray(output) &&
            Reflect.ownKeys(output).length === 1 &&
            Object.hasOwn(output, 'result')
              ? (output as { result: unknown }).result
              : output
          return typeof result === 'string' ? { type: 'text', value: result } : { type: 'json', value: result as JSONValue }
        },
      }) as Tool<RunCodeInput, unknown, RunCodeContext<TOOLS>>,
    }
  }

  async close(): Promise<void> {
    this.closing ??= this.shutDown()
    return this.closing
  }

  async closeWhenDone(result: { finishReason: PromiseLike<unknown> }): Promise<void> {
    return Promise.resolve(result.finishReason).then(
      async () => this.close(),
      async () => this.close()
    )
  }

  async [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  private async shutDown(): Promise<void> {
    this.clearIdleTimer()
    this.current?.stop('closed')
    await this.queue
    await this.releaseSession()
    const pool = this.options.sandboxes === undefined ? this.poolPromise : undefined
    this.poolPromise = undefined
    if (pool !== undefined) {
      await (await pool).close()
    }
  }

  // A session runs one feed at a time, and a second feed while one waits on a tool call breaks it. The AI SDK runs
  // a step's tool calls in parallel, so run_code calls wait their turn.
  private async enqueue(input: RunCodeInput, toolOptions: ToolExecutionOptions<unknown>): Promise<unknown> {
    const turn = this.queue
    const result = turn.then(async () => this.run(input, toolOptions))
    this.queue = result.catch(() => undefined)
    if (toolOptions.abortSignal !== undefined) {
      // Calls of other runs can hold the queue. `run` refuses the aborted call when its turn comes.
      await untilAborted(turn, toolOptions.abortSignal)
    }
    return result
  }

  private closedError(): Error {
    return new Error('Code mode is closed, so this code did not run.')
  }

  private stoppedError(snippet: Snippet, ran: boolean): Error {
    if (snippet.stopped === 'deadline') {
      return new Error(
        `The code ran longer than its ${timeoutSeconds(this.limits)}-second time limit, counting time spent waiting on tools, ` +
          'and was stopped, so the session was reset. Re-run any imports, recreate any state you need, and make the code do less work per call.' +
          snippet.startedCalls()
      )
    }
    const why = snippet.stopped === 'aborted' ? 'The agent run was aborted' : 'Code mode was closed'
    if (!ran) {
      return snippet.stopped === 'aborted' ? new Error(`${why}, so this code did not run.`) : this.closedError()
    }
    return new Error(`${why} while this code ran, so tool calls it had not started were stopped.${snippet.startedCalls()}`)
  }

  private async run({ code, restart }: RunCodeInput, toolOptions: ToolExecutionOptions<unknown>): Promise<unknown> {
    if (this.closing !== undefined) {
      throw this.closedError()
    }
    if (this.failure !== undefined) {
      return this.failure
    }
    toolOptions.abortSignal?.throwIfAborted()
    const codeBytes = byteLength(code)
    if (codeBytes > this.limits.codeBytes) {
      throw new Error(
        `The code is ${String(codeBytes)} bytes, over the ${String(this.limits.codeBytes)}-byte limit for one snippet. ` +
          'Send less code per call; variables and functions from earlier calls are still defined.'
      )
    }

    // Registered before anything awaits, so close() and an abort reach a call that is still checking out.
    const snippet = new Snippet(toolOptions.toolCallId, this.limits)
    this.current = snippet
    const onAbort = (): void => {
      snippet.stop('aborted')
    }
    toolOptions.abortSignal?.addEventListener('abort', onAbort, { once: true })
    this.clearIdleTimer()
    const expired = this.expired
    this.expired = false
    try {
      if (restart === true) {
        await this.releaseSession()
      }
      return await this.feed(code, snippet, toolOptions)
    } catch (error) {
      throw expired && error instanceof Error
        ? new Error(
            `${error.message}\n\nThe sandbox session had no run_code call for ${String(this.idleTimeout / 1000)} seconds and was replaced, ` +
              'so variables, imports and definitions from earlier calls are gone.'
          )
        : error
    } finally {
      // A call that failed inside asyncio.gather ends the snippet while its siblings still run; stop them, as
      // pydantic-ai cancels its pending tasks.
      snippet.stop('finished')
      toolOptions.abortSignal?.removeEventListener('abort', onAbort)
      this.current = undefined
      this.startIdleTimer()
    }
  }

  private async failSandbox(error: unknown): Promise<SandboxFailure> {
    this.failure = new SandboxFailure(error)
    try {
      await this.options.onError?.({ error })
    } catch {
      return this.failure
    }
    return this.failure
  }

  private async feed(code: string, snippet: Snippet, toolOptions: ToolExecutionOptions<unknown>, replayed = false): Promise<unknown> {
    let session: MontySession
    try {
      session = await this.session(snippet.signal)
    } catch (error) {
      if (snippet.stopped !== undefined) {
        throw this.stoppedError(snippet, false)
      }
      return this.failSandbox(error)
    }
    if (snippet.stopped !== undefined) {
      if (snippet.stopped === 'deadline') {
        await this.releaseSession()
      }
      throw this.stoppedError(snippet, false)
    }

    let value: unknown
    let feedError: unknown
    let montyFailure: MontyError | undefined
    let fed = false
    let abandoned = false
    if (!replayed) {
      snippet.start()
    }
    const skipTypeCheck = this.options.typeCheck === 'off' || (this.options.typeCheck !== 'every-snippet' && this.passedTypeCheck)
    const settled = session
      .feedRun(code, {
        externalLookup: this.externalLookup(snippet, toolOptions),
        printCallback: snippet.printed.write,
        os: this.osCallback(snippet),
        skipTypeCheck,
      })
      .then(
        (result: unknown) => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error })
      )
    // Monty cannot interrupt a feed, and close() waits for it, so a snippet that keeps running after it is stopped
    // (catching each refused call in a loop, say) would hold this call and the queue. Stop waiting instead: refused
    // calls never reach a tool, and Monty's own limits bound what is left.
    const outcome = await Promise.race([settled, whenAborted(snippet.signal)])
    if (outcome === 'stopped') {
      abandoned = true
      this.abandonSession(session, settled)
    } else if (outcome.ok) {
      value = outcome.result
      fed = true
      this.passedTypeCheck = true
    } else {
      feedError = outcome.error
      montyFailure = findMontyError(feedError)
      // A snippet that failed at run time still passed type checking.
      this.passedTypeCheck ||= !(montyFailure instanceof MontyTypingError || montyFailure instanceof MontySyntaxError)
    }

    // Read again: the feed can stop the snippet, which the narrowing above does not see.
    const stopped = snippet.reason()
    if (stopped === 'closed' || stopped === 'aborted') {
      throw this.stoppedError(snippet, true)
    }
    if (stopped === 'deadline') {
      if (!abandoned) {
        await this.releaseSession()
      }
      const ran =
        montyFailure instanceof MontyRuntimeError
          ? `Runtime error:\n${snippet.printed.prependTo(this.cut(montyFailure.display('traceback')))}\n\n`
          : ''
      throw new Error(ran + this.stoppedError(snippet, true).message)
    }
    if (!fed) {
      if (montyFailure instanceof MontyShutdown && !replayed && snippet.callCount === 0) {
        await this.releaseSession()
        snippet.printed = new PrintCapture(this.limits.outputBytes)
        return this.feed(code, snippet, toolOptions, true)
      }
      snippet.stop('finished')
      const failure = this.describeFailure(montyFailure, snippet)
      if (failure === undefined || failure.reset) {
        await this.releaseSession()
      }
      if (failure === undefined) {
        return this.failSandbox(feedError)
      }
      throw new Error(failure.message + (replayed ? `\n\n${SESSION_RESET_MESSAGE}` : ''), {
        // The error keeps the whole message and traceback, and the AI SDK keeps this one with the run's steps.
        cause: traceError(feedError, this.errorBytes, true),
      })
    }
    const result = this.shapeResult(value, snippet, replayed)
    return replayed ? { result, sessionReset: SESSION_RESET_MESSAGE } : result
  }

  /** pydantic-ai's result shapes (`RunCodeExecution.build_tool_return`), checked against `limits.outputBytes`. */
  private shapeResult(value: unknown, snippet: Snippet, replayed: boolean): unknown {
    const { outputBytes } = this.limits
    const tooLarge = new Error(
      `The result is more than ${String(outputBytes)} bytes of JSON, over the limit for what one snippet returns. ` +
        'The code ran and its variables are still defined, so return a smaller value from them, such as a summary or fewer fields.' +
        (replayed ? `\n\n${SESSION_RESET_MESSAGE}` : '')
    )
    let result: unknown
    try {
      result = forModel(fromSandbox(value, outputBytes))
    } catch (error) {
      if (error instanceof ValueTooDeepError) {
        throw new Error(
          `The result is nested more than ${String(MAX_DEPTH)} levels deep, over the limit for what one snippet returns. ` +
            'The code ran and its variables are still defined, so return a flatter value from them.' +
            (replayed ? `\n\n${SESSION_RESET_MESSAGE}` : ''),
          { cause: error }
        )
      }
      throw error instanceof ValueTooLargeError ? tooLarge : error
    }
    // Printed output is already cut at the same cap, so the cap applies to the result on its own. The conversion's
    // budget only approximates JSON, so the exact size is checked too.
    if (byteLength(JSON.stringify(result ?? null)) > outputBytes) {
      throw tooLarge
    }
    const output = snippet.printed.output
    return output === '' ? (result ?? {}) : result === null || result === undefined ? { output } : { output, result }
  }

  // An exception message or traceback is as large as the code makes it, and the AI SDK sends the error to the model,
  // so it gets the same budget as a result.
  private cut(text: string): string {
    return cutMiddle(text, this.limits.outputBytes)
  }

  /** The message the model gets for a failed snippet, from pydantic-ai `CodeModeToolset._execute_code`. */
  private describeFailure(error: MontyError | undefined, snippet: Snippet): Failure | undefined {
    const { printed } = snippet
    if (error instanceof MontySyntaxError) {
      return { message: `Syntax error in code:\n${printed.prependTo(this.cut(error.display('traceback')))}`, reset: false }
    }
    if (error instanceof MontyTypingError) {
      // pydantic-ai resets here to drop the checkout's type-check stubs; this port skips checking per feed instead.
      return { message: `Type error in code:\n${printed.prependTo(this.cut(error.display()))}`, reset: false }
    }
    if (error instanceof MontyRuntimeError) {
      let message = `Runtime error:\n${printed.prependTo(this.cut(error.display('traceback')))}`
      const summary = error.display('msg')
      if (snippet.budgetExhausted || SANDBOX_LIMIT_MARKERS.some((marker) => summary.includes(marker))) {
        message += snippet.startedCalls()
      }
      const timedOut = isDurationExhausted(error)
      const outOfMemory = isMemoryExhausted(error)
      if (timedOut) {
        message += `\n\n${TIME_LIMIT_MESSAGE}`
      }
      if (outOfMemory) {
        message +=
          '\n\nThe code ran out of memory and was stopped, so the session was reset. Re-run any imports, ' +
          'recreate any state you need, and keep less data in memory at once.'
      }
      const reset = timedOut || outOfMemory
      if (error.exception.typeName === 'RuntimeError' && SUSPENSION_LIMIT.test(summary)) {
        message +=
          "\n\nIf this reports the sandbox session's suspension limit, its cumulative host-interaction budget is exhausted. " +
          'Further tool calls, OS callbacks, name lookups and future resolutions need a fresh session; revising the snippet ' +
          'does not replenish this budget. Pure Python using existing state may still work. Pass `restart: true` to start a ' +
          'fresh session; that discards all REPL variables, imports and definitions. Check the calls already started before ' +
          'continuing, and do not replay completed side effects.'
      }
      return { message, reset }
    }
    if (
      (error instanceof MontyCrashedError && error.timedOut) ||
      (error instanceof MontyDisconnectError && error.cause === 'turn_timeout')
    ) {
      return { message: TIME_LIMIT_MESSAGE + snippet.startedCalls(), reset: true }
    }
    if (error instanceof MontyDisconnectError) {
      return {
        message:
          (error.cause === 'session_timeout' || error.cause === 'idle_timeout'
            ? 'The sandbox session ended and its state is lost. Re-run any imports and recreate any state you need. '
            : 'The sandbox session ended unexpectedly and its state was lost. Recreate any state you need. ') +
          'Check any tool calls already started before continuing, and do not replay completed side effects.' +
          snippet.startedCalls(),
        reset: true,
      }
    }
    if (error instanceof MontyCrashedError) {
      return {
        message: `The code crashed the sandbox worker and the session was reset. Revise the code and try again.${snippet.startedCalls()}`,
        reset: true,
      }
    }
    return undefined
  }

  // Sleeps come to the host (`sleep: 'call_host'`), so the snippet's deadline also bounds them.
  private osCallback(snippet: Snippet): (name: string, args: unknown[]) => Promise<unknown> {
    return async (name, args) => {
      if (name !== 'time.sleep' && name !== 'asyncio.sleep') {
        return NOT_HANDLED
      }
      const seconds = Number(args[0])
      const left = Math.max(0, (snippet.deadline - Date.now()) / 1000)
      if (snippet.stopped !== undefined || seconds > left) {
        throw pythonError(
          'TimeoutError',
          `sleeping ${String(seconds)}s would exceed the ${timeoutSeconds(this.limits)}s this code may run; ${left.toFixed(1)}s left`
        )
      }
      if (snippet.pendingSleeps >= MAX_PENDING_SLEEPS) {
        throw pythonError(
          'RuntimeError',
          `Code mode allows ${String(MAX_PENDING_SLEEPS)} sleeps to wait at the same time and this snippet asked for more. ` +
            'Wait for some of them before starting others.'
        )
      }
      snippet.pendingSleeps += 1
      try {
        await untilAborted(sleep(seconds * 1000, undefined, { ref: false }), snippet.signal)
      } finally {
        snippet.pendingSleeps -= 1
      }
      return null
    }
  }

  // run_code's own context, from the call's `toolsContext.run_code`, carries per-call context for the nested tools.
  private nestedContexts(callContext: unknown): Record<string, unknown> | undefined {
    if (callContext === undefined || callContext === null) {
      return this.options.context
    }
    if (typeof callContext !== 'object' || Array.isArray(callContext)) {
      throw pythonError('TypeError', "run_code's context must be an object keyed by tool name.")
    }
    return { ...this.options.context, ...callContext }
  }

  private externalLookup(
    snippet: Snippet,
    toolOptions: ToolExecutionOptions<unknown>
  ): Record<string, (...args: unknown[]) => Promise<unknown>> {
    return Object.fromEntries(
      Object.keys(this.options.tools).map((toolName) => {
        const pythonName = this.pythonNames.get(toolName) ?? toolName
        const call = async (...args: unknown[]): Promise<unknown> => {
          const held = { bytes: 0 }
          try {
            return await this.callTool(toolName, pythonName, args, snippet, toolOptions, held)
          } catch (error) {
            // Every error leaves through here, also one that a schema or an onToolError function throws.
            throw sandboxError(error, this.errorBytes)
          } finally {
            snippet.releaseArguments(held, held.bytes)
          }
        }
        // Monty finds the function by this name again when code uses a tool as a value, such as `f = search`.
        Object.defineProperty(call, 'name', { value: pythonName })
        return [pythonName, call]
      })
    )
  }

  // The model never sees more of an error than `outputBytes`, so sandbox code does not get more either.
  private get errorBytes(): number {
    return Math.min(this.limits.outputBytes, this.limits.toolOutputBytes)
  }

  /** One tool call from sandbox code, checked as the AI SDK checks a direct call, and then by code mode's limits. */
  private async callTool(
    toolName: string,
    pythonName: string,
    args: unknown[],
    snippet: Snippet,
    toolOptions: ToolExecutionOptions<unknown>,
    held: { bytes: number }
  ): Promise<unknown> {
    const { limits } = this
    const target = this.options.tools[toolName] as TOOLS[string]
    if (snippet.stopped !== undefined) {
      throw snippet.signal.reason as Error
    }
    // Reserved before anything awaits or converts, so calls started together by asyncio.gather cannot all pass the
    // check, and a call rejected for its arguments still spends budget: otherwise a loop that catches the error could
    // make the host convert large arguments without limit.
    if (snippet.callCount >= limits.toolCalls) {
      snippet.budgetExhausted = true
      throw pythonError(
        'RuntimeError',
        `Code mode allows ${String(limits.toolCalls)} nested tool calls per \`run_code\` call and this snippet asked for more. ` +
          'Call fewer tools, for example by filtering the inputs first, or split the work across several `run_code` calls.'
      )
    }
    snippet.callCount += 1
    const toolCallId = `${snippet.id}__${String(snippet.callCount)}`
    const kwargs = schemaArgNames(keywordArguments(pythonName, args, limits.toolInputBytes), this.schemaArgNames.get(pythonName))

    const inputJson = JSON.stringify(kwargs)
    if (byteLength(inputJson) > limits.toolInputBytes) {
      throw pythonError('ValueError', toolInputTooLarge(pythonName, limits.toolInputBytes))
    }
    const inputBytes = byteLength(inputJson)
    if (snippet.toolBytes + inputBytes > limits.toolBytes) {
      snippet.budgetExhausted = true
      throw pythonError(
        'RuntimeError',
        `The arguments to ${pythonName}() need more than ${toolBytesLeft(limits.toolBytes)}, so it did not run. ${USE_FEWER_BYTES}`
      )
    }
    // Before the validation, because calls that validate at the same time all have their copy before any of them ends.
    const copyMemory = canCopy(target.inputSchema) ? copiedKeyMemory(inputJson) : 0
    snippet.holdArguments(held, argumentMemory(inputJson) + copyMemory, pythonName)
    snippet.toolBytes += inputBytes
    const unsupported = unsupportedInput(kwargs)
    if (unsupported !== undefined) {
      throw pythonError('ValueError', `The arguments to ${pythonName}() ${unsupported}.`)
    }
    const validated = await untilAborted(validate(target.inputSchema, kwargs), snippet.signal)
    if (!validated.success) {
      throw pythonError('ValueError', `Invalid arguments for ${pythonName}(): ${validated.message}`)
    }
    const input = validated.value
    if (input === kwargs) {
      snippet.releaseArguments(held, copyMemory)
    }
    const contexts = this.nestedContexts(toolOptions.context)
    // Own properties only, as the AI SDK reads them: a tool named `toString` must not get Object.prototype's.
    let toolContext: unknown = contexts !== undefined && Object.hasOwn(contexts, toolName) ? contexts[toolName] : undefined
    if (target.contextSchema !== undefined) {
      const context = await untilAborted(validate(target.contextSchema, toolContext), snippet.signal)
      if (!context.success) {
        // A direct call fails for the developer here. The message can contain the context, which is not for the model.
        this.reportToDeveloper('run_code context is invalid for {tool_name}', new Error(context.message), toolName, toolCallId)
        throw pythonError(
          'ValueError',
          `The application gave ${pythonName}() an invalid context, so it cannot run. Changing the code does not help.`
        )
      }
      toolContext = context.value
    }

    const record: StartedCall = { toolName, inputPreview: preview(input), status: 'running' }
    const decision = await untilAborted(
      decideApproval(
        this.options.approval as ToolApprovalConfiguration<TOOLS, RUNTIME_CONTEXT> | undefined,
        {
          tools: this.options.tools,
          toolsContext: contexts ?? {},
          runtimeContext: this.options.runtimeContext as RUNTIME_CONTEXT,
        },
        { toolName, toolCallId, input, messages: toolOptions.messages, toolContext, tool: target }
      ).catch((error: unknown) => this.approvalFailed(error, toolName, toolCallId)),
      snippet.signal
    )
    if (!decision.approved) {
      record.status = 'denied'
      snippet.calls.push(record)
      const reason = decision.reason === undefined ? '' : ` ${decision.reason}`
      throw pythonError(
        'RuntimeError',
        decision.needsUser
          ? `Tool '${toolName}' needs a person to approve it, and code mode cannot ask for approval from inside the sandbox.${reason}`
          : `Tool '${toolName}' call denied:${reason === '' ? ' denied by the approval policy' : reason}`
      )
    }

    await this.slots.acquire(snippet.signal)
    // A tool that ignores its abort signal keeps running after the sandbox stops waiting for it, so its slot is
    // held until the tool itself settles, and the cap covers every run_code call of this instance.
    let released = false
    const releaseOnce = (): void => {
      if (!released) {
        released = true
        this.slots.release()
      }
    }
    const call: { running?: Promise<unknown> } = {}
    let failure: { error: unknown } | undefined
    snippet.calls.push(record)
    try {
      return await this.traced(
        { tool_name: toolName, tool_call_id: toolCallId, ...(this.options.telemetry?.recordInputs === false ? {} : { arguments: input }) },
        async () => {
          let output: unknown
          try {
            // Approval, validation or a free slot can take long enough for the snippet to stop meanwhile.
            snippet.signal.throwIfAborted()
            const running = this.execute(target, input, { ...toolOptions, toolCallId, context: toolContext, abortSignal: snippet.signal })
            call.running = running
            running.then(releaseOnce, releaseOnce)
            output = await untilAborted(running, snippet.signal)
          } catch (error) {
            record.status = 'failed'
            // Inside the span callback, so the span records the replacement and never the original message.
            failure = { error: snippet.stopped === undefined ? this.replaceToolError(error, { toolName, toolCallId, input }) : error }
            throw traceError(failure.error, this.errorBytes)
          }
          // The tool returned, so a value that has no JSON form is reported as such and not as a tool error.
          record.status = 'returned'
          let json: string
          const left = limits.toolBytes - snippet.toolBytes
          try {
            json = toolOutputJson(output, Math.min(limits.toolOutputBytes, left))
          } catch (error) {
            if (error instanceof ValueTooLargeError && left < limits.toolOutputBytes) {
              snippet.budgetExhausted = true
              record.outputPreview = '<over the total limit>'
              throw pythonError(
                'RuntimeError',
                `${pythonName}() returned more than ${toolBytesLeft(limits.toolBytes)}. ` +
                  `The call ran, so do not repeat it to get the same result. ${USE_FEWER_BYTES}`
              )
            }
            if (error instanceof ValueTooLargeError) {
              record.outputPreview = `<more than ${String(limits.toolOutputBytes)} bytes, over the limit>`
              throw pythonError(
                'ValueError',
                `${pythonName}() returned more than ${String(limits.toolOutputBytes)} bytes of JSON, over the limit for one call. ` +
                  'The call ran, so do not repeat it to get the same result.'
              )
            }
            const reason =
              error instanceof ValueTooDeepError
                ? `it is nested more than ${String(MAX_DEPTH)} levels deep`
                : error instanceof RangeError
                  ? 'it is nested too deeply or contains itself'
                  : validationMessage(error)
            record.outputPreview = '<not JSON>'
            throw pythonError(
              'ValueError',
              `${pythonName}() returned a value that cannot be sent to the sandbox as JSON: ${reason}. ` +
                'The call ran, so do not repeat it to get the same result.'
            )
          }
          snippet.toolBytes += byteLength(json)
          record.outputPreview = preview(JSON.parse(json))
          return snippet.results.hold(json, pythonName)
        }
      )
    } catch (error) {
      // The span's copy can leave out text that the sandbox may see.
      throw failure === undefined ? error : failure.error
    } finally {
      if (call.running === undefined) {
        releaseOnce()
      }
    }
  }

  private async traced(attributes: Record<string, unknown>, call: () => Promise<unknown>): Promise<unknown> {
    return this.options.telemetry?.isEnabled === false ? call() : logfire.span('run_code called {tool_name}', attributes, {}, call)
  }

  private async execute(target: TOOLS[string], input: unknown, options: ToolExecutionOptions<unknown>): Promise<unknown> {
    const execute = target.execute as (input: unknown, options: ToolExecutionOptions<unknown>) => unknown
    const result = execute(input, options)
    if (isAsyncIterable(result)) {
      // A streaming tool's last value is its result, as for a direct call.
      let last: unknown
      for await (const value of result) {
        last = value
      }
      return last
    }
    return await result
  }

  private replaceToolError(error: unknown, call: ToolErrorCall): unknown {
    try {
      const replacement: unknown = this.options.onToolError?.(error, call)
      // Untyped code can return anything else, such as a promise, which must not hide the original error.
      return typeof replacement === 'string' || replacement instanceof Error ? replacement : error
    } catch (failure) {
      return failure
    }
  }

  // With `toolApproval`, an error in the policy ends the run and only the developer sees it. Its text can describe the
  // policy's own systems, so sandbox code learns only that the call was denied, and the trace keeps the cause.
  private approvalFailed(error: unknown, toolName: string, toolCallId: string): ApprovalDecision {
    this.reportToDeveloper('run_code approval failed for {tool_name}', error, toolName, toolCallId)
    return { approved: false, reason: 'the approval policy failed.', needsUser: false }
  }

  /** For a failure of the application's own configuration, whose text must not reach the sandbox or the model. */
  private reportToDeveloper(message: string, error: unknown, toolName: string, toolCallId: string): void {
    if (this.options.telemetry?.isEnabled === false) {
      return
    }
    const recorded = traceError(error, this.errorBytes)
    logfire.reportError(message, recorded instanceof Error ? recorded : new Error(String(recorded)), {
      tool_name: toolName,
      tool_call_id: toolCallId,
    })
  }

  private async pool(): Promise<Sandboxes> {
    const { sandboxes } = this.options
    // The transport's per-turn deadline must outlast the snippet's own limit, so the model gets the time-limit
    // message rather than a dropped connection (pydantic-ai `_REMOTE_TURN_SLACK_SECS`).
    this.poolPromise ??=
      sandboxes === undefined ? agentSandboxes({ requestTimeout: this.limits.timeout / 1000 + 10 }) : Promise.resolve(sandboxes)
    try {
      return await this.poolPromise
    } catch (error) {
      this.poolPromise = undefined
      throw error
    }
  }

  private async session(signal: AbortSignal): Promise<MontySession> {
    // Calls run one at a time, so a checkout that an earlier call left here has finished.
    if (this.sessionPromise !== undefined) {
      return this.sessionPromise
    }
    const checkout = this.checkout(signal)
    this.sessionPromise = checkout
    try {
      // A pool with no free sandbox can hold a checkout for as long as other runs use theirs.
      return await untilAborted(checkout, signal)
    } catch (error) {
      this.sessionPromise = undefined
      // Nobody waits for the sandbox any more, so it goes back when it arrives.
      checkout.then(async (session) => session.close()).catch(() => undefined)
      throw error
    }
  }

  private async checkout(signal: AbortSignal): Promise<MontySession> {
    const typeCheck = this.options.typeCheck !== 'off'
    return otelContext.with(this.traceContext, async () => {
      signal.throwIfAborted()
      const pool = await this.pool()
      signal.throwIfAborted()
      const options: RemoteCheckoutOptions = {
        // Without it, ASB keeps a closed session for 7 days, with any data the tools returned.
        ephemeral: true,
        scriptName: 'run_code.py',
        typeCheck,
        ...(typeCheck ? { typeCheckStubs: this.typeCheckStubs } : {}),
        limits: {
          maxFeedDurationSecs: this.limits.timeout / 1000,
          maxMemory: this.limits.memory,
          maxSuspensions: this.limits.suspensions,
          // Sandbox sleeps do not count toward maxFeedDurationSecs, so they get their own cap.
          ...(this.osPolicy.sleep === 'system' ? { maxTotalSleepSecs: this.limits.timeout / 1000 } : {}),
        },
        osPolicy: this.osPolicy,
      }
      try {
        return await pool.checkout(options)
      } catch (error) {
        const refusal = findMontyError(error)
        if (
          !(refusal instanceof MontyRefusedError) ||
          refusal.statusCode === 'UNAUTHENTICATED' ||
          refusal.statusCode === 'PERMISSION_DENIED' ||
          !['caller_cap', 'capacity', 'worker_unavailable'].some((cause) => cause === refusal.cause)
        ) {
          throw error
        }
        await sleep(100, undefined, { signal })
        signal.throwIfAborted()
        return pool.checkout(options)
      }
    })
  }

  /** Drops a session whose feed is still running; it closes itself once the feed settles. */
  private abandonSession(session: MontySession, settled: Promise<unknown>): void {
    this.sessionPromise = undefined
    this.passedTypeCheck = false
    settled.then(async () => session.close()).catch(() => undefined)
  }

  private async releaseSession(): Promise<void> {
    const session = this.sessionPromise
    this.sessionPromise = undefined
    this.passedTypeCheck = false
    if (session === undefined) {
      return
    }
    try {
      await (await session).close()
    } catch {
      // A session that crashed or never opened has nothing left to release.
    }
  }

  private startIdleTimer(): void {
    if (this.closing !== undefined || this.sessionPromise === undefined || !Number.isFinite(this.idleTimeout)) {
      return
    }
    this.idleTimer = setTimeout(
      () => {
        this.idleTimer = undefined
        if (this.current === undefined && this.closing === undefined) {
          this.expired = true
          this.releaseSession().catch(() => undefined)
        }
      },
      Math.min(this.idleTimeout, 2 ** 31 - 1)
    )
    this.idleTimer.unref()
  }

  private clearIdleTimer(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }
}
