import { SpanStatusCode } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { info, instrument } from '../../index'
import { configureLogfireApi } from '../../logfireApiConfig'
import { Case, CaseLifecycle, Dataset, Evaluator, ReportEvaluator, waitForEvaluations, withOnlineEvaluation } from '../../evals'
import type { EvaluatorOutput, SinkPayload } from '../../evals'
import { withExportScrubbing } from './withExportScrubbing'
import { withMemoryExporter } from './withMemoryExporter'

const LIMIT = 65_536
const MARKER = "[Scrubbed due to 'password']"

class Passes extends Evaluator {
  static override evaluatorName = 'Passes'
  evaluate(): EvaluatorOutput {
    return true
  }
}

class Throws extends Evaluator {
  static override evaluatorName = 'Throws'
  private readonly error: unknown

  constructor(error: unknown) {
    super()
    this.error = error
  }

  evaluate(): EvaluatorOutput {
    throw this.error
  }
}

function throwing(error: unknown): () => never {
  return () => {
    throw error
  }
}

function nestedError(depth: number): Error {
  let error = new Error('level 0')
  for (let level = 1; level <= depth; level++) {
    error = new Error(`level ${level.toString()}`, { cause: error })
  }
  return error
}

const oneCase = (evaluators: Evaluator[] = []) =>
  new Dataset({ cases: [new Case({ inputs: { topic: 'x' }, name: 'c' })], evaluators, name: 'd' })

const named = (spans: readonly ReadableSpan[], start: string): ReadableSpan => {
  const span = spans.find((candidate) => candidate.name.startsWith(start))
  if (span === undefined) {
    throw new Error(`no span named ${start}`)
  }
  return span
}

afterEach(() => {
  configureLogfireApi({ scrubbing: {} })
})

