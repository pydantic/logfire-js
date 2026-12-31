export const MAX_SCRIPT_ATTRIBUTE_CODE_POINTS = 200
export const MAX_SCRIPT_SOURCE_URL_CODE_POINTS = 2_048

export interface NormalizedScriptAttributes {
  duration: number
  functionName?: string
  // Raw invokers can include script URLs, element IDs, or embedded src attributes.
  invokerType?: ScriptInvokerType
  sourceUrl?: string
}

const SCRIPT_INVOKER_TYPES = new Set<ScriptInvokerType>([
  'classic-script',
  'module-script',
  'event-listener',
  'user-callback',
  'resolve-promise',
  'reject-promise',
])

export function capScriptAttribute(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined
  }

  return capCodePoints(value, MAX_SCRIPT_ATTRIBUTE_CODE_POINTS)
}

/** Returns what may be reported for a page URL, or `undefined` to leave it out. */
export type PageUrlPolicy = (url: URL) => string | undefined

/**
 * The browser reports the URL of the document as the source of an inline script. A page URL follows the
 * application's policy for page URLs, and the URL of a script file does not.
 */
export function normalizeScriptSourceUrl(value: unknown, pageUrlPolicy?: PageUrlPolicy): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined
  }

  try {
    const baseUrl = getCurrentPageUrl()
    const url = baseUrl === undefined ? new URL(value) : new URL(value, baseUrl)
    if (pageUrlPolicy !== undefined && isPageUrl(url)) {
      // The application decides on the whole URL, as it does for the URL of the page.
      const reported = pageUrlPolicy(url)
      return reported === undefined ? undefined : capCodePoints(reported, MAX_SCRIPT_SOURCE_URL_CODE_POINTS)
    }
    url.search = ''
    url.hash = ''
    url.username = ''
    url.password = ''
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return capCodePoints(url.href, MAX_SCRIPT_SOURCE_URL_CODE_POINTS)
    }
    if (url.protocol === 'blob:') {
      return url.origin === 'null' ? 'blob:' : capCodePoints(`blob:${url.origin}`, MAX_SCRIPT_SOURCE_URL_CODE_POINTS)
    }
    return url.protocol
  } catch {
    return undefined
  }
}

export function normalizeScriptEntry(value: unknown, pageUrlPolicy?: PageUrlPolicy): NormalizedScriptAttributes | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }

  const entry = value as {
    duration?: unknown
    invokerType?: unknown
    sourceFunctionName?: unknown
    sourceURL?: unknown
  }
  if (typeof entry.duration !== 'number' || !Number.isFinite(entry.duration) || entry.duration < 0) {
    return undefined
  }

  const functionName = capScriptAttribute(entry.sourceFunctionName)
  const sourceUrl = normalizeScriptSourceUrl(entry.sourceURL, pageUrlPolicy)
  return {
    duration: entry.duration,
    ...(functionName === undefined ? {} : { functionName }),
    ...(isScriptInvokerType(entry.invokerType) ? { invokerType: entry.invokerType } : {}),
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
  }
}

const SCRIPT_FILE_PATTERN = /\.[cm]?[jt]sx?$/iu

function withoutQuery(url: URL): string {
  return `${url.origin}${url.pathname}`
}

/**
 * Whether a same-origin source URL is a page rather than a script file. The document can have had
 * other URLs before this one, and a same-origin frame has its own, so a URL counts as a page unless
 * something shows that it is a script file.
 */
function isPageUrl(url: URL): boolean {
  const pageUrl = getCurrentPageUrl()
  if (pageUrl === undefined || url.origin !== new URL(pageUrl).origin || !/^https?:$/u.test(url.protocol)) {
    return false
  }
  const source = withoutQuery(url)
  if (source === withoutQuery(new URL(pageUrl))) {
    return true
  }
  return !SCRIPT_FILE_PATTERN.test(url.pathname) && !isLoadedScript(source)
}

function isLoadedScript(source: string): boolean {
  try {
    return globalThis.performance
      .getEntriesByType('resource')
      .some((entry) => entry.initiatorType === 'script' && withoutQuery(new URL(entry.name)) === source)
  } catch {
    return false
  }
}

function getCurrentPageUrl(): string | undefined {
  try {
    const href = (globalThis as { location?: { href?: string } }).location?.href
    return href === undefined || href === '' ? undefined : href
  } catch {
    return undefined
  }
}

function isScriptInvokerType(value: unknown): value is ScriptInvokerType {
  return typeof value === 'string' && SCRIPT_INVOKER_TYPES.has(value as ScriptInvokerType)
}

function capCodePoints(value: string, maximum: number): string {
  const codePoints = Array.from(value)
  return codePoints.length <= maximum ? value : codePoints.slice(0, maximum).join('')
}
