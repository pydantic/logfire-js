/**
 * @vitest-environment jsdom
 */
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync, strFromU8 } from 'fflate'
import { afterEach, expect, it, vi } from 'vitest'

import { LogfireAttributeScrubber, NoopScrubber } from '../../logfire-api/src/AttributeScrubber'
import { startSessionReplay } from './index'
import { CustomTag, EventType, IncrementalSource } from './types'
import type { ChunkEnvelope, SessionReplayConfig } from './types'

afterEach(() => {
  document.body.replaceChildren()
  sessionStorage.clear()
})

async function recordUpload(act: (replay: ReturnType<typeof startSessionReplay>) => void, options: Partial<SessionReplayConfig> = {}) {
  const uploads: string[] = []
  const replay = startSessionReplay({
    replayUrl: 'https://example.test/replay',
    sessionSampleRate: 1,
    minSessionDurationMs: 0,
    captureNetwork: false,
    captureNavigation: false,
    fetchImpl: async (_, init) => {
      uploads.push(strFromU8(gunzipSync(new Uint8Array(await new Response(init?.body).arrayBuffer()))))
      return new Response(null, { status: 202 })
    },
    ...options,
  })
  try {
    act(replay)
    await delay(0)
  } finally {
    await replay.stop()
  }
  const events = uploads.flatMap((body) => (JSON.parse(body) as ChunkEnvelope).events)
  expect(events.some((event) => event.type === EventType.FullSnapshot)).toBe(true)
  return { events, body: uploads.join('\n') }
}

it.each([undefined, false])('masks form values independently of text masking (maskAllText %s)', async (maskAllText) => {
  document.body.innerHTML = `
    <input type="radio" name="group" value="sampleA" checked>
    <input type="radio" name="group" value="sampleB">
    <input type="checkbox" value="sampleC" checked aria-checked="true" data-checked="true" data-state="checked">
    <input type="hidden" value="sampleD">
    <input value="sampleE">
    <select><option value="sampleF">Label</option></select>
    `
  const { body, events } = await recordUpload(
    () => {
      for (const input of document.querySelectorAll('input, option')) {
        input.setAttribute('value', 'sampleUpdate')
        if (input instanceof HTMLInputElement && input.matches('[type=radio], [type=checkbox]')) {
          input.click()
          input.checked = true
          input.toggleAttribute('checked')
          input.setAttribute('aria-checked', 'false')
          input.setAttribute('data-state', 'unchecked')
        }
      }
      document.body.insertAdjacentHTML('beforeend', '<input type="checkbox" value="sampleAdded" checked>')
    },
    maskAllText === undefined ? {} : { maskAllText }
  )
  expect(body).not.toContain('sample')
  expect(body).toContain('"value":"************"')
  expect(body).toContain('"value":"***********"')
  expect(body).not.toMatch(/checked/iu)
  expect(events.map((event) => event.data)).not.toContainEqual(expect.objectContaining({ source: IncrementalSource.Input }))
})

it('preserves unrelated values in snapshots and mutations', async () => {
  document.body.innerHTML = '<progress value="40" max="100"></progress><meter value="0.5"></meter><ol><li value="5"></li></ol>'
  const { body } = await recordUpload(() => {
    document.querySelector('progress')?.setAttribute('value', '50')
  })
  for (const value of ['40', '0.5', '5', '50']) {
    expect(body).toContain(`"value":"${value}"`)
  }
})

it('keeps form values when input masking is disabled', async () => {
  document.body.innerHTML = '<input type="checkbox" value="visible" checked>'
  const { body } = await recordUpload(
    () => {
      document.querySelector('input')?.setAttribute('value', 'updated')
      document.querySelector('input')?.click()
    },
    { maskAllInputs: false }
  )
  expect(body).toContain('"checked":true')
  expect(body).toContain('"isChecked":false')
  expect(body).toContain('"value":"visible"')
  expect(body).toContain('"value":"updated"')
})

it('hides both sides of checked-state flags and implicit option values when visible text is enabled', async () => {
  document.body.innerHTML = `
    <label for="one"><span>Choice</span></label>
    <input id="one" type="checkbox" checked data-headlessui-state="checked">
    <input type="checkbox" data-headlessui-state="" data-state="">
    <select><option>fixtureInitial</option><option value="explicit">Visible label</option></select>
    <p class="private">fixtureSelective</p>`
  const { body, events } = await recordUpload(
    () => {
      document.querySelector('span')?.click()
      document.querySelector('#one')?.setAttribute('data-headlessui-state', '')
      const option = document.querySelector('option')
      if (option?.firstChild) {
        option.firstChild.textContent = 'fixtureUpdate'
        option.setAttribute('selected', '')
        option.insertAdjacentHTML('afterend', '<option>fixtureAdded</option>')
      }
    },
    { maskAllText: false, maskTextSelector: '.private' }
  )
  expect(body).not.toMatch(/fixture|data-headlessui-state|data-state|"selected"|checked/iu)
  expect(body).toContain('Visible label')
  expect(events.map((event) => event.data)).not.toContainEqual(expect.objectContaining({ source: IncrementalSource.MouseInteraction }))
})

