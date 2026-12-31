import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import { resourceFromAttributes } from '@opentelemetry/resources'
import type { ResourceMetrics } from '@opentelemetry/sdk-metrics'
import { AggregationTemporality, AggregationType } from '@opentelemetry/sdk-metrics'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import type { MetricWithAttribution } from 'web-vitals/attribution'

import { startBrowserMetrics } from './browserMetrics'

const sent = vi.hoisted(() => [] as { account: string | undefined; count: number }[])

// The selectors return the defaults of the OTLP exporter.
vi.mock('@opentelemetry/exporter-metrics-otlp-http', () => ({
  OTLPMetricExporter: class {
    private readonly headers: () => Promise<Record<string, string>>

    constructor(config: { headers: () => Promise<Record<string, string>> }) {
      this.headers = config.headers
    }

    export(batch: ResourceMetrics, done: (result: ExportResult) => void): void {
      const send = async () => {
        const { account } = await this.headers()
        for (const { dataPoints } of batch.scopeMetrics.flatMap(({ metrics }) => metrics)) {
          for (const { value } of dataPoints) {
            sent.push({ account, count: (value as { count: number }).count })
          }
        }
        done({ code: ExportResultCode.SUCCESS })
      }
      send().catch(() => undefined)
    }

    selectAggregation() {
      return { type: AggregationType.DEFAULT }
    }

    selectAggregationTemporality() {
      return AggregationTemporality.CUMULATIVE
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

beforeEach(() => {
  sent.length = 0
})

async function start(getAccount: () => string) {
  const runtime = await startBrowserMetrics(
    { metricExporterHeaders: () => ({ account: getAccount() }), metricUrl: 'https://proxy.example/metrics' },
    resourceFromAttributes({})
  )
  const recorder = runtime.createWebVitalsMetricRecorder({})
  return {
    record: () => {
      recorder.record({ name: 'LCP', rating: 'good', value: 1 } as MetricWithAttribution)
    },
    runtime,
  }
}

// The documentation tells applications to configure again for another account because of this.
it('repeats earlier totals for the account that a header callback returns after a flush', async () => {
  let account = 'north'
  const { record, runtime } = await start(() => account)
  record()
  await runtime.forceFlush()

  account = 'south'
  await runtime.forceFlush()

  expect(sent).toEqual([
    { account: 'north', count: 1 },
    { account: 'south', count: 1 },
  ])
  await runtime.shutdown()
})

it('starts new totals after a shutdown and a new start', async () => {
  const north = await start(() => 'north')
  north.record()
  await north.runtime.shutdown()

  const south = await start(() => 'south')
  south.record()
  await south.runtime.shutdown()

  expect(sent).toEqual([
    { account: 'north', count: 1 },
    { account: 'south', count: 1 },
  ])
})
