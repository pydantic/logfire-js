/**
 * @vitest-environment jsdom
 */
import { SpanStatusCode, trace } from '@opentelemetry/api'
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-web'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { configureFrontend, info, reportError, startPendingSpan } from './index'
import type { FrontendConfigOptions } from './index'

interface SpanSnapshot {
  attributes: Record<string, unknown>
  events: { attributes: Record<string, unknown> }[]
  links: { attributes: Record<string, unknown> }[]
  name: string
  status: { message?: string }
}

// Processors and exporters share one mutable span, so each observer copies what it was given.
function snapshot({ attributes, events, links, name, status }: ReadableSpan): SpanSnapshot {
  return JSON.parse(JSON.stringify({ attributes, events, links, name, status })) as SpanSnapshot
}

const exported = vi.hoisted((): unknown[] => [])

vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    export(spans: ReadableSpan[], resultCallback: (result: { code: number }) => void): void {
      exported.push(...spans.map(snapshot))
      resultCallback({ code: 0 })
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

let cleanup: (() => Promise<void>) | undefined

afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  exported.length = 0
  vi.restoreAllMocks()
})

function start(options: Partial<FrontendConfigOptions> = {}): void {
  cleanup = configureFrontend({
    autoInstrumentations: false,
    baseUrl: 'https://example.test',
    rum: { session: false, webVitals: false },
    // Scrubbing settings outlive a configuration that does not set them.
    scrubbing: {},
    token: 'frontend-token',
    ...options,
  })
}

async function finish(): Promise<SpanSnapshot[]> {
  await cleanup?.()
  cleanup = undefined
  return exported as SpanSnapshot[]
}

function onEndProcessor(onEnd: (span: ReadableSpan) => void): SpanProcessor {
  return {
    forceFlush: async () => Promise.resolve(),
    onEnd,
    onStart: () => undefined,
    shutdown: async () => Promise.resolve(),
  }
}

const MESSAGE = 'POST https://api.example/account?field=password failed: "correct horse" needs a letter'
const SANITIZED_MESSAGE = 'POST https://api.example/account failed: "correct horse" needs a letter'
const MARKER = "[Scrubbed due to 'password']"

function failure(message = MESSAGE): Error {
  const error = new Error(message)
  error.stack = `Error: ${message}\n    at save (https://app.example/app.js?v=1:10:5)`
  return error
}

it('redacts every copy of an error message whose sensitive word is only in a URL query', async () => {
  start()
  reportError('save failed', failure())

  const [span] = await finish()
  const stack = `${MARKER}\n    at save (https://app.example/app.js:10:5)`
  expect(span?.attributes).toMatchObject({ 'exception.message': MARKER, 'exception.stacktrace': stack })
  expect(span?.events[0]?.attributes).toEqual({ 'exception.message': MARKER, 'exception.stacktrace': stack, 'exception.type': 'Error' })
  expect(span?.status.message).toBe(MARKER)
  expect(JSON.parse(String(span?.attributes['logfire.scrubbed']))).toEqual([
    { matched_substring: 'password', path: ['exception.message'] },
    { matched_substring: 'password', path: ['exception.stacktrace'] },
    { matched_substring: 'password', path: ['otel_events', 0, 'attributes', 'exception.message'] },
    { matched_substring: 'password', path: ['otel_events', 0, 'attributes', 'exception.stacktrace'] },
    { matched_substring: 'password', path: ['otel_status_message'] },
  ])
})

it.each(['at start', 'after start'])('judges a URL attribute set %s before spaces are encoded', async (when) => {
  start()
  const attributes = { 'form.url': 'credit card 1234', 'page.url': 'https://app.example/a b?x=1' }
  const span = trace.getTracer('app').startSpan('raw', when === 'at start' ? { attributes } : {})
  span.setAttributes(when === 'at start' ? {} : attributes)
  span.end()

  expect((await finish())[0]?.attributes).toMatchObject({
    'form.url': "[Scrubbed due to 'credit card']",
    'page.url': 'https://app.example/a%20b',
  })
})

