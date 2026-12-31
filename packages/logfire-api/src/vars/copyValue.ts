export interface CopiedValue<T> {
  /** Whether the copy still shares a class instance with the original. */
  sharesInstances: boolean
  value: T
}

/**
 * Copies plain data deeply. `structuredClone` is no replacement: it throws on functions and strips
 * the prototype of class instances. Those keep their identity here, because an instance can have
 * private state that no copy can reproduce.
 */
export function copyValue<T>(original: T): CopiedValue<T> {
  const copies = new Map<object, unknown>()
  // A queue and not recursion, because a function default can return deeply nested input.
  const pending: (() => void)[] = []
  let sharesInstances = false

  const copy = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null) {
      return value
    }
    if (copies.has(value)) {
      return copies.get(value)
    }
    if (Array.isArray(value)) {
      const items: unknown[] = []
      copies.set(value, items)
      pending.push(() => {
        for (const item of value) {
          items.push(copy(item))
        }
      })
      return items
    }

    const prototype = Object.getPrototypeOf(value) as object | null
    if (prototype === Map.prototype) {
      const map = new Map<unknown, unknown>()
      copies.set(value, map)
      pending.push(() => {
        for (const [key, item] of value as Map<unknown, unknown>) {
          map.set(copy(key), copy(item))
        }
      })
      return map
    }
    if (prototype === Set.prototype) {
      const set = new Set<unknown>()
      copies.set(value, set)
      pending.push(() => {
        for (const item of value as Set<unknown>) {
          set.add(copy(item))
        }
      })
      return set
    }
    if (prototype === Date.prototype) {
      return new Date((value as Date).getTime())
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      const buffer = structuredClone(value)
      // A Node.js Buffer comes back as a plain Uint8Array.
      return Object.getPrototypeOf(buffer) === prototype ? buffer : (Object.setPrototypeOf(buffer, prototype) as object)
    }
    if (prototype === null || Object.getPrototypeOf(prototype) === null) {
      const record = Object.create(prototype) as object
      copies.set(value, record)
      pending.push(() => {
        for (const key of Reflect.ownKeys(value)) {
          const descriptor = Object.getOwnPropertyDescriptor(value, key) as PropertyDescriptor
          if ('value' in descriptor) {
            descriptor.value = copy(descriptor.value)
          }
          Object.defineProperty(record, key, descriptor)
        }
      })
      return record
    }
    sharesInstances = true
    return value
  }

  const value = copy(original) as T
  for (let fill = pending.pop(); fill !== undefined; fill = pending.pop()) {
    fill()
  }
  return { sharesInstances, value }
}