it('scrubs automatic errors, rejections and opt-in console arguments before upload', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { body, events } = await recordUpload(
      () => {
        const error = new Error('password=fixtureA')
        error.stack = 'Error: password=fixtureA\n    at run (/auth.js?q="fixtureB":2:3)'
        window.dispatchEvent(new ErrorEvent('error', { error, message: error.message, filename: '/app.js?q=fixtureC' }))
        window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: { password: 'fixtureD' } }))
        window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'api_key=fixtureE' }))
        window.dispatchEvent(
          Object.assign(new Event('unhandledrejection'), {
            reason: { message: 'password=fixtureI', stack: 'Error: cookie=fixtureJ', extra: 'fixtureK' },
          })
        )
        console.warn('cookie=fixtureF', { password: 'fixtureG' }, 'GET checkout?code=<fixtureH>', 'ok')
      },
      { captureConsole: true }
    )
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
      {
        tag: CustomTag.Error,
        payload: {
          message: '[Scrubbed]',
          stack: '[Scrubbed]\n    at run (http://localhost:3000/auth.js:2:3)',
          source: 'http://localhost:3000/app.js',
        },
      },
      { tag: CustomTag.Error, payload: { message: '[object Object]' } },
      { tag: CustomTag.Error, payload: { message: '[Scrubbed]' } },
      {
        tag: CustomTag.Error,
        payload: { message: '[Scrubbed]', stack: '[Scrubbed]' },
      },
      {
        tag: CustomTag.Console,
        payload: {
          level: 'warn',
          args: Array<string>(4).fill('[Scrubbed]'),
        },
      },
    ])
  } finally {
    warn.mockRestore()
  }
})

it('scrubs reported errors even with URL redaction disabled', async () => {
  const { events, body } = await recordUpload(
    (replay) => {
      replay.captureError('password=fixtureValue')
      replay.captureError('GET /items?page=2')
    },
    { redactUrlPatterns: [] }
  )
  expect(body).not.toContain('fixtureValue')
  expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
    { tag: CustomTag.Error, payload: { message: '[Scrubbed]' } },
    { tag: CustomTag.Error, payload: { message: 'GET /items?page=2' } },
  ])
})

it('withholds text when the configured scrubber throws', async () => {
  const { events, body } = await recordUpload(
    (replay) => {
      replay.captureError('fixtureValue')
    },
    {
      scrubber: {
        scrubText() {
          throw new Error('unavailable')
        },
      },
    }
  )
  expect(body).not.toContain('fixtureValue')
  expect(events.map((event) => event.data)).toContainEqual({ tag: CustomTag.Error, payload: { message: '[Scrubbed]' } })
})

it('keeps URL and scrubbing decisions separate across console fields and substitutions', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { body, events } = await recordUpload(
      () => {
        console.warn({ url: '/foo?q=abc', password: 'my fixtureA' })
        console.warn({ url: '/foo?q="abc def"&code=fixtureB' })
        console.warn({ password: 123456, 'http.url': 'password=fixtureC', count: 2 })
        console.warn('password=%s', 'fixtureD')
        console.warn('count=%d', 42)
        console.warn({ url: '/items?q=fixtureE', padding: 'x'.repeat(1024) })
      },
      { captureConsole: true }
    )
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual(
      [
        [JSON.stringify({ url: 'http://localhost:3000/foo' })],
        [JSON.stringify({ url: 'http://localhost:3000/foo' })],
        ['[Scrubbed]'],
        ['[Scrubbed]', '[Scrubbed]'],
        ['count=%d', '42'],
        ['[Omitted]'],
      ].map((args) => ({ tag: CustomTag.Console, payload: { level: 'warn', args } }))
    )
  } finally {
    warn.mockRestore()
  }
})

