import type { SpanStatus } from '@opentelemetry/api'
import { SpanStatusCode } from '@opentelemetry/api'

type Attributes = Record<string, unknown>

/** The part of the logfire API that every runtime package exports. */
export interface RecordingApi {
  info(message: string, attributes?: Attributes): unknown
  reportError(message: string, error: unknown, attributes?: Attributes): unknown
  span(message: string, attributes: Attributes, options: object, callback: (span: RecordedSpan) => void): unknown
}

interface RecordedSpan {
  addEvent(name: string, attributes?: Record<string, string>): unknown
  setAttribute(key: string, value: string): unknown
  setStatus(status: SpanStatus): unknown
}

interface Recording {
  name: string
  record: (api: RecordingApi, value: string) => unknown
  /** The attribute is set through OpenTelemetry, so only a runtime package's export pass can scrub it. */
  needsExportPass?: true
}

// Fixed frames keep fingerprints and stack attributes comparable between two values.
function failure(message: string, options?: { cause?: unknown }): Error {
  const error = new Error(message, options)
  error.stack = `Error: ${message}\n    at save (/app/save.js:10:5)\n    at run (/app/run.js:3:1)`
  return error
}

function throwing(api: RecordingApi, error: unknown): unknown {
  try {
    api.span('work', {}, {}, () => {
      throw error
    })
  } catch {
    // The span records the error that it rethrows.
  }
  return undefined
}

const validationIssues = (field: string, value: string): string =>
  JSON.stringify([{ input: value, loc: ['body', field], msg: 'too short', type: 'string_too_short' }])

/** Places where a recorded value can sit apart from the word that names it. `value` must never be exported. */
export const SENSITIVE_RECORDINGS: readonly Recording[] = [
  { name: 'error message', record: (api, value) => api.reportError('failed', failure(`password=${value}`)) },
  { name: 'later line of an error message', record: (api, value) => api.reportError('failed', failure(`bad password:\n\n${value}`)) },
  {
    name: 'message line shaped like a stack frame',
    record: (api, value) =>
      api.reportError('failed', failure(`login failed\nuser@example.com password ${value} 2026-01-01T10:11:12\nat password ${value}`)),
  },
  { name: 'thrown error', record: (api, value) => throwing(api, failure(`secret is\n${value}`)) },
  { name: 'thrown string', record: (api, value) => throwing(api, `secret is ${value}`) },
  { name: 'cause message', record: (api, value) => api.reportError('failed', failure('outer', { cause: failure(`password:\n${value}`) })) },
  { name: 'thrown cause', record: (api, value) => throwing(api, failure('outer', { cause: failure(`password:\n${value}`) })) },
  { name: 'cause text', record: (api, value) => api.reportError('failed', failure('outer', { cause: `password ${value}` })) },
  { name: 'cause object', record: (api, value) => api.reportError('failed', failure('outer', { cause: { password: value } })) },
  {
    name: 'command line of a failed process',
    record: (api, value) =>
      api.reportError(
        'failed',
        failure('outer', { cause: Object.assign(failure('spawn'), { spawnargs: ['--password', value, '--quiet'] }) })
      ),
  },
  { name: 'validation error text', record: (api, value) => api.reportError('failed', failure(validationIssues('password', value))) },
  {
    name: 'validation error for a longer name',
    record: (api, value) => api.reportError('failed', failure(validationIssues('new_password', value))),
  },
  { name: 'attribute named by its key', record: (api, value) => api.info('m', { password: value }) },
  { name: 'attribute text', record: (api, value) => api.info('m', { note: `the password is ${value}` }) },
  { name: 'template field', record: (api, value) => api.info('note {note}', { note: `the password is ${value}` }) },
  { name: 'nested member', record: (api, value) => api.info('m', { request: { items: [{ password: value }] } }) },
  { name: 'JSON text', record: (api, value) => api.info('m', { body: JSON.stringify({ password: value }) }) },
  {
    name: 'JSON text in JSON text',
    record: (api, value) => api.info('m', { body: JSON.stringify({ inner: JSON.stringify({ password: value }) }) }),
  },
  { name: 'JSON text whose field name is a value', record: (api, value) => api.info('m', { body: validationIssues('password', value) }) },
  {
    name: 'JSON text with a sentence as a key',
    record: (api, value) => api.info('m', { body: JSON.stringify({ [`password is ${value}`]: 1 }) }),
  },
  {
    name: 'JSON text under an exempt name',
    record: (api, value) => api.info('m', { body: JSON.stringify({ 'event.name': `password ${value}` }) }),
  },
  { name: 'nested exempt name', record: (api, value) => api.info('m', { scores: { 'http.url': { value: `password ${value}` } } }) },
  { name: 'String object', record: (api, value) => api.info('m', { note: Object(`password ${value}`) as unknown }) },
  { name: 'text bytes', record: (api, value) => api.info('m', { payload: { key: new TextEncoder().encode(`PRIVATE KEY ${value}`) } }) },
  { name: 'text passed as attributes', record: (api, value) => api.info('m', `password=${value}` as unknown as Attributes) },
  {
    name: 'text passed as error attributes',
    record: (api, value) => api.reportError('m', failure('x'), `password=${value}` as unknown as Attributes),
  },
  {
    name: 'raw request headers',
    record: (api, value) =>
      api.info('m', { request: { rawHeaders: ['Host', 'x', 'Authorization', `Bearer ${value}`, 'Cookie', `id=${value}`] } }),
  },
  {
    name: 'attribute set after the start',
    needsExportPass: true,
    record: (api, value) =>
      api.span('work', {}, {}, (span) => {
        span.setAttribute('note', `password ${value}`)
      }),
  },
  {
    name: 'event and status set after the start',
    needsExportPass: true,
    record: (api, value) =>
      api.span('work', {}, {}, (span) => {
        span.addEvent('note', { password: value })
        span.setStatus({ code: SpanStatusCode.ERROR, message: `password ${value}` })
      }),
  },
  {
    name: 'key of a key-value store',
    needsExportPass: true,
    record: (api, value) =>
      api.span('work', {}, {}, (span) => {
        span.setAttribute('db.system.name', 'redis')
        span.setAttribute('db.query.text', `get session:${value}`)
      }),
  },
]

export const RECORDED_VALUES = ['Zq7-first-value', 'Kx3-other-value'] as const
