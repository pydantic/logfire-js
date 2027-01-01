/**
 * Online evaluation HOF. Wraps a function so each invocation:
 *   1. opens a "call span" on the `pydantic-evals` scope
 *   2. runs the function
 *   3. (after the span closes) dispatches the configured evaluators in the
 *      background, gated by sampling and per-evaluator concurrency limits
 *   4. emits one `gen_ai.evaluation.result` log event per evaluator result /
 *      failure, parented to the call span via a `NonRecordingSpan` context
 *
 * Mirrors pydantic-evals' `online.py` + `_online.py`.
 */

import type { Tracer } from '@opentelemetry/api'
import { context as ContextAPI, propagation, trace as TraceAPI, TraceFlags } from '@opentelemetry/api'
import type { LoggerProvider } from '@opentelemetry/api-logs'
import { logs as LogsAPI } from '@opentelemetry/api-logs'

import type { Evaluator } from './Evaluator'
import type { EvaluationResultJson, EvaluatorContext, EvaluatorFailureRecord, EvaluatorOutput } from './types'

import { ATTR_EVALUATOR_NAME, SPAN_MSG_TEMPLATE_EVALUATOR, SPAN_NAME_EVALUATOR_LITERAL } from './constants'
import { extractParameters, nameArguments, positionalName } from '../functionParameters'
import { logfireApiConfig } from '../logfireApiConfig'
import { attributeJsonReplacer } from '../serializeAttributes'
import { getCurrentTaskRun } from './currentTaskRun'
import { buildEvaluatorFailureRecord, evaluationResultsFromOutput } from './evaluatorResults'
import { extractMetricsFromSpanTree } from './extractMetrics'
import { evalsSpan, getEvalsTracer, setScrubbedAttribute } from './internal'
import { emitEvaluationResult, emitEvaluatorFailure, isCurrentLoggerProvider, prepareBaggage, spanReferenceFromSpan } from './otelEmit'
import type { SpanReference } from './otelEmit'
import { Semaphore } from './Semaphore'
import type { SpanTree } from './spanTree'
import { buildSpanTree, createSpanBucket, drainSpanBucket, runWithSpanBucket, SpanTreeRecordingError } from './spanTree'

export type SamplingMode = 'correlated' | 'independent'

export interface SamplingContext {
  args: unknown[]
  target: string
}

export interface SinkPayload {
  context: EvaluatorContext
  failures: EvaluatorFailureRecord[]
  results: EvaluationResultJson[]
  spanReference: null | SpanReference
  target: string
}

export type EvaluationSink = (payload: SinkPayload) => Promise<void> | void
export type OnErrorLocation = 'on_max_concurrency' | 'sink'
export type OnErrorCallback = (
  e: unknown,
  context: EvaluatorContext,
  evaluator: Evaluator,
  location: OnErrorLocation
) => Promise<void> | void
export type OnMaxConcurrencyCallback = (context: EvaluatorContext) => Promise<void> | void

export interface OnlineEvalConfig {
  emitOtelEvents: boolean
  enabled: boolean
  includeBaggage: boolean
  metadata?: Record<string, unknown>
  onError?: OnErrorCallback
  onMaxConcurrency?: OnMaxConcurrencyCallback
  onSamplingError?: (e: unknown) => void
  sampleRate: ((ctx: SamplingContext) => boolean | number) | number
  samplingMode: SamplingMode
  sink?: EvaluationSink
}

export interface OnlineEvalConfigOptions {
  emitOtelEvents?: boolean
  enabled?: boolean
  includeBaggage?: boolean
  metadata?: Record<string, unknown> | undefined
  onError?: OnErrorCallback | undefined
  onMaxConcurrency?: OnMaxConcurrencyCallback | undefined
  onSamplingError?: ((e: unknown) => void) | undefined
  sampleRate?: ((ctx: SamplingContext) => boolean | number) | number
  samplingMode?: SamplingMode
  sink?: EvaluationSink | undefined
}

const DEFAULT_CONFIG: OnlineEvalConfig = {
  emitOtelEvents: true,
  enabled: true,
  includeBaggage: true,
  sampleRate: 1.0,
  samplingMode: 'independent',
}

