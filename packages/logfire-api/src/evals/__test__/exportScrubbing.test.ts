import { context as ContextAPI, propagation } from '@opentelemetry/api'
import { logs as LogsAPI } from '@opentelemetry/api-logs'
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { configureLogfireApi, logfireApiConfig } from '../../logfireApiConfig'
import { Case, ConfusionMatrixEvaluator, Contains, Dataset, Evaluator, waitForEvaluations, withOnlineEvaluation } from '../../evals'
import type { EvaluatorContext, EvaluatorOutput } from '../../evals'
import { withExportScrubbing } from './withExportScrubbing'
import { withMemoryLogExporter } from './withMemoryLogExporter'

class Returns extends Evaluator {
  static override evaluatorName = 'Returns'
  private readonly make: (ctx: EvaluatorContext) => EvaluatorOutput

  constructor(make: (ctx: EvaluatorContext) => EvaluatorOutput, name?: string) {
    super()
    this.make = make
    if (name !== undefined) {
      this.evaluationName = name
    }
  }

  evaluate(ctx: EvaluatorContext): EvaluatorOutput {
    return this.make(ctx)
  }
}

const boxed = (text: string): string => Object(text) as string

async function runOnline(evaluator: Evaluator, output: unknown = 'out', baggage: Record<string, string> = {}) {
  const run = withOnlineEvaluation(async () => Promise.resolve(output), { evaluators: [evaluator], target: 'task' })
  const active = propagation.createBaggage(Object.fromEntries(Object.entries(baggage).map(([key, value]) => [key, { value }])))
  return withExportScrubbing(async () => ContextAPI.with(propagation.setBaggage(ContextAPI.active(), active), async () => run()))
}

afterEach(() => {
  configureLogfireApi({ scrubbing: {} })
})

describe('evaluator results held in wrapper objects', () => {
  it.each<[string, () => EvaluatorOutput]>([
    ['a result', () => boxed('my password is hunter2')],
    ['a value with a reason', () => ({ reason: 'because', value: boxed('my password is hunter2') })],
    ['a named result', () => ({ Returns: boxed('my password is hunter2') })],
  ])('exports %s as one label', async (_name, make) => {
    const { logs } = await runOnline(new Returns(make))

    expect(logs.map((log) => [log.attributes['gen_ai.evaluation.name'], log.attributes['gen_ai.evaluation.score.label']])).toEqual([
      ['Returns', "[Scrubbed due to 'password']"],
    ])
  })

  it('exports a reason as text', async () => {
    const { logs } = await runOnline(new Returns(() => ({ reason: boxed('my password is hunter2'), value: true })))

    expect(logs.map((log) => log.attributes['gen_ai.evaluation.explanation'])).toEqual(["[Scrubbed due to 'password']"])
  })

  it('sorts wrapped numbers and booleans into scores and assertions', async () => {
    const evaluator = new Returns(() => ({ passed: Object(false) as boolean, score: Object(0.5) as number }))
    const dataset = new Dataset({ cases: [new Case({ inputs: 1 })], evaluators: [evaluator], name: 'd' })

    const { result } = await withExportScrubbing(async () => dataset.evaluate(() => 1))

    expect(result.cases[0]?.scores['score']?.value).toBe(0.5)
    expect(result.cases[0]?.assertions['passed']?.value).toBe(false)
    expect(result.cases[0]?.labels).toEqual({})
  })
})

describe('baggage on online evaluation records', () => {
  const manyMatches = JSON.stringify(Array.from({ length: 300 }, () => 'a ssn'))

  it('does not repeat the work for an entry with many matches on every record', async () => {
    let calls = 0
    configureLogfireApi({
      scrubbing: {
        callback: () => {
          calls += 1
          return undefined
        },
      },
    })

    const { logs } = await runOnline(new Returns(() => ({ a: 1, b: 2, c: 3 })), 'out', { notes: manyMatches })

    expect(logs).toHaveLength(3)
    expect(calls).toBe(303)
  })

  it('applies a replacement from the scrubbing callback once', async () => {
    configureLogfireApi({ scrubbing: { callback: ({ value }) => `hash(${String(value)})` } })

    const { logs } = await runOnline(new Returns(() => 1), 'out', { user_session: 'abc' })

    expect(logs[0]?.attributes['user_session']).toBe('hash(abc)')
  })

  it('records one scrubbing note per entry', async () => {
    const { logs } = await runOnline(new Returns(() => 1), 'out', { notes: manyMatches, plan: 'pro', user_session: 'abc' })

    expect(logs[0]?.attributes['notes']).toBe("[Scrubbed due to 'ssn']")
    expect(logs[0]?.attributes['plan']).toBe('pro')
    expect(logs[0]?.attributes['user_session']).toBe("[Scrubbed due to 'session']")
    expect(JSON.parse(logs[0]?.attributes['logfire.scrubbed'] as string)).toEqual([
      { matched_substring: 'ssn', path: ['attributes', 'notes'] },
      { matched_substring: 'session', path: ['attributes', 'user_session'] },
    ])
  })

  it('keeps entries that the application declared safe', async () => {
    configureLogfireApi({ scrubbing: { safeKeys: ['user_session'] } })

    const { logs } = await runOnline(new Returns(() => 1), 'out', { user_session: 'abc' })

    expect(logs[0]?.attributes['user_session']).toBe('abc')
  })
})

