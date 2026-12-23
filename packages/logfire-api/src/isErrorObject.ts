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
    return !(Symbol.toStringTag in value) && Object.prototype.toString.call(value) === '[object Error]'
  } catch {
    // A revoked proxy can throw even on instanceof.
    return false
  }
}
