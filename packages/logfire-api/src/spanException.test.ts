import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { expect, test } from 'vite-plus/test'

import { ATTRIBUTES_EXCEPTION_FINGERPRINT_KEY } from './constants'
import { nameArguments } from './functionParameters'
import { configureLogfireApi } from './logfireApiConfig'
import { serializeAttributes } from './serializeAttributes'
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

const HIDDEN = "[Scrubbed due to 'password']"

test.each<[string, unknown, unknown]>([
  ['{ id }', { id: 1, password: 'abc' }, { id: 1, password: HIDDEN }],
  ['{ password }', { password: 'abc' }, { password: HIDDEN }],
  ["{ password = 'x', id = f(1) } = {}", { password: 'abc' }, { password: HIDDEN }],
  ['{ id: userId, user: { name }, items: [first] }', { id: 1 }, { id: 1 }],
  ['{ id }', new URL('https://h/abc'), {}],
  ['{ password }', { password: 1234 }, undefined],
  ['{ "password": p }', { password: 1234 }, undefined],
  ['{ "password": p }', { password: 'abc' }, { password: HIDDEN }],
  ['{ id }', { id: 1, password: 1234 }, { id: 1, password: 1234 }],
  ['{ p: password }', { p: 'abc', password: 'x' }, undefined],
  ['{ p: pass\\u0077ord }', { p: 'abc' }, undefined],
  ['{ "p": password }', { p: 'abc' }, undefined],
  ['{ credentials: [user, password] }', { credentials: ['ada', 'abc'] }, undefined],
  ['{ items: [password] }', { items: ['abc'] }, undefined],
  ['{ id, ...password }', { id: 1, p: 'abc' }, undefined],
  ['{ p: pin }', { p: 'abc' }, undefined],
  ['{ p = /[{]/, q: password }', { q: 'abc' }, undefined],
  ['{ password }', new URL('https://h/abc'), undefined],
  ['{ password }', { password: 'x', toJSON: () => 'abc' }, undefined],
  ['{ id }', ['abc'], undefined],
  ['{ length }', 'abc', undefined],
  ['...{ length }', { length: 1 }, undefined],
  ['[id]', { id: 1 }, undefined],
])('records an argument for %s when its keys protect it', (pattern, value, expected) => {
  configureLogfireApi({ scrubbing: { extraPatterns: ['^pin$'] } })
  try {
    const fn = () => 1
    fn.toString = () => `(${pattern}) => 1`
    const recordedArguments = serializeAttributes(nameArguments(fn, [value], true))['arg0'] as string | undefined
    expect(recordedArguments?.startsWith('{') === true ? JSON.parse(recordedArguments) : recordedArguments).toEqual(expected)
  } finally {
    configureLogfireApi({ scrubbing: {} })
  }
})

test('keeps a positional name apart from a parameter with that name', () => {
  expect(nameArguments(({ id }: { id: number }, arg0: string) => [id, arg0], [{ id: 1 }, 'x'], true)).toEqual({
    arg0: 'x',
    arg0_: { id: 1 },
  })
})

test('leaves out an argument that cannot be read', () => {
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  expect(nameArguments(({ id }: { id?: string }) => id, [proxy], true)).toEqual({})
})

test('protects an argument whose name is spelled with escapes', () => {
  const fn = () => 1
  fn.toString = () => String.raw`(my\u005fpassword, pass\u{77}ord) => 1`
  expect(serializeAttributes(nameArguments(fn, ['abc', 'abc'], true))).toMatchObject({ my_password: HIDDEN, password: HIDDEN })
})
