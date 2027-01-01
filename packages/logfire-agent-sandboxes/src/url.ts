/**
 * Validates explicit and derived Agent Sandboxes URLs for `agentSandboxes`.
 *
 * The client opens its gRPC session stream at the root of this URL, so the URL keeps no path.
 */
import { AgentSandboxError } from './errors'

export function agentSandboxesUrl(baseUrl: string): string {
  const url = baseUrl.replace(/\/+$/u, '')
  if (!URL.canParse(url) || !/^https?:\/\/[^/\\?#\s]+$/iu.test(url)) {
    throw new AgentSandboxError(
      'Agent Sandboxes URL must use http://<host> or https://<host> with no path, query or fragment. ' +
        'Remove any path, such as the old /monty-ws/, from `url`, LOGFIRE_BASE_URL, or the credentials file.'
    )
  }
  return url
}
