import type { MontySession } from '@pydantic/monty'

import { Monty } from '@pydantic/monty'
import { jsonSchema, tool } from 'ai'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { codeMode } from './codeMode'
import { delay, runCode, runCodeError } from './testing'

let pool: Monty

beforeAll(async () => {
  pool = await Monty.create({ maxProcesses: 4 })
})

afterAll(async () => {
  await pool.close()
})

const anyInput = jsonSchema<Record<string, unknown>>({ type: 'object' })

describe('stopping', () => {
  test('an abort reaches calls that wait for a slot behind tools that block', async () => {
    let started = 0
    const hold = tool({
      inputSchema: anyInput,
      execute: async () => {
        await delay(150)
        return 1
      },
    })
    const controller = new AbortController()
    const block = tool({
      inputSchema: anyInput,
      execute: () => {
        started += 1
        if (started === 1) {
          setTimeout(() => {
            controller.abort()
          }, 1)
        }
        const end = Date.now() + 20
        while (Date.now() < end) {
          // Holds the event loop, as a synchronous database driver does.
        }
        return 1
      },
    })
    await using code = codeMode({ tools: { hold, block }, sandboxes: pool, typeCheck: 'off', limits: { concurrentToolCalls: 1 } })
    const message = await runCodeError(
      code,
      { code: 'import asyncio\nawait asyncio.gather(hold(), *[block() for _ in range(8)])' },
      { abortSignal: controller.signal }
    )
    expect(message).toMatch(/^The agent run was aborted while this code ran/u)
    await delay(100)
    expect(started).toBeLessThan(4)
  })

  test('the time limit reaches calls that wait for a slot behind tools that block', async () => {
    let started = 0
    const hold = tool({
      inputSchema: anyInput,
      execute: async () => {
        await delay(150)
        return 1
      },
    })
    const block = tool({
      inputSchema: anyInput,
      execute: () => {
        started += 1
        const end = Date.now() + 60
        while (Date.now() < end) {
          // Holds the event loop, as a synchronous database driver does.
        }
        return 1
      },
    })
    await using code = codeMode({
      tools: { hold, block },
      sandboxes: pool,
      typeCheck: 'off',
      limits: { concurrentToolCalls: 1, timeout: 250 },
    })
    const message = await runCodeError(code, { code: 'import asyncio\nawait asyncio.gather(hold(), *[block() for _ in range(8)])' })
    expect(message).toContain('The code ran longer than its 0.25-second time limit')
    await delay(100)
    expect(started).toBeLessThan(5)
  })

  test('more than 100 pending sleeps are refused', async () => {
    await using code = codeMode({ tools: {}, sandboxes: pool, typeCheck: 'off' })
    const sleeps = (count: number) => `import asyncio\nawait asyncio.gather(*[asyncio.sleep(0.3) for _ in range(${String(count)})])\n"done"`
    expect(await runCode(code, { code: sleeps(100) })).toBe('done')
    expect(await runCodeError(code, { code: sleeps(101) })).toContain('RuntimeError: Code mode allows 100 sleeps to wait at the same time')
    expect(await runCode(code, { code: 'import asyncio\nfor i in range(120):\n    await asyncio.sleep(0)\n"done"' })).toBe('done')
  })

  describe('while a call waits for a sandbox', () => {
    function busySandboxes() {
      let hand: (session: MontySession) => void = () => undefined
      const waiting = new Promise<MontySession>((resolve) => {
        hand = resolve
      })
      const state = { checkouts: 0, closed: 0 }
      const late = {
        close: async () => {
          state.closed += 1
          return Promise.resolve()
        },
      } as unknown as MontySession
      const sandboxes = {
        checkout: async (): Promise<MontySession> => {
          state.checkouts += 1
          return state.checkouts === 1 ? waiting : pool.checkout()
        },
        close: async (): Promise<void> => Promise.resolve(),
      }
      return {
        state,
        sandboxes,
        arrive: async () => {
          hand(late)
          await delay(10)
        },
      }
    }

    async function within(running: Promise<string>): Promise<string> {
      return Promise.race([running, delay(1000).then(() => 'still waiting')])
    }

    test('an abort ends the call, and the next call gets another sandbox', async () => {
      const { state, sandboxes, arrive } = busySandboxes()
      const controller = new AbortController()
      await using code = codeMode({ tools: {}, sandboxes, typeCheck: 'off' })
      const running = runCodeError(code, { code: '1' }, { abortSignal: controller.signal })
      await delay(20)
      controller.abort()
      const message = await within(running)
      await arrive()
      expect(message).toBe('The agent run was aborted, so this code did not run.')
      expect(await runCode(code, { code: '1 + 1' })).toBe(2)
      expect(state).toEqual({ checkouts: 2, closed: 1 })
    })

    test('close() ends the call and returns', async () => {
      const { state, sandboxes, arrive } = busySandboxes()
      const code = codeMode({ tools: {}, sandboxes, typeCheck: 'off' })
      const running = runCodeError(code, { code: '1' })
      await delay(20)
      const closing = code.close().then(() => 'closed')
      const outcomes = await Promise.all([within(running), within(closing)])
      await arrive()
      expect(outcomes).toEqual(['Code mode is closed, so this code did not run.', 'closed'])
      expect(state).toEqual({ checkouts: 1, closed: 1 })
    })
  })
})
