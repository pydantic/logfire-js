import { SpanStatusCode, trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { afterEach, beforeEach, describe, expect, test } from 'vite-plus/test'

import { LogfireAttributeScrubber } from './AttributeScrubber'
import type { BaseScrubber } from './AttributeScrubber'
import { MAX_EXCEPTION_TEXT_LENGTH, MAX_SCANNED_EXCEPTION_TEXT_LENGTH } from './exceptionText'
import { canonicalizeError, computeFingerprint } from './fingerprint'
import * as logfire from './index'

const MARKER = "[Scrubbed due to 'password']"
const FRAMES = ['    at handler (/app/handler.js:1:2)', '    at next (/app/router.js:3:4)']
const LONG = 'x '.repeat(1_000_000)

/** Counts the text that reaches the scrubber, so a test does not depend on time. */
class CountingScrubber extends LogfireAttributeScrubber {
  scanned = 0
  override scrubValue(...[path, value]: Parameters<BaseScrubber['scrubValue']>): readonly [never, never[]] {
    this.scanned += JSON.stringify(value).length
    return super.scrubValue(path, value) as unknown as readonly [never, never[]]
  }
}

const exporter = new InMemorySpanExporter()
const previous = logfire.logfireApiConfig.scrubber
let scrubber: CountingScrubber

function useScrubber(patterns?: string[]) {
  scrubber = new CountingScrubber(patterns)
  logfire.logfireApiConfig.scrubber = scrubber
}

beforeEach(() => {
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }))
  useScrubber()
})

afterEach(() => {
  trace.disable()
  exporter.reset()
  logfire.logfireApiConfig.scrubber = previous
})

function failure(message: string, cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? {} : { cause })
  error.stack = [`Error: ${message}`, ...FRAMES].join('\n')
  return error
}

function exported(record: () => void): ReadableSpan {
  record()
  const span = exporter.getFinishedSpans().at(-1) as ReadableSpan
  logfire.scrubSpanForExport(span)
  return span
}

const PATHS: [string, (error: Error) => void][] = [
  [
    'reportError()',
    (error) => {
      logfire.reportError('m', error)
    },
  ],
  [
    'span()',
    (error) => {
      expect(() => {
        logfire.span('m', {}, {}, () => {
          throw error
        })
      }).toThrow(error)
    },
  ],
  [
    'an instrumentation',
    (error) => {
      const span = trace.getTracer('test').startSpan('request')
      span.recordException(error)
      span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
      span.end()
    },
  ],
]

describe.each(PATHS)('long exception text from %s', (_name, record) => {
  const textsOf = (span: ReadableSpan) => [
    span.events[0]?.attributes?.['exception.message'] as string,
    span.events[0]?.attributes?.['exception.stacktrace'] as string,
    span.status.message ?? '',
  ]

  test('is scanned and exported in part', () => {
    const [message = '', stack = '', status = ''] = textsOf(
      exported(() => {
        record(failure(LONG))
      })
    )
    expect(scrubber.scanned).toBeGreaterThan(MAX_SCANNED_EXCEPTION_TEXT_LENGTH)
    expect(scrubber.scanned).toBeLessThan(8 * MAX_SCANNED_EXCEPTION_TEXT_LENGTH)
    for (const text of [message, stack, status]) {
      expect(text.length).toBeLessThanOrEqual(MAX_EXCEPTION_TEXT_LENGTH)
    }
    expect(message).toMatch(/^x x .*\.{3}$/u)
    expect(stack.split('\n').slice(-2)).toEqual(FRAMES)
  })

  test.each([
    ['the exported part', 100],
    ['the part after it', MAX_EXCEPTION_TEXT_LENGTH + 100],
  ])('is redacted for a word in %s', (_part, position) => {
    const [message, stack = '', status] = textsOf(
      exported(() => {
        record(failure(`${LONG.slice(0, position)}password${LONG}`))
      })
    )
    expect([message, status]).toEqual([MARKER, MARKER])
    expect(stack).not.toContain('x x')
    expect(stack.split('\n').slice(-2)).toEqual(FRAMES)
  })

  test('leaves out text that was not scanned', () => {
    const span = exported(() => {
      record(failure(`${LONG}password: abc${'y'.repeat(100_000)}`))
    })
    expect(JSON.stringify([span.attributes, span.events, span.status])).not.toMatch(/abc|yyy/u)
  })

  test('leaves out a value that the scan sees only in part', () => {
    useScrubber(['token_[a-z]{20}'])
    const value = `token_${'q'.repeat(20)}`
    const before = 'x\n'.repeat(MAX_SCANNED_EXCEPTION_TEXT_LENGTH / 2).slice(0, -20)
    const span = exported(() => {
      record(failure(`${before} ${value}${LONG}`))
    })
    expect(JSON.stringify([span.attributes, span.events, span.status])).not.toContain('token_')
  })
})

