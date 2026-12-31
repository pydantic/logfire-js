import { ROOT_CONTEXT } from '@opentelemetry/api'
import { INTERACTION_CONTEXT } from './interactionContext'
import type { Span } from '@opentelemetry/sdk-trace-web'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { BrowserSessionSpanProcessor } from './BrowserSessionSpanProcessor'
import { BrowserSessionManager } from './browserSession'
import { BrowserSessionReplayState } from './sessionReplay'
import type { BrowserSessionReplayRuntime } from './sessionReplay'

class TestSpan {
  readonly attributes: Record<string, unknown> = {}
  readonly instrumentationScope: { name: string }
  readonly name: string

  constructor(name = 'test span', instrumentationScopeName = 'test-tracer') {
    this.name = name
    this.instrumentationScope = { name: instrumentationScopeName }
  }

  setAttribute(key: string, value: unknown): this {
    this.attributes[key] = value
    return this
  }

  setAttributes(values: Record<string, unknown>): this {
    Object.assign(this.attributes, values)
    return this
  }
}

class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>()

  get length(): number {
    return this.items.size
  }

  clear(): void {
    this.items.clear()
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null
  }

  removeItem(key: string): void {
    this.items.delete(key)
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value)
  }
}

const originalLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location')

function createProcessor(
  options: ConstructorParameters<typeof BrowserSessionManager>[0] = {},
  replayState?: BrowserSessionReplayState
): BrowserSessionSpanProcessor {
  return new BrowserSessionSpanProcessor(
    new BrowserSessionManager({
      generateId: () => 'session-1',
      now: () => 1_000,
      storage: new MemoryStorage(),
      storageKey: 'test-session',
      ...options,
    }),
    replayState
  )
}

function createSpan(): TestSpan {
  return new TestSpan()
}

function setLocation(location: { href: string } | undefined): void {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: location,
  })
}

function startSpan(processor: BrowserSessionSpanProcessor, span: TestSpan): void {
  processor.onStart(span as unknown as Span, ROOT_CONTEXT)
}

function createReplayRuntime(
  mode: BrowserSessionReplayRuntime['mode']
): BrowserSessionReplayRuntime & Pick<Required<BrowserSessionReplayRuntime>, 'captureError'> {
  return {
    mode,
    recording: true,
    captureError: () => undefined,
    flush: async () => Promise.resolve(),
    getSessionId: () => 'session-1',
    stop: async () => Promise.resolve(),
  }
}

