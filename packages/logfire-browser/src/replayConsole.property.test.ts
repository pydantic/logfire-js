/**
 * @vitest-environment jsdom
 */
import * as fc from 'fast-check'
import { expect, it } from 'vite-plus/test'

import { LogfireAttributeScrubber } from '../../logfire-api/src/AttributeScrubber'
import { stringifyArg } from '../../logfire-session-replay/src/consoleArgument'
import { sanitizeCustomEvent } from '../../logfire-session-replay/src/replayText'
import { CustomTag, EventType } from '../../logfire-session-replay/src/types'

it('protects labels split across console substitutions before URL redaction', () => {
  const options = { patterns: [/.+/u], scrubber: new LogfireAttributeScrubber(['customLabel']) }
  const splitLabel = fc
    .constantFrom('password', 'api_key', 'accessToken', 'customLabel')
    .chain((label) => fc.integer({ min: 1, max: label.length - 1 }).map((i) => [label.slice(0, i), label.slice(i)] as const))
  fc.assert(
    fc.property(splitLabel, fc.constantFrom('', 'GET /items?', 'GET https://test.dev/#'), fc.boolean(), ([left, right], prefix, style) => {
      const args = style ? [prefix + left + '%c' + right + '=%s', 'color:red', 'fixture'] : [prefix + left + '%s=%s', right, 'fixture']
      const data = { tag: CustomTag.Console, payload: { args } }
      const result = sanitizeCustomEvent({ type: EventType.Custom, data, timestamp: 1 }, data, options)
      expect(result.data).toEqual({ tag: CustomTag.Console, payload: { args: Array<string>(args.length).fill('[Scrubbed]') } })
    }),
    { numRuns: 500 }
  )
})

it('does not repeat replacement callbacks for aggregate views or stack copies', () => {
  fc.assert(
    fc.property(fc.constantFrom('password', 'api_key', 'customLabel'), fc.boolean(), fc.boolean(), (label, consoleEvent, allow) => {
      let calls = 0
      const scrubber = new LogfireAttributeScrubber(['customLabel'], ({ value }) => {
        calls++
        return allow ? value : 'hidden'
      })
      const message = label + '=fixture'
      const data = consoleEvent
        ? { tag: CustomTag.Console, payload: { args: [label, 'fixture'] } }
        : { tag: CustomTag.Error, payload: { message, stack: 'Error: ' + message + '\n    at load (/x.js:1:2)' } }
      sanitizeCustomEvent({ type: EventType.Custom, data, timestamp: 1 }, data, { patterns: [/.+/u], scrubber })
      expect(calls).toBe(1)
    })
  )
})

it('never restores redacted text across stack and message truncation boundaries', () => {
  const options = { patterns: [/.+/u], scrubber: new LogfireAttributeScrubber() }
  fc.assert(
    fc.property(fc.integer({ min: 985, max: 1060 }), fc.constantFrom('Error: ', 'TypeError: '), (n, prefix) => {
      const message = 'x'.repeat(n) + '\npassword:\n    at fixture (/foo.js:1:2)'
      const data = { tag: CustomTag.Error, payload: { message, stack: prefix + message + '\n    at load (/x.js:1:2)' } }
      const result = sanitizeCustomEvent({ type: EventType.Custom, data, timestamp: 1 }, data, options)
      expect(JSON.stringify(result)).not.toContain('fixture')
    }),
    { numRuns: 500 }
  )
})

it('emits complete bounded JSON or an omission marker', () => {
  fc.assert(
    fc.property(fc.array(fc.jsonValue(), { maxLength: 8 }), (values) => {
      const expected = JSON.stringify(values)
      expect(stringifyArg(values)).toBe(expected.length > 1024 ? '[Omitted]' : expected)
    }),
    { numRuns: 500 }
  )
})
