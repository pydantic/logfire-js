import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

// Stands for a second build or version of the package in the same process.
async function loadCopy() {
  vi.resetModules()
  const [{ configureLogfireApi, logfireApiConfig }, { logfireFormatWithExtras }] = await Promise.all([
    import('./logfireApiConfig'),
    import('./formatter'),
  ])
  return {
    configure: configureLogfireApi,
    message: () => logfireFormatWithExtras('to {account}', { account: 'my iban' }, logfireApiConfig.scrubber).formattedMessage,
  }
}

const SCRUBBED = "to [Scrubbed due to 'iban']"
const SHARED = Symbol.for('logfire.scrubber')

function clearShared() {
  Reflect.deleteProperty(globalThis, SHARED)
}

describe('two copies of the module', () => {
  beforeEach(clearShared)
  afterEach(clearShared)

  test('an unconfigured copy scrubs like the configured one, in either load order', async () => {
    const first = await loadCopy()
    const configured = await loadCopy()
    configured.configure({ scrubbing: { extraPatterns: ['iban'] } })
    const last = await loadCopy()

    expect([first.message(), configured.message(), last.message()]).toEqual([SCRUBBED, SCRUBBED, SCRUBBED])
  })

  test('a configured copy keeps its own settings', async () => {
    const application = await loadCopy()
    application.configure({ scrubbing: { extraPatterns: ['iban'] } })
    const library = await loadCopy()
    library.configure({ scrubbing: false })

    expect(application.message()).toBe(SCRUBBED)
    expect(library.message()).toBe('to my iban')
  })

  test('a copy that is configured without scrubbing options leaves the shared ones in use', async () => {
    const application = await loadCopy()
    application.configure({ scrubbing: { extraPatterns: ['iban'] } })
    const library = await loadCopy()
    library.configure({ minLevel: 'info' })
    const unconfigured = await loadCopy()

    expect(unconfigured.message()).toBe(SCRUBBED)
  })

  test('a copy that is configured without scrubbing options uses the default patterns', async () => {
    const library = await loadCopy()
    library.configure({ scrubbing: false })
    const application = await loadCopy()
    application.configure({ otelScope: 'app' })
    application.configure({ minLevel: 'info' })

    expect(application.message()).toBe('to my iban')
    const { logfireApiConfig } = await import('./logfireApiConfig')
    expect(logfireApiConfig.scrubber.scrubValue(['a'], 'password abc')[0]).toBe("[Scrubbed due to 'password']")
  })
})
