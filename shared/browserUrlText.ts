// Queries can contain apostrophes and parentheses. Data URLs can contain spaces and quotes,
// so discard the rest of that line when redacting their payload. Match relative paths in
// one pass. Stop a path at an embedded HTTP URL so its credentials are parsed as userinfo.
// Keep queries and fragments together with their URL, including any nested redirect URLs.
const TEXT_URL_PATTERN =
  /\bdata:[^\s,:]*,.*|(?:https?:\/\/|(^|[\s("'@])(?:[\w.-]*\/|[\w.-]+\.[\w-]+(?=[?#])))(?:(?!https?:\/\/)[^\s"<>`?#])*(?:[?#][^\s"<>`]*)?/giu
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

/** The caller decides which URLs to redact and how to represent them. Only frames keep line and column numbers. */
export function replaceUrlsInText(text: string, redact: (url: string) => string, stackTrace: boolean): string {
  return text
    .split('\n')
    .map((line) => {
      const isV8Frame = stackTrace && V8_FRAME_LINE_PATTERN.test(line)
      return line.replace(TEXT_URL_PATTERN, (match: string, prefix: string | undefined, offset: number) => {
        const leading = prefix ?? ''
        const url = match.slice(leading.length)
        if (prefix !== undefined && !url.startsWith('//') && !/[?#]/u.test(url)) {
          return match
        }
        const isFrame = isV8Frame || (stackTrace && line[offset + leading.length - 1] === '@')
        const suffix = (isFrame ? LOCATION_SUFFIX_PATTERN.exec(match)?.[0] : undefined) ?? closingPunctuation(match)
        return leading + redact(url.slice(0, url.length - suffix.length)) + suffix
      })
    })
    .join('\n')
}
