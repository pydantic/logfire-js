import { generateKeyPairSync } from 'node:crypto'
import { Agent } from 'node:https'

import { describe, expect, test } from 'vite-plus/test'

import { LogfireAttributeScrubber, nestedName } from './AttributeScrubber'
import type { ScrubCallback } from './AttributeScrubber'
import { canonicalizeError, computeFingerprint } from './fingerprint'
import { logfireFormatWithExtras } from './formatter'
import { serializeAttributes } from './serializeAttributes'
import { normalizeReportError } from './spanException'

const scrub = (value: unknown, scrubber = new LogfireAttributeScrubber()) => scrubber.scrubValue(['attributes'], { value })[0].value
const PASSWORD = "[Scrubbed due to 'password']"

describe('the connections of an HTTPS agent', () => {
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' })
  const keyLine = String(key).split('\n')[1] ?? ''
  // The start of a PKCS #12 file, and enough bytes for a name of realistic length.
  const pfx = Buffer.concat([Buffer.from([0x30, 0x82, 0x03, 0x00, 0x02, 0x01, 0x03]), Buffer.from('pfx-content'.repeat(40))])

  function agentWith(options: object) {
    const agent = new Agent(options)
    for (const host of ['a.test', 'b.test']) {
      const name = agent.getName({ ...options, host, port: 443 })
      Object.assign(agent.sockets, { [name]: [] })
      Object.assign(agent.freeSockets, { [name]: [] })
      Object.assign(agent.requests, { [name]: [] })
    }
    return agent
  }

  test.each<[string, object, string]>([
    ['a key', { key }, keyLine],
    ['a key in a buffer', { key: Buffer.from(String(key)) }, keyLine],
    ['a PKCS #12 file', { pfx }, 'pfx-content'],
  ])('leaves out %s and keeps one entry for each connection', (_title, options, secret) => {
    const agent = agentWith(options)
    const cause = Object.assign(new Error('request failed'), { config: { httpsAgent: agent } })
    const records: Record<string, unknown>[] = [
      { config: { httpsAgent: agent } },
      { ...agent.sockets },
      { pool: Object.fromEntries(Object.entries(agent)) },
      // Nothing says that binary data in a text is sensitive.
      ...(secret === keyLine ? [{ text: JSON.stringify({ sockets: agent.sockets }) }] : []),
      normalizeReportError(new Error('outer', { cause })).attributes,
    ]
    for (const record of records) {
      expect(JSON.stringify(serializeAttributes(record))).not.toContain(secret)
      expect(JSON.stringify(serializeAttributes(record))).not.toContain(Buffer.from(secret).toString('base64').slice(4, 24))
    }
    expect(Object.keys((scrub(agent) as Agent).sockets)).toHaveLength(2)
  })

  test('recognizes the names of newer Node.js versions', () => {
    // Node.js 26 writes the length of each option, buffers as base64, and the passphrase as it is.
    const base64 = Buffer.from(String(key)).toString('base64')
    const names = [`a.test:443::::::v241:${base64}::`, `a.test:443::::::s241:${String(key)}::`, 'b.test:443::::::a1:13:v1:eA==:s2:pp']
    const sockets = Object.fromEntries(names.map((name, index) => [`${name}${':'.repeat(20)}`, index]))
    expect(scrub(sockets)).toEqual({
      'a.test:443 [connection options]': 0,
      'a.test:443 [connection options] 2': 1,
      'b.test:443 [connection options]': 2,
    })
    // In JSON text, the key as text already redacts all sockets.
    const encoded = Object.fromEntries(Object.entries(sockets).filter(([name]) => !name.includes('PRIVATE KEY')))
    expect(scrub(JSON.stringify({ encoded }))).toBe(JSON.stringify({ encoded: scrub(encoded) }))
  })

  test.each([
    ['2001:db8::1', 443, '2001:db8::1:443'],
    ['::1', 8443, '::1:8443'],
    ['fe80::1%en0', 443, 'fe80::1%en0:443'],
    ['[2001:db8::1]', 443, '[2001:db8::1]:443'],
    ['h.test', 'https', 'h.test:https:'],
  ])('shortens the name of a connection to %s', (host, port, address) => {
    const options = `::::::v241:${Buffer.from(String(key)).toString('base64')}::::::::::::::::::`
    expect(scrub({ [`${host}:${String(port)}${options}`]: 1 })).toEqual({ [`${address} [connection options]`]: 1 })
  })

  test('keeps the names of connections without a key', () => {
    const agent = agentWith({ keepAlive: true })
    expect((scrub(agent) as Agent).sockets).toEqual(agent.sockets)
  })
})

