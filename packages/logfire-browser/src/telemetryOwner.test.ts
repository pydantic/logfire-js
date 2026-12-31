import { afterEach, expect, it, vi } from 'vite-plus/test'

import { claimPage, createTelemetryOwner, resetPageOwnerForTests } from './telemetryOwner'
import type { TelemetryDestination } from './telemetryOwner'

afterEach(() => {
  resetPageOwnerForTests()
  vi.restoreAllMocks()
})

const north = { metrics: undefined, opaque: false, page: 'north', parts: ['https://proxy.example/traces'] }

function claim(destination: TelemetryDestination) {
  const owner = createTelemetryOwner(destination)
  claimPage(owner, destination)
  return owner
}

it.each([
  ['the same headers', {}, 0, false],
  ['other headers', { page: 'south' }, 700, false],
  ['unknown headers', { opaque: true }, 700, true],
])('decides who owns earlier page measurements after a configuration with %s', (_name, change, since, replacesUnknown) => {
  vi.spyOn(performance, 'now').mockReturnValue(700)
  const { destination } = claim(north)

  expect(createTelemetryOwner({ ...north, ...change })).toEqual({
    destination,
    metricsSince: since,
    replacesUnknown,
    replayDestination: undefined,
    since,
  })
})

it('keeps the account of metrics apart from the one of traces', () => {
  vi.spyOn(performance, 'now').mockReturnValue(700)
  const metrics = (page: string) => ({ ...north, metrics: { opaque: false, page } })
  claim(north)
  expect(claim(metrics('north'))).toMatchObject({ metricsSince: 0, since: 0 })
  claim(north)

  expect(createTelemetryOwner(metrics('north'))).toMatchObject({ metricsSince: 0, since: 0 })
  expect(createTelemetryOwner(metrics('south'))).toMatchObject({ metricsSince: 700, since: 0 })
  expect(createTelemetryOwner({ ...metrics('north'), page: 'south' })).toMatchObject({ metricsSince: 700, since: 700 })
})
