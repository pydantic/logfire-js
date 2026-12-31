import type { Span } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base'

import type { PostProcessorFn } from './types.js'

interface PathName {
  name: string
  path: unknown
  prefix: string
}

const pathNames = new WeakMap<object, PathName>()

/** Names a span after its `url.path` attribute and remembers that the name repeats it. */
export function nameAfterPath(span: Span, prefix: string, path: unknown): void {
  const name = `${prefix} ${String(path)}`
  span.updateName(name)
  pathNames.set(span, { name, path, prefix })
}

/**
 * Runs the post-processor, then updates names that repeat the request path. Code that rewrites
 * `url.path` would otherwise leave the original path in the name.
 */
export function postProcess(spans: ReadableSpan[], postProcessor: PostProcessorFn): ReadableSpan[] {
  const named = new Map<string, PathName>()
  for (const span of spans) {
    const pathName = pathNames.get(span)
    if (pathName !== undefined) {
      named.set(span.spanContext().spanId, pathName)
    }
  }
  const processed = postProcessor(spans)
  if (named.size === 0) {
    return processed
  }
  for (const span of processed) {
    // Looked up by ID because a post-processor may return copies.
    const pathName = named.get(span.spanContext().spanId)
    const path = span.attributes['url.path']
    if (pathName !== undefined && span.name === pathName.name && path !== pathName.path) {
      const name = path === undefined || path === '' ? pathName.prefix : `${pathName.prefix} ${String(path)}`
      Reflect.set(span, 'name', name)
    }
  }
  return processed
}
