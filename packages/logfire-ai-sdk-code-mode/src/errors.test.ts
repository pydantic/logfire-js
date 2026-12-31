import { describe, expect, test } from 'vitest'

import { sandboxError, traceError } from './errors'

describe('traceError', () => {
  test('does a bounded amount of work for an AggregateError that contains itself', () => {
    let reads = 0
    const error = new AggregateError([], 'all failed')
    error.errors = Array.from({ length: 20 }, () => error)
    Object.defineProperty(error, 'name', {
      get: () => {
        reads += 1
        return 'AggregateError'
      },
    })
    expect((traceError(error, 1000) as Error).message).toBe('all failed')
    expect(reads).toBeLessThan(1000)
  })

  test.each([
    ['escapes', { text: '\n'.repeat(800) }],
    ['multi-byte text', { text: '€'.repeat(800) }],
    ['punctuation', Array.from({ length: 400 }, () => [1])],
  ])('measures a cause as JSON bytes: %s', (_label, cause) => {
    expect((traceError(new Error('outer', { cause }), 1000) as Error).cause).toBe('<more than 1000 bytes, not recorded>')
  })
})

describe('sandboxError', () => {
  test('keeps the start of issues whose keys are the same after a cut', () => {
    // The first key fills the copy up to the length that the second one is cut to.
    for (let length = 60; length < 110; length += 1) {
      const issues = [{ ['k'.repeat(length)]: 'a', ['k'.repeat(5000)]: 2 }]
      const error = Object.assign(new Error(), { name: 'ZodError', issues })
      expect(sandboxError(error, 100).message).toContain('"kkk')
    }
  })
})
