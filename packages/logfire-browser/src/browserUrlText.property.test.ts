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
    fc.property(fc.constantFrom('obj?.foo', 'x?: string', 'issue#123', 'a?b:c'), fc.boolean(), (expr, stack) => {
      expect(replaceUrlsInText(expr, () => '[removed]', stack)).toBe(expr)
    })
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

// The coarse rule from earlier releases. It splits quoted queries, but it never treats a
// dot, a bracket or a second separator after ? or # as the end of a URL.
const COARSE_URL = /(^|[\s("'@])((?:[\w.-]*\/|[\w.-]+\.[\w-]+(?=[?#]))[^\s"<>`]*)|https?:\/\/[^\s"<>`]*/giu

function coarseRedact(text: string, policy: RegExp | undefined): string {
  return text.replace(COARSE_URL, (match: string, prefix: string | undefined, relative: string | undefined) => {
    const url = relative ?? match
    return policy === undefined || policy.test(url) ? (prefix ?? '') + (url.split(/[?#]/u, 1)[0] ?? '') : match
  })
}

const queryText = fc
  .array(fc.constantFrom(...Array.from('!$&()*+,;=:@-._~%/?#\'"`<>[]{}|^'), 'a', 'b1', '&code='), { maxLength: 5 })
  .map((parts) => parts.join('') + 'fixture')

it.each([
  ['every URL', undefined, false],
  ['every URL in a stack', undefined, true],
  ['a policy anchored to the start of the URL', /^(?:https:\/\/api\.example\.test|\/\/api\.example\.test|\.\.)?\/?(?:x|page)/u, false],
])('removes at least the query text that the coarse rule removes for %s', (_name, policy, stackTrace) => {
  fc.assert(
    fc.property(
      fc.constantFrom('https://api.example.test/x', '//api.example.test/x', '/x', '../x', 'page.html'),
      fc.constantFrom(['', ''], ['"', '"'], ["'", "'"], ['`', '`'], ['<', '>'], ['(', ')'], ["fetch('", "')"]),
      fc.constantFrom('?', '#'),
      queryText,
      (base, [left, right], separator, tail) => {
        const text = `GET ${left}${base}${separator}${tail}${right} failed`
        fc.pre(!coarseRedact(text, policy).includes('fixture'))
        const output = replaceUrlsInText(
          text,
          (url) => url.split(/[?#]/u, 1)[0] ?? '',
          stackTrace,
          policy === undefined ? undefined : (url) => policy.test(url)
        )
        expect(output).not.toContain('fixture')
      }
    ),
    { numRuns: 5000 }
  )
})

it('removes queries that start with a dot from file names', () => {
  for (const tail of ['?.flag&code=fixture', '?.fixture', '?.flag#code=fixture', '#.fixture']) {
    expect(replaceUrlsInText(`GET callback.html${tail} failed`, (url) => url.split(/[?#]/u, 1)[0] ?? '', false)).toBe(
      'GET callback.html failed'
    )
  }
})

it('recognizes a query on a bare word wherever its first parameter value starts', () => {
  for (const tail of ['?code=fixture', '?flag&code=fixture', '#step,2&code=fixture', '?$filter=fixture']) {
    expect(replaceUrlsInText(`GET items${tail} failed`, (url) => url.split(/[?#]/u, 1)[0] ?? '', false)).toBe('GET items failed')
  }
})

it('leaves URLs with other schemes unchanged when they have no query', () => {
  fc.assert(
    fc.property(
      fc.constantFrom(
        'webpack-internal:///./src/App.js',
        'webpack://app/./src/App.js',
        'app:///main.js',
        'capacitor://localhost/main.js',
        'file:///Users/me/App.js',
        'moz-extension://abcd-12/content.js',
        'chrome-extension://abcd/content.js'
      ),
      fc.constantFrom(['    at f (', ':10:5)'], ['    at ', ':10:5'], ['f@', ':10:5'], ["Failed to load '", "'"], ['see ', '']),
      fc.boolean(),
      (url, [left, right], stackTrace) => {
        const text = left + url + right
        expect(replaceUrlsInText(text, () => '[removed]', stackTrace)).toBe(text)
      }
    )
  )
})

it('scans long quoted lists after a query in linear time', () => {
  const list = (count: number) => `Expected one of ['/a?x=1',${Array.from({ length: count }, (_, i) => `'item${String(i)}'`).join(',')}]`
  const started = performance.now()
  replaceUrlsInText(list(20_000), () => '/a', false)
  expect(performance.now() - started).toBeLessThan(1000)
})

it('keeps short lines with many adjacent URLs that no policy selects', () => {
  const text = 'Failed to load ' + Array.from({ length: 60 }, (_, i) => `https://cdn.test/${String(i)}.png?v=1`).join(',')
  expect(
    replaceUrlsInText(
      text,
      () => '[removed]',
      false,
      (url) => url.startsWith('https://api.')
    )
  ).toBe(text)
})

it('removes a data URL embedded in a relative path', () => {
  expect(replaceUrlsInText('`x/b|data:text/plain,fixture#tail', (url) => (url.startsWith('data:') ? 'data:' : url), false)).toBe(
    '`x/b|data:'
  )
})

it('starts the query at a separator inside a quoted path key', () => {
  expect(replaceUrlsInText("['a/x='?/b/fixture','next']", (url) => url.split(/[?#]/u, 1)[0] ?? '', false)).toBe("['a/x='']")
  expect(replaceUrlsInText("GET '/items(id='a#b')?code=fixture' failed", (url) => url.split(/[?#]/u, 1)[0] ?? '', false)).toBe(
    "GET '/items(id='a' failed"
  )
})

it('ends an angle-bracketed URL where another tag follows', () => {
  expect(replaceUrlsInText('See <https://api.test/x?a=1><done> text', (url) => url.split(/[?#]/u, 1)[0] ?? '', false)).toBe(
    'See <https://api.test/x><done> text'
  )
})

it('matches a policy for one exact URL wherever the coarse rule finds that URL', () => {
  const target = 'https://private.test/a?code=fixture'
  const policy = /^https:\/\/private\.test\/a\?code=fixture$/u
  const filler = fc
    .array(
      fc.constantFrom(' ', ' ', 'one', '"', "'", '`', '<', '>', '(', ')', ',', '=', '&', '[', ']', '/b?x=', 'https://public.test/?filter='),
      {
        maxLength: 6,
      }
    )
    .map((parts) => parts.join(''))
  fc.assert(
    fc.property(filler, filler, (before, after) => {
      const text = before + target + after
      fc.pre(!coarseRedact(text, policy).includes('fixture'))
      expect(
        replaceUrlsInText(
          text,
          (url) => url.split(/[?#]/u, 1)[0] ?? '',
          false,
          (url) => policy.test(url)
        )
      ).not.toContain('fixture')
    }),
    { numRuns: 5000, examples: [['https://public.test/?filter="one ', '"']] }
  )
})