/** Mutate the process-wide online-eval defaults. */
export function configureOnlineEvals(opts: OnlineEvalConfigOptions): void {
  Object.assign(DEFAULT_CONFIG, opts)
}

export function getOnlineEvalConfig(): Readonly<OnlineEvalConfig> {
  return DEFAULT_CONFIG
}

interface RunHooks {
  onError?: OnErrorCallback
  onMaxConcurrency?: OnMaxConcurrencyCallback
  /** Defaults to the tracer of the current configuration. */
  tracer?: Tracer
}

interface OnlineEvaluatorOptions {
  evaluator: Evaluator
  maxConcurrency?: number
  onError?: OnErrorCallback
  onMaxConcurrency?: OnMaxConcurrencyCallback
  sampleRate?: number
  sink?: EvaluationSink
}

export class OnlineEvaluator {
  readonly onError?: OnErrorCallback
  readonly sampleRate?: number
  readonly sink?: EvaluationSink
  get evaluator(): Evaluator {
    return this.inner
  }
  get name(): string {
    return this.inner.getResultName()
  }
  private readonly inner: Evaluator
  private readonly maxConcurrencySem: Semaphore

  private readonly onMaxConcurrency?: OnMaxConcurrencyCallback

  constructor(opts: OnlineEvaluatorOptions) {
    if (opts.maxConcurrency !== undefined && (!Number.isInteger(opts.maxConcurrency) || opts.maxConcurrency < 1)) {
      // A semaphore with no permits never lets the evaluator run, and `tryAcquire` reports that
      // as "at capacity" on every call, so the misconfiguration reads as a busy pipeline.
      throw new Error(`OnlineEvaluator: maxConcurrency must be a positive integer (got ${String(opts.maxConcurrency)})`)
    }
    this.inner = opts.evaluator
    this.maxConcurrencySem = new Semaphore(opts.maxConcurrency ?? 10)
    if (opts.onError !== undefined) {
      this.onError = opts.onError
    }
    if (opts.onMaxConcurrency !== undefined) {
      this.onMaxConcurrency = opts.onMaxConcurrency
    }
    if (opts.sampleRate !== undefined) {
      this.sampleRate = opts.sampleRate
    }
    if (opts.sink !== undefined) {
      this.sink = opts.sink
    }
  }

  async tryRun(
    ctx: EvaluatorContext,
    parentSpanRef: null | SpanReference,
    hooks: RunHooks = {}
  ): Promise<{ failures: EvaluatorFailureRecord[]; results: EvaluationResultJson[] }> {
    const release = this.maxConcurrencySem.tryAcquire()
    if (release === null) {
      const onMaxConcurrency = this.onMaxConcurrency ?? hooks.onMaxConcurrency
      if (onMaxConcurrency !== undefined) {
        try {
          await onMaxConcurrency(ctx)
        } catch (err) {
          await reportPipelineError(this.onError ?? hooks.onError, err, ctx, this.inner, 'on_max_concurrency')
        }
      }
      return { failures: [], results: [] }
    }
    try {
      const out = await runWithParentSpanContext(parentSpanRef, async () =>
        evalsSpan(
          SPAN_MSG_TEMPLATE_EVALUATOR,
          {
            attributes: { [ATTR_EVALUATOR_NAME]: this.name },
            spanName: SPAN_NAME_EVALUATOR_LITERAL,
            ...(hooks.tracer === undefined ? {} : { tracer: hooks.tracer }),
          },
          async () => this.inner.evaluate(ctx)
        )
      )
      return processOutput(out, this.inner)
    } catch (err) {
      return { failures: [buildEvaluatorFailureRecord(err, this.name, this.inner.getSpec(), this.inner.evaluatorVersion)], results: [] }
    } finally {
      release()
    }
  }
}

interface WithOnlineOptions {
  emitOtelEvents?: boolean
  evaluators: readonly (Evaluator | OnlineEvaluator)[]
  extractArgs?: boolean | readonly string[]
  includeBaggage?: boolean
  msgTemplate?: string
  onError?: OnErrorCallback
  onMaxConcurrency?: OnMaxConcurrencyCallback
  onSamplingError?: (e: unknown) => void
  recordReturn?: boolean
  sampleRate?: ((ctx: SamplingContext) => boolean | number) | number
  samplingMode?: SamplingMode
  sink?: EvaluationSink
  spanName?: string
  target?: string
}

