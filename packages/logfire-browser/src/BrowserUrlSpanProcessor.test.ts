import { ROOT_CONTEXT } from '@opentelemetry/api'
import type { ReadableSpan, Span } from '@opentelemetry/sdk-trace-web'
import { describe, expect, it } from 'vite-plus/test'

import { BrowserUrlSpanProcessor } from './BrowserUrlSpanProcessor'

describe('BrowserUrlSpanProcessor', () => {
  it('strips page and request secrets, including attributes added after span start', () => {
    const processor = new BrowserUrlSpanProcessor()
    const span = {
      attributes: { 'http.url': 'https://user:password@example.com/reset?token=secret#credential' },
      events: [],
      links: [],
    } as unknown as Span
    processor.onStart(span, ROOT_CONTEXT)
    expect(span.attributes).toEqual({ 'http.url': 'https://example.com/reset' })
    Object.assign(span.attributes, {
      'url.full': 'https://example.com/callback?code=secret#access_token=secret',
      'http.target': '/callback?code=secret#secret',
      'url.query': 'code=secret',
      'url.fragment': 'secret',
      'http.method': 'GET',
    })
    processor.onEnd(span)
    expect(span.attributes).toEqual({
      'http.url': 'https://example.com/reset',
      'url.full': 'https://example.com/callback',
      'http.target': '/callback',
      'http.method': 'GET',
    })
  })

  it.each([
    ['//user:password@example.com/reset?token=secret', 'https://example.com/reset'],
    ['https://user:password@/reset?token=secret', '[REDACTED]'],
    ['/reset?token=secret#fragment', '/reset'],
    ['reset?token=secret', '/reset'],
    ['"https://user:password@example.com/reset?token=secret"', 'https://example.com/reset'],
    ['"https://user:password@example.com/reset?token=sec', 'https://example.com/reset'],
    ['"https://user:password@example.com/a\\q?token=secret"', 'https://example.com/a/q'],
    ['https://logfire.invalid/reset?secret', 'https://logfire.invalid/reset'],
  ])('sanitizes URL %s', (input, expected) => {
    const span = { attributes: { 'http.url': input }, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes).toEqual({ 'http.url': expected })
  })

  it('applies the policy to a URL that the message repeats', () => {
    const url = 'https://user:pass@shop.example/callback?code=K7Q2#token=T9'
    const attributes = {
      'logfire.msg': `landed on ${url} with code=K7Q2 from /start?code=K7Q2`,
      'logfire.msg_template': 'landed on {url.full} with {url.query} from {http.target}',
      'http.target': '/start?code=K7Q2',
      'url.full': url,
      'url.query': 'code=K7Q2',
    }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes['logfire.msg']).toBe('landed on https://shop.example/callback with [REDACTED] from /start')
  })

  it('keeps a message whose template names no URL attribute', () => {
    const attributes = { 'logfire.msg': 'see https://shop.example/?page=2', 'logfire.msg_template': 'see {link}' }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes['logfire.msg']).toBe('see https://shop.example/?page=2')
  })

  it('applies the policy to URL attributes inside serialized objects', () => {
    const request = { headers: [{ 'http.referrer': 'https://a.example/?q=1' }], link: 'https://a.example/?q=1', 'url.full': '/a?code=K7Q2' }
    const attributes = {
      request: JSON.stringify({ request, 'url.query': 'code=K7Q2' }),
      cut: '{"url.full":"https://a.example/?code=K7',
      cutInEscape: '{"url.full":"https://a.example/\\u00',
      escaped: '{"url.full":"https://a.example/p\\u003fcode=K7',
      other: '{ "id": 1 }',
    }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(JSON.parse(attributes.request)).toEqual({
      request: { headers: [{ 'http.referrer': 'https://a.example/' }], link: 'https://a.example/?q=1', 'url.full': '/a' },
    })
    expect(attributes.cut).toBe('{"url.full":"https://a.example/')
    expect(attributes.cutInEscape).toBe('{"url.full":"[REDACTED]')
    expect(attributes.escaped).toBe('{"url.full":"https://a.example/p')
    expect(attributes.other).toBe('{ "id": 1 }')
  })

  it.each([
    [
      'any .url attribute',
      'Page {page.url}',
      { 'page.url': 'https://h.example/p?ref=z#f' },
      'Page https://h.example/p?ref=z#f',
      'Page https://h.example/p',
    ],
    ['a URL object', 'go {url.full}', { 'url.full': '"myapp://callback?code=K7Q2"' }, 'go myapp://callback?code=K7Q2', 'go [REDACTED]'],
    [
      'a URL object with a backslash',
      'go {url.full}',
      { 'url.full': JSON.stringify('myapp:a\\b?code=K7Q2') },
      'go myapp:a\\b?code=K7Q2',
      'go [REDACTED]',
    ],
    [
      'a quoted string with a backslash',
      'go {url.full}',
      { 'url.full': JSON.stringify('myapp:a\\b?code=K7Q2') },
      `go ${JSON.stringify('myapp:a\\b?code=K7Q2')}`,
      'go "[REDACTED]"',
    ],
    ['a field that names itself', 'go {url.full=}', { 'url.full': '/a?x=1' }, 'go url.full=/a?x=1', 'go url.full=/a'],
    ['another field with a longer name', 'go {url.fuller}', { 'url.full': '/a?x=1', 'url.fuller': '/a?x=1' }, 'go /a?x=1', 'go /a?x=1'],
    ['an empty quoted value', 'go {url.full} now', { 'url.full': '""' }, 'go  now', 'go  now'],
    ['a one-letter query', 'Q {url.query} items in queue', { 'url.query': 'e' }, 'Q e items in queue', 'Q [REDACTED] items in queue'],
    ['a short query', 'Q {url.query}, max=10 x=1', { 'url.query': 'x=1' }, 'Q x=1, max=10 x=1', 'Q [REDACTED], max=10 [REDACTED]'],
    ['a short part of a word', 'Q {url.query} box=1 x=12', { 'url.query': 'x=1' }, 'Q x=1 box=1 x=12', 'Q [REDACTED] box=1 x=12'],
    ['a short query with special characters', 'Q {url.query}', { 'url.query': '?.*' }, 'Q ?.*', 'Q [REDACTED]'],
    ['a shortened value', 'Q {url.query}', { 'url.query': 'a'.repeat(3_000) }, `Q ${'a'.repeat(900)}...`, 'Q {url.query}'],
    [
      'quoted JSON',
      '[fetcher] got {body}',
      {},
      '[fetcher] got {"url.full":"/p?q=1"} status 500',
      '[fetcher] got {"url.full":"/p"} status 500',
    ],
  ])('keeps the rest of a message that repeats %s', (_name, template, values, message, expected) => {
    const attributes = { ...values, 'logfire.msg': message, 'logfire.msg_template': template }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes['logfire.msg']).toBe(expected)
    expect(attributes['logfire.msg_template']).toBe(template)
  })

  it('removes queries from the stacks of failed report evaluators', () => {
    const key = 'logfire.experiment.report_evaluator_failures'
    const stack = 'Error: failed\n    at run (https://shop.example/app.js?invite=K7Q2:3:7)'
    const attributes = {
      [key]: JSON.stringify([{ error_message: 'failed at https://a.example/?q=1', error_stacktrace: stack, name: 'n' }]),
    }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(JSON.parse(attributes[key])).toEqual([
      {
        error_message: 'failed at https://a.example/',
        error_stacktrace: 'Error: failed\n    at run (https://shop.example/app.js:3:7)',
        name: 'n',
      },
    ])
  })

  it('sanitizes resource timing event URLs and referrers', () => {
    const attributes = { 'http.url': 'https://example.com/asset?token=secret', 'http.referrer': 'https://example.com/?secret#fragment' }
    const span = { attributes: {}, events: [{ attributes }, {}], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes).toEqual({ 'http.url': 'https://example.com/asset', 'http.referrer': 'https://example.com/' })
  })

  it('sanitizes every attribute whose key ends in .url, such as the Web Vitals LCP resource', () => {
    const span = {
      attributes: { 'web_vital.lcp.url': 'https://cdn.example.com/avatar.jpg?X-Amz-Signature=secret#frag', 'web_vital.lcp.element': 'img' },
      events: [],
      links: [],
    } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes).toEqual({ 'web_vital.lcp.url': 'https://cdn.example.com/avatar.jpg', 'web_vital.lcp.element': 'img' })
  })

  it('sanitizes late fetch errors and preserves positions only on stack frames', () => {
    const attributes = {
      'http.status_text': 'Failed GET https://user:pass@api.test/x?code=abc:12:34',
      'exception.message': 'at https://api.test/x?code=abc:12:34',
      'exception.cause': '{"message":"https://api.test/?code=abc',
      'exception.stacktrace':
        '    at fn (/app.js?code=abc#frag:1:2)\nrun@data:text/javascript,throw Error("value"):3:4\n    at bundle.js?v=abc:5:6',
    }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes).toEqual({
      'http.status_text': 'Failed GET https://api.test/x',
      'exception.message': 'at https://api.test/x',
      'exception.cause': '[REDACTED]',
      'exception.stacktrace': '    at fn (/app.js:1:2)\nrun@[REDACTED]:3:4\n    at bundle.js:5:6',
    })
  })

  it('keeps path prefixes separate from absolute URLs and colons in queries separate from schemes', () => {
    const attributes = {
      'exception.message': 'Error: /proxy/https://user:pass@cdn.test/app.js',
      'exception.stacktrace': [
        '    at run (proxy/https://user:pass@cdn.test/app.js?code=private:2:3)',
        '    at dist/app.js?time=12:45:2:3',
        'run@../bundle.js#time=12:45:5:6',
      ].join('\n'),
    }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes).toEqual({
      'exception.message': 'Error: /proxy/https://cdn.test/app.js',
      'exception.stacktrace': '    at run (proxy/https://cdn.test/app.js:2:3)\n    at dist/app.js:2:3\nrun@../bundle.js:5:6',
    })
  })

  it('removes queries and fragments from URLs in exception stack traces', () => {
    const stacktrace = [
      'Error: boom',
      '    at load (https://app.example.com/app.js?token=secret:10:5)',
      '    at https://user:pass@app.example.com/vendor.js?q=a)b#frag:3:1',
      'load@https://app.example.com/app.js?token=secret:10:5',
      '    at native (blob:https://app.example.com/0f3c:1:1)',
    ].join('\n')
    const attributes = { 'exception.stacktrace': stacktrace, 'exception.message': 'boom' }
    const span = { attributes: { 'exception.stacktrace': stacktrace }, events: [{ attributes }], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    const expected = [
      'Error: boom',
      '    at load (https://app.example.com/app.js:10:5)',
      '    at https://app.example.com/vendor.js:3:1',
      'load@https://app.example.com/app.js:10:5',
      '    at native (blob:https://app.example.com/0f3c:1:1)',
    ].join('\n')
    expect(span.attributes).toEqual({ 'exception.stacktrace': expected })
    expect(attributes).toEqual({ 'exception.stacktrace': expected, 'exception.message': 'boom' })
  })

  it('keeps only a full line and column pair after a URL in text', () => {
    const span = {
      attributes: {
        'exception.stacktrace':
          'Error: GET https://api.example.com/x?token=abc:123:456 failed\n    at f (https://app.example.com/a.js?v=9:12:34)',
      },
      events: [],
      links: [],
    } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes).toEqual({
      'exception.stacktrace': 'Error: GET https://api.example.com/x failed\n    at f (https://app.example.com/a.js:12:34)',
    })
  })

  it('sanitizes URL attributes on span links', () => {
    const attributes = { 'callback.url': 'https://app.example/reset?access_token=secret#frag', 'link.kind': 'follows' }
    const span = { attributes: {}, events: [], links: [{ attributes }, {}] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes).toEqual({ 'callback.url': 'https://app.example/reset', 'link.kind': 'follows' })
  })

  it('removes list queries from error messages and stack frames', () => {
    const url = "https://a.com/x?filters=['a', 'b']&code=fixture"
    const span = {
      attributes: { 'exception.message': `GET ${url}`, 'exception.stacktrace': `    at run (${url}:2:4)` },
      events: [],
      links: [],
    } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes).toEqual({
      'exception.message': 'GET https://a.com/x',
      'exception.stacktrace': '    at run (https://a.com/x:2:4)',
    })
  })

  it('keeps URL boundaries in quoted and structured error text', () => {
    const span = {
      attributes: { 'exception.message': `GET "/items?q='one two'&code=private" {"a":"/a?x=1","b":"/b?y=2"}` },
      events: [],
      links: [],
    } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes['exception.message']).toBe('GET "/items" {"a":"/a","b":"/b"}')
  })

  it('removes a stack trace query that contains an apostrophe', () => {
    const span = {
      attributes: { 'exception.stacktrace': "Error: GET 'https://api.example.com/x?name=O'Reilly&token=secret' failed" },
      events: [],
      links: [],
    } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes).toEqual({ 'exception.stacktrace': "Error: GET 'https://api.example.com/x' failed" })
  })

  it('leaves repeated path delimiters and incomplete schemes alone', () => {
    const message = '(/'.repeat(32000) + 'data:'.repeat(32000)
    const span = { attributes: { 'exception.message': message }, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes['exception.message']).toBe(message)
  })

  it('handles a long run of closing punctuation in a stack trace in linear time', () => {
    const span = {
      attributes: { 'exception.stacktrace': `Error: https://example.test/?q=${')'.repeat(32_000)}x` },
      events: [],
      links: [],
    } as unknown as ReadableSpan
    const started = performance.now()
    new BrowserUrlSpanProcessor().onEnd(span)

    expect(span.attributes).toEqual({ 'exception.stacktrace': 'Error: https://example.test/' })
    // Generous bound: the unanchored punctuation regex took seconds for this input.
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('does not export non-HTTP URL payloads or unexpected URL attribute types', () => {
    const span = {
      attributes: { 'url.full': 'data:text/plain,secret', 'http.url': ['secret'] },
      events: [],
      links: [],
    } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes).toEqual({ 'url.full': '[REDACTED]' })
  })
})

it('removes queries following quoted path keys and list items', () => {
  const span = {
    attributes: { 'exception.message': "GET '/items('123')?code=fixture' and 'https://a.com/x?filters=a','b','c'&code=fixture'" },
    events: [],
    links: [],
  } as unknown as ReadableSpan
  new BrowserUrlSpanProcessor().onEnd(span)
  expect(span.attributes['exception.message']).toBe("GET '/items('123')' and 'https://a.com/x'")
})

it('keeps the host and path of WebSocket URLs in text and withholds them in URL attributes', () => {
  const url = 'wss://alice:fixture@api.example.test/live'
  const text = (first: string, second: string) => `WebSocket connection to '${first}' failed, then ${second} and news://group/a`
  const span = {
    attributes: { 'url.full': url, 'exception.message': text(url, `https://a.test/x/${url}?ticket=fixture`) },
    events: [],
    links: [],
  } as unknown as ReadableSpan
  new BrowserUrlSpanProcessor().onEnd(span)
  expect(span.attributes).toEqual({
    'url.full': '[REDACTED]',
    'exception.message': text('wss://api.example.test/live', 'https://a.test/x/wss://api.example.test/live'),
  })
})
