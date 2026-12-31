import { expect, it } from 'vite-plus/test'

import { LogfireAttributeScrubber, NoopScrubber } from './AttributeScrubber'

it('withholds whole and partial matches in free text without changing attribute scrubbing', () => {
  const scrubber = new LogfireAttributeScrubber(['[0-9]{6}'])
  expect(scrubber.scrubText(['exception.message'], '123456')).toBe('[Scrubbed]')
  expect(scrubber.scrubText(['exception.message'], 'PIN 123456')).toBe('[Scrubbed]')
  expect(scrubber.scrubValue([], 'password=value')[0]).toBe("[Scrubbed due to 'password']")
  expect(NoopScrubber.scrubText(['exception.message'], 'password=value')).toBe('password=value')
})

it('applies the configured callback to stack messages and preserves frame locations', () => {
  const scrubber = new LogfireAttributeScrubber([], ({ path }) => path.join('.'))
  expect(scrubber.scrubText(['exception.stacktrace'], 'Error: password=value\n    at run (/auth.js:1:2)')).toBe(
    'exception.stacktrace\n    at run (/auth.js:1:2)'
  )
})