describe('BrowserSessionSpanProcessor', () => {
  it('preserves frozen interaction identity without reading current route or user context', () => {
    const processor = createProcessor()
    const span = createSpan()
    const attributes = {
      'session.id': 'original-session',
      'logfire.page.route': '/original',
      'logfire.session_replay.id': 'original-recording',
    }
    processor.onStart(span as unknown as Span, ROOT_CONTEXT.setValue(INTERACTION_CONTEXT, attributes))
    expect(span.attributes).toEqual(attributes)
  })
  afterEach(() => {
    if (originalLocationDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'location')
    } else {
      Object.defineProperty(globalThis, 'location', originalLocationDescriptor)
    }
  })

  it('stamps session and default URL attributes', () => {
    setLocation({ href: 'https://example.com/dashboard?tab=activity#recent' })
    const span = createSpan()

    startSpan(createProcessor(), span)

    expect(span.attributes).toEqual({
      'logfire.page.url.full': 'https://example.com/dashboard',
      'logfire.page.url.path': '/dashboard',
      'session.id': 'session-1',
    })
    expect(span.attributes).not.toHaveProperty('browser.session.id')
  })

  it('leaves Web Vital page context to the navigation-aware reporter', () => {
    setLocation({ href: 'https://example.com/settings' })
    const span = new TestSpan('web_vital.lcp', 'logfire-web-vitals')

    startSpan(
      createProcessor({
        getRouteName: () => '/settings',
        getSessionAttributes: () => ({ account_tier: 'pro' }),
        getUser: () => ({ id: 'user-1' }),
      }),
      span
    )

    expect(span.attributes).toEqual({
      'logfire.session.account_tier': 'pro',
      'session.id': 'session-1',
      'user.id': 'user-1',
    })
  })

  it('leaves route handoff page context to the handoff reporter', () => {
    setLocation({ href: 'https://example.com/projects/1' })
    const span = new TestSpan('route_handoff', 'logfire-web-vitals')

    startSpan(createProcessor({ getRouteName: () => '/projects/:id', getUser: () => ({ id: 'user-1' }) }), span)

    expect(span.attributes).toEqual({ 'session.id': 'session-1', 'user.id': 'user-1' })
  })

  it('remembers the route of each URL for later Web Vital reports', () => {
    let route = '/products/:id'
    const sessionManager = new BrowserSessionManager({
      getRouteName: () => route,
      storage: null,
    })
    const processor = new BrowserSessionSpanProcessor(sessionManager)
    setLocation({ href: 'https://example.com/products/123?token=secret' })
    startSpan(processor, createSpan())

    route = '/settings'
    setLocation({ href: 'https://example.com/settings' })
    startSpan(processor, createSpan())

    expect(sessionManager.getNavigationRouteName(new URL('https://example.com/products/123'))).toBe('/products/:id')
  })

  it('keeps page context for non-Web-Vital spans from the Web Vitals tracer', () => {
    setLocation({ href: 'https://example.com/settings' })
    const span = new TestSpan('custom-span', 'logfire-web-vitals')

    startSpan(createProcessor({ getRouteName: () => '/settings' }), span)

    expect(span.attributes).toMatchObject({
      'logfire.page.route': '/settings',
      'logfire.page.url.path': '/settings',
    })
  })

  it('does not treat periodic main-thread summaries as session activity', () => {
    let now = 0
    let sessionNumber = 0
    const sessionManager = new BrowserSessionManager({
      generateId: () => `session-${(++sessionNumber).toString()}`,
      idleTimeoutMs: 30_000,
      now: () => now,
      storage: new MemoryStorage(),
      storageKey: 'test-session',
      urlAttributes: false,
    })
    const processor = new BrowserSessionSpanProcessor(sessionManager)
    const firstSpan = new TestSpan()
    startSpan(processor, firstSpan)

    now = 20_000
    const firstSummary = new TestSpan('browser.main_thread_window', 'logfire-long-animation-frames')
    startSpan(processor, firstSummary)
    now = 31_000
    const secondSummary = new TestSpan('browser.main_thread_window', 'logfire-long-animation-frames')
    startSpan(processor, secondSummary)

    expect(firstSpan.attributes['session.id']).toBe('session-1')
    expect(firstSummary.attributes['session.id']).toBe('session-1')
    expect(secondSummary.attributes['session.id']).toBe('session-2')
  })

  it('continues to treat long-animation-frame diagnostics as session activity', () => {
    let now = 0
    let sessionNumber = 0
    const sessionManager = new BrowserSessionManager({
      generateId: () => `session-${(++sessionNumber).toString()}`,
      idleTimeoutMs: 30_000,
      now: () => now,
      storage: new MemoryStorage(),
      storageKey: 'test-session',
      urlAttributes: false,
    })
    const processor = new BrowserSessionSpanProcessor(sessionManager)
    startSpan(processor, new TestSpan())

    now = 20_000
    const diagnostic = new TestSpan('browser.long_animation_frame', 'logfire-long-animation-frames')
    startSpan(processor, diagnostic)
    now = 31_000
    const summary = new TestSpan('browser.main_thread_window', 'logfire-long-animation-frames')
    startSpan(processor, summary)

    expect(diagnostic.attributes['session.id']).toBe('session-1')
    expect(summary.attributes['session.id']).toBe('session-1')
  })

  it('stamps session dimensions and evaluates the route for each span', () => {
    let route = '/products/:id'
    const processor = createProcessor({
      getRouteName: () => route,
      getSessionAttributes: () => ({
        account_tier: 'pro',
        beta_user: true,
        empty_label: '',
        paid: false,
        seats: 12,
      }),
      urlAttributes: false,
    })
    const firstSpan = createSpan()
    const secondSpan = createSpan()

    startSpan(processor, firstSpan)
    route = ''
    startSpan(processor, secondSpan)

    expect(firstSpan.attributes).toEqual({
      'logfire.page.route': '/products/:id',
      'logfire.session.account_tier': 'pro',
      'logfire.session.beta_user': true,
      'logfire.session.empty_label': '',
      'logfire.session.paid': false,
      'logfire.session.seats': 12,
      'session.id': 'session-1',
    })
    expect(secondSpan.attributes['logfire.page.route']).toBe('')
  })

  it('follows the current user without rotating the browser session', () => {
    let user: { id: string; name?: string; email?: string } | undefined
    const processor = createProcessor({
      getRouteName: () => '/account',
      getUser: () => user,
      urlAttributes: false,
    })
    const anonymous = createSpan()
    startSpan(processor, anonymous)
    user = { email: 'alice@example.com', id: 'user-a', name: 'Alice' }
    const identified = createSpan()
    startSpan(processor, identified)
    user = { id: 'user-b' }
    const switched = createSpan()
    startSpan(processor, switched)
    user = undefined
    const loggedOut = createSpan()
    startSpan(processor, loggedOut)

    expect(anonymous.attributes).toEqual({ 'logfire.page.route': '/account', 'session.id': 'session-1' })
    expect(identified.attributes).toEqual({
      'logfire.page.route': '/account',
      'session.id': 'session-1',
      'user.email': 'alice@example.com',
      'user.id': 'user-a',
      'user.name': 'Alice',
    })
    expect(switched.attributes).toEqual({
      'logfire.page.route': '/account',
      'session.id': 'session-1',
      'user.id': 'user-b',
    })
    expect(loggedOut.attributes).toEqual({ 'logfire.page.route': '/account', 'session.id': 'session-1' })
  })

  it('contains hostile user callbacks without suppressing other context', () => {
    const replayState = new BrowserSessionReplayState()
    replayState.setReplay(createReplayRuntime('full'))
    const span = createSpan()

    expect(() => {
      startSpan(
        createProcessor(
          {
            getRouteName: () => '/account',
            getSessionAttributes: () => ({ tier: 'pro' }),
            getUser: () => {
              throw new Error('identity unavailable')
            },
            urlAttributes: false,
          },
          replayState
        ),
        span
      )
    }).not.toThrow()
    expect(span.attributes).toEqual({
      'logfire.page.route': '/account',
      'logfire.session.tier': 'pro',
      'logfire.session_replay.active': true,
      'logfire.session_replay.mode': 'full',
      'session.id': 'session-1',
    })
  })

  it('keeps route evaluation independent from URL sanitization failures', () => {
    setLocation({ href: 'https://example.com/dashboard' })
    const span = createSpan()

    startSpan(
      createProcessor({
        getRouteName: () => '/dashboard',
        urlAttributes: () => {
          throw new Error('cannot sanitize')
        },
      }),
      span
    )

    expect(span.attributes).toEqual({
      'logfire.page.route': '/dashboard',
      'session.id': 'session-1',
    })
  })

  it.each([
    ['absent', undefined],
    ['undefined', () => undefined],
    ['non-string', () => 123 as never],
    [
      'throwing',
      () => {
        throw new Error('router unavailable')
      },
    ],
  ])('omits a %s route result without suppressing other attributes', (_name, getRouteName) => {
    const replayState = new BrowserSessionReplayState()
    replayState.setReplay(createReplayRuntime('full'))
    const span = createSpan()

    startSpan(
      createProcessor(
        {
          ...(getRouteName === undefined ? {} : { getRouteName }),
          getSessionAttributes: () => ({ tier: 'pro' }),
          urlAttributes: false,
        },
        replayState
      ),
      span
    )

    expect(span.attributes).toEqual({
      'logfire.session.tier': 'pro',
      'logfire.session_replay.active': true,
      'logfire.session_replay.mode': 'full',
      'session.id': 'session-1',
    })
  })

  it('suppresses URL attributes when configured', () => {
    setLocation({ href: 'https://example.com/dashboard?tab=activity#recent' })
    const span = createSpan()

    startSpan(createProcessor({ urlAttributes: false }), span)

    expect(span.attributes).toEqual({
      'session.id': 'session-1',
    })
  })

  it('applies sanitized URL attributes from the callback', () => {
    setLocation({ href: 'https://example.com/dashboard?tab=activity#recent' })
    const span = createSpan()

    startSpan(
      createProcessor({
        urlAttributes: (url) => ({
          full: `${url.origin}${url.pathname}`,
          path: '/sanitized',
        }),
      }),
      span
    )

    expect(span.attributes).toEqual({
      'logfire.page.url.full': 'https://example.com/dashboard',
      'logfire.page.url.path': '/sanitized',
      'session.id': 'session-1',
    })
  })

  it('uses only explicit Logfire page URL attributes', () => {
    setLocation({ href: 'https://example.com/products/123?token=secret' })
    const span = createSpan()

    startSpan(createProcessor(), span)

    expect(span.attributes).toEqual({
      'logfire.page.url.full': 'https://example.com/products/123',
      'logfire.page.url.path': '/products/123',
      'session.id': 'session-1',
    })
  })

  it('allows an explicit callback to emit the raw page URL', () => {
    setLocation({ href: 'https://example.com/products/123?token=secret#details' })
    const span = createSpan()

    startSpan(
      createProcessor({
        urlAttributes: (url) => ({ full: url.href, path: url.pathname }),
      }),
      span
    )

    expect(span.attributes).toEqual({
      'logfire.page.url.full': 'https://example.com/products/123?token=secret#details',
      'logfire.page.url.path': '/products/123',
      'session.id': 'session-1',
    })
  })

  it('does not throw when location is unavailable', () => {
    setLocation(undefined)
    const span = createSpan()

    expect(() => {
      startSpan(createProcessor(), span)
    }).not.toThrow()
    expect(span.attributes).toEqual({
      'session.id': 'session-1',
    })
  })

  it('does not throw when URL sanitization throws', () => {
    setLocation({ href: 'https://example.com/dashboard?tab=activity#recent' })
    const span = createSpan()

    expect(() => {
      startSpan(
        createProcessor({
          urlAttributes: () => {
            throw new Error('cannot sanitize')
          },
        }),
        span
      )
    }).not.toThrow()
    expect(span.attributes).toEqual({
      'session.id': 'session-1',
    })
  })

  it('stamps active replay state attributes', () => {
    const replayState = new BrowserSessionReplayState()
    replayState.setReplay(createReplayRuntime('full'))
    const span = createSpan()

    startSpan(createProcessor({}, replayState), span)

    expect(span.attributes).toEqual({
      'logfire.session_replay.active': true,
      'logfire.session_replay.mode': 'full',
      'session.id': 'session-1',
    })
  })

  it('links the DOM recording without replacing the RUM session id', () => {
    const replayState = new BrowserSessionReplayState()
    replayState.setReplay({ ...createReplayRuntime('full'), getRecordingId: () => 'recording-1' })
    const span = createSpan()
    startSpan(createProcessor({}, replayState), span)
    expect(span.attributes).toEqual({
      'logfire.session_replay.active': true,
      'logfire.session_replay.mode': 'full',
      'logfire.session_replay.id': 'recording-1',
      'session.id': 'session-1',
    })
  })

  it('does not link a span while the recording identity is unavailable', () => {
    const replayState = new BrowserSessionReplayState()
    replayState.setReplay({ ...createReplayRuntime('full'), getRecordingId: () => '' })
    const span = createSpan()
    startSpan(createProcessor({}, replayState), span)
    expect(span.attributes).toEqual({ 'session.id': 'session-1' })
  })

  it('reads live replay mode on each span start', () => {
    let mode: BrowserSessionReplayRuntime['mode'] = 'buffer'
    const replayState = new BrowserSessionReplayState()
    replayState.setReplay({
      get mode(): 'full' | 'buffer' | 'off' {
        return mode
      },
      recording: true,
      captureError: () => undefined,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
    })
    const processor = createProcessor({}, replayState)
    const firstSpan = createSpan()
    const secondSpan = createSpan()

    startSpan(processor, firstSpan)
    mode = 'full'
    startSpan(processor, secondSpan)

    expect(firstSpan.attributes).toEqual({
      'logfire.session_replay.active': true,
      'logfire.session_replay.mode': 'buffer',
      'session.id': 'session-1',
    })
    expect(secondSpan.attributes).toEqual({
      'logfire.session_replay.active': true,
      'logfire.session_replay.mode': 'full',
      'session.id': 'session-1',
    })
  })

  it('does not stamp replay state when replay is absent, stopped, or off', () => {
    const replayState = new BrowserSessionReplayState()
    const beforeReplay = createSpan()
    startSpan(createProcessor({}, replayState), beforeReplay)
    expect(beforeReplay.attributes).toEqual({
      'session.id': 'session-1',
    })

    replayState.setReplay(createReplayRuntime('off'))
    const sampledOff = createSpan()
    startSpan(createProcessor({}, replayState), sampledOff)
    expect(sampledOff.attributes).toEqual({
      'session.id': 'session-1',
    })

    replayState.setReplay(createReplayRuntime('full'))
    replayState.clear()
    const afterStop = createSpan()
    startSpan(createProcessor({}, replayState), afterStop)
    expect(afterStop.attributes).toEqual({
      'session.id': 'session-1',
    })
  })

  it('does not let hostile replay getters break span creation', () => {
    const replayState = new BrowserSessionReplayState()
    replayState.setReplay({
      get mode(): 'full' | 'buffer' | 'off' {
        throw new Error('mode unavailable')
      },
      get recording(): boolean {
        throw new Error('recording unavailable')
      },
      captureError: () => undefined,
      flush: async () => Promise.resolve(),
      stop: async () => Promise.resolve(),
    })
    const span = createSpan()

    expect(() => {
      startSpan(createProcessor({}, replayState), span)
    }).not.toThrow()
    expect(span.attributes).toEqual({
      'session.id': 'session-1',
    })
  })

  it.each(['getRouteName', 'getSessionAttributes', 'getUser', 'urlAttributes'] as const)(
    'does not run the callbacks again for a span that %s starts',
    (name) => {
      Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://app.example/a') })
      const nested: Record<string, unknown>[] = []
      let calls = 0
      const callback = () => {
        calls += 1
        // Bounds the test, because the processor reports no error from a callback.
        if (calls > 10) {
          return {}
        }
        for (let log = 0; log < 2; log += 1) {
          const span = createSpan()
          startSpan(processor, span)
          nested.push(span.attributes)
        }
        return {}
      }
      let nextId = 0
      const processor = createProcessor({
        generateId: () => {
          nextId += 1
          return `session-${String(nextId)}`
        },
        [name]: callback,
      })
      const outer = createSpan()

      startSpan(processor, outer)

      expect(calls).toBe(1)
      expect(nested.map((attributes) => attributes['session.id'])).toEqual(['session-1', 'session-1'])
      expect(outer.attributes['session.id']).toBe('session-1')
    }
  )
})