describe('property names', () => {
  test.each([
    { 'Credit card payments': 3, 'Session count': 5 },
    { 'auth:login': 2, oauth2_client: 1 },
    { 'POST /api/v2/auth/login': 12, '/session/:id': 4, '@auth/core': 1 },
    { '/oauth2/token': 1, 'POST /auth/2fa': 2, 'GET /auth/login 200': 3, 'session/2026-01-01': 4 },
    { 'auth.example.com:443': 1, 'next-auth@4.24.5': 2, '@auth/core@0.34.2': 3, 'src/auth/oauth2.ts': 4 },
    { '/api/v1beta1/sessions': 1, 'src/auth/base64.ts': 2, 'p99 session': 3, 'sessions %': 4, 'localhost:8080/auth': 5 },
    { 'Forgot password?': 1, 'Session 1': 2, 'Sessions (7d)': 3, 'session #1': 4 },
    { ':authority': 1, 'x-auth-token-v2': 1, 'https://example.com/ns#credentials': 1, session_2026: 1 },
    { 'first\nsecond line': 'x', 'a\u0000b': 'x', 'https://u:pw@h.test/': 'x' },
  ])('keeps the names in %j', (value) => {
    expect(scrub(value)).toEqual(value)
  })

  test.each([
    ['Invalid password abc123 for ada', PASSWORD],
    ['password=abc', PASSWORD],
    ['session:9f8e7d', "[Scrubbed due to 'session']"],
    ['password:48213', PASSWORD],
    ['ssn 078-05-2034', "[Scrubbed due to 'ssn']"],
    ['secret 9f:8e:7d:6c', "[Scrubbed due to 'secret']"],
    ['session-9f8e7d6c5b4a3f2e', "[Scrubbed due to 'session']"],
    ['https://svc:pw@h.test/credential', "[Scrubbed due to 'credential']"],
    ['https://h.test/a?access_token=abc', "[Scrubbed due to 'access_token']"],
  ])('replaces the name %j, which can hold a value', (name, expected) => {
    expect(scrub({ [name]: 1, id: 2 })).toEqual({ [expected]: 1, id: 2 })
    expect(JSON.stringify(serializeAttributes({ [name]: 1, nested: { [name]: 'x' } }))).not.toContain(name)
    expect(String(scrub(JSON.stringify({ [name]: 'x' })))).not.toContain(name)
  })

  test('keeps the values of names with the same replacement, also in a second pass', () => {
    const once = scrub({ 'password=a': 1, 'password=b': 2, 'password=c': 3 })
    const expected = { [PASSWORD]: 1, [`${PASSWORD} 2`]: 2, [`${PASSWORD} 3`]: 3 }
    expect(once).toEqual(expected)
    expect(scrub(once)).toEqual(expected)
    expect(JSON.parse(scrub(JSON.stringify(once)) as string)).toEqual(expected)
  })

  test('leaves the name out of the notes', () => {
    const [, notes] = new LogfireAttributeScrubber().scrubValue(['attributes'], { value: { 'password=abc': { api_key: 'x' } } })
    expect(notes.length).toBeGreaterThan(0)
    expect(JSON.stringify(notes)).not.toContain('abc')
  })

  test('replaces a name that a custom pattern matches when it looks generated', () => {
    const scrubber = new LogfireAttributeScrubber(['sk_\\w+', 'address_line\\d', '[^@\\s]+@[^@\\s]+'])
    expect(scrub({ sk_live_4fX9aB12cD: 1, address_line1: 1, 'ada@h.test': 1 }, scrubber)).toEqual({
      "[Scrubbed due to 'custom pattern']": 1,
      "[Scrubbed due to 'custom pattern'] 2": 1,
      address_line1: 1,
    })
  })

  test('keeps every member when a replacement is the name of another one', () => {
    const scrubber = new LogfireAttributeScrubber([], ({ value }) => (value === 'password=abc' ? 'id' : undefined))
    expect(scrub({ 'password=abc': 1, id: 2 }, scrubber)).toEqual({ id: 2, 'id 2': 1 })
  })

  test('a callback decides about the name', () => {
    const callback: ScrubCallback = ({ value }) => value
    expect(scrub({ 'password=abc': 1 }, new LogfireAttributeScrubber([], callback))).toEqual({ 'password=abc': 1 })
  })
})

