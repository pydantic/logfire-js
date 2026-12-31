import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'

import { context, propagation, ROOT_CONTEXT, trace as TraceAPI } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'

import { scrubSpanForExport } from './exportScrubbing'
import * as logfire from './index'

const exporter = new InMemorySpanExporter()

function recorded(run: () => void): ReadableSpan {
  exporter.reset()
  run()
  const [span] = exporter.getFinishedSpans()
  if (span === undefined) {
    throw new Error('expected a span')
  }
  return span
}

function failure(message: string, cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause })
  error.stack = `Error: ${message}\n    at save (/app/save.js:10:5)`
  return error
}

beforeEach(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  TraceAPI.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }))
  logfire.configureLogfireApi({ baggage: { spanAttributes: [] }, errorFingerprinting: true, otelScope: 'logfire', scrubbing: {} })
})

afterEach(() => {
  TraceAPI.disable()
  context.disable()
})

describe('attributes of a call', () => {
  test('records text passed as attributes as one attribute', () => {
    const { attributes } = recorded(() => {
      logfire.info('m', 'plain text' as never)
    })
    expect(attributes['logfire.invalid_attributes']).toBe('plain text')
    expect(attributes).not.toHaveProperty('0')
  })

  test.each([
    [
      { data: { a: 1 }, path: '/auth/login' },
      { data: '{"a":1}', path: "[Scrubbed due to 'auth']" },
    ],
    [
      { name: 'password', value: 'abc' },
      { name: 'password', value: "[Scrubbed due to 'password']" },
    ],
  ])('keeps a record when its members describe each other: %j', (attributes, expected) => {
    const callback = vi.fn<() => string>(() => 'done')
    const logged = recorded(() => {
      logfire.info('m', attributes)
    })
    const spanned = recorded(() => {
      expect(logfire.span('m', { attributes, callback })).toBe('done')
    })
    expect(logged.attributes).toMatchObject(expected)
    expect(spanned.attributes).toMatchObject(expected)
    expect(callback).toHaveBeenCalledTimes(1)
  })

  test('accepts null attributes', () => {
    expect(
      recorded(() => {
        logfire.info('m', null as never)
      }).attributes['logfire.msg']
    ).toBe('m')
  })

  test('ignores keys that the SDK writes about other attributes', () => {
    const { attributes } = recorded(() => {
      logfire.info('m', { 'logfire.json_schema': 'x', 'logfire.pending_parent_id': 'x', 'logfire.scrubbed': 1, password: 'abc' })
    })
    expect(attributes['password']).toBe("[Scrubbed due to 'password']")
    expect(attributes['logfire.scrubbed']).toBe('[{"matched_substring":"password","path":["password"]}]')
    expect(attributes).not.toHaveProperty('logfire.pending_parent_id')
  })

  test('collects more than 1,000 numbered attributes in one', () => {
    const numbered = Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [String(index * 2), index]))
    const { attributes } = recorded(() => {
      logfire.info('m', { ...numbered, name: 'x' })
    })
    expect(attributes['name']).toBe('x')
    expect(JSON.parse(attributes['logfire.invalid_attributes'] as string)).toEqual(numbered)
  })

  test('scrubs a baggage value before it is cut', () => {
    logfire.configureLogfireApi({ baggage: { spanAttributes: ['note', 'long'] } })
    const baggage = propagation.createBaggage({
      long: { value: 'x'.repeat(2000) },
      note: { value: `${'a'.repeat(900)} password ${'b'.repeat(900)} abc` },
    })
    const { attributes } = recorded(() => {
      context.with(propagation.setBaggage(ROOT_CONTEXT, baggage), () => {
        logfire.info('m')
      })
    })
    expect(attributes['baggage.note']).toBe("[Scrubbed due to 'password']")
    expect((attributes['baggage.long'] as string).length).toBeLessThanOrEqual(1000)
  })
})

