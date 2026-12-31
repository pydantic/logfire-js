// A frame needs its full shape, so a message line such as `user@example.com:10:5` or a multiline
// message line starting with `at` is still scrubbed. V8 frames start with `at` and end with a
// location or a native marker; Firefox and Safari frames end with `@` and a URL with a scheme.
const V8_FRAME_LINE_PATTERN = /^\s*at\s.*(?::\d+:\d+\)?|\((?:native|<anonymous>|index \d+)\))$/u
const URL_LOCATION_PATTERN = /^[a-z][\w+.-]*:\S*:\d+:\d+$/iu

// Attributes keep a frame line as it is, so a message line must not pass for one: `at password x 12:30:45`
// has the outline of a V8 frame, but no file. Paths can contain spaces, URLs cannot.
const V8_FILE = String.raw`(?:(?:\/|[a-z]:[\\/]|\\\\|\.{1,2}[\\/]).*|(?:[a-z][\w+.-]*:\/\/|(?:blob|bun|data|ext|jsr|node|npm):)\S*|[^\s:=]+\.(?:[cm]?[jt]sx?|svelte|vue)|[\w.-]+\.bundle|REPL\d*|\[eval\]|\S*<anonymous>)`
const V8_LOCATION = String.raw`(?:(?:address at )?${V8_FILE}:\d+:\d+|wasm:\/\/\S*:0x[\da-f]+)`
const V8_NAME = String.raw`(?:(?:async|new) )*(?:[^\s:=.]*\.)*(?:[gs]et )?[^\s:=.]+(?: \[as [^\s\]]+\])?`
const V8_ATTRIBUTE_FRAME_PATTERN = new RegExp(
  String.raw`^\s*at (?:(?:async )?${V8_LOCATION}|${V8_NAME} \((?:${V8_LOCATION}|eval at .*:\d+:\d+|native|<anonymous>|index \d+)\))$`,
  'iu'
)
const V8_SPACED_NAME_PATTERN = new RegExp(String.raw`^\s*at [^:=()]{1,200} \(${V8_LOCATION}\)$`, 'iu')
// Firefox puts the asynchronous origin of a call before its name.
const FIREFOX_ASYNC_ORIGIN_PATTERN = /^[\w. ]{1,100}\*/u
export const MAX_FRAME_LINE_LENGTH = 10_000

export function isStackFrameLine(line: string): boolean {
  if (line.length > MAX_FRAME_LINE_LENGTH) {
    return false
  }
  const text = line.endsWith('\r') ? line.slice(0, -1) : line
  const named = text
    .replace(FIREFOX_ASYNC_ORIGIN_PATTERN, '')
    // Firefox appends the position in the evaluated code to the position of the `eval` call.
    .replace(/ line (\d+)(?: > \w+(?: line \d+)?)+:(\d+:\d+)$/u, ':$2')
  return V8_ATTRIBUTE_FRAME_PATTERN.test(text) || isNamedUrlFrame(named) || /^[^\s:=]*@\[native code\]$/u.test(named)
}

/**
 * Whether a line is a frame of a method with any text as its name, such as `at log in user (/app/a.js:1:2)`.
 * A message line can look the same, so this is not enough to leave a line unscrubbed.
 */
export function isSpacedNameFrameLine(line: string): boolean {
  return line.length <= MAX_FRAME_LINE_LENGTH && V8_SPACED_NAME_PATTERN.test(line)
}

// Unlike attribute scrubbing, replay also has to distinguish text containing
// an @ URL from named Firefox and Safari frames.
export function isReplayStackFrame(line: string): boolean {
  return V8_FRAME_LINE_PATTERN.test(line) || isNamedUrlFrame(line)
}

function isNamedUrlFrame(line: string): boolean {
  const at = line.lastIndexOf('@')
  return (
    at >= 0 &&
    URL_LOCATION_PATTERN.test(line.slice(at + 1)) &&
    /^(?:[^\s:=]*|(?:global|module|eval) code|(?:async )?(?:get|set) [^\s:=]+)$/u.test(line.slice(0, at))
  )
}
