import type { TelemetryOptions } from 'ai'

import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { context, trace } from '@opentelemetry/api'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { Monty } from '@pydantic/monty'
import { stepCountIs, tool } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { z } from 'zod'

import type { CodeModeOptions } from './codeMode'

import { withCodeMode } from './withCodeMode'

let pool: Monty
const spans = new InMemorySpanExporter()

beforeAll(async () => {
  pool = await Monty.create({ maxProcesses: 2 })
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }))
})

afterAll(async () => {
  await pool.close()
})

beforeEach(() => {
  spans.reset()
})

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }

function model(): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: async ({ prompt }) =>
      Promise.resolve(
        prompt.some(({ role }) => role === 'tool')
          ? { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }
          : {
              content: [
                { type: 'tool-call', toolCallId: 'c', toolName: 'run_code', input: JSON.stringify({ code: 'await note(text="private")' }) },
              ],
              finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
              usage,
              warnings: [],
            }
      ),
  })
}

const tools = { note: tool({ inputSchema: z.object({ text: z.string() }), execute: () => 'noted' }) }

/** The recorded arguments of each nested call. */
function recorded(): unknown[] {
  return spans
    .getFinishedSpans()
    .filter(({ attributes }) => attributes['tool_name'] === 'note')
    .map(({ attributes }) => attributes['arguments'])
}

describe("the agent's telemetry setting", () => {
  const all = ['{"text":"private"}']
  test.each<[string, TelemetryOptions | undefined, CodeModeOptions<typeof tools>['telemetry'], unknown[]]>([
    ['is on by default', undefined, undefined, all],
    ['leaves out the arguments', { recordInputs: false }, undefined, [undefined]],
    ['turns the spans off', { isEnabled: false }, undefined, []],
    ["yields to code mode's own", { recordInputs: false }, { recordInputs: true }, all],
    ["applies to what code mode's own does not set", { recordInputs: false }, { isEnabled: true }, [undefined]],
  ])('%s', async (_label, telemetry, own, expected) => {
    const agent = withCodeMode(
      { model: model(), stopWhen: stepCountIs(3), ...(telemetry === undefined ? {} : { telemetry }) },
      { tools, sandboxes: pool, typeCheck: 'off', ...(own === undefined ? {} : { telemetry: own }) }
    )
    await agent.generate({ prompt: 'go' })
    expect(recorded()).toEqual(expected)
  })

  test('can differ for each call through prepareCall', async () => {
    const agent = withCodeMode(
      {
        model: model(),
        stopWhen: stepCountIs(3),
        callOptionsSchema: z.object({ secret: z.boolean() }),
        prepareCall: ({ options, ...settings }) => ({ ...settings, telemetry: { recordInputs: !options.secret } }),
      },
      { tools, sandboxes: pool, typeCheck: 'off' }
    )
    await Promise.all([
      agent.generate({ prompt: 'go', options: { secret: true } }),
      agent.generate({ prompt: 'go', options: { secret: true } }),
    ])
    expect(recorded()).toEqual([undefined, undefined])
    spans.reset()
    await agent.generate({ prompt: 'go', options: { secret: false } })
    expect(recorded()).toEqual(all)
  })

  test('is read from the deprecated name too', async () => {
    const agent = withCodeMode(
      { model: model(), stopWhen: stepCountIs(3), experimental_telemetry: { recordInputs: false } },
      { tools, sandboxes: pool, typeCheck: 'off' }
    )
    await agent.generate({ prompt: 'go' })
    expect(recorded()).toEqual([undefined])
  })
})
