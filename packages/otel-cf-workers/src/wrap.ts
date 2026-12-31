const unwrapSymbol: unique symbol = Symbol('unwrap')

type Wrapped<T> = { [unwrapSymbol]: T } & T

export function isWrapped<T>(item: T): item is Wrapped<T> {
  return item !== null && item !== undefined && Boolean((item as Wrapped<T>)[unwrapSymbol])
}

export function isProxyable(item: unknown): boolean {
  return (item !== null && typeof item === 'object') || typeof item === 'function'
}

// Wrapping these would make string conversion of the object asynchronous. workerd also compares them
// with the built-in functions to tell them apart from the RPC methods of a class.
function isObjectPrototypeMethod(value: unknown, prop: string | symbol): boolean {
  return typeof value === 'function' && prop in Object.prototype && value === Reflect.get(Object.prototype, prop)
}

export function wrap<T extends object>(item: T, handler: ProxyHandler<T>, autoPassthrough: boolean = true): T {
  if (isWrapped(item) || !isProxyable(item)) {
    return item
  }
  const proxyHandler = { ...handler }
  proxyHandler.get = (target, prop, receiver) => {
    if (prop === unwrapSymbol) {
      return item
    }
    if (prop in Object.prototype) {
      const value: unknown = Reflect.get(target, prop)
      if (isObjectPrototypeMethod(value, prop)) {
        return value
      }
    }
    if (handler.get !== undefined) {
      return handler.get(target, prop, receiver)
    } else if (prop === 'bind') {
      return () => receiver
    } else if (autoPassthrough) {
      return passthroughGet(target, prop)
    }
    return undefined
  }
  proxyHandler.apply = (target, thisArg, argArray) => {
    if (handler.apply !== undefined) {
      return handler.apply(unwrap(target), unwrap(thisArg), argArray)
    }
    return undefined
  }
  return new Proxy(item, proxyHandler)
}

/** Lets `unwrap()` find `original` behind a function that was derived from a wrapped one. */
export function markWrapped<T extends object>(item: T, original: T): T {
  return Object.defineProperty(item, unwrapSymbol, { value: original })
}

export function unwrap<T extends object>(item: T): T {
  if (item && isWrapped(item)) {
    return item[unwrapSymbol]
  } else {
    return item
  }
}

export function passthroughGet(target: object, prop: string | symbol, thisArg?: object): unknown {
  const unwrappedTarget = unwrap(target)
  const value = Reflect.get(unwrappedTarget, prop)
  if (typeof value === 'function') {
    if (value.constructor.name === 'RpcProperty') {
      return (...args: unknown[]) => (Reflect.get(unwrappedTarget, prop) as (...args: unknown[]) => unknown)(...args)
    }
    thisArg = thisArg ?? unwrappedTarget
    return value.bind(thisArg)
  } else {
    return value
  }
}

const originals = new WeakMap<object, object>()

/**
 * A view of `target` that keeps writes to itself. Methods run against the original object, because a copy would not
 * have its private fields.
 */
export function overlay<T extends object>(target: T): T {
  const replaced = new Map<string | symbol, unknown>()
  const view = new Proxy(target, {
    get(_target, prop) {
      if (replaced.has(prop)) {
        return replaced.get(prop)
      }
      const value: unknown = Reflect.get(target, prop)
      // A wrapped handler gets its receiver from the call, and `instrument()` must still recognize it.
      return typeof value === 'function' && prop !== 'constructor' && !isWrapped(value) ? (value.bind(target) as unknown) : value
    },
    set(_target, prop, value) {
      replaced.set(prop, value)
      return true
    },
  })
  originals.set(view, originalOf(target))
  return view
}

/** The object behind an overlay, or the value itself. */
export function originalOf<T>(value: T): T {
  return (originals.get(value as object) as T | undefined) ?? value
}
