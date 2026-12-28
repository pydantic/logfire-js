/** Errors from an iframe or another realm have a different Error prototype. */
export function isErrorObject(value: unknown): value is Error {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  try {
    if (value instanceof Error) {
      return true
    }
    const { isError } = Error as ErrorConstructor & { isError?: (input: unknown) => boolean }
    if (isError !== undefined) {
      return isError(value)
    }
    // Older runtimes expose the built-in tag unless the object supplies its own.
    if (Symbol.toStringTag in value) {
      return isDomException(value)
    }
    return Object.prototype.toString.call(value) === '[object Error]'
  } catch {
    // A revoked proxy can throw even on instanceof.
    return false
  }
}

export function isDomException(error: unknown): error is DOMException {
  if (typeof DOMException === 'undefined' || typeof error !== 'object' || error === null) {
    return false
  }
  try {
    if (error instanceof DOMException) {
      return true
    }
    // An iframe has its own constructors. The native getter checks the DOMException
    // brand without trusting an application's numeric code or Symbol.toStringTag.
    return !(error instanceof Error) && typeof Reflect.get(DOMException.prototype, 'code', error) === 'number'
  } catch {
    return false
  }
}
