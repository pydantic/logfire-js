import type { Attributes } from '@opentelemetry/api'
import { context as api_context } from '@opentelemetry/api'
import { suppressTracing } from '@opentelemetry/core'
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { settledInTime } from '../deadline.js'
import { exportQueueFor } from '../exportqueue.js'
import { BatchTraceSpanProcessor } from '../spanprocessor.js'
import type { ResolvedTraceConfig } from '../types.js'
import { passthroughGet, wrap } from '../wrap.js'

type ContextAndTracker = { ctx: ExecutionContext; tracker: PromiseTracker }
type WaitUntilFn = ExecutionContext['waitUntil']

export class PromiseTracker {
  private readonly outstandingPromises = new Set<Promise<unknown>>()
  private settled: Promise<void> | undefined

  get outstandingPromiseCount(): number {
    return this.outstandingPromises.size
  }

  // Settled promises are removed because a Durable Object keeps one tracker for its whole life.
  track(promise: Promise<unknown>): void {
    const outstanding = Promise.resolve(promise)
    this.outstandingPromises.add(outstanding)
    const remove = () => {
      this.outstandingPromises.delete(outstanding)
    }
    outstanding.then(remove, remove)
  }

  /** Resolves once no promise is outstanding, including those added while waiting. */
  async wait(): Promise<void> {
    this.settled ??= this.waitForAll().finally(() => {
      this.settled = undefined
    })
    return this.settled
  }

  private async waitForAll(): Promise<void> {
    while (this.outstandingPromises.size > 0) {
      // eslint-disable-next-line no-await-in-loop -- a settled promise may have added another one
      await Promise.allSettled(this.outstandingPromises)
    }
  }
}

function createWaitUntil(fn: WaitUntilFn, context: ExecutionContext, tracker: PromiseTracker): WaitUntilFn {
  const handler: ProxyHandler<WaitUntilFn> = {
    apply(target, _thisArg, argArray) {
      tracker.track(argArray[0])
      return Reflect.apply(target, context, argArray)
    },
  }
  return wrap(fn, handler)
}

export function proxyExecutionContext(context: ExecutionContext): ContextAndTracker {
  const tracker = new PromiseTracker()
  const ctx = new Proxy(context, {
    get(target, prop) {
      if (prop === 'waitUntil') {
        const fn = Reflect.get(target, prop)
        return createWaitUntil(fn, context, tracker)
      } else {
        return passthroughGet(target, prop)
      }
    },
  })
  return { ctx, tracker }
}

interface SharedFlush {
  next?: Promise<void>
  running: Promise<void>
}

const sharedFlushes = new WeakMap<SpanProcessor, SharedFlush>()

/**
 * `SimpleSpanProcessor.forceFlush()` waits on every export in flight, whichever invocation started
 * it. Overlapping invocations that share a processor share the flush too, because one flush each
 * would make the work grow with the square of their number.
 */
async function flushShared(processor: SpanProcessor, wait: WaitFn): Promise<void> {
  const release = (flush: SharedFlush) => {
    if (sharedFlushes.get(processor) === flush) {
      sharedFlushes.delete(processor)
    }
  }
  const current = sharedFlushes.get(processor)
  if (current === undefined) {
    const flush: SharedFlush = { running: processor.forceFlush() }
    sharedFlushes.set(processor, flush)
    await wait(flush.running)
    release(flush)
    return
  }
  // The running flush may have started before this invocation's last span ended.
  current.next ??= wait(current.running).then(async () => {
    release(current)
    return flushShared(processor, wait)
  })
  await wait(current.next)
  // The invocation that ran the flush may have been cancelled before it could release it.
  release(current)
}

type WaitFn = (promise: Promise<unknown>) => Promise<unknown>

const waitUntilSettled: WaitFn = async (promise) => Promise.allSettled([promise])

async function flushProcessors(configs: ResolvedTraceConfig[], wait: WaitFn): Promise<void> {
  const processors = new Set(configs.flatMap((config) => config.spanProcessors))
  await Promise.allSettled(
    [...processors]
      .filter((processor) => !exportsThroughQueue(processor))
      .map(async (processor) => (processor instanceof SimpleSpanProcessor ? flushShared(processor, wait) : wait(processor.forceFlush())))
  )
}

// These export through the queue of the invocation, which is flushed by itself. Their own
// `forceFlush()` would also wait for exports of other invocations.
function exportsThroughQueue(processor: SpanProcessor): boolean {
  return processor.forceFlush === BatchTraceSpanProcessor.prototype.forceFlush
}

/**
 * Runs after the handler's context has been exited, so the config whose spans to flush must be
 * passed in explicitly rather than read from the active context. Never rejects.
 */
export async function exportSpans(config: ResolvedTraceConfig, tracker: PromiseTracker): Promise<void> {
  try {
    // Work that the handler started without waiting for it may still end a span.
    await scheduler.wait(1)
  } catch {
    // The runtime limits active timers, and the application may have reached that limit.
  }
  await tracker.wait()
  const queue = exportQueueFor(config)
  await api_context.with(suppressTracing(api_context.active()), async () => {
    const flushed = flushProcessors([config], settledInTime)
    while (queue.busy) {
      // eslint-disable-next-line no-await-in-loop -- spans may end while earlier ones are sent
      await queue.flush()
    }
    await flushed
  })
}

/**
 * Like `exportSpans`, for calls of a Durable Object. It uses no timers, see `ExportQueue`, and needs
 * no deadline: exports of one object share its I/O context, so no other request can cancel them.
 */
export async function exportObjectSpans(configs: ResolvedTraceConfig[], tracker: PromiseTracker): Promise<void> {
  await tracker.wait()
  const queues = new Set(configs.map(exportQueueFor))
  await api_context.with(suppressTracing(api_context.active()), async () =>
    Promise.all([flushProcessors(configs, waitUntilSettled), ...[...queues].map(async (queue) => queue.flush())])
  )
}

/**
 * Attributes describe a call that the application makes anyway. Arguments that the runtime accepts
 * and this code does not expect must not make the call fail.
 */
export function collectAttributes(collect: () => Attributes): Attributes {
  try {
    return collect()
  } catch {
    return {}
  }
}

/** Overloads extracts up to 4 overloads for the given function. */
export type Overloads<T> = T extends {
  (...args: infer P1): infer R1
  (...args: infer P2): infer R2
  (...args: infer P3): infer R3
  (...args: infer P4): infer R4
}
  ? ((...args: P1) => R1) | ((...args: P2) => R2) | ((...args: P3) => R3) | ((...args: P4) => R4)
  : never
