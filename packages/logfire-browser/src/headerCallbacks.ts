import { context } from '@opentelemetry/api'
import { suppressTracing } from '@opentelemetry/core'

/**
 * Calls a header callback of the application without tracing, because a request that it makes, such
 * as a token refresh, is part of the export. The active context does not survive an `await`, so this
 * covers the synchronous part of the callback only.
 */
export function callHeaderCallback<T>(callback: () => T): T {
  return context.with(suppressTracing(context.active()), callback)
}
