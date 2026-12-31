/* eslint-disable @typescript-eslint/unbound-method */
import type { Context } from '@opentelemetry/api'
import { createTraceState, ROOT_CONTEXT, trace } from '@opentelemetry/api'
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-web'
import { InMemorySpanExporter, SimpleSpanProcessor, WebTracerProvider } from '@opentelemetry/sdk-trace-web'
import { configureLogfireApi, TailSamplingProcessor } from 'logfire'
import { describe, expect, it, vi } from 'vite-plus/test'

import { BrowserSessionManager } from './browserSession'
import { BrowserSessionSpanProcessor } from './BrowserSessionSpanProcessor'
import { HttpSpanNameProcessor, InteractionSpanNameProcessor, LogfireSpanProcessor } from './LogfireSpanProcessor'

function makeWrapped(): SpanProcessor & { started: Span[] } {
  const started: Span[] = []
  return {
    forceFlush: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    onEnd: vi.fn<(span: ReadableSpan) => void>(),
    onStart: vi.fn<(span: Span, parentContext: Context) => void>((span) => {
      started.push(span)
    }),
    shutdown: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    started,
  }
}

function makeSpan(attributes: Record<string, unknown>, name = 'GET'): Span {
  const span = {
    attributes,
    name,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value
      return span
    },
    updateName(value: string) {
      span.name = value
      return span
    },
  }
  return span as unknown as Span
}