describe('header lists under any name', () => {
  test('redacts the value after a sensitive header', () => {
    const headers = ['Host', 'h.test:80', 'Authorization', 'Bearer abc', 'Cookie', 'a=1', 'Accept', '*/*']
    const expected = [
      'Host',
      'h.test:80',
      "[Scrubbed due to 'Auth']",
      "[Scrubbed due to 'Auth']",
      'Cookie',
      "[Scrubbed due to 'Cookie']",
      'Accept',
      '*/*',
    ]
    expect(scrub({ raw: headers })).toEqual({ raw: expected })
    expect(JSON.parse(scrub(JSON.stringify(headers)) as string)).toEqual(expected)
  })

  test.each([
    [['cookie', 'content-type', 'password', 'accept']],
    [['read the docs', 'a.b', 'password', 'x y']],
    [['host', '--quiet', 'password', 'x y']],
  ])('keeps the list %j', (value) => {
    expect(scrub(value)).toEqual(value)
  })
})

test('redacts the value of a flag in a list that starts like headers', () => {
  expect(scrub(['connection', '--password', 'abc', '--verbose'])).toEqual(['connection', '--password', PASSWORD, '--verbose'])
  expect(scrub(['Host', 'a b', 'mysecretpass', 'x y'])).toEqual(['Host', 'a b', "[Scrubbed due to 'secret']", "[Scrubbed due to 'secret']"])
})

test('redacts a header after a header with a negative number', () => {
  const headers = ['Host', 'h.test:80', 'Expires', '-1', 'Password', 'abc']
  expect(scrub(headers)).toEqual(['Host', 'h.test:80', 'Expires', '-1', 'Password', "[Scrubbed due to 'Password']"])
})

test('keeps a list of words in a second pass', () => {
  const once = scrub(['Host', 'Authorization', 'secret', 'password'])
  expect(once).toEqual(['Host', "[Scrubbed due to 'Auth']", 'secret', 'password'])
  expect(scrub(once)).toEqual(once)
})

test('takes only a list in a list for a name and its value', () => {
  const format = (template: string, record: Record<string, unknown>) =>
    logfireFormatWithExtras(template, record, new LogfireAttributeScrubber()).formattedMessage
  expect(format('{parts.1}', { parts: ['auth', 'login'] })).toBe('login')
  expect(format('{tabs.1.id}', { tabs: ['sessions', { id: 'week' }] })).toBe('week')
})

test.each([
  ['{args.1}', { args: ['--password', 'abc'] }],
  ['{req.rawHeaders.1}', { req: { rawHeaders: ['Password', 'abc'] } }],
  ['{h.3}', { h: ['Host', 'h.test:80', 'Password', 'abc'] }],
  ['{e.0.1}', { e: [['password', 'abc']] }],
])('scrubs the message field %s of a list', (template, record) => {
  expect(logfireFormatWithExtras(template, record, new LogfireAttributeScrubber()).formattedMessage).toMatch(
    /^\[Scrubbed due to '-*password'\]$/iu
  )
})

