// Recognize a start without consuming another candidate in the path. Bare
// words need query syntax to distinguish them from JS expressions and prose.
const URL_START =
  /\bdata:[^\s,:]*,|https?:\/\/|(^|[[\s("'@=:<`,])(?:[\w.+%~-]*\/|[\w.+%~-]+(?=[?#][[\]\w.%+~-]+=|#\/)|[\w.-]+\.[\w-]+(?=[?#](?!\.))|(?=[?#][[\]\w.-]+=|#\/))/iu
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
      const next = line.charAt(i + 1)
      // A quoted list may continue outside an apparent closing quote.
      if (next === ',') {
        let item = i + 2
        while (/\s/u.test(line.charAt(item))) {
          item++
        }
        if (line[item] === wrapper) {
          const close = line.indexOf(wrapper, item + 1)
          if (close >= 0 && /[&#]/u.test(line.charAt(close + 1))) {
            i = close
            continue
          }
        }
        if (item !== i + 2 || !/\w/u.test(line.charAt(item)) || wrapper !== "'") {
          return i
        }
      } else if (next === '' || /[\s)}\]>:;]/u.test(next) || (/[.!?]/u.test(next) && !/\w/u.test(line.charAt(i + 2)))) {
        return i
      }
    }
    const beforeQuote = previous === '\\' ? line.charAt(i - 2) : previous
    if (char === '[' || char === '{') {
      depth++
    } else if (char === ']' || char === '}') {
      depth = Math.max(0, depth - 1)
    } else if ((beforeQuote === '=' || (depth > 0 && /[[{,:\s]/u.test(beforeQuote))) && /["'`<]/u.test(char)) {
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

interface Candidate {
  start: number
  end: number
  discardTail: boolean
  data: boolean
  eligible: boolean
}

function recognize(line: string, start: number, cursor: number, frame: boolean): Candidate {
  const data = line.slice(start, start + 5).toLowerCase() === 'data:'
  let end = data ? line.length : cursor
  if (!data) {
    while (end < line.length) {
      const char = line.charAt(end)
      if (/[\s"<>\x60?#]/u.test(char)) {
        break
      }
      if (char === "'" && line[start - 1] === "'" && !/\w/u.test(line.charAt(end + 1))) {
        break
      }
      if ((char === ',' || char === '=' || char === '(') && line[end + 1] === '/') {
        break
      }
      end++
    }
  }
  const query = line[end] === '?' || line[end] === '#'
  if (query) {
    end = queryEnd(line, start, end)
  }
  const eligible = query || data || line.startsWith('//', start) || /https?:\/\//iu.test(line.slice(start, end))
  const location = frame ? LOCATION_SUFFIX_PATTERN.exec(line.slice(start, end))?.[0] : undefined
  if (location !== undefined) {
    end -= location.length
  } else {
    while (end > start && line[end - 1] === ')') {
      end--
    }
  }
  return { start, end, data, eligible, discardTail: query && line[end - 1] === '=' && /\s/u.test(line.charAt(end)) }
}

function selected(url: string, data: boolean, matches: (url: string) => boolean): boolean {
  if (matches(url)) {
    return true
  }
  // Embedded absolute URLs in gateways and redirects share the enclosing policy.
  // Opaque payloads have no such structure. Scan their contents independently on a miss.
  if (data) {
    return false
  }
  const parts = url.split(/\s/u, 1)[0]?.split(EMBEDDED_URL_BOUNDARY) ?? []
  return parts.length > 1 && parts.some(matches)
}

/** The caller decides which URLs to redact and how to represent them. Only frames keep line and column numbers. */
export function replaceUrlsInText(
  text: string,
  redact: (url: string) => string,
  stackTrace: boolean,
  matches?: (url: string) => boolean
): string {
  const starts = new RegExp(URL_START.source, 'giu')
  return text
    .split('\n')
    .map((line) => {
      starts.lastIndex = 0
      const v8 = stackTrace && V8_FRAME_LINE_PATTERN.test(line)
      let scanned = 0
      let copied = 0
      let result = ''
      let match: RegExpExecArray | null
      while ((match = starts.exec(line)) !== null) {
        const start = match.index + (match.at(1)?.length ?? 0)
        const candidate = recognize(line, start, starts.lastIndex, v8 || (stackTrace && line[start - 1] === '@'))
        // A query-only candidate can have a zero-width start. On a policy miss
        // resume inside the candidate to find nested or adjacent URLs.
        starts.lastIndex = Math.max(start + 1, starts.lastIndex)
        scanned += candidate.end - start
        if (scanned > 8 * line.length) {
          return '[REDACTED]'
        }
        if (!candidate.eligible) {
          continue
        }
        const url = line.slice(candidate.start, candidate.end)
        if (matches && !selected(url, candidate.data, matches)) {
          continue
        }
        result += line.slice(copied, start) + redactPath(url, redact)
        if (candidate.discardTail) {
          return result
        }
        copied = candidate.end
        starts.lastIndex = Math.max(starts.lastIndex, copied)
      }
      return result + line.slice(copied)
    })
    .join('\n')
}
