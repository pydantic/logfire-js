import { runInNewContext } from 'node:vm'

import type { Context, Span } from '@opentelemetry/api'
import { SpanStatusCode, trace } from '@opentelemetry/api'
import { ATTR_EXCEPTION_MESSAGE, ATTR_EXCEPTION_STACKTRACE } from '@opentelemetry/semantic-conventions'
import { beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import {
  ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY,
  ATTRIBUTES_LEVEL_KEY,
  ATTRIBUTES_MESSAGE_KEY,
  ATTRIBUTES_MESSAGE_TEMPLATE_KEY,
  ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY,
  ATTRIBUTES_SCRUBBED_KEY,
  ATTRIBUTES_SDK_INTERNAL_KEY,
  ATTRIBUTES_SPAN_TYPE_KEY,
  ATTRIBUTES_TAGS_KEY,
  INVALID_SPAN_ID,
  JSON_NULL_FIELDS_KEY,
  JSON_SCHEMA_KEY,
} from './constants'
import defaultExport, {
  configureLogfireApi,
  computeFingerprint,
  debug,
  error,
  info,
  instrument,
  Level,
  log,
  logfireApiConfig,
  reportError,
  span,
  startPendingSpan,
  startSpan,
  warning,
  withSettings,
  withTags,
} from './index'
import { isPendingSpanSuppressed } from './pendingSpanSuppression'
import { isSdkInternalError, markSdkInternalError } from './sdkInternalError'

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const mocks = vi.hoisted(() => {
  interface MockContext {
    getValue(key: symbol): unknown
    id: string
    setValue(key: symbol, value: unknown): MockContext
    values: Map<symbol, unknown>
  }

  interface MockSpan {
    attributes: Record<string, unknown>
    end: ReturnType<typeof vi.fn<(endTime?: unknown) => void>>
    isRecording: ReturnType<typeof vi.fn<() => boolean>>
    parentSpanContext?: { spanId: string }
    recordException: ReturnType<typeof vi.fn<(exception: unknown) => void>>
    setAttribute: ReturnType<typeof vi.fn<(key: string, value: unknown) => void>>
    setStatus: ReturnType<typeof vi.fn<(status: unknown) => void>>
    spanContext: ReturnType<typeof vi.fn<() => { spanId: string; traceId: string }>>
    startTime?: [number, number]
  }

  interface MockBaggageEntry {
    value: string
  }

  interface MockBaggage {
    getAllEntries(): [string, MockBaggageEntry][]
    getEntry(key: string): MockBaggageEntry | undefined
  }

  let contextId = 0
  let activeBaggage: MockBaggage | undefined

  function makeContext(values = new Map<symbol, unknown>()): MockContext {
    contextId++
    return {
      getValue: (key: symbol) => values.get(key),
      id: `context-${contextId.toString()}`,
      setValue: (key: symbol, value: unknown) => {
        const nextValues = new Map(values)
        nextValues.set(key, value)
        return makeContext(nextValues)
      },
      values,
    }
  }

  function makeSpan(options: { parentSpanId?: string; recording?: boolean; startTime?: [number, number] } = {}): MockSpan {
    return {
      attributes: {},
      end: vi.fn<(endTime?: unknown) => void>(),
      isRecording: vi.fn<() => boolean>(() => options.recording ?? true),
      ...(options.parentSpanId !== undefined ? { parentSpanContext: { spanId: options.parentSpanId } } : {}),
      recordException: vi.fn<(exception: unknown) => void>(),
      setAttribute: vi.fn<(key: string, value: unknown) => void>(),
      setStatus: vi.fn<(status: unknown) => void>(),
      spanContext: vi.fn<() => { spanId: string; traceId: string }>(() => ({
        spanId: 'real-span-id',
        traceId: '11111111111111111111111111111111',
      })),
      ...(options.startTime !== undefined ? { startTime: options.startTime } : {}),
    }
  }

  function makeBaggage(entries: Record<string, string>): MockBaggage {
    return {
      getAllEntries: () => Object.entries(entries).map(([key, value]) => [key, { value }] as [string, MockBaggageEntry]),
      getEntry: (key: string) => {
        const value = entries[key]
        return value === undefined ? undefined : { value }
      },
    }
  }

  const activeContext = makeContext()
  const spanMock = makeSpan({ startTime: [1000, 0] })
  const noopSpan = makeSpan({ recording: false })
  const startSpanResults: MockSpan[] = []
  const getActiveBaggage = vi.fn<() => MockBaggage | undefined>(() => activeBaggage)

  const tracerMock = {
    startActiveSpan: vi.fn<(_name: string, _options: unknown, _context: unknown, fn: (s: MockSpan) => unknown) => unknown>(
      (_name, _options, _context, fn) => fn(spanMock)
    ),
    startSpan: vi.fn<(_name: string, _options?: unknown, _context?: MockContext) => MockSpan>(() => startSpanResults.shift() ?? spanMock),
  }

  return {
    activeContext,
    contextWith: vi.fn<() => unknown>(),
    getActiveBaggage,
    makeSpan,
    reset() {
      activeBaggage = undefined
      getActiveBaggage.mockClear()
      startSpanResults.length = 0
      tracerMock.startActiveSpan.mockClear()
      tracerMock.startSpan.mockClear()
      spanMock.end.mockClear()
      spanMock.isRecording.mockClear()
      spanMock.recordException.mockClear()
      spanMock.setAttribute.mockClear()
      spanMock.setStatus.mockClear()
      spanMock.spanContext.mockClear()
      noopSpan.end.mockClear()
      noopSpan.isRecording.mockClear()
      noopSpan.recordException.mockClear()
      noopSpan.setAttribute.mockClear()
      noopSpan.setStatus.mockClear()
      noopSpan.spanContext.mockClear()
    },
    setActiveBaggage(entries: Record<string, string> | undefined) {
      activeBaggage = entries === undefined ? undefined : makeBaggage(entries)
    },
    setSpan: vi.fn<(ctx: MockContext, span: MockSpan) => MockContext>((ctx, span) => ctx.setValue(Symbol.for('otel-test-span'), span)),
    noopSpan,
    spanMock,
    startSpanResults,
    tracerMock,
  }
})

const { spanMock } = mocks

vi.mock('@opentelemetry/api', () => {
  return {
    context: {
      active: vi.fn<() => unknown>(() => mocks.activeContext),
      with: mocks.contextWith,
    },
    createContextKey: (description: string) => Symbol.for(description),
    INVALID_SPAN_CONTEXT: {
      spanId: '0000000000000000',
      traceFlags: 0,
      traceId: '00000000000000000000000000000000',
    },
    SpanStatusCode: { ERROR: 2 },
    propagation: {
      getActiveBaggage: mocks.getActiveBaggage,
    },
    trace: {
      getTracer: vi.fn<() => typeof mocks.tracerMock>(() => mocks.tracerMock),
      setSpan: mocks.setSpan,
      wrapSpanContext: vi.fn<(_context?: unknown) => typeof mocks.noopSpan>(() => mocks.noopSpan),
    },
  }
})

beforeEach(() => {
  configureLogfireApi({ baggage: { spanAttributes: [] }, errorFingerprinting: true, jsonSchema: 'rich', minLevel: null })
  mocks.setActiveBaggage(undefined)
})

function getStartSpanAttributes(callIndex = 0): Record<string, unknown> {
  return (mocks.tracerMock.startSpan.mock.calls[callIndex]?.[1] as { attributes: Record<string, unknown> }).attributes
}

function getStartActiveSpanAttributes(callIndex = 0): Record<string, unknown> {
  return (mocks.tracerMock.startActiveSpan.mock.calls[callIndex]?.[1] as { attributes: Record<string, unknown> }).attributes
}

function errorWithThrowingCauseStack(): Error {
  const normalizationFailure = new Error('cause stack getter failed')
  const cause = new Error('cause failed')
  Object.defineProperty(cause, 'stack', {
    configurable: true,
    get() {
      throw normalizationFailure
    },
  })

  const error = new Error('original failure', { cause })
  error.stack = 'Error: original failure\n    at handler (app.ts:8:1)'
  return error
}

describe('invalid runtime messages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })

  test('keeps object messages in a scrubbed attribute and preserves caller attributes', () => {
    // @ts-expect-error JavaScript callers can pass an object as the message.
    info({ a: 1, password: 'hunter' }, { 'logfire.span_type': 'log', user: 2 })

    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[0]).toBe('Invalid log message')
    expect(getStartSpanAttributes()).toMatchObject({
      [ATTRIBUTES_MESSAGE_KEY]: 'Invalid log message',
      [ATTRIBUTES_MESSAGE_TEMPLATE_KEY]: 'Invalid log message',
      'logfire.invalid_message': JSON.stringify({ a: 1, password: "[Scrubbed due to 'password']" }),
      user: 2,
    })
  })

  test('records an exception without using its message as a template or changing the log level', () => {
    const failure = new TypeError('bad {input}')
    failure.stack = 'TypeError: bad {input}\n    at handler (app.ts:8:1)'
    // @ts-expect-error The public API still requires a string.
    withTags('app').error(failure, { input: 42 }, { tags: ['call'] })

    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[0]).toBe('Error')
    expect(getStartSpanAttributes()).toMatchObject({
      [ATTRIBUTES_LEVEL_KEY]: Level.Error,
      [ATTRIBUTES_MESSAGE_KEY]: 'Error',
      [ATTRIBUTES_MESSAGE_TEMPLATE_KEY]: 'Error',
      [ATTRIBUTES_SPAN_TYPE_KEY]: 'log',
      [ATTRIBUTES_TAGS_KEY]: ['app', 'call'],
      [ATTR_EXCEPTION_MESSAGE]: 'bad {input}',
      [ATTR_EXCEPTION_STACKTRACE]: failure.stack,
      input: 42,
    })
    expect(mocks.spanMock.recordException).toHaveBeenCalledExactlyOnceWith(failure)
    expect(mocks.spanMock.end).toHaveBeenCalledOnce()
  })

  test.each([null, undefined, 42, false])('uses a stable fallback for %s', (value) => {
    // @ts-expect-error Simulate untyped input.
    info(value)
    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[0]).toBe('Invalid log message')
    expect(getStartSpanAttributes()[ATTRIBUTES_MESSAGE_TEMPLATE_KEY]).toBe('Invalid log message')
  })

  test('keeps lower-level exceptions subject to log filtering and out of error capture', () => {
    const onReportError = vi.fn<(error: unknown) => void>()
    logfireApiConfig.onReportError = onReportError
    try {
      configureLogfireApi({ minLevel: 'info' })
      const failure = new Error('handled')
      // @ts-expect-error Simulate untyped input.
      debug(failure)
      // @ts-expect-error Simulate untyped input.
      info(failure)
      expect(mocks.tracerMock.startSpan).toHaveBeenCalledOnce()
      expect(getStartSpanAttributes()[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Info)
      expect(mocks.spanMock.recordException).toHaveBeenCalledExactlyOnceWith(failure)
      expect(mocks.spanMock.setStatus).not.toHaveBeenCalled()
      expect(onReportError).not.toHaveBeenCalled()
    } finally {
      logfireApiConfig.onReportError = undefined
    }
  })

  test('still scrubs caller attributes when reading the message throws', () => {
    const message = {
      get value(): never {
        throw new Error('unreadable')
      },
    }
    // @ts-expect-error Simulate untyped input.
    info(message, { id: 7, 'logfire.span_type': 'log', password: 'hunter' })
    expect(getStartSpanAttributes()).toMatchObject({
      [ATTRIBUTES_MESSAGE_KEY]: 'Invalid log message',
      id: 7,
      password: "[Scrubbed due to 'password']",
    })
  })

  test('keeps the original exception when a property of its cause throws during scrubbing', () => {
    const failure = new Error('boom', {
      cause: {
        get detail(): never {
          throw new Error('unreadable')
        },
      },
    })
    failure.stack = 'Error: boom'
    // @ts-expect-error Simulate untyped input.
    error(failure, { id: 7 })
    expect(getStartSpanAttributes()).toMatchObject({ [ATTR_EXCEPTION_MESSAGE]: 'boom', id: 7 })
    expect(getStartSpanAttributes()).not.toHaveProperty(['exception.cause'])
    expect(mocks.spanMock.recordException).toHaveBeenCalledExactlyOnceWith({
      message: 'boom',
      name: 'Error',
      stack: 'Error: boom\nCaused by: [object Object]',
    })
    expect(mocks.spanMock.end).toHaveBeenCalledOnce()
  })

  test('records an error from another realm with its original type and stack', () => {
    const failure = runInNewContext("new TypeError('bad input')") as Error
    failure.stack = 'TypeError: bad input\n    at handler (frame.js:1:2)'
    expect(failure).not.toBeInstanceOf(Error)
    // @ts-expect-error Simulate untyped input.
    error(failure)
    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[0]).toBe('Error')
    expect(getStartSpanAttributes()).toMatchObject({ [ATTR_EXCEPTION_MESSAGE]: 'bad input', [ATTR_EXCEPTION_STACKTRACE]: failure.stack })
    expect(mocks.spanMock.recordException).toHaveBeenCalledExactlyOnceWith(failure)
    expect(mocks.spanMock.setStatus).toHaveBeenCalledExactlyOnceWith({ code: SpanStatusCode.ERROR, message: 'TypeError: bad input' })
  })

  test('includes a cross-realm cause in the stack and fingerprint', () => {
    const cause = runInNewContext("new RangeError('out of range')") as Error
    cause.stack = 'RangeError: out of range\n    at read (frame.js:1:2)'
    const failure = new Error('load failed', { cause })
    failure.stack = 'Error: load failed'
    const localCause = new RangeError(cause.message)
    localCause.stack = cause.stack
    const localFailure = new Error(failure.message, { cause: localCause })
    localFailure.stack = failure.stack

    reportError('load', failure)
    expect(getStartSpanAttributes()[ATTR_EXCEPTION_STACKTRACE]).toBe(`${failure.stack}\nCaused by: ${cause.stack}`)
    expect(getStartSpanAttributes()[ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY]).toBe(computeFingerprint(localFailure))
  })

  test('uses the same fallback for an empty name, message and template', () => {
    info('')
    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[0]).toBe('Invalid log message')
    expect(getStartSpanAttributes()).toMatchObject({
      [ATTRIBUTES_MESSAGE_KEY]: 'Invalid log message',
      [ATTRIBUTES_MESSAGE_TEMPLATE_KEY]: 'Invalid log message',
    })
  })

  test('preserves the message schema and scrub notes when recording a return value', () => {
    const wrapped = instrument(() => ({ secret: 'private' }), {
      // @ts-expect-error Simulate untyped input.
      message: { password: 'hunter' },
      recordReturn: true,
    })
    expect(wrapped()).toEqual({ secret: 'private' })
    const updates = Object.fromEntries(mocks.spanMock.setAttribute.mock.calls)
    expect(JSON.parse(updates[JSON_SCHEMA_KEY] as string)).toMatchObject({
      properties: { 'logfire.invalid_message': { type: 'object' }, return: { type: 'object' } },
    })
    expect(JSON.parse(updates[ATTRIBUTES_SCRUBBED_KEY] as string)).toEqual([
      { matched_substring: 'password', path: ['logfire.invalid_message', 'password'] },
      { matched_substring: 'secret', path: ['return', 'secret'] },
    ])
  })

  test('validates names on manual and active spans without changing the callback result', () => {
    // @ts-expect-error An invalid override must not replace a valid template.
    startSpan('load {id}', { id: 7 }, { _spanName: {} }).end()
    // @ts-expect-error Both the message and override can be invalid in JavaScript.
    const result = span({ a: 1 }, { _spanName: 42, callback: () => 123 })

    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[0]).toBe('load {id}')
    expect(getStartSpanAttributes()[ATTRIBUTES_MESSAGE_KEY]).toBe('load 7')
    expect(mocks.tracerMock.startActiveSpan.mock.calls[0]?.[0]).toBe('Invalid log message')
    expect(getStartActiveSpanAttributes()[ATTRIBUTES_MESSAGE_TEMPLATE_KEY]).toBe('Invalid log message')
    expect(result).toBe(123)
  })

  test('ignores a revoked proxy', () => {
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    // @ts-expect-error A revoked proxy throws even on instanceof.
    error(proxy)
    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[0]).toBe('Invalid log message')
  })

  test('uses the same fallback name for pending and real spans', () => {
    // @ts-expect-error Simulate untyped input.
    startPendingSpan(null, {}, { _spanName: '' }).end()
    expect(mocks.tracerMock.startSpan.mock.calls.map(([name]) => name)).toEqual(['Invalid log message', 'Invalid log message'])
  })
})

