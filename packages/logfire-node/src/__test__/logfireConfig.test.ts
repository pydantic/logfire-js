import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { configureLogfireApi, Level, logfireApiConfig } from 'logfire'
import { shutdownVariables } from 'logfire/vars'

import { resolveCredentialsDir } from '../credentials'
import { configure, logfireConfig } from '../logfireConfig'

vi.mock('../sdk', () => ({
  start: vi.fn<() => void>(),
}))

describe('logfire config', () => {
  const originalApiKey = process.env['LOGFIRE_API_KEY']
  const originalBaseUrl = process.env['LOGFIRE_BASE_URL']
  const originalConsole = process.env['LOGFIRE_CONSOLE']
  const originalMinLevel = process.env['LOGFIRE_MIN_LEVEL']
  const originalSendToLogfire = process.env['LOGFIRE_SEND_TO_LOGFIRE']
  const originalLogfireServiceName = process.env['LOGFIRE_SERVICE_NAME']
  const originalLogfireServiceVersion = process.env['LOGFIRE_SERVICE_VERSION']
  const originalOtelServiceName = process.env['OTEL_SERVICE_NAME']
  const originalOtelServiceVersion = process.env['OTEL_SERVICE_VERSION']
  const originalToken = process.env['LOGFIRE_TOKEN']
  const originalCredentialsDir = process.env['LOGFIRE_CREDENTIALS_DIR']
  const tmpDirs: string[] = []

  beforeEach(async () => {
    process.env['LOGFIRE_API_KEY'] = ''
    delete process.env['LOGFIRE_BASE_URL']
    delete process.env['LOGFIRE_CONSOLE']
    delete process.env['LOGFIRE_MIN_LEVEL']
    delete process.env['LOGFIRE_SEND_TO_LOGFIRE']
    delete process.env['LOGFIRE_SERVICE_NAME']
    delete process.env['LOGFIRE_SERVICE_VERSION']
    delete process.env['OTEL_SERVICE_NAME']
    delete process.env['OTEL_SERVICE_VERSION']
    delete process.env['LOGFIRE_TOKEN']
    delete process.env['LOGFIRE_CREDENTIALS_DIR']
    delete process.env['LOGFIRE_DISTRIBUTED_TRACING']
    delete process.env['LOGFIRE_PENDING_SPANS']
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    await shutdownVariables()
  })

  afterEach(async () => {
    if (originalApiKey === undefined) {
      process.env['LOGFIRE_API_KEY'] = ''
    } else {
      process.env['LOGFIRE_API_KEY'] = originalApiKey
    }
    if (originalBaseUrl === undefined) {
      delete process.env['LOGFIRE_BASE_URL']
    } else {
      process.env['LOGFIRE_BASE_URL'] = originalBaseUrl
    }
    if (originalConsole === undefined) {
      delete process.env['LOGFIRE_CONSOLE']
    } else {
      process.env['LOGFIRE_CONSOLE'] = originalConsole
    }
    if (originalMinLevel === undefined) {
      delete process.env['LOGFIRE_MIN_LEVEL']
    } else {
      process.env['LOGFIRE_MIN_LEVEL'] = originalMinLevel
    }
    if (originalSendToLogfire === undefined) {
      delete process.env['LOGFIRE_SEND_TO_LOGFIRE']
    } else {
      process.env['LOGFIRE_SEND_TO_LOGFIRE'] = originalSendToLogfire
    }
    if (originalLogfireServiceName === undefined) {
      delete process.env['LOGFIRE_SERVICE_NAME']
    } else {
      process.env['LOGFIRE_SERVICE_NAME'] = originalLogfireServiceName
    }
    if (originalLogfireServiceVersion === undefined) {
      delete process.env['LOGFIRE_SERVICE_VERSION']
    } else {
      process.env['LOGFIRE_SERVICE_VERSION'] = originalLogfireServiceVersion
    }
    if (originalOtelServiceName === undefined) {
      delete process.env['OTEL_SERVICE_NAME']
    } else {
      process.env['OTEL_SERVICE_NAME'] = originalOtelServiceName
    }
    if (originalOtelServiceVersion === undefined) {
      delete process.env['OTEL_SERVICE_VERSION']
    } else {
      process.env['OTEL_SERVICE_VERSION'] = originalOtelServiceVersion
    }
    if (originalToken === undefined) {
      delete process.env['LOGFIRE_TOKEN']
    } else {
      process.env['LOGFIRE_TOKEN'] = originalToken
    }
    if (originalCredentialsDir === undefined) {
      delete process.env['LOGFIRE_CREDENTIALS_DIR']
    } else {
      process.env['LOGFIRE_CREDENTIALS_DIR'] = originalCredentialsDir
    }
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { force: true, recursive: true })
    }
    Object.assign(logfireConfig, {
      authorizationHeaders: {},
      baggage: {
        spanAttributes: [],
      },
      baseUrl: '',
      console: false,
      dataDir: '.logfire',
      jsonSchema: 'rich',
      logsExporterUrl: '',
      metricExporterUrl: '',
      minLevel: undefined,
      resourceAttributes: {},
      sendToLogfire: false,
      serviceName: undefined,
      serviceVersion: undefined,
      token: '',
      traceExporterUrl: '',
    })
    configureLogfireApi({ baggage: { spanAttributes: [] }, jsonSchema: 'rich', minLevel: null })
    await shutdownVariables()
  })

  it('configures an explicit remote provider with apiKey', () => {
    configure({
      advanced: { baseUrl: 'https://example.com' },
      apiKey: 'lf-api-key',
      variables: {
        polling: false,
        sse: false,
      },
    })

    expect(logfireConfig.apiKey).toBe('lf-api-key')
    expect(logfireConfig.variables).toEqual({ polling: false, sse: false })
    expect(logfireConfig.variablesBaseUrl).toBe('https://example.com')
  })

  it('reads LOGFIRE_API_KEY for remote variables', () => {
    process.env['LOGFIRE_API_KEY'] = ' lf-env-api-key\n'

    configure({
      advanced: { baseUrl: 'https://example.com' },
      variables: {
        polling: false,
        sse: false,
      },
    })

    expect(logfireConfig.apiKey).toBe('lf-env-api-key')
    expect(logfireConfig.variables).toEqual({ polling: false, sse: false })
    expect(logfireConfig.variablesBaseUrl).toBe('https://example.com')
  })

  it('treats a blank LOGFIRE_API_KEY as missing for remote variables', () => {
    process.env['LOGFIRE_API_KEY'] = '  '

    expect(() => {
      configure({ variables: {} })
    }).toThrow('Remote variables require an API key. Set LOGFIRE_API_KEY or pass apiKey to configure().')
  })

  it.each(['  ', 'pylf_v1_us_env123'])('uses the provider API key and its region with LOGFIRE_API_KEY=%j', (envKey) => {
    process.env['LOGFIRE_API_KEY'] = envKey

    configure({ variables: { apiKey: ' pylf_v1_eu_option123 ', polling: false, sse: false } })

    expect(logfireConfig.apiKey).toBe('pylf_v1_eu_option123')
    expect(logfireConfig.variablesBaseUrl).toBe('https://logfire-eu.pydantic.dev')
  })

  it('stores local and disabled variables config explicitly', () => {
    const localVariables = {
      config: {
        variables: {},
      },
    }
    configure({
      variables: localVariables,
    })
    expect(logfireConfig.variables).toEqual(localVariables)

    configure({ variables: false })
    expect(logfireConfig.variables).toBe(false)
  })

  it('stores configured resource attributes', () => {
    const resourceAttributes = {
      'app.installation.id': 'install-123',
      'service.namespace': 'my-company',
    }

    configure({ resourceAttributes })

    expect(logfireConfig.resourceAttributes).toBe(resourceAttributes)
  })

  it('masks mysql2 statement literals by default', () => {
    configure({})

    expect(logfireConfig.nodeAutoInstrumentations).toEqual({
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-mysql2': { maskStatement: true },
    })
  })

  it('keeps mysql2 masking when a custom auto-instrumentation map omits it', () => {
    configure({
      nodeAutoInstrumentations: {
        '@opentelemetry/instrumentation-http': { enabled: false },
        '@opentelemetry/instrumentation-mysql2': { enabled: true },
      },
    })

    expect(logfireConfig.nodeAutoInstrumentations).toEqual({
      '@opentelemetry/instrumentation-http': { enabled: false },
      '@opentelemetry/instrumentation-mysql2': { enabled: true, maskStatement: true },
    })
  })

  it('treats an undefined mysql2 maskStatement as unset', () => {
    // A JavaScript caller can forward an unset option, which `exactOptionalPropertyTypes` rejects.
    const forwardedConfig = { maskStatement: undefined } as unknown as { maskStatement?: boolean }
    configure({
      nodeAutoInstrumentations: {
        '@opentelemetry/instrumentation-mysql2': forwardedConfig,
      },
    })

    expect(logfireConfig.nodeAutoInstrumentations).toEqual({
      '@opentelemetry/instrumentation-mysql2': { maskStatement: true },
    })
  })

  it('lets the auto-instrumentation map turn mysql2 masking off', () => {
    configure({
      nodeAutoInstrumentations: {
        '@opentelemetry/instrumentation-mysql2': { maskStatement: false },
      },
    })

    expect(logfireConfig.nodeAutoInstrumentations).toEqual({
      '@opentelemetry/instrumentation-mysql2': { maskStatement: false },
    })
  })

  it('passes jsonSchema config to the shared API', () => {
    configure({ jsonSchema: 'basic' })

    expect(logfireApiConfig.jsonSchema).toBe('basic')
    expect(logfireConfig.jsonSchema).toBe('basic')
  })

  it('reads OTEL service metadata when Logfire-specific environment variables are omitted', () => {
    process.env['OTEL_SERVICE_NAME'] = 'otel-service'
    process.env['OTEL_SERVICE_VERSION'] = '1.2.3'

    configure()

    expect(logfireConfig.serviceName).toBe('otel-service')
    expect(logfireConfig.serviceVersion).toBe('1.2.3')
  })

  it('ignores empty service metadata environment variables', () => {
    process.env['LOGFIRE_SERVICE_NAME'] = ' '
    process.env['LOGFIRE_SERVICE_VERSION'] = ''
    process.env['OTEL_SERVICE_NAME'] = 'otel-service'
    process.env['OTEL_SERVICE_VERSION'] = '1.2.3'

    configure()

    expect(logfireConfig.serviceName).toBe('otel-service')
    expect(logfireConfig.serviceVersion).toBe('1.2.3')

    process.env['LOGFIRE_SERVICE_NAME'] = ''
    process.env['LOGFIRE_SERVICE_VERSION'] = ' '
    process.env['OTEL_SERVICE_NAME'] = ''
    process.env['OTEL_SERVICE_VERSION'] = ' '

    configure()

    expect(logfireConfig.serviceName).toBeUndefined()
    expect(logfireConfig.serviceVersion).toBeUndefined()
  })

  it('lets LOGFIRE service metadata override OTEL service metadata', () => {
    process.env['LOGFIRE_SERVICE_NAME'] = 'logfire-service'
    process.env['LOGFIRE_SERVICE_VERSION'] = '2.0.0'
    process.env['OTEL_SERVICE_NAME'] = 'otel-service'
    process.env['OTEL_SERVICE_VERSION'] = '1.2.3'

    configure()

    expect(logfireConfig.serviceName).toBe('logfire-service')
    expect(logfireConfig.serviceVersion).toBe('2.0.0')
  })

  it('lets code service metadata override LOGFIRE and OTEL environment variables', () => {
    process.env['LOGFIRE_SERVICE_NAME'] = 'logfire-service'
    process.env['LOGFIRE_SERVICE_VERSION'] = '2.0.0'
    process.env['OTEL_SERVICE_NAME'] = 'otel-service'
    process.env['OTEL_SERVICE_VERSION'] = '1.2.3'

    configure({
      serviceName: 'code-service',
      serviceVersion: '3.0.0',
    })

    expect(logfireConfig.serviceName).toBe('code-service')
    expect(logfireConfig.serviceVersion).toBe('3.0.0')
  })

  it('preserves boolean console configuration compatibility', () => {
    configure({ console: true })
    expect(logfireConfig.console).toBe(true)

    configure({ console: false })
    expect(logfireConfig.console).toBe(false)
  })

  it('stores object-style console configuration', () => {
    const consoleConfig = {
      includeTags: false,
      includeTimestamps: false,
      minLevel: 'warning' as const,
    }

    configure({ console: consoleConfig })

    expect(logfireConfig.console).toBe(consoleConfig)
  })

  it('rejects invalid object-style console min levels during configure', () => {
    expect(() => {
      configure({
        console: {
          minLevel: 'warn' as never,
        },
      })
    }).toThrow('Invalid console.minLevel')

    expect(logfireConfig.console).toBe(false)
  })

  it('reads LOGFIRE_CONSOLE as boolean true when code config omits console', () => {
    process.env['LOGFIRE_CONSOLE'] = 'true'

    configure()

    expect(logfireConfig.console).toBe(true)
  })

  it('accepts the boolean env spellings the Python SDK accepts', () => {
    // `_check_bool` in the Python SDK lowercases and takes 1/true/t, so these have to work here.
    for (const value of ['TRUE', ' true ', '1', 't']) {
      process.env['LOGFIRE_CONSOLE'] = value
      configure()
      expect(logfireConfig.console).toBe(true)
    }
  })

  it('rejects LOGFIRE_CONSOLE values that are not booleans, including object-style config', () => {
    const value = '{"enabled":true}'
    process.env['LOGFIRE_CONSOLE'] = value

    // Object-style console config is still not supported through the env var. It now says so
    // rather than resolving to `false`, which reads as "console deliberately off".
    expect(() => {
      configure()
    }).toThrow(`Expected LOGFIRE_CONSOLE to be a boolean, got ${JSON.stringify(value)}`)
  })

  it('rejects a LOGFIRE_DISTRIBUTED_TRACING value that is not a boolean', () => {
    // The default is on, so a typo used to turn distributed tracing off without a word.
    process.env['LOGFIRE_DISTRIBUTED_TRACING'] = 'yes'

    expect(() => {
      configure()
    }).toThrow('Expected LOGFIRE_DISTRIBUTED_TRACING to be a boolean, got "yes"')
  })

  it('passes baggage span attributes config to the shared API', () => {
    configure({
      baggage: {
        spanAttributes: ['tenant'],
      },
    })

    expect(logfireConfig.baggage).toEqual({ spanAttributes: ['tenant'] })
    expect(logfireApiConfig.baggage).toEqual({ spanAttributes: ['tenant'] })
  })

  it('passes code minLevel config to the shared API', () => {
    configure({
      minLevel: 'warning',
    })

    expect(logfireApiConfig.minLevel).toBe(Level.Warning)
    expect(logfireConfig.minLevel).toBe(Level.Warning)
  })

  it('reads LOGFIRE_MIN_LEVEL when code config omits minLevel', () => {
    process.env['LOGFIRE_MIN_LEVEL'] = 'ERROR'

    configure()

    expect(logfireApiConfig.minLevel).toBe(Level.Error)
    expect(logfireConfig.minLevel).toBe(Level.Error)
  })

  it('lets code minLevel override LOGFIRE_MIN_LEVEL, including null reset', () => {
    process.env['LOGFIRE_MIN_LEVEL'] = 'error'

    configure({
      minLevel: null,
    })

    expect(logfireApiConfig.minLevel).toBeUndefined()
    expect(logfireConfig.minLevel).toBeUndefined()
  })

  it('warns and ignores invalid LOGFIRE_MIN_LEVEL values without dropping other shared API config', () => {
    process.env['LOGFIRE_MIN_LEVEL'] = 'verbose'
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      configure({
        baggage: {
          spanAttributes: ['tenant'],
        },
      })

      expect(warnSpy).toHaveBeenCalledWith('Invalid LOGFIRE_MIN_LEVEL value "verbose" ignored.')
      expect(logfireApiConfig.minLevel).toBeUndefined()
      expect(logfireConfig.minLevel).toBeUndefined()
      expect(logfireApiConfig.baggage).toEqual({ spanAttributes: ['tenant'] })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('ignores blank minimum levels and deployment environments', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.stubEnv('LOGFIRE_ENVIRONMENT', ' ')
    process.env['LOGFIRE_MIN_LEVEL'] = ' '
    try {
      configure({ sendToLogfire: false })

      expect(logfireConfig.minLevel).toBeUndefined()
      expect(logfireConfig.deploymentEnvironment).toBeUndefined()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      warn.mockRestore()
    }
  })

  it('supports a token provider without resolving it during configure', async () => {
    const tokenProvider = vi.fn<() => Promise<string>>().mockResolvedValue('Bearer user-token')

    configure({
      advanced: { baseUrl: 'https://proxy.example.com/' },
      token: tokenProvider,
    })

    expect(logfireConfig.sendToLogfire).toBe(true)
    expect(logfireConfig.baseUrl).toBe('https://proxy.example.com')
    expect(logfireConfig.traceExporterUrl).toBe('https://proxy.example.com/v1/traces')
    expect(logfireConfig.logsExporterUrl).toBe('https://proxy.example.com/v1/logs')
    expect(logfireConfig.metricExporterUrl).toBe('https://proxy.example.com/v1/metrics')
    expect(tokenProvider).not.toHaveBeenCalled()

    expect(typeof logfireConfig.authorizationHeaders).toBe('function')
    if (typeof logfireConfig.authorizationHeaders !== 'function') {
      throw new Error('expected authorization headers provider')
    }
    await expect(logfireConfig.authorizationHeaders()).resolves.toEqual({ Authorization: 'Bearer user-token' })
    expect(tokenProvider).toHaveBeenCalledTimes(1)
  })

  it('trims whitespace around the value a token provider returns', async () => {
    configure({
      advanced: { baseUrl: 'https://proxy.example.com' },
      token: () => 'pylf_v1_us_abc123\n',
    })

    if (typeof logfireConfig.authorizationHeaders !== 'function') {
      throw new Error('expected authorization headers provider')
    }
    await expect(logfireConfig.authorizationHeaders()).resolves.toEqual({ Authorization: 'pylf_v1_us_abc123' })
  })

  it('uses LOGFIRE_BASE_URL for a token provider', () => {
    process.env['LOGFIRE_BASE_URL'] = ' https://proxy.example.com/\n'

    configure({
      token: () => 'Bearer user-token',
    })

    expect(logfireConfig.baseUrl).toBe('https://proxy.example.com')
  })

  it('throws when a token provider has no explicit base URL', () => {
    expect(() => {
      configure({
        token: () => 'Bearer user-token',
      })
    }).toThrow('advanced.baseUrl or LOGFIRE_BASE_URL is required when token is a function.')
  })

  it('does not require a base URL for a token provider when sending is disabled', () => {
    configure({
      sendToLogfire: false,
      token: () => 'Bearer user-token',
    })

    expect(logfireConfig.sendToLogfire).toBe(false)
    expect(logfireConfig.baseUrl).toBe('')
  })

  it('treats a blank LOGFIRE_SEND_TO_LOGFIRE as unset', () => {
    process.env['LOGFIRE_SEND_TO_LOGFIRE'] = ''
    configure({ token: 'pylf_v1_eu_abc123' })

    expect(logfireConfig.sendToLogfire).toBe(true)
    expect(logfireConfig.traceExporterUrl).toBe('https://logfire-eu.pydantic.dev/v1/traces')

    process.env['LOGFIRE_SEND_TO_LOGFIRE'] = ' '
    configure({ advanced: { baseUrl: 'https://proxy.example.com' }, token: () => 'pylf_v1_eu_abc123' })

    expect(logfireConfig.sendToLogfire).toBe(true)
    expect(logfireConfig.baseUrl).toBe('https://proxy.example.com')

    const emptyDir = mkdtempSync(join(tmpdir(), 'logfire-config-'))
    tmpDirs.push(emptyDir)
    configure({ dataDir: emptyDir })

    expect(logfireConfig.sendToLogfire).toBe(false)
  })

  it('uses local project credentials when no explicit or environment token is set', () => {
    const dataDir = makeCredentialsDir({
      logfire_api_url: 'https://local.example.com/',
      project_name: 'local-project',
      project_url: 'https://example.com/project',
      token: 'local-token',
    })

    configure({ dataDir })

    expect(logfireConfig.dataDir).toBe(dataDir)
    expect(logfireConfig.token).toBe('local-token')
    expect(logfireConfig.baseUrl).toBe('https://local.example.com')
    expect(logfireConfig.sendToLogfire).toBe(true)
    expect(logfireConfig.authorizationHeaders).toEqual({ Authorization: 'local-token' })
  })

  it('uses local credentials with a blank export setting and honors an explicit opt-out', () => {
    const dataDir = makeCredentialsDir({
      logfire_api_url: 'https://local.example.com/',
      project_name: 'local-project',
      project_url: 'https://example.com/project',
      token: 'local-token',
    })

    process.env['LOGFIRE_SEND_TO_LOGFIRE'] = ''
    configure({ dataDir })
    expect(logfireConfig.sendToLogfire).toBe(true)
    expect(logfireConfig.traceExporterUrl).toBe('https://local.example.com/v1/traces')

    process.env['LOGFIRE_SEND_TO_LOGFIRE'] = 'false'
    configure({ dataDir })
    expect(logfireConfig.sendToLogfire).toBe(false)
  })

  it('lets explicit and environment tokens override local credentials', () => {
    const dataDir = makeCredentialsDir({
      logfire_api_url: 'https://local.example.com',
      project_name: 'local-project',
      project_url: 'https://example.com/project',
      token: 'local-token',
    })

    configure({ advanced: { baseUrl: 'https://explicit.example.com' }, dataDir, token: 'explicit-token' })

    expect(logfireConfig.token).toBe('explicit-token')
    expect(logfireConfig.baseUrl).toBe('https://explicit.example.com')

    process.env['LOGFIRE_TOKEN'] = 'env-token'
    process.env['LOGFIRE_BASE_URL'] = ' https://env.example.com/\n'
    configure({ dataDir })

    expect(logfireConfig.token).toBe('env-token')
    expect(logfireConfig.baseUrl).toBe('https://env.example.com')
  })

  it('treats a blank LOGFIRE_BASE_URL as unset', () => {
    process.env['LOGFIRE_BASE_URL'] = ''
    process.env['LOGFIRE_API_KEY'] = 'pylf_v1_eu_key'
    configure({ token: 'pylf_v1_eu_abc123' })

    expect(logfireConfig.traceExporterUrl).toBe('https://logfire-eu.pydantic.dev/v1/traces')
    expect(logfireConfig.variablesBaseUrl).toBe('https://logfire-eu.pydantic.dev')

    delete process.env['LOGFIRE_API_KEY']
    const dataDir = makeCredentialsDir({
      logfire_api_url: 'https://local.example.com',
      project_name: 'local-project',
      project_url: 'https://example.com/project',
      token: 'local-token',
    })
    configure({ dataDir })

    expect(logfireConfig.baseUrl).toBe('https://local.example.com')

    process.env['LOGFIRE_BASE_URL'] = ' '
    expect(() => {
      configure({ token: () => 'pylf_v1_eu_abc123' })
    }).toThrow('advanced.baseUrl or LOGFIRE_BASE_URL is required when token is a function.')
  })

  it('trims whitespace around a token before reading its region or sending it', () => {
    process.env['LOGFIRE_TOKEN'] = 'pylf_v1_eu_abc123\n'
    configure({})

    expect(logfireConfig.token).toBe('pylf_v1_eu_abc123')
    expect(logfireConfig.baseUrl).toBe('https://logfire-eu.pydantic.dev')
    expect(logfireConfig.authorizationHeaders).toEqual({ Authorization: 'pylf_v1_eu_abc123' })

    configure({ token: ' pylf_v1_eu_abc123 ' })

    expect(logfireConfig.token).toBe('pylf_v1_eu_abc123')
    expect(logfireConfig.baseUrl).toBe('https://logfire-eu.pydantic.dev')
  })

  it('treats a blank code token as unset and falls back to LOGFIRE_TOKEN, then local credentials', () => {
    process.env['LOGFIRE_TOKEN'] = 'pylf_v1_eu_env123'
    configure({ token: '  \n' })

    expect(logfireConfig.token).toBe('pylf_v1_eu_env123')
    expect(logfireConfig.baseUrl).toBe('https://logfire-eu.pydantic.dev')

    delete process.env['LOGFIRE_TOKEN']
    process.env['LOGFIRE_CREDENTIALS_DIR'] = makeCredentialsDir({
      logfire_api_url: 'https://local.example.com',
      project_name: 'local-project',
      project_url: 'https://example.com/project',
      token: 'local-token\n',
    })
    configure({ token: '' })

    expect(logfireConfig.token).toBe('local-token')
    expect(logfireConfig.baseUrl).toBe('https://local.example.com')
  })

  it('uses LOGFIRE_CREDENTIALS_DIR for local credentials', () => {
    const dataDir = makeCredentialsDir({
      logfire_api_url: 'https://env-dir.example.com',
      project_name: 'local-project',
      project_url: 'https://example.com/project',
      token: 'env-dir-token',
    })
    process.env['LOGFIRE_CREDENTIALS_DIR'] = dataDir

    configure()

    expect(logfireConfig.dataDir).toBe(dataDir)
    expect(logfireConfig.token).toBe('env-dir-token')
    expect(logfireConfig.baseUrl).toBe('https://env-dir.example.com')
  })

  it('treats blank data dir options and env vars as unset', () => {
    expect(resolveCredentialsDir('  ', {}, '/work')).toBe(join('/work', '.logfire'))
    expect(resolveCredentialsDir(undefined, { LOGFIRE_CREDENTIALS_DIR: '' }, '/work')).toBe(join('/work', '.logfire'))
    expect(resolveCredentialsDir('/custom', {}, '/work')).toBe('/custom')
  })

  it('throws for invalid local credentials only when no higher-precedence token exists', () => {
    const dataDir = makeTmpDir()
    writeFileSync(join(dataDir, 'logfire_credentials.json'), '{"token": 123}')

    expect(() => {
      configure({ dataDir })
    }).toThrow('Invalid credentials file')

    configure({ advanced: { baseUrl: 'https://explicit.example.com' }, dataDir, token: 'explicit-token' })

    expect(logfireConfig.token).toBe('explicit-token')
  })

  it('does not read invalid local credentials when sending is disabled', () => {
    const dataDir = makeTmpDir()
    writeFileSync(join(dataDir, 'logfire_credentials.json'), '{"token": 123}')

    configure({ dataDir, sendToLogfire: false })

    expect(logfireConfig.sendToLogfire).toBe(false)
    expect(logfireConfig.token).toBeUndefined()
    expect(logfireConfig.baseUrl).toBe('')
  })

  it('throws when explicit remote variables have no api key', () => {
    expect(() => {
      configure({
        variables: {
          polling: false,
          sse: false,
        },
      })
    }).toThrow('Remote variables require an API key')
  })

  describe('process hooks', () => {
    const allOn = { beforeExit: true, sigterm: true, uncaughtException: true, unhandledRejection: true }
    const allOff = { beforeExit: false, sigterm: false, uncaughtException: false, unhandledRejection: false }

    it('defaults to all listeners on', () => {
      configure({ sendToLogfire: false })
      expect(logfireConfig.processHooks).toEqual(allOn)
    })

    it('turns all listeners on with true', () => {
      configure({ advanced: { processHooks: true }, sendToLogfire: false })
      expect(logfireConfig.processHooks).toEqual(allOn)
    })

    it('turns all listeners off with false', () => {
      configure({ advanced: { processHooks: false }, sendToLogfire: false })
      expect(logfireConfig.processHooks).toEqual(allOff)
    })

    it('treats a missing key in the object form as on', () => {
      configure({ advanced: { processHooks: { sigterm: false } }, sendToLogfire: false })
      expect(logfireConfig.processHooks).toEqual({ ...allOn, sigterm: false })
    })

    it('keeps each key of the object form', () => {
      configure({
        advanced: { processHooks: { beforeExit: false, sigterm: true, uncaughtException: false, unhandledRejection: true } },
        sendToLogfire: false,
      })
      expect(logfireConfig.processHooks).toEqual({ beforeExit: false, sigterm: true, uncaughtException: false, unhandledRejection: true })
    })

    it('applies only the value of the latest configure call', () => {
      configure({ advanced: { processHooks: { sigterm: false } }, sendToLogfire: false })
      configure({ advanced: { processHooks: { unhandledRejection: false } }, sendToLogfire: false })
      expect(logfireConfig.processHooks).toEqual({ ...allOn, unhandledRejection: false })
    })
  })

  describe('pending spans', () => {
    it('defaults to true when neither the option nor the environment variable is set', () => {
      configure({ sendToLogfire: false })
      expect(logfireConfig.pendingSpans).toBe(true)
    })

    it('LOGFIRE_PENDING_SPANS=false disables pending spans when the option is omitted', () => {
      process.env['LOGFIRE_PENDING_SPANS'] = 'false'
      configure({ sendToLogfire: false })
      expect(logfireConfig.pendingSpans).toBe(false)
    })

    it('an explicit option wins over LOGFIRE_PENDING_SPANS', () => {
      process.env['LOGFIRE_PENDING_SPANS'] = 'false'
      configure({ advanced: { pendingSpans: true }, sendToLogfire: false })
      expect(logfireConfig.pendingSpans).toBe(true)
    })

    it('rejects a LOGFIRE_PENDING_SPANS value that is not a boolean', () => {
      process.env['LOGFIRE_PENDING_SPANS'] = 'yes'
      expect(() => {
        configure()
      }).toThrow('Expected LOGFIRE_PENDING_SPANS to be a boolean, got "yes"')
    })
  })

  describe('distributed tracing', () => {
    const originalDistributedTracing = process.env['LOGFIRE_DISTRIBUTED_TRACING']

    afterEach(() => {
      if (originalDistributedTracing === undefined) {
        delete process.env['LOGFIRE_DISTRIBUTED_TRACING']
      } else {
        process.env['LOGFIRE_DISTRIBUTED_TRACING'] = originalDistributedTracing
      }
    })

    it('defaults to true when neither the option nor the environment variable is set', () => {
      delete process.env['LOGFIRE_DISTRIBUTED_TRACING']
      configure({ sendToLogfire: false })
      expect(logfireConfig.distributedTracing).toBe(true)
    })

    it('an explicit false option wins over LOGFIRE_DISTRIBUTED_TRACING=true', () => {
      process.env['LOGFIRE_DISTRIBUTED_TRACING'] = 'true'
      configure({ distributedTracing: false, sendToLogfire: false })
      expect(logfireConfig.distributedTracing).toBe(false)
    })

    it('an explicit true option wins over LOGFIRE_DISTRIBUTED_TRACING=false', () => {
      process.env['LOGFIRE_DISTRIBUTED_TRACING'] = 'false'
      configure({ distributedTracing: true, sendToLogfire: false })
      expect(logfireConfig.distributedTracing).toBe(true)
    })

    it('does not disable distributed tracing for an uppercase LOGFIRE_DISTRIBUTED_TRACING', () => {
      // The worst spelling to get wrong: TRUE previously matched neither branch and turned the
      // feature off, which is the opposite of what setting it asks for.
      for (const value of ['TRUE', ' true ', '1', 't']) {
        process.env['LOGFIRE_DISTRIBUTED_TRACING'] = value
        configure({ sendToLogfire: false })
        expect(logfireConfig.distributedTracing).toBe(true)
      }
      for (const value of ['FALSE', '0', 'f']) {
        process.env['LOGFIRE_DISTRIBUTED_TRACING'] = value
        configure({ sendToLogfire: false })
        expect(logfireConfig.distributedTracing).toBe(false)
      }
    })

    it('LOGFIRE_DISTRIBUTED_TRACING=false disables distributed tracing when the option is omitted', () => {
      process.env['LOGFIRE_DISTRIBUTED_TRACING'] = 'false'
      configure({ sendToLogfire: false })
      expect(logfireConfig.distributedTracing).toBe(false)
    })

    it('LOGFIRE_DISTRIBUTED_TRACING=true enables distributed tracing when the option is omitted', () => {
      process.env['LOGFIRE_DISTRIBUTED_TRACING'] = 'true'
      configure({ sendToLogfire: false })
      expect(logfireConfig.distributedTracing).toBe(true)
    })

    it('an empty LOGFIRE_DISTRIBUTED_TRACING is treated as unset', () => {
      process.env['LOGFIRE_DISTRIBUTED_TRACING'] = ''
      configure({ sendToLogfire: false })
      expect(logfireConfig.distributedTracing).toBe(true)
    })

    it('a whitespace-only LOGFIRE_DISTRIBUTED_TRACING is treated as unset', () => {
      process.env['LOGFIRE_DISTRIBUTED_TRACING'] = '   '
      configure({ sendToLogfire: false })
      expect(logfireConfig.distributedTracing).toBe(true)
    })
  })

  describe('trace sample rate environment variable', () => {
    const originalSampleRate = process.env['LOGFIRE_TRACE_SAMPLE_RATE']

    afterEach(() => {
      if (originalSampleRate === undefined) {
        delete process.env['LOGFIRE_TRACE_SAMPLE_RATE']
      } else {
        process.env['LOGFIRE_TRACE_SAMPLE_RATE'] = originalSampleRate
      }
    })

    it('accepts every readable in-range rate, including 0', () => {
      // 0 drops every trace and must not be read as unset.
      for (const [value, head] of [
        ['0', 0],
        ['0.25', 0.25],
        ['1', 1],
      ] as const) {
        process.env['LOGFIRE_TRACE_SAMPLE_RATE'] = value
        configure({ sendToLogfire: false })
        expect(logfireConfig.sampling).toEqual({ head })
      }
    })

    it('rejects an unreadable or out-of-range rate instead of exporting everything', () => {
      // Silently dropping the value turned head sampling off: '-1' asked for no traces and
      // delivered all of them, and parseFloat accepted '0.1x' by ignoring the trailing junk.
      for (const value of ['10%', '-1', '1.5', '0.1x', 'abc']) {
        process.env['LOGFIRE_TRACE_SAMPLE_RATE'] = value
        expect(() => {
          configure({ sendToLogfire: false })
        }).toThrow(`Expected LOGFIRE_TRACE_SAMPLE_RATE to be a number between 0 and 1, got ${JSON.stringify(value)}`)
      }
    })

    it('an explicit sampling option wins over an unreadable environment value', () => {
      process.env['LOGFIRE_TRACE_SAMPLE_RATE'] = '10%'
      configure({ sampling: { head: 0.5 }, sendToLogfire: false })
      expect(logfireConfig.sampling).toEqual({ head: 0.5 })
    })

    it('rejects an out-of-range sampling.head instead of exporting everything', () => {
      for (const head of [0, 1]) {
        configure({ sampling: { head }, sendToLogfire: false })
        expect(logfireConfig.sampling).toEqual({ head })
      }
      for (const head of [10, 1.5, -0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => {
          configure({ sampling: { head }, sendToLogfire: false })
        }).toThrow(`Expected sampling.head to be a number between 0 and 1, got ${String(head)}`)
      }
    })

    it('treats an empty or whitespace-only value as unset', () => {
      for (const value of ['', '   ']) {
        process.env['LOGFIRE_TRACE_SAMPLE_RATE'] = value
        configure({ sendToLogfire: false })
        expect(logfireConfig.sampling).toBeUndefined()
      }
    })
  })

  function makeCredentialsDir(credentials: { logfire_api_url: string; project_name: string; project_url: string; token: string }): string {
    const dataDir = makeTmpDir()
    writeFileSync(join(dataDir, 'logfire_credentials.json'), `${JSON.stringify(credentials)}\n`)
    return dataDir
  }

  function makeTmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'logfire-node-config-'))
    mkdirSync(dir, { recursive: true })
    tmpDirs.push(dir)
    return dir
  }
})