it('keeps the marker of a URL attribute that was redacted at creation', async () => {
  start()
  const attributes = { 'callback.url': 'https://app.example/reset?access_token=abc', 'form.url': 'credit card 1234' }
  info('saved', attributes)
  startPendingSpan('upload', attributes).end()

  const spans = await finish()
  expect(spans.map((span) => [span.attributes['callback.url'], span.attributes['form.url']])).toEqual(
    Array.from({ length: 3 }, () => ["[Scrubbed due to 'access_token']", "[Scrubbed due to 'credit card']"])
  )
})

it('judges event and link attributes on their original text', async () => {
  start()
  const span = trace.getTracer('app').startSpan('raw', {
    links: [
      { attributes: { 'form.url': 'credit card 1234' }, context: { spanId: '1'.repeat(16), traceFlags: 1, traceId: '1'.repeat(32) } },
    ],
  })
  span.addEvent('failed', { 'http.status_text': MESSAGE })
  span.end()

  const [result] = await finish()
  expect(result?.links[0]?.attributes).toEqual({ 'form.url': "[Scrubbed due to 'credit card']" })
  expect(result?.events[0]?.attributes).toEqual({ 'http.status_text': MARKER })
})

it('keeps request URLs and referrers readable when only their query is sensitive', async () => {
  start()
  const url = 'https://user:pass@app.example/reset?password=x#session'
  const span = trace.getTracer('app').startSpan('raw')
  span.addEvent('resource', { 'http.referrer': url, 'http.url': url })
  span.setAttributes({ 'http.referrer': url, 'url.full': url })
  span.end()

  const [result] = await finish()
  const clean = 'https://app.example/reset'
  expect(result?.events[0]?.attributes).toEqual({ 'http.referrer': clean, 'http.url': clean })
  expect(result?.attributes).toMatchObject({ 'http.referrer': clean, 'url.full': clean })
})

it('does not copy text matched only in a removed query into the marker or the notes', async () => {
  start({ scrubbing: { extraPatterns: ['tok_\\w+'] } })
  const span = trace.getTracer('app').startSpan('raw')
  span.setStatus({ code: SpanStatusCode.ERROR, message: 'GET https://api.example/x?k=tok_abc failed' })
  span.addEvent('failed', { 'exception.message': 'GET https://api.example/x?k=tok_abc failed', 'http.status_text': 'bad tok_def' })
  span.end()

  const [result] = await finish()
  expect(result?.status.message).toBe("[Scrubbed due to 'custom pattern']")
  expect(result?.events[0]?.attributes).toEqual({
    'exception.message': "[Scrubbed due to 'custom pattern']",
    'http.status_text': "[Scrubbed due to 'custom pattern']",
  })
  expect(JSON.stringify(result)).not.toContain('tok_abc')
})

it('masks text matched only in a removed query in attributes scrubbed at creation', async () => {
  start({ scrubbing: { extraPatterns: ['tok_\\w+'] } })
  reportError('load failed', failure('GET https://api.example/x?k=tok_abc failed'))

  const [result] = await finish()
  expect(result?.attributes['exception.message']).toBe("[Scrubbed due to 'custom pattern']")
  expect(JSON.stringify(result)).not.toContain('tok_abc')
})

it('exports a span whose scrubbing notes the application set to another shape', async () => {
  start()
  const span = trace.getTracer('app').startSpan('raw')
  span.setAttribute('logfire.scrubbed', '[null]')
  span.addEvent('failed', { 'exception.message': MESSAGE })
  span.end()

  expect((await finish())[0]?.events[0]?.attributes).toEqual({ 'exception.message': MARKER })
})

const ESCAPED_JSON = '{"error":"GET https://api.example/x?k=tok_a\\u0062c failed"}'

