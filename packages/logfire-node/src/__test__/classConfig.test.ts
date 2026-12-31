import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { logfireApiConfig } from 'logfire'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import type { LogfireConfigOptions } from '../logfireConfig'
import { configure, logfireConfig } from '../logfireConfig'
import { clearTelemetryEnv } from './loopbackCollector'

// Nothing starts: these tests only read the resolved configuration.
vi.mock('../sdk', () => ({ start: vi.fn<() => void>() }))

const processor = {} as SpanProcessor
const instrumentation = { getConfig: () => ({}), instrumentationName: 'app-instrumentation' } as never
const reader = {} as never
const tail = () => 1

/** Not options: an application can keep other settings in the same class. */
class Unrelated {
  get databaseUrl(): string {
    throw new Error('not configured')
  }
}

class Settings extends Unrelated {
  get additionalSpanProcessors() {
    return [processor]
  }
  get advanced() {
    return new AdvancedSettings()
  }
  get apiKey() {
    return 'class-api-key'
  }
  get codeSource() {
    return { repository: 'https://git.example.com/app', revision: 'main' }
  }
  get console() {
    return false
  }
  get distributedTracing() {
    return false
  }
  get environment() {
    return 'class-environment'
  }
  get instrumentations() {
    return [instrumentation]
  }
  get metrics() {
    return new MetricsSettings()
  }
  get nodeAutoInstrumentations() {
    return {
      '@opentelemetry/instrumentation-http': new HttpSettings() as never,
      '@opentelemetry/instrumentation-mysql2': new Mysql2Settings(),
    }
  }
  get resourceAttributes() {
    return { 'app.team': 'payments' }
  }
  get sampling() {
    return new SamplingSettings()
  }
  get scrubbing() {
    return new ScrubbingSettings()
  }
  get sendToLogfire() {
    return false
  }
  get serviceName() {
    return 'class-service'
  }
  get serviceVersion() {
    return 'class-version'
  }
  get variables() {
    return new VariablesSettings()
  }
}

class AdvancedSettings {
  get baseUrl() {
    return 'https://logfire.example.com'
  }
  get pendingSpans() {
    return false
  }
  get processHooks() {
    return new HookSettings()
  }
}

class HookSettings {
  get sigterm() {
    return false
  }
}

class HttpSettings {
  readonly #ignored = '/private'
  ignoreIncomingRequestHook(request: { url: string }) {
    return request.url === this.#ignored
  }
}

class MetricsSettings {
  get additionalReaders() {
    return [reader]
  }
}

class Mysql2Settings {
  get enabled() {
    return false
  }
}

class SamplingSettings {
  get tail() {
    return tail
  }
}

class ScrubbingSettings {
  get extraPatterns() {
    return ['class_pattern']
  }
}

class VariablesSettings extends Unrelated {
  get apiKey() {
    return 'class-variables-key'
  }
  get baseUrl() {
    return ' '
  }
  get instrument() {
    return false
  }
  get polling() {
    return false
  }
}

class Mail {
  get token() {
    return 'mail-token'
  }
}

