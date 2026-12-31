import { Monty } from '@pydantic/monty'
import { jsonSchema, tool } from 'ai'
import { LogfireAttributeScrubber } from 'logfire'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { codeMode } from './codeMode'
import { runCodeError } from './testing'

let pool: Monty

beforeAll(async () => {
  pool = await Monty.create({ maxProcesses: 4 })
})

afterAll(async () => {
  await pool.close()
})

const anyInput = jsonSchema<Record<string, unknown>>({ type: 'object' })

function returning(value: unknown) {
  return tool({ inputSchema: anyInput, execute: () => value })
}

describe('the started-call summary', () => {
  const SECRET = 'hunter2-hunter2'
  const mail = `Your temporary login is ${SECRET}. ${'Welcome to the team. '.repeat(8)}Change this password today.`

  test.each<[string, unknown, string]>([
    ['a result', mail, 'await send()'],
    ['a field of a result', { mail }, 'await send()'],
    ['an argument', 'ok', `await send(mail=${JSON.stringify(mail)})`],
    ['a key of a result', { [mail]: 1 }, 'await send()'],
    ['a value whose long key is sensitive', { [`${'k'.repeat(130)} password`]: SECRET }, 'await send()'],
  ])('does not show the start of a text that is scrubbed when whole: %s', async (_label, result, call) => {
    await using code = codeMode({ tools: { send: returning(result) }, sandboxes: pool, typeCheck: 'off', limits: { toolCalls: 1 } })
    const message = await runCodeError(code, { code: `${call}\nawait send()` })
    expect(message).toContain('1 nested tool calls started before execution stopped')
    const summary = message.slice(message.indexOf('1 nested tool calls started'))
    expect(new LogfireAttributeScrubber().scrubValue(['exception.message'], summary)[0]).not.toContain(SECRET)
    expect(summary).not.toContain(SECRET)
  })

  test('still shows the start of other long texts', async () => {
    await using code = codeMode({ tools: { send: returning('a'.repeat(130)) }, sandboxes: pool, limits: { toolCalls: 1 } })
    expect(await runCodeError(code, { code: 'await send()\nawait send()' })).toContain(
      `- send({}) returned '${'a'.repeat(120)}' ... (130 chars total)`
    )
  })
})
