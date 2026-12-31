/** @vitest-environment jsdom */
/* eslint-disable import/first */
import type { ReadableSpan } from '@opentelemetry/sdk-trace-web'
import { logfireApiConfig } from 'logfire'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

type Headers = Record<string, string>

const exporters = vi.hoisted(() => ({
  hold: undefined as Promise<void> | undefined,
  retries: false,
  sent: [] as { attributes: Record<string, unknown>; authorization: string | undefined; name: string }[],
}))

// Like the browser build of the OTLP exporter, it asks for the headers again for a retry.
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    private readonly headers: () => Promise<Headers>

    constructor(config: { headers: () => Promise<Headers> }) {
      this.headers = config.headers
    }

    export(spans: ReadableSpan[], resultCallback: (result: { code: number }) => void): void {
      const send = async () => {
        let headers = await this.headers()
        await exporters.hold
        if (exporters.retries) {
          headers = await this.headers()
        }
        const authorization = headers['Authorization']
        exporters.sent.push(...spans.map(({ attributes, name }) => ({ attributes, authorization, name })))
        resultCallback({ code: 0 })
      }
      send().catch(() => {
        resultCallback({ code: 1 })
      })
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

const resolvedMetricUrls = vi.hoisted(() => [] as string[])
vi.mock('./browserMetrics', () => ({
  startBrowserMetrics: async (options: { metricUrl: string }) => {
    resolvedMetricUrls.push(options.metricUrl)
    return Promise.reject(new Error('not used in this test'))
  },
}))

import { configure, configureFrontend, forceFlush, getBrowserSessionId, info, startSpan } from './index'
import type { BrowserConfigureHandle, FrontendConfigOptions, LogfireConfigOptions } from './index'
import { resetProviderLifecycleForTests } from './providerLifecycle'
import type { BrowserSessionReplayModule, BrowserSessionReplayPackageConfig } from './sessionReplay'

let cleanup: BrowserConfigureHandle | undefined

beforeEach(() => {
  sessionStorage.clear()
  exporters.hold = undefined
  exporters.retries = false
  exporters.sent.length = 0
  resolvedMetricUrls.length = 0
})

afterEach(async () => {
  for (const name of ['addEventListener', 'removeEventListener']) {
    Reflect.deleteProperty(document, name)
  }
  await cleanup?.().catch(() => undefined)
  cleanup = undefined
  resetProviderLifecycleForTests()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function frontend(token: string, options: Partial<FrontendConfigOptions> = {}): FrontendConfigOptions {
  return {
    autoInstrumentations: false,
    baseUrl: 'https://logfire.example',
    rum: { webVitals: false },
    metrics: { metricReaders: [] },
    token,
    ...options,
  }
}

function proxy(options: Partial<LogfireConfigOptions> = {}): LogfireConfigOptions {
  return { captureGlobalErrors: false, traceUrl: 'https://proxy.example/traces', ...options }
}

function headersFunction(token: string): Partial<LogfireConfigOptions> {
  return { traceExporterConfig: { headers: async () => Promise.resolve({ Authorization: `Bearer pylf_v1_us_${token}` }) } }
}

function throwing(): never {
  throw new Error('not signed in')
}

async function nextTask(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

it('uploads the last spans with the token that configureFrontend() received', async () => {
  const options = frontend('pylf_v1_us_north')
  cleanup = configureFrontend(options)
  info('north record')

  options.token = 'pylf_v1_us_south'
  await cleanup()

  expect(exporters.sent.map(({ authorization, name }) => [name, authorization])).toEqual([['north record', 'Bearer pylf_v1_us_north']])
})

it('sends a retry with the headers of the first attempt', async () => {
  let account = 'north'
  let release: (() => void) | undefined
  exporters.retries = true
  exporters.hold = new Promise((resolve) => {
    release = resolve
  })
  cleanup = configure(proxy({ traceExporterHeaders: () => ({ Authorization: account }) }))
  info('north record')

  const flushed = forceFlush()
  await nextTask()
  account = 'south'
  release?.()
  await flushed

  expect(exporters.sent.map(({ authorization, name }) => [name, authorization])).toEqual([['north record', 'north']])
})

it('records nothing after cleanup() starts, while an open span still exports', async () => {
  let stopReplay: (() => void) | undefined
  cleanup = configure(
    proxy({
      sessionReplay: {
        load: () =>
          replayModule({
            stop: async () =>
              new Promise<void>((resolve) => {
                stopReplay = resolve
              }),
          }),
        replayUrl: '/replay',
      },
    })
  )
  await nextTask()
  const open = startSpan('open span')

  const cleaned = cleanup()
  info('record of the next account')
  open.end()
  await nextTask()
  stopReplay?.()
  await cleaned

  expect(exporters.sent.map(({ name }) => name)).toEqual(['open span'])
})

it.each([
  ['another token', frontend('pylf_v1_us_south'), true],
  ['a token that starts with the first one', frontend('pylf_v1_us_north-2'), true],
  ['the same token', frontend('pylf_v1_us_north'), false],
  ['another storage key', frontend('pylf_v1_us_north', { rum: { session: { storageKey: 'south' }, webVitals: false } }), true],
])('decides whether a configuration with %s continues the session', async (_, next, startsNew) => {
  const first = frontend('pylf_v1_us_north', { rum: { session: true, webVitals: false } })
  cleanup = configureFrontend(first)
  const session = getBrowserSessionId()
  expect(session).toBeTypeOf('string')
  await cleanup()

  cleanup = configureFrontend({ ...next, rum: { session: true, ...next.rum } })

  expect(getBrowserSessionId() !== session).toBe(startsNew)
})

it('keeps the session when only a header without a Logfire token changes', async () => {
  const options = (value: string) => proxy({ rum: { session: true }, traceExporterConfig: { headers: { 'X-CSRF': value } } })
  cleanup = configure(options('first'))
  const session = getBrowserSessionId()
  await cleanup()

  cleanup = configure(options('second'))

  expect(getBrowserSessionId()).toBe(session)
})

it.each<[string, Partial<LogfireConfigOptions>, Partial<LogfireConfigOptions>, boolean]>([
  ['from a function in both', headersFunction('north'), headersFunction('south'), true],
  ['from a function in the first', headersFunction('north'), {}, true],
  ['from a function in the second', {}, headersFunction('south'), true],
  ['from a callback that throws', {}, { traceExporterHeaders: throwing }, true],
  ['that are the same objects', { traceExporterConfig: { headers: {} } }, { traceExporterConfig: { headers: {} } }, false],
])('decides whether a configuration with headers %s continues the session', async (_, first, second, startsNew) => {
  cleanup = configure(proxy({ rum: { session: { getSessionAttributes: () => ({ plan: 'north' }) } }, ...first }))
  const session = getBrowserSessionId()
  await cleanup()

  cleanup = configure(proxy({ rum: { session: true }, ...second }))

  expect(getBrowserSessionId() !== session).toBe(startsNew)
  const stored = Array.from({ length: sessionStorage.length }, (_item, index) => sessionStorage.getItem(sessionStorage.key(index) ?? ''))
  expect(stored.join('').includes('"plan":"north"')).toBe(!startsNew)
})

it('does not continue the session of unknown headers after a configuration without a session', async () => {
  cleanup = configure(proxy({ rum: { session: true }, ...headersFunction('north') }))
  const session = getBrowserSessionId()
  await cleanup()
  cleanup = configure(proxy({ rum: { session: false } }))
  await cleanup()

  cleanup = configure(proxy({ rum: { session: true } }))

  expect(getBrowserSessionId()).not.toBe(session)
})

it('keeps the session when a configuration with unknown headers fails', async () => {
  cleanup = configure(proxy({ rum: { session: true } }))
  const session = getBrowserSessionId()
  await cleanup()
  expect(() => configure(proxy({ rum: { session: true }, ...headersFunction('south'), scrubbing: { safeKeyPrefixes: [''] } }))).toThrow(
    'safeKeyPrefixes'
  )
  await nextTask()

  cleanup = configure(proxy({ rum: { session: true } }))

  expect(getBrowserSessionId()).toBe(session)
})

it('continues the session after a page load when the headers come from a function', async () => {
  cleanup = configure(proxy({ rum: { session: true }, ...headersFunction('north') }))
  const session = getBrowserSessionId()
  await cleanup()
  resetProviderLifecycleForTests()

  cleanup = configure(proxy({ rum: { session: true }, ...headersFunction('north') }))

  expect(getBrowserSessionId()).toBe(session)
})

it('applies the URL policy of configureFrontend() to every copy of a recorded URL', async () => {
  const url = 'https://user:pass@shop.example/callback?code=K7Q2#token=T9'
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  info('landed on {url.full}', { 'url.full': url })
  info('landed on {url.full}', { 'url.full': new URL(url) })
  info('request {request}', { request: JSON.stringify({ 'url.full': url }) })
  info('nested', { request: { 'url.full': url } })
  await cleanup()

  expect(exporters.sent.map(({ attributes }) => attributes['logfire.msg'])).toEqual([
    'landed on {url.full}',
    'landed on {url.full}',
    'request {request}',
    'nested',
  ])
  expect(JSON.stringify(exporters.sent)).not.toMatch(/K7Q2|T9|user:pass/u)
})

it.each([
  ['{url.full}', { url: { full: 'https://shop.example/cb?state=K7Q2' } }],
  ['{url.full}', { url: { full: 'https://shop.example/cb?page=K7Q2' } }],
  ['{url.full=}', { url: { full: 'https://K7Q2:pass@shop.example/cb' } }],
  ['{url.full}', { url: { full: new URL('https://shop.example/cb?page=K7Q2') } }],
  ['{url.full}', { url: { full: ['https://shop.example/cb', 'https://shop.example/cb?page=K7Q2'] } }],
  ['{url.query}', { url: { query: 'state=K7Q2' } }],
  ['{url.fragment}', { url: { fragment: 'K7Q2' } }],
  ['{url.query.code}', { url: { query: { code: 'K7Q2' } } }],
  ['{http.url}', { http: { method: 'GET', url: '/cb?state=K7Q2' } }],
  ['{http.target}', { http: { target: '/cb?page=K7Q2' } }],
  ['{http.referrer}', { http: { referrer: 'https://shop.example/#K7Q2' } }],
  ['{page.url}', { page: { url: 'https://shop.example/cb?page=K7Q2' } }],
  ['{request.url.full}', { request: { url: { full: 'https://shop.example/cb?state=K7Q2' } } }],
  ['{url.href}', { url: { href: 'https://shop.example/cb?page=K7Q2' } }],
  ['{url.search}', { url: { search: '?page=K7Q2' } }],
  ['{page.url.searchParams}', { page: { url: { searchParams: new URLSearchParams({ page: 'K7Q2' }) } } }],
  ['{page.url.search.page}', { page: { url: { search: { page: 'K7Q2' } } } }],
  ['{url.full}', { url: { full: "https://shop.example/cb?page=K7Q2&n=[Scrubbed due to 'x']" } }],
  ['{url.username}', { url: { username: 'K7Q2' } }],
  ['{data} {page.url.query2}', { data: {}, page: { url: { query2: new URLSearchParams({ page: 'K7Q2' }) } } }],
  ['{page.url.list}', { page: { url: { list: [new URLSearchParams({ page: 'K7Q2' })] } } }],
  ['{page.url.hash}', { page: { url: { hash: '#K7Q2' } } }],
  ['{page.url.raw}', { page: { url: { raw: 'https://shop.example/cb?page=K7Q2' } } }],
  ['{pages.0.url}', { pages: [{ url: 'https://shop.example/cb?page=K7Q2' }] }],
])('replaces a message with %s that reaches a URL inside an object by its template', async (field, attributes) => {
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  info(`opened ${field}`, attributes)
  await cleanup()

  expect(exporters.sent.map((span) => span.attributes['logfire.msg'])).toEqual([`opened ${field}`])
})

/** A value that the message shows in another way than the attribute, as scrubbing can cause. */
function recordedAs(recorded: string, shown: string) {
  return { toJSON: () => recorded, toString: () => shown }
}

it.each([
  ['{url.full}', { url: { full: 'https://shop.example/cb' } }, 'https://shop.example/cb'],
  ['{http.method}', { http: { method: 'GET', url: '/cb?page=2' } }, 'GET'],
  ['{http.url}', { http: { url: null } }, 'null'],
  ['{page.url.title}', { page: { url: { title: 'What is new?' } } }, 'What is new?'],
  ['{url.full}', { url: { full: recordedAs("[Scrubbed due to 'password']", '/a') } }, '/a'],
  ['{url.full}#{id}', { id: 3, url: { full: '/a' } }, '/a#3'],
  ['{url.full}? {id}', { id: 3, url: { full: '/a' } }, '/a? 3'],
  ['{url.full} {email}', { email: 'a@b.example', url: { full: '/a' } }, '/a a@b.example'],
  [
    '{email} {url.full} {time:.1f} {none} {tags}',
    { email: 'a@b.example', none: null, tags: ['a', 'b'], time: 1.234, url: { full: '/a' } },
    'a@b.example /a 1.2 null a,b',
  ],
  ['{request.url} {time:.1f}', { request: { url: 'https://esm.example/@scope/pkg' }, time: 1.234 }, 'https://esm.example/@scope/pkg 1.2'],
  ['{request.url} {to} {time:.1f}', { request: { url: '/send' }, time: 1.234, to: ['a@b.example'] }, '/send a@b.example 1.2'],
  ['{request.url} {note} {none}', { none: null, note: '[urgent] ok?', request: { url: '/a' } }, '/a [urgent] ok? null'],
  ['{request.url} {time:.1f} {text}', { request: { url: '/a' }, text: 'b'.repeat(1990), time: 1.234 }, `/a 1.2 ${'b'.repeat(1990)}`],
  [
    '{request.url} failed: {error}',
    { error: new Error('React error #418?'), request: { url: '/a' } },
    '/a failed: Error: React error #418?',
  ],
  ['{request.url} to {target}', { request: { url: '/a' }, target: new URL('https://x.example/?a=1') }, '/a to https://x.example/?a=1'],
  ['{request.url}: {error}', { error: new Error('React error #418'), request: { url: '/a' } }, '/a: Error: React error #418'],
  ['{error} ("{request.url}")', { error: new Error('React error #418'), request: { url: '/a' } }, 'Error: React error #418 ("/a")'],
  ['{user}{host} {request.url} {time:.1f}', { host: '@x.example', request: { url: '/a' }, time: 1.234, user: 'a' }, 'a@x.example /a 1.2'],
  ['{page.url.time:.1f}', { page: { url: { time: 1.234 } } }, '1.2'],
  ['{page.url.title}', { page: { url: { title: '#1 product' } } }, '#1 product'],
  ['{url.port}', { url: { full: 'https://shop.example/cb?page=2', port: 8443 } }, '8443'],
  ['{page.url}', { page: { url: 'https://shop.example/a@b' } }, 'https://shop.example/a@b'],
  ['{page.url}', { page: { url: ['/a', '/b'] } }, '/a,/b'],
  ['{{{url.full}}} {url.full=}{http.method}', { http: { method: 'GET' }, url: { full: '/a' } }, '{/a} url.full=/aGET'],
  ['{url.full}', { url: { full: `/${'a'.repeat(998)}${'b'.repeat(999)}xyz` } }, `/${'a'.repeat(997)}...${'b'.repeat(995)}xyz`],
])('keeps a message with %s that reaches ordinary data inside an object', async (field, attributes, expected) => {
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  info(`opened ${field}`, attributes)
  await cleanup()

  expect(exporters.sent.map((span) => span.attributes['logfire.msg'])).toEqual([`opened ${expected}`])
})

it.each(['{url.full}', '{http.url}', '{request.url.full}'])('does not keep a sensitive query in a message with %s', async (field) => {
  const url = 'https://shop.example/cb?access_token=K7Q2'
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  info(`opened ${field}`, { http: { url }, request: { url: { full: url } }, url: { full: url } })
  await cleanup()

  expect(exporters.sent).toHaveLength(1)
  expect(JSON.stringify(exporters.sent)).not.toContain('K7Q2')
})

it.each([
  `https://shop.example/${'a'.repeat(1200)}?password=${'b'.repeat(1200)}K7Q2`,
  `https://K7Q2${'u'.repeat(1300)}:password@shop.example/${'c'.repeat(1200)}`,
  `https://shop.example/${'a'.repeat(975)}\u{1F600}?password=${'b'.repeat(1200)}K7Q2`,
])('does not keep a part of a URL that the message shortens', async (full) => {
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  info('{url.full}', { url: { full } })
  await cleanup()

  expect(exporters.sent).toHaveLength(1)
  expect(String(exporters.sent[0]?.attributes['logfire.msg'])).not.toContain('K7Q2')
})

it.each([
  ['{note.text} {request.url}', 'a?b'],
  ['{note.text}{request.url}', '?'],
  ['{request.url}{note.text}{id}', '?'],
])('does not take a value that %s does not show for the sign in a URL', async (template, text) => {
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  info(template, { id: 7, note: { text: recordedAs(text, 'other') }, request: { url: recordedAs('/cb', '/cb?page=K7Q2') } })
  await cleanup()

  expect(exporters.sent.map(({ attributes }) => attributes['logfire.msg'])).toEqual([template])
})

it('decides soon about a message with many long values', () => {
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  const names = Array.from({ length: 50 }, (_, index) => `f${String(index)}`)
  const values = Object.fromEntries(names.map((name, index) => [name, (index % 2 === 0 ? 'word ' : 'word?').repeat(399)]))
  const start = performance.now()
  info(`{request.url} {time:.1f} ${names.map((name) => `{${name}}`).join(' ')}`, { ...values, request: { url: '/a' }, time: 1.234 })

  expect(performance.now() - start).toBeLessThan(1_000)
})

it.each(['{error} {items.0.1.url}', '{items.0.1.url}/{error}', '{items.0.1.url}{error}'])(
  'does not take the text of an error in %s for the sign in a URL',
  async (template) => {
    cleanup = configureFrontend(frontend('pylf_v1_us_north'))
    info(template, { error: new Error('a?b'), items: [['session', { url: 'https://shop.example/cb?page=K7Q2' }]] })
    await cleanup()

    expect(exporters.sent.map(({ attributes }) => attributes['logfire.msg'])).toEqual([template])
  }
)

it('judges the nested URL of the application when the SDK adds an attribute with the same name', async () => {
  const template = '{logfire.page.url.full}'
  cleanup = configureFrontend(frontend('pylf_v1_us_north', { rum: { session: true } }))
  info(template, { logfire: { page: { url: { full: 'https://shop.example/cb?page=K7Q2' } } } })
  await cleanup()

  expect(exporters.sent.map(({ attributes }) => attributes['logfire.msg'])).toEqual([template])
})

it.each([
  ['{state} {request.url} {data} {error}', 'a?b'],
  ['{state} {page.url.params} {data} {error}', 'offline'],
])('does not take the print of another object in %s for the print of a URL object', async (template, error) => {
  class Address {
    readonly path = '/cb'
    toString() {
      return `${this.path}?page=K7Q2`
    }
  }
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  info(template, {
    data: {},
    error: new Error(error),
    page: { url: { params: new URLSearchParams({ page: 'K7Q2' }) } },
    request: { url: new Address() },
    state: {},
  })
  await cleanup()

  expect(exporters.sent.map(({ attributes }) => attributes['logfire.msg'])).toEqual([template])
})

const cleaned: [string, (value: string) => string][] = [
  ['without its query', (value) => value.split('?', 1)[0] ?? ''],
  ['its origin', () => 'https://shop.example'],
  ['its path', () => '/cb'],
  ['a constant', () => 'hidden'],
  ['nothing', () => ''],
]
it.each(
  cleaned.flatMap(([result, clean]) =>
    [
      '{url.full}',
      '{url.full} page',
      '{url.full}{id}',
      '{url.full}?x={id}',
      '{url.full=}',
      '{account.password} {url.full} {id}',
      '{url.query}',
    ].map((field) => [field, result, clean] as const)
  )
)('does not keep a URL part in a message with %s after a scrubbing callback returned %s', async (field, _result, clean) => {
  cleanup = configureFrontend(frontend('pylf_v1_us_north', { scrubbing: { callback: ({ value }) => clean(String(value)) } }))
  for (const full of ['https://shop.example/cb?password=K7Q2', 'https://K7Q2:password@shop.example/cb']) {
    info(`opened ${field}`, { account: { password: 'p' }, id: 7, url: { full, query: 'password=K7Q2' } })
  }
  await cleanup()

  expect(exporters.sent).toHaveLength(2)
  expect(JSON.stringify(exporters.sent.map(({ attributes }) => attributes['logfire.msg']))).not.toContain('K7Q2')
})

it('keeps a message that the application sets after the start of a span', async () => {
  cleanup = configureFrontend(frontend('pylf_v1_us_north'))
  const span = startSpan('opened {url.full}', { url: { full: 'https://shop.example/cb?page=2' } })
  span.setAttribute('logfire.msg', 'done?')
  span.end()
  await cleanup()

  expect(exporters.sent.map(({ attributes }) => attributes['logfire.msg'])).toEqual(['done?'])
})

it('does not call a replay token callback before replay starts', () => {
  const token = vi.fn<() => string>(() => 'replay-token')
  cleanup = configure(
    proxy({ rum: { session: true }, sessionReplay: { autoStart: false, load: () => replayModule({}), replayUrl: '/replay', token } })
  )

  expect(token).not.toHaveBeenCalled()
})

it('sends buffered spans when the page closes while cleanup waits for replay', async () => {
  let finishStop: (() => void) | undefined
  const stop = async () =>
    new Promise<void>((resolve) => {
      finishStop = resolve
    })
  cleanup = configure(proxy({ rum: { session: true }, sessionReplay: { load: () => replayModule({ stop }), replayUrl: '/replay' } }))
  await nextTask()
  info('last record')

  const cleaned = cleanup()
  try {
    window.dispatchEvent(new Event('pagehide'))
    await nextTask()

    expect(exporters.sent.map(({ name }) => name)).toEqual(['last record'])
  } finally {
    finishStop?.()
    await cleaned
  }
})

it('restores the shared options that a configuration set, except those that changed since then', async () => {
  const before = { baggage: logfireApiConfig.baggage, minLevel: logfireApiConfig.minLevel, scrubber: logfireApiConfig.scrubber }
  cleanup = configure(proxy({ baggage: { spanAttributes: ['tenant'] }, minLevel: 'warning', scrubbing: false }))
  logfireApiConfig.minLevel = 9
  await cleanup()

  expect(logfireApiConfig.scrubber).toBe(before.scrubber)
  expect(logfireApiConfig.baggage).toBe(before.baggage)
  expect(logfireApiConfig.minLevel).toBe(9)
  logfireApiConfig.minLevel = before.minLevel
})

it('starts and stops on a page whose markup shadows the listener methods of the document', async () => {
  const stop = vi.fn<() => Promise<void>>(async () => Promise.resolve())
  Object.defineProperty(document, 'addEventListener', { configurable: true, value: document.createElement('img') })
  Object.defineProperty(document, 'removeEventListener', { configurable: true, value: document.createElement('img') })

  cleanup = configure(
    proxy({ scrubbing: { extraPatterns: ['orchid'] }, sessionReplay: { load: () => replayModule({ stop }), replayUrl: '/replay' } })
  )
  info('flower', { note: 'one orchid please' })
  await nextTask()
  await expect(cleanup()).resolves.toBeUndefined()

  expect(stop).toHaveBeenCalledTimes(1)
  expect(exporters.sent.map(({ attributes }) => attributes['note'])).toEqual(["[Scrubbed due to 'orchid']"])
})

it('flushes a click span whose event is still being dispatched', async () => {
  cleanup = configure(proxy({ autoInstrumentations: true }))
  const button = document.body.appendChild(document.createElement('button'))
  let flushed: Promise<void> | undefined
  button.addEventListener('click', () => {
    flushed = forceFlush()
  })

  button.click()
  await flushed

  expect(exporters.sent.map(({ name }) => name)).toContain('click')
})

it('does not report the page load to a second destination', async () => {
  const getEntriesByType = performance.getEntriesByType.bind(performance)
  vi.spyOn(performance, 'getEntriesByType').mockImplementation((type) =>
    type === 'navigation'
      ? [{ fetchStart: 1, loadEventEnd: 9, name: location.href, responseEnd: 4 } as unknown as PerformanceNavigationTiming]
      : getEntriesByType(type)
  )
  const load = async (token: string) => {
    cleanup = configureFrontend(frontend(token, { autoInstrumentations: true }))
    await nextTask()
    await nextTask()
    await cleanup()
  }
  await load('pylf_v1_us_north')
  await load('pylf_v1_us_south')

  const loads = exporters.sent.filter(({ name }) => name === 'documentLoad').map(({ authorization }) => authorization)
  expect(loads).toEqual(['Bearer pylf_v1_us_north'])
})

it('keeps a session in place when an instrumentation starts a span after cleanup', async () => {
  let calls = 0
  const getUser = () => {
    calls += 1
    return { id: 'north-user' }
  }
  const late: { startSpan?: () => void } = {}
  cleanup = configure(
    proxy({
      instrumentations: [
        {
          disable: () => undefined,
          enable: () => undefined,
          getConfig: () => ({}),
          instrumentationName: 'late',
          instrumentationVersion: '1',
          setConfig: () => undefined,
          setMeterProvider: () => undefined,
          setTracerProvider: (provider) => {
            late.startSpan = () => {
              provider.getTracer('late').startSpan('late').end()
            }
          },
        },
      ],
      rum: { session: { getUser } },
    })
  )
  await cleanup()
  const callsAfterCleanup = calls

  late.startSpan?.()

  expect(calls).toBe(callsAfterCleanup)
})

it.each([
  ['warning', ['Session replay upload was not confirmed']],
  ['error', []],
] as const)('reports an upload that fails during cleanup when minLevel is %s', async (minLevel, expected) => {
  cleanup = configure(
    proxy({
      minLevel,
      rum: { session: true },
      sessionReplay: {
        load: () => ({
          startSessionReplay: (config: BrowserSessionReplayPackageConfig) =>
            replayRuntime({
              stop: async () => {
                config.onError?.(
                  Object.assign(new Error('upload failed'), {
                    name: 'ReplayUploadError',
                    reason: 'network',
                    seq: 1,
                    sessionId: 'recording',
                  })
                )
                return Promise.resolve()
              },
            }),
        }),
        replayUrl: '/replay',
      },
    })
  )
  await nextTask()
  await cleanup()

  expect(exporters.sent.map(({ name }) => name)).toEqual(expected)
})

it('starts one replay when a session callback calls start() again', async () => {
  const startSessionReplay = vi.fn<BrowserSessionReplayModule['startSessionReplay']>(() => replayRuntime())
  const holder: { handle?: BrowserConfigureHandle } = {}
  const handle = configure(
    proxy({
      rum: {
        session: {
          getSessionAttributes: () => {
            holder.handle?.sessionReplay?.start().catch(() => undefined)
            return {}
          },
        },
      },
      sessionReplay: { autoStart: false, load: () => ({ startSessionReplay }), replayUrl: '/replay' },
    })
  )
  cleanup = handle
  holder.handle = handle

  await handle.sessionReplay?.start()
  await nextTask()

  expect(startSessionReplay).toHaveBeenCalledTimes(1)
})

it.each([
  ['before start()', false, true, true],
  ['while the package loads', true, true, true],
  ['in a tab that never recorded', true, false, true],
  ['without discard', true, true, false],
])('remembers withdrawn consent %s', async (_name, autoStart, recorded, discard) => {
  if (recorded) {
    sessionStorage.setItem('lf_session_replay_recording', '{}')
  }
  const startSessionReplay = vi.fn<BrowserSessionReplayModule['startSessionReplay']>(() => replayRuntime())
  let finishLoad: ((module: BrowserSessionReplayModule) => void) | undefined
  const load = async () =>
    new Promise<BrowserSessionReplayModule>((resolve) => {
      finishLoad = resolve
    })
  cleanup = configure(proxy({ rum: { session: true }, sessionReplay: { autoStart, load, replayUrl: '/replay' } }))

  const stopped = cleanup.sessionReplay?.stop({ discard })
  const mark = sessionStorage.getItem('lf_session_replay_withdrawn')
  finishLoad?.({ startSessionReplay })
  await stopped

  expect(mark !== null).toBe(recorded && discard)
  expect(startSessionReplay).not.toHaveBeenCalled()
})

it('leaves a new mark for each withdrawal', async () => {
  sessionStorage.setItem('lf_session_replay_recording', '{}')
  const withdraw = async () => {
    cleanup = configure(
      proxy({ rum: { session: true }, sessionReplay: { autoStart: false, load: () => replayModule({}), replayUrl: '/replay' } })
    )
    await cleanup.sessionReplay?.stop({ discard: true })
    await cleanup()
    return sessionStorage.getItem('lf_session_replay_withdrawn')
  }

  const marks = new Set([await withdraw(), await withdraw()])

  expect(marks.size).toBe(2)
  expect(marks.has(null)).toBe(false)
})

it('leaves the mark to a replay that already runs', async () => {
  sessionStorage.setItem('lf_session_replay_recording', '{}')
  const stop = vi.fn<(options?: { discard?: boolean }) => Promise<void>>(async () => Promise.resolve())
  cleanup = configure(proxy({ rum: { session: true }, sessionReplay: { load: () => replayModule({ stop }), replayUrl: '/replay' } }))
  await nextTask()

  await cleanup.sessionReplay?.stop({ discard: true })

  expect(stop).toHaveBeenCalledWith({ discard: true })
  expect(sessionStorage.getItem('lf_session_replay_withdrawn')).toBeNull()
})

it('discards a replay at once when a callback stops it during startup, before an earlier flush()', async () => {
  const calls: string[] = []
  const holder: { handle?: BrowserConfigureHandle } = {}
  let stopped: Promise<void> | undefined
  const handle = configure(
    proxy({
      sessionReplay: {
        autoStart: false,
        load: () => ({
          startSessionReplay: (config: BrowserSessionReplayPackageConfig) => {
            config.getSessionId?.()
            stopped = holder.handle?.sessionReplay?.stop({ discard: true })
            return replayRuntime({
              flush: async () => {
                calls.push('flush')
                return Promise.resolve()
              },
              stop: async (options) => {
                calls.push(options?.discard === true ? 'discard' : 'stop')
                return Promise.resolve()
              },
            })
          },
        }),
        replayUrl: '/replay',
      },
    })
  )
  cleanup = handle
  holder.handle = handle
  const started = handle.sessionReplay?.start()
  const flushed = handle.sessionReplay?.flush()
  await Promise.all([started, flushed])
  await stopped

  expect(calls[0]).toBe('discard')
})

it('sends metrics to the endpoint that a relative URL named when the application configured it', async () => {
  const href = location.href
  try {
    history.replaceState(null, '', '/shop/')
    cleanup = configure(proxy({ metrics: { metricUrl: 'telemetry/metrics' }, rum: { session: true, webVitals: { metrics: true } } }))
    history.replaceState(null, '', '/login/form/')

    await vi.waitFor(() => {
      expect(resolvedMetricUrls).toEqual([new URL('/shop/telemetry/metrics', href).href])
    })
  } finally {
    history.replaceState(null, '', href)
  }
})

function replayRuntime(overrides: Partial<ReturnType<BrowserSessionReplayModule['startSessionReplay']>> = {}) {
  return {
    flush: async () => Promise.resolve(),
    getSessionId: () => 'recording',
    mode: 'full' as const,
    recording: true,
    stop: async () => Promise.resolve(),
    ...overrides,
  }
}

function replayModule(overrides: Parameters<typeof replayRuntime>[0]): BrowserSessionReplayModule {
  return { startSessionReplay: () => replayRuntime(overrides) }
}
