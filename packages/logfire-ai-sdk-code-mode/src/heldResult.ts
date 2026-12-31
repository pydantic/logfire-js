import type { CodeModeLimits } from './limits'

import { isIntegerKey } from './values'

/** What the parts of a JSON text cost in host memory, in bytes. */
interface MemoryCosts {
  container: number
  /** For a key that is not one of the first `COMMON_KEYS`: V8 describes an object with other keys anew. */
  rareKey: number
  separator: number
}

/** `keyArrays` is for the arrays with room up to the largest integer key, which objects get that `recordFrom` did not make. */
interface Memory {
  bytes: number
  keyArrays: number
}

const COMMON_KEYS = 1000

// Measured with V8 in Node.js 24. Arguments exist as Monty's Maps and as the tool's input. A
// result is parsed, and Monty's client then copies it, with bookkeeping for each object, before it sends it to the sandbox.
const ARGUMENT_COSTS: MemoryCosts = { container: 250, rareKey: 150, separator: 0 }
const DELIVERY_COSTS: MemoryCosts = { container: 500, rareKey: 300, separator: 45 }

// Room for all that Monty accepts of ordinary records in one delivery, on a host with V8's usual heap of 2 to 4 GB.
const MIN_MEMORY = 1_000_000_000
const MEMORY_PER_TOOL_BYTE = 10
// A single result that is as large as the application allows, with small lists in it.
const MEMORY_PER_OUTPUT_BYTE = 30

/** The host memory that one snippet may use for arguments, and for the results that Monty delivers together. */
export function memoryLimit({ toolBytes, toolOutputBytes }: Pick<Required<CodeModeLimits>, 'toolBytes' | 'toolOutputBytes'>): number {
  return Math.max(MIN_MEMORY, toolBytes * MEMORY_PER_TOOL_BYTE, toolOutputBytes * MEMORY_PER_OUTPUT_BYTE)
}

// V8 uses a hash table instead of an array for a larger gap, and for objects that would need a larger array.
const MAX_KEY_GAP = 1024
const MAX_KEY_ARRAY = 5000
const BYTES_PER_KEY = 8

/** The room in the array for integer keys after it got the next `key` in ascending order. */
function keyArrayRoom(room: number, key: number): number {
  return key < room || key - room >= MAX_KEY_GAP ? room : Math.min(key + (key >> 1) + 16, MAX_KEY_ARRAY)
}

/**
 * About how much memory the value of a JSON text needs. The size of the text alone does not say: a small object such as
 * `{"900":0}` can need 1000 times its text.
 */
function measure(json: string, costs: MemoryCosts): Memory {
  let bytes = json.length * 2
  let keyArrays = 0
  const commonKeys = new Set<string>()
  // For each open container.
  const rooms: number[] = []
  for (let index = 0; index < json.length; index += 1) {
    const char = json[index]
    if (char === '"') {
      const start = index + 1
      index = stringEnd(json, start)
      if (json[index + 1] !== ':') {
        continue
      }
      const key = json.slice(start, index)
      if (isIntegerKey(key)) {
        const room = rooms.at(-1) ?? 0
        const nextRoom = keyArrayRoom(room, Number(key))
        keyArrays += (nextRoom - room) * BYTES_PER_KEY
        rooms[rooms.length - 1] = nextRoom
      } else if (!commonKeys.has(key)) {
        if (commonKeys.size < COMMON_KEYS) {
          commonKeys.add(key)
        } else {
          bytes += costs.rareKey
        }
      }
    } else if (char === '{' || char === '[') {
      bytes += costs.container
      rooms.push(0)
    } else if (char === '}' || char === ']') {
      rooms.pop()
    } else if (char === ',') {
      bytes += costs.separator
    }
  }
  return { bytes, keyArrays }
}

/** The index of the quote that ends the JSON string whose text starts at `start`. */
function stringEnd(json: string, start: number): number {
  let end = json.indexOf('"', start)
  while (end !== -1) {
    let escapes = 0
    while (json[end - 1 - escapes] === '\\') {
      escapes += 1
    }
    if (escapes % 2 === 0) {
      return end
    }
    end = json.indexOf('"', end + 1)
  }
  return json.length
}

export function argumentMemory(json: string): number {
  return measure(json, ARGUMENT_COSTS).bytes
}

