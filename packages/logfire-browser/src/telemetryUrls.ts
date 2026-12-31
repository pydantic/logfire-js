import { markSdkInternalError } from 'logfire'

export type TelemetryUrlKind = 'exact' | 'replay-base'

export interface TelemetryUrl {
  kind: TelemetryUrlKind
  url: string
}

// Browsers limit the size of a pattern that they can run, and the instrumentations match these
// patterns in each fetch and XHR call.
const MAX_PATTERN_URL_LENGTH = 8_192

/**
 * Build patterns for the URL forms used by browser exporters and
 * instrumentation. Exporters resolve against location.href, while browser
 * instrumentation resolves relative requests against document.baseURI.
 */
export function createTelemetryUrlPatterns(endpoints: readonly TelemetryUrl[]): RegExp[] {
  const patterns = new Map<string, RegExp>()

  for (const endpoint of endpoints) {
    for (const url of resolveUrlForms(endpoint.url)) {
      if (url.length > MAX_PATTERN_URL_LENGTH) {
        continue
      }
      const pattern = createEndpointPattern(endpoint.kind, url)
      patterns.set(`${pattern.source}/${pattern.flags}`, pattern)
    }
  }

  return [...patterns.values()]
}

/**
 * The endpoint that a relative URL names when the application calls `configure()`. A router can
 * change the page URL before the first export. A page URL's user name and password are left out,
 * because `fetch` rejects a URL that has them.
 */
export function resolveEndpointUrl(url: string): string {
  if (resolveUrl(url, undefined) !== undefined) {
    return url
  }
  const resolved = resolveUrl(url, getLocationHref())
  if (resolved === undefined) {
    return url
  }
  resolved.username = ''
  resolved.password = ''
  return resolved.href
}

export function assertBrowserReplayUrl(replayUrl: string): void {
  if (replayUrl.length === 0) {
    throw markSdkInternalError(new Error('logfire-browser: sessionReplay.replayUrl must be a non-empty browser URL'))
  }
  // A `srcdoc` or `blob:` page has a location that no relative URL resolves against. How the page was
  // opened does not make the option invalid.
  const bases = [getLocationHref(), getDocumentBaseUri()].filter((base) => base !== undefined && resolveUrl('/', base) !== undefined)
  const resolvedUrls = (bases.length === 0 ? ['https://logfire.invalid/'] : bases).map((base) => resolveUrl(replayUrl, base))
  if (resolvedUrls.some((resolved) => resolved === undefined)) {
    throw markSdkInternalError(new Error('logfire-browser: sessionReplay.replayUrl must be a valid browser URL'))
  }
  if (resolvedUrls.some((resolved) => resolved?.pathname === '/')) {
    throw markSdkInternalError(new Error('logfire-browser: sessionReplay.replayUrl must use a non-root path'))
  }
  if (resolvedUrls.some((resolved) => resolved?.search !== '' || resolved.hash !== '')) {
    throw markSdkInternalError(new Error('logfire-browser: sessionReplay.replayUrl must not contain a query or fragment'))
  }
}

export function isBrowserReplayUrlValid(replayUrl: string): boolean {
  try {
    assertBrowserReplayUrl(replayUrl)
    return true
  } catch {
    return false
  }
}

function resolveUrlForms(url: string): string[] {
  const forms = new Set([url])
  for (const base of [getLocationHref(), getDocumentBaseUri()]) {
    const resolved = resolveUrl(url, base)
    if (resolved === undefined) {
      continue
    }
    forms.add(resolved.href)
    // A relative endpoint takes the user name and password of the page URL.
    resolved.username = ''
    resolved.password = ''
    forms.add(resolved.href)
  }
  return [...forms]
}

function getLocationHref(): string | undefined {
  const location = Reflect.get(globalThis, 'location') as unknown
  if (typeof location !== 'object' || location === null) {
    return undefined
  }
  const href = Reflect.get(location, 'href') as unknown
  return typeof href === 'string' ? href : undefined
}

function getDocumentBaseUri(): string | undefined {
  const document = Reflect.get(globalThis, 'document') as unknown
  if (typeof document !== 'object' || document === null) {
    return undefined
  }
  const baseUri = Reflect.get(document, 'baseURI') as unknown
  return typeof baseUri === 'string' ? baseUri : undefined
}

function resolveUrl(url: string, base: string | undefined): URL | undefined {
  try {
    return base === undefined ? new URL(url) : new URL(url, base)
  } catch {
    return undefined
  }
}

function createEndpointPattern(kind: TelemetryUrlKind, url: string): RegExp {
  return kind === 'exact' ? createExactPattern(url) : createReplayBasePattern(url)
}

function createExactPattern(url: string): RegExp {
  const hashIndex = url.indexOf('#')
  const withoutHash = hashIndex === -1 ? url : url.slice(0, hashIndex)
  const queryIndex = withoutHash.indexOf('?')

  if (hashIndex !== -1) {
    return new RegExp(`^${escapeRegExp(url)}$`, 'u')
  }
  if (queryIndex !== -1) {
    return new RegExp(`^${escapeRegExp(withoutHash)}(?:#.*)?$`, 'u')
  }
  return new RegExp(`^${escapeRegExp(withoutHash)}(?:[?#].*)?$`, 'u')
}

function createReplayBasePattern(url: string): RegExp {
  const normalizedUrl = url === '/' ? url : url.replace(/\/+$/u, '')
  return new RegExp(`^${escapeRegExp(normalizedUrl)}/[^/?#]+(?:\\?[^#]*)?(?:#.*)?$`, 'u')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}
