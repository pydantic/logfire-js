import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'

import { diag } from '@opentelemetry/api'
import { describe, expect, test, vi } from 'vite-plus/test'

import { LogfireAttributeScrubber } from './AttributeScrubber'
import type { ScrubCallback } from './AttributeScrubber'
import { logfireFormatWithExtras } from './formatter'
import { serializeAttributes } from './serializeAttributes'

const scrub = (value: unknown, scrubber = new LogfireAttributeScrubber()) => scrubber.scrubValue(['attributes'], { value })[0].value
const SCRUBBING_CALLBACK_FAILED = 'logfire: the scrubbing callback threw an error, which can quote the value and is not logged'
const PASSWORD = "[Scrubbed due to 'password']"

describe('a name and its value in separate members', () => {
  test.each([
    [
      { input: 'abc', loc: ['body', 'password'], type: 'short' },
      { input: PASSWORD, loc: ['body', 'password'], type: 'short' },
    ],
    [
      { input: { raw: 'abc' }, path: [{ key: 'password' }] },
      { input: PASSWORD, path: [{ key: 'password' }] },
    ],
    [
      { data: 'abc', instancePath: '/users/0/password/1' },
      { data: PASSWORD, instancePath: "[Scrubbed due to 'password']" },
    ],
    [
      { name: 'password', value: 'abc' },
      { name: 'password', value: PASSWORD },
    ],
    [
      [
        ['password', 'abc'],
        ['accept', 'x'],
      ],
      [
        ['password', PASSWORD],
        ['accept', 'x'],
      ],
    ],
    [[['cookie', ['abc']]], [['cookie', "[Scrubbed due to 'cookie']"]]],
    [
      ['--password', 'abc', '--quiet'],
      ['--password', PASSWORD, '--quiet'],
    ],
    [
      ['--skip-auth', '--password', 'abc'],
      ['--skip-auth', '--password', PASSWORD],
    ],
    [{ rawHeaders: ['Password', 'abc', 'Accept', 'x'] }, { rawHeaders: ['Password', "[Scrubbed due to 'Password']", 'Accept', 'x'] }],
  ])('redacts the value of %j in objects and in JSON text', (value, expected) => {
    expect(scrub(value)).toEqual(expected)
    expect(JSON.parse(scrub(JSON.stringify(value)) as string)).toEqual(expected)
  })

  test.each([
    { properties: { email: { type: 'string' } }, required: ['email', 'password'] },
    { arguments: { id: 1 }, name: 'get_password_policy', type: 'tool_call' },
    { path: '/orders', id: 9, name: 'orders', value: 'abc' },
    [
      ['email', 'password'],
      ['name', 'id'],
    ],
  ])('keeps the parts of %j that nothing describes as sensitive', (value) => {
    const result = scrub(value)
    expect(result).toEqual(JSON.parse(JSON.stringify(value).replace('"get_password_policy"', `"${PASSWORD}"`)))
  })

  test.each(['pylf_v1_abc123', 'user_1_password', 'cust_a'])('scrubs the label %j itself, and still redacts its value', (label) => {
    const scrubber = new LogfireAttributeScrubber(['cust_\\w+'])
    const [result] = scrubber.scrubValue([], {
      flags: [`--${label}`, 'abc', 'x'],
      pairs: [[label, 'abc']],
      rawHeaders: [label, 'abc'],
    })
    expect(JSON.stringify(result)).not.toContain(label)
    // A match of a custom pattern is a value, so it does not name the next one.
    expect(JSON.stringify(result).includes('abc')).toBe(label === 'cust_a')
  })

  test('scrubs a short flag that is joined with its value', () => {
    expect(scrub(['-pmysecretpass', 'db', '-password', 'abc', 'x'])).toEqual([
      "[Scrubbed due to 'secret']",
      "[Scrubbed due to 'secret']",
      '-password',
      PASSWORD,
      'x',
    ])
  })

  test.each(['password', 'x-api-key', 'Authorization', 'user.secret'])('keeps the label %j', (label) => {
    const result = scrub({ flags: [`--${label}`, 'abc', 'x'], pairs: [[label, 'abc']], rawHeaders: [label, 'abc'] }) as Record<
      string,
      unknown[]
    >
    expect([result['flags']?.[0], (result['pairs']?.[0] as unknown[])[0], result['rawHeaders']?.[0]]).toEqual([`--${label}`, label, label])
    expect(JSON.stringify(result)).not.toContain('abc')
  })

  test('a callback decides about the value', () => {
    const callback = vi.fn<ScrubCallback>(({ value }) => value)
    const value = { name: 'password', value: 'abc' }

    expect(scrub(value, new LogfireAttributeScrubber([], callback))).toEqual(value)
    expect(callback.mock.calls.map(([match]) => [match.path, match.value])).toEqual([[['attributes', 'value', 'value'], 'abc']])
  })

  test('reads only the end of a path as the name', () => {
    const request = { data: { page: 2 }, method: 'GET', path: '/auth/login' }
    expect(scrub(request)).toEqual({ ...request, path: "[Scrubbed due to 'auth']" })
  })
})