it('never echoes a custom pattern match in error or console text', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { events } = await recordUpload(
      (replay) => {
        replay.captureError({ message: 'PIN 123456', stack: 'Error: PIN 123456\n    at run (/app.js:1:2)' })
        console.warn('123456')
        console.warn({ count: 123456, '123456': 'private' })
      },
      { captureConsole: true, scrubber: new LogfireAttributeScrubber(['\\d{6}']) }
    )
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
      { tag: CustomTag.Error, payload: { message: '[Scrubbed]', stack: '[Scrubbed]\n    at run (/app.js:1:2)' } },
      { tag: CustomTag.Console, payload: { level: 'warn', args: ['[Scrubbed]'] } },
      { tag: CustomTag.Console, payload: { level: 'warn', args: ['[Scrubbed]'] } },
    ])
  } finally {
    warn.mockRestore()
  }
})

it('keeps console substitutions when scrubbing is off and tests each URL against the configured patterns', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { events } = await recordUpload(
      () => {
        console.warn('password=%s', 'visible', { url: '/public?x=a', more: '/private?code=fixture' })
      },
      { captureConsole: true, scrubber: NoopScrubber, redactUrlPatterns: [/^\/private/u] }
    )
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
      {
        tag: CustomTag.Console,
        payload: {
          level: 'warn',
          args: ['password=%s', 'visible', JSON.stringify({ url: '/public?x=a', more: 'http://localhost:3000/private' })],
        },
      },
    ])
  } finally {
    warn.mockRestore()
  }
})

it('scrubs each multiline exception and cause without dropping stack locations', async () => {
  const { body, events } = await recordUpload((replay) => {
    const error = new Error('password:\nfixtureA')
    error.stack =
      "Error: password:\nfixtureA\n    at run (/app.js?filters=['a', 'b']&code=fixtureB:2:4)\nCaused by: api_key=\nfixtureC\nread@https://cdn.test/a.js:3:4"
    replay.captureError(error)
    replay.captureError("GET /items?filters=['a','b']&code=fixtureD")
  })
  expect(body).not.toContain('fixture')
  expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
    {
      tag: CustomTag.Error,
      payload: {
        message: '[Scrubbed]',
        stack: '[Scrubbed]\n    at run (http://localhost:3000/app.js:2:4)\n[Scrubbed]\nread@https://cdn.test/a.js:3:4',
      },
    },
    { tag: CustomTag.Error, payload: { message: 'GET http://localhost:3000/items' } },
  ])
})

it('withholds console calls with sensitive labels anywhere in the argument list', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { body, events } = await recordUpload(
      () => {
        console.warn('password:', 'fixtureA')
        console.warn('%s=%s', 'password', 'fixtureB')
        console.warn('x'.repeat(1024) + ' password=%s', 'fixtureC')
        console.warn('GET /items?code=%s', 'fixtureD')
        console.warn('count: %d', 42)
      },
      { captureConsole: true }
    )
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual(
      [
        ['[Scrubbed]', '[Scrubbed]'],
        ['[Scrubbed]', '[Scrubbed]', '[Scrubbed]'],
        ['[Scrubbed]', '[Scrubbed]'],
        ['[Scrubbed]', '[Scrubbed]'],
        ['count: %d', '42'],
      ].map((args) => ({ tag: CustomTag.Console, payload: { level: 'warn', args } }))
    )
  } finally {
    warn.mockRestore()
  }
})

it('fails closed with an older attribute-only scrubber', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const legacy = { scrubValue: NoopScrubber.scrubValue.bind(NoopScrubber) }
    const { body, events } = await recordUpload(
      (replay) => {
        replay.captureError('PIN 123456')
        console.warn({ password: 'fixtureA' })
      },
      {
        captureConsole: true,
        // @ts-expect-error JavaScript callers may supply a pre-scrubText SDK.
        scrubber: legacy,
      }
    )
    expect(body).not.toContain('fixtureA')
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
      { tag: CustomTag.Error, payload: { message: '[Scrubbed]' } },
      { tag: CustomTag.Console, payload: { level: 'warn', args: ['[Scrubbed]'] } },
    ])
  } finally {
    warn.mockRestore()
  }
})

it('protects label and value pairs inside one console argument and across URLs and arguments', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { body, events } = await recordUpload(
      () => {
        console.warn('GET /x?password=', 'fixtureA')
        console.warn({ name: 'password', value: 'fixtureB' })
        console.warn([['password', 'fixtureC']])
        console.warn('{"url":"/x?code=%s"}', 'fixtureD')
        console.warn(['GET /x?password=', 'fixtureE'])
      },
      { captureConsole: true }
    )
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom)).toHaveLength(5)
  } finally {
    warn.mockRestore()
  }
})