describe('HttpSpanNameProcessor', () => {
  it('keeps the method-only name and puts the path in the message', () => {
    const processor = new HttpSpanNameProcessor()
    const span = makeSpan({ 'http.request.method': 'GET', 'url.full': 'https://example.com/api/thing?q=1' })

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('GET')
    expect(span.attributes).toEqual({
      'http.request.method': 'GET',
      'logfire.msg': 'GET /api/thing',
      'url.full': 'https://example.com/api/thing?q=1',
    })
  })

  it('reads the old HTTP attributes', () => {
    const processor = new HttpSpanNameProcessor()
    const span = makeSpan({ 'http.method': 'GET', 'http.url': 'https://example.com/api/thing' }, 'HTTP GET')

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('HTTP GET')
    expect(span.attributes['logfire.msg']).toBe('HTTP GET /api/thing')
  })

  it('prefers url.full over http.url', () => {
    const processor = new HttpSpanNameProcessor()
    const span = makeSpan({ 'http.request.method': 'GET', 'http.url': 'https://example.com/old', 'url.full': 'https://example.com/new' })

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.attributes['logfire.msg']).toBe('GET /new')
  })

  it('appends the application URL template to the name and sets url.template', () => {
    const getUrlTemplate = vi.fn<(url: URL, method: string) => string | undefined>(() => '/projects/{id}')
    const processor = new HttpSpanNameProcessor(getUrlTemplate)
    const span = makeSpan({ 'http.request.method': 'POST', 'url.full': 'https://example.com/projects/42?q=1' }, 'POST')

    processor.onStart(span, ROOT_CONTEXT)

    expect(getUrlTemplate).toHaveBeenCalledWith(new URL('https://example.com/projects/42?q=1'), 'POST')
    expect(span.name).toBe('POST /projects/{id}')
    expect(span.attributes['url.template']).toBe('/projects/{id}')
    expect(span.attributes['logfire.msg']).toBe('POST /projects/42')
  })

  it('keeps the method-only name when the template callback returns nothing, an empty string, or throws', () => {
    const callbacks: (() => string | undefined)[] = [
      () => undefined,
      () => '',
      () => {
        throw new Error('boom')
      },
    ]
    for (const callback of callbacks) {
      const processor = new HttpSpanNameProcessor(callback)
      const span = makeSpan({ 'http.request.method': 'GET', 'url.full': 'https://example.com/api/thing' })

      expect(() => {
        processor.onStart(span, ROOT_CONTEXT)
      }).not.toThrow()
      expect(span.name).toBe('GET')
      expect(span.attributes['url.template']).toBeUndefined()
      expect(span.attributes['logfire.msg']).toBe('GET /api/thing')
    }
  })

  it.each([
    ['a rewritten URL', { 'url.full': 'https://example.com/shares/-' }, 'GET /shares/-'],
    ['one rewritten copy of the URL', { 'http.url': 'https://example.com/shares/-' }, 'GET /shares/-'],
    ['a URL that is no longer a URL', { 'url.full': '[hidden]' }, 'GET'],
    ['a message from the application', { 'logfire.msg': 'share opened', 'url.full': 'https://example.com/shares/-' }, 'share opened'],
    ['no rewrite', {}, 'GET /shares/abc123'],
  ])('follows %s at the end of the span', (_, changes, message) => {
    const processor = new HttpSpanNameProcessor()
    const span = makeSpan({ 'http.request.method': 'GET', 'url.full': 'https://example.com/shares/abc123' })

    processor.onStart(span, ROOT_CONTEXT)
    Object.assign(span.attributes, changes)
    processor.onEnd(span)

    expect(span.attributes['logfire.msg']).toBe(message)
  })

  it('leaves spans without a method alone', () => {
    const getUrlTemplate = vi.fn<(url: URL, method: string) => string | undefined>(() => '/x')
    const processor = new HttpSpanNameProcessor(getUrlTemplate)
    const span = makeSpan({ 'url.full': 'https://example.com/api/thing' }, 'checkout')

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('checkout')
    expect(span.attributes).toEqual({ 'url.full': 'https://example.com/api/thing' })
    expect(getUrlTemplate).not.toHaveBeenCalled()
  })

  it('leaves Logfire spans with HTTP attributes alone', () => {
    const getUrlTemplate = vi.fn<(url: URL, method: string) => string | undefined>(() => '/x')
    const processor = new HttpSpanNameProcessor(getUrlTemplate)
    const attributes = {
      'http.request.method': 'GET',
      'logfire.msg': 'loading GET',
      'logfire.msg_template': 'loading {http.request.method}',
      'url.full': 'https://example.com/api/thing',
    }
    const span = makeSpan({ ...attributes }, 'loading {http.request.method}')

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('loading {http.request.method}')
    expect(span.attributes).toEqual(attributes)
    expect(getUrlTemplate).not.toHaveBeenCalled()
  })

  it('leaves the span alone when the url is not an absolute url', () => {
    const processor = new HttpSpanNameProcessor()
    const span = makeSpan({ 'http.method': 'GET', 'http.url': '/api/thing' })

    expect(() => {
      processor.onStart(span, ROOT_CONTEXT)
    }).not.toThrow()
    expect(span.name).toBe('GET')
    expect(span.attributes['logfire.msg']).toBeUndefined()
  })

  it('leaves the span alone when the url is not a string', () => {
    const processor = new HttpSpanNameProcessor()
    const span = makeSpan({ 'http.method': 'GET', 'http.url': 42 })

    expect(() => {
      processor.onStart(span, ROOT_CONTEXT)
    }).not.toThrow()
    expect(span.name).toBe('GET')
    expect(span.attributes['logfire.msg']).toBeUndefined()
  })

  it('keeps the message and template on a span that tail sampling keeps at its end', () => {
    const exporter = new InMemorySpanExporter()
    const provider = new WebTracerProvider({
      spanProcessors: [
        new HttpSpanNameProcessor(() => '/api/{id}'),
        new TailSamplingProcessor(new LogfireSpanProcessor(new SimpleSpanProcessor(exporter), false), ({ event }) =>
          event === 'end' ? 1 : 0
        ),
      ],
    })

    provider
      .getTracer('test')
      .startSpan('HTTP GET', { attributes: { 'http.method': 'GET', 'http.url': 'https://example.com/api/42' } })
      .end()

    const [span] = exporter.getFinishedSpans()
    expect(span?.name).toBe('HTTP GET /api/{id}')
    expect(span?.attributes).toEqual({
      'http.method': 'GET',
      'http.url': 'https://example.com/api/42',
      'logfire.msg': 'HTTP GET /api/42',
      'url.template': '/api/{id}',
    })
  })
})

