import { afterEach, describe, expect, test, vi } from 'vite-plus/test'

import { NoopScrubber } from './AttributeScrubber'
import { logfireFormatWithExtras, truncateString } from './formatter'

function format(template: string, record: Record<string, unknown>): string {
  return logfireFormatWithExtras(template, record, NoopScrubber).formattedMessage
}

describe('message template nested field access', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('resolves a nested field', () => {
    expect(format('hello {user.name}', { user: { name: 'Alice' } })).toBe('hello Alice')
  })

  test('resolves a deeply nested field', () => {
    expect(format('request by {req.user.id}', { req: { user: { id: 1 } } })).toBe('request by 1')
  })

  test('nested traversal ignores unrelated top-level keys with the same trailing name', () => {
    expect(format('value is {a.b}', { a: { b: 'nested' }, b: 'top' })).toBe('value is nested')
  })

  test('a literal dotted attribute key wins over nested traversal', () => {
    expect(format('{http.method} request', { http: { method: 'nested' }, 'http.method': 'GET' })).toBe('GET request')
  })

  test('supports the debug format with nested fields', () => {
    expect(format('{user.name=}', { user: { name: 'Alice' } })).toBe('user.name=Alice')
  })

  test('falls back to the raw template when the nested field is missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(format('hello {user.name}', { user: {} })).toBe('hello {user.name}')
    expect(warn).toHaveBeenCalledWith('Formatting error: The field user.name is not defined.')
  })

  test('falls back to the raw template when the root of a nested field is missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(format('hello {user.name}', { other: 1 })).toBe('hello {user.name}')
    expect(warn).toHaveBeenCalledWith('Formatting error: The field user.name is not defined.')
  })

  test('falls back to the raw template when an intermediate value is not an object', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(format('{a.b}', { a: 5 })).toBe('{a.b}')
    expect(warn).toHaveBeenCalledWith('Formatting error: The field a.b is not defined.')
  })

  test('plain top-level fields keep working', () => {
    expect(format('hello {name}', { name: 'Bob' })).toBe('hello Bob')
  })

  test('nested traversal does not resolve prototype members', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(format('{user.toString}', { user: {} })).toBe('{user.toString}')
    expect(warn).toHaveBeenCalledWith('Formatting error: The field user.toString is not defined.')
  })

  test('top-level lookup does not resolve prototype members', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(format('{toString}', { name: 'Bob' })).toBe('{toString}')
    expect(warn).toHaveBeenCalledWith('Formatting error: The field toString is not defined.')
  })

  test('bracket syntax with no matching literal key falls back to the raw template', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(format('first item is {a[0]}', { a: ['zero'] })).toBe('first item is {a[0]}')
    expect(warn).toHaveBeenCalledWith('Formatting error: The field a[0] is not defined.')
  })

  test('a literal attribute key containing brackets keeps resolving', () => {
    expect(format('first item is {a[0]}', { 'a[0]': 'zero' })).toBe('first item is zero')
  })
})

describe('message template format specs', () => {
  test('applies a precision spec to a number', () => {
    expect(format('price is {price:.2f}', { price: 4.5678 })).toBe('price is 4.57')
  })

  test('applies a spec after the debug format', () => {
    expect(format('{price=:.1f}', { price: 4.5678 })).toBe('price=4.6')
  })

  test('applies a spec to a nested field', () => {
    expect(format('{order.total:.2f}', { order: { total: 9.5 } })).toBe('9.50')
  })

  test('ignores a spec it does not understand', () => {
    expect(format('{name:>8}', { name: 'ab' })).toBe('ab')
  })

  test.each(['.2%', '.2e', '.>8', ',.2f', '.101f'])('leaves a number unrounded for the unsupported spec %s', (spec) => {
    expect(format(`{value:${spec}}`, { value: 0.1234 })).toBe('0.1234')
  })
})

describe('truncateString', () => {
  test('does not split a surrogate pair at either cut', () => {
    // One emoji straddles the head cut (index 48) and one the tail cut (length - 48), so
    // there are two ways for a code-unit slice to keep half a pair.
    const value = `${'a'.repeat(47)}\u{1F600}${'m'.repeat(40)}\u{1F600}${'b'.repeat(47)}`
    const truncated = truncateString(value, 100)

    expect(truncated).toBe(`${'a'.repeat(47)}...${'b'.repeat(47)}`)
    expect(truncated.split('').some((char) => char >= '\uD800' && char <= '\uDFFF')).toBe(false)
    expect(JSON.stringify(truncated).includes('\\ud')).toBe(false)
  })

  test('keeps both ends when the boundary is not a surrogate', () => {
    // Python's truncate_string keeps head and tail around the ellipsis; the tail is usually
    // what tells two long values apart.
    expect(truncateString('a'.repeat(120), 100)).toBe(`${'a'.repeat(48)}...${'a'.repeat(48)}`)
    expect(truncateString(`head-${'x'.repeat(120)}-tail`, 100)).toBe(`head-${'x'.repeat(43)}...${'x'.repeat(43)}-tail`)
    expect(truncateString('short', 100)).toBe('short')
  })
})