describe('errors on evals spans', () => {
  it.each(['case', 'execute'])('sets the error status and level of the %s span, without a fingerprint', async (name) => {
    const { spans } = await withMemoryExporter(async () => oneCase().evaluate(throwing(new TypeError('boom'))))

    const span = named(spans, name)
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'TypeError: boom' })
    expect(span.attributes['logfire.level_num']).toBe(17)
    expect(span.attributes).not.toHaveProperty('logfire.exception.fingerprint')
  })

  it('scrubs the message before span processors see it', async () => {
    const { spans } = await withMemoryExporter(async () => oneCase().evaluate(throwing(new Error('my password is hunter2'))))

    for (const name of ['case', 'execute']) {
      const span = named(spans, name)
      expect(span.events[0]?.attributes?.['exception.message']).toBe(MARKER)
      expect(JSON.stringify([span.events, span.status, span.attributes])).not.toContain('hunter2')
    }
  })

  it('records at most ten causes', async () => {
    const { spans } = await withMemoryExporter(async () => oneCase().evaluate(throwing(nestedError(30))))

    const span = named(spans, 'case')
    const stack = String(span.events[0]?.attributes?.['exception.stacktrace'])
    expect(stack.split('Caused by: ')).toHaveLength(12)
    expect(stack.endsWith('Caused by: [further causes omitted]')).toBe(true)
    expect(String(span.attributes['exception.cause'])).not.toContain('level 15')
  })

  it('keeps the schema of the case attributes when the error has a cause', async () => {
    const { spans } = await withMemoryExporter(async () => oneCase().evaluate(throwing(nestedError(1))))

    const schema = JSON.parse(String(named(spans, 'case').attributes['logfire.json_schema'])) as { properties: Record<string, unknown> }
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['inputs', 'exception.cause']))
  })

  it('cuts long exception text', async () => {
    const { spans } = await withMemoryExporter(async () => oneCase().evaluate(throwing(new Error('x'.repeat(LIMIT * 2)))))

    const { events, status } = named(spans, 'case')
    for (const text of [events[0]?.attributes?.['exception.message'], events[0]?.attributes?.['exception.stacktrace'], status.message]) {
      expect(String(text).length).toBeLessThanOrEqual(LIMIT)
      expect(String(text).length).toBeGreaterThan(LIMIT - 10)
    }
  })

  it('cuts the text of a cause', async () => {
    const error = new Error('outer', { cause: new Error('x'.repeat(LIMIT * 2)) })
    const { spans } = await withMemoryExporter(async () => oneCase().evaluate(throwing(error)))

    const cause = JSON.parse(String(named(spans, 'case').attributes['exception.cause'])) as { message: string; stacktrace: string }
    expect(cause.message.length).toBeLessThanOrEqual(LIMIT)
    expect(cause.stacktrace.length).toBeLessThanOrEqual(LIMIT)
  })

  it('throws the error of the application when a scrubbing callback returns a value without text', async () => {
    configureLogfireApi({ scrubbing: { callback: () => Object.create(null) as object } })
    const error = new RangeError('my password is hunter2')
    const run = withOnlineEvaluation(async () => Promise.reject(error), { evaluators: [new Passes()], target: 't' })

    const { spans } = await withMemoryExporter(async () => {
      await expect(run()).rejects.toBe(error)
    })

    expect(named(spans, 'Calling t').events[0]?.attributes?.['exception.message']).toBe('[Scrubbing failed]')
  })

  it.each<[string, (fn: (password: string, id: string) => Promise<string>) => (password: string, id: string) => Promise<string>]>([
    ['instrument', (fn) => instrument(fn, { extractArgs: true, message: 'Calling {password}', spanName: 'Calling t' })],
    [
      'info',
      (fn) => async (password, id) => {
        info('Calling t', { id, password })
        return fn(password, id)
      },
    ],
    ['withOnlineEvaluation', (fn) => withOnlineEvaluation(fn, { evaluators: [new Passes()], extractArgs: true, target: 't' })],
  ])('runs the function with %s when the scrubbing callback throws', async (_name, wrap) => {
    configureLogfireApi({
      scrubbing: {
        callback: () => {
          throw new Error('callback failed')
        },
      },
    })
    const run = wrap(async (password, id) => Promise.resolve(`${id} ${password.length.toString()}`))

    const { result, spans } = await withMemoryExporter(async () => {
      // `instrument()` keeps a tracer, which belongs to the provider of an earlier test.
      configureLogfireApi({ otelScope: 'logfire' })
      return run('hunter2', 'ada')
    })

    expect(result).toBe('ada 7')
    expect(named(spans, 'Calling t').attributes).toMatchObject({ id: 'ada', password: '[Scrubbing failed]' })
    expect(JSON.stringify(named(spans, 'Calling t').attributes)).not.toContain('hunter2')
  })

  it('keeps the error of a failed case when teardown fails too', async () => {
    class Lifecycle extends CaseLifecycle {
      override async teardown(): Promise<void> {
        return Promise.reject(new Error('teardown boom', { cause: new Error('second cause') }))
      }
    }
    const primary = new TypeError('primary', { cause: new Error('first cause') })
    const { spans } = await withMemoryExporter(async () => oneCase().evaluate(throwing(primary), { lifecycle: Lifecycle }))

    const span = named(spans, 'case')
    expect(span.status.message).toBe('TypeError: primary')
    expect(span.attributes['exception.cause']).toContain('first cause')
    expect(span.events.map((event) => event.attributes?.['exception.message'])).toEqual(['primary', 'teardown boom'])
  })

  it('describes the inputs and the output of a passing case in one schema', async () => {
    const { spans } = await withMemoryExporter(async () => oneCase().evaluate(() => ({ answer: 1 })))

    const schema = JSON.parse(String(named(spans, 'case').attributes['logfire.json_schema'])) as { properties: Record<string, unknown> }
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['inputs', 'output']))
  })

  it('finishes a case whose task closes or changes its inputs', async () => {
    const { proxy, revoke } = Proxy.revocable({ id: 1 }, {})
    const inputs: Record<string, unknown> = { handle: proxy, list: [1], password: 'hunter2 abc' }
    const paths: string[] = []
    configureLogfireApi({
      scrubbing: {
        callback: ({ path }) => {
          paths.push(path.join('.'))
          return undefined
        },
      },
    })

    const { result, spans } = await withMemoryExporter(async () =>
      new Dataset({ cases: [new Case({ inputs, metadata: null, name: 'c' })], name: 'd' }).evaluate(() => {
        revoke()
        delete inputs['list']
        return { secret: 'abc', size: 1 }
      })
    )

    expect(result.cases).toHaveLength(1)
    const { attributes } = named(spans, 'case')
    const schema = JSON.parse(String(attributes['logfire.json_schema'])) as { properties: Record<string, { properties: object }> }
    expect(Object.keys(schema.properties['inputs']?.properties ?? {})).toEqual(['handle', 'list', 'password'])
    expect(schema.properties).toHaveProperty('output')
    const notes = JSON.parse(String(attributes['logfire.scrubbed'])) as { path: string[] }[]
    expect(notes.map(({ path }) => path.join('.'))).toEqual(['inputs.password', 'output.secret'])
    expect(paths.filter((path) => path === 'inputs.password')).toHaveLength(1)
    expect(attributes['logfire.null_args']).toEqual(['metadata'])
  })

  it('lists the null attributes from the start and the end of a case', async () => {
    const dataset = new Dataset({ cases: [new Case({ inputs: 1, metadata: null, name: 'c' })], name: 'd' })
    const { spans } = await withMemoryExporter(async () => dataset.evaluate(() => null))

    expect(named(spans, 'case').attributes['logfire.null_args']).toEqual(['metadata', 'output'])
  })
})

