/**
 * @vitest-environment jsdom
 */
import * as fc from 'fast-check'
import { expect, it } from 'vite-plus/test'

import { LogfireAttributeScrubber } from '../../logfire-api/src/AttributeScrubber'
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