describe('info', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })
  test('formats the message with the passed attributes', () => {
    info('aha {i}', { i: 1 })
    const tracer = trace.getTracer('logfire')

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(tracer.startSpan).toBeCalledWith(
      'aha {i}',
      {
        attributes: {
          [ATTRIBUTES_LEVEL_KEY]: 9,
          [ATTRIBUTES_MESSAGE_KEY]: 'aha 1',
          [ATTRIBUTES_MESSAGE_TEMPLATE_KEY]: 'aha {i}',
          [ATTRIBUTES_SPAN_TYPE_KEY]: 'log',
          [ATTRIBUTES_TAGS_KEY]: [],
          i: 1,
        },
      },
      mocks.activeContext
    )
  })

  test('adds scrubbing details', () => {
    info('aha {i}', { i: 1, password: 'hunter' })
    const tracer = trace.getTracer('logfire')

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(tracer.startSpan).toBeCalledWith(
      'aha {i}',
      {
        attributes: {
          [ATTRIBUTES_LEVEL_KEY]: 9,
          [ATTRIBUTES_MESSAGE_KEY]: 'aha 1',
          [ATTRIBUTES_MESSAGE_TEMPLATE_KEY]: 'aha {i}',
          [ATTRIBUTES_SPAN_TYPE_KEY]: 'log',
          [ATTRIBUTES_TAGS_KEY]: [],
          i: 1,
          'logfire.json_schema':
            '{"properties":{"logfire.scrubbed":{"items":{"properties":{"matched_substring":{"type":"string"},"path":{"items":{"type":"string"},"type":"array"}},"type":"object"},"type":"array"}},"type":"object"}',
          'logfire.scrubbed': '[{"matched_substring":"password","path":["password"]}]',
          password: "[Scrubbed due to 'password']",
        },
      },
      mocks.activeContext
    )
  })
})

describe('baggage span attributes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })

  test('is disabled by default', () => {
    mocks.setActiveBaggage({ tenant: 'acme' })

    info('event')

    expect(getStartSpanAttributes()).not.toHaveProperty('baggage.tenant')
    expect(mocks.getActiveBaggage).not.toHaveBeenCalled()
  })

  test('copies only configured active baggage keys and skips missing keys', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant', 'missing'] } })
    mocks.setActiveBaggage({ region: 'eu', tenant: 'acme' })

    info('event')

    const attributes = getStartSpanAttributes()
    expect(attributes['baggage.tenant']).toBe('acme')
    expect(attributes).not.toHaveProperty('baggage.region')
    expect(attributes).not.toHaveProperty('baggage.missing')
  })

  test('lets explicit user attributes win over baggage projection', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'from-baggage' })

    info('event', { 'baggage.tenant': 'from-user' })

    expect(getStartSpanAttributes()['baggage.tenant']).toBe('from-user')
  })

  test('truncates projected baggage values to 1000 characters', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'x'.repeat(1005) })

    info('event')

    expect(getStartSpanAttributes()['baggage.tenant']).toBe(`${'x'.repeat(498)}...${'x'.repeat(498)}`)
  })

  test('copies baggage for startSpan', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'acme' })

    startSpan('manual span')

    expect(getStartSpanAttributes()['baggage.tenant']).toBe('acme')
  })

  test('copies baggage for object-style active span', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'acme' })

    span('active span', { callback: () => 'ok' })

    expect(getStartActiveSpanAttributes()['baggage.tenant']).toBe('acme')
  })

  test('copies baggage for positional active span', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'acme' })

    span('active span', {}, {}, () => 'ok')

    expect(getStartActiveSpanAttributes()['baggage.tenant']).toBe('acme')
  })

  test('copies baggage for real and pending placeholder spans', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'acme' })
    const startTime: [number, number] = [123, 456]
    const realSpan = mocks.makeSpan({ startTime })
    const pendingSpan = mocks.makeSpan({ startTime })
    mocks.startSpanResults.push(realSpan, pendingSpan)

    startPendingSpan('pending span')

    expect(getStartSpanAttributes(0)['baggage.tenant']).toBe('acme')
    expect(getStartSpanAttributes(1)['baggage.tenant']).toBe('acme')
  })

  test('copies baggage for reportError', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'acme' })

    reportError('caught error', new Error('boom'))

    expect(getStartSpanAttributes()['baggage.tenant']).toBe('acme')
  })

  test('copies baggage for instrumented functions', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'acme' })

    instrument(() => 'ok')()

    expect(getStartActiveSpanAttributes()['baggage.tenant']).toBe('acme')
  })

  test('scoped clients inherit baggage projection', () => {
    configureLogfireApi({ baggage: { spanAttributes: ['tenant'] } })
    mocks.setActiveBaggage({ tenant: 'acme' })

    withTags('scope').info('scoped event')

    expect(getStartSpanAttributes()['baggage.tenant']).toBe('acme')
    expect(getStartSpanAttributes()[ATTRIBUTES_TAGS_KEY]).toEqual(['scope'])
  })
})