test.each(PATHS)('records an error from %s when a scrubbing callback returns a value without text', (_name, record) => {
  logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber([], () => Object.create(null) as object)
  const { events, status } = exported(() => {
    record(failure('password abc'))
  })
  expect(status.message).toBe('[Scrubbing failed]')
  expect(JSON.stringify(events)).not.toContain('abc')
})

test('limits the text of causes', () => {
  const { attributes } = exported(() => {
    logfire.reportError('m', failure('outer', failure(LONG, failure(`password ${LONG}`, LONG))))
  })
  expect(scrubber.scanned).toBeLessThan(16 * MAX_SCANNED_EXCEPTION_TEXT_LENGTH)
  const {
    cause: inner,
    message,
    stacktrace,
  } = JSON.parse(attributes['exception.cause'] as string) as { cause: Record<string, unknown>; message: string; stacktrace: string }
  expect(message.length).toBeLessThanOrEqual(MAX_EXCEPTION_TEXT_LENGTH)
  expect(stacktrace.length).toBeLessThanOrEqual(MAX_EXCEPTION_TEXT_LENGTH)
  expect(stacktrace.split('\n').slice(-2)).toEqual(FRAMES)
  expect(inner['message']).toBe(MARKER)
  expect((inner['cause'] as { value: string }).value.length).toBeLessThanOrEqual(MAX_EXCEPTION_TEXT_LENGTH)
})

const FRAME = '\n    at f (/a.js:1:1)\n'
const LINES = 'x\n'.repeat(80_900)

describe.each(PATHS)('a word that %s reads near the cut', (_name, record) => {
  test.each([
    ['after a short first line', `Rejected hunter2:\n{"password":"p","d":"${LONG}"}`],
    ['after many short lines', `${'x\n'.repeat(50_000)}hunter2\n password ${LONG}`],
    ['after an escape', `[warn] value hunter2 a\\u0026b password ${LONG}`],
    ['after an escape in JSON text', `{"value":"hunter2","n":"\\u0026","name":"password","d":"${LONG}"}`],
    ['spelled with escapes', `[{"id":1,"\\u0070assword":"hunter2"},"${LONG}"]`],
    ['in a second part of the stack', `password ${'x '.repeat(50_000)}${FRAME}${LINES}hunter2\n${'x\n'.repeat(500)}password ${LONG}`],
  ])('%s still describes the value', (_position, message) => {
    const { attributes, events, status } = exported(() => {
      record(failure(message))
    })
    expect(JSON.stringify([attributes, events, status])).not.toMatch(/hunter2|\[cut\]/u)
  })

  test('is found when the message changed after the stack was captured', () => {
    const error = failure(`Rejected:\npassword=hunter2 ${LONG}`)
    error.message = 'Request failed'
    const { attributes, events, status } = exported(() => {
      record(error)
    })
    expect(JSON.stringify([attributes, events, status])).not.toContain('hunter2')
    expect(events[0]?.attributes?.['exception.message']).toBe('Request failed')
  })
})

test('reads each frame of a stack once', () => {
  const values: unknown[] = []
  logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber([], ({ value }) => {
    values.push(value)
    return undefined
  })
  const error = new Error('boom')
  const frames = [
    '    at g (https://a.com/p?session=1:1:2)',
    '    at h (/h.js:1:1)',
    ...Array.from({ length: 20 }, () => '    at z (/app/z.js:1:1)'),
  ]
  error.stack = `Error: password ${'x '.repeat(131_000)}\n${frames.join('\n')}`
  const { events } = exported(() => {
    PATHS[2]?.[1](error)
  })
  expect(values.filter((value) => String(value).includes('session'))).toHaveLength(1)
  const stack = events[0]?.attributes?.['exception.stacktrace'] as string
  expect(stack.split('at h (')).toHaveLength(2)
  expect(stack.split('at g (').length).toBeLessThanOrEqual(2)
})

