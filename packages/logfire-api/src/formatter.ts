import type { BaseScrubber, MemberName, ScrubbedNote } from './AttributeScrubber'
import {
  findSensitiveName,
  isDatabaseTextKey,
  isNameOfValue,
  nameOfItem,
  namesOfMember,
  nestedName,
  usesKeyValueStore,
} from './AttributeScrubber'
import { ATTRIBUTES_SCRUBBED_KEY, MESSAGE_FORMATTED_VALUE_LENGTH_LIMIT } from './constants'
import { compactSparseArray } from './ownRecord'
import { scrubbedText } from './scrubbedNotes'
import { truncateString } from './truncateString'

export { ceilCodePointBoundary, floorCodePointBoundary, truncateString } from './truncateString'

// TypeScript equivalent of Python's TypedDict
interface LiteralChunk {
  type: 'lit'
  value: string
}

interface ArgChunk {
  spec?: string
  type: 'arg'
  value: string
}

const MAX_ARRAY_STRING_DEPTH = 20
const MAX_ARRAY_STRING_MEMBERS = 1_000_000

function isArrayTooLargeToPrint(items: readonly unknown[]): boolean {
  let level: unknown[][] = [items as unknown[]]
  let members = 0
  for (let depth = 0; depth <= MAX_ARRAY_STRING_DEPTH; depth++) {
    const nextLevel: unknown[][] = []
    for (const entries of level) {
      // The same array can be a member many times, and an array can be longer than its members.
      members += entries.length
      if (members > MAX_ARRAY_STRING_MEMBERS) {
        return true
      }
      for (const item of entries) {
        if (Array.isArray(item)) {
          nextLevel.push(item)
        }
      }
    }
    level = nextLevel
    if (level.length === 0) {
      return false
    }
  }
  return true
}

/** The names that other members give to the value of a field, at every level that the field walks through. */
function namesOfField(fieldName: string, record: Record<string, unknown>): MemberName[] {
  if (Object.hasOwn(record, fieldName)) {
    return namesOfMember(record, fieldName)
  }
  const names: MemberName[] = []
  let container: unknown = record
  let previousKey: string | undefined
  let isInList = false
  for (const key of fieldName.split('.')) {
    if (typeof container !== 'object' || container === null) {
      break
    }
    const itemName = Array.isArray(container) ? nameOfItem(container, Number(key), previousKey, isInList) : undefined
    if (itemName !== undefined) {
      names.push({ isTitle: false, name: itemName, value: container })
    }
    previousKey = key
    isInList = Array.isArray(container)
    names.push(...namesOfMember(container as Record<string, unknown>, key))
    container = (container as Record<string, unknown>)[key]
  }
  return names
}

/** `String()` joins a nested array once per level, so deep or very large arrays are not printed. */
export function stringifyValue(value: unknown): string {
  if (!Array.isArray(value)) {
    return String(value)
  }
  const items = compactSparseArray(value)
  return !Array.isArray(items) || isArrayTooLargeToPrint(items) ? '[array]' : String(items)
}

class KnownFormattingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KnownFormattingError'
  }
}

class ChunksFormatter {
  chunks(
    formatString: string,
    record: Record<string, unknown>,
    scrubber: BaseScrubber
  ): [(ArgChunk | LiteralChunk)[], Record<string, unknown>, string] {
    // TypeScript equivalent doesn't need f-string introspection as JavaScript template literals
    // are evaluated before the function is called

    const [chunks, extraAttrs] = this.vformatChunks(formatString, record, scrubber)

    // In TypeScript/JavaScript we don't need to handle f-strings separately
    return [chunks, extraAttrs, formatString]
  }

  // Format a single field value
  formatField(value: unknown, formatSpec: string): string {
    // Very simplified version - TypeScript doesn't have Python's rich formatting system
    if (!formatSpec) {
      return stringifyValue(value)
    }

    // Only a bare `.Nf` maps onto `toFixed`. Other specs that contain a dot (`.2%`, `.2e`, `.>8`) mean
    // something else in Python, and rounding the value for them would print a wrong number.
    if (typeof value === 'number') {
      const precisionMatch = /^\.(\d+)f$/u.exec(formatSpec)
      // `toFixed` throws above 100 digits
      const precision = precisionMatch ? parseInt(precisionMatch[1] as string, 10) : -1
      if (precision >= 0 && precision <= 100) {
        return value.toFixed(precision)
      }
    }

    // Default to string conversion
    return stringifyValue(value)
  }

