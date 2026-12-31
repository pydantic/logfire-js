// Recognize a start without consuming another candidate in the path. Bare
// words need query syntax to distinguish them from JS expressions and prose.
// The colon of another scheme does not start a protocol-relative URL, so frames such as
// webpack://app/a.js stay intact. data?.item in an expression reads the same as page.html?.item, so both lose their tail.
const URL_START =
  /\bdata:[^\s,:]*,|(?:https?|\bwss?):\/\/|(^|[[\s("'@=<`,]|:(?!\/\/))(?:[\w.+%~-]*\/|[\w.+%~-]+(?=[?#][^\s?#"'<>`=]+=|#\/)|[\w.-]+\.[\w-]+(?=[?#])|(?=[?#][^\s?#"'<>`=]+=|#\/))/iu
const EMBEDDED_URL_BOUNDARY = /(?=https?:\/\/|\bwss?:\/\/)/iu
// Adjacent URLs that no policy selects are each scanned to the end of the run. This is
// fast on short lines, so only long ones need a limit relative to their length.
const MIN_SCAN_BUDGET = 200_000
const LOCATION_SUFFIX_PATTERN = /:\d+:\d+\)?$/u
// Firefox and Safari put @ immediately before the frame URL. V8 starts the line with at.
const V8_FRAME_LINE_PATTERN = /^\s*at\s/u

// Doubled quotes in entity keys and apostrophes inside words are data.
function quotedEnd(line: string, open: number, wrapper: string): number {
  for (let i = open + 1; i < line.length; i++) {
    if (line[i] === '\\') {
      i++
    } else if (line[i] === wrapper) {
      if (line[i + 1] === wrapper) {
        i++
      } else if (wrapper !== "'" || !/\w/u.test(line.charAt(i - 1)) || !/\w/u.test(line.charAt(i + 1))) {
        return i
      }
    }
  }
  return -1
}

// A sequence such as a','b','c' is part of the current query only when
// the list continues into another parameter, rather than a separate argument.
function listContinuation(line: string, start: number, wrapper: string): number | undefined {
  let cursor = start
  while (line[cursor] === ',') {
    cursor++
    while (/\s/u.test(line.charAt(cursor))) {
      cursor++
    }
    if (line[cursor] !== wrapper) {
      return undefined
    }
    const close = quotedEnd(line, cursor, wrapper)
    if (close === -1) {
      return undefined
    }
    // A separate query starts another URL. Stop here so an array of
    // adjacent URLs does not rescan all remaining elements for every item.
    if (/[?#]/u.test(line.slice(cursor + 1, close))) {
      return undefined
    }
    cursor = close + 1
    if (/[&#]/u.test(line.charAt(cursor))) {
      return close
    }
  }
  return undefined
}

// A quote followed by path or query data belongs to the URL, including one that
// could start another list item. Only stop at a wrapper boundary or a source location.
function endsSingleQuotedUrl(line: string, end: number): boolean {
  const suffix = line.slice(end + 1)
  return /^[)\]}.!,;:]*(?:$|[\s"<>`])/u.test(suffix) || /^:\d+:\d+\)?(?:$|\s)/u.test(suffix)
}