it('keeps secrets out of message copies that look like frames', async () => {
  const { body, events } = await recordUpload((replay) => {
    for (const message of ['password=fixtureA @https://a.com/file.js:10:5', 'password:\n    at fixtureB (/app.js:1:2)']) {
      replay.captureError({ message, stack: `Error: ${message}\n    at load (/app.js:3:4)` })
    }
    replay.captureError('GET /x?password= fixtureC')
  })
  expect(body).not.toContain('fixture')
  expect(
    events
      .filter((event) => event.type === EventType.Custom)
      .map((event) => event.data)
      .slice(0, 2)
  ).toEqual(
    Array.from({ length: 2 }, () => ({
      tag: CustomTag.Error,
      payload: { message: '[Scrubbed]', stack: '[Scrubbed]\n    at load (/app.js:3:4)' },
    }))
  )
})

it('checks each URL policy independently, including quoted credentials without queries', async () => {
  const { body, events } = await recordUpload(
    (replay) => {
      replay.captureError('GET /public?x= then /private?code=fixtureA')
      replay.captureError("fetch('https://john:fixtureB@private.test/path')")
    },
    { redactUrlPatterns: [/^\/private\?code=fixtureA$/u, /^https:\/\/john:fixtureB@private\.test\/path$/u] }
  )
  expect(body).not.toContain('fixture')
  expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
    { tag: CustomTag.Error, payload: { message: 'GET /public?x= then http://localhost:3000/private' } },
    { tag: CustomTag.Error, payload: { message: "fetch('https://private.test/path')" } },
  ])
})

it('checks original query labels and formatted console context before removing URLs', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { body, events } = await recordUpload(
      (replay) => {
        replay.captureError('GET /x?password=\nfixtureA')
        console.warn('GET /x?password', 'fixtureB')
        console.warn('pass%s=%s', 'word', 'fixtureC')
        console.warn('%s%s: %s', 'pass', 'word', 'fixtureD')
        console.warn('pass%cword=%s', 'color: red', 'fixtureE')
        console.warn(['GET /x?password', 'fixtureF'])
        console.warn('GET /x?pin_label', 'fixtureG')
        console.warn('api', 'key', 'fixtureH')
        console.warn('GET /x?code=', 'fixtureI')
        console.warn(['GET /x?code=', 'fixtureJ'])
        console.warn('GET /x?q=hello%20world', 'status 404')
      },
      { captureConsole: true, scrubber: new LogfireAttributeScrubber(['pin_label']) }
    )
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
      { tag: CustomTag.Error, payload: { message: '[Scrubbed]' } },
      ...[2, 3, 4, 3, 1, 2, 3, 2, 1].map((length) => ({
        tag: CustomTag.Console,
        payload: { level: 'warn', args: Array<string>(length).fill('[Scrubbed]') },
      })),
      { tag: CustomTag.Console, payload: { level: 'warn', args: ['GET http://localhost:3000/x', 'status 404'] } },
    ])
  } finally {
    warn.mockRestore()
  }
})

it('recognizes the message in an automatic stack despite a browser prefix', async () => {
  const { body, events } = await recordUpload(() => {
    const error = new Error('password:\n    at fixture (/app.js:1:2)')
    error.stack = `Error: ${error.message}\n    at load (/app.js:3:4)`
    window.dispatchEvent(new ErrorEvent('error', { error, message: `Uncaught Error: ${error.message}` }))
  })
  expect(body).not.toContain('fixture')
  expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
    { tag: CustomTag.Error, payload: { message: '[Scrubbed]', stack: '[Scrubbed]\n    at load (/app.js:3:4)' } },
  ])
})

it('does not inject private page paths into relative URLs in error or console text', async () => {
  const initial = location.href
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    history.replaceState(null, '', '/reset/fixtureA/fixtureB')
    const { body, events } = await recordUpload(
      (replay) => {
        replay.captureError('GET ?code=fixtureC')
        console.warn('GET #code=fixtureD')
        replay.captureError('GET checkout?code=fixtureE')
      },
      { captureConsole: true, transformUrl: (url) => url.replace(/\/reset\/.*/u, '/reset') }
    )
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
      { tag: CustomTag.Error, payload: { message: 'GET http://localhost:3000/' } },
      { tag: CustomTag.Console, payload: { level: 'warn', args: ['GET http://localhost:3000/'] } },
      { tag: CustomTag.Error, payload: { message: 'GET http://localhost:3000/checkout' } },
    ])
  } finally {
    history.replaceState(null, '', initial)
    warn.mockRestore()
  }
})