it.each([
  ['escaped', ESCAPED_JSON],
  ['nested', JSON.stringify({ body: ESCAPED_JSON })],
])('masks a removed query match inside %s JSON text', async (_name, message) => {
  start({ scrubbing: { extraPatterns: ['tok_\\w+'] } })
  const span = trace.getTracer('app').startSpan('raw')
  span.addEvent('failed', { 'exception.message': message })
  span.end()

  const [result] = await finish()
  expect(JSON.stringify(result)).not.toContain('abc')
  expect(result?.events[0]?.attributes['exception.message']).toContain("[Scrubbed due to 'custom pattern']")
})

it('strips URLs from the notes about a JSON error message', async () => {
  start()
  const span = trace.getTracer('app').startSpan('raw')
  span.addEvent('failed', { 'exception.message': '{"https://app.example/reset?code=private":"password invalid"}' })
  span.end()

  const [result] = await finish()
  expect(result?.events[0]?.attributes['exception.message']).toBe(`{"https://app.example/reset":"${MARKER}"}`)
  expect(JSON.parse(String(result?.attributes['logfire.scrubbed']))).toEqual([
    { matched_substring: 'password', path: ['otel_events', 0, 'attributes', 'exception.message', 'https://app.example/reset'] },
  ])
})

it('exports a span when a callback returns an array that contains itself', async () => {
  const cyclic: unknown[] = ['https://u:p@a.example/x?q=1']
  cyclic.push(cyclic)
  const seen: unknown[] = []
  start({
    console: true,
    scrubbing: { callback: () => cyclic },
  })
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    seen.push((args[5] as ReadableSpan).events[0]?.attributes?.['exception.message'])
  })
  const span = trace.getTracer('app').startSpan('raw')
  span.addEvent('failed', { 'exception.message': MESSAGE })
  expect(() => {
    span.end()
  }).not.toThrow()

  await finish()
  expect(seen).toEqual([['https://a.example/x', '[REDACTED]']])
})

it('strips URLs from nested causes and from the notes about them', async () => {
  start()
  const cause = JSON.stringify({ 'https://a.example/x?password=1': 'one', message: MESSAGE })
  const span = trace.getTracer('app').startSpan('raw')
  span.setAttribute('exception.cause', cause)
  span.end()

  const [result] = await finish()
  expect(result?.attributes['exception.cause']).toBe(JSON.stringify({ [MARKER]: MARKER, message: MARKER }))
  expect(JSON.parse(String(result?.attributes['logfire.scrubbed']))).toEqual([
    // The scrubber replaces the name too, because the query of a URL can hold a value.
    { matched_substring: 'password', path: ['attributes', 'exception.cause'] },
    { matched_substring: 'password', path: ['attributes', 'exception.cause', MARKER] },
    { matched_substring: 'password', path: ['attributes', 'exception.cause', 'message'] },
  ])
})

it('runs a scrubbing callback once per value and strips URLs from its result', async () => {
  const callback = vi.fn<(match: { value: unknown }) => unknown>(({ value }) => value)
  start({ scrubbing: { callback } })
  const span = trace.getTracer('app').startSpan('raw')
  span.setAttribute('form.url', 'https://app.example/login?password=x')
  span.addEvent('failed', { 'exception.message': MESSAGE })
  span.end()

  const [result] = await finish()
  expect(callback.mock.calls.map(([match]) => match.value)).toEqual(['https://app.example/login?password=x', MESSAGE])
  expect(result?.attributes['form.url']).toBe('https://app.example/login')
  expect(result?.events[0]?.attributes).toEqual({ 'exception.message': SANITIZED_MESSAGE })
})

it('strips URLs from a rewritten callback result', async () => {
  start({ scrubbing: { callback: ({ value }) => `${String(value)}&seen=1` } })
  const span = trace.getTracer('app').startSpan('raw')
  span.setAttributes({ 'a.url': 'https://u:p@app.example/login?password=x', 'b.url': 'login?password=x' })
  span.end()

  expect((await finish())[0]?.attributes).toMatchObject({ 'a.url': 'https://app.example/login', 'b.url': 'login' })
})