  // Equivalent to Python's getField method
  getField(fieldName: string, record: Record<string, unknown>): [unknown, string] {
    // A literal attribute key always wins, so OTel-style dotted names like
    // "http.method" keep resolving even when nested traversal is possible.
    // Object.hasOwn keeps prototype members like `toString` from resolving.
    if (Object.hasOwn(record, fieldName)) {
      return [record[fieldName], fieldName]
    }

    if (fieldName.includes('.')) {
      // Handle nested field access like "a.b" by walking into the record value
      const parts = fieldName.split('.')
      const firstKey = parts[0] ?? ''
      if (!Object.hasOwn(record, firstKey)) {
        throw new KnownFormattingError(`The field ${fieldName} is not defined.`)
      }
      let obj: unknown = record[firstKey]
      for (let i = 1; i < parts.length; i++) {
        const key = parts[i] ?? ''
        if (typeof obj === 'object' && obj !== null && Object.hasOwn(obj, key)) {
          obj = (obj as Record<string, unknown>)[key]
        } else {
          throw new KnownFormattingError(`The field ${fieldName} is not defined.`)
        }
      }
      return [obj, firstKey]
    }

    throw new KnownFormattingError(`The field ${fieldName} is not defined.`)
  }

  parse(formatString: string): [string, null | string, null | string, null | string][] {
    // Internal regex to parse format strings (similar to Python's Formatter.parse).
    // Keep it local so the global flag's `lastIndex` state cannot leak between parses.
    const parseRegex = /(\{\{)|(\}\})|(\{([^{}:]*)(?::([^{}]*))?\})/gu
    const result: [string, null | string, null | string, null | string][] = []
    let lastIndex = 0
    let literalText = ''

    let match: null | RegExpExecArray
    while ((match = parseRegex.exec(formatString)) !== null) {
      const [fullMatch, doubleLBrace, doubleRBrace, curlyContent, fieldName, formatSpec] = match

      // Get literal text before the match
      const precedingText = formatString.substring(lastIndex, match.index)
      literalText += precedingText

      if (doubleLBrace !== undefined) {
        // {{ is escaped to {
        literalText += '{'
      } else if (doubleRBrace !== undefined) {
        // }} is escaped to }
        literalText += '}'
      } else if (curlyContent !== undefined) {
        // Found a field, add the accumulated literal text and the field info
        result.push([literalText, fieldName ?? null, formatSpec ?? null, null])
        literalText = ''
      }

      lastIndex = match.index + fullMatch.length
    }

    // Add any remaining literal text
    if (lastIndex < formatString.length) {
      literalText += formatString.substring(lastIndex)
    }

    if (literalText !== '') {
      result.push([literalText, null, null, null])
    }

    return result
  }

  private cleanValue(
    fieldName: string,
    value: string,
    rawValue: unknown,
    scrubber: BaseScrubber,
    record: Record<string, unknown>
  ): [string, ScrubbedNote[]] {
    const isTopLevelKey = Object.hasOwn(record, fieldName)
    const isCommand = isDatabaseTextKey(fieldName) && usesKeyValueStore(record)
    // Scrub before truncating so the scrubber can see the full value. Safe keys cover top-level attributes only, so a dotted field that walks into a nested value is scrubbed.
    if (isTopLevelKey && ((!isCommand && scrubber.SAFE_KEYS.includes(fieldName)) || scrubber.isSafeAttributeKey?.(fieldName) === true)) {
      return [truncateString(value, MESSAGE_FORMATTED_VALUE_LENGTH_LIMIT), []]
    }

    // The name of a field protects its value in the message as it does in the attributes, which keep
    // numbers and booleans.
    const isNamed = !isCommand && !['boolean', 'number', 'undefined'].includes(typeof rawValue) && rawValue !== null
    if (isNamed) {
      // Another member can name the value, as in `{ name: 'password', value }`.
      const own: MemberName = { isTitle: false, name: nestedName(scrubber, fieldName), value: rawValue }
      const others = namesOfField(fieldName, record)
      const isSensitive = scrubber.isSensitiveName?.bind(scrubber)
      // As in the attributes, a sensitive name redacts the whole value, before its text is scrubbed in part.
      const names =
        isSensitive === undefined ? [own, ...others.filter(isNameOfValue)] : [findSensitiveName([own, ...others], isSensitive) ?? own, own]
      for (const { name } of new Set(names)) {
        const [scrubbedField, notes] = scrubber.scrubValue<Record<string, unknown>>(['message'], Object.fromEntries([[name, value]]))
        // The scrubber can replace the name too.
        const [named] = Object.values(scrubbedField)
        if (named !== value || notes.length > 0) {
          return [truncateString(scrubbedText(named), MESSAGE_FORMATTED_VALUE_LENGTH_LIMIT), notes]
        }
      }
      return [truncateString(value, MESSAGE_FORMATTED_VALUE_LENGTH_LIMIT), []]
    }
    const [cleanValue, scrubbed] = scrubber.scrubValue<unknown>(['message', fieldName], value)

    return [truncateString(scrubbedText(cleanValue), MESSAGE_FORMATTED_VALUE_LENGTH_LIMIT), scrubbed]
  }