it('preserves unchanged JSON text and large integer literals with scrubbing off', async () => {
  const message = ' [ 9007199254740993, "password", "a\\nb" ]'
  const { events } = await recordUpload(
    (replay) => {
      replay.captureError(message)
    },
    { scrubber: NoopScrubber, redactUrlPatterns: [] }
  )
  expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
    { tag: CustomTag.Error, payload: { message } },
  ])
})

it('preserves frame locations for percent-encoded queries and drops shadowed JSON fields', async () => {
  const { body, events } = await recordUpload((replay) => {
    replay.captureError({ message: 'boom', stack: 'Error: boom\n    at run (/app?foo=%cd:1:2)' })
    replay.captureError(String.raw`{"a":"pass\u0077ord=fixtureA","a":0}`)
    replay.captureError(String.raw`{"a":"xyz\u003fcode=fixtureB","a":0}`)
  })
  expect(body).not.toContain('fixture')
  expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
    { tag: CustomTag.Error, payload: { message: 'boom', stack: 'Error: boom\n    at run (http://localhost:3000/app:1:2)' } },
    ...Array.from({ length: 2 }, () => ({ tag: CustomTag.Error, payload: { message: '{"a":0}' } })),
  ])
})

it('reuses sanitized messages in stacks even when only the URL or length changed', async () => {
  const { events, body } = await recordUpload((replay) => {
    for (const message of [
      String.raw`{"url":"\/x?code=fixtureA"}`,
      String.raw`{"url":"xyz\u003fcode=fixtureB"}`,
      'x'.repeat(1024) + '\npassword:\n    at fixtureC (/app.js:1:2)',
      'failed\n    at https://api.test/path?code=id:123:456',
    ]) {
      replay.captureError({ message, stack: 'Error: ' + message + '\n    at load (/app.js:3:4)' })
    }
  })
  expect(body).not.toMatch(/fixture|123:456/u)
  const errors = events.filter((event) => event.type === EventType.Custom)
  expect(errors).toHaveLength(4)
  for (const event of errors) {
    const { payload } = event.data as { payload: { message: string; stack: string } }
    expect(payload.stack).toBe('Error: ' + payload.message + '\n    at load (/app.js:3:4)')
  }
})

it('preserves headerless Safari and Firefox frames after masking multiline messages', async () => {
  const stack = 'global code@https://app.test/auth.js:1:2\nget token@https://app.test/auth.js:2:4\nload@https://app.test/run.js:3:5'
  const { events } = await recordUpload((replay) => {
    replay.captureError({ message: 'password:\nfixture', stack })
  })
  expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
    { tag: CustomTag.Error, payload: { message: '[Scrubbed]', stack } },
  ])
})

it('enforces configured patterns across JSON fields regardless of sibling edits', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { events, body } = await recordUpload(
      (replay) => {
        for (const sibling of [{}, { url: '/x?q=1' }, { password: 'omitted' }]) {
          const obj = { pin: 'fixture', ...sibling }
          console.warn(obj)
          replay.captureError(JSON.stringify(obj))
        }
      },
      { captureConsole: true, scrubber: new LogfireAttributeScrubber(['"pin":"[^"]+"']) }
    )
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom)).toHaveLength(6)
  } finally {
    warn.mockRestore()
  }
})

it('keeps harmless substitutions when a complete URL is independently redacted', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { events } = await recordUpload(
      () => {
        console.warn('Fetching %s', 'https://api.test/items?page=1')
        console.warn('%cLoaded /dashboard?tab=1', 'color: blue')
        console.warn('Step %d: GET /items?page=1', 2)
        console.warn('param x?:', 'number')
      },
      { captureConsole: true }
    )
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual(
      [
        ['Fetching %s', 'https://api.test/items'],
        ['%cLoaded http://localhost:3000/dashboard', 'color: blue'],
        ['Step %d: GET http://localhost:3000/items', '2'],
        ['param x?:', 'number'],
      ].map((args) => ({ tag: CustomTag.Console, payload: { level: 'warn', args } }))
    )
  } finally {
    warn.mockRestore()
  }
})

