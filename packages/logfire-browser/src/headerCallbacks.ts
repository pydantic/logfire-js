import { context } from '@opentelemetry/api'
import { suppressTracing } from '@opentelemetry/core'

// Past this time a callback counts as stuck, and spans that start later are not its work.
const LONGEST_CALLBACK_MS = 30_000

const running = new Set<{ since: number }>()

/** Whether a header callback is still working, so that a span that starts now can be a part of that work. */
export function isHeaderCallbackRunning(): boolean {
  const oldest = performance.now() - LONGEST_CALLBACK_MS
  for (const call of running) {
    if (call.since > oldest) {
      return true
    }
    // A callback that never settles would stay here for the life of the page.
    running.delete(call)
  }
  return false
}

/**
 * Calls a header callback of the application without tracing, because a request that it makes, such
 * as a token refresh, is part of the export or of a replay upload. The active context does not survive an `await`, so this
 * covers the synchronous part of the callback only. `TraceHeaderLookups` bounds what the rest causes.
 */
export function callHeaderCallback<T>(callback: () => T): T {
  const result = context.with(suppressTracing(context.active()), callback)
  // Zone.js replaces the global `Promise`, so the result of an async function is not an instance of it.
  if (typeof (result as PromiseLike<unknown> | undefined)?.then !== 'function') {
    return result
  }
  const call = { since: performance.now() }
  const finish = () => {
    running.delete(call)
  }
  running.add(call)
  // One promise for every reader, because an object with a `then` method can start its work in it.
  const settled = Promise.resolve(result)
  settled.then(finish, finish)
  return settled as T
}
