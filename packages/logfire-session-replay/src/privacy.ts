import { replaceUrlsInText } from '../../../shared/browserUrlText'

export function matchesUrlPatterns(url: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => {
    try {
      return new RegExp(pattern.source, pattern.flags).test(url)
    } catch {
      // An engine can give up on a pattern. A URL that was not checked is redacted.
      return true
    }
  })
}

/** Rewrites a URL after query and fragment removal, for example to replace tokens in its path. */
export type UrlTransform = (url: string) => string

// Keeps the work for one URL small. Servers do not accept addresses near this length.
export const MAX_URL_LENGTH = 4_096
const SCHEME_PATTERN = /^[a-z][\d+.a-z-]*:/iu

export function redactUrl(url: string, patterns: readonly RegExp[], baseUrl: string, transformUrl?: UrlTransform): string {
  const redacted = isTooLong(url) ? withoutAddress(url) : matchesUrlPatterns(url, patterns) ? stripQueryAndFragment(url, baseUrl) : url
  return transformUrl === undefined ? redacted : applyUrlTransform(redacted, transformUrl)
}

// Embedded content is not an address, so no length limit applies to it.
function isTooLong(url: string): boolean {
  return url.length > MAX_URL_LENGTH && !/^[\0- ]*data:/iu.test(url)
}

/** Keeps the scheme of a URL whose other parts cannot be told apart. */
function withoutAddress(url: string): string {
  // The URL parser removes C0 controls and spaces around a URL, and tabs and newlines anywhere.
  const start = url.slice(0, 64).replace(/^[\0- ]+|[\t\n\r]/gu, '')
  return SCHEME_PATTERN.exec(start)?.[0].toLowerCase() ?? '[REDACTED]'
}

let parsedPage: { page: URL; url: string } | undefined

/** Parses the page URL once for all URLs that are compared with it or resolved against it. */
function parsePageUrl(url: string): URL {
  if (parsedPage?.url !== url) {
    const fragmentStart = url.indexOf('#')
    parsedPage = { page: new URL(fragmentStart === -1 ? url : url.slice(0, fragmentStart)), url }
  }
  return parsedPage.page
}

/** The page address that relative URLs resolve against, without its query and fragment. */
function pageBase(pageUrl: string): string {
  const { origin, pathname } = parsePageUrl(pageUrl)
  return `${origin}${pathname.length > MAX_URL_LENGTH ? '/' : pathname}`
}

// Hash-routed apps put paths and queries in the fragment, such as `#/reset?token=...`, so only a
// plain element id is allowed through, not any value that starts with `#`.
const ELEMENT_ID_REFERENCE_PATTERN = /^#[\w.:-]*$/u

/**
 * Whether `value` is a same-document element reference, such as SVG `<use href="#icon">` or an
 * `<a href="#section">` anchor. It loads nothing and names an element id that the recorded DOM
 * already holds, so stripping its fragment only breaks playback.
 */
export function isElementIdReference(value: string): boolean {
  return ELEMENT_ID_REFERENCE_PATTERN.test(value)
}

/**
 * The recorded form of a link to an element of the page at `pageUrl`, with the element's id. A link
 * counts as one to the page when both have the same address after redaction. The recording has no
 * more detail than that.
 */
export function redactPageReference(
  url: string,
  patterns: readonly RegExp[],
  pageUrl: string,
  transformUrl: UrlTransform | undefined,
  recordsElementId: (elementId: string) => boolean
): string | undefined {
  const fragmentStart = url.indexOf('#')
  const fragment = url.slice(fragmentStart)
  if (fragmentStart === -1 || url.length > MAX_URL_LENGTH || !isElementIdReference(fragment)) {
    return undefined
  }
  if (url === '#') {
    return redactUrl(url, [], pageUrl, transformUrl)
  }
  if (fragment === '#' || !recordsElementId(fragment.slice(1))) {
    return undefined
  }
  if (fragmentStart === 0) {
    return redactUrl(url, [], pageUrl, transformUrl)
  }
  try {
    const page = parsePageUrl(pageUrl)
    const target = new URL(url.slice(0, fragmentStart), page).href
    const address = redactUrl(target, patterns, pageUrl)
    const pageAddress = redactUrl(page.href, patterns, pageUrl)
    if (
      address !== pageAddress &&
      (transformUrl === undefined || applyUrlTransform(address, transformUrl) !== applyUrlTransform(pageAddress, transformUrl))
    ) {
      return undefined
    }
    return redactUrl(`${address}${fragment}`, [], pageUrl, transformUrl)
  } catch {
    return undefined
  }
}

