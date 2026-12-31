import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { expect, test } from 'vite-plus/test'

import { ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY } from './constants'
import { nameArguments } from './functionParameters'
import { normalizeReportError, recordSpanException } from './spanException'

function recorded(options?: { fingerprint?: boolean }) {
  const span = new BasicTracerProvider().getTracer('test').startSpan('work')
  recordSpanException(span, new Error('password abc'), {}, options)
  return span as unknown as ReadableSpan
}

test('leaves out only the fingerprint when it is turned off', () => {
  const [usual, without] = [recorded(), recorded({ fingerprint: false })]

  expect(usual.attributes[ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY]).toMatch(/^[\da-f]{32}$/u)
  const { [ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY]: _fingerprint, ...rest } = usual.attributes
  expect(without.attributes).toEqual(rest)
  expect(without.status).toEqual(usual.status)
  expect(without.events[0]?.attributes?.['exception.message']).toBe("[Scrubbed due to 'password']")
})

test('names the arguments of a call', () => {
  const add = (first: number, second: number) => first + second
  expect(nameArguments(add, [1, 2], ['a'])).toEqual({ a: 1 })
  expect(nameArguments(add, [1, 2, 3], true)).toEqual({ first: 1, second: 2 })
})

test('keeps every own property of a cause', () => {
  const cause = new Error('inner')
  Object.defineProperty(cause, '__proto__', { enumerable: true, value: 'kept' })
  const { attributes } = normalizeReportError(new Error('outer', { cause }))

  expect(Object.entries(attributes['exception.cause'] as object)).toContainEqual(['__proto__', 'kept'])
})
