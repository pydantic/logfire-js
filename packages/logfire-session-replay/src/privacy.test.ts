import { describe, expect, it } from 'vite-plus/test'

import {
  cleanStylesheetUrl,
  cutText,
  isElementIdReference,
  matchesUrlPatterns,
  mayReferenceCssUrl,
  redactPageReference,
  redactSrcset,
  redactUrl,
  redactUrlsInText,
  truncateText,
} from './privacy'

const baseUrl = 'https://app.example.test/current/page'

describe('redactUrl', () => {
  it('leaves URLs unchanged when no pattern matches', () => {
    expect(redactUrl('/orders?token=secret#details', [], baseUrl)).toBe('/orders?token=secret#details')
    expect(redactUrl('/orders?token=secret#details', [/other/u], baseUrl)).toBe('/orders?token=secret#details')
  })

  it('strips query strings and fragments from absolute and relative URLs', () => {
    expect(redactUrl('https://api.example.test/orders?token=secret#details', [/.+/u], baseUrl)).toBe('https://api.example.test/orders')
    expect(redactUrl('/orders?token=secret#details', [/.+/u], baseUrl)).toBe('https://app.example.test/orders')
  })

  it('keeps only the scheme of malformed URLs, whose host cannot be told from userinfo or a number', () => {
    const urls = ['https://[invalid]?token=secret#details', 'https://alice:demo', 'tel://+1 555 0100', 'sms://alice 0100', '//alice:demo']
    expect(urls.map((url) => redactUrl(url, [/.+/u], baseUrl))).toEqual(['https:', 'https:', 'tel:', 'sms:', '[REDACTED]'])
  })

  it('applies the length limit without patterns', () => {
    const long = `https://e.test/${'a'.repeat(5_000)}`
    expect(redactUrl(long, [], baseUrl)).toBe('https:')
    expect(redactUrl('https://e.test/a?b=1#c', [], baseUrl)).toBe('https://e.test/a?b=1#c')
    const embedded = `data:text/plain,${'a'.repeat(5_000)}`
    expect(redactUrl(embedded, [], baseUrl)).toBe(embedded)
  })

  it('limits the length of a path that only looks like a data URL', () => {
    expect(cleanStylesheetUrl(`\u00a0data:${'a'.repeat(5_000)}`, [/.+/u], baseUrl, undefined)).toBe('[REDACTED]')
  })

  it('redacts a URL that a pattern is unable to check', () => {
    const unusable = { flags: 'u', source: '(' } as RegExp
    expect(redactUrl('data:text/plain,a', [unusable], baseUrl)).toBe('data:')
  })

  it('records only the scheme of a URL that is too long to parse for every link', () => {
    const long = 'a'.repeat(5_000)
    expect(redactUrl(`https://app.example.test/${long}`, [/.+/u], baseUrl)).toBe('https:')
    expect(redactUrl(`/${long}`, [/.+/u], baseUrl)).toBe('[REDACTED]')
    expect(redactUrl(`https://app.example.test/${long}`, [], baseUrl, (url) => url)).toBe('https:')
    expect(redactUrl(`data:image/png;base64,${long}`, [/secret/u], baseUrl)).toBe(`data:image/png;base64,${long}`)
  })

  it('drops malformed authorities that could contain credentials', () => {
    expect(redactUrl('https://alice:demo@[invalid]/x?code=private', [/.+/u], baseUrl)).toBe('[REDACTED]')
  })

  it('keeps only the scheme of opaque and blob URLs', () => {
    expect(redactUrl('mailto:jane@example.test?subject=hi', [/.+/u], baseUrl)).toBe('mailto:')
    expect(redactUrl('tel:+15550100', [/.+/u], baseUrl)).toBe('tel:')
    expect(redactUrl('data:image/png;base64,AAAA', [/.+/u], baseUrl)).toBe('data:')
    expect(redactUrl('blob:https://app.example.test/0f6e3c1a', [/.+/u], baseUrl)).toBe('blob:')
  })

  it('applies a transform after the built-in redaction', () => {
    const transform = (url: string) => url.replace(/\/reset\/[^/?#]+/u, '/reset/:token')

    expect(redactUrl('/reset/abc123?next=/home', [/.+/u], baseUrl, transform)).toBe('https://app.example.test/reset/:token')
    expect(redactUrl('/reset/abc123?next=/home', [], baseUrl, transform)).toBe('/reset/:token?next=/home')
  })

  it('keeps the built-in redaction when a transform throws or returns a non-string', () => {
    const throwing = () => {
      throw new Error('transform failed')
    }
    const nonString = (() => undefined) as unknown as (url: string) => string

    expect(redactUrl('/reset/abc123?token=secret', [/.+/u], baseUrl, throwing)).toBe('https://app.example.test/reset/abc123')
    expect(redactUrl('/reset/abc123?token=secret', [/.+/u], baseUrl, nonString)).toBe('https://app.example.test/reset/abc123')
  })

  it('does not mutate global or sticky pattern state across repeated matches', () => {
    const global = /token=/gu
    const sticky = /https:/uy
    global.lastIndex = 3
    sticky.lastIndex = 2

    expect(redactUrl('https://example.test/?token=one#first', [global], baseUrl)).toBe('https://example.test/')
    expect(redactUrl('https://example.test/?token=two#second', [global], baseUrl)).toBe('https://example.test/')
    expect(matchesUrlPatterns('https://example.test/?token=three', [sticky])).toBe(true)
    expect(global.lastIndex).toBe(3)
    expect(sticky.lastIndex).toBe(2)
  })
})

describe('isElementIdReference', () => {
  it('accepts plain element ids and a bare fragment', () => {
    expect(['#icon-home', '#icon_home', '#icon:home', '#sprite.close', '#'].map(isElementIdReference)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ])
  })

  it('rejects values that are not fragment-only or that look like hash routes or parameters', () => {
    const values = [
      'icon',
      '/sprite.svg#icon',
      'https://app.example.test/#icon',
      '#/reset-password/abc123',
      '#!/orders',
      '#/orders?token=secret',
      '#access_token=secret&state=1',
      '#jane%40example.test',
      '#icon home',
      '##icon',
    ]
    expect(values.map(isElementIdReference)).toEqual(values.map(() => false))
  })
})

describe('redactPageReference', () => {
  const pageUrl = 'https://app.example.test/current/page?tab=1#top'
  const page = 'https://app.example.test/current/page'
  const reference = (url: string, transformUrl?: (url: string) => string) =>
    redactPageReference(url, [/.+/u], pageUrl, transformUrl, (id) => id !== 'missing')

  it('keeps the element id of a link into the page, whatever its query is', () => {
    expect(reference(`${page}?tab=1#section-2`)).toBe(`${page}#section-2`)
    expect(reference(`${page}?tab=2#section-2`)).toBe(`${page}#section-2`)
    expect(reference('#section-2')).toBe('#section-2')
  })

  it('compares addresses as transformUrl records them', () => {
    const transform = (url: string) => url.replace(/\/current\/\w+/u, '/current/:id')
    expect(reference('https://app.example.test/current/other#section-2', transform)).toBe('https://app.example.test/current/:id#section-2')
  })

  it('returns nothing for other documents, route-like fragments, unknown elements, and no fragment', () => {
    const values = [
      'https://app.example.test/other#section-2',
      'https://other.example.test/current/page?tab=1#section-2',
      `${page}?tab=1#/reset?token=secret`,
      `${page}?tab=1#access_token=secret`,
      `${page}?tab=1#missing`,
      '#missing',
      `${page}?tab=1`,
      `${page}?${'a'.repeat(5_000)}#section-2`,
      'https://[invalid]#section',
    ]
    expect(values.map((value) => reference(value))).toEqual(values.map(() => undefined))
  })
})

describe('redactUrlsInText', () => {
  it.each([
    ['target=/orders?q="one"&other=two', 'target=https://app.example.test/orders'],
    ['GET checkout?code=<one>&other=two', 'GET https://app.example.test/current/checkout'],
    ['GET checkout?code="one two"&next=three failed', 'GET https://app.example.test/current/checkout failed'],
    ["GET /items?q='one two'&code=private", 'GET https://app.example.test/items'],
    ["GET /x?q='O'Reilly Jones'&code=private", 'GET https://app.example.test/x'],
    [String.raw`GET /x?q="one\" two"&code=private`, 'GET https://app.example.test/x'],
    ['GET a+b?code=private', 'GET https://app.example.test/current/a+b'],
    ['GET ?filters[id]=private', 'GET https://app.example.test/current/page'],
    ['GET #code=private', 'GET https://app.example.test/current/page'],
    [JSON.stringify({ url: '/foo?q="abc def"&code=private' }), JSON.stringify({ url: 'https://app.example.test/foo' })],
    ['GET ?code=one', 'GET https://app.example.test/current/page'],
    ['GET ../orders?q=`one`#two', 'GET https://app.example.test/orders'],
    ['GET https://example.test/x?q=a"b&next=c failed', 'GET https://example.test/x failed'],
  ])('removes split queries and relative references from %s', (text, expected) => {
    expect(redactUrlsInText(text, [/.+/u], baseUrl)).toBe(expected)
    expect(redactUrlsInText(text, [/^https:\/\/other/u], baseUrl)).toBe(text)
    expect(redactUrlsInText(text, [], baseUrl)).toBe(text)
  })

  it.each(["['a','b']", "['a', 'b']", '["a", "b"]', "a',b", "O'Reilly"])('keeps the whole query when scanning %s', (list) => {
    const url = `https://a.com/x?filters=${list}&code=fixture`
    expect(redactUrlsInText(`GET ${url} failed`, [/.+/u], baseUrl)).toBe('GET https://a.com/x failed')
    expect(redactUrlsInText(url, [], baseUrl)).toBe(url)
  })

  it('does not pass surrounding punctuation to the URL policy', () => {
    const policy = [/^https:\/\/a\.com\/x\?code=\w+$/u]
    for (const quote of ['"', "'", '`']) {
      const wrapped = `fetch(${quote}https://a.com/x?code=fixture${quote})`
      expect(redactUrlsInText(wrapped, policy, baseUrl)).toBe(`fetch(${quote}https://a.com/x${quote})`)
    }
  })

  it('tests quoted URLs separately against anchored patterns', () => {
    const text = 'GET "https://a.com/x?code=fixture" and <https://a.com/x?code=fixture>'
    expect(redactUrlsInText(text, [/^https:\/\/a\.com\/x\?code=\w+$/u], baseUrl)).toBe('GET "https://a.com/x" and <https://a.com/x>')
    const json = JSON.stringify({ url: '/public?x=', more: '/private?code=fixture' })
    expect(redactUrlsInText(json, [/^\/private/u], baseUrl)).toBe(
      JSON.stringify({ url: '/public?x=', more: 'https://app.example.test/private' })
    )
  })

  it('protects inline script payloads and relative frame URLs while respecting capture settings', () => {
    const stack = '    at data:text/javascript,throw Error("value"):1:2\nfn@/app.js?code=private#part:3:4'
    expect(redactUrlsInText(stack, [/.+/u], baseUrl, { stackTrace: true })).toBe('    at data::1:2\nfn@https://app.example.test/app.js:3:4')
    expect(redactUrlsInText(stack, [], baseUrl, { stackTrace: true })).toBe(stack)
  })

  it('redacts absolute URLs after a path prefix even when only the absolute URL matches', () => {
    const stack = 'Error: /proxy/https://user:pass@cdn.test/app.js\n    at run (proxy/https://user:pass@cdn.test/app.js?code=private:2:3)'
    expect(redactUrlsInText(stack, [/^https:/u], baseUrl, { stackTrace: true })).toBe(
      'Error: /proxy/https://cdn.test/app.js\n    at run (proxy/https://cdn.test/app.js:2:3)'
    )
  })

  it('drops credentials when a scheme-like host splits the URL inside its authority', () => {
    const url = 'https://alice:demo@https://api.test/x?code=private#part'
    const clean = '[REDACTED]https://api.test/x'
    expect(redactUrlsInText(`Failed ${url}`, [/.+/u], baseUrl)).toBe(`Failed ${clean}`)
    expect(redactUrlsInText(`    at run (${url}:2:3)`, [/.+/u], baseUrl, { stackTrace: true })).toBe(`    at run (${clean}:2:3)`)
    expect(redactUrlsInText(url, [], baseUrl)).toBe(url)
  })

  it('applies a matching gateway policy to the embedded URL in messages and stack frames', () => {
    const gateway = 'https://gateway.example/proxy/'
    const url = `${gateway}https://user:pass@api.partner.test/v1?code=private#part`
    const clean = `${gateway}https://api.partner.test/v1`
    const gatewayOnly = [/^https:\/\/gateway\.example\//u]

    expect(redactUrlsInText(`Failed ${url}`, gatewayOnly, baseUrl)).toBe(`Failed ${clean}`)
    expect(redactUrlsInText(`    at run (${url}:2:3)`, gatewayOnly, baseUrl, { stackTrace: true })).toBe(`    at run (${clean}:2:3)`)
    expect(redactUrlsInText(url, [/^https:\/\/gateway\.example\/proxy\/https:/u], baseUrl)).toBe(clean)
    expect(redactUrlsInText(url, [/^https:\/\/other\.example\//u], baseUrl)).toBe(url)
  })

  it('redacts matching URLs inside stack frames and keeps line and column numbers', () => {
    const stack = [
      'Error: boom',
      '    at load (https://app.example.test/app.js?token=secret:10:5)',
      'load@https://app.example.test/app.js?token=secret#frag:10:5',
      '    at https://cdn.example.test/lib.js?q=a)b:3:1',
    ].join('\n')

    expect(redactUrlsInText(stack, [/.+/u], baseUrl, { stackTrace: true })).toBe(
      [
        'Error: boom',
        '    at load (https://app.example.test/app.js:10:5)',
        'load@https://app.example.test/app.js:10:5',
        '    at https://cdn.example.test/lib.js:3:1',
      ].join('\n')
    )
  })

  it('does not restore digits that end a query value', () => {
    expect(redactUrlsInText('fetch https://api.example.test/x?token=abc:123456 failed', [/.+/u], baseUrl)).toBe(
      'fetch https://api.example.test/x failed'
    )
    expect(redactUrlsInText('fetch https://api.example.test/x?token=abc:123:456 failed', [/.+/u], baseUrl)).toBe(
      'fetch https://api.example.test/x failed'
    )
    expect(
      redactUrlsInText('    at f (https://api.example.test/x.js?token=abc:123:456:10:5)', [/.+/u], baseUrl, { stackTrace: true })
    ).toBe('    at f (https://api.example.test/x.js:10:5)')
    expect(redactUrlsInText('at https://api.example.test/x?secret=123:456', [/.+/u], baseUrl)).toBe('at https://api.example.test/x')
    expect(redactUrlsInText('user@https://api.example.test/x?secret=123:456', [/.+/u], baseUrl)).toBe('user@https://api.example.test/x')
  })

  it('removes a query that contains an apostrophe and keeps quotes around a URL', () => {
    expect(redactUrlsInText("GET https://api.example.test/x?name=O'Reilly&token=secret failed", [/.+/u], baseUrl)).toBe(
      'GET https://api.example.test/x failed'
    )
    expect(redactUrlsInText("see 'https://api.example.test/x?token=secret' (or https://api.example.test/y?k=1)", [/.+/u], baseUrl)).toBe(
      "see 'https://api.example.test/x' (or https://api.example.test/y)"
    )
  })

  it('handles a long run of closing punctuation in linear time', () => {
    const text = `https://example.test/?q=${')'.repeat(32_000)}x`
    const started = performance.now()

    expect(redactUrlsInText(text, [/.+/u], baseUrl)).toBe('https://example.test/')
    // Generous bound: the unanchored punctuation regex took seconds for this input.
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('tests each URL embedded in a match against the patterns', () => {
    const privateOnly = [/^https:\/\/private\./u]

    expect(
      redactUrlsInText('go https://public.example.test/login?next=https://private.example.test/x?token=secret', privateOnly, baseUrl)
    ).toBe('go https://public.example.test/login')
    expect(redactUrlsInText('go https://public.example.test/login?next=/home', privateOnly, baseUrl)).toBe(
      'go https://public.example.test/login?next=/home'
    )
  })

  it('redacts many URLs on one line in linear time', () => {
    const line = Array.from({ length: 10_000 }, (_, index) => `https://x.example.test/${index.toString()}?t=1`).join(' ')
    const started = performance.now()
    const redacted = redactUrlsInText(line, [/.+/u], baseUrl)

    expect(redacted).toBe(Array.from({ length: 10_000 }, (_, index) => `https://x.example.test/${index.toString()}`).join(' '))
    // Generous bound: the quadratic scan took seconds for this input.
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('only redacts URLs that match a pattern', () => {
    const text = 'at https://app.example.test/a.js?t=1:1:1 and https://cdn.example.test/b.js?t=2:2:2'

    expect(redactUrlsInText(text, [/cdn\./u], baseUrl, { stackTrace: true })).toBe(
      'at https://app.example.test/a.js?t=1:1:1 and https://cdn.example.test/b.js:2:2'
    )
    expect(redactUrlsInText(text, [], baseUrl)).toBe(text)
  })
})

describe('redactSrcset', () => {
  const redact = (url: string) => redactUrl(url, [/.+/u], baseUrl)

  it('redacts each candidate URL and keeps descriptors and separators', () => {
    expect(redactSrcset('/a.png?t=1 1x, /b.png?t=2 2x', redact)).toBe(
      'https://app.example.test/a.png 1x, https://app.example.test/b.png 2x'
    )
    expect(redactSrcset('/a.png?t=1 480w,/b.png?t=2 800w', redact)).toBe(
      'https://app.example.test/a.png 480w,https://app.example.test/b.png 800w'
    )
  })

  it('ends a candidate at trailing commas of a URL without descriptors', () => {
    expect(redactSrcset('/a.png?t=1, /b.png?t=2', redact)).toBe('https://app.example.test/a.png, https://app.example.test/b.png')
  })

  it('keeps a comma inside a URL as part of that URL', () => {
    expect(redactSrcset('data:image/png;base64,AAAA 1x', redact)).toBe('data: 1x')
  })
})

describe('mayReferenceCssUrl', () => {
  it.each([
    'background: url("/bg.png?t=1")',
    'background: URL(/bg.png)',
    'mask: -webkit-image-set("/a.png" 1x)',
    'background-image: image-set("/a.png" 1x)',
    "font: src('/font.woff2')",
    'background: u\\72l(/image?token=secret)',
    '--avatar-url: none',
  ])('detects a possible URL reference in %s', (value) => {
    expect(mayReferenceCssUrl(value)).toBe(true)
  })

  it('leaves styles without URL tokens alone', () => {
    expect(mayReferenceCssUrl('color: red; display: block')).toBe(false)
  })
})

describe('truncateText', () => {
  it('keeps text within the limit', () => {
    expect(truncateText('short', 10)).toBe('short')
    expect(cutText('short', 10)).toEqual(['short', 0])
  })

  it('cuts longer text and reports the dropped length', () => {
    expect(truncateText('abcdefghij', 4)).toBe('abcd...(+6 chars)')
  })

  it('does not split a surrogate pair', () => {
    expect(cutText('abc\u{1F600}def', 4)).toEqual(['abc', 5])
  })
})

it('only withholds an ambiguous tail for a URL selected by the policy', () => {
  const text = 'GET /public?code= fixture then /private?code=fixture'
  expect(redactUrlsInText(text, [/.+/u], baseUrl)).toBe('GET https://app.example.test/public')
  expect(redactUrlsInText(text, [/^\/private/u], baseUrl)).toBe('GET /public?code= fixture then https://app.example.test/private')
})

it('reconsiders quoted candidates inside excluded URL tokens', () => {
  expect(redactUrlsInText('GET /public?x=abc,"/private?code=fixture"', [/^\/private/u], baseUrl)).toBe(
    'GET /public?x=abc,"https://app.example.test/private"'
  )
})

it('starts each line independently after discarding an ambiguous query tail', () => {
  const text = 'GET /public?code= fixture\nGET /private?code=fixture'
  expect(redactUrlsInText(text, [/.+/u], baseUrl)).toBe('GET https://app.example.test/public\nGET https://app.example.test/private')
})

it('bounds repeated scans of overlapping malformed queries', () => {
  const text = ' /public?x=['.repeat(5000) + ' then /private?code=fixture'
  expect(redactUrlsInText(text, [/^\/private/u], baseUrl)).toBe('[REDACTED]')
})

it('separates adjacent authorities, excluded data URLs and quoted paths', () => {
  for (const prefix of ["fetch('/public','", "fetch('https://public.test/a','", 'GET /a/b,', 'data:text/plain,foo bar ']) {
    expect(redactUrlsInText(prefix + '/private?code=fixture', [/^\/private/u], baseUrl)).toBe(prefix + 'https://app.example.test/private')
  }
  for (const prefix of ["fetch('/public','", 'foo/bar=', 'GET /a/b,']) {
    expect(redactUrlsInText(prefix + '//user:fixture@private.test/path', [/.+/u], baseUrl)).toBe(prefix + 'https://private.test/path')
  }
  const data = 'Error: data:text/plain,hello world '
  expect(redactUrlsInText(data + 'https://api.test/x?code=fixture', [/^https:\/\/api\.test/u], baseUrl)).toBe(data + 'https://api.test/x')
})

it.each([
  'fetch("/items?q=fixture",{method:"POST"})',
  'href="/items?q=fixture">click</a>',
  'Error: [{"url":"/items?q=fixture"},{"url":"/other?k=2"}]',
])('recognizes the structural boundary in %s', (text) => {
  expect(redactUrlsInText(text, [/^\/items\?q=\w+$/u], baseUrl)).toBe(text.replace('/items?q=fixture', 'https://app.example.test/items'))
})

it.each([
  `GET 'https://api.test/x?q=foo', 'bar'&token=fixture' failed`,
  'GET "https://api.test/x?filters=a","b"&token=fixture"',
  'Error: ' + JSON.stringify({ url: '/x?q=["a] b"]&code=fixture' }),
])('withholds the entire list in %s', (text) => {
  expect(redactUrlsInText(text, [/.+/u], baseUrl)).not.toContain('fixture')
})

it('separates adjacent URL arguments from parenthesized path keys', () => {
  const text = "fetch('https://public.test/a(','//user:fixture@private.dev/path')"
  expect(redactUrlsInText(text, [/.+/u], baseUrl)).toBe("fetch('https://public.test/a(','https://private.dev/path')")
})

it('processes long lists of quoted URLs within the scan budget', () => {
  const start = performance.now()
  const spaced = Array<string>(10000).fill("'/items?q=1'").join(', ')
  expect(redactUrlsInText(spaced, [/.+/u], baseUrl)).toBe(Array<string>(10000).fill("'https://app.example.test/items'").join(', '))
  // Without a space, the next item could also be part of a quoted list in the first query.
  const packed = Array<string>(10000).fill("'/items?q=1'").join(',')
  expect(redactUrlsInText(packed, [/.+/u], baseUrl)).toBe("'https://app.example.test/items'")
  expect(performance.now() - start).toBeLessThan(1000)
})

it('keeps the scheme of WebSocket URLs', () => {
  expect(redactUrlsInText("WebSocket connection to 'wss://api.example.test/live?ticket=fixture' failed", [/.+/u], baseUrl)).toBe(
    "WebSocket connection to 'wss://api.example.test/live' failed"
  )
})

it('removes every item of a quoted list inside a query', () => {
  expect(redactUrlsInText("GET '/items?ids='a','b','fixture'' failed", [/.+/u], baseUrl)).toBe(
    "GET 'https://app.example.test/items' failed"
  )
})

it('keeps path punctuation after an apostrophe while removing the query', () => {
  const text = "GET 'https://api.example.test/x'!b?code=fixture' failed"
  expect(redactUrlsInText(text, [/.+/u], baseUrl)).toBe("GET 'https://api.example.test/x'!b' failed")
})

it('keeps punctuation inside quoted query values until the closing wrapper', () => {
  const text = "GET 'https://api.example.test/x?filter=a':b&code=fixture' failed"
  expect(redactUrlsInText(text, [/.+/u], baseUrl)).toBe("GET 'https://api.example.test/x' failed")
})

it.each([',', '=', '('])('applies the origin policy across %s before a slash', (separator) => {
  const path = 'https://api.example.test/a' + separator + '/b'
  expect(redactUrlsInText('GET ' + path + '?code=fixture failed', [/^https:\/\/api\.example\.test\//u], baseUrl)).toBe(
    'GET ' + path + ' failed'
  )
})

it.each([',', '=', '('])('retains the relative policy prefix before %s and a slash', (separator) => {
  const path = '/api/redirect' + separator + '/private'
  expect(redactUrlsInText(path + '?token=fixture', [/^\/api\//u], baseUrl)).toBe('https://app.example.test' + path)
})

it('removes dot-prefixed queries on relative filenames', () => {
  expect(redactUrlsInText('GET callback.html?.flag&code=fixture failed', [/.+/u], baseUrl)).toBe(
    'GET https://app.example.test/current/callback.html failed'
  )
})
