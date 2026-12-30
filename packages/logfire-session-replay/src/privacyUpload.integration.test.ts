/**
 * @vitest-environment jsdom
 */
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync, strFromU8 } from 'fflate'
import { afterEach, expect, it } from 'vitest'

import { startSessionReplay } from './index'
import { EventType, IncrementalSource } from './types'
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