describe('tool calls', () => {
  const NAME = "[Scrubbed due to 'session']"

  test.each([
    ['name', 'input'],
    ['name', 'arguments'],
    ['name', 'args'],
    ['toolName', 'input'],
    ['toolName', 'args'],
  ])('keeps the input when %s and %s are siblings, and scrubs it by its own names and text', (nameKey, inputKey) => {
    const call = (input: unknown) => ({ [inputKey]: input, [nameKey]: 'get_session_list', type: 'tool_use' })
    const input = { filter: 'the password is abc', page: 'first', password: 'abc' }
    const expected = { filter: PASSWORD, page: 'first', password: PASSWORD }

    expect(scrub(call(input))).toEqual({ ...call(expected), [nameKey]: NAME })
    expect(JSON.parse(scrub(JSON.stringify(call(input))) as string)).toEqual({ ...call(expected), [nameKey]: NAME })
    // Some providers send the input as JSON text.
    expect(scrub(call(JSON.stringify(input)))).toEqual({ ...call(JSON.stringify(expected)), [nameKey]: NAME })
  })

  test.each(['field', 'loc', 'path', 'param', 'property'])('still pairs %s with input', (member) => {
    expect(scrub({ [member]: 'password', input: 'abc' })).toEqual({ [member]: 'password', input: PASSWORD })
  })

  test('prints the input of a tool call in a message', () => {
    const format = (record: Record<string, unknown>) =>
      logfireFormatWithExtras('{call.input.page}', record, new LogfireAttributeScrubber()).formattedMessage
    expect(format({ call: { input: { page: 'first' }, name: 'get_session_list' } })).toBe('first')
  })
})

