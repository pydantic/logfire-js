/** @vitest-environment jsdom */
/* eslint-disable import/first */
import { trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, WebTracerProvider } from '@opentelemetry/sdk-trace-web'
import { Case, Dataset, getEvalsSpanProcessor, HasMatchingSpan } from 'logfire/evals'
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
  sent.length = 0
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

it('records evals and application spans in one tree with the evals processor on both providers', async () => {
  const provider = new WebTracerProvider({ spanProcessors: [getEvalsSpanProcessor()] })
  trace.setGlobalTracerProvider(provider)
  const cleanup = configure({
    autoInstrumentations: false,
    captureGlobalErrors: false,
    spanProcessors: [getEvalsSpanProcessor()],
    traceUrl: 'https://proxy.example/traces',
  })

  const report = await new Dataset({
    cases: [new Case({ inputs: 1 })],
    evaluators: ['execute {task}', 'application', 'missing'].map(
      (name) => new HasMatchingSpan({ evaluationName: name, query: { nameEquals: name } })
    ),
    name: 'd',
  }).evaluate(
    () => {
      provider.getTracer('application').startSpan('application').end()
      return 1
    },
    { taskName: 'task' }
  )
  await cleanup()

  const assertions = Object.entries(report.cases[0]?.assertions ?? {}).map(([name, { value }]) => [name, value])
  expect(Object.fromEntries(assertions)).toEqual({ application: true, 'execute {task}': true, missing: false })
})
