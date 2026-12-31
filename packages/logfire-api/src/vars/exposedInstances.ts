/**
 * Objects that a caller received, or can reach through what it received, because no full copy was possible. The
 * application can use the same object again, for example in an override. What a caller added to it is not a template.
 */
const exposed = new WeakMap<object, string | undefined>()
let hasExposed = false

export function rememberExposed(objects: object[]): void {
  for (const object of objects) {
    if (!exposed.has(object)) {
      exposed.set(object, textOf(object))
      hasExposed = true
    }
  }
}

/** @param isJson Whether `JSON.stringify` alone makes the text of the value. Another serializer can read state that JSON does not show. */
export function hasChangedSinceExposed(value: unknown, isJson: boolean): boolean {
  if (!hasExposed || typeof value !== 'object' || value === null) {
    return false
  }
  try {
    return reachableObjects(value).some((object) => {
      if (!exposed.has(object)) {
        return false
      }
      const text = exposed.get(object)
      return !isJson || text === undefined || text !== textOf(object)
    })
  } catch {
    return true
  }
}

/** Goes into class instances too, because one of them can hold an object that a caller received. */
function reachableObjects(root: object): object[] {
  const objects = new Set<object>([root])
  // A set also visits what is added while it is read.
  for (const object of objects) {
    const contents: unknown[] = ArrayBuffer.isView(object)
      ? []
      : Object.values(Object.getOwnPropertyDescriptors(object)).map((descriptor) => descriptor.value as unknown)
    if (object instanceof Map) {
      contents.push(...object.keys(), ...object.values())
    } else if (object instanceof Set) {
      contents.push(...object)
    }
    for (const content of contents) {
      if (typeof content === 'object' && content !== null) {
        objects.add(content)
      }
    }
  }
  return [...objects]
}

function textOf(object: object): string | undefined {
  try {
    return JSON.stringify(object)
  } catch {
    return undefined
  }
}
