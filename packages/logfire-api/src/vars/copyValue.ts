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
      const date = new Date((value as Date).getTime())
      copies.set(value, date)
      return date
    }
    if (prototype === ArrayBuffer.prototype) {
      const buffer = (value as ArrayBuffer).slice(0)
      copies.set(value, buffer)
      return buffer
    }
    if (ArrayBuffer.isView(value) && isBuiltInView(value, prototype)) {
      const view = copyView(value, copy(value.buffer) as ArrayBuffer)
      copies.set(value, view)
      return view
    }
    const isArray = Array.isArray(value) && isBuiltInArrayPrototype(prototype)
    if (isArray || prototype === null || Object.getPrototypeOf(prototype) === null) {
      const record = isArray ? [] : (Object.create(prototype) as object)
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

/** Arrays from another realm have their own `Array.prototype`, which also sits right above an `Object.prototype`. */
function isBuiltInArrayPrototype(prototype: object | null): boolean {
  const parent = prototype === null ? null : (Object.getPrototypeOf(prototype) as object | null)
  return parent !== null && Object.getPrototypeOf(parent) === null
}

function isBuiltInView(view: ArrayBufferView, prototype: object | null): boolean {
  return prototype === builtInViewType(view).prototype || prototype === nodeBufferPrototype()
}

/** The tag names the built-in type, also for an instance of a subclass. */
function builtInViewType(view: ArrayBufferView): Uint8ArrayConstructor {
  return (globalThis as unknown as Record<string, Uint8ArrayConstructor>)[(view as Uint8Array)[Symbol.toStringTag]] as Uint8ArrayConstructor
}

function nodeBufferPrototype(): object | undefined {
  return (globalThis as { Buffer?: { prototype: object } }).Buffer?.prototype
}

/** Views of one buffer keep sharing it, because `buffer` is the copy of the buffer that they share. */
function copyView(view: ArrayBufferView, buffer: ArrayBuffer): ArrayBufferView {
  if (view instanceof DataView) {
    return new DataView(buffer, view.byteOffset, view.byteLength)
  }
  const array = view as Uint8Array
  const copied = new (builtInViewType(array))(buffer, array.byteOffset, array.length)
  const prototype = Object.getPrototypeOf(array) as object
  // The constructor of a Node.js Buffer is deprecated, so its prototype is set instead.
  return prototype === nodeBufferPrototype() ? (Object.setPrototypeOf(copied, prototype) as Uint8Array) : copied
}
