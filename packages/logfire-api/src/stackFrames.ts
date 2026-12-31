// A frame needs its full shape, so a message line such as `user@example.com:10:5` or a multiline
// message line starting with `at` is still scrubbed. V8 frames start with `at` and end with a
// location or a native marker; Firefox and Safari frames end with `@` and a URL with a scheme.
const V8_FRAME_LINE_PATTERN = /^\s*at\s.*(?::\d+:\d+\)?|\((?:native|<anonymous>|index \d+)\))$/u
const URL_LOCATION_PATTERN = /^[a-z][\w+.-]*:\S*:\d+:\d+$/iu

export function isStackFrameLine(line: string): boolean {
  if (V8_FRAME_LINE_PATTERN.test(line)) {
    return true
  }
  const at = line.lastIndexOf('@')
  return at >= 0 && URL_LOCATION_PATTERN.test(line.slice(at + 1))
}

// Unlike attribute scrubbing, replay also has to distinguish text containing
// an @ URL from named Firefox and Safari frames.
export function isReplayStackFrame(line: string): boolean {
  if (V8_FRAME_LINE_PATTERN.test(line)) {
    return true
  }
  const at = line.lastIndexOf('@')
  return (
    at >= 0 &&
    URL_LOCATION_PATTERN.test(line.slice(at + 1)) &&
    /^(?:[^\s:=]*|(?:global|module|eval) code|(?:async )?(?:get|set) [^\s:=]+)$/u.test(line.slice(0, at))
  )
}