  private vformatChunks(
    formatString: string,
    record: Record<string, unknown>,
    scrubber: BaseScrubber,
    recursionDepth = 2
  ): [(ArgChunk | LiteralChunk)[], Record<string, unknown>] {
    if (recursionDepth < 0) {
      throw new KnownFormattingError('Max format spec recursion exceeded')
    }

    const result: (ArgChunk | LiteralChunk)[] = []
    const scrubbed: ScrubbedNote[] = []

    for (const [literalText, fieldName, formatSpec] of this.parse(formatString)) {
      // Output the literal text
      if (literalText) {
        result.push({ type: 'lit', value: literalText })
      }

      // If there's a field, output it
      if (fieldName !== null) {
        // Handle markup and formatting
        if (fieldName === '') {
          throw new KnownFormattingError('Empty curly brackets `{}` are not allowed. A field name is required.')
        }

        // Handle debug format like "{field=}"
        let actualFieldName = fieldName
        if (fieldName.endsWith('=')) {
          const lastResult = result[result.length - 1] ?? null
          if (lastResult?.type === 'lit') {
            lastResult.value += fieldName
          } else {
            result.push({ type: 'lit', value: fieldName })
          }
          actualFieldName = fieldName.slice(0, -1)
        }

        // Get the object referenced by the field name
        let obj
        try {
          ;[obj] = this.getField(actualFieldName, record)
        } catch (err) {
          if (err instanceof KnownFormattingError) {
            throw err
          }
          throw new KnownFormattingError(`Error getting field ${actualFieldName}: ${String(err)}`)
        }

        // Format the field value
        let formattedValue
        try {
          formattedValue = this.formatField(obj, formatSpec ?? '')
        } catch (err) {
          throw new KnownFormattingError(`Error formatting field ${actualFieldName}: ${String(err)}`)
        }

        // Clean and scrub the value
        const [cleanValue, valueScrubbed] = this.cleanValue(actualFieldName, formattedValue, obj, scrubber, record)
        scrubbed.push(...valueScrubbed)

        const argChunk: ArgChunk = { type: 'arg', value: cleanValue }
        if (formatSpec !== null && formatSpec !== '') {
          argChunk.spec = formatSpec
        }
        result.push(argChunk)
      }
    }

    const extraAttrs = scrubbed.length > 0 ? { [ATTRIBUTES_SCRUBBED_KEY]: scrubbed } : {}
    return [result, extraAttrs]
  }
}

// Create singleton instance
export const chunksFormatter: ChunksFormatter = new ChunksFormatter()

/**
 * Format a string with additional information about attributes and templates
 */
export function logfireFormatWithExtras(
  formatString: string,
  record: Record<string, unknown>,
  scrubber: BaseScrubber
): {
  extraAttributes: Record<string, unknown>
  formattedMessage: string
  newTemplate: string
} {
  try {
    const [chunks, extraAttributes, newTemplate] = chunksFormatter.chunks(formatString, record, scrubber)

    const formattedMessage = chunks.map((chunk) => chunk.value).join('')
    return {
      extraAttributes,
      formattedMessage,
      newTemplate,
    }
  } catch (err) {
    if (err instanceof KnownFormattingError) {
      console.warn(`Formatting error: ${err.message}`)
    } else {
      console.error('Unexpected error during formatting:', err)
    }

    // Formatting failed, use the original format string as the message
    return {
      extraAttributes: {},
      formattedMessage: formatString,
      newTemplate: formatString,
    }
  }
}
