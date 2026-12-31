import type { Attributes } from '@opentelemetry/api'
import { context as api_context } from '@opentelemetry/api'
import { suppressTracing } from '@opentelemetry/core'
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { EXPORT_DEADLINE_MS, settledInTime } from '../deadline.js'
import type { ExportQueue } from '../exportqueue.js'
import { exportQueueFor } from '../exportqueue.js'
import { BatchTraceSpanProcessor } from '../spanprocessor.js'
import type { ResolvedTraceConfig } from '../types.js'
import { markWrapped, originalOf, passthroughGet, wrap } from '../wrap.js'

type WaitUntilFn = ExecutionContext['waitUntil']

interface ProxiedContext {
  ctx: ExecutionContext
  tracker: PromiseTracker
  /** The runtime's own method, for the export. The tracked one on `ctx` is for the promises of the application. */
  waitUntil: WaitUntilFn
}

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

export function proxyExecutionContext(context: ExecutionContext): ProxiedContext {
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
  return { ctx, tracker, waitUntil: context.waitUntil.bind(context) }
}

/** The application's handler with the receiver of the call, which can be a class instance with private fields. */
export function handlerWithReceiver<F>(handler: F, thisArg: unknown): F {
  return Function.prototype.bind.call(handler as Function, originalOf(thisArg)) as F
}

/** `original` is the function behind the wrapped `handler`, bound in the same way so that `unwrap()` keeps the receiver. */
function bindHandler(handler: Function, original: Function, thisArg: unknown, args: unknown[]): Function {
  const bound = Function.prototype.bind.call(handler, thisArg, ...args) as Function
  const boundOriginal = Function.prototype.bind.call(original, originalOf(thisArg), ...args) as Function
  Object.defineProperty(bound, 'bind', {
    value: (nextThis: unknown, ...nextArgs: unknown[]) => bindHandler(bound, boundOriginal, nextThis, nextArgs),
  })
  return markWrapped(bound, boundOriginal)
}

/** Lets `handler.fetch.bind(handler)` and `handler.fetch.call(handler, ...)` keep both the receiver and the instrumentation. */
export function getHandlerMember(target: object, prop: string | symbol, receiver: unknown): unknown {
  if (prop === 'bind') {
    return (thisArg: unknown, ...args: unknown[]) => bindHandler(receiver as Function, target as Function, thisArg, args)
  }
  return prop === 'apply' || prop === 'call' ? Function.prototype[prop].bind(receiver as Function) : passthroughGet(target, prop)
}

/** The wait for a processor whose last flush did not end in time. */
const STUCK_PROCESSOR_DEADLINE_MS = 5000
/** When an invocation last waited for the full time, for each processor whose flush did not end in it. */
const stuckProcessors = new WeakMap<SpanProcessor, number>()
let warnedStuckProcessor = false

function warnStuckProcessor(): void {
  if (!warnedStuckProcessor) {
    warnedStuckProcessor = true
    console.warn(
      `Logfire: forceFlush() of a span processor did not finish in ${String(EXPORT_DEADLINE_MS / 1000)} seconds. Until it finishes again, most invocations wait at most ${String(STUCK_PROCESSOR_DEADLINE_MS / 1000)} seconds for this processor.`
    )
  }
}

/** The full time for one invocation in each period, so that a processor that is only slow can recover. */
function flushDeadline(processor: SpanProcessor): number {
  const lastFullWait = stuckProcessors.get(processor)
  if (lastFullWait === undefined) {
    return EXPORT_DEADLINE_MS
  }
  const now = Date.now()
  if (now - lastFullWait < EXPORT_DEADLINE_MS) {
    return STUCK_PROCESSOR_DEADLINE_MS
  }
  stuckProcessors.set(processor, now)
  return EXPORT_DEADLINE_MS
}

/**
 * The `forceFlush()` of most processors waits on every export in flight, whichever invocation started it. An export
 * of an invocation that was cancelled never settles, so after one timeout the later invocations wait for less time.
 */
async function waitInTime(flushed: Promise<void>, processor: SpanProcessor): Promise<void> {
  const deadline = flushDeadline(processor)
  if (!(await settledInTime(flushed, deadline)) && deadline === EXPORT_DEADLINE_MS) {
    warnStuckProcessor()
    stuckProcessors.set(processor, Date.now())
  }
}

interface Flush {
  flushed: Promise<void>
  startedAt: number
}

/** The time between two flushes of one processor while it is busy. */
const FLUSH_INTERVAL_MS = 100
const lastFlushes = new WeakMap<SpanProcessor, Flush>()

async function forceFlush(processor: SpanProcessor): Promise<void> {
  await processor.forceFlush()
}

/**
 * Overlapping invocations that share a processor share flushes too, because one flush each would make the work grow with
 * the square of their number. None waits for a flush that started before its last span ended: that one may belong to
 * an invocation that was cancelled, or wait for a slow export.
 */
async function flushShared(processor: SpanProcessor): Promise<void> {
  const running = lastFlushes.get(processor)
  if (running !== undefined && Date.now() - running.startedAt < FLUSH_INTERVAL_MS) {
    await settledInTime(running.flushed, FLUSH_INTERVAL_MS)
    const later = lastFlushes.get(processor)
    if (later !== undefined && later !== running) {
      await waitInTime(later.flushed, processor)
      return
    }
  }
  const flush: Flush = { flushed: forceFlush(processor), startedAt: Date.now() }
  lastFlushes.set(processor, flush)
  const release = () => {
    stuckProcessors.delete(processor)
    if (lastFlushes.get(processor) === flush) {
      lastFlushes.delete(processor)
    }
  }
  flush.flushed.then(release, release)
  await waitInTime(flush.flushed, processor)
}

