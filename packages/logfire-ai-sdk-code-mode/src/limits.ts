/** Caps on what one `codeMode()` instance lets sandbox code do. Every field is optional. */
export interface CodeModeLimits {
  /**
   * Milliseconds of wall-clock time per snippet, including time spent waiting on tools and sleeping (default 30,000).
   * Also Monty's execution-time limit for the snippet's own code.
   */
  timeout?: number
  /** Nested tool calls per snippet (default 100). Calls past the budget fail without reaching the tool. */
  toolCalls?: number
  /** Tool calls running on the host at the same time (default 8). More calls wait for a free slot. */
  concurrentToolCalls?: number
  /**
   * Bytes of JSON result sent to the model per snippet, and separately bytes of printed output (default 64,000).
   * A larger result fails with a message asking for a smaller one; printed output and error messages are cut.
   */
  outputBytes?: number
  /** Bytes of source per snippet (default 100,000). */
  codeBytes?: number
  /** Bytes of JSON arguments per nested call (default 1,000,000). */
  toolInputBytes?: number
  /** Bytes of JSON result per nested call (default 10,000,000). */
  toolOutputBytes?: number
  /**
   * Bytes of JSON arguments and results of all nested calls in one snippet together (default 100,000,000, or
   * `toolInputBytes` plus `toolOutputBytes` when that is more). The host holds results until the code awaits them.
   * Small objects and lists can need far more memory than their JSON, so the arguments of calls that run together, and
   * the results that arrive together, may also need at most about 1 GB of memory, or 10 times this limit or 30 times `toolOutputBytes` when that is more.
   */
  toolBytes?: number
  /** Bytes of sandbox heap (default 256 MiB). */
  memory?: number
  /**
   * Host interactions per session, which every tool call, sleep and future resolution uses (default 10,000).
   * Monty's own default of 1,000 would end a long agent run partway through.
   * Logfire Agent Sandboxes has its own limit of 1,000 function calls per session.
   */
  suspensions?: number
}

export type ResolvedLimits = Required<CodeModeLimits>

const DEFAULT_LIMITS: ResolvedLimits = {
  timeout: 30_000,
  toolCalls: 100,
  concurrentToolCalls: 8,
  outputBytes: 64_000,
  codeBytes: 100_000,
  toolInputBytes: 1_000_000,
  toolOutputBytes: 10_000_000,
  toolBytes: 100_000_000,
  memory: 256 * 1024 * 1024,
  suspensions: 10_000,
}

// The longest delay a timer holds. A longer one fires at once.
const MAX_TIMEOUT = 2 ** 31 - 1

// These become counts or Monty's unsigned integer limits; a fraction would be truncated or rejected later.
const INTEGER_LIMITS: ReadonlySet<string> = new Set(['toolCalls', 'concurrentToolCalls', 'memory', 'suspensions'])

export function resolveLimits(limits: CodeModeLimits = {}): ResolvedLimits {
  const resolved = { ...DEFAULT_LIMITS }
  for (const [key, value] of Object.entries(limits) as [string, unknown][]) {
    if (!(key in DEFAULT_LIMITS)) {
      throw new TypeError(`Unknown code mode limit "${key}". The limits are: ${Object.keys(DEFAULT_LIMITS).join(', ')}.`)
    }
    if (value === undefined) {
      continue
    }
    const valid =
      typeof value === 'number' && value > 0 && Number.isFinite(value) && (!INTEGER_LIMITS.has(key) || Number.isSafeInteger(value))
    if (!valid) {
      const kind = INTEGER_LIMITS.has(key) ? 'a positive integer' : 'a positive number'
      throw new RangeError(`The code mode limit "${key}" must be ${kind}, not ${JSON.stringify(value)}.`)
    }
    if (key === 'timeout' && value > MAX_TIMEOUT) {
      throw new RangeError(`The code mode limit "timeout" must be at most ${String(MAX_TIMEOUT)} milliseconds, not ${String(value)}.`)
    }
    resolved[key as keyof ResolvedLimits] = value
  }
  if (limits.toolBytes === undefined) {
    // An application that raised the limits for one call must not get a total below them.
    resolved.toolBytes = Math.max(resolved.toolBytes, resolved.toolInputBytes + resolved.toolOutputBytes)
  }
  return resolved
}
