import { diag } from '@opentelemetry/api'

import { describeError } from './describeError'

/**
 * Creates a new object by excluding specified keys from the original object
 * @param obj The source object
 * @param keys Array of keys to exclude from the result
 * @returns A new object without the specified keys
 */
export function omit<T extends object, K extends keyof T>(obj: T, keys: K[]): Omit<T, K> {
  const keysToExclude = new Set(keys)
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !keysToExclude.has(key as K))) as Omit<T, K>
}

export function removeEmptyKeys<T extends Record<string, unknown>>(dict: T): T {
  // An empty string is as absent as null here: the Python SDK guards each of these resource
  // fields with `if self.environment:` and friends, so a blank value has to leave the attribute
  // off rather than stamp an empty one on every span.
  return Object.fromEntries(Object.entries(dict).filter(([, value]) => value !== undefined && value !== null && value !== '')) as T
}

/**
 * Settings with the options `names` as own properties, for code that copies them with a spread, which leaves out
 * what an object inherits, such as the getters of a class. Each option is read once. Of the inherited members, only
 * the options are read, because an application can have unrelated ones in the same class.
 */
export function readOptions<T extends object>(settings: T, names: readonly (keyof T)[]): T {
  // JavaScript callers can pass a primitive, such as `scrubbing: true` for the default patterns.
  if (typeof settings !== 'object') {
    return settings
  }
  const entries: [PropertyKey, unknown][] = []
  for (const name of new Set([...names, ...(Object.keys(settings) as (keyof T)[])])) {
    const value = readMember(settings, name)
    // An option that is present with the value undefined can mean something else than an absent one.
    if (value !== undefined || name in settings) {
      entries.push([name, value])
    }
  }
  return Object.fromEntries(entries) as T
}

/** The same for settings whose names are not known here. A plain object is returned as it is. */
export function withOwnProperties<T extends object>(settings: T): T {
  const inherited = new Map<string, unknown>()
  for (
    let prototype = Object.getPrototypeOf(settings) as object | null;
    // Not a comparison with Object.prototype, which is another object in another realm.
    prototype !== null && !Object.hasOwn(prototype, 'hasOwnProperty');
    prototype = Object.getPrototypeOf(prototype) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(prototype)) {
      if (name !== 'constructor' && !Object.hasOwn(settings, name) && !inherited.has(name)) {
        try {
          inherited.set(name, readMember(settings, name as keyof T))
        } catch (e: unknown) {
          diag.warn(`logfire: the setting ${name} cannot be read and is ignored`, describeError(e))
        }
      }
    }
  }
  return inherited.size === 0 ? settings : { ...settings, ...Object.fromEntries(inherited) }
}

/** A method that is not an own property comes from a class, and can use other members of its object. */
function readMember<T extends object>(settings: T, name: keyof T): unknown {
  const value: unknown = settings[name]
  return typeof value === 'function' && !Object.hasOwn(settings, name) ? (value.bind(settings) as unknown) : value
}