test('keeps a value out of a stack that is joined with a long cause', () => {
  const outer = `${'\\u0026'.repeat(43_000)}\nhunter2\n${'x\n'.repeat(3000)}password${LONG}`
  for (const error of [failure(outer, failure(LONG)), failure('short', failure(outer, failure(LONG)))]) {
    for (const [, record] of PATHS) {
      const { attributes, events, status } = exported(() => {
        record(error)
      })
      expect(JSON.stringify([attributes, events, status])).not.toContain('hunter2')
    }
  }
})

test('keeps the message, the first frames, and the last frames of a very long stack', () => {
  const error = new Error('boom')
  const frames = Array.from({ length: 9000 }, (_, index) => `    at fn${index.toString()} (/app/src/f.js:1:1)`)
  error.stack = ['Error: boom', ...frames].join('\n')
  for (const [, record] of PATHS) {
    const { events } = exported(() => {
      record(error)
    })
    const lines = (events[0]?.attributes?.['exception.stacktrace'] as string).split('\n')
    expect(lines.slice(0, 2)).toEqual(['Error: boom', frames[0]])
    expect(lines.at(-1)).toBe(frames.at(-1))
  }
  expect(canonicalizeError(error).split('\n').at(2)).toBe('src/f:fn0')
})

const mask = (value: string) =>
  value
    .replaceAll(/A{200,}/gu, '<blob>')
    .replaceAll(/(?:\. ){200,}/gu, '')
    .replaceAll(/token_q{20}/gu, '***')

test.each<[string, (value: string) => unknown]>([
  ['edits it in place', mask],
  ['changes all of it', (value) => value.toUpperCase()],
  ['adds to it', (value) => `${mask(value)} [edited]`],
  ['quotes it', (value) => JSON.stringify(mask(value))],
  ['leaves out the frames', (value) => mask(value).split('\n    at ')[0]],
  ['edits the frames', (value) => mask(value).replaceAll(/\/app\/\S+/gu, '<path>')],
  ['wraps it', (value) => [value]],
])('leaves out a very long text when a scrubbing callback %s', (_change, change) => {
  logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber(['A{200,}'], ({ value }) => change(value as string))
  const before = `upload failed: ${'A'.repeat(240_000)} `
  const filler = '. '.repeat(MAX_SCANNED_EXCEPTION_TEXT_LENGTH).slice(0, MAX_SCANNED_EXCEPTION_TEXT_LENGTH - before.length - 16)
  const exportedCause = () =>
    JSON.stringify(
      exported(() => {
        logfire.reportError('m', failure('outer', failure(`${before}${filler}token_${'q'.repeat(20)} ${LONG}`)))
      }).attributes
    )
  for (const [, record] of PATHS) {
    const { attributes, events, status } = exported(() => {
      record(failure(`${before}${filler}token_${'q'.repeat(20)} ${LONG}`))
    })
    expect(JSON.stringify([attributes, events, status])).not.toMatch(/token_|qqq/iu)
    expect(exportedCause()).not.toMatch(/token_|qqq/iu)
    expect(events[0]?.attributes?.['exception.message']).toBe('[Scrubbed]')
  }
})

test('keeps a short replacement of a very long text', () => {
  logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber([], () => 'hidden')
  const { status } = exported(() => {
    logfire.reportError('m', failure(`password ${LONG}`))
  })
  expect(status.message).toBe('hidden')
})

test('limits a status that a scrubbing callback replaces with a list', () => {
  logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber([], ({ value }) => [value])
  const { status } = exported(() => {
    logfire.reportError('m', failure(`password ${'x'.repeat(200_000)}`))
  })
  expect((status.message ?? '').length).toBeLessThanOrEqual(MAX_EXCEPTION_TEXT_LENGTH)
})