describe('a value next to the text of an error', () => {
  test.each([
    [{ error: 'password is too short', value: 'abc' }, 'value'],
    [{ message: 'Invalid password', input: 'abc' }, 'input'],
    [{ params: 1, path: 'password', originalValue: 'abc' }, 'originalValue'],
    [{ attribute: 'password', value: 'abc' }, 'value'],
    [{ field: 'password', rejected: 'abc' }, 'rejected'],
    [{ field: 'password', new_value: 'abc' }, 'new_value'],
    [{ field: 'password', message: 'got «abc»' }, 'message'],
    [{ branch: [{ id: 1 }, 'abc'], path: ['password'] }, 'branch'],
    [{ loc: ['body', 'password'], msg: "'abc' is too short" }, 'msg'],
    [{ path: [{ key: 'password' }], input: 'abc', message: 'got abc' }, 'message'],
  ])('redacts the value in %j', (value, member) => {
    expect((scrub(value) as Record<string, unknown>)[member]).toBe(PASSWORD)
    expect(scrub(JSON.stringify(value))).not.toContain('abc')
    expect(logfireFormatWithExtras(`{${member}}`, value, new LogfireAttributeScrubber()).formattedMessage).toBe(PASSWORD)
  })

  test.each([
    { loc: ['body', 'password'], msg: "Field required, can't be empty" },
    { name: 'AuthError', message: 'Unexpected "x"' },
    { branch: 'main', key: 'session' },
    { message: 'ok', value: 'abc' },
    { data: [12, 15], column: 'password' },
    { field: 'session', old: '30m', new: '1h' },
    { label: 'xsrf', xValues: ['Mon', 'Tue'] },
    { defaultValue: '30m', key: 'session', max_value: '1h' },
  ])('keeps the text in %j', (value) => {
    expect(scrub(value)).toEqual({ ...value, ...('name' in value ? { name: "[Scrubbed due to 'Auth']" } : {}) })
  })

  test('keeps the value next to the text of a log record', () => {
    for (const record of [
      { message: 'Authorization ok', value: '42ms' },
      { newValue: 'logged out', reason: 'session expired' },
    ]) {
      expect(Object.values(scrub(record) as object)).toEqual(expect.arrayContaining([expect.stringMatching(/^(?:42ms|logged out)$/u)]))
    }
  })

  test('keeps a quoted text next to a route', () => {
    const message = 'Route "GET" not found'
    expect(scrub({ message, path: '/api/session' })).toEqual({ message, path: "[Scrubbed due to 'session']" })
  })

  test('scrubs an object by its own names', () => {
    const value = { id: 1, password: 'abc' }
    expect(scrub({ input: value, message: 'invalid session' })).toEqual({
      input: { id: 1, password: PASSWORD },
      message: "[Scrubbed due to 'session']",
    })
  })
})

test('finds an escaped name in JSON that is a part of a text', () => {
  const json = String.raw`{"\u0070assword":"abc"}`
  const attributes = {
    'exception.message': `Bad body: ${json}`,
    'exception.stacktrace': `Error: ${json}\n    at run (/app/a.js:1:2)\nCaused by: Error: ${json}`,
    note: `${json},`,
    text: JSON.stringify([JSON.stringify({ body: json })]),
  }
  expect(JSON.stringify(serializeAttributes(attributes))).not.toContain('abc')
  expect(new LogfireAttributeScrubber().scrubText(['x'], `Error: ${json}`)).toBe('[Scrubbed]')
})

test('scrubs a message field that walks into an object, also when its path is a safe attribute key', () => {
  const scrubber = new LogfireAttributeScrubber()
  for (const key of scrubber.SAFE_KEYS.filter((name) => name.includes('.'))) {
    const nest = (value: string) =>
      key.split('.').reduceRight<unknown>((inner, name) => ({ [name]: inner }), value) as Record<string, unknown>
    const format = (record: Record<string, unknown>) => logfireFormatWithExtras(`{${key}}`, record, scrubber).formattedMessage

    expect(format(nest('https://h.test/?access_token=abc'))).not.toContain('abc')
    expect(format(nest('/orders'))).toBe('/orders')
    expect(format({ [key]: '/auth/login' })).toBe('/auth/login')
    expect(scrubber.scrubValue([], { [nestedName(scrubber, key)]: 'the password is abc' })[1]).toHaveLength(1)
  }
})

