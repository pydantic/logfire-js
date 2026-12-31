import { describe, expect, it } from 'vitest'

import { compilePattern } from './linearPattern'

const VALUES = ['', 'a', 'ab', 'aab', 'b.a', 'a@b.edu', 'x a@b.edu', '12', ' a', 'é', '😀', 'a\nb', ']', 'a-b', '{', 'foo', 'foobar']

describe('linear pattern matching', () => {
  it.each([
    'a',
    '^a$',
    '^$',
    '',
    '|b',
    'a|b',
    '(a|ab)(b|$)',
    '^a+b?$',
    '^a{2}b',
    '^a{1,}$',
    '^(?:a|b){1,3}$',
    'a{0}b',
    'a+?b',
    '(?<word>\\w+)@',
    '\\ba\\b',
    '\\Bb',
    '^.$',
    '^..$',
    '^\\p{L}$',
    '^\\P{L}+$',
    '^\\u{1F600}$',
    '^\\uD83D\\uDE00$',
    '^[^a]$',
    '^[\\]a]+$',
    '^[a\\-b]+$',
    '\\{',
    '^\\d+$',
    '^\\x61$',
    '\\.edu$',
    '^(a*)*$',
    '^(|a)+b',
    '^(?i:A)$',
    '(?i:A(?-i:B)|[X])',
    '^(?s:.)+$',
    '(?m:^b)',
    '(?i:\\bA)',
    '^(?s-i:a.b)$',
    '(?=.*bar)foo',
    '(?<!x)a',
    '^(.)\\1',
    '^(?<c>.)\\k<c>',
  ])('matches %j like RegExp', (pattern) => {
    const test = compilePattern(pattern)

    expect(VALUES.filter(test)).toEqual(VALUES.filter((value) => new RegExp(pattern, 'u').test(value)))
  })

  it('rejects an invalid pattern', () => {
    expect(() => compilePattern('(')).toThrow(SyntaxError)
  })

  it.each([
    ['.*@.*\\..*\\.edu$', '@.'],
    ['.*@.*@.*x$', '@'],
    ['^([a-z]+\\.?)+@example\\.com$', 'a'],
    ['^(a|a)*b$', 'a'],
    ['^(?:[a-z0-9-]{1,63}\\.?){1,253}$', 'a!'],
    ['^(\\w+\\s?)*[^]{0,10000}!$', 'a'],
    ['(?:[ab]?[ac]?){0,4900}!', 'a'],
    ['^([a-z0-9]{1,100}-?){1,50}$', 'a!'],
  ])('matches %j in linear time', (pattern, part) => {
    const value = part.repeat(512 / part.length)
    const start = performance.now()

    expect(compilePattern(pattern)(value)).toBe(false)
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('gives up on a pattern with too many states and still matches', () => {
    expect(compilePattern('^(?:(?:){5000}){5000}a{1,9000}$')('aa')).toBe(true)
  })
})