// Keep quoted parameters and lists together, even across spaces. Only a delimiter
// that opened outside the URL can close it. Unbalanced values consume the rest of the line.
function queryEnd(line: string, start: number, position: number): number {
  const opening = line.charAt(start - 1)
  const wrapper = opening === '<' ? '>' : /["'`]/u.test(opening) ? opening : undefined
  let depth = 0
  let quote: string | undefined
  let escapedWrapper = false
  // A list that does not continue the query from one item does not from the next.
  // Looking only once keeps long lists linear.
  let mayContinue = true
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
      if (next === ',' && mayContinue) {
        const continuation = listContinuation(line, i + 1, char)
        if (continuation !== undefined) {
          i = continuation
          continue
        }
        mayContinue = false
      }
      if (wrapper === "'") {
        if (endsSingleQuotedUrl(line, i)) {
          return i
        }
      } else if (next === '' || next === ',' || /[\s)}\]<>:;]/u.test(next) || (/[.!?]/u.test(next) && !/\w/u.test(line.charAt(i + 2)))) {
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
  const payload = url.search(/\bdata:[^\s,:]*,/iu)
  if (payload > 0 && (boundary === -1 || payload < boundary)) {
    return redactPath(url.slice(0, payload), redact) + redact(url.slice(payload))
  }
  const path = boundary === -1 ? url : url.slice(0, boundary)
  // Match policies against the whole path before separating adjacent
  // protocol-relative authorities. Punctuation plus a single slash is path data.
  const parts: string[] = []
  let offset = 0
  for (const match of path.matchAll(/https?:\/\/|\bwss?:\/\/|[,=('](?=\/\/)/giu)) {
    const next = match.index + (match[0].length === 1 ? 1 : 0)
    if (next > offset) {
      parts.push(path.slice(offset, next))
      offset = next
    }
  }
  parts.push(path.slice(offset))
  if (parts.length === 1) {
    return redact(url)
  }
  const last = parts.length - 1
  return parts
    .map((part, index) => {
      if (index === 0 && !/^(?:(?:https?|wss?):)?\/\//iu.test(part)) {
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
    let authority = line.slice(cursor - 2, cursor) === '//'
    while (end < line.length) {
      const char = line.charAt(end)
      if (char === '/') {
        authority = line[end - 1] === '/'
      }
      if (/[\s"<>\x60?#]/u.test(char)) {
        break
      }
      if (char === "'" && line[start - 1] === "'") {
        // A single quote is valid in URL userinfo. Splitting before @ would
        // pass an incomplete authority to the redactor, which cannot remove the userinfo.
        if (authority) {
          authority = false
          const userinfo = /^[^\s"/<>\x60?#]*@/u.exec(line.slice(end))
          if (userinfo !== null) {
            end += userinfo[0].length
            continue
          }
        }
        // Parenthesized entity keys can contain paired apostrophes, including
        // a closing quote immediately before the key's closing parenthesis.
        if (line[end - 1] === '(' || line[end - 1] === '=') {
          const close = quotedEnd(line, end, char)
          if (close !== -1 && /[),]/u.test(line.charAt(close + 1)) && !/[?#]/u.test(line.slice(end, close))) {
            end = close + 1
            continue
          }
        }
        if (endsSingleQuotedUrl(line, end)) {
          break
        }
      }
      end++
    }
  }
  const query = line[end] === '?' || line[end] === '#'
  if (query) {
    end = queryEnd(line, start, end)
  }
  const eligible = query || data || line.startsWith('//', start) || /https?:\/\/|\bwss?:\/\//iu.test(line.slice(start, end))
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
  const word = url.split(/\s/u, 1)[0] ?? ''
  // A wrapper from the enclosing text can end up in the query. A policy for an exact URL
  // must also match without it, and then the whole candidate is redacted.
  const plain = withoutClosers(word.split(/["<>\x60]/u, 1)[0] ?? '')
  return [plain, ...word.split(EMBEDDED_URL_BOUNDARY), ...plain.split(EMBEDDED_URL_BOUNDARY)].some((part) => part !== '' && matches(part))
}

// Scan backwards so that a long run of closing punctuation takes linear time.
function withoutClosers(url: string): string {
  let end = url.length
  while (end > 0 && (url[end - 1] === ')' || url[end - 1] === "'")) {
    end--
  }
  return url.slice(0, end)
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
        if (scanned > Math.max(MIN_SCAN_BUDGET, 8 * line.length)) {
          return '[REDACTED]'
        }
        if (!candidate.eligible) {
          // A path without a query needs no second scan unless it contains
          // an independent authority or a data URL.
          if (!/\/\/|\bdata:[^\s,:]*,/iu.test(line.slice(start, candidate.end))) {
            starts.lastIndex = Math.max(starts.lastIndex, candidate.end)
          }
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
