import type { FlexibleSchema } from 'ai'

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

const isDict = (value: unknown): boolean => typeof value === 'object' && !Array.isArray(value)

const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${String(i)}`, i]))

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

  // The attribute of the call has the whole value, where the scrubber redacts each of these.
  test.each<[string, unknown]>([
    ['the name in a list beside it', { loc: ['body', 'password'], input: SECRET }],
    ['the name in a list of objects', { path: [{ key: 'password' }], value: SECRET }],
    ['the name after the members that are shown', { value: SECRET, a: 1, b: 1, c: 1, d: 1, name: 'password' }],
    [
      'the name after many members',
      { value: SECRET, ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${String(i)}`, i])), name: 'password' },
    ],
    ['the name in an object beside it', { name: { key: 'password' }, value: SECRET }],
    ['long JSON text with an escaped name', { mail: `{"pass\\u0077ord":"${SECRET}","b":"${'x'.repeat(1100)}"}` }],
    ['long JSON text with an escaped name in a list', [`{"pass\\u0077ord":"${SECRET}","b":"${'x'.repeat(1100)}"}`]],
    ['long JSON text by itself', `{"pass\\u0077ord":"${SECRET}","b":"${'x'.repeat(200)}"}`],
    ['a sentence as the last of many keys', { a: SECRET, ...many, 'the password for a is above': 1 }],
    ['a long sentence as a key', { a: SECRET, b: 1, c: 1, d: 1, e: 1, [`the password for a is ${'x'.repeat(1000)}`]: 1 }],
    ['a long option before it', [`--password${'x'.repeat(1000)}`, SECRET]],
    ['a word after a line break', { mail: `x\nid_token: ${SECRET}` }],
    ['a word after a line break in a list', [`x\nid_token: ${SECRET}`]],
    ['a word after a line break in a text', `x\nid_token: ${SECRET}`],
    ['JSON text with an escaped name', { mail: `{"pass\\u0077ord":"${SECRET}"}` }],
    ['a sentence as a later key', { a: SECRET, b: 1, c: 1, d: 1, e: 1, 'the password for a is above': 1 }],
  ])('does not show a value that is sensitive because of %s', async (_label, value) => {
    await using code = codeMode({ tools: { send: returning(value) }, sandboxes: pool, typeCheck: 'off', limits: { toolCalls: 1 } })
    const argument = `import json\nv = json.loads(${JSON.stringify(JSON.stringify(value))})\nawait send(${isDict(value) ? '**v' : 'v=v'})\nawait send()`
    const message = await runCodeError(code, { code: argument })
    const summary = message.slice(message.indexOf('1 nested tool calls started'))
    expect(summary).toContain('returned ')
    expect(new LogfireAttributeScrubber().scrubValue([], { 'exception.message': summary })[0]['exception.message']).not.toContain(SECRET)
  })

  test.each<[unknown, string]>([
    [{ name: 'Ada', value: 'x', loc: ['body', 'city'] }, "{'name': 'Ada', 'value': 'x', 'loc': [2 items]}"],
    [
      Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${String(i)}`, 'v'])),
      "{'k0': 'v', 'k1': 'v', 'k2': 'v', 'k3': 'v', 'k4': 'v'} ... (200 items total)",
    ],
    [{ value: 'plain', name: 'Ada', ...many }, "{'value': 'plain', 'name': 'Ada', 'k0': 0, 'k1': 1, 'k2': 2} ... (202 items total)"],
    [['a\nb', 1, null, { a: 1 }], "['a\\nb', 1, None, {1 items}]"],
    ['{"a": 1}', `'{"a": 1}'`],
  ])('still shows ordinary values: %j', async (value, shown) => {
    await using code = codeMode({ tools: { send: returning(value) }, sandboxes: pool, typeCheck: 'off', limits: { toolCalls: 1 } })
    expect(await runCodeError(code, { code: 'await send()\nawait send()' })).toContain(`- send({}) returned ${shown}\n`)
  })

  test.each([`x\nid_token: ${SECRET}`, `${SECRET} ${'x'.repeat(3000)} password`])(
    'marks a message that quotes a refused argument without what makes it sensitive: %j',
    async (note) => {
      const inputSchema = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: () => ({ issues: [{ message: 'wrong' }] }),
          jsonSchema: { input: () => ({ type: 'object' }), output: () => ({ type: 'object' }) },
        },
      } as unknown as FlexibleSchema<unknown>
      await using code = codeMode({ tools: { strict: tool({ inputSchema, execute: () => 1 }) }, sandboxes: pool, typeCheck: 'off' })
      const message = await runCodeError(code, {
        code: `import json\nv = json.loads(${JSON.stringify(JSON.stringify(note))})\nawait strict(note=v)`,
      })
      const refusal = message.slice(message.indexOf('ValueError: Invalid arguments'))
      expect(refusal).toContain(SECRET)
      expect(new LogfireAttributeScrubber().scrubValue([], { 'exception.message': refusal })[0]['exception.message']).not.toContain(SECRET)
    }
  )

  test('still shows the start of other long texts', async () => {
    await using code = codeMode({ tools: { send: returning('a'.repeat(130)) }, sandboxes: pool, limits: { toolCalls: 1 } })
    expect(await runCodeError(code, { code: 'await send()\nawait send()' })).toContain(
      `- send({}) returned '${'a'.repeat(120)}' ... (130 chars total)`
    )
  })
})
