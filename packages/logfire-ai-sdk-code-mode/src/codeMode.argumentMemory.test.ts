import { Monty } from '@pydantic/monty'
import { jsonSchema, tool } from 'ai'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { z } from 'zod'

import { codeMode } from './codeMode'
import { runCode } from './testing'

let pool: Monty

beforeAll(async () => {
  pool = await Monty.create({ maxProcesses: 1 })
})

afterAll(async () => {
  await pool.close()
})

const waitFor = (ms: number) => async () => {
  await new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
  return 1
}

// About 600 kB of JSON, for which a copy needs about 660 MB.
const GATHER = `
import asyncio
d = [{900: 0}] * 60000
async def one():
    try:
        return await take(rows=d)
    except RuntimeError as e:
        return str(e)[:35]
await asyncio.gather(*[one() for i in range(4)])`

test('calls that run together keep running when their schema does not copy the arguments', async () => {
  const take = tool({ inputSchema: jsonSchema<object>({ type: 'object' }), execute: waitFor(200) })
  await using code = codeMode({ tools: { take }, sandboxes: pool, typeCheck: 'off' })
  expect(await runCode(code, { code: GATHER })).toEqual([1, 1, 1, 1])
}, 30_000)

test('copies of the arguments share a budget, which a call gives back when it ends or is refused', async () => {
  const inputSchema = z.object({ rows: z.array(z.record(z.string(), z.number())) })
  await using code = codeMode({ tools: { take: tool({ inputSchema, execute: waitFor(1500) }) }, sandboxes: pool, typeCheck: 'off' })
  const refused = 'The arguments to take() need too mu'
  expect(await runCode(code, { code: GATHER })).toEqual([1, refused, refused, refused])
  expect(await runCode(code, { code: `${GATHER}\n[await take(rows=d), await take(rows=d)]` })).toEqual([1, 1])
}, 30_000)

test('copies count before the validation ends', async () => {
  let validating = 0
  let most = 0
  const inputSchema = z.object({ rows: z.array(z.record(z.string(), z.number())) }).refine(async () => {
    validating += 1
    most = Math.max(most, validating)
    await waitFor(1500)()
    validating -= 1
    return true
  })
  await using code = codeMode({ tools: { take: tool({ inputSchema, execute: () => 1 }) }, sandboxes: pool, typeCheck: 'off' })
  await runCode(code, { code: GATHER })
  expect(most).toBe(1)
}, 30_000)

test('a schema that returns the same value gives its reservation back', async () => {
  const inputSchema = jsonSchema<object>({ type: 'object' }, { validate: (value) => ({ success: true, value: value as object }) })
  await using code = codeMode({ tools: { take: tool({ inputSchema, execute: waitFor(1500) }) }, sandboxes: pool, typeCheck: 'off' })
  expect(await runCode(code, { code: GATHER })).toEqual([1, 1, 1, 1])
}, 30_000)