describe('minLevel filtering', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })

  test('filters log helpers below minLevel and keeps logs at or above minLevel', () => {
    configureLogfireApi({ minLevel: 'warning' })

    debug('debug event')
    log('default info event')
    warning('warning event')
    error('error event')

    expect(mocks.tracerMock.startSpan).toHaveBeenCalledTimes(2)
    expect(getStartSpanAttributes(0)[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Warning)
    expect(getStartSpanAttributes(1)[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Error)
    expect(spanMock.end).toHaveBeenCalledTimes(2)
    expect(mocks.noopSpan.end).toHaveBeenCalledTimes(2)
  })

  test('filters explicit manual spans while preserving unlevelled spans', () => {
    configureLogfireApi({ minLevel: 'fatal' })

    expect(startSpan('manual span')).toBe(spanMock)
    expect(mocks.tracerMock.startSpan).toHaveBeenCalledOnce()

    mocks.reset()

    expect(startSpan('debug span', {}, { level: Level.Debug })).toBe(mocks.noopSpan)
    expect(startPendingSpan('debug pending span', {}, { level: Level.Debug })).toBe(mocks.noopSpan)
    expect(mocks.tracerMock.startSpan).not.toHaveBeenCalled()
  })

  test('filters explicit active spans with a no-op span and still runs sync callbacks', () => {
    configureLogfireApi({ minLevel: 'warning' })
    const callback = vi.fn<(activeSpan: Span) => string>(() => 'ok')

    const result = span('debug active span', { level: Level.Debug, callback })

    expect(result).toBe('ok')
    expect(callback).toHaveBeenCalledWith(mocks.noopSpan)
    expect(mocks.tracerMock.startActiveSpan).not.toHaveBeenCalled()
    expect(spanMock.end).not.toHaveBeenCalled()
    expect(spanMock.recordException).not.toHaveBeenCalled()
  })

  test('filters positional active spans with explicit levels', () => {
    configureLogfireApi({ minLevel: 'warning' })
    const callback = vi.fn<(activeSpan: Span) => string>(() => 'ok')

    const result = span('debug active span', { id: 1 }, { level: Level.Debug }, callback)

    expect(result).toBe('ok')
    expect(callback).toHaveBeenCalledWith(mocks.noopSpan)
    expect(mocks.tracerMock.startActiveSpan).not.toHaveBeenCalled()
    expect(mocks.getActiveBaggage).not.toHaveBeenCalled()
  })

  test('does not record filtered active span callback failures', async () => {
    configureLogfireApi({ minLevel: 'warning' })
    const syncError = new Error('sync failure')
    const asyncError = new Error('async failure')

    expect(() =>
      span('debug active span', {
        level: Level.Debug,
        callback: () => {
          throw syncError
        },
      })
    ).toThrow(syncError)

    await expect(
      span('debug async span', {
        level: Level.Debug,
        callback: async () => Promise.reject(asyncError),
      })
    ).rejects.toThrow(asyncError)

    expect(mocks.tracerMock.startActiveSpan).not.toHaveBeenCalled()
    expect(spanMock.recordException).not.toHaveBeenCalled()
    expect(mocks.noopSpan.recordException).not.toHaveBeenCalled()
    expect(spanMock.end).not.toHaveBeenCalled()
    expect(mocks.noopSpan.end).not.toHaveBeenCalled()
  })

  test('filters reportError only when error level is below minLevel', () => {
    configureLogfireApi({ minLevel: 'fatal' })

    reportError('caught error', new Error('boom'))

    expect(mocks.tracerMock.startSpan).not.toHaveBeenCalled()
    expect(spanMock.recordException).not.toHaveBeenCalled()
    expect(mocks.noopSpan.recordException).toHaveBeenCalledWith(expect.any(Error))

    mocks.reset()
    configureLogfireApi({ minLevel: 'error' })

    reportError('caught error', new Error('boom'))

    expect(mocks.tracerMock.startSpan).toHaveBeenCalledOnce()
    expect(getStartSpanAttributes()[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Error)
  })

  test('filters instrumented calls before creating span attributes', () => {
    configureLogfireApi({ minLevel: 'warning' })
    const fn = vi.fn<(payload: { id: string }) => { id: string }>((payload) => ({ id: payload.id }))
    const wrapped = instrument(fn, {
      extractArgs: ['payload'],
      level: Level.Debug,
      recordReturn: true,
    })

    expect(wrapped({ id: '123' })).toEqual({ id: '123' })

    expect(fn).toHaveBeenCalledWith({ id: '123' })
    expect(mocks.tracerMock.startActiveSpan).not.toHaveBeenCalled()
    expect(spanMock.setAttribute).not.toHaveBeenCalled()
  })

  test('filtered async instrumented calls still resolve their original value', async () => {
    configureLogfireApi({ minLevel: 'warning' })
    const wrapped = instrument(
      async () => {
        await sleep(0)
        return 'ok'
      },
      { level: Level.Debug, recordReturn: true }
    )

    await expect(wrapped()).resolves.toBe('ok')

    expect(mocks.tracerMock.startActiveSpan).not.toHaveBeenCalled()
    expect(spanMock.setAttribute).not.toHaveBeenCalled()
  })

  test('does not filter instrumented calls without an explicit level', () => {
    configureLogfireApi({ minLevel: 'fatal' })
    const wrapped = instrument(() => 'ok')

    expect(wrapped()).toBe('ok')

    expect(mocks.tracerMock.startActiveSpan).toHaveBeenCalledOnce()
    expect(getStartActiveSpanAttributes()[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Info)
  })

  test('applies scoped levels and helper overrides before filtering', () => {
    configureLogfireApi({ minLevel: 'warning' })
    const scoped = withSettings({ level: Level.Debug })

    scoped.log('scoped debug event')
    scoped.warning('scoped warning event')

    expect(mocks.tracerMock.startSpan).toHaveBeenCalledOnce()
    expect(getStartSpanAttributes()[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Warning)
  })

  test('parses minLevel names case-insensitively and resets with null', () => {
    configureLogfireApi({ minLevel: ' WARNING ' as 'warning' })

    debug('debug event')
    warning('warning event')

    expect(mocks.tracerMock.startSpan).toHaveBeenCalledOnce()
    expect(logfireApiConfig.minLevel).toBe(Level.Warning)

    mocks.reset()
    configureLogfireApi({ minLevel: null })
    error('error event')

    expect(logfireApiConfig.minLevel).toBeUndefined()
    expect(mocks.tracerMock.startSpan).toHaveBeenCalledOnce()
  })

  test('rejects invalid code-configured minLevel values', () => {
    expect(() => {
      configureLogfireApi({ minLevel: 12 as never })
    }).toThrow('Invalid minLevel')

    expect(() => {
      configureLogfireApi({ minLevel: 'warn' as never })
    }).toThrow('Invalid minLevel')
  })
})

describe('span', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })

  test('marks the span when its callback throws an SDK error, but not an application error', () => {
    const sdkFailure = markSdkInternalError(new Error('sdk failure'))
    expect(() =>
      span('configuring', {
        callback: () => {
          throw sdkFailure
        },
      })
    ).toThrow(sdkFailure)
    expect(spanMock.setAttribute).toHaveBeenCalledWith(ATTRIBUTES_SDK_INTERNAL_KEY, true)

    spanMock.setAttribute.mockClear()
    const applicationError = new Error('boom')
    expect(() =>
      span('working', {
        callback: () => {
          throw applicationError
        },
      })
    ).toThrow(applicationError)
    expect(spanMock.setAttribute).not.toHaveBeenCalledWith(ATTRIBUTES_SDK_INTERNAL_KEY, true)
  })

  test('sync callback succeeds - span ends normally', () => {
    const result = span('test {x}', { attributes: { x: 1 }, callback: () => 'ok' })

    expect(result).toBe('ok')
    expect(spanMock.end).toHaveBeenCalledOnce()
    expect(spanMock.recordException).not.toHaveBeenCalled()
    expect(spanMock.setStatus).not.toHaveBeenCalled()
  })

  test('sync callback throws Error - records exception and re-throws', () => {
    const error = new Error('boom')

    expect(() =>
      span('test {x}', {
        attributes: { x: 1 },
        callback: () => {
          throw error
        },
      })
    ).toThrow(error)

    expect(spanMock.recordException).toHaveBeenCalledWith(error)
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: boom' })
    expect(spanMock.setAttribute).toHaveBeenCalledWith(ATTRIBUTES_LEVEL_KEY, 17)
    expect(spanMock.setAttribute).toHaveBeenCalledWith(ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY, expect.any(String))
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('sync callback throws an Error whose message getter throws - re-throws the original error', () => {
    spanMock.recordException.mockImplementationOnce((exception) => {
      Reflect.get(exception as Error, 'message')
    })
    const error = new Error('boom')
    error.stack = 'Error: boom\n    at handler (app.ts:8:1)'
    Object.defineProperty(error, 'message', {
      get() {
        throw new Error('message getter failed')
      },
    })

    expect(() =>
      span('test', {
        callback: () => {
          throw error
        },
      })
    ).toThrow(error)

    expect(spanMock.recordException).toHaveBeenLastCalledWith({
      message: 'Unknown error',
      name: 'Error',
      stack: 'Error: boom\n    at handler (app.ts:8:1)',
    })
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: Unknown error' })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('sync callback throws Error with cause - records cause chain in exception stacktrace', () => {
    const cause = Object.assign(new TypeError('database unavailable'), {
      details: { retryable: true },
      statusCode: 503,
    })
    cause.stack = 'TypeError: database unavailable\n    at query (db.ts:12:3)'
    const error = new Error('request failed', { cause })
    error.stack = 'Error: request failed\n    at handler (app.ts:8:1)'
    const expectedStack = `${error.stack}\nCaused by: ${cause.stack}`

    expect(() =>
      span('test', {
        attributes: { payload: { id: '123' } },
        callback: () => {
          throw error
        },
      })
    ).toThrow(error)

    expect(spanMock.recordException).toHaveBeenCalledWith({
      message: 'request failed',
      name: 'Error',
      stack: expectedStack,
    })
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: request failed' })
    const causeAttribute = spanMock.setAttribute.mock.calls.find(([key]) => key === 'exception.cause')?.[1]
    expect(JSON.parse(causeAttribute as string)).toEqual({
      details: { retryable: true },
      message: 'database unavailable',
      stacktrace: cause.stack,
      statusCode: 503,
      type: 'TypeError',
    })
    const schemaAttribute = spanMock.setAttribute.mock.calls.find(([key]) => key === JSON_SCHEMA_KEY)?.[1]
    expect(JSON.parse(schemaAttribute as string)).toMatchObject({
      properties: {
        'exception.cause': {
          properties: {
            details: {
              properties: {
                retryable: { type: 'boolean' },
              },
              type: 'object',
            },
            message: { type: 'string' },
            stacktrace: { type: 'string' },
            statusCode: { type: 'number' },
            type: { type: 'string' },
          },
          type: 'object',
        },
        payload: {
          properties: {
            id: { type: 'string' },
          },
          type: 'object',
        },
      },
      type: 'object',
    })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('sync callback throws Error with nested causes - records full cause chain', () => {
    const databaseCause = Object.assign(new Error('database unavailable'), {
      details: { host: 'primary-db', retryable: true },
      statusCode: 503,
    })
    databaseCause.stack = 'Error: database unavailable\n    at query (db.ts:12:3)'
    const serviceCause = Object.assign(new TypeError('checkout storage failed', { cause: databaseCause }), {
      operation: 'checkout.create_order',
      requestId: 'req_nested_span',
    })
    serviceCause.stack = 'TypeError: checkout storage failed\n    at saveOrder (checkout.ts:8:1)'
    const error = new Error('request failed', { cause: serviceCause })
    error.stack = 'Error: request failed\n    at handler (app.ts:4:1)'
    const expectedStack = `${error.stack}\nCaused by: ${serviceCause.stack}\nCaused by: ${databaseCause.stack}`

    expect(() =>
      span('test', {
        callback: () => {
          throw error
        },
      })
    ).toThrow(error)

    expect(spanMock.recordException).toHaveBeenCalledWith({
      message: 'request failed',
      name: 'Error',
      stack: expectedStack,
    })
    const causeAttribute = spanMock.setAttribute.mock.calls.find(([key]) => key === 'exception.cause')?.[1]
    expect(JSON.parse(causeAttribute as string)).toEqual({
      cause: {
        details: { host: 'primary-db', retryable: true },
        message: 'database unavailable',
        stacktrace: databaseCause.stack,
        statusCode: 503,
        type: 'Error',
      },
      message: 'checkout storage failed',
      operation: 'checkout.create_order',
      requestId: 'req_nested_span',
      stacktrace: serviceCause.stack,
      type: 'TypeError',
    })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('sync callback throws Error with circular causes - records circular marker', () => {
    const databaseCause = Object.assign(new Error('database unavailable'), {
      details: { host: 'primary-db' },
    })
    databaseCause.stack = 'Error: database unavailable\n    at query (db.ts:12:3)'
    const serviceCause = Object.assign(new Error('checkout storage failed', { cause: databaseCause }), {
      operation: 'checkout.create_order',
    })
    serviceCause.stack = 'Error: checkout storage failed\n    at saveOrder (checkout.ts:8:1)'
    const error = new Error('request failed', { cause: serviceCause })
    error.stack = 'Error: request failed\n    at handler (app.ts:4:1)'
    ;(databaseCause as Error & { cause: Error }).cause = error
    const expectedStack = `${error.stack}\nCaused by: ${serviceCause.stack}\nCaused by: ${databaseCause.stack}\nCaused by: [Circular cause: Error: request failed]`

    expect(() =>
      span('test', {
        callback: () => {
          throw error
        },
      })
    ).toThrow(error)

    expect(spanMock.recordException).toHaveBeenCalledWith({
      message: 'request failed',
      name: 'Error',
      stack: expectedStack,
    })
    const causeAttribute = spanMock.setAttribute.mock.calls.find(([key]) => key === 'exception.cause')?.[1]
    expect(JSON.parse(causeAttribute as string)).toEqual({
      cause: {
        cause: {
          circular: true,
          message: 'request failed',
          type: 'Error',
        },
        details: { host: 'primary-db' },
        message: 'database unavailable',
        stacktrace: databaseCause.stack,
        type: 'Error',
      },
      message: 'checkout storage failed',
      operation: 'checkout.create_order',
      stacktrace: serviceCause.stack,
      type: 'Error',
    })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('sync callback preserves original Error when cause normalization throws', () => {
    const error = errorWithThrowingCauseStack()
    let caught: unknown

    try {
      span('test', {
        callback: () => {
          throw error
        },
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBe(error)
    expect(spanMock.recordException).toHaveBeenCalledWith(error)
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: original failure' })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('sync callback throws string - records exception without fingerprint', () => {
    expect(() =>
      span('test', {
        callback: () => {
          // eslint-disable-next-line no-throw-literal, @typescript-eslint/only-throw-error
          throw 'oops'
        },
      })
    ).toThrow('oops')

    expect(spanMock.recordException).toHaveBeenCalledWith('oops')
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: oops' })
    expect(spanMock.setAttribute).toHaveBeenCalledWith(ATTRIBUTES_LEVEL_KEY, 17)
    expect(spanMock.setAttribute).not.toHaveBeenCalledWith(ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY, expect.anything())
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('async callback resolves - span ends normally', async () => {
    const result = span('test', { callback: async () => Promise.resolve('async-ok') })
    await expect(result).resolves.toBe('async-ok')

    expect(spanMock.end).toHaveBeenCalledOnce()
    expect(spanMock.recordException).not.toHaveBeenCalled()
    expect(spanMock.setStatus).not.toHaveBeenCalled()
  })

  test('async callback rejects with Error - records exception', async () => {
    const error = new Error('async-boom')
    const result = span('test', { callback: async () => Promise.reject(error) })

    await expect(result).rejects.toThrow(error)

    // Allow microtask for the .then() handler to run
    await sleep(0)

    expect(spanMock.recordException).toHaveBeenCalledWith(error)
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: async-boom' })
    expect(spanMock.setAttribute).toHaveBeenCalledWith(ATTRIBUTES_LEVEL_KEY, 17)
    expect(spanMock.setAttribute).toHaveBeenCalledWith(ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY, expect.any(String))
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('async callback rejects with an Error whose message getter throws - rejects with the original error', async () => {
    spanMock.recordException.mockImplementationOnce((exception) => {
      Reflect.get(exception as Error, 'message')
    })
    const error = new Error('boom')
    error.stack = 'Error: boom\n    at handler (app.ts:8:1)'
    Object.defineProperty(error, 'message', {
      get() {
        throw new Error('message getter failed')
      },
    })

    // toBe, not toThrow: toThrow reads the message, which is the getter under test.
    await expect(span('test', { callback: async () => Promise.reject(error) })).rejects.toBe(error)
    await sleep(0)

    expect(spanMock.recordException).toHaveBeenLastCalledWith({
      message: 'Unknown error',
      name: 'Error',
      stack: 'Error: boom\n    at handler (app.ts:8:1)',
    })
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: Unknown error' })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('async callback rejects with string - records exception without fingerprint', async () => {
    // eslint-disable-next-line prefer-promise-reject-errors, @typescript-eslint/prefer-promise-reject-errors
    const result = span('test', { callback: async () => Promise.reject('async-oops') })

    await expect(result).rejects.toBe('async-oops')

    await sleep(0)

    expect(spanMock.recordException).toHaveBeenCalledWith('async-oops')
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: async-oops' })
    expect(spanMock.setAttribute).toHaveBeenCalledWith(ATTRIBUTES_LEVEL_KEY, 17)
    expect(spanMock.setAttribute).not.toHaveBeenCalledWith(ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY, expect.anything())
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('records the exception when a zone.js-style promise rejects', async () => {
    const error = new Error('zone-oops')
    // zone.js patches the global Promise, so an intrinsic promise from a native async function
    // fails `instanceof Promise` while still exposing `then` and `finally`.
    // Typed as a bare thenable, not a Promise, so the callback is not treated as async.
    type ZonePromiseLike = { finally: (onFinally: () => void) => unknown; then: (...args: never[]) => unknown }
    const intrinsic = Promise.reject(error) as unknown as ZonePromiseLike
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const OriginalPromise = globalThis.Promise
      const ZoneAwarePromise = function ZoneAwarePromise() {
        // Stands in for zone.js replacing the global Promise binding.
      }
      globalThis.Promise = ZoneAwarePromise as unknown as PromiseConstructor

      let result: unknown
      try {
        result = span('test', { callback: () => intrinsic })
      } finally {
        globalThis.Promise = OriginalPromise
      }

      expect(result).toBe(intrinsic)
      // The original rejection still reaches the caller.
      await expect(intrinsic as unknown as Promise<never>).rejects.toBe(error)
      await new OriginalPromise<void>((resolve) => {
        setTimeout(resolve, 0)
      })

      expect(spanMock.recordException).toHaveBeenCalledWith(error)
      expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: zone-oops' })
      expect(spanMock.end).toHaveBeenCalledOnce()
      // A second derived chain would leave the rejection unhandled.
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test('falls back to finally when the then getter throws', () => {
    let onFinally: (() => void) | undefined
    const value = {
      finally: (callback: () => void) => {
        onFinally = callback
        return undefined
      },
      // A lazy proxy or ORM model can throw on an unknown property read.
      get then() {
        throw new Error('then getter boom')
      },
    }

    const result = span('test', { callback: () => value })

    // Probing for a subscription must not turn a successful callback into a throw.
    expect(result).toBe(value)
    expect(spanMock.end).not.toHaveBeenCalled()
    onFinally?.()
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('ends the span once when then throws after registering its handlers', () => {
    const value = {
      finally: () => {
        throw new Error('finally must not be a second subscription')
      },
      then: (onFulfilled: () => void) => {
        onFulfilled()
        throw new Error('then call boom')
      },
    }

    const result = span('test', { callback: () => value })

    expect(result).toBe(value)
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('records the subscription failure when then throws before any handler runs', () => {
    const error = new Error('then boom before settlement')
    const value = {
      finally: () => {
        throw new Error('finally must not be a second subscription')
      },
      then: () => {
        throw error
      },
    }

    const result = span('test', { callback: () => value })

    expect(result).toBe(value)
    expect(spanMock.recordException).toHaveBeenCalledWith(error)
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: then boom before settlement' })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('thenable callback result is returned untouched', () => {
    const then = vi.fn<() => void>()
    const lazyThenable = { then }

    const result = span('test', { callback: () => lazyThenable })

    expect(result).toBe(lazyThenable)
    expect(then).not.toHaveBeenCalled()
    expect(spanMock.end).toHaveBeenCalledOnce()
  })
})

describe('reportError', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })

  test('passes the original error to onReportError, even when minLevel filters the span', () => {
    const reported: unknown[] = []
    logfireApiConfig.onReportError = (error) => {
      reported.push(error)
    }
    const error = new Error('boom')
    try {
      reportError('Caught error', error)
      configureLogfireApi({ minLevel: 'fatal' })
      reportError('Filtered error', 'plain string')
    } finally {
      logfireApiConfig.onReportError = undefined
      configureLogfireApi({ minLevel: null })
    }

    expect(reported).toEqual([error, 'plain string'])
  })

  test('marks an error that the SDK branded', () => {
    reportError('Caught error', markSdkInternalError(new Error('sdk failure')))

    expect(getStartSpanAttributes()[ATTRIBUTES_SDK_INTERNAL_KEY]).toBe(true)
  })

  test.each([
    ['an application error', new Error('boom')],
    ['an application error that wraps an SDK error', new Error('boom', { cause: markSdkInternalError(new Error('sdk failure')) })],
    ['a thrown string', 'boom'],
  ])('does not mark %s', (_name, error) => {
    reportError('Caught error', error)

    expect(getStartSpanAttributes()).not.toHaveProperty([ATTRIBUTES_SDK_INTERNAL_KEY])
  })

  test('treats an error whose brand cannot be read as unmarked', () => {
    const hostile = new Proxy(new Error('boom'), {
      get(target, key) {
        if (typeof key === 'symbol') {
          throw new Error('hostile getter')
        }
        return Reflect.get(target, key) as unknown
      },
    })

    expect(isSdkInternalError(hostile)).toBe(false)
  })

  test('keeps reporting when onReportError throws', () => {
    logfireApiConfig.onReportError = () => {
      throw new Error('hook failed')
    }
    try {
      expect(() => {
        reportError('Caught error', new Error('boom'))
      }).not.toThrow()
    } finally {
      logfireApiConfig.onReportError = undefined
    }

    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('still records and ends the span when reading the error message throws', () => {
    spanMock.recordException.mockImplementationOnce((exception) => {
      Reflect.get(exception as Error, 'message')
    })
    const error = Object.assign(new Error('boom'), { code: 'ECONNREFUSED' })
    error.stack = 'Error: boom\n    at handler (app.ts:8:1)'
    Object.defineProperty(error, 'message', {
      get() {
        throw new Error('message getter failed')
      },
    })

    expect(() => {
      reportError('Caught error', error)
    }).not.toThrow()

    expect(spanMock.recordException).toHaveBeenLastCalledWith({
      code: 'ECONNREFUSED',
      message: 'Unknown error',
      name: 'Error',
      stack: 'Error: boom\n    at handler (app.ts:8:1)',
    })
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: Unknown error' })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test.each([
    ['InvalidStateError', 11],
    ['NotFoundError', 8],
    ['NotAllowedError', 0],
  ] as const)('reports %s by name without changing the DOMException', (name, code) => {
    const error = new DOMException('operation failed', name)
    const stack = `${name}: operation failed\n    at handler (app.ts:8:1)`
    error.stack = stack
    Object.freeze(error)

    reportError('Caught error', error)

    expect(spanMock.recordException.mock.calls).toEqual([[{ name, message: 'operation failed', stack }]])
    expect(error.code).toBe(code)
    expect(getStartSpanAttributes()[ATTR_EXCEPTION_STACKTRACE]).toBe(stack)
  })

  test.each(['message', 'cause'])('keeps the DOMException name when the %s getter throws', (key) => {
    const error = new DOMException('operation failed', 'NotFoundError')
    const stack = 'NotFoundError: operation failed\n    at handler (app.ts:8:1)'
    error.stack = stack
    Object.defineProperty(error, key, {
      get() {
        throw new Error('inaccessible')
      },
    })

    reportError('Caught error', error)

    expect(spanMock.recordException).toHaveBeenCalledExactlyOnceWith({
      name: 'NotFoundError',
      message: key === 'message' ? 'Unknown error' : 'operation failed',
      stack,
    })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('keeps ordinary numeric error codes for OpenTelemetry', () => {
    const error = Object.assign(new Error('operation failed'), { code: 11 })
    reportError('Caught error', error)
    expect(spanMock.recordException.mock.calls[0]?.[0]).toBe(error)
  })

  test('keeps the DOMException name and cause stack when a span callback throws', () => {
    const cause = new Error('not ready')
    cause.stack = 'Error: not ready'
    const error = Object.assign(new DOMException('operation failed', 'InvalidStateError'), { cause })
    error.stack = 'InvalidStateError: operation failed'
    expect(() =>
      span('work', {
        callback: () => {
          throw error
        },
      })
    ).toThrow(error)
    expect(spanMock.recordException.mock.calls).toEqual([
      [
        {
          name: error.name,
          message: error.message,
          stack: `${error.stack}\nCaused by: ${cause.stack}`,
        },
      ],
    ])
  })

  test('preserves legacy attributes argument and error behavior', () => {
    const error = new Error('legacy')

    reportError('Legacy error', error, { path: '/users' })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual([])
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Error)
    expect(attributes[ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY]).toEqual(expect.any(String))
    expect(attributes[ATTR_EXCEPTION_MESSAGE]).toBe('legacy')
    expect(attributes[ATTR_EXCEPTION_STACKTRACE]).toBe(error.stack)
    expect(attributes['path']).toBe('/users')
    expect(spanMock.recordException).toHaveBeenCalledWith(error)
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: legacy' })
  })

  test('scrubs the exception message attribute and the message line of the stack trace at creation', () => {
    const error = new Error('invalid session token')
    error.stack = 'Error: invalid session token\n    at login (file:///app/auth.js:1:2)'

    reportError('Caught error', error)

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTR_EXCEPTION_MESSAGE]).toBe("[Scrubbed due to 'session']")
    expect(attributes[ATTR_EXCEPTION_STACKTRACE]).toBe("[Scrubbed due to 'session']\n    at login (file:///app/auth.js:1:2)")
  })

  test('records Error cause chain in reportError stacktrace', () => {
    const cause = Object.assign(new TypeError('database unavailable'), {
      details: { retryable: true },
      statusCode: 503,
    })
    cause.stack = 'TypeError: database unavailable\n    at query (db.ts:12:3)'
    const error = new Error('request failed', { cause })
    error.stack = 'Error: request failed\n    at handler (app.ts:8:1)'
    const expectedStack = `${error.stack}\nCaused by: ${cause.stack}`

    reportError('Caught error', error)

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTR_EXCEPTION_MESSAGE]).toBe('request failed')
    expect(attributes[ATTR_EXCEPTION_STACKTRACE]).toBe(expectedStack)
    expect(JSON.parse(attributes['exception.cause'] as string)).toEqual({
      details: { retryable: true },
      message: 'database unavailable',
      stacktrace: cause.stack,
      statusCode: 503,
      type: 'TypeError',
    })
    expect(JSON.parse(attributes[JSON_SCHEMA_KEY] as string)).toMatchObject({
      properties: {
        'exception.cause': {
          properties: {
            details: {
              properties: {
                retryable: { type: 'boolean' },
              },
              type: 'object',
            },
            message: { type: 'string' },
            stacktrace: { type: 'string' },
            statusCode: { type: 'number' },
            type: { type: 'string' },
          },
          type: 'object',
        },
      },
      type: 'object',
    })
    expect(spanMock.recordException).toHaveBeenCalledWith({
      message: 'request failed',
      name: 'Error',
      stack: expectedStack,
    })
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: request failed' })
  })

  test('records nested Error cause chain in reportError stacktrace', () => {
    const databaseCause = Object.assign(new Error('database unavailable'), {
      details: { host: 'primary-db', retryable: true },
      statusCode: 503,
    })
    databaseCause.stack = 'Error: database unavailable\n    at query (db.ts:12:3)'
    const serviceCause = Object.assign(new TypeError('checkout storage failed', { cause: databaseCause }), {
      operation: 'checkout.create_order',
      requestId: 'req_nested_report_error',
    })
    serviceCause.stack = 'TypeError: checkout storage failed\n    at saveOrder (checkout.ts:8:1)'
    const error = new Error('request failed', { cause: serviceCause })
    error.stack = 'Error: request failed\n    at handler (app.ts:4:1)'
    const expectedStack = `${error.stack}\nCaused by: ${serviceCause.stack}\nCaused by: ${databaseCause.stack}`

    reportError('Caught error', error)

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTR_EXCEPTION_STACKTRACE]).toBe(expectedStack)
    expect(JSON.parse(attributes['exception.cause'] as string)).toEqual({
      cause: {
        details: { host: 'primary-db', retryable: true },
        message: 'database unavailable',
        stacktrace: databaseCause.stack,
        statusCode: 503,
        type: 'Error',
      },
      message: 'checkout storage failed',
      operation: 'checkout.create_order',
      requestId: 'req_nested_report_error',
      stacktrace: serviceCause.stack,
      type: 'TypeError',
    })
    expect(spanMock.recordException).toHaveBeenCalledWith({
      message: 'request failed',
      name: 'Error',
      stack: expectedStack,
    })
  })

  test('records circular Error cause chain in reportError stacktrace', () => {
    const databaseCause = Object.assign(new Error('database unavailable'), {
      details: { host: 'primary-db' },
    })
    databaseCause.stack = 'Error: database unavailable\n    at query (db.ts:12:3)'
    const serviceCause = Object.assign(new Error('checkout storage failed', { cause: databaseCause }), {
      operation: 'checkout.create_order',
    })
    serviceCause.stack = 'Error: checkout storage failed\n    at saveOrder (checkout.ts:8:1)'
    const error = new Error('request failed', { cause: serviceCause })
    error.stack = 'Error: request failed\n    at handler (app.ts:4:1)'
    ;(databaseCause as Error & { cause: Error }).cause = error
    const expectedStack = `${error.stack}\nCaused by: ${serviceCause.stack}\nCaused by: ${databaseCause.stack}\nCaused by: [Circular cause: Error: request failed]`

    reportError('Caught error', error)

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTR_EXCEPTION_STACKTRACE]).toBe(expectedStack)
    expect(JSON.parse(attributes['exception.cause'] as string)).toEqual({
      cause: {
        cause: {
          circular: true,
          message: 'request failed',
          type: 'Error',
        },
        details: { host: 'primary-db' },
        message: 'database unavailable',
        stacktrace: databaseCause.stack,
        type: 'Error',
      },
      message: 'checkout storage failed',
      operation: 'checkout.create_order',
      stacktrace: serviceCause.stack,
      type: 'Error',
    })
    expect(spanMock.recordException).toHaveBeenCalledWith({
      message: 'request failed',
      name: 'Error',
      stack: expectedStack,
    })
  })

  test('does not throw when cause normalization fails', () => {
    const error = errorWithThrowingCauseStack()

    expect(() => {
      reportError('Caught error', error)
    }).not.toThrow()

    expect(spanMock.recordException).toHaveBeenCalledWith(error)
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: original failure' })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('applies fourth-argument tags', () => {
    reportError('Tagged error', new Error('tagged'), { path: '/users' }, { tags: ['api', 'db'] })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['api', 'db'])
    expect(attributes['path']).toBe('/users')
  })

  test('uses fourth-argument parentSpan', () => {
    const parentSpan = mocks.makeSpan({ startTime: [100, 0] })

    reportError('Child error', new Error('child'), {}, { parentSpan: parentSpan as unknown as Span })

    expect(mocks.setSpan).toHaveBeenCalledWith(mocks.activeContext, parentSpan)
    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[2]).toBe(mocks.setSpan.mock.results[0]?.value)
  })

  test('accepts a thrown string without fingerprinting', () => {
    reportError('String error', 'oops', { path: '/users' })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTR_EXCEPTION_MESSAGE]).toBe('oops')
    expect(attributes).not.toHaveProperty(ATTR_EXCEPTION_STACKTRACE)
    expect(attributes).not.toHaveProperty(ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY)
    expect(attributes['path']).toBe('/users')
    expect(spanMock.recordException).toHaveBeenCalledWith('oops')
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: oops' })
  })

  test('accepts null, undefined, and plain object values without throwing', () => {
    const values = [null, undefined, { code: 'E_OBJECT' }]

    for (const value of values) {
      expect(() => {
        reportError('Unknown error', value)
      }).not.toThrow()
    }

    expect(mocks.tracerMock.startSpan).toHaveBeenCalledTimes(3)
    expect(spanMock.recordException).toHaveBeenNthCalledWith(1, 'null')
    expect(spanMock.recordException).toHaveBeenNthCalledWith(2, 'undefined')
    expect(spanMock.recordException).toHaveBeenNthCalledWith(3, '[object Object]')
  })

  test('default export exposes the updated reportError function', () => {
    const defaultReportError = Object.getOwnPropertyDescriptor(defaultExport, 'reportError')?.value as typeof reportError

    expect(defaultReportError).toBe(reportError)
    expect(() => {
      defaultReportError('Default export error', 'oops')
    }).not.toThrow()
  })
})

describe('instrument', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })

  test('sync wrapper returns the original value and emits a span', () => {
    function fetchUser(id: string) {
      return { id }
    }

    const wrapped = instrument(fetchUser, { extractArgs: ['id'], message: 'fetch user {id}' })
    const result = wrapped('user-123')

    expect(result).toEqual({ id: 'user-123' })
    expect(mocks.tracerMock.startActiveSpan.mock.calls[0]?.[0]).toBe('fetch user {id}')
    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_MESSAGE_TEMPLATE_KEY]).toBe('fetch user {id}')
    expect(attributes[ATTRIBUTES_MESSAGE_KEY]).toBe('fetch user user-123')
    expect(attributes['id']).toBe('user-123')
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('async wrapper resolves the original value and ends the span after settlement', async () => {
    async function fetchUser(id: string) {
      await sleep(0)
      return { id }
    }

    const wrapped = instrument(fetchUser, { extractArgs: ['id'], message: 'fetch user {id}' })
    await expect(wrapped('user-123')).resolves.toEqual({ id: 'user-123' })

    expect(spanMock.end).toHaveBeenCalledOnce()
    expect(spanMock.recordException).not.toHaveBeenCalled()
  })

  test('sync thrown errors are recorded and rethrown', () => {
    const error = new Error('boom')
    const wrapped = instrument(() => {
      throw error
    })

    expect(() => wrapped()).toThrow(error)
    expect(spanMock.recordException).toHaveBeenCalledWith(error)
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: boom' })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('async rejected errors are recorded and rejected', async () => {
    const error = new Error('async-boom')
    const wrapped = instrument(async () => Promise.reject(error))

    await expect(wrapped()).rejects.toThrow(error)
    await sleep(0)

    expect(spanMock.recordException).toHaveBeenCalledWith(error)
    expect(spanMock.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR, message: 'Error: async-boom' })
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('wrapper preserves this', () => {
    const service = {
      multiplier: 3,
      calculate: instrument(function (this: { multiplier: number }, value: number) {
        return this.multiplier * value
      }),
    }

    expect(service.calculate(4)).toBe(12)
  })

  test('default message uses the function name', () => {
    function namedFunction() {
      return 'ok'
    }

    instrument(namedFunction)()

    expect(mocks.tracerMock.startActiveSpan.mock.calls[0]?.[0]).toBe('Calling namedFunction')
    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_MESSAGE_TEMPLATE_KEY]).toBe('Calling namedFunction')
    expect(attributes[ATTRIBUTES_MESSAGE_KEY]).toBe('Calling namedFunction')
  })

  test('custom message and spanName are used independently', () => {
    const wrapped = instrument(() => 'ok', {
      message: 'friendly {id}',
      spanName: 'stable-operation',
      attributes: { id: 1 },
    })

    wrapped()

    expect(mocks.tracerMock.startActiveSpan.mock.calls[0]?.[0]).toBe('stable-operation')
    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_MESSAGE_TEMPLATE_KEY]).toBe('friendly {id}')
    expect(attributes[ATTRIBUTES_MESSAGE_KEY]).toBe('friendly 1')
  })

  test('extractArgs defaults to no argument attributes', () => {
    function fetchUser(id: string) {
      return id
    }

    instrument(fetchUser, { message: 'fetch user' })('user-123')

    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes).not.toHaveProperty('id')
    expect(attributes).not.toHaveProperty('arg0')
  })

  test('extractArgs with names records positional arguments', () => {
    function fetchUser(id: string, includeDetails: boolean) {
      return { id, includeDetails }
    }

    instrument(fetchUser, {
      extractArgs: ['id', 'include_details'],
      message: 'fetch user {id}',
    })('user-123', true)

    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes['id']).toBe('user-123')
    expect(attributes['include_details']).toBe(true)
  })

  test('extractArgs true records best-effort parameter names', () => {
    function fetchUser(id: string, includeDetails: boolean) {
      return { id, includeDetails }
    }

    instrument(fetchUser, {
      extractArgs: true,
      message: 'fetch user {id}',
    })('user-123', true)

    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes['id']).toBe('user-123')
    expect(attributes['includeDetails']).toBe(true)
  })

  test('extractArgs true reads the parameter of a bare-arrow function', () => {
    const identity = ((id: string) => id) as ((id: string) => string) & { toString: () => string }
    identity.toString = () => 'id => id'

    instrument(identity, {
      extractArgs: true,
      message: 'fetch user {id}',
    })('user-123')

    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes['id']).toBe('user-123')
    expect(attributes[ATTRIBUTES_MESSAGE_KEY]).toBe('fetch user user-123')
  })

  test('extractArgs records only arguments that have a name', () => {
    const attributesOf = (index: number) =>
      (mocks.tracerMock.startActiveSpan.mock.calls[index]?.[1] as { attributes: Record<string, unknown> }).attributes

    instrument((_a: string, _b: string) => 1, { extractArgs: ['user'] })('ada', 'other')
    expect(attributesOf(0)['user']).toBe('ada')
    expect(attributesOf(0)).not.toHaveProperty('arg1')

    // The source of a method starts with its name instead of `function`.
    const method = { find: (id: string, _options = { limit: 0 }, ..._rest: string[]) => id }
    method.find.toString = () => 'find(id, _options = { limit: Math.max(1, 2) }, ..._rest) { return id }'
    instrument(method.find, { extractArgs: true })('1', { limit: 3 }, 'a', 'b')
    expect(attributesOf(1)).toMatchObject({ _options: '{"limit":3}', _rest: '["a","b"]', id: '1' })
    expect(attributesOf(1)).not.toHaveProperty('arg3')
  })

  test.each<[string, unknown[], Record<string, unknown>]>([
    ["function login(base = 'https://x', user) { const a = 1, b = 2 }", ['u', 'ada'], { base: 'u', user: 'ada' }],
    ["(separator = ',', user) => 1", ['u', 'ada'], { separator: 'u', user: 'ada' }],
    ['user => 1', ['ada'], { user: 'ada' }],
    ['(user\\u0049d, user) => 1', ['u1', 'ada'], { user: 'ada', userId: 'u1' }],
    ['(k\\u{e4}ufer_id) => 1', ['k1'], { käufer_id: 'k1' }],
    ['user\\u0049d => 1', ['u1'], { userId: 'u1' }],
    ['async user => 1', ['ada'], { user: 'ada' }],
    ['async (/* first, ( */ a, // second )\n user) => 1', ['x', 'ada'], { a: 'x', user: 'ada' }],
    ['function /* ( */ named(a, user) {}', ['x', 'ada'], { a: 'x', user: 'ada' }],
    ['function (pick = (a, b) => [a, b], user) {}', ['x', 'ada'], { pick: 'x', user: 'ada' }],
    ['({ id }, user) => 1', [{ id: 1 }, 'ada'], { arg0: '{"id":1}', user: 'ada' }],
    ['([password], user) => 1', [['x'], 'ada'], { user: 'ada' }],
    ['(user, ...[password]) => 1', ['ada', 'x'], { user: 'ada' }],
    ['(pattern = /[(,]/, user) => 1', ['x', 'ada'], { pattern: 'x' }],
    ['(text = `$'.concat('{a}, `, user) => 1'), ['x', 'ada'], { text: 'x' }],
    ['async (text, limit = 1024 / 2, user) => 1', ['hi', 1, 'ada'], { limit: 1, text: 'hi', user: 'ada' }],
    ['(a, b = sizes[0] / 2, c = max(1, 2) / 3, user) => 1', ['x', 1, 2, 'ada'], { a: 'x', b: 1, c: 2, user: 'ada' }],
    ['(a, b = typeof /[(,]/, user) => 1', ['x', 'y', 'ada'], { a: 'x', b: 'y' }],
    ['(a, b = () => { if (a) /[(,]/.test(a) }, user) => 1', ['x', 'y', 'ada'], { a: 'x', b: 'y' }],
    ['({ id = /[(,]/ }, user) => 1', [{ id: 1 }, 'ada'], {}],
    ["'a name'(user) {}", ['ada'], {}],
    ['function () { [native code] }', ['ada'], {}],
  ])('extractArgs reads the parameters of %s', (source, args, expected) => {
    const fn = (..._args: unknown[]) => 1
    fn.toString = () => source
    instrument(fn, { extractArgs: true })(...args)
    const { attributes } = mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }
    expect(
      Object.fromEntries(Object.entries(attributes).filter(([key]) => !key.startsWith('logfire.') && !key.startsWith('code.')))
    ).toEqual(expected)
  })

  test('keeps the number of parameters', () => {
    expect(instrument((_a: string, _b: string) => 1)).toHaveLength(2)
  })

  test('extracted args override static attributes', () => {
    function fetchUser(id: string) {
      return id
    }

    instrument(fetchUser, {
      attributes: { id: 'static' },
      extractArgs: ['id'],
      message: 'fetch user {id}',
    })('actual')

    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes['id']).toBe('actual')
    expect(attributes[ATTRIBUTES_MESSAGE_KEY]).toBe('fetch user actual')
  })

  test('recordReturn true records sync return values', () => {
    const wrapped = instrument(
      () => ({
        ok: true,
      }),
      { recordReturn: true }
    )

    expect(wrapped()).toEqual({ ok: true })
    expect(spanMock.setAttribute).toHaveBeenCalledWith('return', '{"ok":true}')
    expect(spanMock.setAttribute).toHaveBeenCalledWith(
      'logfire.json_schema',
      '{"properties":{"return":{"properties":{"ok":{"type":"boolean"}},"type":"object"}},"type":"object"}'
    )
  })

  test('recordReturn true does not rethrow when the returned value has a throwing then getter', () => {
    const wrapped = instrument(
      () => {
        const result = { ok: true }
        // A lazy proxy or ORM model can throw on an unknown property read.
        Object.defineProperty(result, 'then', {
          get() {
            throw new Error('then getter boom')
          },
        })
        return result
      },
      { recordReturn: true }
    )

    // Probing for a thenable must not turn a successful call into a failure.
    expect(wrapped()).toEqual({ ok: true })
  })

  test('recordReturn true reads the then property once when the getter is stateful', async () => {
    let reads = 0
    const wrapped = instrument(
      () => ({
        // A stateful getter can hand back a function on the first read and throw
        // on the next, so probing and calling must not be two separate reads.
        get then() {
          reads += 1
          if (reads > 1) {
            throw new Error('then getter boom')
          }
          return (onFulfilled: (value: { ok: boolean }) => unknown) => onFulfilled({ ok: true })
        },
      }),
      { recordReturn: true }
    )

    expect(await wrapped()).toEqual({ ok: true })
    expect(reads).toBe(1)
  })

  test('recordReturn true preserves complex input schema when recording complex return values', () => {
    function processPayload(_payload: { value: string }) {
      return { status: 'ok' }
    }

    const wrapped = instrument(processPayload, {
      extractArgs: ['payload'],
      recordReturn: true,
    })

    expect(wrapped({ value: 'input' })).toEqual({ status: 'ok' })

    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[JSON_SCHEMA_KEY]).toBe(
      '{"properties":{"payload":{"properties":{"value":{"type":"string"}},"type":"object"}},"type":"object"}'
    )
    expect(spanMock.setAttribute).toHaveBeenCalledWith('return', '{"status":"ok"}')
    expect(spanMock.setAttribute).toHaveBeenCalledWith(
      JSON_SCHEMA_KEY,
      '{"properties":{"payload":{"properties":{"value":{"type":"string"}},"type":"object"},"return":{"properties":{"status":{"type":"string"}},"type":"object"}},"type":"object"}'
    )
  })

  test('recordReturn true preserves null input metadata when recording null return values', () => {
    function processPayload(payload: null) {
      return payload
    }

    const wrapped = instrument(processPayload, {
      extractArgs: ['payload'],
      recordReturn: true,
    })

    expect(wrapped(null)).toBeNull()

    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[JSON_NULL_FIELDS_KEY]).toEqual(['payload'])
    expect(spanMock.setAttribute).toHaveBeenCalledWith(JSON_NULL_FIELDS_KEY, ['payload', 'return'])
  })

  test('recordReturn true records async resolved values', async () => {
    const wrapped = instrument(
      async () => {
        await sleep(0)
        return ['ok']
      },
      { recordReturn: true }
    )

    await expect(wrapped()).resolves.toEqual(['ok'])

    expect(spanMock.setAttribute).toHaveBeenCalledWith('return', '["ok"]')
    expect(spanMock.setAttribute).toHaveBeenCalledWith(
      'logfire.json_schema',
      '{"properties":{"return":{"items":{"type":"string"},"type":"array"}},"type":"object"}'
    )
  })

  test('recordReturn true records resolved non-Promise thenable values', async () => {
    const thenable: PromiseLike<{ ok: boolean }> = {
      async then(onFulfilled, onRejected) {
        return Promise.resolve({ ok: true }).then(onFulfilled, onRejected)
      },
    }
    const wrapped = instrument(() => thenable, { recordReturn: true })

    await expect(wrapped()).resolves.toEqual({ ok: true })

    expect(spanMock.setAttribute).toHaveBeenCalledWith('return', '{"ok":true}')
    expect(spanMock.setAttribute).toHaveBeenCalledWith(
      JSON_SCHEMA_KEY,
      '{"properties":{"return":{"properties":{"ok":{"type":"boolean"}},"type":"object"}},"type":"object"}'
    )
  })

  test('recordReturn true records circular return values with a cycle placeholder', () => {
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    const wrapped = instrument(() => circular, { recordReturn: true })

    expect(wrapped()).toBe(circular)
    expect(spanMock.setAttribute).toHaveBeenCalledWith('return', '{"self":"[Scrubbed due to cycle]"}')
  })

  test('recordReturn true does not record thrown or rejected values', async () => {
    const syncWrapped = instrument(
      () => {
        throw new Error('sync')
      },
      { recordReturn: true }
    )
    const asyncWrapped = instrument(async () => Promise.reject(new Error('async')), { recordReturn: true })

    expect(() => syncWrapped()).toThrow('sync')
    await expect(asyncWrapped()).rejects.toThrow('async')
    await sleep(0)

    expect(spanMock.setAttribute).not.toHaveBeenCalledWith('return', expect.anything())
  })

  test('tags, parentSpan, and level are passed to the span', () => {
    const parentSpan = mocks.makeSpan({ startTime: [100, 0] })

    instrument(() => 'ok', {
      level: Level.Warning,
      parentSpan: parentSpan as unknown as Span,
      tags: ['instrumented'],
    })()

    expect(mocks.setSpan).toHaveBeenCalledWith(mocks.activeContext, parentSpan)
    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Warning)
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['instrumented'])
  })

  test('scoped client instrument merges scoped settings', () => {
    const wrapped = withSettings({ level: Level.Warning, tags: ['scope', 'shared'] }).instrument(() => 'ok', {
      tags: ['shared', 'call'],
    })

    expect(wrapped()).toBe('ok')
    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Warning)
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['scope', 'shared', 'call'])
  })

  test('default export exposes instrument', () => {
    const defaultInstrument = Object.getOwnPropertyDescriptor(defaultExport, 'instrument')?.value as typeof instrument

    expect(defaultInstrument).toBe(instrument)
    expect(defaultInstrument(() => 'ok')()).toBe('ok')
  })
})

