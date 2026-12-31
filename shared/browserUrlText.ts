// Match only the start and path. Data URLs can contain spaces, so discard their payload through the end of the line.
const URL_PATH =
  /\bdata:[^\s,:]*,.*|(?:https?:\/\/|(^|[[\s("'@=:<`,])(?:[\w.+%~-]*\/|[\w.+%~-]+(?=[?#]\S)|(?=[?#][[\]\w.-]+=|#\/)))[^\s"<>`?#]*/iu
const EMBEDDED_URL_BOUNDARY = /(?=https?:\/\/)/iu
const LOCATION_SUFFIX_PATTERN = /:\d+:\d+\)?$/u
// Firefox and Safari put @ immediately before the frame URL. V8 starts the line with at.
const V8_FRAME_LINE_PATTERN = /^\s*at\s/u

// Keep quoted parameters and lists together, even across spaces. Only a delimiter
// that opened outside the URL can close it. Unbalanced values consume the rest of the line.
function queryEnd(line: string, start: number, position: number): number {
  const opening = line.charAt(start - 1)
  const wrapper = opening === '<' ? '>' : /["'`]/u.test(opening) ? opening : undefined
  let depth = 0
  let quote: string | undefined
  let escapedWrapper = false
  for (let i = position + 1; i < line.length; i++) {
    const char = line.charAt(i)
    const previous = line.charAt(i - 1)
    if (quote !== undefined) {
      if (char === '\\' && !escapedWrapper) {
        i++
      } else if (char === quote && (!escapedWrapper || previous === '\\') && !/\w/u.test(line.charAt(i + 1))) {
        quote = undefined
      }
      continue
    }
    if (depth === 0 && /\s/u.test(char)) {
      return i
    }
    if (depth === 0 && char === wrapper) {
      // A comma can separate JSON strings or belong to an unquoted query value.
      const next = line[i + 1] ?? ' '
      let after = i + 1
      while (/[)}\].!?:;]/u.test(line.charAt(after))) {
        after++
      }
      if (after === line.length || /\s/u.test(line.charAt(after)) || (next === ',' && /["'\s]/u.test(line[i + 2] ?? ' '))) {
        return i
      }
    }
    if (char === '[' || char === '{') {
      depth++
    } else if (char === ']' || char === '}') {
      depth = Math.max(0, depth - 1)
    } else if (
      (previous === '=' || (previous === '\\' && line[i - 2] === '=') || (depth > 0 && /[[{,:\s]/u.test(previous))) &&
      /["'`<]/u.test(char)
    ) {
      escapedWrapper = previous === '\\'
      quote = char === '<' ? '>' : char
    }
  }
  return line.length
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
  // Keep the cursor local because user-supplied policies can re-enter the scanner.
  const paths = new RegExp(URL_PATH.source, 'giu')
  return text
    .split('\n')
    .map((line) => {
      const isV8Frame = stackTrace && V8_FRAME_LINE_PATTERN.test(line)
      paths.lastIndex = 0
      let scanned = 0
      let result = ''
      let copied = 0
      let match: RegExpExecArray | null
      while ((match = paths.exec(line)) !== null) {
        const prefix = match.at(1)
        const start = match.index + (prefix?.length ?? 0)
        let end = paths.lastIndex
        const hasQuery = line[end] === '?' || line[end] === '#'
        if (hasQuery) {
          end = queryEnd(line, start, end)
          // Nested malformed URLs can cause repeated scans of the same suffix.
          // Bound work per line and withhold ambiguous data on exhaustion.
          scanned += end - start
          if (scanned > 8 * line.length) {
            return '[REDACTED]'
          }
          // Only commit to the full extent after a policy match. A quoted or
          // malformed query can contain another independently selected URL.
          paths.lastIndex++
        } else if (prefix !== undefined && !line.startsWith('//', start) && !/https?:\/\//iu.test(match[0])) {
          continue
        }
        const isFrame = isV8Frame || (stackTrace && line[start - 1] === '@')
        const location = isFrame ? LOCATION_SUFFIX_PATTERN.exec(line.slice(start, end))?.[0] : undefined
        if (location !== undefined) {
          end -= location.length
        } else {
          while (end > start && line[end - 1] === ')') {
            end--
          }
        }
        // Apostrophes are valid path characters. Only strip a paired outer quote.
        if (!hasQuery && line[start - 1] === "'") {
          const closing = line.slice(start, end).search(/'[)}\].!?:;,]*$/u)
          if (closing >= 0) {
            end = start + closing
          }
        }
        const full = line.slice(start, end)
        // A second URL separated by whitespace is independent, even when an
        // unmatched quote made the query scan extend to the end of the line.
        if (matches !== undefined && !matches(full) && !full.split(/\s/u, 1)[0]?.split(EMBEDDED_URL_BOUNDARY).some(matches)) {
          continue
        }
        paths.lastIndex = Math.max(paths.lastIndex, end)
        result += line.slice(copied, start) + redactPath(full, redact)
        // A space after '=' can introduce an unquoted value. Only discard the
        // ambiguous tail once the policy has selected this URL for redaction.
        if (hasQuery && full.endsWith('=') && /\s/u.test(line.charAt(end))) {
          return result
        }
        copied = end
      }
      return result + line.slice(copied)
    })
    .join('\n')
}