test('accepts a frozen record from a custom scrubber', () => {
  logfire.logfireApiConfig.scrubber = { SAFE_KEYS: [], scrubValue: (_path, value) => [Object.freeze({ ...value }), []] }
  const { attributes } = exported(() => {
    logfire.reportError('m', failure(LONG))
  })
  expect(attributes['exception.message']).toMatch(/^x x .*\.{3}$/u)
})

test('keeps the frames of joined stacks under their own error', () => {
  const inner = new Error('inner')
  inner.stack = `Error: inner ${LONG}\n    at innerThrow (/app/inner.js:1:1)`
  const outer = new Error('outer', { cause: inner })
  outer.stack = 'Error: outer\n    at outerThrow (/app/outer.js:1:1)'
  const { attributes } = exported(() => {
    logfire.reportError('m', outer)
  })
  const lines = (attributes['exception.stacktrace'] as string).split('\n').map((line) => line.slice(0, 24))
  expect(lines).toEqual(['Error: outer', '    at outerThrow (/app/', 'Caused by: Error: inner ', '    at innerThrow (/app/'])
})

test('starts a very long stack without a message at its first frame', () => {
  const error = new Error('')
  error.stack = Array.from({ length: 9000 }, (_, index) => `fn${index.toString()}@https://a.com/app/f.js:1:1`).join('\n')
  const { attributes } = exported(() => {
    logfire.reportError('m', error)
  })
  expect(attributes['exception.stacktrace']).toMatch(/^fn0@/u)
})

test('runs the callback once for the stack of a cause', () => {
  const paths: string[] = []
  logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber([], ({ path }) => {
    paths.push(path.join('/'))
    return undefined
  })
  const cause = failure(`password ${LONG}`)
  cause.stack = `${cause.stack ?? ''}\n    at login (/app/auth.js:1:2)`
  logfire.reportError('m', failure('outer', cause))
  expect(paths.filter((path) => path === 'exception.cause/stacktrace')).toHaveLength(1)
})

test('records a cause attribute with a throwing getter when scrubbing is off', () => {
  logfire.logfireApiConfig.scrubber = logfire.NoopScrubber
  const { attributes } = exported(() => {
    logfire.info('m', {
      'exception.cause': {
        get broken() {
          throw new Error('getter')
        },
      },
    })
  })
  expect(attributes['exception.cause']).toBe('[unserializable]')
})

test('does not cut the text of a safe key', () => {
  logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber([], undefined, ['exception.message'])
  const { events } = exported(() => {
    logfire.reportError('m', failure('x'.repeat(80_000)))
  })
  expect(events[0]?.attributes?.['exception.message']).toBe('x'.repeat(80_000))
})

test('leaves safe keys alone', () => {
  logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber([], undefined, ['exception.stacktrace'])
  const { events } = exported(() => {
    logfire.reportError('m', failure('password abc', failure('inner')))
  })
  expect(events[0]?.attributes?.['exception.stacktrace']).toContain('password abc')
})

test('uses a frame with a long data URL in the fingerprint', () => {
  const error = new Error('boom')
  error.stack = `foo@data:text/javascript;base64,${'A'.repeat(12_000)}:1:2\nbar@https://a.com/b.js:1:2`
  expect(canonicalizeError(error)).toContain(':foo')
  error.stack = `foo@data:text/javascript,import%20"@scope/x";${'A'.repeat(12_000)}:1:2`
  expect(canonicalizeError(error).split('\n')).toHaveLength(3)
})

