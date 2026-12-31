import { trace as TraceAPI } from '@opentelemetry/api'
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vite-plus/test'

import { Evaluator, getEvalsSpanProcessor, withOnlineEvaluation } from '../../evals'
import { withMemoryLogExporter } from './withMemoryLogExporter'

// Apart from the other online tests, because a dispatch that never settles stays pending for `waitForEvaluations()`.

class AlwaysPass extends Evaluator {
  static override evaluatorName = 'AlwaysPass'
  evaluate(): boolean {
    return true
  }
}

const CALLS = 20

const neverSettles = async (): Promise<never> =>
  new Promise<never>(() => {
    // Stays pending.
  })

async function countKept(refs: readonly WeakRef<object>[]): Promise<number> {
  setFlagsFromString('--expose-gc')
  const collectGarbage = runInNewContext('gc') as () => void
  for (let round = 0; round < 2; round += 1) {
    // eslint-disable-next-line no-await-in-loop -- an object read in a turn is kept until the turn ends.
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
    collectGarbage()
  }
  return refs.filter((ref) => ref.deref() !== undefined).length
}

describe('memory of online evaluation', () => {
  // The engine can keep the last few objects in registers or stack slots.
  const maxKept = 5

  it('does not keep the spans of a call that never settles', async () => {
    const spans: WeakRef<object>[] = []
    const collector: SpanProcessor = {
      forceFlush: async () => Promise.resolve(),
      onEnd: (span) => {
        spans.push(new WeakRef(span))
      },
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    const run = withOnlineEvaluation(
      async () => {
        TraceAPI.getTracer('app').startSpan('step').end()
        await neverSettles()
      },
      { evaluators: [new AlwaysPass()], target: 'hangs' }
    )

    const { result: kept } = await withMemoryLogExporter(async () => {
      TraceAPI.disable()
      TraceAPI.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [getEvalsSpanProcessor(), collector] }))
      for (let index = 0; index < CALLS; index += 1) {
        run().catch(() => undefined)
      }
      return countKept(spans)
    })

    expect(spans).toHaveLength(CALLS)
    expect(kept).toBeLessThan(maxKept)
  })

  it('does not keep the output of a call whose sink never settles', async () => {
    const outputs: WeakRef<object>[] = []
    const run = withOnlineEvaluation(
      async () => {
        const output = { text: 'out' }
        outputs.push(new WeakRef(output))
        return Promise.resolve(output)
      },
      { evaluators: [new AlwaysPass()], sink: neverSettles, target: 'sink' }
    )

    for (let index = 0; index < CALLS; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- one call after the other, like requests.
      await run()
    }

    expect(outputs).toHaveLength(CALLS)
    expect(await countKept(outputs)).toBeLessThan(maxKept)
  })
})