it.each([true, false])('handles unsafe console objects without calling getters (controls enabled %s)', async (enabled) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const getter = vi.fn<() => string>(() => 'fixture')
  const cyclic: unknown[] = []
  cyclic.push(cyclic)
  try {
    const { events, body } = await recordUpload(
      () => {
        console.warn('Loaded:', cyclic)
        console.warn('Loaded:', {
          get x() {
            return getter()
          },
        })
        console.warn('Loaded:', { big: 'x'.repeat(2048) })
        console.warn('Handler:', () => 42)
      },
      { captureConsole: true, ...(enabled ? {} : { scrubber: NoopScrubber, redactUrlPatterns: [] }) }
    )
    expect(getter).not.toHaveBeenCalled()
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual(
      [
        ...Array.from({ length: 3 }, () => (enabled ? ['[Scrubbed]', '[Scrubbed]'] : ['Loaded:', '[Omitted]'])),
        ['Handler:', '[Function]'],
      ].map((args) => ({ tag: CustomTag.Console, payload: { level: 'warn', args } }))
    )
  } finally {
    warn.mockRestore()
  }
})

it('masks cleared textarea children and omits choice interactions while retaining widget updates', async () => {
  document.body.innerHTML = `
    <textarea>fixtureDefault</textarea>
    <div role="dialog" data-state="open" data-headlessui-state="open"></div>
    <input type="radio" data-selected="true">
    <div role="checkbox" data-selected="true"></div>
    <div role="option" aria-selected="true"><span>Choice</span></div>
    <div role="menuitemradio" aria-checked="true"></div>
    <div role="menuitemcheckbox" aria-checked="true"></div>`
  const textarea = document.querySelector('textarea')
  if (textarea === null) {
    throw new Error('Missing textarea')
  }
  textarea.value = ''
  const { events, body } = await recordUpload(
    () => {
      for (const node of document.querySelectorAll<HTMLElement>('input,[role]:not([role="dialog"]),span')) {
        node.click()
        if (node.localName !== 'span') {
          node.setAttribute('data-selected', 'false')
        }
      }
      const dialog = document.querySelector('[role="dialog"]')
      if (dialog === null) {
        throw new Error('Missing dialog')
      }
      dialog.removeAttribute('data-state')
      dialog.setAttribute('data-headlessui-state', 'closed')
    },
    { maskAllText: false }
  )
  expect(body).not.toMatch(/fixture|data-selected|aria-selected|aria-checked/u)
  expect(body).toContain('"data-state":null')
  expect(body).toContain('"data-headlessui-state":"closed"')
  expect(events.map((event) => event.data)).not.toContainEqual(expect.objectContaining({ source: IncrementalSource.MouseInteraction }))
})

it.each([true, false])('uses text masking for button labels in snapshots and typeless mutations (maskAllText %s)', async (maskAllText) => {
  document.body.innerHTML = ['submit', 'reset', 'button'].map((type) => `<input type="${type}" value="Pay${type}">`).join('')
  const { body } = await recordUpload(
    () => {
      for (const node of document.querySelectorAll('input')) {
        node.setAttribute('value', 'Update' + node.type)
        node.dispatchEvent(new Event('change', { bubbles: true }))
      }
    },
    { maskAllText, maskAllInputs: !maskAllText }
  )
  for (const type of ['submit', 'reset', 'button']) {
    expect(body.includes('Pay' + type)).toBe(!maskAllText)
    expect(body.includes('Update' + type)).toBe(!maskAllText)
  }
})

it('removes query tails after quoted path keys, lists and numeric substitutions', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    const { events, body } = await recordUpload(
      (replay) => {
        replay.captureError("GET '/items('123')?code=fixture'")
        replay.captureError("GET 'https://a.com/x?filters=a','b','c'&code=fixture'")
        console.warn('GET /items?code=%d0', 12345)
        console.warn('GET /items?code=%fa', 12345)
        console.warn('GET /items?code=%cd')
      },
      { captureConsole: true }
    )
    expect(body).not.toContain('fixture')
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
      { tag: CustomTag.Error, payload: { message: "GET 'http://localhost:3000/items('123')'" } },
      { tag: CustomTag.Error, payload: { message: "GET 'https://a.com/x'" } },
      ...Array.from({ length: 2 }, () => ({ tag: CustomTag.Console, payload: { level: 'warn', args: ['[Scrubbed]', '[Scrubbed]'] } })),
      { tag: CustomTag.Console, payload: { level: 'warn', args: ['GET http://localhost:3000/items'] } },
    ])
  } finally {
    warn.mockRestore()
  }
})