describe('settings from a class', () => {
  let dataDir: string

  beforeEach(() => {
    clearTelemetryEnv()
    dataDir = mkdtempSync(join(tmpdir(), 'logfire-class-config-'))
  })

  afterEach(() => {
    clearTelemetryEnv()
    rmSync(dataDir, { force: true, recursive: true })
    configure({ scrubbing: {}, sendToLogfire: false })
  })

  it('applies every option that a getter provides', () => {
    process.env['LOGFIRE_TOKEN'] = 'env-token'
    process.env['LOGFIRE_CONSOLE'] = 'true'
    configure(new Settings())

    expect(logfireConfig).toMatchObject({
      additionalSpanProcessors: [processor],
      apiKey: 'class-variables-key',
      codeSource: { repository: 'https://git.example.com/app', revision: 'main' },
      console: false,
      deploymentEnvironment: 'class-environment',
      distributedTracing: false,
      instrumentations: [instrumentation],
      pendingSpans: false,
      processHooks: { beforeExit: true, sigterm: false, uncaughtException: true, unhandledRejection: true },
      resourceAttributes: { 'app.team': 'payments' },
      sendToLogfire: false,
      serviceName: 'class-service',
      serviceVersion: 'class-version',
      variablesBaseUrl: 'https://logfire.example.com',
    })
    expect(logfireConfig.metrics).toHaveProperty('additionalReaders', [reader])
    expect(logfireConfig.sampling?.tail?.({} as never)).toBe(1)
    expect(logfireApiConfig.scrubber.scrubValue(['note'], 'a class_pattern value')[0]).toBe("[Scrubbed due to 'class_pattern']")
  })

  it('hands nested settings on as own properties, because their consumers copy them', () => {
    configure(new Settings())

    expect(logfireConfig.variables).toEqual({ apiKey: 'class-variables-key', instrument: false, polling: false })
    expect(logfireConfig.nodeAutoInstrumentations).toEqual({
      '@opentelemetry/instrumentation-http': { ignoreIncomingRequestHook: expect.any(Function) as unknown },
      '@opentelemetry/instrumentation-mysql2': { enabled: false, maskStatement: true },
    })
    const http = logfireConfig.nodeAutoInstrumentations['@opentelemetry/instrumentation-http'] as unknown as HttpSettings
    expect(['/private', '/public'].map((url) => http.ignoreIncomingRequestHook({ url }))).toEqual([true, false])
  })

  it('hands Fleet options from a class on as own properties', () => {
    const client = {}
    class FleetSettings extends Unrelated {
      get client() {
        return client
      }
      get endpoint() {
        return 'https://fleet.example.com'
      }
      get headers() {
        return { Authorization: 'class-key' }
      }
    }
    configure({ fleet: new FleetSettings(), sendToLogfire: false })

    expect(logfireConfig.fleet).toEqual({ client, endpoint: 'https://fleet.example.com', headers: { Authorization: 'class-key' } })
  })

  it('calls sampling and scrubbing methods on their settings objects', () => {
    class Sampling {
      readonly #rate = 0.25
      tail() {
        return this.#rate
      }
    }
    class Scrubbing {
      readonly #replacement = 'class replacement'
      callback() {
        return this.#replacement
      }
    }
    configure({ sampling: new Sampling(), scrubbing: new Scrubbing(), sendToLogfire: false })

    expect(logfireConfig.sampling?.tail?.({} as never)).toBe(0.25)
    expect(logfireApiConfig.scrubber.scrubValue(['note'], 'my password is x')[0]).toBe('class replacement')
  })

  it('accepts helpers and failing getters next to instrumentation settings', () => {
    const http = '@opentelemetry/instrumentation-http'
    class HttpWithHelper extends Unrelated {
      readonly enabled = false
    }
    class Instrumentations extends Unrelated {
      readonly [http] = new HttpWithHelper()
      describe() {
        return 'instrumentations'
      }
    }
    configure({ nodeAutoInstrumentations: new Instrumentations(), sendToLogfire: false })
    expect(logfireConfig.nodeAutoInstrumentations[http]).toEqual({ enabled: false })

    configure({ nodeAutoInstrumentations: { helper: () => 1, [http]: { enabled: false } } as never, sendToLogfire: false })
    expect(logfireConfig.nodeAutoInstrumentations[http]).toEqual({ enabled: false })
  })

  it('reads settings through a proxy that only answers reads', () => {
    const values: Record<PropertyKey, unknown> = {
      sampling: { head: 0.5 },
      scrubbing: { extraPatterns: ['proxy_pattern'] },
      sendToLogfire: false,
    }
    configure(new Proxy({}, { get: (_target, name) => values[name] }))

    expect(logfireConfig.sampling).toEqual({ head: 0.5 })
    expect(logfireConfig.sendToLogfire).toBe(false)
    expect(logfireApiConfig.scrubber.scrubValue(['note'], 'a proxy_pattern value')[0]).toBe("[Scrubbed due to 'proxy_pattern']")
  })

  it('reads settings that a class inherits or an object gets from its prototype', () => {
    class Production extends Settings {
      override get serviceName() {
        return 'production-service'
      }
    }
    configure(new Production())
    expect(logfireConfig).toMatchObject({ sendToLogfire: false, serviceName: 'production-service' })

    process.env['LOGFIRE_TOKEN'] = 'env-token'
    configure(Object.create({ sendToLogfire: false }) as LogfireConfigOptions)
    expect(logfireConfig.sendToLogfire).toBe(false)
  })

  it('reads each option once', () => {
    const created: unknown[] = []
    let keys = 0
    configure({
      get instrumentations() {
        const instance = { getConfig: () => ({}), instrumentationName: 'app-instrumentation' } as never
        created.push(instance)
        return [instance]
      },
      sendToLogfire: false,
      variables: {
        get apiKey() {
          return `key-${String(++keys)}`
        },
      },
    })

    expect(logfireConfig).toMatchObject({ apiKey: 'key-1', variables: { apiKey: 'key-1' } })
    expect(created).toHaveLength(1)
    expect(logfireConfig.instrumentations[0]).toBe(created[0])
  })

  it('calls a token method on its settings object', async () => {
    class Account {
      private readonly secret = 'class-token'
      readonly advanced = { baseUrl: 'https://logfire.example.com' }
      token() {
        return this.secret
      }
    }
    configure(new Account())

    expect(logfireConfig.sendToLogfire).toBe(true)
    expect(await (logfireConfig.authorizationHeaders as () => Promise<object>)()).toEqual({ Authorization: 'class-token' })
  })

  it('uses a token getter instead of the credentials file', () => {
    writeFileSync(
      join(dataDir, 'logfire_credentials.json'),
      JSON.stringify({
        logfire_api_url: 'https://file.example.com',
        project_name: 'p',
        project_url: 'https://file.example.com/p',
        token: 'file',
      })
    )
    configure(Object.assign(new Mail(), { dataDir }))

    expect(logfireConfig.token).toBe('mail-token')
  })

  it('passes own keys on that it does not know, for a newer Fleet client', () => {
    configure({ fleet: { client: {}, newerOption: 7 } as never, sendToLogfire: false })

    expect(logfireConfig.fleet).toEqual({ client: {}, newerOption: 7 })
  })

  it('accepts true for scrubbing from JavaScript and uses the default patterns', () => {
    configure({ scrubbing: true as never, sendToLogfire: false })

    expect(logfireApiConfig.scrubber.scrubValue(['note'], 'my password is x')[0]).toBe("[Scrubbed due to 'password']")
  })

  it('keeps the meaning of an own key with the value undefined', () => {
    process.env['LOGFIRE_CONSOLE'] = 'true'
    configure({ console: undefined, sendToLogfire: undefined } as never)
    expect(logfireConfig.console).toBeUndefined()
    expect(logfireConfig.sendToLogfire).toBe(false)

    configure({})
    expect(logfireConfig.console).toBe(true)
  })
})
