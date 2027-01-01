/**
 * Connects Node.js applications to Logfire Agent Sandboxes through Monty's remote pool.
 * `agentSandboxes` accepts `AgentSandboxesOptions`, adds authentication and tracing,
 * validates the server URL, and wraps connection and checkout failures in exported
 * `AgentSandboxError` subclasses with their original errors as causes.
 */
import type { MontyRemoteOptions } from '@pydantic/monty'

import { context, propagation } from '@opentelemetry/api'
import { MontyRefusedError, MontyRemote } from '@pydantic/monty'
import { resolveBaseUrl } from 'logfire'

import { AgentSandboxConnectionError, AgentSandboxError, AgentSandboxRefusedError } from './errors'
import { linkedSelfHostedUrl } from './linkedProject'
import { agentSandboxesUrl } from './url'

export { AgentSandboxConnectionError, AgentSandboxError, AgentSandboxRefusedError } from './errors'

export interface AgentSandboxesOptions extends MontyRemoteOptions {
  /**
   * A Logfire API key with the `project:execute_agent_sandboxes` scope.
   * Defaults to the `LOGFIRE_API_KEY` environment variable.
   */
  apiKey?: string
  /**
   * The `https://` or `http://` URL of the sandboxes server, with no path, query, or fragment.
   * Defaults to `LOGFIRE_BASE_URL`, then to the self-hosted project in the credentials file, then to the
   * Logfire region the API key belongs to.
   */
  url?: string
}

// gRPC servers commonly limit all metadata of a call to 8 KB.
const MAX_PROPAGATED_VALUE_LENGTH = 8192

type Metadata = () => Record<string, string> | Promise<Record<string, string>>

/**
 * Connects to Logfire Agent Sandboxes, remote Pydantic Monty workers hosted by Logfire.
 *
 * Resolves to a `MontyRemote` pool from `@pydantic/monty`; check out sessions from it:
 *
 * ```ts
 * await using pool = await agentSandboxes()
 * await using session = await pool.checkout()
 * const result = await session.feedRun('1 + 1') // 2
 * ```
 *
 * No connection is made until a session is checked out. The current trace context is sent
 * with each checkout, so the spans Logfire records for the session join the caller's trace.
 * OpenTelemetry baggage is not sent; add it through `metadata` if a session needs it.
 * Checkout refusals raise `AgentSandboxRefusedError`, and other connection or checkout failures
 * raise `AgentSandboxConnectionError`. Both preserve the original error as `cause`. Refusals add
 * Logfire hints for authentication, permissions, and capacity. Configuration failures raise
 * `AgentSandboxError`. Operations on a checked-out session keep their original error types.
 *
 * Omitted pool options use the defaults of the installed `@pydantic/monty` version.
 * `metadata` results (or those of `connectHeaders`, its deprecated former name) are merged over
 * the Logfire `authorization` metadata and win on conflicts. Names match case-insensitively.
 */
export async function agentSandboxes(options: AgentSandboxesOptions = {}): Promise<MontyRemote> {
  const { apiKey: passedApiKey, connectHeaders, metadata: passedMetadata, url: passedUrl, ...poolOptions } = options
  const apiKey = [passedApiKey?.trim(), process.env['LOGFIRE_API_KEY']?.trim()].find((key) => key !== undefined && key !== '')
  if (apiKey === undefined) {
    throw new AgentSandboxError(
      'Agent Sandboxes require a Logfire API key with the `project:execute_agent_sandboxes` scope. ' +
        'Set the LOGFIRE_API_KEY environment variable or pass `apiKey` to `agentSandboxes()`.'
    )
  }
  if (passedMetadata !== undefined && connectHeaders !== undefined) {
    throw new AgentSandboxError('Agent Sandboxes require `metadata`, not `connectHeaders` as well.')
  }
  const userMetadata: Metadata | undefined = passedMetadata ?? connectHeaders
  const envUrl = process.env['LOGFIRE_BASE_URL']?.trim()
  const projectUrl = passedUrl === undefined && (envUrl === undefined || envUrl === '') ? linkedSelfHostedUrl() : undefined
  const url = agentSandboxesUrl(passedUrl ?? resolveBaseUrl(process.env, projectUrl, apiKey))

  const metadata = async (): Promise<Record<string, string>> => {
    const carrier: Record<string, string> = {}
    // Baggage is the application's own data about its callers, and the spans of a session do not need it.
    propagation.inject(propagation.deleteBaggage(context.active()), carrier)
    const result = lowercaseNames({ ...sendableEntries(carrier), authorization: `Bearer ${apiKey}` })
    // gRPC metadata names are lowercase, so lowercasing the user's names lets them replace the Logfire entries.
    return userMetadata === undefined ? result : { ...result, ...lowercaseNames(await userMetadata()) }
  }

  const pool = await MontyRemote.create(url, { ...poolOptions, metadata }).catch((error: unknown) => {
    throw wrapError(url, error)
  })
  const checkout = pool.checkout.bind(pool)
  pool.checkout = async (...args) => {
    try {
      return await checkout(...args)
    } catch (error) {
      throw wrapError(url, error)
    }
  }
  return pool
}

function wrapError(url: string, error: unknown): AgentSandboxError {
  return error instanceof MontyRefusedError ? new AgentSandboxRefusedError(error) : new AgentSandboxConnectionError(url, error)
}

/**
 * What gRPC can carry. A checkout matters more than continuing the trace, which is what the other values are for.
 */
function sendableEntries(carrier: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(carrier).filter(([, value]) => value.length <= MAX_PROPAGATED_VALUE_LENGTH && /^[ -~]*$/u.test(value))
  )
}

function lowercaseNames(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).map(([name, value]) => [name.toLowerCase(), value]))
}
