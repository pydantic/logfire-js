import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { AgentSandboxError } from './errors'

/**
 * The URL of the self-hosted project that the credentials file names, so that its API key does not go to the cloud.
 * Undefined for a cloud project, because an API key names its own cloud region.
 */
export function linkedSelfHostedUrl(): string | undefined {
  const directory = process.env['LOGFIRE_CREDENTIALS_DIR']
  const path = join(directory === undefined || directory.trim() === '' ? '.logfire' : directory, 'logfire_credentials.json')
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return undefined
    }
    throw new AgentSandboxError(`Cannot read the credentials file: ${path}`, { cause: error })
  }
  const url = readUrl(text)
  if (url === undefined) {
    throw new AgentSandboxError(`Invalid credentials file: ${path}`)
  }
  return /(^|\.)pydantic\.(dev|info)$/u.test(new URL(url).hostname) ? undefined : url
}

function readUrl(text: string): string | undefined {
  try {
    const url = (JSON.parse(text) as { logfire_api_url?: unknown } | null)?.logfire_api_url
    return typeof url === 'string' && /^\s*https?:\/\//iu.test(url) && URL.canParse(url) ? url.trim() : undefined
  } catch {
    return undefined
  }
}
