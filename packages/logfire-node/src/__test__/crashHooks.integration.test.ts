// Runs the real SDK, not module mocks: the scrubbing under test happens between span end and export.
import type { DiagLogger } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'

import { diag, DiagLogLevel, SpanStatusCode } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { configure, shutdown } from '../index'

type CrashEvent = 'uncaughtExceptionMonitor' | 'unhandledRejection'

const REDACTED = "[Scrubbed due to 'password']"
const FRAME = '    at checkout (/app/checkout.js:10:5)'
// `errorWithStack()` fixes the stack, and the message is not part of a fingerprint.
const FINGERPRINT = '2782bc22271be09d48fd198bb11f43ae'

/** Calls only the listener `configure()` adds: emitting the event would also reach the test runner's own listeners. */
function crashWith(event: CrashEvent, value: unknown) {
  const exporter = new InMemorySpanExporter()
  const before = new Set(process.listeners(event as 'uncaughtException'))
  configure({
    // Registered after the SDK's own span processor, so it receives the span that processor scrubbed for export.
    additionalSpanProcessors: [new SimpleSpanProcessor(exporter)],
    console: false,
    metrics: false,
    nodeAutoInstrumentations: {},
    sendToLogfire: false,
    serviceName: 'crash-hooks-itest',
  })
  const added = process.listeners(event as 'uncaughtException').filter((listener) => !before.has(listener))
  expect(added).toHaveLength(1)

  const diagnostics: unknown[][] = []
  const record = (...args: unknown[]) => {
    diagnostics.push(args)
  }
  const logger: DiagLogger = { debug: record, error: record, info: record, verbose: record, warn: record }
  diag.setLogger(logger, { logLevel: DiagLogLevel.INFO, suppressOverrideMessage: true })
  ;(added[0] as (value: unknown) => void)(value)
  diag.disable()

  return { diagnostics, spans: exporter.getFinishedSpans().map(exportedParts) }
}

function exportedParts(span: ReadableSpan) {
  return {
    attributes: span.attributes,
    events: span.events.map(({ attributes, name }) => ({ attributes, name })),
    name: span.name,
    status: span.status,
  }
}

/** The scrubber's own record of what it redacted, and the schema that describes that record. */
function scrubbedNotes(paths: (number | string)[][]) {
  return {
    'logfire.json_schema': JSON.stringify({
      properties: {
        'logfire.scrubbed': {
          items: {
            properties: { matched_substring: { type: 'string' }, path: { items: { type: 'string' }, type: 'array' } },
            type: 'object',
          },
          type: 'array',
        },
      },
      type: 'object',
    }),
    'logfire.scrubbed': JSON.stringify(paths.map((path) => ({ matched_substring: 'password', path }))),
  }
}

function errorWithStack(message: string): Error {
  const error = new Error(message)
  error.stack = `Error: ${message}\n${FRAME}`
  return error
}

describe.each([
  { diagnostic: 'logfire: caught uncaught exception', event: 'uncaughtExceptionMonitor', title: 'Uncaught error' },
  { diagnostic: 'logfire: caught unhandled rejection', event: 'unhandledRejection', title: 'Unhandled promise rejection' },
] as const)('$event hook', ({ diagnostic, event, title }) => {
  afterEach(async () => {
    diag.disable()
    await shutdown()
  })

  const baseAttributes = {
    'logfire.level_num': 17,
    'logfire.msg': title,
    'logfire.msg_template': title,
    'logfire.span_type': 'span',
    'logfire.tags': [],
  }

  it('exports an error under a constant title, with its message scrubbed', () => {
    const { diagnostics, spans } = crashWith(event, errorWithStack('login failed for password hunter2'))

    expect(spans).toEqual([
      {
        attributes: {
          ...baseAttributes,
          'exception.message': REDACTED,
          'exception.stacktrace': `${REDACTED}\n${FRAME}`,
          'logfire.exception.fingerprint': FINGERPRINT,
          ...scrubbedNotes([
            ['exception.message'],
            ['exception.stacktrace'],
            ['otel_events', 0, 'attributes', 'exception.message'],
            ['otel_events', 0, 'attributes', 'exception.stacktrace'],
            ['otel_status_message'],
          ]),
        },
        events: [
          {
            attributes: {
              'exception.message': REDACTED,
              'exception.stacktrace': `${REDACTED}\n${FRAME}`,
              'exception.type': 'Error',
            },
            name: 'exception',
          },
        ],
        name: title,
        status: { code: SpanStatusCode.ERROR, message: REDACTED },
      },
    ])
    expect(diagnostics).toEqual([[diagnostic]])
  })

  it('exports a thrown string under a constant title, with the string scrubbed', () => {
    const { diagnostics, spans } = crashWith(event, 'login failed for password hunter2')

    expect(spans).toEqual([
      {
        attributes: {
          ...baseAttributes,
          'exception.message': REDACTED,
          ...scrubbedNotes([['exception.message'], ['otel_events', 0, 'attributes', 'exception.message'], ['otel_status_message']]),
        },
        events: [{ attributes: { 'exception.message': REDACTED }, name: 'exception' }],
        name: title,
        status: { code: SpanStatusCode.ERROR, message: REDACTED },
      },
    ])
    expect(diagnostics).toEqual([[diagnostic]])
  })

  it.each([
    { text: 'connection refused', value: errorWithStack('connection refused') },
    { text: '[object Object]', value: { password: 'hunter2' } },
    { text: 'undefined', value: undefined },
  ])('keeps the detail of a value with nothing to scrub: $text', ({ text, value }) => {
    const { diagnostics, spans } = crashWith(event, value)
    const isError = value instanceof Error
    const stack = isError ? { 'exception.stacktrace': `Error: ${text}\n${FRAME}` } : {}

    expect(spans).toEqual([
      {
        attributes: {
          ...baseAttributes,
          'exception.message': text,
          ...stack,
          ...(isError ? { 'logfire.exception.fingerprint': FINGERPRINT } : {}),
        },
        events: [
          {
            attributes: { 'exception.message': text, ...stack, ...(isError ? { 'exception.type': 'Error' } : {}) },
            name: 'exception',
          },
        ],
        name: title,
        status: { code: SpanStatusCode.ERROR, message: `Error: ${text}` },
      },
    ])
    expect(diagnostics).toEqual([[diagnostic]])
  })
})
