import { logfireApiConfig } from './logfireApiConfig'

export type InstrumentableFunction = (...args: never[]) => unknown

const MAX_PARAMETER_TOKEN_LENGTH = 10_000

export interface DeclaredParameter {
  isRest: boolean
  /** Missing for a destructured parameter. */
  name: string | undefined
  /** The source of a destructured object parameter, with its default value. */
  objectPattern?: string
}

// Each name in such a pattern is also the key of its value.
const FLAT_OBJECT_PATTERN = /^\{[^:{}[\].]*\}\s*(?:=|$)/u

/**
 * The parameters in the source of a function, or `undefined` when they cannot be read reliably. A name that
 * is off by one position would record a value without the protection of its own name, so the list ends at a
 * parameter whose default value cannot be read.
 */
export function extractParameters(fn: InstrumentableFunction): DeclaredParameter[] | undefined {
  const source = fn.toString()
  const parameters: string[] = []
  let text = ''
  let depth = 0
  const readable = () => (depth === 0 ? undefined : [...parameters, text].map(parseParameter))
  for (let index = 0; index < source.length; index++) {
    const character = source.charAt(index)
    if (character === '/') {
      const comment = /^(?:\/\*[\s\S]*?\*\/|\/\/.*)/u.exec(source.slice(index, index + MAX_PARAMETER_TOKEN_LENGTH))?.[0]
      if (comment !== undefined) {
        index += comment.length - 1
        text += ' '
      } else if (isDivision(text)) {
        text += character
      } else {
        // A regular expression can contain any delimiter.
        return readable()
      }
    } else if (['"', "'", '`'].includes(character)) {
      const literal = /^(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/u.exec(source.slice(index, index + MAX_PARAMETER_TOKEN_LENGTH))?.[0]
      if (literal === undefined || (character === '`' && literal.includes('${'))) {
        return readable()
      }
      index += literal.length - 1
      text += '""'
    } else if (depth === 0) {
      if (character === '=') {
        const name = /^(?:async\s+)?([\p{ID_Start}$_][\p{ID_Continue}$]*)\s*$/u.exec(decodeEscapes(text))?.[1]
        return name === undefined ? undefined : [{ isRest: false, name }]
      }
      if (character === '(') {
        if (!/^(?:async\b\s*)?(?:function\b[^"[]*|\*?\s*[\p{ID_Continue}$#]*\s*)?$/u.test(text)) {
          return undefined
        }
        depth = 1
        text = ''
      } else {
        text += character
      }
    } else if (character === ')' && depth === 1) {
      return [...parameters, text]
        .map((parameter) => parameter.trim())
        .filter((parameter) => parameter !== '')
        .map(parseParameter)
    } else if (character === ',' && depth === 1) {
      parameters.push(text)
      text = ''
    } else {
      depth += '([{'.includes(character) ? 1 : ')]}'.includes(character) ? -1 : 0
      text += character
    }
  }
  return undefined
}

/** Source code can spell a name with escapes, and some build tools do that for letters outside ASCII. */
function decodeEscapes(text: string): string {
  return text.replaceAll(/\\u(?:([\da-f]{4})|\{0*((?:10|[\da-f])?[\da-f]{1,4})\})/giu, (_match, short?: string, long?: string) =>
    String.fromCodePoint(Number.parseInt(short ?? long ?? '0', 16))
  )
}

function parseParameter(parameter: string): DeclaredParameter {
  const text = decodeEscapes(parameter.trim())
  const match = /^(\.\.\.)?\s*([\p{ID_Start}$_][\p{ID_Continue}$]*)?/u.exec(text)
  // The names after a default value that cannot be read are missing from the text.
  const isComplete = text.split('{').length === text.split('}').length
  return {
    isRest: match?.[1] !== undefined,
    name: match?.[2],
    ...(text.startsWith('{') && isComplete ? { objectPattern: text } : {}),
  }
}

/**
 * Whether scrubbing by the keys of a value covers everything that a pattern names. In `{ p: password }` only the pattern
 * says that `p` is sensitive, and an object with its own text form is recorded without its keys.
 */
function isProtectedByKeys(value: unknown, pattern: string): boolean {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return false
    }
    const { scrubber } = logfireApiConfig
    const isSensitive = (name: string) => scrubber.isSensitiveName?.(name) !== false
    const namesSensitive = (pattern.match(/[\p{ID_Start}$_][\p{ID_Continue}$]*/gu) ?? []).some(isSensitive)
    const prototype: unknown = Object.getPrototypeOf(value)
    const isPlain = (prototype === Object.prototype || prototype === null) && !('toJSON' in value)
    if (namesSensitive && !(isPlain && FLAT_OBJECT_PATTERN.test(pattern))) {
      return false
    }
    // Scrubbing keeps numbers and booleans under a sensitive key. The text of a quoted key is not in the pattern.
    return (
      !(namesSensitive || pattern.includes('""')) ||
      !Object.entries(value).some(([key, member]) => ['boolean', 'number'].includes(typeof member) && isSensitive(key))
    )
  } catch {
    // A proxy can refuse every read.
    return false
  }
}

const OPERATOR_WORD_PATTERN =
  /(?<![\p{ID_Continue}$])(?:await|case|delete|do|else|extends|in|instanceof|new|of|return|throw|typeof|void|yield)$/u

/** Whether a slash after `text` divides. After an operator it starts a regular expression. */
function isDivision(text: string): boolean {
  const before = text.slice(-MAX_PARAMETER_TOKEN_LENGTH).trimEnd()
  if (before.endsWith(')')) {
    // In the body of a function, a statement such as `if (a) /b/.test(c)` can come before a regular expression.
    return !text.includes('{')
  }
  return /[\p{ID_Continue}$\]]$/u.test(before) && !OPERATOR_WORD_PATTERN.test(before)
}

/** A name for an argument that has none. A parameter can have the same name. */
export function positionalName(index: number, names: readonly (string | undefined)[]): string {
  let name = `arg${index.toString()}`
  while (names.includes(name)) {
    name += '_'
  }
  return name
}

/**
 * The arguments of a call by name: the listed names, or with `true` the declared parameters. Scrubbing goes by
 * names, so an argument that nothing names is left out, unless it is an object whose keys do.
 */
export function nameArguments(
  fn: InstrumentableFunction,
  args: readonly unknown[],
  extractArgs: true | readonly string[]
): Record<string, unknown> {
  const named: Record<string, unknown> = {}
  if (extractArgs !== true) {
    for (const [index, name] of extractArgs.slice(0, args.length).entries()) {
      named[name] = args[index]
    }
    return named
  }
  const parameters = extractParameters(fn) ?? []
  for (const [index, { isRest, name, objectPattern }] of parameters.slice(0, args.length).entries()) {
    if (name !== undefined) {
      named[name] = isRest ? args.slice(index) : args[index]
    } else if (objectPattern !== undefined && isProtectedByKeys(args[index], objectPattern)) {
      const names = parameters.map((parameter) => parameter.name)
      named[positionalName(index, names)] = args[index]
    }
  }
  return named
}
