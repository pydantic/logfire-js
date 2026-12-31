import { describe, expect, test } from 'vite-plus/test'

import { LogfireAttributeScrubber } from './AttributeScrubber'
import { isStackFrameLine } from './stackFrames'

describe('isStackFrameLine', () => {
  test.each([
    '    at save (/app/save.js:10:5)',
    '    at save (/Users/Jane Doe/auth/save.js:10:5)\r',
    '    at /app/save.js:10:5',
    '    at async /app/save.js:10:5',
    '    at async Promise.all (index 0)',
    '    at new Session (file:///app/session.ts:1:2)',
    '    at Object.<anonymous> (C:\\app\\auth.js:1:2)',
    '    at Object.get secret [as secret] (/app/a.js:1:2)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
    '    at node:internal/main/run_main_module:36:49',
    '    at Array.map (<anonymous>)',
    '    at eval (eval at load (/app/a.js:1:2), <anonymous>:1:1)',
    '    at [eval]:1:1',
    '    at evalmachine.<anonymous>:1:1',
    '    at Page (webpack-internal:///(rsc)/./app/auth/page.tsx:12:9)',
    '    at load (index.js:1:2)',
    'load@https://example.com/auth.js:2:4',
    '@https://example.com/auth.js:2:4',
    'async*load@https://example.com/auth.js:2:4',
    'promise callback*load@https://example.com/auth.js:2:4',
    'setTimeout handler*load@https://example.com/auth.js:2:4',
    'map@[native code]',
    'run@https://example.com/a.js line 5 > eval:1:1',
    '    at REPL1:1:7',
    '    at f (address at index.android.bundle:1:200)',
    '    at wasm://wasm/00aa:wasm-function[1]:0x12',
    'global code@https://example.com/auth.js:2:4',
  ])('accepts %j', (line) => {
    expect(isStackFrameLine(line)).toBe(true)
  })

  test.each([
    'at password reset 12:30:45',
    'at password:10:5',
    '    at login password=value (/app/a.js:1:2)',
    '    at the login with value (/app/a.js:1:2)',
    'user@example.com:10:5',
    'password value for jane@https://example.com/auth.js:2:4',
    `    at save (/app/${'a'.repeat(10_000)}.js:10:5)`,
  ])('rejects a message line', (line) => {
    expect(isStackFrameLine(line)).toBe(false)
  })
})

describe('text in exception.stacktrace', () => {
  const scrub = (stack: string) => new LogfireAttributeScrubber().scrubValue([], { 'exception.stacktrace': stack })

  test('redacts the message as one value and keeps the frames', () => {
    const [value, notes] = scrub('Error: wrong password:\n\nsome value\n    at login (/app/auth.js:1:2)\n    at run (/app/run.js:3:4)')

    expect(value['exception.stacktrace']).toBe(
      "[Scrubbed due to 'password']\n    at login (/app/auth.js:1:2)\n    at run (/app/run.js:3:4)"
    )
    expect(notes).toEqual([{ matched_substring: 'password', path: ['exception.stacktrace'] }])
  })

  test('keeps a message without a match when a cause is redacted', () => {
    const [value] = scrub('Error: outer\n    at a (/app/a.js:1:2)\nCaused by: Error: the secret is\nvalue\n    at b (/app/b.js:1:2)\n')

    expect(value['exception.stacktrace']).toBe(
      "Error: outer\n    at a (/app/a.js:1:2)\n[Scrubbed due to 'secret']\n    at b (/app/b.js:1:2)\n"
    )
  })

  test('returns a stack without a match unchanged', () => {
    const stack = 'Error: first\r\nsecond\r\n    at a (/app/auth.js:1:2)\r\n\r\n'

    expect(scrub(stack)).toEqual([{ 'exception.stacktrace': stack }, []])
  })
})
