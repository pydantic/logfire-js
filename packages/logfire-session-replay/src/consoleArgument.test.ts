import { expect, it, vi } from 'vite-plus/test'
import { stringifyArg } from './consoleArgument'

it('stops at the capture budget without reading getters or serialization hooks', () => {
  const read = vi.fn<() => string>(() => 'fixture')
  const error = new Error()
  Object.defineProperty(error, 'stack', { get: read })
  for (const arg of [
    error,
    {
      get field() {
        return read()
      },
    },
    { toJSON: read },
    { value: 'x'.repeat(1024) },
    Array(100000),
    new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error()
        },
      }
    ),
  ]) {
    expect(stringifyArg(arg)).toBe('[Omitted]')
  }
  expect(read).not.toHaveBeenCalled()
})

it('bounds recursion, permits repeated references and never returns partial JSON', () => {
  const leaf = { x: 'hello' }
  const cycle: unknown[] = []
  cycle.push(cycle)
  expect(stringifyArg(cycle)).toBe('[Omitted]')
  expect(stringifyArg(Array.from({ length: 50 }).reduce<unknown>((value) => [value], leaf))).toBe('[Omitted]')
  expect(stringifyArg([leaf, leaf])).toBe('[{"x":"hello"},{"x":"hello"}]')
  expect(stringifyArg(['a'.repeat(1020)])).toHaveLength(1024)
  expect(stringifyArg(['a'.repeat(1021)])).toBe('[Omitted]')
  expect(stringifyArg(() => 42)).toBe('[Function]')
  expect(stringifyArg(Symbol('fixture'))).toBe('[Symbol]')
})

it('uses a stored console error stack and falls back to the message for stack getters', () => {
  const error = new Error('fixture')
  const read = vi.fn<() => string>(() => 'unexpected')
  Object.defineProperty(error, 'stack', { get: read, configurable: true })
  expect(stringifyArg(error)).toBe('fixture')
  expect(read).not.toHaveBeenCalled()
  Object.defineProperty(error, 'stack', { value: 'Error: fixture\n    at render (app.js:1:2)' })
  expect(stringifyArg(error)).toBe('Error: fixture\n    at render (app.js:1:2)')
})