describe('values exported away from the key that names them', () => {
  const caseSpanLabels = "[Scrubbed due to 'ssn']"

  it.each(['labels', 'metadata'] as const)('scrubs confusion matrix classes read from sensitive %s', async (from) => {
    const inputs = ['111-22-3333', '444-55-6666', '111-22-3333']
    const dataset = new Dataset<string, string>({
      cases: inputs.map((ssn) => new Case({ inputs: 'x', metadata: { employee_ssn: ssn } })),
      evaluators: [new Returns((ctx) => (ctx.metadata as { employee_ssn: string }).employee_ssn, 'employee_ssn')],
      name: 'd',
      reportEvaluators: [
        new ConfusionMatrixEvaluator({ expected: { from, key: 'employee_ssn' }, predicted: { from, key: 'employee_ssn' } }),
      ],
    })

    const { spans } = await withExportScrubbing(async () => dataset.evaluate(() => 'x'))

    const experiment = spans.find((span) => span.name === 'evaluate {name}')
    const [analysis] = JSON.parse(experiment?.attributes['logfire.experiment.analyses'] as string) as [Record<string, unknown>]
    expect(analysis['class_labels']).toEqual([caseSpanLabels, caseSpanLabels])
    expect(analysis['matrix']).toEqual([
      [2, 0],
      [0, 1],
    ])
  })

  it('keeps confusion matrix classes read from other keys', async () => {
    const dataset = new Dataset<string, string>({
      cases: [new Case({ inputs: 'x', metadata: { intent: 'password_reset' } })],
      name: 'd',
      reportEvaluators: [new ConfusionMatrixEvaluator({ expectedFrom: 'metadata', expectedKey: 'intent' })],
    })

    const { result } = await withExportScrubbing(async () => dataset.evaluate(() => 'refund'))

    expect(result.analyses).toMatchObject([{ class_labels: ['password_reset', 'refund'] }])
  })

  it('scrubs an online label whose result name is sensitive', async () => {
    const { logs } = await runOnline(new Returns(() => ({ employee_ssn: '111-22-3333', tone: 'polite' })))

    expect(logs.map((log) => log.attributes['gen_ai.evaluation.score.label'])).toEqual(["[Scrubbed due to 'ssn']", 'polite'])
  })

  it('scrubs an online reason whose result name is sensitive', async () => {
    const reason = 'found 111-22-3333'
    const { logs } = await runOnline(new Returns(() => ({ employee_ssn: { reason, value: true }, tone: { reason, value: true } })))

    expect(logs.map((log) => log.attributes['gen_ai.evaluation.explanation'])).toEqual(["[Scrubbed due to 'ssn']", reason])
  })

  it('asks the scrubbing callback about the value itself', async () => {
    const seen: unknown[] = []
    configureLogfireApi({
      scrubbing: {
        callback: ({ value }) => {
          seen.push(value)
          return /^\d{3}-/u.test(String(value)) ? { redacted: true } : value
        },
      },
    })

    const { logs } = await runOnline(new Returns(() => ({ employee_ssn: '111-22-3333' })))

    expect(logs[0]?.attributes['gen_ai.evaluation.score.label']).toBe('{"redacted":true}')
    expect(seen[0]).toBe('111-22-3333')
  })

  it('scrubs label text in the experiment averages', async () => {
    const labels = ['my password is hunter2', 'my password is swordfish', 'fine', 'fine']
    const dataset = new Dataset<string, string>({
      cases: labels.map((inputs) => new Case({ inputs })),
      evaluators: [new Returns((ctx) => ctx.inputs as string, 'topic')],
      name: 'd',
    })

    const { spans } = await withExportScrubbing(async () => dataset.evaluate(() => 'x'))

    const experiment = spans.find((span) => span.name === 'evaluate {name}')
    const metadata = JSON.parse(experiment?.attributes['logfire.experiment.metadata'] as string) as {
      averages: { labels: Record<string, unknown> }
    }
    expect(metadata.averages.labels).toEqual({ topic: { "[Scrubbed due to 'password']": 0.5, fine: 0.5 } })
    expect(JSON.stringify(experiment?.attributes)).not.toContain('hunter2')
  })

  it('keeps label shares apart when a scrubbing callback replaces them with objects', async () => {
    configureLogfireApi({ scrubbing: { callback: ({ value }) => ({ length: String(value).length }) } })
    const dataset = new Dataset<string, string>({
      cases: ['password a', 'password bb'].map((inputs) => new Case({ inputs })),
      evaluators: [new Returns((ctx) => ctx.inputs as string, 'topic')],
      name: 'd',
    })

    const { spans } = await withExportScrubbing(async () => dataset.evaluate(() => 'x'))

    const experiment = spans.find((span) => span.name === 'evaluate {name}')
    expect(JSON.parse(experiment?.attributes['logfire.experiment.metadata'] as string)).toMatchObject({
      averages: { labels: { topic: { '{"length":10}': 0.5, '{"length":11}': 0.5 } } },
    })
  })
})