/**
 * How a recording shows an address on the origin of the page, without a query. A stylesheet URL is only
 * compared with the page in this form. Otherwise the recorded stylesheet would tell whether a URL in it
 * matches a part of the page address that the recording hides.
 */
function recordedPath(pathname: string, page: URL, patterns: readonly RegExp[], transformUrl: UrlTransform | undefined): string {
  return redactUrl(`${page.protocol}//${page.host}${pathname}`, patterns, page.href, transformUrl)
}

/**
 * The `#id` form of a stylesheet URL that names an element of the page at `pageUrl`. rrweb resolves
 * `url(#blur)` in a `<style>` element as it resolves a relative path. So on the page
 * `/app/live?tab=1` it records `/app/#blur`, without the page name and query.
 */
export function cssElementReference(
  url: string,
  patterns: readonly RegExp[],
  pageUrl: string,
  transformUrl: UrlTransform | undefined,
  recordsElementId: (elementId: string) => boolean
): string | undefined {
  if (isElementIdReference(url)) {
    return url
  }
  if (url.length > MAX_URL_LENGTH || !url.includes('#')) {
    return undefined
  }
  try {
    const page = parsePageUrl(pageUrl)
    const target = new URL(url, page)
    if (target.protocol !== page.protocol || target.host !== page.host || target.hash === '' || !isElementIdReference(target.hash)) {
      return undefined
    }
    const pageName = page.pathname.slice(page.pathname.lastIndexOf('/') + 1)
    const isDirectory = pageName !== '' && target.pathname.endsWith('/')
    const pathname = isDirectory ? `${target.pathname}${pageName}` : target.pathname
    if (recordedPath(pathname, page, patterns, transformUrl) !== recordedPath(page.pathname, page, patterns, transformUrl)) {
      return undefined
    }
    // An address on the page path can hold the page's own fragment, which can be private. rrweb leaves
    // that fragment out when it resolves a URL against the directory.
    const pageFragment = pageUrl.includes('#') ? pageUrl.slice(pageUrl.indexOf('#')) : ''
    const canHoldPageFragment = !isDirectory && pageFragment.length > 1 && isElementIdReference(pageFragment)
    return canHoldPageFragment && !recordsElementId(target.hash.slice(1)) ? undefined : target.hash
  } catch {
    return undefined
  }
}

/**
 * Removes from a stylesheet URL what can come from the page address. rrweb resolves a relative URL
 * against everything before the last `/` of that address, which keeps userinfo, and keeps the query
 * when it holds a `/`. The part before that `/` can stay on the page's own path, as in `url(.)`. A query
 * of the URL's own, such as `?v=4` or a font family, stays, because the stylesheet or font can depend
 * on it. `baseUrls` are the addresses that rrweb resolves against, one for each recorded document.
 */
export function cleanStylesheetUrl(
  url: string,
  patterns: readonly RegExp[],
  pageUrl: string,
  transformUrl: UrlTransform | undefined,
  baseUrls: () => readonly string[] = () => [pageUrl]
): string {
  let cleaned = url
  if (isTooLong(url)) {
    cleaned = withoutAddress(url)
  } else if (/^\s*(?:[a-z][\d+.a-z-]*:)?[/\\]{2}/iu.test(url) && matchesUrlPatterns(url, patterns)) {
    try {
      const page = parsePageUrl(pageUrl)
      const parsed = new URL(url, page)
      const isOnBasePath = () =>
        baseUrls().some((baseUrl) => {
          const base = new URL(baseUrl)
          return (
            base.search.includes('/') &&
            parsed.protocol === base.protocol &&
            parsed.host === base.host &&
            recordedPath(parsed.pathname, base, patterns, transformUrl) === recordedPath(base.pathname, base, patterns, transformUrl)
          )
        })
      const hasQuery = parsed.search !== '' && (parsed.search.includes('/') || isOnBasePath())
      const hasFragment = parsed.hash !== '' && !isElementIdReference(parsed.hash)
      if (hasQuery || hasFragment || parsed.username !== '' || parsed.password !== '') {
        parsed.username = ''
        parsed.password = ''
        parsed.search = hasQuery ? '' : parsed.search
        parsed.hash = hasFragment ? '' : parsed.hash
        cleaned = parsed.href
      }
    } catch {
      cleaned = withoutAddress(url)
    }
  }
  return transformUrl === undefined ? cleaned : applyUrlTransform(cleaned, transformUrl)
}

// A failing transform keeps the built-in result, so a bug in it never restores a stripped query.
function applyUrlTransform(url: string, transformUrl: UrlTransform): string {
  try {
    const transformed = transformUrl(url)
    return typeof transformed === 'string' ? transformed : url
  } catch {
    return url
  }
}

