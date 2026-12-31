import { trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vite-plus/test'

import { configureLogfireApi, reportError, span } from './index'

const exporter = new InMemorySpanExporter()

beforeAll(() => {
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }))
})
beforeEach(() => {
  exporter.reset()
})
afterAll(() => {
  trace.disable()
  configureLogfireApi({ errorFingerprinting: true })
})

test('takes the description of an error only from the error', () => {
  configureLogfireApi({ errorFingerprinting: false })
  const described = {
    'exception.cause': 'x',
    'exception.message': 'x',
    'exception.stacktrace': 'x',
    'exception.type': 'x',
    'logfire.debug_ids': 'x',
    'logfire.exception.fingerprint': 'x',
  }
  reportError('failed', 'text', { ...described, id: 1 })
  reportError('failed', new Error('real'), { ...described, id: 1 })

  for (const { attributes } of exporter.getFinishedSpans()) {
    expect(attributes['id']).toBe(1)
    expect(Object.keys(described).filter((key) => attributes[key] === 'x')).toEqual([])
  }
})

test('does not convert a deeply nested array on an error, and keeps the text of a small one', () => {
  let conversions = 0
  let deep: unknown = {
    toString: () => {
      conversions++
      return 'x'
    },
  }
  for (let level = 0; level < 50; level++) {
    deep = [deep]
  }
  for (const member of ['code', 'message', 'name']) {
    const error = new Error('a')
    // The first read formats the stack, and the test runner converts the message for it.
    expect(typeof error.stack).toBe('string')
    Object.assign(error, { [member]: deep })
    reportError('failed', error)
    try {
      span('work', {}, {}, () => {
        throw error
      })
    } catch {
      // The error is recorded before it is thrown again.
    }
  }
  expect(conversions).toBe(0)

  reportError('failed', Object.assign(new Error('a'), { code: ['E1', 'E2'], message: ['one', 'two'] }))
  expect(exporter.getFinishedSpans().at(-1)?.events[0]?.attributes).toMatchObject({
    'exception.message': 'one,two',
    'exception.type': 'E1,E2',
  })
})