const pendingEvaluations = new Set<Promise<unknown>>()

// Outside of the wrapped call, because a callback made there keeps the arguments and the output of the call
// in memory for as long as an evaluator or a sink is pending.
function trackDispatch(dispatch: Promise<void>): void {
  pendingEvaluations.add(dispatch)
  dispatch
    .finally(() => {
      pendingEvaluations.delete(dispatch)
    })
    .catch(() => undefined)
}

/** Suppression flag for nested calls inside `Dataset.evaluate`. */
let suppressDispatch = 0
export function disableEvaluation(): { dispose(): void } {
  suppressDispatch += 1
  return {
    dispose(): void {
      suppressDispatch = Math.max(0, suppressDispatch - 1)
    },
  }
}

/**
 * Wait for any in-flight online-eval dispatches to settle. Call it before `shutdown()` or another
 * `configure()`: results that arrive after the logger provider changed are not exported.
 */
export async function waitForEvaluations(opts: { timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 30_000
  const deadline = Date.now() + timeoutMs
  while (pendingEvaluations.size > 0) {
    if (Date.now() > deadline) {
      throw new Error(`waitForEvaluations: ${pendingEvaluations.size.toString()} dispatches still pending after ${timeoutMs.toString()}ms`)
    }
    // eslint-disable-next-line no-await-in-loop -- polling must wait for each pending batch or timeout tick before checking again.
    await Promise.race([
      Promise.allSettled(Array.from(pendingEvaluations)),
      new Promise<void>((resolve) => {
        setTimeout(resolve, 50)
      }),
    ])
  }
}

/**
 * Wrap an async function with online evaluation. Each call opens a span; after
 * the span closes, configured evaluators run in the background.
 *
 * Online evals only support **async-returning** functions. Python pydantic-evals
 * has a sync→thread fallback; we type-restrict away from it because JS
 * concurrency doesn't model that path cleanly.
 */
export function withOnlineEvaluation<F extends (...args: never[]) => Promise<unknown>>(fn: F, opts: WithOnlineOptions): F {
  const target = opts.target ?? (fn.name === '' ? 'task' : fn.name)
  const msgTemplate = opts.msgTemplate ?? `Calling ${target}`
  const spanName = opts.spanName ?? msgTemplate
  const callable = fn as unknown as (...args: unknown[]) => unknown

  const onlineEvaluators = opts.evaluators.map((e) => (e instanceof OnlineEvaluator ? e : new OnlineEvaluator({ evaluator: e })))

  const wrapped = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const callFn = async (): Promise<unknown> => Promise.resolve((fn as unknown as (...a: unknown[]) => Promise<unknown>).apply(this, args))
    if (suppressDispatch > 0) {
      return callFn()
    }
    if (getCurrentTaskRun() !== undefined) {
      // We're inside a Dataset.evaluate task. Don't double-dispatch online evals.
      return callFn()
    }

    const cfg = DEFAULT_CONFIG
    if (!cfg.enabled) {
      return callFn()
    }

    const samplingCtx: SamplingContext = { args, target }
    const sampledEvaluators = sampleEvaluators(onlineEvaluators, opts, cfg, samplingCtx)
    if (sampledEvaluators.length === 0) {
      return callFn()
    }

    const callAttrs: Record<string, unknown> = { target }
    if (opts.extractArgs !== undefined && opts.extractArgs !== false) {
      Object.assign(callAttrs, nameArguments(callable, args, opts.extractArgs))
    }

    let output: unknown
    let durationSec = 0
    const start = performance.now() / 1000
    const baggageAttrs: Record<string, unknown> = {}
    if (opts.includeBaggage ?? cfg.includeBaggage) {
      const baggage = propagation.getActiveBaggage()
      if (baggage !== undefined) {
        for (const [k, entry] of baggage.getAllEntries()) {
          baggageAttrs[k] = entry.value
        }
      }
    }

    const loggerProvider = LogsAPI.getLoggerProvider()
    const tracer = getEvalsTracer()
    const spanBucket = createSpanBucket()

    let callSpanRef: { spanId: string; traceId: string }
    try {
      callSpanRef = await runWithSpanBucket(spanBucket, async () =>
        evalsSpan(msgTemplate, { attributes: callAttrs, spanName, tracer }, async (span) => {
          const ref = spanReferenceFromSpan(span)
          try {
            output = await callFn()
            if (opts.recordReturn === true) {
              setScrubbedAttribute(span, 'return', encodeReturnAttribute(output))
            }
            return ref
          } finally {
            durationSec = performance.now() / 1000 - start
          }
        })
      )
    } catch (err) {
      drainSpanBucket(spanBucket)
      throw err
    }

    const capturedSpans = drainSpanBucket(spanBucket)
    const spanTree = capturedSpans.length === 0 ? buildSpanTree([], new SpanTreeRecordingError()) : buildSpanTree(capturedSpans, null)
    const metrics: Record<string, number> = {}
    extractMetricsFromSpanTree(spanTree, metrics)

    // Dispatch evaluators in the background — don't await, but track for tests.
    trackDispatch(
      dispatchEvaluators({
        args,
        baggageAttrs,
        callSpanRef,
        cfg,
        durationSec,
        fn: callable,
        loggerProvider,
        metrics,
        output,
        sampledEvaluators,
        spanTree,
        target,
        tracer,
        userOptions: opts,
      })
    )

    return output
  }
  // Libraries choose how to call a function by its number of parameters.
  Object.defineProperty(wrapped, 'length', { configurable: true, value: fn.length })
  return wrapped as unknown as F
}