describe('recorded errors', () => {
  test('describes the error itself, whatever the attributes say', () => {
    const { attributes } = recorded(() => {
      logfire.reportError('m', failure('real'), {
        'exception.message': 'other',
        'exception.stacktrace': 'other',
        'logfire.sdk.internal': true,
        order: 1,
      })
    })
    expect(attributes).toMatchObject({
      'exception.message': 'real',
      'exception.stacktrace': 'Error: real\n    at save (/app/save.js:10:5)',
      order: 1,
    })
    expect(attributes).not.toHaveProperty('logfire.sdk.internal')
  })

  test('runs the scrubbing callback once per value, also with an export pass', () => {
    const callback = vi.fn<logfire.ScrubCallback>(() => undefined)
    logfire.configureLogfireApi({ scrubbing: { callback } })
    const span = recorded(() => {
      logfire.reportError('m', failure('password abc'))
    })
    const calls = callback.mock.calls.length
    const notes = span.attributes['logfire.scrubbed']

    scrubSpanForExport(span)

    expect(calls).toBe(5)
    expect(callback).toHaveBeenCalledTimes(calls)
    expect(span.attributes['logfire.scrubbed']).toBe(notes)
    expect((JSON.parse(notes as string) as { path: unknown[] }[]).map(({ path }) => path.join(' '))).toEqual([
      'exception.message',
      'exception.stacktrace',
      'otel_events 0 attributes exception.message',
      'otel_events 0 attributes exception.stacktrace',
      'otel_status_message',
    ])
  })

  test('limits causes and the length of text', () => {
    let error = failure('innermost')
    for (let level = 0; level < 30; level++) {
      error = failure(`level ${level.toString()}`, error)
    }
    const deep = recorded(() => {
      logfire.reportError('m', error)
    }).attributes
    expect((deep['exception.stacktrace'] as string).split('Caused by: ')).toHaveLength(12)
    expect(deep['exception.stacktrace']).toMatch(/Caused by: \[further causes omitted\]$/u)
    expect(deep['exception.cause']).toContain('[further causes omitted]')

    const long = recorded(() => {
      logfire.reportError('m', failure('x'.repeat(200_000)))
    })
    const texts = [long.attributes['exception.message'], long.events[0]?.attributes?.['exception.message'], long.status.message] as string[]
    expect(Math.max(...texts.map((text) => text.length))).toBeLessThanOrEqual(65_536)
  })
})

test('limits the text of an exception that an instrumentation recorded', () => {
  const issues = JSON.stringify(Array.from({ length: 40_000 }, (_, index) => ({ message: 'a jwt', path: [index] })))
  const span = {
    attributes: {},
    events: [
      { attributes: { 'exception.message': issues, 'exception.stacktrace': `Error: ${issues}\n    at a (/a.js:1:1)` }, name: 'exception' },
    ],
    links: [],
    status: { code: 2, message: issues },
  }
  scrubSpanForExport(span as never)
  const { attributes } = span.events[0] as (typeof span.events)[0]
  for (const text of [...Object.values(attributes), span.status.message]) {
    expect(text.length).toBeLessThanOrEqual(65_536)
    expect(text).not.toContain('jwt"')
  }
})

test('scrubs a command when the database system is set later', () => {
  const span = recorded(() => {
    logfire.span('m', { 'db.statement': 'GET password:abc' }, {}, (active) => {
      active.setAttribute('db.system', 'redis')
    })
  })
  scrubSpanForExport(span)
  expect(span.attributes['db.statement']).toBe("[Scrubbed due to 'password']")
})

test('replaces notes that are not notes', () => {
  const span = {
    attributes: { 'logfire.scrubbed': `${'['.repeat(20_000)}${']'.repeat(20_000)}`, password: 'abc' },
    events: [],
    links: [],
    status: { code: 0 },
  }
  scrubSpanForExport(span as never)
  expect(span.attributes['logfire.scrubbed']).toBe('[{"matched_substring":"password","path":["attributes","password"]}]')
})
