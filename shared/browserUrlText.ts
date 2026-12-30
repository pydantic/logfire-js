// Once a query or fragment starts, quotes, backticks and angle brackets can be part of
// the value. Include quoted parameter values with spaces and the rest of the URL token.
// Data URLs can contain spaces too, so discard the rest of that line.
const TEXT_URL_PATTERN =
  /\bdata:[^\s,:]*,.*|(?:https?:\/\/|(^|[[\s("'@=:<`,])(?:[\w.-]*\/|[\w.-]+(?=[?#]\S)|(?=\?[\w.-]+=|#\/)))[^\s"<>`?#]*(?:[?#](?:="[^"]*"|=<[^<>]*>|=`[^`]*`|\S)*)?/giu
const EMBEDDED_URL_BOUNDARY = /(?=https?:\/\/)/iu
const LOCATION_SUFFIX_PATTERN = /:\d+:\d+\)?$/u
// Firefox and Safari put @ immediately before the frame URL. V8 starts the line with at.
const V8_FRAME_LINE_PATTERN = /^\s*at\s/u

// Scan backwards in linear time even for a long run of closing punctuation.
function closingPunctuation(match: string): string {
  let start = match.length
  while (start > 0 && (match[start - 1] === ')' || match[start - 1] === "'")) {
    start--
  }
  return match.slice(start)
}

// Parse each authority separately so an embedded URL's credentials never become path text.
// A query or fragment belongs to the last segment, even when it contains a redirect URL.
function redactPath(url: string, redact: (url: string) => string): string {
  if (/^data:/iu.test(url)) {
    return redact(url)
  }
  const boundary = url.search(/[?#]/u)
  const path = boundary === -1 ? url : url.slice(0, boundary)
  const parts = path.split(EMBEDDED_URL_BOUNDARY)
  if (parts.length === 1) {
    return redact(url)
  }
  const last = parts.length - 1
  return parts
    .map((part, index) => {
      if (index === 0 && !/^(?:https?:)?\/\//iu.test(part)) {
        return part
      }
      return redact(index === last && boundary !== -1 ? part + url.slice(boundary) : part)
    })
    .join('')
}

/** The caller decides which URLs to redact and how to represent them. Only frames keep line and column numbers. */
export function replaceUrlsInText(
  text: string,
  redact: (url: string) => string,
  stackTrace: boolean,
  matches?: (url: string) => boolean
): string {
  return text
    .split('\n')
    .map((line) => {
      const isV8Frame = stackTrace && V8_FRAME_LINE_PATTERN.test(line)
      return line.replace(TEXT_URL_PATTERN, (match: string, prefix: string | undefined, offset: number) => {
        const leading = prefix ?? ''
        const url = match.slice(leading.length)
        if (prefix !== undefined && !url.startsWith('//') && !/[?#]|https?:\/\//iu.test(url)) {
          return match
        }
        const isFrame = isV8Frame || (stackTrace && line[offset + leading.length - 1] === '@')
        const suffix = (isFrame ? LOCATION_SUFFIX_PATTERN.exec(match)?.[0] : undefined) ?? closingPunctuation(match)
        const full = url.slice(0, url.length - suffix.length)
        if (matches !== undefined && !matches(full) && !full.split(EMBEDDED_URL_BOUNDARY).some(matches)) {
          return match
        }
        return leading + redactPath(full, redact) + suffix
      })
    })
    .join('\n')
}