describe('the stack of an extremely long error', () => {
  const OMITTED = '[stack trace omitted, because it is too long]'
  const huge = `x ${'y'.repeat(10_000_000)}`

  test.each(PATHS)('is left out by %s, but the start of the message is kept', (_name, record) => {
    const { attributes, events, status } = exported(() => {
      record(failure(huge))
    })
    expect(events[0]?.attributes?.['exception.stacktrace']).toBe(OMITTED)
    expect(events[0]?.attributes?.['exception.message']).toMatch(/^x y+\.{3}$/u)
    expect(status.message).toMatch(/x y+\.{3}$/u)
    // Without frames, every error of this type would share one fingerprint.
    expect(attributes).not.toHaveProperty('logfire.exception.fingerprint')
    expect([undefined, OMITTED]).toContain(attributes['exception.stacktrace'])
  })

  test.each(PATHS)('is kept by %s for an error that is a little shorter', (_name, record) => {
    const { events } = exported(() => {
      record(failure(huge.slice(0, 9_900_000)))
    })
    const stack = events[0]?.attributes?.['exception.stacktrace'] as string
    expect(stack.split('\n').slice(-2)).toEqual(FRAMES)
  })

  test('does not take the stack of an error with an extremely long cause that is no error', () => {
    const { attributes } = exported(() => {
      logfire.reportError('m', failure('outer', huge))
    })
    const stack = attributes['exception.stacktrace'] as string
    expect(stack.startsWith(['Error: outer', ...FRAMES, 'Caused by: x yyy'].join('\n'))).toBe(true)
    expect(stack.length).toBeLessThanOrEqual(65_536)
  })

  test('does not take the stack of an error with a circular cause that has an extremely long message', () => {
    const inner = failure(huge)
    inner.stack = 'Error: short'
    inner.cause = inner
    const { attributes } = exported(() => {
      logfire.reportError('m', failure('outer', inner))
    })
    const start = ['Error: outer', ...FRAMES, 'Caused by: Error: short', 'Caused by: [Circular cause: Error: x yyy'].join('\n')
    expect((attributes['exception.stacktrace'] as string).startsWith(start)).toBe(true)
  })

  test('is left out for a cause under a safe key', () => {
    logfire.logfireApiConfig.scrubber = new LogfireAttributeScrubber([], undefined, ['exception.cause'])
    const { attributes } = exported(() => {
      logfire.reportError('m', failure('outer', failure(huge)))
    })
    expect((JSON.parse(attributes['exception.cause'] as string) as { stacktrace: string }).stacktrace).toBe(OMITTED)
  })

  test('is left out for a cause, and the error around it keeps its own stack and a stable fingerprint', () => {
    const { attributes } = exported(() => {
      logfire.reportError('m', failure('outer', failure(huge)))
    })
    expect(attributes['exception.stacktrace']).toBe(['Error: outer', ...FRAMES, `Caused by: ${OMITTED}`].join('\n'))
    expect((JSON.parse(attributes['exception.cause'] as string) as { stacktrace: string }).stacktrace).toBe(OMITTED)
    const other = exported(() => {
      logfire.reportError('m', failure('outer', failure(`${huge} other`)))
    })
    expect(attributes['logfire.exception.fingerprint']).toMatch(/^[\da-f]{32}$/u)
    expect(other.attributes['logfire.exception.fingerprint']).toBe(attributes['logfire.exception.fingerprint'])
  })
})

test('records a cause whose stack is not text', () => {
  const cause = failure('zz')
  Object.assign(cause, { stack: null })
  const { attributes } = exported(() => {
    logfire.reportError('m', failure('outer', cause))
  })
  expect(JSON.parse(attributes['exception.cause'] as string)).toEqual({ message: 'zz', stacktrace: null, type: 'Error' })
  expect(attributes['exception.stacktrace']).toBe(['Error: outer', ...FRAMES, 'Caused by: Error: zz'].join('\n'))
})

test.each([[undefined], [42], [{ code: 1 }]])('records a cause whose message is %j', (message) => {
  const cause = new Error('inner')
  Object.defineProperty(cause, 'message', { value: message })
  const { attributes } = exported(() => {
    logfire.reportError('m', failure('outer', cause))
  })
  expect((JSON.parse(attributes['exception.cause'] as string) as { message?: unknown }).message).toEqual(message)
  expect(attributes['exception.stacktrace']).toContain('Caused by: ')
})

test('keeps an attribute named like a cause that is not a record', () => {
  const { attributes } = exported(() => {
    logfire.info('m', { 'exception.cause': new Date(0) })
  })
  expect(attributes['exception.cause']).toBe('1970-01-01T00:00:00.000Z')
})

test('keeps the fingerprint of a long message independent of the message', () => {
  expect(computeFingerprint(failure(LONG))).toBe(computeFingerprint(failure('short')))
  const changed = failure(LONG)
  changed.message = 'changed later'
  expect(computeFingerprint(changed)).toBe(computeFingerprint(failure('short')))
})