function stripQueryAndFragment(url: string, baseUrl: string): string {
  try {
    // A URL with a scheme and a host does not depend on the page, so the page is not read for it.
    const parsed = /^[a-z][\d+.a-z-]*:\/\//iu.test(url) ? new URL(url) : new URL(url, pageBase(baseUrl))
    // Opaque URLs such as `mailto:` and `data:` hold their content in the path, and a `blob:` path
    // repeats its origin, so only the scheme is kept.
    if (parsed.origin === 'null' || parsed.protocol === 'blob:') {
      return parsed.protocol
    }
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    // What follows a scheme or `//` can be userinfo or a phone number rather than a host.
    if (!url.includes('@') && (withoutAddress(url) !== '[REDACTED]' || /^\s*[/\\]{2}/u.test(url))) {
      return withoutAddress(url)
    }
    const [withoutQuery = url] = url.split('?')
    const [withoutHash = withoutQuery] = withoutQuery.split('#')
    // Splitting nested URLs can leave an incomplete authority. Without a parsed host
    // we cannot distinguish userinfo from path text.
    return withoutHash.includes('@') ? '[REDACTED]' : withoutHash
  }
}

/** Redact each recognized URL inside free text, such as a stack trace, that matches `patterns`. */
export function redactUrlsInText(
  text: string,
  patterns: readonly RegExp[],
  baseUrl: string,
  // Only text known to be a stack trace keeps `:line:column` after a frame URL. Elsewhere, such as in
  // console arguments, a line that merely looks like a frame must not restore digits from a query.
  { stackTrace = false, onRedact }: { stackTrace?: boolean; onRedact?: (url: string) => void } = {}
): string {
  if (patterns.length === 0) {
    return text
  }
  return replaceUrlsInText(
    text,
    (url) => {
      onRedact?.(url)
      return stripQueryAndFragment(url, baseUrl)
    },
    stackTrace,
    (url) => matchesUrlPatterns(url, patterns)
  )
}

/** Apply `redact` to each image candidate URL in a `srcset` value, keeping the descriptors. */
export function redactSrcset(value: string, redact: (url: string) => string): string {
  // Follows the HTML srcset grammar: a URL runs to whitespace, trailing commas end its candidate, and
  // otherwise descriptors run to the next comma. A comma inside a URL therefore stays in that URL.
  let result = ''
  let position = 0
  while (position < value.length) {
    const separatorStart = position
    while (position < value.length && /[\s,]/u.test(value[position] ?? '')) {
      position++
    }
    result += value.slice(separatorStart, position)
    if (position >= value.length) {
      break
    }
    const urlStart = position
    while (position < value.length && !/\s/u.test(value[position] ?? '')) {
      position++
    }
    let urlEnd = position
    while (urlEnd > urlStart && value[urlEnd - 1] === ',') {
      urlEnd--
    }
    result += redact(value.slice(urlStart, urlEnd)) + value.slice(urlEnd, position)
    if (urlEnd < position) {
      continue
    }
    const descriptorStart = position
    while (position < value.length && value[position] !== ',') {
      position++
    }
    result += value.slice(descriptorStart, position)
  }
  return result
}

// `url(` and `src(` load a URL, `image-set()` also takes bare URL strings, and a backslash escape
// can spell any of them, so CSS text with none of these tokens cannot reference a URL.
const CSS_URL_REFERENCE_PATTERN = /\\|url|image-set|src\(/iu

/** Whether CSS text, such as an inline `style` value, could reference a URL. */
export function mayReferenceCssUrl(value: string): boolean {
  return CSS_URL_REFERENCE_PATTERN.test(value)
}

/**
 * Cut `text` to at most `maxLength` UTF-16 code units and return the kept text with the number of
 * code units dropped.
 */
export function cutText(text: string, maxLength: number): [kept: string, dropped: number] {
  if (text.length <= maxLength) {
    return [text, 0]
  }
  // Cutting between the halves of a surrogate pair leaves a lone surrogate, which has no UTF-8
  // encoding once the text is sent. Drop the whole character instead.
  const lastCode = text.charCodeAt(maxLength - 1)
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxLength - 1 : maxLength
  return [text.slice(0, end), text.length - end]
}

export function truncationSuffix(dropped: number): string {
  return dropped === 0 ? '' : `...(+${String(dropped)} chars)`
}

export function truncateText(text: string, maxLength: number): string {
  const [kept, dropped] = cutText(text, maxLength)
  return `${kept}${truncationSuffix(dropped)}`
}