describe('scoped clients', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })

  test('withTags applies tags to log helpers', () => {
    withTags('user', 'db').info('Loaded user {id}', { id: 1 })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['user', 'db'])
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Info)
    expect(attributes[ATTRIBUTES_SPAN_TYPE_KEY]).toBe('log')
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('scoped and per-call tags merge with stable deduplication', () => {
    withTags('a', 'b').info('Tagged event', {}, { tags: ['b', 'c', 'a'] })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['a', 'b', 'c'])
  })

  test('nested clients accumulate tags and scoped level applies to log()', () => {
    const scoped = withTags('a', 'b')
      .withSettings({ level: Level.Warning, tags: ['b', 'c'] })
      .withTags('c', 'd')

    scoped.log('Nested event', {}, { tags: ['a', 'e'] })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Warning)
  })

  test('level-specific helpers override scoped level', () => {
    withSettings({ level: Level.Warning }).info('Info event')

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Info)
  })

  test('per-call level overrides scoped level for startSpan()', () => {
    withSettings({ level: Level.Warning, tags: ['scope'] }).startSpan('Manual span', {}, { level: Level.Error, tags: ['call'] })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['scope', 'call'])
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Error)
    expect(attributes[ATTRIBUTES_SPAN_TYPE_KEY]).toBe('span')
  })

  test('scoped settings apply to startPendingSpan() real and pending spans', () => {
    const startTime: [number, number] = [123, 456]
    const realSpan = mocks.makeSpan({ startTime })
    const pendingSpan = mocks.makeSpan({ startTime })
    mocks.startSpanResults.push(realSpan, pendingSpan)

    withSettings({ level: Level.Warning, tags: ['scope'] }).startPendingSpan('Pending span', {}, { tags: ['call'] })

    const realAttributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    const pendingAttributes = (mocks.tracerMock.startSpan.mock.calls[1]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(realAttributes[ATTRIBUTES_TAGS_KEY]).toEqual(['scope', 'call'])
    expect(realAttributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Warning)
    expect(pendingAttributes[ATTRIBUTES_TAGS_KEY]).toEqual(['scope', 'call'])
    expect(pendingAttributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Warning)
    expect(pendingAttributes[ATTRIBUTES_SPAN_TYPE_KEY]).toBe('pending_span')
    expect(pendingSpan.end).toHaveBeenCalledWith(startTime)
  })

  test('scoped settings apply to object-style span()', () => {
    const result = withSettings({ level: Level.Warning, tags: ['scope'] }).span('Scoped active span {id}', {
      attributes: { id: 1 },
      callback: () => 'ok',
      tags: ['call'],
    })

    expect(result).toBe('ok')
    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['scope', 'call'])
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Warning)
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('scoped settings apply to positional span()', () => {
    const result = withTags('scope').span('Positional active span {id}', { id: 1 }, { tags: ['call'] }, () => 'ok')

    expect(result).toBe('ok')
    const attributes = (mocks.tracerMock.startActiveSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['scope', 'call'])
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Info)
    expect(spanMock.end).toHaveBeenCalledOnce()
  })

  test('scoped tags apply to reportError without changing its public arguments', () => {
    const error = new Error('boom')

    withTags('scope').reportError('Caught error', error, { job: 'sync' })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['scope'])
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Error)
    expect(attributes[ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY]).toEqual(expect.any(String))
    expect(attributes[ATTR_EXCEPTION_MESSAGE]).toBe('boom')
    expect(attributes['job']).toBe('sync')
    expect(spanMock.recordException).toHaveBeenCalledWith(error)
  })

  test('scoped reportError tags merge with fourth-argument tags and keep error level', () => {
    const error = new Error('boom')

    withSettings({ level: Level.Warning, tags: ['scope', 'shared'] }).reportError('Caught error', error, {}, { tags: ['shared', 'call'] })

    const attributes = (mocks.tracerMock.startSpan.mock.calls[0]?.[1] as { attributes: Record<string, unknown> }).attributes
    expect(attributes[ATTRIBUTES_TAGS_KEY]).toEqual(['scope', 'shared', 'call'])
    expect(attributes[ATTRIBUTES_LEVEL_KEY]).toBe(Level.Error)
  })

  test('top-level and default exports expose scoped client helpers', () => {
    const defaultWithTags = Object.getOwnPropertyDescriptor(defaultExport, 'withTags')?.value as typeof withTags
    const defaultWithSettings = Object.getOwnPropertyDescriptor(defaultExport, 'withSettings')?.value as typeof withSettings

    expect(defaultWithTags).toBe(withTags)
    expect(defaultWithSettings).toBe(withSettings)
    expect(typeof defaultWithTags('default').info).toBe('function')
  })
})

