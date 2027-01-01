import { LogfireAPIClient } from 'logfire/datasets'
import type { LogfireAPIClientOptions } from 'logfire/datasets'

import { readLocalProjectCredentials, resolveCredentialsDir, selfHostedUrl } from './credentials'

export * from 'logfire/datasets'

export interface CreateLogfireAPIClientOptions {
  apiKey?: string
  baseUrl?: string
  fetch?: typeof fetch
  timeoutMs?: number
}

export function createLogfireAPIClient(options: CreateLogfireAPIClientOptions = {}): LogfireAPIClient {
  const apiKey = nonBlank(options.apiKey) ?? readNonEmptyEnv('LOGFIRE_API_KEY')
  const baseUrl = nonBlank(options.baseUrl) ?? readNonEmptyEnv('LOGFIRE_BASE_URL') ?? linkedSelfHostedUrl()
  const clientOptions: LogfireAPIClientOptions = {
    apiKey: apiKey ?? '',
  }
  if (baseUrl !== undefined) {
    clientOptions.baseUrl = baseUrl
  }
  if (options.fetch !== undefined) {
    clientOptions.fetch = options.fetch
  }
  if (options.timeoutMs !== undefined) {
    clientOptions.timeoutMs = options.timeoutMs
  }
  return new LogfireAPIClient(clientOptions)
}

/** An API key of a self-hosted project must not go to the cloud because only the credentials file has the address. */
function linkedSelfHostedUrl(): string | undefined {
  return selfHostedUrl(readLocalProjectCredentials(resolveCredentialsDir(undefined, process.env))?.logfire_api_url)
}

function readNonEmptyEnv(key: string): string | undefined {
  return nonBlank(process.env[key])
}

function nonBlank(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value
}