describe('failure records', () => {
  const unreadable = Object.defineProperty(new Error('x'), 'message', {
    get: () => {
      throw new Error('getter')
    },
  })

  it.each<[string, unknown, string]>([
    ['an object without a prototype', Object.assign(Object.create(null) as object, { code: 7 }), 'Unknown error'],
    ['an error that cannot be read', unreadable, 'Unknown error'],
  ])('describes %s', async (_name, thrown, message) => {
    const { result } = await withMemoryExporter(async () => oneCase([new Throws(thrown)]).evaluate(() => 'x'))

    expect(result.cases[0]?.evaluator_failures.map((failure) => failure.error_message)).toEqual([message])
  })

  // The word is in the part that is left out.
  const long = `${'x'.repeat(LIMIT)} my password is hunter2 ${'x'.repeat(LIMIT)}`

  it.each<[string, string, (text: string) => void]>([
    [
      'cuts',
      'x'.repeat(LIMIT * 2),
      (text) => {
        expect(text.length).toBe(LIMIT - 1)
      },
    ],
    [
      'scrubs before it cuts',
      long,
      (text) => {
        expect(text).toBe(MARKER)
      },
    ],
  ])('%s the exported message of a failure', async (_name, message, check) => {
    class Broken extends ReportEvaluator {
      static override evaluatorName = 'Broken'
      evaluate(): never {
        throw new Error(message)
      }
    }
    const online = withOnlineEvaluation(async () => Promise.resolve('x'), { evaluators: [new Throws(new Error(message))], target: 't' })

    const { logs, spans } = await withExportScrubbing(async () => {
      await online()
      await new Dataset({ cases: [new Case({ inputs: 1 })], name: 'd', reportEvaluators: [new Broken()] }).evaluate(() => 'x')
    })

    const [failure] = JSON.parse(String(named(spans, 'evaluate').attributes['logfire.experiment.report_evaluator_failures'])) as [
      { error_message: string; error_stacktrace: string },
    ]
    check(logs[0]?.attributes['gen_ai.evaluation.explanation'] as string)
    check(failure.error_message)
    expect(failure.error_stacktrace.length).toBeLessThanOrEqual(LIMIT)
    expect((logs[0]?.body as string).length).toBeLessThan(LIMIT + 100)
  })

  it('leaves out the end of very long failure text', async () => {
    const evaluators = [new Throws(new Error(`start ${'x'.repeat(LIMIT * 8)} end`))]

    const { logs } = await withExportScrubbing(withOnlineEvaluation(async () => Promise.resolve('x'), { evaluators, target: 't' }))

    expect(logs[0]?.attributes['gen_ai.evaluation.explanation']).toMatch(/^start x+\.\.\.$/u)
  })

  it('exports long failure text under a safe key without redacting it', async () => {
    configureLogfireApi({ scrubbing: { safeKeys: ['gen_ai.evaluation.explanation'] } })
    const evaluators = [new Throws(new Error(`password ${'x'.repeat(LIMIT)}`))]

    const { logs } = await withExportScrubbing(withOnlineEvaluation(async () => Promise.resolve('x'), { evaluators, target: 't' }))

    expect(logs[0]?.attributes['gen_ai.evaluation.explanation']).toMatch(/^password x+\.\.\.x+$/u)
  })

  it('scrubs the log body of a long failure whose attribute is safe', async () => {
    configureLogfireApi({ scrubbing: { safeKeys: ['gen_ai.evaluation.explanation'] } })
    const filler = 'x'.repeat(LIMIT)
    const evaluators = [new Throws(new Error(`${filler} password ${filler} hunter2`))]

    const { logs } = await withExportScrubbing(withOnlineEvaluation(async () => Promise.resolve('x'), { evaluators, target: 't' }))

    expect(logs[0]?.attributes['gen_ai.evaluation.explanation']).toMatch(/hunter2$/u)
    expect(logs[0]?.body).toBe(MARKER)
  })

  it('keeps the last frames of a very long stack', async () => {
    class Broken extends ReportEvaluator {
      static override evaluatorName = 'Broken'
      evaluate(): never {
        const error = new Error('x'.repeat(LIMIT * 5))
        error.stack = `Error: ${error.message}\n    at first (/app/a.js:1:2)\n    at last (/app/b.js:3:4)`
        throw error
      }
    }
    const { spans } = await withExportScrubbing(async () =>
      new Dataset({ cases: [new Case({ inputs: 1 })], name: 'd', reportEvaluators: [new Broken()] }).evaluate(() => 'x')
    )

    const [failure] = JSON.parse(String(named(spans, 'evaluate').attributes['logfire.experiment.report_evaluator_failures'])) as [
      { error_stacktrace: string },
    ]
    expect(failure.error_stacktrace.split('\n').slice(-2)).toEqual(['    at first (/app/a.js:1:2)', '    at last (/app/b.js:3:4)'])
  })

  it('returns the result when a scrubbing callback returns a value that cannot be printed', async () => {
    const circular = Object.create(null) as Record<string, unknown>
    circular['self'] = circular
    configureLogfireApi({ scrubbing: { callback: () => circular } })
    const run = withOnlineEvaluation(async () => Promise.resolve('my password is hunter2'), {
      evaluators: [new Passes()],
      recordReturn: true,
      target: 't',
    })

    const { result, spans } = await withMemoryExporter(async () => run())

    expect(result).toBe('my password is hunter2')
    expect(named(spans, 'Calling t').attributes['return']).toBe('[Scrubbing failed]')
  })

  it('passes the full path of long failure text to a scrubbing callback', async () => {
    const paths: string[] = []
    configureLogfireApi({
      scrubbing: {
        callback: ({ path }) => {
          paths.push(path.join('.'))
          return undefined
        },
      },
    })
    const evaluators = [new Throws(new Error(`password ${'x'.repeat(LIMIT)}`))]

    await withExportScrubbing(withOnlineEvaluation(async () => Promise.resolve('x'), { evaluators, target: 't' }))

    expect(paths).toContain('attributes.gen_ai.evaluation.explanation')
    expect(paths).not.toContain('gen_ai.evaluation.explanation')
  })

  it('returns an error that cannot be read to the caller', async () => {
    const run = withOnlineEvaluation(async () => Promise.resolve(unreadable), {
      evaluators: [new Passes()],
      recordReturn: true,
      target: 't',
    })

    const { result, spans } = await withMemoryExporter(async () => run())

    expect(result === unreadable).toBe(true)
    expect(named(spans, 'Calling t').attributes['return']).toBe('[unserializable]')
  })
})