/** What a copy of the arguments needs in addition. A schema makes one when it returns a new value, as those of zod do. */
export function copiedKeyMemory(json: string): number {
  return measure(json, ARGUMENT_COSTS).keyArrays
}

/**
 * Objects with integer keys as Maps, which are dicts to Monty too. Its copy of such an object can need 100 times the
 * memory, see `recordFrom`, and can take seconds.
 */
function withMaps(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(withMaps)
  }
  const entries = Object.entries(value).map(([key, item]) => [key, withMaps(item)] as const)
  return entries.some(([key]) => isIntegerKey(key)) ? new Map(entries) : Object.fromEntries(entries)
}

const INTEGER_KEY_IN_JSON = /"\d{1,10}":/u

/** A dict that is parsed when Monty copies it. */
class HeldDict extends Map<string, unknown> {
  private readonly read: () => unknown
  private isRead = false

  constructor(read: () => unknown) {
    super()
    this.read = read
  }

  private fill(): void {
    if (!this.isRead) {
      const value = this.read()
      this.isRead = true
      for (const [key, item] of value instanceof Map ? (value as Map<string, unknown>) : Object.entries(value as object)) {
        this.set(key, item)
      }
    }
  }

  override get size(): number {
    this.fill()
    return super.size
  }

  override get(key: string): unknown {
    this.fill()
    return super.get(key)
  }

  override has(key: string): boolean {
    this.fill()
    return super.has(key)
  }

  override entries(): MapIterator<[string, unknown]> {
    this.fill()
    return super.entries()
  }

  override keys(): MapIterator<string> {
    this.fill()
    return super.keys()
  }

  override values(): MapIterator<unknown> {
    this.fill()
    return super.values()
  }

  override forEach(callback: (value: unknown, key: string, map: Map<string, unknown>) => void): void {
    this.fill()
    super.forEach(callback)
  }

  override [Symbol.iterator](): MapIterator<[string, unknown]> {
    return this.entries()
  }
}

/** A list that is parsed when Monty copies it. */
function heldList(read: () => unknown): unknown[] {
  let list: unknown[] | undefined
  const parsed = (): unknown[] => (list ??= read() as unknown[])
  return new Proxy<unknown[]>([], {
    // A promise looks for `then` when it is resolved with the list, which is before the delivery.
    get: (_target, key) => (key === 'then' ? undefined : (Reflect.get(parsed(), key) as unknown)),
    getOwnPropertyDescriptor: (_target, key) => Reflect.getOwnPropertyDescriptor(parsed(), key),
    has: (_target, key) => Reflect.has(parsed(), key),
    ownKeys: () => Reflect.ownKeys(parsed()),
  })
}

/**
 * Tool results as Monty's client gets them. It keeps the result of a call until the code awaits something, and then
 * copies all results that are ready in one go. A result stays JSON text until then, so results that wait take little
 * memory, and those that arrive together are counted together.
 */
export class HeldResults {
  private delivered = 0
  private readonly maxBytes: number
  private readonly refusal: (name: string, isAlone: boolean) => Error

  /** `refusal` gives the error for a result of the function `name` that does not fit, with others or alone. */
  constructor(maxBytes: number, refusal: (name: string, isAlone: boolean) => Error) {
    this.maxBytes = maxBytes
    this.refusal = refusal
  }

  /** The value of `json` for Monty. Takes a name and not a callback, which would keep the scope of the call in memory. */
  hold(json: string, name: string): unknown {
    if (!json.startsWith('{') && !json.startsWith('[')) {
      return JSON.parse(json) as unknown
    }
    const read = (): unknown => {
      const { bytes } = measure(json, DELIVERY_COSTS)
      if (this.delivered + bytes > this.maxBytes) {
        throw this.refusal(name, this.delivered === 0)
      }
      if (this.delivered === 0) {
        // The client copies the results of one delivery without a break.
        queueMicrotask(() => {
          this.delivered = 0
        })
      }
      this.delivered += bytes
      const value = JSON.parse(json) as unknown
      return INTEGER_KEY_IN_JSON.test(json) ? withMaps(value) : value
    }
    return json.startsWith('{') ? new HeldDict(read) : heldList(read)
  }
}
