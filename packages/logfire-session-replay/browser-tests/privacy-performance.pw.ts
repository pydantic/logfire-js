import type * as Recorder from '../src/recorder'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

test('session replay privacy performance on large snapshots and mutations', async ({ page }) => {
  const url = 'http://127.0.0.1:4178/benchmark.html'
  await page.route(url, async (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }))
  await page.goto(url)
  const result = await page.evaluate(
    async (entry) => {
      const { startRecording } = (await import(entry)) as typeof Recorder
      let parent = document.body
      for (let i = 0; i < 32; i++) {
        parent = parent.appendChild(document.createElement('div'))
      }
      const rows = Array.from({ length: 5000 }, () => {
        const row = parent.appendChild(document.createElement('div'))
        row.dataset['state'] = 'open'
        return row
      })
      let snapshots = 0
      let updates = 0
      const recorder = startRecording({
        maskAllInputs: true,
        maskAllText: true,
        redactUrlPatterns: [],
        emit(event) {
          if (event.type === 2) {
            snapshots++
          }
          const data = event.data as { source?: number; attributes?: unknown[] }
          if (event.type === 3 && data.source === 0) {
            updates += data.attributes?.length ?? 0
          }
        },
      })
      const snapshotMs: number[] = []
      const mutationMs: number[] = []
      try {
        snapshots = 0
        for (let i = 0; i < 7; i++) {
          const start = performance.now()
          recorder.takeFullSnapshot()
          const middle = performance.now()
          for (const row of rows.slice(0, 1000)) {
            row.dataset['state'] = i % 2 === 0 ? 'closed' : 'open'
          }
          // Deliver the mutation observer callback before sampling.
          // eslint-disable-next-line no-await-in-loop
          await Promise.resolve()
          snapshotMs.push(middle - start)
          mutationMs.push(performance.now() - middle)
        }
      } finally {
        recorder.stop()
      }
      const median = (samples: number[]) => samples.sort((a, b) => a - b)[3]
      return { snapshots, updates, snapshotMs: median(snapshotMs), mutationMs: median(mutationMs) }
    },
    '/@fs/' + resolve(import.meta.dirname, '../src/recorder.ts')
  )
  // Wall time varies by host. The unit test enforces the ancestor lookup budget.
  console.log('Replay capture medians (ms)', result)
  expect(result.snapshots).toBe(7)
  expect(result.updates).toBe(7000)
})