it.each(['', 'a', 'longChoice'])('hides the selected value %j and direct changes in uploaded replay', async (initial) => {
  document.body.innerHTML =
    '<label for="pick">Pick</label><select id="pick"><option value="">None</option><option value="a">A</option><option value="longChoice">B</option></select>'
  const select = document.querySelector('select') as HTMLSelectElement
  select.value = initial
  select.scrollTop = 42
  const { events, body } = await recordUpload(() => {
    document.querySelector('label')?.click()
    select.click()
    select.value = initial === 'a' ? 'longChoice' : 'a'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    select.setAttribute('value', 'updatedChoice')
    select.selectedOptions[0]?.setAttribute('selected', '')
    select.selectedOptions[0]?.setAttribute('value', 'newChoice')
    select.dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  expect(body.match(/"value":"[^"]*"/gu)).toEqual(Array(4).fill('"value":"***"'))
  expect(body).not.toMatch(/Choice|rr_scrollTop|"selected"/u)
  for (const source of [IncrementalSource.Input, IncrementalSource.MouseInteraction, IncrementalSource.Scroll]) {
    expect(events.map((event) => event.data)).not.toContainEqual(expect.objectContaining({ source }))
  }
})

it('preserves select changes when input masking is disabled', async () => {
  document.body.innerHTML = '<select><option value="initialChoice">A</option><option value="nextChoice">B</option></select>'
  const select = document.querySelector('select') as HTMLSelectElement
  const { events, body } = await recordUpload(
    () => {
      select.value = 'nextChoice'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    },
    { maskAllInputs: false }
  )
  expect(body).toContain('"value":"initialChoice"')
  expect(events.map((event) => event.data)).toContainEqual(expect.objectContaining({ source: IncrementalSource.Input, text: 'nextChoice' }))
})

it('removes credentials with apostrophes from automatic errors and their stacks', async () => {
  const { body, events } = await recordUpload(() => {
    const error = new Error("GET 'https://alice:fixture'@api.example.test/x' failed")
    error.stack = `Error: ${error.message}\n    at load (/app.js:3:4)`
    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }))
  })
  expect(body).not.toContain('fixture')
  const message = "GET 'https://api.example.test/x' failed"
  expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
    { tag: CustomTag.Error, payload: { message, stack: `Error: ${message}\n    at load (/app.js:3:4)` } },
  ])
})

it('records one event when a scrubbing callback logs to the captured console', async () => {
  let calls = 0
  const scrubber = new LogfireAttributeScrubber([], () => {
    calls++
    console.log('callback ran for password')
    return 'hidden'
  })
  const { events } = await recordUpload(
    (replay) => {
      replay.captureError(new Error('password=sample'))
    },
    { captureConsole: true, scrubber }
  )
  expect(calls).toBe(1)
  const custom = events.filter((event) => event.type === EventType.Custom).map((event) => (event.data as { tag: string }).tag)
  expect(custom).toEqual([CustomTag.Error])
})

it('masks the copied choice of a customizable select when text is visible', async () => {
  document.body.innerHTML = '<div><selectedcontent>sampleChoice</selectedcontent><p>visible</p></div>'
  const { body } = await recordUpload(() => undefined, { maskAllText: false })
  expect(body).toContain('visible')
  expect(body).not.toContain('sampleChoice')
})

it('masks button values with visible text settings on every element that has a button type', async () => {
  document.body.innerHTML = `
    <button type="submit" value="sampleA">Go</button><button value="sampleB">Go</button>
    <x-button type="button" value="sampleC"></x-button><textarea type="submit">sampleD</textarea>`
  const act = () => {
    document.querySelector('button')?.setAttribute('value', 'sampleE')
  }
  const { body } = await recordUpload(act)
  expect(body).not.toContain('sample')
  const visible = await recordUpload(act, { maskAllText: false })
  expect(visible.body).toContain('sampleB')
  expect(visible.body).not.toContain('sampleD')
})

it('masks the values of custom elements like those of inputs', async () => {
  document.body.innerHTML =
    '<text-field type="password" value="sampleA" current-value="sampleB" model-value="sampleF" modelvalue="sampleG"></text-field><li value="3">visible</li>'
  const act = () => {
    document.querySelector('text-field')?.setAttribute('value', 'sampleC')
    document.querySelector('text-field')?.setAttribute('current-value', 'sampleD')
    document.querySelector('text-field')?.setAttribute('model-value', 'sampleH')
    document.body.insertAdjacentHTML('beforeend', '<text-field value="sampleE"></text-field>')
  }
  const masked = await recordUpload(act, { maskAllText: false })
  expect(masked.body).not.toContain('sample')
  expect(masked.body).toContain('"value":"*******"')
  expect(masked.body).toContain('"value":"3"')
  document.body.innerHTML = '<text-field value="sampleA"></text-field>'
  const kept = await recordUpload(() => undefined, { maskAllInputs: false })
  expect(kept.body).toContain('sampleA')
})