it.each([
  ['a prefixed string', (value: unknown) => `[flagged] ${String(value)}`, '[flagged] https://a.example/password'],
  ['an array', (value: unknown) => [String(value)], ['https://a.example/password']],
  ['an object', (value: unknown) => ({ value }), '[REDACTED]'],
])('strips URLs when a callback returns %s', async (_name, replace, expected) => {
  start({ scrubbing: { callback: ({ value }) => replace(value) } })
  const url = 'https://user:hunter2@a.example/password?q=1'
  const span = trace.getTracer('app').startSpan('raw')
  span.setAttribute('cb.url', url)
  span.addEvent('failed', { 'exception.message': url })
  span.end()

  const [result] = await finish()
  // URL attributes only hold strings.
  expect(result?.attributes['cb.url']).toEqual(typeof expected === 'string' && expected !== '[REDACTED]' ? expected : undefined)
  expect(result?.events[0]?.attributes['exception.message']).toEqual(expected)
})

it('gives custom processors sanitized URLs and scrubs what they add', async () => {
  const seen: SpanSnapshot[] = []
  start({
    spanProcessors: [
      onEndProcessor((span) => {
        seen.push(snapshot(span))
        Object.assign(span.attributes, { api_key: 'abc', 'exception.message': 'replaced' })
      }),
    ],
  })
  const span = trace.getTracer('app').startSpan('raw')
  span.setAttribute('exception.message', MESSAGE)
  span.addEvent('failed', { 'exception.message': MESSAGE })
  span.end()

  const [result] = await finish()
  expect(seen[0]?.attributes['exception.message']).toBe(SANITIZED_MESSAGE)
  expect(seen[0]?.events[0]?.attributes).toEqual({ 'exception.message': SANITIZED_MESSAGE })
  expect(result?.attributes).toMatchObject({ api_key: "[Scrubbed due to 'api_key']", 'exception.message': 'replaced' })
  expect(result?.events[0]?.attributes).toEqual({ 'exception.message': MARKER })
})

it('gives the tail sampling callback sanitized URLs and redacts the trace it keeps', async () => {
  const seen: SpanSnapshot[] = []
  start({
    sampling: {
      tail: ({ event, span }) => {
        seen.push(snapshot(span))
        return event === 'end' && span.name === 'root' ? 1 : 0
      },
    },
  })
  const root = trace.getTracer('app').startSpan('root')
  root.addEvent('failed', { 'exception.message': MESSAGE })
  root.end()

  const [result] = await finish()
  expect(seen.at(-1)?.events[0]?.attributes).toEqual({ 'exception.message': SANITIZED_MESSAGE })
  expect(result?.events[0]?.attributes).toEqual({ 'exception.message': MARKER })
})

it('prints redacted spans to the console', async () => {
  const printed: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    printed.push(JSON.stringify(args))
  })
  start({ console: true })
  reportError('save failed', failure())
  await finish()

  expect(printed).toHaveLength(1)
  expect(printed[0]).toContain(MARKER)
  expect(printed[0]).not.toContain('correct horse')
  expect(printed[0]).not.toContain('?field')
})

it('redacts a pending placeholder and its final span', async () => {
  start()
  startPendingSpan('upload', { 'form.url': 'https://app.example/a?x=1', note: 'ok' }).end()

  const spans = await finish()
  expect(spans.map(({ attributes }) => [attributes['logfire.span_type'], attributes['form.url'], attributes['note']])).toEqual([
    ['pending_span', 'https://app.example/a', 'ok'],
    ['span', 'https://app.example/a', 'ok'],
  ])
})

it('still strips URLs when scrubbing is off', async () => {
  start({ scrubbing: false })
  reportError('save failed', failure())

  const [span] = await finish()
  expect(span?.status.message).toBe(`Error: ${SANITIZED_MESSAGE}`)
  expect(span?.events[0]?.attributes).toMatchObject({
    'exception.message': SANITIZED_MESSAGE,
    'exception.stacktrace': `Error: ${SANITIZED_MESSAGE}\n    at save (https://app.example/app.js:10:5)`,
  })
})