describe('startPendingSpan', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.reset()
  })

  test('starts a real span and emits one zero-duration pending placeholder', () => {
    const startTime: [number, number] = [123, 456]
    const realSpan = mocks.makeSpan({ parentSpanId: 'parent-span-id', startTime })
    const pendingSpan = mocks.makeSpan({ startTime })
    mocks.startSpanResults.push(realSpan, pendingSpan)

    const result = startPendingSpan('load {route}', { route: '/dashboard' }, { tags: ['ui'] })

    expect(result).toBe(realSpan)
    expect(mocks.tracerMock.startSpan).toHaveBeenCalledTimes(2)
    expect(mocks.contextWith).not.toHaveBeenCalled()

    const realStartCall = mocks.tracerMock.startSpan.mock.calls[0]
    expect(realStartCall?.[0]).toBe('load {route}')
    expect(realStartCall?.[1]).toEqual({
      attributes: {
        [ATTRIBUTES_LEVEL_KEY]: 9,
        [ATTRIBUTES_MESSAGE_KEY]: 'load /dashboard',
        [ATTRIBUTES_MESSAGE_TEMPLATE_KEY]: 'load {route}',
        [ATTRIBUTES_SPAN_TYPE_KEY]: 'span',
        [ATTRIBUTES_TAGS_KEY]: ['ui'],
        route: '/dashboard',
      },
    })
    const realStartContext = realStartCall?.[2] as unknown as Context
    expect(realStartContext).not.toBe(mocks.activeContext)
    expect(isPendingSpanSuppressed(realStartContext)).toBe(true)

    const pendingStartCall = mocks.tracerMock.startSpan.mock.calls[1]
    expect(pendingStartCall?.[0]).toBe('load {route}')
    expect(pendingStartCall?.[1]).toEqual({
      attributes: {
        [ATTRIBUTES_LEVEL_KEY]: 9,
        [ATTRIBUTES_MESSAGE_KEY]: 'load /dashboard',
        [ATTRIBUTES_MESSAGE_TEMPLATE_KEY]: 'load {route}',
        [ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY]: 'parent-span-id',
        [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span',
        [ATTRIBUTES_TAGS_KEY]: ['ui'],
        route: '/dashboard',
      },
      startTime,
    })
    expect(isPendingSpanSuppressed(pendingStartCall?.[2] as unknown as Context)).toBe(false)
    expect(mocks.setSpan).toHaveBeenCalledWith(mocks.activeContext, realSpan)
    expect(pendingSpan.end).toHaveBeenCalledWith(startTime)
  })

  test('skips placeholder emission when the real span is not recording', () => {
    const realSpan = mocks.makeSpan({ recording: false, startTime: [123, 456] })
    mocks.startSpanResults.push(realSpan)

    const result = startPendingSpan('load')

    expect(result).toBe(realSpan)
    expect(mocks.tracerMock.startSpan).toHaveBeenCalledTimes(1)
  })

  test('skips placeholder emission when SDK timing data is unavailable', () => {
    const realSpan = mocks.makeSpan()
    delete realSpan.startTime
    mocks.startSpanResults.push(realSpan)

    const result = startPendingSpan('load')

    expect(result).toBe(realSpan)
    expect(mocks.tracerMock.startSpan).toHaveBeenCalledTimes(1)
  })

  test('records an all-zero pending parent ID for root pending spans', () => {
    const startTime: [number, number] = [123, 456]
    const realSpan = mocks.makeSpan({ startTime })
    const pendingSpan = mocks.makeSpan({ startTime })
    mocks.startSpanResults.push(realSpan, pendingSpan)

    startPendingSpan('load')

    const pendingStartCall = mocks.tracerMock.startSpan.mock.calls[1]
    expect(pendingStartCall?.[1]).toMatchObject({
      attributes: {
        [ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY]: INVALID_SPAN_ID,
        [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span',
      },
      startTime,
    })
    expect(pendingSpan.end).toHaveBeenCalledWith(startTime)
  })

  test('supports parentSpan and _spanName options', () => {
    const startTime: [number, number] = [123, 456]
    const parentSpan = mocks.makeSpan({ startTime: [100, 0] })
    const realSpan = mocks.makeSpan({ startTime })
    const pendingSpan = mocks.makeSpan({ startTime })
    mocks.startSpanResults.push(realSpan, pendingSpan)

    startPendingSpan(
      'friendly {name}',
      { name: 'label' },
      { _spanName: 'stable-name', level: 13, parentSpan: parentSpan as unknown as Span }
    )

    expect(mocks.setSpan).toHaveBeenCalledWith(mocks.activeContext, parentSpan)
    expect(mocks.tracerMock.startSpan.mock.calls[0]?.[0]).toBe('stable-name')
    expect(mocks.tracerMock.startSpan.mock.calls[1]?.[0]).toBe('stable-name')
    expect(pendingSpan.end).toHaveBeenCalledWith(startTime)
  })

  test('does not export a callback-style pendingSpan helper', () => {
    expect('pendingSpan' in defaultExport).toBe(false)
  })
})
