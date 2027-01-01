import { ROOT_CONTEXT } from '@opentelemetry/api'
import type { ReadableSpan, Span } from '@opentelemetry/sdk-trace-web'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { BrowserUrlSpanProcessor } from './BrowserUrlSpanProcessor'

afterEach(() => {
  vi.restoreAllMocks()
})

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
    ['"https://user:password@example.com/reset?token=sec', '[REDACTED]'],
    ['["https://user:password@example.com/reset?token=secret"]', '[REDACTED]'],
    ['[null,"https://user:password@example.com/reset"]', '[REDACTED]'],
    ['[REDACTED]', '[REDACTED]'],
    ['https://logfire.invalid/reset?secret', 'https://logfire.invalid/reset'],
  ])('sanitizes URL %s', (input, expected) => {
    const span = { attributes: { 'http.url': input }, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(span.attributes).toEqual({ 'http.url': expected })
  })

  it('applies the policy to .url attributes whose names start like the message', () => {
    const url = 'https://a.example/a?code=K7Q2'
    const attributes = { 'logfire.msg.url': url, 'logfire.msg_template.url': url }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes).toEqual({ 'logfire.msg.url': 'https://a.example/a', 'logfire.msg_template.url': 'https://a.example/a' })
  })

  it('applies the policy to URL attributes inside serialized objects', () => {
    const request = { headers: [{ 'http.referrer': 'https://a.example/?q=1' }], link: 'https://a.example/?q=1', 'url.full': '/a?code=K7Q2' }
    const attributes = {
      request: JSON.stringify({ request, 'url.query': 'code=K7Q2' }),
      cut: '{"url.full":"https://a.example/?code=K7',
      cutBeforeUrl: ' {"id":1,"name":"a',
      other: '{ "id": 1 }',
      duplicate: '{"url.full":"/a?code=K7Q2","url.full":"/a"}',
      unchanged: '{ "id": 12345678901234567890, "url.full": "/a" }',
      'logfire.json_schema': '{"properties":{"url.full":{"type":"string"}}}',
    }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(JSON.parse(attributes.request)).toEqual({
      request: { headers: [{ 'http.referrer': 'https://a.example/' }], link: 'https://a.example/?q=1', 'url.full': '/a' },
    })
    expect(attributes.cut).toBe('[REDACTED]')
    expect(attributes.cutBeforeUrl).toBe(' {"id":1,"name":"a')
    expect(attributes.other).toBe('{ "id": 1 }')
    expect(attributes.duplicate).toBe('{"url.full":"/a"}')
    expect(attributes.unchanged).toBe('{ "id": 12345678901234567890, "url.full": "/a" }')
    expect(attributes['logfire.json_schema']).toBe('{"properties":{"url.full":{"type":"string"}}}')
  })

  it('applies the policy to every .url name inside serialized objects', () => {
    const attributes = {
      cut: '{"page.url":"/a?code=K7',
      request: JSON.stringify({ 'page.url': 'https://a.example/a?code=K7Q2', nested: [{ 'image.url': '/b#top' }], url: '/c?d=1' }),
      unchanged: '{ "page.url": "/a" }',
    }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes).toEqual({
      cut: '[REDACTED]',
      request: JSON.stringify({ 'page.url': 'https://a.example/a', nested: [{ 'image.url': '/b' }], url: '/c?d=1' }),
      unchanged: '{ "page.url": "/a" }',
    })
  })

  it.each([
    ['values that are not text', { 'avatar.url': null, 'retry.url': 3, 'has.url': false, 'url.full': '' }],
    ['short text', { 'avatar.url': { alt: 'Ready?', color: '#ff0000', lang: 'C#' } }],
    ['a list', { 'page.url': ['/a', '/ü', 'https://a.example', 'https://a.example/b', 7, null, 'user:42'] }],
    ['an object', { 'avatar.url': { alt: 'Is this ok? yes', size: { width: 64 }, small: 'https://a.example/s' } }],
    ['empty containers', { 'http.referrer': {}, 'page.url': [] }],
  ])('keeps %s under a URL name inside serialized objects', (_name, value) => {
    const request = JSON.stringify(value)
    const attributes = { 'logfire.msg': 'rendered', 'logfire.msg_template': 'sent {request}', request }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes).toEqual({ 'logfire.msg': 'rendered', 'logfire.msg_template': 'sent {request}', request })
  })

  it('reads deeply nested URL names once', () => {
    const depth = 500
    const request = `${'{"a.url":'.repeat(depth)}"/a?q=1"${'}'.repeat(depth)}`
    const attributes = { request }
    const parse = vi.spyOn(JSON, 'parse')
    const stringify = vi.spyOn(JSON, 'stringify')
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes.request).toBe(request.replace('?q=1', ''))
    expect(parse.mock.calls.length + stringify.mock.calls.length).toBe(2)
  })

  it('replaces the message when a value is nested too deeply to read', () => {
    const depth = 20_000
    const attributes = {
      'logfire.msg': 'opened page',
      'logfire.msg_template': 'opened {data.url.href}',
      data: `{"url":{"href":${'['.repeat(depth)}"page"${']'.repeat(depth)}}}`,
    }
    const span = { attributes, events: [], links: [] } as unknown as Span
    new BrowserUrlSpanProcessor().onStart(span, ROOT_CONTEXT)
    expect(attributes['logfire.msg']).toBe('opened {data.url.href}')
  })

  it('applies the policy to the text inside a list or an object under a URL name', () => {
    const request = JSON.stringify({
      'avatar.url': { alt: 'Why? See https://u:p@a.example/?q=1', small: 'https://a.example/s?q=1', sizes: [{ large: '/l#top' }] },
      'page.url': ['#token=K7Q2', '?q=1', '/a?q=1', 'next?q=1', 'myapp://open?q=1', 'myapp://u:p@open/a', 'https:u:p@a.example/b', 5],
    })
    const attributes = { 'logfire.msg': 'rendered', 'logfire.msg_template': 'sent {request}', request }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(JSON.parse(attributes.request)).toEqual({
      'avatar.url': { alt: 'Why? See https://a.example/', small: 'https://a.example/s', sizes: [{ large: '/l' }] },
      'page.url': ['', '', '/a', 'next', '[REDACTED]', '[REDACTED]', 'https://a.example/b', 5],
    })
    expect(attributes['logfire.msg']).toBe('sent {request}')
  })

  it.each([
    ['a URL with a query', 'to {url.full}', { 'url.full': '/a?code=K7Q2' }],
    ['any .url attribute', 'to {page.url}', { 'page.url': 'https://a.example/#top' }],
    ['a URL with credentials in a short form', 'to {url.full}', { 'url.full': 'https:user:password@a.example/a' }],
    ['a URL object', 'to {url.full}', { 'url.full': '"myapp://callback?code=K7Q2"' }],
    ['a field that names itself', 'to {url.full=}', { 'url.full': '/a?x=1' }],
    ['a URL between literal braces', 'to {{{url.full}}}', { 'url.full': '/a?code=K7Q2' }],
    ['a query', 'to {id} with {url.query}', { id: 1, 'url.query': 'e' }],
    ['a list under a URL key', 'to {url.full}', { 'url.full': ['/a?code=K7Q2'] }],
    ['an object with a URL', 'sent {request}', { request: '{"url.full":"/a?code=K7Q2"}' }],
    ['incomplete JSON with a URL', 'sent {request}', { request: '{"url.full":"/a' }],
  ])('uses the template as the message when the policy changes %s', (_name, template, values) => {
    const attributes = { ...values, 'logfire.msg': 'rendered', 'logfire.msg_template': template }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes['logfire.msg']).toBe(template)
  })

  it.each([
    ['a URL with nothing to remove', 'to {url.full}', { 'url.full': 'https://a.example/a' }],
    ['a URL without a path', 'to {url.full}', { 'url.full': 'https://a.example' }],
    ['a URL that the policy writes in another form', 'to {url.full}', { 'url.full': 'https://A.example:443/a café' }],
    ['a path with an @', 'to {url.full}', { 'url.full': 'https://a.example/@scope/a b' }],
    ['a field name between literal braces', 'to {{url.full}} {id}', { id: 1, 'url.full': '/a?x=1' }],
    ['a relative path', 'to {http.target}', { 'http.target': 'users/1' }],
    ['an object whose URL has no path', 'sent {request}', { request: '{ "url.full": "https://a.example" }' }],
    ['a URL object with nothing to remove', 'to {url.full}', { 'url.full': '"https://a.example/a"' }],
    ['a number under a URL name', 'to {retry.url}', { 'retry.url': 3 }],
    ['a boolean under a URL name', 'to {has.url}', { 'has.url': false }],
    ['another field with a longer name', 'to {url.fuller}', { 'url.full': '/a?x=1', 'url.fuller': '/a?x=1' }],
    ['no URL attribute', 'see {link}', { link: 'https://a.example/?page=2' }],
    ['an object with nothing to remove', 'sent {request}', { request: '{"url.full":"/a","id":1}' }],
  ])('keeps the message of %s', (_name, template, values) => {
    const attributes = { ...values, 'logfire.msg': 'rendered', 'logfire.msg_template': template }
    const span = { attributes, events: [], links: [] } as unknown as ReadableSpan
    new BrowserUrlSpanProcessor().onEnd(span)
    expect(attributes['logfire.msg']).toBe('rendered')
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
