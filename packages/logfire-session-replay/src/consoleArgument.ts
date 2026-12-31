import { truncateText } from './privacy'

export const MAX_ARG_LENGTH = 1024
export const OMITTED = '[Omitted]'

// Read data properties only. JSON.stringify on the live object could invoke
// getters or toJSON before we know the argument exceeds the capture budget.
function dataProperty(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor?.value as unknown
}

function encodeObject(root: object): string {
  const ancestors = new Set<object>()
  let output = ''
  function append(text: string): boolean {
    if (text.length > MAX_ARG_LENGTH - output.length) {
      return false
    }
    output += text
    return true
  }
  function encode(value: unknown): boolean {
    if (typeof value === 'string') {
      return value.length <= MAX_ARG_LENGTH - output.length && append(JSON.stringify(value))
    }
    if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      return append(JSON.stringify(value))
    }
    if (typeof value !== 'object' || ancestors.size >= 32 || ancestors.has(value) || 'toJSON' in value) {
      return false
    }
    ancestors.add(value)
    if (Array.isArray(value)) {
      const length = dataProperty(value, 'length')
      if (typeof length !== 'number' || length > MAX_ARG_LENGTH / 2 || !append('[')) {
        return false
      }
      for (let index = 0; index < length; index++) {
        if (index > 0 && !append(',')) {
          return false
        }
        if (!encode(dataProperty(value, String(index)))) {
          return false
        }
      }
      if (!append(']')) {
        return false
      }
    } else {
      const proto: unknown = Object.getPrototypeOf(value)
      if ((proto !== Object.prototype && proto !== null) || !append('{')) {
        return false
      }
      let first = true
      for (const key in value) {
        if (!Object.hasOwn(value, key)) {
          continue
        }
        if (!first && !append(',')) {
          return false
        }
        first = false
        if (!encode(key) || !append(':') || !encode(dataProperty(value, key))) {
          return false
        }
      }
      if (!append('}')) {
        return false
      }
    }
    ancestors.delete(value)
    return true
  }
  return encode(root) ? output : OMITTED
}

export function stringifyArg(value: unknown): string {
  try {
    if (typeof value === 'string') {
      return truncateText(value, MAX_ARG_LENGTH)
    }
    if (typeof value === 'function') {
      return '[Function]'
    }
    if (typeof value === 'symbol') {
      return '[Symbol]'
    }
    if (value === null || typeof value !== 'object') {
      return truncateText(String(value), MAX_ARG_LENGTH)
    }
    if (value instanceof Error) {
      const stack = dataProperty(value, 'stack')
      const text = typeof stack === 'string' ? stack : dataProperty(value, 'message')
      return typeof text === 'string' ? truncateText(text, MAX_ARG_LENGTH) : OMITTED
    }
    return encodeObject(value)
  } catch {
    // A proxy can throw even during property descriptor inspection.
    return OMITTED
  }
}
