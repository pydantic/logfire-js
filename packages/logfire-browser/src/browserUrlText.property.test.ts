import * as fc from 'fast-check'
import { expect, it } from 'vite-plus/test'

import { replaceUrlsInText } from '../../../shared/browserUrlText'

const path = fc.constantFrom('/items', '../items', 'checkout', 'a+b', 'https://app.test/items')
const wrapper = fc.constantFrom(['', ''], ['"', '"'], ["'", "'"], ['<', '>'], ['fetch("', '")'], ["fetch('", "')"], ['`', '`'])
const atom = fc.constantFrom('a', 'one two', 'a,b', 'a:b', 'a=b', 'x&y')
const quoted = fc.tuple(fc.constantFrom("'", '"', '`'), atom).map(([quote, word]) => quote + word + quote)
const value = fc.oneof(
  quoted,
  fc.array(quoted, { minLength: 1, maxLength: 6 }).map((words) => '[' + words.join(', ') + ']'),
  fc.constantFrom("O'Reilly", "'O'Reilly Jones'", "a',b", "a'!b", 'a"b', '<one two>')
)
const query = fc.tuple(fc.constantFrom('?', '#'), value).map(([separator, item]) => separator + 'filters=' + item + '&code=private')

it('passes complete URL tokens to anchored policies and keeps their wrappers', () => {
  fc.assert(
    fc.property(path, wrapper, query, (base, [left, right], tail) => {
      const url = base + tail
      const text = `GET ${left}${url}${right} failed`
      expect(
        replaceUrlsInText(
          text,
          () => base,
          false,
          (candidate) => candidate === url
        )
      ).toBe(`GET ${left}${base}${right} failed`)
      expect(
        replaceUrlsInText(
          text,
          () => base,
          false,
          () => false
        )
      ).toBe(text)
    }),
    { numRuns: 500 }
  )
})

it('keeps frame locations outside queries and applies each policy independently', () => {
  fc.assert(
    fc.property(path, query, fc.integer({ min: 1, max: 9999 }), (base, tail, line) => {
      const url = base + tail
      const stack = `Error: /public?ok=yes\n    at load (${url}:${String(line)}:5)`
      expect(
        replaceUrlsInText(
          stack,
          () => base,
          true,
          (candidate) => candidate === url
        )
      ).toBe(`Error: /public?ok=yes\n    at load (${base}:${String(line)}:5)`)
    }),
    { numRuns: 500 }
  )
})

it('matches only the requested URL after an excluded URL, with or without a query', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('/public?x=', '/public?x=""', '/public?x=[]', '/public?x=one', '/public#x=', '/public?x=[bad', '/public?x="bad'),
      fc.oneof(wrapper, fc.constant(["fetch('", "', {})"])),
      fc.constantFrom('https://john:fixture@private.test/path', '//john:fixture@private.test/path'),
      fc.constantFrom('', '?code=fixture', '#code=fixture'),
      (first, [left, right], base, tail) => {
        const prefix = 'GET ' + first + ' then ' + left
        const url = base + tail
        expect(
          replaceUrlsInText(
            prefix + url + right,
            () => '[removed]',
            false,
            (candidate) => candidate === url
          )
        ).toBe(prefix + '[removed]' + right)
      }
    ),
    { numRuns: 500 }
  )
})

it('recognizes adjacent URLs independently of their enclosing syntax', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('/public', 'https://public.test/a', 'data:text/plain,hello world'),
      fc.constantFrom("','", '","', ',', '=', '(', ' '),
      fc.constantFrom('/private?code=fixture', '//user:fixture@test.dev/path'),
      (first, sep, url) => {
        const prefix = first + sep
        expect(
          replaceUrlsInText(
            prefix + url,
            () => '[removed]',
            false,
            (candidate) => candidate === url
          )
        ).toBe(prefix + '[removed]')
      }
    ),
    { numRuns: 500 }
  )
})

it('preserves syntax and prose', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('obj?.foo', 'obj.data?.foo', 'x?: string', 'issue#123', 'a?b:c', 'obj?.data?.records[0]'),
      fc.boolean(),
      (expr, stack) => {
        expect(replaceUrlsInText(expr, () => '[removed]', stack)).toBe(expr)
      }
    )
  )
})

it('retains the query boundary across any number of quoted values and parenthesized keys', () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom('a', '1', 'b', 'x y', "O'Reilly"), { minLength: 1, maxLength: 20 }),
      fc.constantFrom(',', ', '),
      (values, separator) => {
        const tail = "a'," + values.map((word) => "'" + word + "'").join(separator) + '&code=fixture'
        for (const url of [
          "/items('123')?code=fixture",
          "/items(ID='123')?code=fixture",
          "/items(category='foo',id='123')?code=fixture",
          "/items('O''Reilly')?code=fixture",
          '/items?filters=' + tail,
        ]) {
          const input = "GET '" + url + "'"
          expect(
            replaceUrlsInText(
              input,
              () => '/items',
              false,
              (candidate) => candidate === url
            )
          ).toBe("GET '/items'")
        }
      }
    ),
    { numRuns: 500 }
  )
})

it('keeps apostrophes in URL credentials inside the candidate passed to the policy', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('https://', 'http://', '//'),
      fc.array(fc.constantFrom("'", '!', ':', ',', '=', 'a', '-'), { maxLength: 20 }),
      (prefix, suffix) => {
        const url = prefix + "alice:fixture'" + suffix.join('') + '@api.example.test/x'
        expect(replaceUrlsInText("GET '" + url + "' failed", (candidate) => (candidate === url ? '[removed]' : candidate), false)).toBe(
          "GET '[removed]' failed"
        )
      }
    ),
    { numRuns: 300 }
  )
})

it('includes punctuation after a path apostrophe when applying an anchored URL policy', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('https://api.example.test', '//api.example.test', ''),
      fc.constantFrom(...Array.from('!$&()*+,;=:@-._~%/')),
      fc.constantFrom('?code=fixture', '#fixture'),
      (origin, punctuation, tail) => {
        const url = origin + "/x'" + punctuation + 'b' + tail
        expect(
          replaceUrlsInText(
            "GET '" + url + "' failed",
            () => '[removed]',
            false,
            (candidate) => candidate === url
          )
        ).toBe("GET '[removed]' failed")
      }
    ),
    { numRuns: 300 }
  )
})

it('matches complete absolute and relative URLs across path separators and quoted query punctuation', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('https://api.example.test', '//api.example.test', ''),
      fc.constantFrom(',', '=', '('),
      fc.constantFrom(...Array.from('!$&()*+,;=:@-._~%/')),
      (origin, separator, punctuation) => {
        const url = origin + '/a' + separator + "/b?filter=a'" + punctuation + 'b&code=fixture'
        expect(
          replaceUrlsInText(
            "GET '" + url + "' failed",
            () => '[removed]',
            false,
            (candidate) => candidate === url
          )
        ).toBe("GET '[removed]' failed")
      }
    ),
    { numRuns: 300 }
  )
})