it('scrubs JSON text as it was recorded before the URL policy changed it', async () => {
  start()
  const url = 'https://example.test/?password=x'
  const span = trace.getTracer('instrumentation').startSpan('request')
  span.setAttribute('incomplete', `{"http.url":"${url}","body":"correct horse"`)
  span.setAttribute('incomplete.plain', '{"http.url":"https://example.test/?page=2","body":"correct horse"')
  span.setAttribute('complete', JSON.stringify({ body: 'kept', 'http.url': url }))
  span.addEvent('received', { incomplete: `[{"url.full":"${url}","body":"correct horse"` })
  span.end()

  const [request] = await finish()
  const marker = "[Scrubbed due to 'password']"
  expect(request?.attributes).toMatchObject({
    complete: JSON.stringify({ body: 'kept', 'http.url': marker }),
    incomplete: marker,
    'incomplete.plain': '[REDACTED]',
  })
  expect(request?.events[0]?.attributes['incomplete']).toBe(marker)
})

it('applies the URL policy to text that a scrubbing callback makes of incomplete JSON', async () => {
  const results = ['see https://user:pass@example.test/a?code=K7Q2', '{"url.query":"code=K7Q2","body":"b"']
  start({ scrubbing: { callback: () => results.shift() } })
  const span = trace.getTracer('instrumentation').startSpan('request')
  span.setAttribute('first', '{"http.url":"https://example.test/?password=x"')
  span.setAttribute('second', '{"http.url":"https://example.test/?password=x"')
  span.end()

  const [request] = await finish()
  expect(request?.attributes).toMatchObject({ first: 'see https://example.test/a', second: '[REDACTED]' })
})

it('scrubs only the matching members of JSON text in a message attribute or a status', async () => {
  start()
  const text = JSON.stringify({ body: 'kept', 'http.url': 'https://example.test/?password=x' })
  const span = trace.getTracer('instrumentation').startSpan('request')
  span.setAttribute('message', text)
  span.setStatus({ code: SpanStatusCode.ERROR, message: text })
  span.end()

  const [request] = await finish()
  const scrubbed = JSON.stringify({ body: 'kept', 'http.url': "[Scrubbed due to 'password']" })
  expect(request?.attributes['message']).toBe(scrubbed)
  expect(request?.status.message).toBe(scrubbed)
})

it('redacts JSON text that a custom processor edits when the recorded text would be scrubbed', async () => {
  start({
    spanProcessors: [
      onEndProcessor((span) => {
        for (const key of ['sensitive', 'plain']) {
          span.attributes[key] = `${String(span.attributes[key])} edited`
        }
      }),
    ],
  })
  const span = trace.getTracer('instrumentation').startSpan('request')
  span.setAttribute('sensitive', JSON.stringify({ body: 'correct horse', 'http.url': 'https://example.test/?password=x' }))
  span.setAttribute('plain', JSON.stringify({ body: 'kept', 'http.url': 'https://example.test/?page=2' }))
  span.end()

  const [request] = await finish()
  expect(request?.attributes).toMatchObject({
    plain: '{"body":"kept","http.url":"https://example.test/"} edited',
    sensitive: '[REDACTED]',
  })
  expect(request?.attributes).not.toHaveProperty(['logfire.scrubbed'])
})

it('scrubs an edited database command like the recorded one', async () => {
  start({
    spanProcessors: [
      onEndProcessor((span) => {
        span.attributes['db.query.text'] = `${String(span.attributes['db.query.text'])} edited`
      }),
    ],
  })
  const span = trace.getTracer('instrumentation').startSpan('command')
  span.setAttributes({
    'db.query.text': JSON.stringify({ body: 'correct horse', 'http.url': 'https://example.test/?password=x' }),
    'db.system': 'redis',
  })
  span.end()

  const [command] = await finish()
  expect(command?.attributes['db.query.text']).toBe('[REDACTED]')
})
