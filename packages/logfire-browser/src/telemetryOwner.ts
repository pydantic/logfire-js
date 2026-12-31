/**
 * Some state outlives a configuration: the session record in `sessionStorage`, and what the browser
 * measured for the page. Each belongs to the destination that was configured when it was recorded,
 * so a later configuration with another destination does not take it over.
 */
export interface TelemetryOwner {
  /** Identifies where traces go. */
  destination: string
  /** Identifies where replay uploads go. Undefined without session replay. */
  replayDestination: string | undefined
  /** The page had an earlier configuration, and whether it sent data to the same place is not known. */
  replacesUnknown: boolean
  /** Page measurements from before this time, on the `performance.now()` timeline, belong to another owner. */
  since: number
  /** The same for measurements that go to metrics, which can have an account of their own. */
  metricsSince: number
}

interface PageDestination {
  /** Can hold a value that changes on each page load, such as a header, so only this page compares it. */
  page: unknown
  /** The headers are not known yet, so two destinations can look the same. */
  opaque: boolean
}

export interface TelemetryDestination extends PageDestination {
  /** The values that select the destination and stay the same across page loads. */
  parts: unknown[]
  /** Undefined without metrics. */
  metrics: PageDestination | undefined
}

interface PageOwner {
  destination: string
  opaque: boolean
  since: number
}

let pageOwner: PageOwner | undefined
let pageMetricsOwner: PageOwner | undefined

function ownedSince(owner: PageOwner | undefined, { opaque, page }: PageDestination): number {
  if (owner === undefined) {
    return 0
  }
  return owner.destination === fingerprint([page]) && !opaque && !owner.opaque ? owner.since : performance.now()
}

export function createTelemetryOwner(destination: TelemetryDestination, replayParts?: unknown[]): TelemetryOwner {
  const since = ownedSince(pageOwner, destination)
  return {
    destination: fingerprint(destination.parts),
    metricsSince: Math.max(since, destination.metrics === undefined ? 0 : ownedSince(pageMetricsOwner, destination.metrics)),
    replacesUnknown: pageOwner !== undefined && (pageOwner.opaque || destination.opaque),
    replayDestination: replayParts === undefined ? undefined : fingerprint(replayParts),
    since,
  }
}

/** Called when `configure()` succeeded. A failed one recorded nothing, so the page has no owner yet. */
export function claimPage({ metricsSince, since }: TelemetryOwner, { metrics, opaque, page }: TelemetryDestination): void {
  pageOwner = { destination: fingerprint([page]), opaque, since }
  // A configuration without metrics does not hide the account of an earlier one.
  if (metrics !== undefined) {
    pageMetricsOwner = { destination: fingerprint([metrics.page]), opaque: metrics.opaque, since: metricsSince }
  }
}

export function resetPageOwnerForTests(): void {
  pageOwner = undefined
  pageMetricsOwner = undefined
}

/**
 * A short hash, because the record in `sessionStorage` must not hold a token. It has to be
 * synchronous, which Web Crypto is not. It only tells destinations apart.
 */
function fingerprint(parts: unknown[]): string {
  const text = JSON.stringify(parts)
  let high = 0xdeadbeef
  let low = 0x41c6ce57
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    high = Math.imul(high ^ code, 2654435761)
    low = Math.imul(low ^ code, 1597334677)
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909)
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909)
  return (4294967296 * (2097151 & low) + (high >>> 0)).toString(36)
}
