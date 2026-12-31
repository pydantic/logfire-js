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
    <input type="radio" name="group" value="sampleA">
    <input type="radio" name="group" value="sampleB">
    <input type="checkbox" value="sampleC">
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
        }
      }
      document.body.insertAdjacentHTML('beforeend', '<input type="checkbox" value="sampleAdded">')
    },
    maskAllText === undefined ? {} : { maskAllText }
  )
  expect(body).not.toContain('sample')
  expect(body).toContain('"value":"************"')
  expect(body).toContain('"value":"***********"')
  expect(events.map((event) => event.data)).toContainEqual(
    expect.objectContaining({ source: IncrementalSource.Input, isChecked: true, text: '************' })
  )
})

it('keeps form values when input masking is disabled', async () => {
  document.body.innerHTML = '<input type="checkbox" value="visible">'
  const { body } = await recordUpload(
    () => {
      document.querySelector('input')?.setAttribute('value', 'updated')
    },
    { maskAllInputs: false }
  )
  expect(body).toContain('"value":"visible"')
  expect(body).toContain('"value":"updated"')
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
          args: ['[Scrubbed]', '{}', 'GET http://localhost:3000/checkout', 'ok'],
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
        scrubValue() {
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
        [JSON.stringify({ 'http.url': '[Scrubbed]', count: 2 })],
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
        console.warn('123456', { count: 123456, '123456': 'private' })
      },
      { captureConsole: true, scrubber: new LogfireAttributeScrubber(['\\d{6}']) }
    )
    expect(events.filter((event) => event.type === EventType.Custom).map((event) => event.data)).toEqual([
      { tag: CustomTag.Error, payload: { message: '[Scrubbed]', stack: '[Scrubbed]\n    at run (/app.js:1:2)' } },
      { tag: CustomTag.Console, payload: { level: 'warn', args: ['[Scrubbed]', JSON.stringify({ count: '[Scrubbed]' })] } },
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