describe('Contains reasons that are cut', () => {
  const filler = 'lorem ipsum '.repeat(20)

  it.each<[string, unknown, Contains]>([
    ['a long string', `${filler} the password is ${filler} hunter2`, new Contains({ value: 'absent' })],
    ['a long list', [filler, 'the password is', filler, 'hunter2'], new Contains({ value: 'absent' })],
    ['a long key', { [`${filler}password${filler}`]: 'hunter2' }, new Contains({ value: { [`${filler}password${filler}`]: 'x' } })],
    ['a lower-cased string', 'userIdToken hunter2', new Contains({ caseSensitive: false, value: 'absent' })],
  ])('scrubs the reason for %s', async (_name, output, evaluator) => {
    const { logs } = await runOnline(evaluator, output)

    expect(logs[0]?.attributes['gen_ai.evaluation.explanation']).toMatch(/^\[Scrubbed due to '(?:password|idtoken)'\]$/iu)
  })

  it('keeps the text of other reasons', async () => {
    const { logs } = await runOnline(new Contains({ value: 'absent' }), 'x'.repeat(200))

    expect(logs[0]?.attributes['gen_ai.evaluation.explanation']).toBe(
      `Output string "${'x'.repeat(49)}...${'x'.repeat(49)}" does not contain expected string "absent"`
    )
  })
})

describe('telemetry destinations', () => {
  it('sends results to the sink but not to a logger provider registered after the call', async () => {
    let delivered = 0
    let release = (): void => undefined
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    class Slow extends Evaluator {
      static override evaluatorName = 'Slow'
      async evaluate(): Promise<boolean> {
        await released
        return true
      }
    }
    const run = withOnlineEvaluation(async () => Promise.resolve('out'), {
      evaluators: [new Slow()],
      sink: ({ results }) => {
        delivered += results.length
      },
      target: 'task',
    })

    const first = await withMemoryLogExporter(async () => run())
    // Between two configurations no provider is registered, and a later one must not pick this up.
    await run()
    const next = new InMemoryLogRecordExporter()
    LogsAPI.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor(next)] }))
    try {
      release()
      await waitForEvaluations()
      expect(first.logs).toEqual([])
      expect(next.getFinishedLogRecords()).toEqual([])
      expect(delivered).toBe(2)
    } finally {
      LogsAPI.disable()
    }
  })

  it('stops exporting when the logger provider changes while an error handler runs', async () => {
    class Unserializable extends Returns {
      override toJSON(): Record<string, unknown> {
        return { size: 1n }
      }
    }
    const next = new InMemoryLogRecordExporter()
    let delivered = 0
    const run = withOnlineEvaluation(async () => Promise.resolve('out'), {
      evaluators: [new Unserializable(() => true), new Returns(() => true)],
      onError: async () => {
        await Promise.resolve()
        LogsAPI.disable()
        LogsAPI.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor(next)] }))
      },
      sink: ({ results }) => {
        delivered += results.length
      },
      target: 'task',
    })

    await withExportScrubbing(run)

    expect(next.getFinishedLogRecords()).toEqual([])
    expect(delivered).toBe(2)
  })

  it('starts evals spans on the configured tracer provider instead of the global one', async () => {
    const exporter = new InMemorySpanExporter()
    logfireApiConfig.tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    try {
      const { spans } = await withExportScrubbing(async () =>
        new Dataset({ cases: [new Case({ inputs: 1 })], name: 'd' }).evaluate(() => 1, { taskName: 'task' })
      )
      expect(spans).toEqual([])
      expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(['execute {task}', 'case: {case_name}', 'evaluate {name}'])
    } finally {
      logfireApiConfig.tracerProvider = undefined
    }
  })

  it('scrubs a recorded return value before any span processor sees it', async () => {
    const run = withOnlineEvaluation(async () => Promise.resolve({ password: 'hunter2', plan: 'pro' }), {
      evaluators: [new Returns(() => true)],
      extractArgs: ['api_key'],
      recordReturn: true,
      target: 'task',
    })

    const { spans } = await withMemoryLogExporter(async () => {
      await (run as (key: string) => Promise<unknown>)('abc')
      await waitForEvaluations()
    })

    const call = spans.find((span) => span.name === 'Calling task')
    expect(call?.attributes['return']).toBe(JSON.stringify({ password: "[Scrubbed due to 'password']", plan: 'pro' }))
    expect(JSON.parse(call?.attributes['logfire.scrubbed'] as string)).toEqual([
      { matched_substring: 'api_key', path: ['api_key'] },
      { matched_substring: 'password', path: ['attributes', 'return', 'password'] },
    ])
  })
})