describe('a sensitive name or label next to data, input, or values', () => {
  const pairs = ['name', 'label'].flatMap((member) => ['data', 'input', 'values'].map((key) => [member, key] as const))
  const SCRUBBED = expect.stringMatching(/^\[Scrubbed due to /u) as string
  const scrubNextTo = (name: string, value: unknown): unknown[] =>
    pairs.map(([member, key]) => (scrub({ [key]: value, [member]: name }) as Record<string, unknown>)[key])
  const print = (record: Record<string, unknown>, template: string) =>
    logfireFormatWithExtras(template, record, new LogfireAttributeScrubber()).formattedMessage

  test.each([
    'password',
    'api_key',
    'user_password',
    'Authorization',
    'session_token',
    'credit_card_number',
    'API_KEY_OPENAI',
    'secret_data',
  ])('redacts text next to %s', (name) => {
    const texts = ['abc', new TextEncoder().encode('abc'), ['abc'], ['abc', 1], [1, ['abc']], '["abc"]', '{abc', '123']
    for (const text of texts) {
      expect(scrubNextTo(name, text)).toEqual(pairs.map(() => SCRUBBED))
    }
    for (const [member, key] of pairs) {
      expect(print({ [key]: 'abc', [member]: name }, `{${key}}`)).toEqual(SCRUBBED)
      expect(print({ a: { [key]: ['abc'], [member]: name } }, `{a.${key}}`)).toEqual(SCRUBBED)
    }
  })

  test.each(['get_session_list', 'create_session', 'reset_password', 'authorize_user', 'user/session.created', 'auth-events'])(
    'scrubs an object next to %s by its own names and text',
    (name) => {
      const value = { note: 'the password is abc', password: 'abc', user: 'ann' }
      const expected = { note: PASSWORD, password: PASSWORD, user: 'ann' }
      expect(scrubNextTo(name, value)).toEqual(pairs.map(() => expected))
      expect(scrubNextTo(name, [value, 1])).toEqual(pairs.map(() => [expected, 1]))
      // The attributes of a span hold an object as JSON text.
      expect(scrubNextTo(name, JSON.stringify(value))).toEqual(pairs.map(() => JSON.stringify(expected)))
      for (const [member, key] of pairs) {
        expect(JSON.parse(scrub(JSON.stringify({ [key]: value, [member]: name })) as string)).toMatchObject({ [key]: expected })
        expect(print({ a: { [key]: value, [member]: name } }, `{a.${key}.user}`)).toBe('ann')
      }
    }
  )

  test('redacts an object that is printed as text', () => {
    class Pin {
      toString() {
        return 'pin 1234'
      }
    }
    const values = [new URL('https://h/abc'), new Error('pin 1234'), new Date(0), new Pin(), Symbol('abc'), 5n, new Int8Array([97])]
    for (const value of values) {
      expect(scrubNextTo('password', value)).toEqual(pairs.map(() => SCRUBBED))
      expect(print({ data: value, name: 'password' }, '{data}')).toEqual(SCRUBBED)
      expect(print({ a: { data: [value], name: 'password' } }, '{a.data.0}')).toEqual(SCRUBBED)
    }
  })

  test('does not let a pattern of the application hide a default word', () => {
    const scrubber = new LogfireAttributeScrubber(['.*word', 'emp.*badge'])
    const format = (record: Record<string, unknown>, template: string) =>
      logfireFormatWithExtras(template, record, scrubber).formattedMessage
    for (const key of ['data', 'value']) {
      expect(scrubber.scrubValue(['a'], { [key]: 'abc', name: 'password' })[0]).toMatchObject({ [key]: PASSWORD })
      expect(format({ [key]: 'abc', name: 'password' }, `{${key}}`)).toEqual(SCRUBBED)
      expect(format({ [key]: 'abc', name: 'employee_badge' }, `{${key}}`)).toBe("[Scrubbed due to 'custom pattern']")
    }
  })

  test('redacts a value that cannot be read', () => {
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    expect(scrubNextTo('password', proxy)).toEqual(pairs.map(() => SCRUBBED))
  })

  test('redacts the whole value in a message when a part of it has its own match', () => {
    const text = '["abc","my secret is z"]'
    expect(print({ data: text, name: 'password' }, '{data}')).toBe(PASSWORD)
    expect(print({ name: 'password', value: text }, '{value}')).toBe(PASSWORD)
  })

  test('prints an object without a prototype by its own members', () => {
    expect(scrubNextTo('create_session', Object.assign(Object.create(null), { user: 'ann' }))).toEqual(pairs.map(() => ({ user: 'ann' })))
  })

  test('reads the value once for several sensitive names', () => {
    let reads = 0
    const record = { name: Array.from({ length: 20 }, () => 'password') }
    Object.defineProperty(record, 'data', { enumerable: true, get: () => (reads++, '{"a":1}') })
    expect(scrub(record)).toMatchObject({ data: '{"a":1}' })
    expect(reads).toBe(2)
  })

  test('scrubs messages with a scrubber that has no names', () => {
    const inner = new LogfireAttributeScrubber()
    const custom = { SAFE_KEYS: inner.SAFE_KEYS, scrubValue: inner.scrubValue.bind(inner) }
    const format = (data: unknown) => logfireFormatWithExtras('{a.data}', { a: { data, name: 'password' } }, custom).formattedMessage
    expect(format('abc')).toBe(PASSWORD)
    expect(format('{"user":"ann"}')).toBe('{"user":"ann"}')
  })

  test('keeps numbers next to a sensitive name', () => {
    for (const value of [[1, 2], '[1,2]', [], [[1, 2]], new Float64Array([1, 2])]) {
      expect(scrubNextTo('active_sessions', value)).toEqual(pairs.map(() => value))
    }
  })

  test('reads a list that contains itself, or holds one list many times', () => {
    const cyclic: unknown[] = [1]
    cyclic.push(cyclic)
    expect(scrubNextTo('sessions', cyclic)).toEqual(pairs.map(() => [1, '[Scrubbed due to cycle]']))
    let shared: unknown[] = ['abc']
    for (let level = 0; level < 50; level++) {
      shared = [shared, shared]
    }
    expect(scrubNextTo('sessions', shared)).toEqual(pairs.map(() => SCRUBBED))
  })

  test('still redacts an object next to a name in other members', () => {
    expect(scrub({ name: 'password', value: { a: 'abc' } })).toEqual({ name: 'password', value: PASSWORD })
    expect(scrub({ data: { a: 'abc' }, field: 'password' })).toEqual({ data: PASSWORD, field: 'password' })
  })
})

describe('JSON text', () => {
  test('redacts an object whose property name is a sentence', () => {
    expect(scrub('{"a":{"password is abc":1},"b":2}')).toBe(`{"a":"${PASSWORD}","b":2}`)
  })

  test('drops an earlier duplicate of a member', () => {
    expect(scrub('{"note":"password abc","note":"ok"}')).toBe('{"note":"ok"}')
  })

  test('reads property names that are spelled with escapes', () => {
    expect(scrub('{"\\u0070assword":"abc"}')).toBe(`{"password":"${PASSWORD}"}`)
    expect(scrub('{"text":"a \\u0026 b" }')).toBe('{"text":"a \\u0026 b" }')
  })

  test('redacts nested JSON strings whole, so the result does not outgrow the input', () => {
    let text = 'a jwt!'
    for (let level = 0; level < 18; level++) {
      text = `"${text.replaceAll('\\', '\\u005c').replaceAll('"', '\\u0022')}"`
    }
    expect(scrub(text)).toBe("[Scrubbed due to 'jwt']")
  })
})

describe('values that are not plain', () => {
  test('reads String objects and bytes as text', () => {
    expect(scrub(Object('password abc'))).toBe(PASSWORD)
    expect(scrub(new TextEncoder().encode('password abc'))).toBe(PASSWORD)
    const bytes = new Uint8Array([1, 2])
    expect(scrub(bytes)).toBe(bytes)
  })

  test('summarizes the connection of a request', () => {
    const request = new IncomingMessage(new Socket())
    request.url = '/orders'
    request.rawHeaders = ['Authorization', 'Bearer abc', 'Accept', 'x']

    const result = scrub(request) as Record<string, unknown>

    expect(result).toMatchObject({
      rawHeaders: ['Authorization', "[Scrubbed due to 'Auth']", 'Accept', 'x'],
      socket: '[Socket]',
      url: '/orders',
    })
    expect(Object.keys(result).filter((key) => key.startsWith('_'))).toEqual([])
  })

  test('exempts semantic convention names only for attributes', () => {
    const [result] = new LogfireAttributeScrubber().scrubValue([], { 'http.url': '/password/abc', scores: { 'http.url': 'password abc' } })
    expect(result).toEqual({ 'http.url': '/password/abc', scores: { 'http.url': PASSWORD } })
  })

  test('finds a separator in the word', () => {
    expect(scrub({ pass_word: 'a', 'pass-word': 'b', compass: 'c' })).toEqual({
      'pass-word': "[Scrubbed due to 'pass-word']",
      pass_word: "[Scrubbed due to 'pass_word']",
      compass: 'c',
    })
  })
})

describe('commands of a key-value store', () => {
  const statement = 'GET password:abc'

  test.each(['redis', 'memcached', 'Cloudflare KV', 'aws.dynamodb'])('scrubs the command for %s', (system) => {
    for (const [systemKey, textKey] of [
      ['db.system.name', 'db.query.text'],
      ['db.system', 'db.statement'],
    ] as const) {
      const attributes = { [systemKey]: system, [textKey]: statement }
      expect(new LogfireAttributeScrubber().scrubValue([], attributes)[0]).toEqual({ [systemKey]: system, [textKey]: PASSWORD })
      expect(logfireFormatWithExtras(`ran {${textKey}}`, attributes, new LogfireAttributeScrubber()).formattedMessage).toBe(
        `ran ${PASSWORD}`
      )
    }
  })

  test('keeps SQL text', () => {
    const attributes = { 'db.query.text': 'select password from users where id = $1', 'db.system.name': 'postgresql' }
    expect(new LogfireAttributeScrubber().scrubValue([], attributes)[0]).toEqual(attributes)
  })
})

describe('custom patterns', () => {
  test('neither exempts nor quotes text that a value pattern matched', () => {
    const scrubber = new LogfireAttributeScrubber(['cust_\\w+'])
    const [result, notes] = scrubber.scrubValue([], { a: 'cust_abc', b: 'for cust_abc' })

    expect(result).toEqual({ a: "[Scrubbed due to 'custom pattern']", b: "[Scrubbed due to 'custom pattern']" })
    expect(notes.map((note) => note.matched_substring)).toEqual(['custom pattern', 'custom pattern'])
  })

  test('still quotes a word', () => {
    expect(scrub('my iban', new LogfireAttributeScrubber(['iban']))).toBe("[Scrubbed due to 'iban']")
  })

  test.each([[['cust_\\w+']], [['pattern']], [['scrubbed']], [['.+']]])('scrubs a marker to the same marker with %j', (patterns) => {
    const scrubber = new LogfireAttributeScrubber(patterns)
    const once = scrub('cust_abc password', scrubber)
    expect(once).toMatch(/^\[Scrubbed due to '/u)
    expect(scrub(once, scrubber)).toBe(once)
  })
})

describe('message templates', () => {
  const format = (template: string, record: Record<string, unknown>) =>
    logfireFormatWithExtras(template, record, new LogfireAttributeScrubber()).formattedMessage

  test('protects a value by the name of its field', () => {
    expect(format('login {password}', { password: 'abc' })).toBe(`login ${PASSWORD}`)
    expect(format('login {user.password}', { user: { password: 'abc' } })).toBe(`login ${PASSWORD}`)
  })

  test('protects a value by the name in another member', () => {
    expect(format('{f.value}', { f: { name: 'password', value: 'abc' } })).toBe(PASSWORD)
    expect(format('{f.value.raw}', { f: { name: 'password', value: { raw: 'abc' } } })).toBe(PASSWORD)
    expect(format('{value} {name}', { name: 'password', value: 'abc' })).toBe(`${PASSWORD} password`)
    expect(format('{f.value}', { f: { name: 'city', value: 'abc' } })).toBe('abc')
  })

  test('keeps numbers, like the attributes do', () => {
    expect(format('{sessions} sessions', { sessions: 5 })).toBe('5 sessions')
  })

  test('does not join deeply nested or sparse arrays', () => {
    let nested: unknown = 'x'
    for (let depth = 0; depth < 5000; depth++) {
      nested = [nested, 'y']
    }
    const sparse: unknown[] = []
    sparse[3_000_000] = 1
    expect(format('{a} {b} {c}', { a: nested, b: sparse, c: [1, [2, 3]] })).toBe('[array] [array] 1,2,3')

    const repeated: unknown[] = []
    repeated.push(...Array.from({ length: 2000 }, () => repeated))
    expect(format('{a} {b}', { a: repeated, b: [sparse] })).toBe('[array] [array]')
  })
})

describe('limits', () => {
  test('keeps the notes smaller than the value', () => {
    const text = JSON.stringify({ ['k'.repeat(4000)]: Array.from({ length: 500 }, () => 'a jwt') })
    const [, notes] = new LogfireAttributeScrubber().scrubValue([], { text })
    expect(notes.length).toBeGreaterThan(0)
    expect(JSON.stringify(notes).length).toBeLessThan(25_000)
  })

  test('stops adding notes when the list is full', () => {
    let nested: unknown = Array.from({ length: 200_000 }, () => 'a jwt')
    for (let depth = 0; depth < 90; depth++) {
      nested = { nested }
    }
    const [, notes] = new LogfireAttributeScrubber().scrubValue([], { nested })
    expect(notes.length).toBeLessThanOrEqual(100)
  })

  test('serializes a sparse array as its members', () => {
    const sparse: unknown[] = []
    sparse[4_000_000] = 'last'
    expect(serializeAttributes({ sparse })['sparse']).toBe('{"4000000":"last"}')
  })

  test('scrubs the members of a sparse array like those of a list', () => {
    const sparse: unknown[] = ['--password', 'abc', ['password', 'abc'], 'x']
    sparse[20_000] = '--password'
    sparse[30_000] = 'abc'
    expect(scrub(sparse)).toEqual({
      0: '--password',
      1: PASSWORD,
      2: ['password', PASSWORD],
      3: 'x',
      20000: '--password',
      30000: PASSWORD,
    })
  })

  test('replaces a value with too many members', () => {
    expect(scrub(Array.from({ length: 1_000_001 }, () => 0))).toBe('[Scrubbed due to max size]')
  })

  test('treats text that the pattern cannot finish as a match', () => {
    const result = scrub(`€ pylf_v${'1'.repeat(8_400_000)}`)
    expect(typeof result).toBe('string')
    expect((result as string).length).toBeLessThan(100_000_000)
  })
})

test('replaces only the value whose callback throws', () => {
  const scrubber = new LogfireAttributeScrubber([], ({ path }) => {
    if (path[0] === 'password') {
      throw new Error('callback failed')
    }
    return undefined
  })
  expect(scrubber.scrubValue([], { id: 'a', password: 'abc', secret: 'abc' })[0]).toEqual({
    id: 'a',
    password: '[Scrubbing failed]',
    secret: "[Scrubbed due to 'secret']",
  })
  expect(scrubber.scrubText(['password'], 'my password is abc')).toBe('[Scrubbed]')
})

test('reports a failing callback once per scrubbed record, without its error', () => {
  const report = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
  try {
    const scrubber = new LogfireAttributeScrubber([], ({ value }) => JSON.parse(String(value)) as unknown)
    const rows = Array.from({ length: 100 }, () => ({ password: 'abc' }))
    expect(JSON.stringify(scrubber.scrubValue([], { rows })[0])).not.toContain('abc')
    scrubber.scrubText([], 'password is abc')
    // The error quotes the value that the callback received.
    expect(report.mock.calls).toEqual(Array.from({ length: 2 }, () => [SCRUBBING_CALLBACK_FAILED]))
  } finally {
    report.mockRestore()
  }
})