describe('arguments of an online function', () => {
  async function inputsOf(fn: (...args: never[]) => Promise<unknown>, args: unknown[], extractArgs?: boolean | readonly string[]) {
    const payloads: SinkPayload[] = []
    const run = withOnlineEvaluation(fn, {
      evaluators: [new Passes()],
      sink: (payload) => {
        payloads.push(payload)
      },
      target: 't',
      ...(extractArgs === undefined ? {} : { extractArgs }),
    })
    const { spans } = await withMemoryExporter(async () => {
      await run(...(args as never[]))
      await waitForEvaluations()
    })
    return { attributes: named(spans, 'Calling t').attributes, inputs: payloads[0]?.context.inputs }
  }

  it('keeps the number of parameters', () => {
    const run = withOnlineEvaluation(async (a: string, b: string) => Promise.resolve(a + b), { evaluators: [new Passes()] })

    expect(run.length).toBe(2)
  })

  it('records only listed arguments, and gives evaluators all of them', async () => {
    const { attributes, inputs } = await inputsOf(async (a: string, b: string) => Promise.resolve(a + b), ['u1', 'hunter2'], ['user_id'])

    expect(attributes['user_id']).toBe('u1')
    expect(attributes).not.toHaveProperty('arg1')
    expect(inputs).toEqual({ arg1: 'hunter2', user_id: 'u1' })
  })

  it('names arguments after default values that contain delimiters', async () => {
    const fn = async (first = [1, 2].join(')'), second = 'b') => Promise.resolve(first + second)
    const { attributes, inputs } = await inputsOf(fn, ['a', 'b'], true)

    expect(attributes).toMatchObject({ first: 'a', second: 'b' })
    expect(inputs).toEqual({ first: 'a', second: 'b' })
  })

  it('names arguments around a default value with a division', async () => {
    const fn = async (text: string, limit = 1024 / 2, tail = 'z') => Promise.resolve(text + limit.toString() + tail)
    const { attributes, inputs } = await inputsOf(fn, ['a', 1, 'b'], true)

    expect(attributes).toMatchObject({ limit: 1, tail: 'b', text: 'a' })
    expect(inputs).toEqual({ limit: 1, tail: 'b', text: 'a' })
  })

  it('gives evaluators the arguments after a default value that cannot be read', async () => {
    const fn = async (text: string, pattern = /x/u, tail = 'z') => Promise.resolve(text + pattern.source + tail)
    const { attributes, inputs } = await inputsOf(fn, ['a', 'p', 'b'], true)

    expect(attributes).toMatchObject({ pattern: 'p', text: 'a' })
    expect(attributes).not.toHaveProperty('tail')
    expect(inputs).toEqual({ arg2: 'b', pattern: 'p', text: 'a' })
  })

  it('gives evaluators a destructured argument that the span leaves out', async () => {
    const fn = async ([first]: string[], user: string, ...[tail]: string[]) => Promise.resolve([first, user, tail])
    const { attributes, inputs } = await inputsOf(fn, [['a'], 'ada', 'b', 'c'], true)

    expect(attributes).toMatchObject({ user: 'ada' })
    expect(Object.keys(attributes).filter((key) => key.startsWith('arg'))).toEqual([])
    expect(inputs).toEqual({ arg0: ['a'], arg2: ['b', 'c'], user: 'ada' })
  })

  it('gives evaluators every argument when a parameter is named like a position', async () => {
    const fn = async ([first]: string[], arg0: string) => Promise.resolve([first, arg0])

    expect((await inputsOf(fn as never, [['a'], 'b'], true)).inputs).toEqual({ arg0: 'b', arg0_: ['a'] })
    expect((await inputsOf(fn as never, ['a', 'b'], ['arg1'])).inputs).toEqual({ arg1: 'a', arg1_: 'b' })
  })

  it('collects a rest parameter under its name', async () => {
    const fn = async (first: string, ...others: string[]) => Promise.resolve(first + others.join(''))

    expect((await inputsOf(fn as never, ['a', 'b', 'c'])).inputs).toEqual({ first: 'a', others: ['b', 'c'] })
  })
})
