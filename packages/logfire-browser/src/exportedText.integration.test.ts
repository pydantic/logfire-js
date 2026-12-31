/**
 * @vitest-environment jsdom
 */
import type { ReadableSpan } from '@opentelemetry/sdk-trace-web'
import { afterEach, expect, test, vi } from 'vite-plus/test'

import { RECORDED_VALUES, SENSITIVE_RECORDINGS } from '../../logfire-api/src/__test__/sensitiveRecordings'
import * as logfire from './index'

const exported = vi.hoisted((): string[] => [])

vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    export(spans: ReadableSpan[], resultCallback: (result: { code: number }) => void): void {
      for (const { attributes, events, links, name, status } of spans) {
        exported.push(JSON.stringify([attributes, events.map((event) => [event.name, event.attributes]), links, name, status]))
      }
      resultCallback({ code: 0 })
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

let cleanup: (() => Promise<void>) | undefined

afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
})

async function exportedBy(run: () => void): Promise<string[]> {
  exported.length = 0
  cleanup = logfire.configureFrontend({
    autoInstrumentations: false,
    baseUrl: 'https://example.test',
    rum: { session: false, webVitals: false },
    scrubbing: {},
    token: 'frontend-token',
  })
  run()
  await cleanup()
  cleanup = undefined
  return [...exported]
}

test.each(SENSITIVE_RECORDINGS.map((recording) => [recording.name, recording] as const))(
  'recorded text in the browser: %s',
  async (_name, recording) => {
    const recorded = async (value: string) => {
      const spans = await exportedBy(() => {
        recording.record(logfire, value)
      })
      expect(spans).toHaveLength(1)
      expect(spans[0]).not.toContain(value)
      return spans
    }
    const first = await recorded(RECORDED_VALUES[0])
    expect(await recorded(RECORDED_VALUES[1])).toEqual(first)
  }
)