function sampleEvaluators(
  evaluators: readonly OnlineEvaluator[],
  opts: WithOnlineOptions,
  cfg: OnlineEvalConfig,
  ctx: SamplingContext
): OnlineEvaluator[] {
  const baseRate = opts.sampleRate ?? cfg.sampleRate
  const mode = opts.samplingMode ?? cfg.samplingMode
  const onSamplingError = opts.onSamplingError ?? cfg.onSamplingError

  let baseRateNum: number
  try {
    if (typeof baseRate === 'function') {
      const r = baseRate(ctx)
      baseRateNum = typeof r === 'boolean' ? (r ? 1 : 0) : r
    } else {
      baseRateNum = baseRate
    }
  } catch (err) {
    onSamplingError?.(err)
    return []
  }

  const correlatedSeed = mode === 'correlated' ? Math.random() : null
  return evaluators.filter((ev) => {
    const rate = ev.sampleRate ?? baseRateNum
    if (rate <= 0) {
      return false
    }
    if (rate >= 1) {
      return true
    }
    const draw = correlatedSeed ?? Math.random()
    return draw < rate
  })
}

// An evaluator can return thousands of results, and each record is scrubbed. The pauses let other work run.
const EMITS_PER_TURN = 100

interface DispatchArgs {
  args: unknown[]
  baggageAttrs: Record<string, unknown>
  callSpanRef: SpanReference
  cfg: OnlineEvalConfig
  durationSec: number
  fn: (...args: unknown[]) => unknown
  /** The provider registered when the call started. */
  loggerProvider: LoggerProvider
  metrics: Record<string, number>
  output: unknown
  sampledEvaluators: OnlineEvaluator[]
  spanTree: SpanTree
  target: string
  /** The tracer of the configuration that the call started under. */
  tracer: Tracer
  userOptions: WithOnlineOptions
}

