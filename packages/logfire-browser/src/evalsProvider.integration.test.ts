/** @vitest-environment jsdom */
/* eslint-disable import/first */
import { trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, WebTracerProvider } from '@opentelemetry/sdk-trace-web'
import { Case, Dataset } from 'logfire/evals'
import { afterEach, expect, it, vi } from 'vite-plus/test'

const sent = vi.hoisted(() => [] as string[])
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    export(spans: { name: string }[], done: (result: { code: number }) => void): void {
      sent.push(...spans.map(({ name }) => name))
      done({ code: 0 })
    }

    async shutdown(): Promise<void> {
      return Promise.resolve()
    }
  },
}))

import { configure } from './index'

afterEach(() => {
  trace.disable()
})

it('sends evals spans to Logfire when the application owns the global provider', async () => {
  const applicationExporter = new InMemorySpanExporter()
  trace.setGlobalTracerProvider(new WebTracerProvider({ spanProcessors: [new SimpleSpanProcessor(applicationExporter)] }))
  const cleanup = configure({ autoInstrumentations: false, captureGlobalErrors: false, traceUrl: 'https://proxy.example/traces' })

  await new Dataset({ cases: [new Case({ inputs: 1 })], name: 'd' }).evaluate(() => 1, { taskName: 'task' })
  await cleanup()

  expect(applicationExporter.getFinishedSpans()).toEqual([])
  expect(sent).toEqual(['execute {task}', 'case: {case_name}', 'evaluate {name}'])
})
