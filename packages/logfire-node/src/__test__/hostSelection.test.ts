import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { configure, logfireConfig } from '../logfireConfig'
import { clearTelemetryEnv } from './loopbackCollector'

// Nothing starts: these tests only read which host each credential would go to.
vi.mock('../sdk', () => ({ start: vi.fn<() => void>() }))

describe('host selection', () => {
  let dataDir: string

  beforeEach(() => {
    clearTelemetryEnv()
    dataDir = mkdtempSync(join(tmpdir(), 'logfire-host-selection-'))
  })

  afterEach(() => {
    clearTelemetryEnv()
    rmSync(dataDir, { force: true, recursive: true })
  })

  function linkProject(apiUrl: string): void {
    writeFileSync(
      join(dataDir, 'logfire_credentials.json'),
      JSON.stringify({ logfire_api_url: apiUrl, project_name: 'p', project_url: `${apiUrl}/p`, token: 'write-token' })
    )
  }

  it.each(['', '  '])('treats a blank advanced.baseUrl (%j) as unset', (baseUrl) => {
    linkProject('https://logfire.example.com')
    configure({ advanced: { baseUrl }, apiKey: 'api-key', dataDir })

    expect(logfireConfig.traceExporterUrl).toBe('https://logfire.example.com/v1/traces')
    expect(logfireConfig.variablesBaseUrl).not.toBe('')
  })

  it('treats a blank variables.baseUrl as unset', () => {
    process.env['LOGFIRE_BASE_URL'] = 'https://logfire.example.com'
    configure({ apiKey: 'api-key', dataDir, variables: { baseUrl: ' ' } })

    expect(logfireConfig.variablesBaseUrl).toBe('https://logfire.example.com')
  })

  it('reads variables options with an undefined config as remote options', () => {
    process.env['LOGFIRE_BASE_URL'] = 'https://logfire.example.com'
    configure({ dataDir, variables: { apiKey: 'api-key', config: undefined } as never })

    expect(logfireConfig.apiKey).toBe('api-key')
    expect(logfireConfig.variablesBaseUrl).toBe('https://logfire.example.com')
  })

  it.each(['api-key', 'pylf_v1_us_abc'])('uses the self-hosted URL of the project credentials for the API key %s', (apiKey) => {
    linkProject('https://logfire.example.com')
    configure({ apiKey, dataDir })

    expect(logfireConfig.variablesBaseUrl).toBe('https://logfire.example.com')
  })

  it('leaves the region of an API key in charge when the project is on Logfire cloud', () => {
    linkProject('https://logfire-us.pydantic.dev')
    configure({ apiKey: 'pylf_v1_eu_abc', dataDir })

    expect(logfireConfig.traceExporterUrl).toBe('https://logfire-us.pydantic.dev/v1/traces')
    expect(logfireConfig.variablesBaseUrl).toBe('https://logfire-eu.pydantic.dev')
  })

  it('prefers LOGFIRE_BASE_URL to the URL of the project credentials', () => {
    process.env['LOGFIRE_BASE_URL'] = 'https://proxy.example.com'
    linkProject('https://logfire.example.com')
    configure({ apiKey: 'api-key', dataDir })

    expect(logfireConfig.variablesBaseUrl).toBe('https://proxy.example.com')
  })
})