async function dispatchEvaluators(args: DispatchArgs): Promise<void> {
  let ctx: EvaluatorContext = {
    attributes: {},
    duration: args.durationSec,
    inputs: buildEvaluatorInputs(args.fn, args.args, args.userOptions.extractArgs),
    metrics: args.metrics,
    output: args.output,
    spanTree: args.spanTree,
  }
  if (args.cfg.metadata !== undefined) {
    ctx = { ...ctx, metadata: args.cfg.metadata }
  }

  const emitOtel = args.userOptions.emitOtelEvents ?? args.cfg.emitOtelEvents
  // The call or its evaluators can outlive the configuration that they started under. The project that
  // `configure()` set up since then must not receive their results.
  const canEmit = (): boolean => emitOtel && isCurrentLoggerProvider(args.loggerProvider)
  const globalSink = args.userOptions.sink ?? args.cfg.sink
  const hasPerEvaluatorSink = args.sampledEvaluators.some((ev) => ev.sink !== undefined)
  if (!canEmit() && globalSink === undefined && !hasPerEvaluatorSink) {
    return
  }

  const runs = await Promise.all(
    args.sampledEvaluators.map(async (ev) => {
      const hooks: RunHooks = { tracer: args.tracer }
      const onError = args.userOptions.onError ?? args.cfg.onError
      if (onError !== undefined) {
        hooks.onError = onError
      }
      const onMaxConcurrency = args.userOptions.onMaxConcurrency ?? args.cfg.onMaxConcurrency
      if (onMaxConcurrency !== undefined) {
        hooks.onMaxConcurrency = onMaxConcurrency
      }
      return {
        ev,
        ...(await ev.tryRun(ctx, args.callSpanRef, hooks)),
      }
    })
  )

  const allResults: EvaluationResultJson[] = []
  const allFailures: EvaluatorFailureRecord[] = []
  const perEvaluatorSinks = new Map<
    EvaluationSink,
    { failures: EvaluatorFailureRecord[]; results: EvaluationResultJson[]; targets: SinkTarget[] }
  >()
  for (const { ev, failures, results } of runs) {
    allResults.push(...results)
    allFailures.push(...failures)
    if (ev.sink !== undefined) {
      const group = perEvaluatorSinks.get(ev.sink) ?? { failures: [], results: [], targets: [] }
      group.targets.push(sinkTarget(ev, args.userOptions, args.cfg))
      group.failures.push(...failures)
      group.results.push(...results)
      perEvaluatorSinks.set(ev.sink, group)
    }
  }

  if (canEmit()) {
    let baggage = prepareBaggage(args.baggageAttrs)
    const emitOptions = () => {
      // `configure()` can change the scrubbing rules during a pause.
      if (baggage.scrubber !== logfireApiConfig.scrubber) {
        baggage = prepareBaggage(args.baggageAttrs)
      }
      return { baggage, parentSpanRef: args.callSpanRef, target: args.target }
    }
    let emitted = 0
    const afterEmit = async (): Promise<void> => {
      emitted += 1
      if (emitted % EMITS_PER_TURN === 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0)
        })
      }
    }
    // Per evaluator and guarded: emission runs before the sinks, so an evaluator whose spec or
    // result cannot be serialized would otherwise take the whole dispatch down with it and the
    // sinks would never see the evaluators that did succeed. A failure is reported under the
    // `sink` location, which is the one that means "delivering results downstream went wrong".
    for (const { ev, failures, results } of runs) {
      const emits = [
        ...results.map((result) => () => {
          emitEvaluationResult(result, emitOptions())
        }),
        ...failures.map((failure) => () => {
          emitEvaluatorFailure(failure, emitOptions())
        }),
      ]
      try {
        for (const emitRecord of emits) {
          // The provider can change while an error handler or another task runs.
          if (!canEmit()) {
            break
          }
          emitRecord()
          // eslint-disable-next-line no-await-in-loop -- the wait has to come between the records.
          await afterEmit()
        }
      } catch (err) {
        // eslint-disable-next-line no-await-in-loop -- preserve deterministic onError ordering.
        await reportPipelineError(ev.onError ?? args.userOptions.onError ?? args.cfg.onError, err, ctx, ev.evaluator, 'sink')
      }
    }
  }

  const sinkSubmissions: Promise<void>[] = []
  for (const [sink, group] of perEvaluatorSinks) {
    sinkSubmissions.push(
      submitSink(
        sink,
        {
          context: ctx,
          failures: group.failures,
          results: group.results,
          spanReference: args.callSpanRef,
          target: args.target,
        },
        group.targets
      )
    )
  }
  if (globalSink !== undefined) {
    sinkSubmissions.push(
      submitSink(
        globalSink,
        {
          context: ctx,
          failures: allFailures,
          results: allResults,
          spanReference: args.callSpanRef,
          target: args.target,
        },
        args.sampledEvaluators.map((ev) => sinkTarget(ev, args.userOptions, args.cfg))
      )
    )
  }
  await Promise.all(sinkSubmissions)
}

