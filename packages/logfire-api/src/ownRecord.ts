/**
 * Own-property access for plain-object records whose keys are not the SDK's to choose.
 *
 * Plain assignment and property reads reach the prototype: writing a `__proto__` key runs the
 * inherited setter and the entry is silently dropped, and reading an absent `toString` key finds
 * the inherited function. Records that are only built up internally should use a `Map` and
 * convert at the edge with `Object.fromEntries`, which defines own keys; these helpers are for
 * records that must stay plain objects because they are exposed as mutable public API.
 */

export function setOwn<T>(record: Record<string, T>, name: string, value: T): void {
  Object.defineProperty(record, name, { configurable: true, enumerable: true, value, writable: true })
}

export function getOwn<T>(record: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(record, name) ? record[name] : undefined
}

/**
 * `Object.fromEntries`, with the largest integer keys defined first. V8 grows the element storage of a
 * record for every key past its end, and descending order avoids converting that storage for keys with gaps.
 */
export function recordFromEntries<T>(entries: ReadonlyMap<string, T>): Record<string, T> {
  const integerKeys: string[] = []
  for (const key of entries.keys()) {
    if (isIntegerKey(key)) {
      integerKeys.push(key)
    }
  }
  if (integerKeys.length < 2) {
    return Object.fromEntries(entries)
  }
  integerKeys.sort((a, b) => Number(b) - Number(a))
  const record: Record<string, T> = {}
  for (const key of integerKeys) {
    setOwn(record, key, entries.get(key) as T)
  }
  for (const [key, value] of entries) {
    if (!isIntegerKey(key)) {
      setOwn(record, key, value)
    }
  }
  return record
}

export function isIntegerKey(key: string): boolean {
  return /^(?:0|[1-9]\d{0,9})$/u.test(key)
}

const MIN_SPARSE_LENGTH = 10_000

/** An array with a large length and few members as a record of those members, so its length costs nothing. */
export function compactSparseArray(items: unknown[]): Record<string, unknown> | unknown[] {
  if (items.length < MIN_SPARSE_LENGTH) {
    return items
  }
  const keys = Object.keys(items)
  return keys.length > items.length / 2 ? items : recordFromEntries(new Map(keys.map((key) => [key, items[Number(key)]])))
}
