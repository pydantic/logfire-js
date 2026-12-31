import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import { expect, it } from 'vite-plus/test'

import { PerBatchExporter } from './PerBatchExporter'
import type { ResolveHeaders } from './PerBatchExporter'

it('asks for the headers again after a failed lookup, and keeps the first result for later retries', async () => {
  let lookups = 0
  const sent: Record<string, string>[] = []
  const exporter = new PerBatchExporter<
    string,
    { export: (batch: string, done: (result: ExportResult) => void) => void; shutdown: () => Promise<void> }
  >(
    (headers: ResolveHeaders) => ({
      export(_batch, done) {
        const attempt = async () => {
          await headers().catch(() => undefined)
          sent.push(await headers(), await headers())
          done({ code: ExportResultCode.SUCCESS })
        }
        attempt().catch(() => undefined)
      },
      shutdown: async () => Promise.resolve(),
    }),
    async () => {
      lookups += 1
      return lookups === 1 ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve({ lookup: String(lookups) })
    },
    30
  )

  const result = await new Promise<ExportResult>((resolve) => {
    exporter.export('batch', resolve)
  })

  expect(result).toEqual({ code: ExportResultCode.SUCCESS })
  expect(sent).toEqual([{ lookup: '2' }, { lookup: '2' }])
})