function processOutput(
  raw: EvaluatorOutput,
  evaluator: Evaluator
): { failures: EvaluatorFailureRecord[]; results: EvaluationResultJson[] } {
  return {
    failures: [],
    results: evaluationResultsFromOutput(raw, evaluator.getResultName(), evaluator.getSpec(), evaluator.evaluatorVersion),
  }
}

/** One evaluator in a sink's batch, with the error handler that evaluator resolves to. */
interface SinkTarget {
  evaluator: Evaluator
  onError: OnErrorCallback | undefined
}

function sinkTarget(ev: OnlineEvaluator, userOptions: WithOnlineOptions, cfg: OnlineEvalConfig): SinkTarget {
  return { evaluator: ev.evaluator, onError: ev.onError ?? userOptions.onError ?? cfg.onError }
}

async function submitSink(sink: EvaluationSink, payload: SinkPayload, targets: readonly SinkTarget[]): Promise<void> {
  try {
    await sink(payload)
  } catch (err) {
    for (const target of targets) {
      // Each evaluator reports through its own handler: evaluators sharing a sink are batched
      // into one submit call, so resolving a single handler for the batch would drop the
      // handlers configured on every evaluator but the first.
      // eslint-disable-next-line no-await-in-loop -- preserve deterministic onError ordering for sink failures.
      await reportPipelineError(target.onError, err, payload.context, target.evaluator, 'sink')
    }
  }
}

async function reportPipelineError(
  onError: OnErrorCallback | undefined,
  err: unknown,
  ctx: EvaluatorContext,
  evaluator: Evaluator,
  location: OnErrorLocation
): Promise<void> {
  if (onError === undefined) {
    return
  }
  try {
    await onError(err, ctx, evaluator, location)
  } catch {
    // Match Python pydantic-evals: error handlers must not break sibling evaluators.
  }
}

function runWithParentSpanContext<R>(parentSpanRef: null | SpanReference, fn: () => R): R {
  if (parentSpanRef === null) {
    return fn()
  }
  const parentContext = TraceAPI.setSpanContext(ContextAPI.active(), {
    isRemote: false,
    spanId: parentSpanRef.spanId,
    traceFlags: TraceFlags.SAMPLED,
    traceId: parentSpanRef.traceId,
  })
  return ContextAPI.with(parentContext, fn)
}

function buildEvaluatorInputs(
  fn: (...args: unknown[]) => unknown,
  args: readonly unknown[],
  extractArgs: WithOnlineOptions['extractArgs'] = true
): unknown {
  const parameters = extractArgs === false ? undefined : extractArgs === true ? extractParameters(fn) : extractArgs
  if (extractArgs === false || parameters === undefined || parameters.length === 0) {
    return args.length === 1 ? args[0] : [...args]
  }
  const inputs = nameArguments(fn, args, extractArgs)
  const names = parameters.map((parameter) => (typeof parameter === 'object' ? parameter.name : parameter))
  // The span leaves out arguments that nothing names. Evaluators run in the application and need all of them.
  for (const [index, value] of args.entries()) {
    const parameter = parameters[index]
    const isRest = typeof parameter === 'object' && parameter.isRest
    if (names[index] === undefined) {
      inputs[positionalName(index, names)] = isRest ? args.slice(index) : value
    }
    if (isRest) {
      break
    }
  }
  return inputs
}

function encodeReturnAttribute(output: unknown): boolean | number | string {
  if (typeof output === 'string' || typeof output === 'number' || typeof output === 'boolean') {
    return output
  }
  if (output === undefined || typeof output === 'function' || typeof output === 'symbol') {
    return String(output)
  }
  try {
    if (output instanceof Error) {
      return `${output.name}: ${output.message}`
    }
    // The replacer the attribute seam applies: without it one BigInt field took the entire
    // return value to '[unserializable]'. This write goes through `span.setAttribute` directly,
    // so `serializeAttributes` never sees it.
    const serialized: unknown = JSON.stringify(output, attributeJsonReplacer)
    return typeof serialized === 'string' ? serialized : '[unserializable]'
  } catch {
    return '[unserializable]'
  }
}