it.each([2, 8, 9, 30, 49, 51, 60])('reads the whole URL when a length limit falls %i characters into it', async (room) => {
  const url = 'https://' + 'fixture'.repeat(6) + '@git.example.test/a.git'
  const pad = (limit: number) => 'x'.repeat(limit - room - 1) + ' '
  const { body, events } = await recordUpload(
    (replay) => {
      const error = new Error(pad(1024) + url + ' and more')
      error.stack = 'Error: other\n' + pad(8192 - 13) + url + '\n    at run (/app.js:1:2)'
      replay.captureError(error)
      console.warn(pad(1024) + url + ' and more')
    },
    { captureConsole: true }
  )
  expect(body).not.toContain('fix')
  const payloads = events.filter((event) => event.type === EventType.Custom).map((event) => (event.data as { payload: unknown }).payload)
  const { message, stack } = payloads[0] as { message: string; stack: string }
  const [argument] = (payloads[1] as { args: string[] }).args
  for (const [text, limit] of [
    [message, 1024],
    [stack, 8192],
    [argument, 1024],
  ] as const) {
    expect(text?.replace(/\.\.\.\(\+\d+ chars\)$/u, '').length).toBeLessThanOrEqual(limit)
  }
})

it('leaves out a very long word at the length limit and limits text with scrubbing off', async () => {
  const word = 'https://' + 'f'.repeat(100_000) + '@example.test/'
  const { events } = await recordUpload(
    (replay) => {
      replay.captureError(new Error('before ' + word))
      console.warn('y'.repeat(2000))
    },
    { captureConsole: true, scrubber: NoopScrubber, redactUrlPatterns: [] }
  )
  const payloads = events.filter((event) => event.type === EventType.Custom).map((event) => (event.data as { payload: unknown }).payload)
  expect(payloads[0]).toMatchObject({ message: `before ...(+${String(word.length)} chars)` })
  expect(payloads[1]).toMatchObject({ args: ['y'.repeat(1024) + '...(+976 chars)'] })
})

it('does not split a character at the console length limit', async () => {
  const { events } = await recordUpload(
    () => {
      console.warn('x'.repeat(1023) + '\u{1F600}' + 'y'.repeat(50))
    },
    { captureConsole: true }
  )
  expect(events.find((event) => event.type === EventType.Custom)?.data).toMatchObject({
    payload: { args: ['x'.repeat(1023) + '...(+52 chars)'] },
  })
})

it.each<[string, Partial<SessionReplayConfig>]>([
  ['https://user:fixture@h.test/s?filter={"id":7}&token=abc', { redactUrlPatterns: [/token=/u], scrubber: NoopScrubber }],
  ['https://user:fixture@h.test/s?name="fixture Doe"&token=abc', { redactUrlPatterns: [/token=/u], scrubber: NoopScrubber }],
  ['fixture 1111 2222', { redactUrlPatterns: [], scrubber: new LogfireAttributeScrubber(['fixture \\d{4} \\d{4}']) }],
])('gives custom patterns the complete line when a length limit falls inside %s', async (value, options) => {
  const room = value.startsWith('https') ? 34 : 13
  const { body } = await recordUpload(
    (replay) => {
      const error = new Error('x'.repeat(1024 - room) + ' ' + value)
      error.stack = 'Error: other\n' + 'x'.repeat(8192 - 13 - room) + ' ' + value + '\n    at run (/app.js:1:2)'
      replay.captureError(error)
      console.warn('x'.repeat(1024 - room) + ' ' + value)
    },
    { ...options, captureConsole: true }
  )
  expect(body).not.toContain('fixture')
})

it('masks custom elements whose names rrweb does not keep', async () => {
  document.body.innerHTML = '<text-field.v2 value="sampleA"></text-field.v2><div value="kept"></div>'
  const { body } = await recordUpload(() => {
    document.body.insertAdjacentHTML('beforeend', '<text-féld value="sampleB"></text-féld>')
  })
  expect(body).not.toContain('sample')
  expect(body).toContain('"value":"kept"')
})

it('limits a stack whose prefix grows when its URL is encoded', async () => {
  const { events } = await recordUpload((replay) => {
    const error = new Error('boom')
    error.stack = '/' + '\u6f22'.repeat(990) + '?a=b boom\n    at run (/app.js:1:2)'
    replay.captureError(error)
  })
  const data = events.find((event) => event.type === EventType.Custom)?.data as { payload: { stack: string } }
  expect(data.payload.stack.replace(/\.\.\.\(\+\d+ chars\)$/u, '').length).toBeLessThanOrEqual(8192)
})