/** Flushes of one processor that the calls of a Durable Object run at the same time. */
const MAX_OBJECT_FLUSHES = 10

interface ObjectFlushes {
  next?: Promise<void> | undefined
  running: Flush[]
}

/** Shared by all objects, because this processor starts each export by itself and its flush only waits for all of them. */
const simpleProcessorFlushes = new WeakMap<SpanProcessor, ObjectFlushes>()

/**
 * Like `flushShared`, but without timers, see `ExportQueue`. Returns the same promise to calls that share a flush. Each
 * object has its own `objectFlushes` for other processors, so that it does not wait for a flush that another object started.
 */
function flushObject(processor: SpanProcessor, objectFlushes: WeakMap<SpanProcessor, ObjectFlushes>): Promise<void> {
  let flushes = objectFlushes.get(processor)
  if (flushes === undefined) {
    flushes = { running: [] }
    objectFlushes.set(processor, flushes)
  }
  const state = flushes
  const now = Date.now()
  state.running = state.running.filter(({ startedAt }) => now - startedAt < EXPORT_DEADLINE_MS)
  if (state.running.length < MAX_OBJECT_FLUSHES) {
    // This flush also covers the calls that wait for the next one.
    state.next = undefined
    const flush: Flush = { flushed: forceFlush(processor), startedAt: now }
    state.running.push(flush)
    const release = () => {
      state.running = state.running.filter((other) => other !== flush)
    }
    flush.flushed.then(release, release)
    return flush.flushed
  }
  state.next ??= Promise.race(state.running.map(({ flushed }) => flushed.then(noop, noop))).then(async () =>
    flushObject(processor, objectFlushes)
  )
  return state.next
}

function noop(): void {
  return undefined
}

function processorsToFlush(config: ResolvedTraceConfig): SpanProcessor[] {
  return config.spanProcessors.filter((processor) => !exportsThroughQueue(processor))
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
    const flushed = Promise.allSettled([...new Set(processorsToFlush(config))].map(async (processor) => flushShared(processor)))
    while (queue.busy) {
      // eslint-disable-next-line no-await-in-loop -- spans may end while earlier ones are sent
      await queue.flush()
    }
    await flushed
  })
}

/** Processors to keep for a later flush. Each call can bring its own. */
const MAX_OBJECT_PROCESSORS = 1000

/**
 * Exports the spans of one Durable Object. Its calls share an I/O context, so one `waitUntil()` can cover the spans of
 * many of them. One for each call would use up the memory when calls arrive faster than their spans can be sent. It
 * uses no timers, see `ExportQueue`.
 */
export class ObjectExports {
  private readonly flushes = new WeakMap<SpanProcessor, ObjectFlushes>()
  /** Flushes that an earlier call waits for. */
  private readonly watched = new WeakSet<Promise<void>>()
  private processors = new Set<SpanProcessor>()
  private readonly queue: ExportQueue
  private scheduled = false
  private readonly tracker: PromiseTracker
  private readonly waitUntil: WaitUntilFn

  constructor(queue: ExportQueue, tracker: PromiseTracker, waitUntil: WaitUntilFn) {
    this.queue = queue
    this.tracker = tracker
    this.waitUntil = waitUntil
  }

  /** Call it when a call has ended, with the configurations that its spans use. */
  flush(configs: ResolvedTraceConfig[]): void {
    for (const processor of configs.flatMap(processorsToFlush)) {
      this.processors.add(processor)
    }
    if (!this.scheduled) {
      this.scheduled = true
      this.waitUntil(this.flushWhenIdle())
    } else if (this.processors.size > MAX_OBJECT_PROCESSORS) {
      // The application can keep a promise pending for as long as the object lives.
      this.waitUntil(this.flushNow())
    }
  }

  private async flushWhenIdle(): Promise<void> {
    do {
      // eslint-disable-next-line no-await-in-loop -- a call can add a promise right after the wait ended
      await this.tracker.wait()
    } while (this.tracker.outstandingPromiseCount > 0)
    this.scheduled = false
    await this.flushNow()
  }

  private async flushNow(): Promise<void> {
    const processors = [...this.processors]
    this.processors = new Set()
    await api_context.with(suppressTracing(api_context.active()), async () =>
      Promise.allSettled([this.queue.flushUnwatched(), ...processors.map(async (processor) => this.flushProcessor(processor))])
    )
  }

  private async flushProcessor(processor: SpanProcessor): Promise<void> {
    const flushed = flushObject(processor, processor instanceof SimpleSpanProcessor ? simpleProcessorFlushes : this.flushes)
    if (!this.watched.has(flushed)) {
      this.watched.add(flushed)
      await flushed
    }
  }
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

/**
 * The text of a storage key as the runtime reads it, where an array stands for several keys. Values nested in an
 * array are not keys, and converting them can take long.
 */
export function keyText(key: unknown): string {
  if (!Array.isArray(key)) {
    return String(key)
  }
  return key
    .map((item: unknown) => {
      if (typeof item === 'object' && item !== null) {
        return Array.isArray(item) ? '[array]' : '[object]'
      }
      return String(item ?? '')
    })
    .join(',')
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