describe('InteractionSpanNameProcessor', () => {
  it('names the span by event type and puts the target XPath in the message', () => {
    const processor = new InteractionSpanNameProcessor()
    const span = makeSpan({ event_type: 'click', target_element: 'BUTTON', target_xpath: '//div[2]/button[1]' }, 'click')

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('click')
    expect(span.attributes).toEqual({
      event_type: 'click',
      'logfire.msg': 'click //div[2]/button[1]',
      target_element: 'BUTTON',
      target_xpath: '//div[2]/button[1]',
    })
  })

  it('uses the event type as the message when the XPath is empty', () => {
    const processor = new InteractionSpanNameProcessor()
    const span = makeSpan({ event_type: 'submit', target_xpath: '' }, 'submit')

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('submit')
    expect(span.attributes['logfire.msg']).toBe('submit')
  })

  it('keeps the event-type name when a listener navigates and puts the destination path in the message', () => {
    const processor = new InteractionSpanNameProcessor()
    const span = makeSpan({ event_type: 'click', target_xpath: '//*[@id="open"]' }, 'click')

    processor.onStart(span, ROOT_CONTEXT)
    span.updateName('Navigation: /projects/123#tab?q=secret')

    expect(span.name).toBe('click')
    expect(span.attributes['logfire.msg']).toBe('click //*[@id="open"] → /projects/123')
  })

  it('follows an XPath that is rewritten after the start', () => {
    const processor = new InteractionSpanNameProcessor()
    const span = makeSpan({ event_type: 'click', target_xpath: '//*[@id="jane"]' }, 'click')

    processor.onStart(span, ROOT_CONTEXT)
    span.updateName('Navigation: /projects/123')
    span.attributes['target_xpath'] = '//button'
    processor.onEnd(span)

    expect(span.attributes['logfire.msg']).toBe('click //button → /projects/123')
  })

  it('passes other renames of an interaction span through', () => {
    const processor = new InteractionSpanNameProcessor()
    const span = makeSpan({ event_type: 'click', target_xpath: '//button[1]' }, 'click')

    processor.onStart(span, ROOT_CONTEXT)
    span.updateName('checkout click')

    expect(span.name).toBe('checkout click')
    expect(span.attributes['logfire.msg']).toBe('click //button[1]')
  })

  it('leaves spans without interaction attributes alone', () => {
    const processor = new InteractionSpanNameProcessor()
    const span = makeSpan({ event_type: 'click' }, 'checkout')

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('checkout')
    expect(span.attributes).toEqual({ event_type: 'click' })
  })

  it('leaves Logfire spans with interaction attributes alone', () => {
    const processor = new InteractionSpanNameProcessor()
    const attributes = {
      event_type: 'click',
      'logfire.msg': 'clicked //button[1]',
      'logfire.msg_template': 'clicked {target_xpath}',
      target_xpath: '//button[1]',
    }
    const span = makeSpan({ ...attributes }, 'clicked {target_xpath}')

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('clicked {target_xpath}')
    expect(span.attributes).toEqual(attributes)
  })

  it('keeps the event-type name and message on a span that tail sampling keeps at its end', () => {
    const exporter = new InMemorySpanExporter()
    const provider = new WebTracerProvider({
      spanProcessors: [
        new InteractionSpanNameProcessor(),
        new TailSamplingProcessor(new LogfireSpanProcessor(new SimpleSpanProcessor(exporter), false), ({ event }) =>
          event === 'end' ? 1 : 0
        ),
      ],
    })

    const click = provider.getTracer('test').startSpan('click', { attributes: { event_type: 'click', target_xpath: '//*[@id="save"]' } })
    click.updateName('Navigation: /projects/42')
    click.end()

    const [span] = exporter.getFinishedSpans()
    expect(span?.name).toBe('click')
    expect(span?.attributes).toEqual({
      event_type: 'click',
      'logfire.msg': 'click //*[@id="save"] → /projects/42',
      target_xpath: '//*[@id="save"]',
    })
  })

  it.each([
    ['//*[@id="password=customer-secret"]', 'password'],
    ['//*[@id="auth-button"]', 'auth'],
    ['//*[@id="session-menu"]/li[2]', 'session'],
  ])('scrubs the XPath %s in both the target_xpath attribute and the message', (targetXPath, match) => {
    const exporter = new InMemorySpanExporter()
    const provider = new WebTracerProvider({
      spanProcessors: [new InteractionSpanNameProcessor(), new LogfireSpanProcessor(new SimpleSpanProcessor(exporter), false)],
    })

    provider
      .getTracer('test')
      .startSpan('click', { attributes: { event_type: 'click', target_xpath: targetXPath } })
      .end()

    const [span] = exporter.getFinishedSpans()
    expect(span?.attributes).toEqual({
      event_type: 'click',
      'logfire.msg': `click [Scrubbed due to '${match}']`,
      'logfire.scrubbed': JSON.stringify([{ matched_substring: match, path: ['attributes', 'target_xpath'] }]),
      target_xpath: `[Scrubbed due to '${match}']`,
    })
  })

  it('keeps the destination path when it scrubs the XPath in the message', () => {
    const exporter = new InMemorySpanExporter()
    const provider = new WebTracerProvider({
      spanProcessors: [new InteractionSpanNameProcessor(), new LogfireSpanProcessor(new SimpleSpanProcessor(exporter), false)],
    })

    const click = provider
      .getTracer('test')
      .startSpan('click', { attributes: { event_type: 'click', target_xpath: '//*[@id="password"]' } })
    click.updateName('Navigation: /projects/42')
    click.end()

    const [span] = exporter.getFinishedSpans()
    expect(span?.attributes['logfire.msg']).toBe("click [Scrubbed due to 'password'] → /projects/42")
  })

  it('builds the destination path in the message with the given callback', () => {
    const getDestinationPath = vi.fn<(url: URL) => string | undefined>((url) => url.pathname.replace(/\/[^/]+$/u, '/{code}'))
    const processor = new InteractionSpanNameProcessor(getDestinationPath)
    const span = makeSpan({ event_type: 'click', target_xpath: '//*[@id="open"]' }, 'click')

    processor.onStart(span, ROOT_CONTEXT)
    span.updateName('Navigation: /auth/device/ABCD-1234#top?q=secret')

    expect(getDestinationPath).toHaveBeenCalledTimes(1)
    expect(getDestinationPath.mock.calls[0]?.[0].pathname).toBe('/auth/device/ABCD-1234')
    expect(getDestinationPath.mock.calls[0]?.[0].search).toBe('')
    expect(span.name).toBe('click')
    expect(span.attributes['logfire.msg']).toBe('click //*[@id="open"] → /auth/device/{code}')
  })

  it('keeps the XPath in both places when the application declares target_xpath safe', () => {
    configureLogfireApi({ scrubbing: { safeKeys: ['target_xpath'] } })
    try {
      const exporter = new InMemorySpanExporter()
      const provider = new WebTracerProvider({
        spanProcessors: [new InteractionSpanNameProcessor(), new LogfireSpanProcessor(new SimpleSpanProcessor(exporter), false)],
      })

      provider
        .getTracer('test')
        .startSpan('click', { attributes: { event_type: 'click', target_xpath: '//*[@id="password"]' } })
        .end()

      const [span] = exporter.getFinishedSpans()
      expect(span?.attributes).toEqual({
        event_type: 'click',
        'logfire.msg': 'click //*[@id="password"]',
        target_xpath: '//*[@id="password"]',
      })
    } finally {
      configureLogfireApi({ scrubbing: {} })
    }
  })

  it('passes a destination path that starts with two slashes as a path', () => {
    const getDestinationPath = vi.fn<(url: URL) => string | undefined>((url) => url.pathname)
    const processor = new InteractionSpanNameProcessor(getDestinationPath)
    const span = makeSpan({ event_type: 'click', target_xpath: '//*[@id="open"]' }, 'click')

    processor.onStart(span, ROOT_CONTEXT)
    span.updateName('Navigation: //evil.example/x')

    expect(getDestinationPath.mock.calls[0]?.[0].host).toBe('localhost')
    expect(span.attributes['logfire.msg']).toBe('click //*[@id="open"] → //evil.example/x')
  })

  it('passes the whole destination URL to the callback, as for the page attributes', () => {
    vi.stubGlobal('location', { href: 'https://app.example.com/documents/customer-secret?private=1#top' })
    try {
      const getDestinationPath = vi.fn<(url: URL) => string | undefined>((url) =>
        url.searchParams.has('private') ? '/documents/{id}' : url.pathname
      )
      const processor = new InteractionSpanNameProcessor(getDestinationPath)
      const span = makeSpan({ event_type: 'click', target_xpath: '//*[@id="open"]' }, 'click')

      processor.onStart(span, ROOT_CONTEXT)
      span.updateName('Navigation: /documents/customer-secret#top?private=1')

      expect(getDestinationPath.mock.calls[0]?.[0].href).toBe('https://app.example.com/documents/customer-secret?private=1#top')
      expect(span.attributes['logfire.msg']).toBe('click //*[@id="open"] → /documents/{id}')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('drops an earlier destination when a later navigation has no path', () => {
    const processor = new InteractionSpanNameProcessor((url) => (url.pathname === '/private' ? undefined : url.pathname))
    const span = makeSpan({ event_type: 'click', target_xpath: '//*[@id="open"]' }, 'click')

    processor.onStart(span, ROOT_CONTEXT)
    span.updateName('Navigation: /projects/42')
    expect(span.attributes['logfire.msg']).toBe('click //*[@id="open"] → /projects/42')
    span.updateName('Navigation: /private')

    expect(span.name).toBe('click')
    expect(span.attributes['logfire.msg']).toBe('click //*[@id="open"]')
  })

  it('leaves the destination out of the message when the callback returns no path or throws', () => {
    for (const getDestinationPath of [
      () => undefined,
      () => {
        throw new Error('boom')
      },
    ]) {
      const processor = new InteractionSpanNameProcessor(getDestinationPath)
      const span = makeSpan({ event_type: 'click', target_xpath: '//*[@id="open"]' }, 'click')

      processor.onStart(span, ROOT_CONTEXT)
      span.updateName('Navigation: /projects/123')

      expect(span.name).toBe('click')
      expect(span.attributes['logfire.msg']).toBe('click //*[@id="open"]')
    }
  })
})

describe('LogfireSpanProcessor', () => {
  it('scrubs spans before export but keeps the browser URL attributes', () => {
    const wrapped = makeWrapped()
    const processor = new LogfireSpanProcessor(wrapped, false)
    const span = {
      attributes: {
        'logfire.session.tier': 'paid',
        'logfire.session.password': 'hunter2',
        'logfire.page.url.full': 'https://app.example.com/?page_secret=kept',
        'web_vital.lcp.url': 'https://cdn.example.com/a.jpg?secret=kept',
        'web_vital.lcp.landing_route': '/auth/callback',
        'route_handoff.to_route': '/auth/authenticate',
        'browser.main_thread_window.script.0.source_url': 'https://app.example.com/auth.js',
        'url.template': '/auth/sessions/{id}',
        'app.url': 'https://app.example.com/?secret=abc',
        'app.password': 'hunter2',
      },
      events: [],
      links: [],
      name: 'GET',
      status: { code: 0 },
    } as unknown as ReadableSpan

    processor.onEnd(span)

    expect(span.attributes).toEqual({
      'logfire.session.tier': 'paid',
      'logfire.session.password': "[Scrubbed due to 'password']",
      'logfire.page.url.full': 'https://app.example.com/?page_secret=kept',
      'web_vital.lcp.url': 'https://cdn.example.com/a.jpg?secret=kept',
      'web_vital.lcp.landing_route': '/auth/callback',
      'route_handoff.to_route': '/auth/authenticate',
      'browser.main_thread_window.script.0.source_url': 'https://app.example.com/auth.js',
      'url.template': '/auth/sessions/{id}',
      'app.url': "[Scrubbed due to 'secret']",
      'app.password': "[Scrubbed due to 'password']",
      'logfire.scrubbed': JSON.stringify([
        { matched_substring: 'password', path: ['attributes', 'logfire.session', 'password'] },
        { matched_substring: 'secret', path: ['attributes', 'app.url'] },
        { matched_substring: 'password', path: ['attributes', 'app.password'] },
      ]),
    })
    expect(wrapped.onEnd).toHaveBeenCalledWith(span)
  })

  it('keeps application-declared safe keys', () => {
    configureLogfireApi({ scrubbing: { safeKeyPrefixes: ['app.checkout.'], safeKeys: ['app.result'] } })
    try {
      const processor = new LogfireSpanProcessor(makeWrapped(), false)
      const span = {
        attributes: {
          'app.result': 'success_authenticated',
          'app.checkout.step': 'bootstrap_auth_dependency',
          'app.label': 'auth_ok',
        },
        events: [],
        links: [],
        name: 'checkout',
        status: { code: 0 },
      } as unknown as ReadableSpan

      processor.onEnd(span)

      expect(span.attributes).toEqual({
        'app.result': 'success_authenticated',
        'app.checkout.step': 'bootstrap_auth_dependency',
        'app.label': "[Scrubbed due to 'auth']",
        'logfire.scrubbed': JSON.stringify([{ matched_substring: 'auth', path: ['attributes', 'app.label'] }]),
      })
    } finally {
      configureLogfireApi({ scrubbing: {} })
    }
  })

  it('keeps the session id that the SDK set and scrubs one that the application set', () => {
    const exporter = new InMemorySpanExporter()
    const sessionManager = new BrowserSessionManager({ generateId: () => 'sdk-session', storage: null })
    const provider = new WebTracerProvider({
      spanProcessors: [new BrowserSessionSpanProcessor(sessionManager), new LogfireSpanProcessor(new SimpleSpanProcessor(exporter), false)],
    })
    const tracer = provider.getTracer('app')

    tracer.startSpan('from the SDK').end()
    const replaced = tracer.startSpan('from the application')
    replaced.setAttributes({ 'logfire.session_replay.id': 'app-recording', 'session.id': 'app-session' })
    replaced.end()

    expect(
      exporter.getFinishedSpans().map(({ attributes }) => [attributes['session.id'], attributes['logfire.session_replay.id']])
    ).toEqual([
      ['sdk-session', undefined],
      ["[Scrubbed due to 'session']", "[Scrubbed due to 'session']"],
    ])
  })

  it('scrubs the XPath in the message when the event type is scrubbed too', () => {
    configureLogfireApi({ scrubbing: { extraPatterns: ['tap', 'jane'] } })
    try {
      const attributes: Record<string, unknown> = { event_type: 'card-tap', target_xpath: '//*[@id="jane"]' }
      const span = Object.assign(makeSpan(attributes, 'card-tap'), { events: [], links: [], status: { code: 0 } })
      new InteractionSpanNameProcessor().onStart(span, ROOT_CONTEXT)

      new LogfireSpanProcessor(makeWrapped(), false).onEnd(span)

      expect(attributes['logfire.msg']).toBe("[Scrubbed due to 'tap'] [Scrubbed due to 'jane']")
    } finally {
      configureLogfireApi({ scrubbing: {} })
    }
  })

  it('scrubs session-named keys that an application puts on events and links', () => {
    const processor = new LogfireSpanProcessor(makeWrapped(), false)
    const span = {
      attributes: {},
      events: [{ attributes: { 'session.id': 'secret-1', 'logfire.page.url.full': 'https://app.example.com/?secret=abc' } }],
      links: [{ attributes: { 'logfire.session_replay.id': 'secret-2' } }],
      name: 'GET',
      status: { code: 0 },
    } as unknown as ReadableSpan

    processor.onEnd(span)

    expect(span.events[0]?.attributes).toEqual({
      'session.id': "[Scrubbed due to 'session']",
      'logfire.page.url.full': "[Scrubbed due to 'secret']",
    })
    expect(span.links[0]?.attributes).toEqual({ 'logfire.session_replay.id': "[Scrubbed due to 'session']" })
  })

  it('leaves interaction span names to InteractionSpanNameProcessor', () => {
    const wrapped = makeWrapped()
    const processor = new LogfireSpanProcessor(wrapped, false)
    const span = makeSpan({ event_type: 'click', target_xpath: '//button[1]' }, 'click')

    processor.onStart(span, ROOT_CONTEXT)

    expect(span.name).toBe('click')
    expect(span.attributes).toEqual({ event_type: 'click', target_xpath: '//button[1]' })
  })
})

describe('console output', () => {
  it('leaves out the trace state of the span, its parent, and its links', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const provider = new WebTracerProvider({
      spanProcessors: [new LogfireSpanProcessor(new SimpleSpanProcessor(new InMemorySpanExporter()), true)],
    })
    const upstream = {
      isRemote: true,
      spanId: '1234567890abcdef',
      traceFlags: 1,
      traceId: '1234567890abcdef1234567890abcdef',
      traceState: createTraceState('vendor=opaque-value'),
    }
    try {
      provider
        .getTracer('test')
        .startSpan('child', { links: [{ context: upstream }] }, trace.setSpanContext(ROOT_CONTEXT, upstream))
        .end()

      const printed = log.mock.calls[0]?.at(-1) as Record<string, unknown>
      const expected = { isRemote: true, spanId: '1234567890abcdef', traceFlags: 1, traceId: '1234567890abcdef1234567890abcdef' }
      expect(printed['parentSpanContext']).toEqual(expected)
      expect(printed['links']).toEqual([{ context: expected }])
      expect(printed).not.toHaveProperty('traceState')
    } finally {
      log.mockRestore()
    }
  })
})