describe('fingerprints without message lines', () => {
  const frames = '\n    at run (/srv/app/src/x.js:10:5)\n    at async main (/srv/app/src/y.js:1:2)'
  const lines = (secret: string) => `login failed\nuser bob@h.test ${secret} 12:30:45\nat ${secret} noon\nat pw ${secret} (/a/b.js:1:2)`
  const fingerprint = (stack: string, message: string) => {
    const error = new Error(message)
    error.stack = stack
    return computeFingerprint(error)
  }

  test.each<[string, (secret: string) => string]>([
    ['cut to its first line', (secret) => fingerprint(`Error: ${lines(secret)}${frames}`, 'login failed')],
    ['emptied', (secret) => fingerprint(`Error: ${lines(secret)}${frames}`, '')],
    ['replaced', (secret) => fingerprint(`Error: ${lines(secret)}${frames}`, 'other')],
    ['of an appended stack', (secret) => fingerprint(`Error: outer${frames}\nCaused by: Error: ${lines(secret)}${frames}`, 'outer')],
    ['cut, with only a line that starts as a frame', (secret) => fingerprint(`Error: a\nat ${secret} noon${frames}`, 'a')],
  ])('ignores the lines of a message that was %s', (_title, compute) => {
    expect(compute('first')).toBe(compute('second'))
  })
})

test('keeps the frames that a library or another engine writes', () => {
  const canonical = (stack: string, message: string) => {
    const error = new Error(message)
    error.stack = stack
    return canonicalizeError(error)
  }
  const angular = 'Error: a\n    at load (http://h.test/a.js:1:2) [angular]\n    at http://h.test/b.js:1:2 [<root> => angular]'
  expect(canonical(angular, 'a')).toBe('Error\n----\nhttp://h.test/a:load\nhttp://h.test/b:<anonymous>')
  expect(canonical('f@http://h.test/a.js:1:2\nvalue@main.jsbundle:5:6', '')).toBe('Error\n----\nhttp://h.test/a:f\nmain.jsbundle:value')
  expect(canonical('Error: a\n   at eval code (eval code:1:1)\n   at f (http://h.test/a.js:1:2)', 'a')).toBe(
    'Error\n----\neval code:eval code\nhttp://h.test/a:f'
  )
})

test('reads long texts in linear time', () => {
  // Each of these took minutes with a pattern that starts again at every character.
  const texts = [`body: ${'“'.repeat(1_000_000)}`, `\\u0070${'\\'.repeat(1_000_000)}`, ':1'.repeat(500_000)]
  const values = Object.fromEntries(Array.from({ length: 50_000 }, (_, index) => [`v${index.toString()}value`, 'abc']))
  expect(scrub({ ...values, message: 'x'.repeat(2_000_000), path: 'password' })).toBeDefined()
  for (const text of texts) {
    expect(scrub({ error: text, [text]: 1 })).toBeDefined()
  }
})

test('does not convert a deeply nested array that was copied to an error', () => {
  let conversions = 0
  const deep = (value: unknown) => {
    const leaf = {
      toString: () => {
        conversions++
        return 'x'
      },
    }
    let nested: unknown = [leaf, value]
    for (let level = 0; level < 50; level++) {
      nested = [nested]
    }
    return nested
  }
  for (const member of ['code', 'message', 'name']) {
    const error = new Error('a')
    // The first read formats the stack, and the test runner converts the message for it.
    expect(typeof error.stack).toBe('string')
    Object.assign(error, { [member]: deep(1) })
    computeFingerprint(error)
    normalizeReportError(new Error('b', { cause: error }))
    normalizeReportError(Object.assign(error, { cause: error }))
  }
  expect(conversions).toBe(0)
})

test('a name of millions of characters is replaced without an error', () => {
  const name = `${'a'.repeat(8_500_000)}\u4E2D`
  expect(serializeAttributes({ data: { [name]: 1 } })['data']).toBe('{"[long name]":1}')
})
