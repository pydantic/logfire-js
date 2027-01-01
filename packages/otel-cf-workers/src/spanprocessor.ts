import type { Context, Span, SpanContext } from '@opentelemetry/api'
import { SpanStatusCode, trace } from '@opentelemetry/api'
import type { ReadableSpan, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'

import { spanSize } from '../../../shared/spanBatches.js'
import { BoundedItems } from './bounded.js'
import type { Action, State } from './vendor/ts-checked-fsm/StateMachine.js'
import { stateMachine } from './vendor/ts-checked-fsm/StateMachine.js'

import { getActiveConfig, getConfig } from './config.js'
import { EXPORT_DEADLINE_MS } from './deadline.js'
import type { ExportQueue } from './exportqueue.js'
import { exportQueueFor, HELD_SPAN_OVERHEAD, MAX_HELD_SIZE } from './exportqueue.js'
import { reportFailure } from './failure.js'
import type { TailSampleFn } from './sampling.js'
import type { PostProcessorFn, ResolvedTraceConfig } from './types.js'

type CompletedTrace = {
  traceId: string
  localRootSpan: ReadableSpan
  completedSpans: ReadableSpan[]
}

type InProgressTrace = {
  completedSpans: BoundedItems<ReadableSpan>
  /** Removes what is kept to find the trace of the children of a span. */
  forget: (span: ReadableSpan) => void
  inProgressSpanIds: Set<string>
} & Omit<CompletedTrace, 'completedSpans'>

type InitialState = State<'not_started'>
type InProgressTraceState = State<'in_progress', InProgressTrace>
type TraceCompleteState = State<'trace_complete', CompletedTrace>
type ExportingState = State<'exporting', { promise: Promise<ExportResult> }>
type DoneState = State<'done'>

type StartExportArguments = {
  exporter: SpanExporter
  tailSampler: TailSampleFn
  postProcessor: PostProcessorFn
  queue: ExportQueue
}

type StartSpanAction = Action<'startSpan', { forget: InProgressTrace['forget']; span: Span }>
type EndSpanAction = Action<'endSpan', { span: ReadableSpan }>
type StartExportAction = Action<'startExport', { args: StartExportArguments }>

let warnedDroppedSpans = false

function warnDroppedSpans(): void {
  if (!warnedDroppedSpans) {
    warnedDroppedSpans = true
    console.warn(
      `Logfire: spans were dropped because one trace had more than about ${String(MAX_HELD_SIZE / 1_000_000)} MB of finished spans. Its first span and spans with errors are kept before others.`
    )
  }
}

function newTrace(currentState: InitialState, { forget, span }: StartSpanAction): InProgressTraceState {
  const spanId = span.spanContext().spanId
  return {
    ...currentState,
    stateName: 'in_progress',
    traceId: span.spanContext().traceId,
    localRootSpan: span as unknown as ReadableSpan,
    completedSpans: new BoundedItems<ReadableSpan>(Infinity),
    forget,
    inProgressSpanIds: new Set([spanId]),
  } as const
}

function newSpan(currentState: InProgressTraceState, { span }: StartSpanAction): InProgressTraceState {
  const spanId = span.spanContext().spanId
  currentState.inProgressSpanIds.add(spanId)
  return { ...currentState }
}

function endSpan(currentState: InProgressTraceState, { span }: EndSpanAction): InProgressTraceState | TraceCompleteState {
  const { spanId } = span.spanContext()
  // The trace refers to its first span until the end, so dropping that one would not free any memory.
  const isLocalRoot = spanId === currentState.localRootSpan.spanContext().spanId
  const dropped = currentState.completedSpans.add(span, {
    important: isLocalRoot || span.status.code === SpanStatusCode.ERROR,
    maxSize: isLocalRoot ? Infinity : MAX_HELD_SIZE,
    size: spanSize(span) + HELD_SPAN_OVERHEAD,
  })
  if (dropped.length > 0) {
    warnDroppedSpans()
    dropped.forEach(currentState.forget)
  }
  currentState.inProgressSpanIds.delete(spanId)
  if (currentState.inProgressSpanIds.size === 0) {
    return {
      stateName: 'trace_complete',
      traceId: currentState.traceId,
      localRootSpan: currentState.localRootSpan,
      completedSpans: currentState.completedSpans.items(),
    } as const
  } else {
    return { ...currentState }
  }
}

function startExport(currentState: TraceCompleteState, { args }: StartExportAction): ExportingState | DoneState {
  const { exporter, tailSampler, postProcessor, queue } = args
  const { traceId, localRootSpan, completedSpans: spans } = currentState
  let shouldExport = false
  try {
    shouldExport = tailSampler({ traceId, localRootSpan, spans })
  } catch (error) {
    reportFailure('the tail sampler failed, so the trace is not exported', error)
  }
  if (shouldExport) {
    const promise = queue.add(exporter, spans, postProcessor)
    return { stateName: 'exporting', promise }
  } else {
    return { stateName: 'done' }
  }
}

const { nextState } = stateMachine()
  .state('not_started')
  .state<'in_progress', InProgressTraceState>('in_progress')
  .state<'trace_complete', TraceCompleteState>('trace_complete')
  .state<'exporting', ExportingState>('exporting')
  .state('done')
  .transition('not_started', 'in_progress')
  .transition('in_progress', 'in_progress')
  .transition('in_progress', 'trace_complete')
  .transition('trace_complete', 'exporting')
  .transition('trace_complete', 'done')
  .transition('exporting', 'done')
  .action<'startSpan', StartSpanAction>('startSpan')
  .action<'endSpan', EndSpanAction>('endSpan')
  .action<'startExport', StartExportAction>('startExport')
  .action('exportDone')
  .actionHandler('not_started', 'startSpan', newTrace)
  .actionHandler('in_progress', 'startSpan', newSpan)
  .actionHandler('in_progress', 'endSpan', endSpan)
  .actionHandler('trace_complete', 'startExport', startExport)
  .actionHandler('exporting', 'exportDone', (_c, _a) => {
    return { stateName: 'done' } as const
  })
  .done()

type AnyTraceState = Parameters<typeof nextState>[0]

interface LocalTrace {
  // Recorded when a trace starts, so a trace that ends while another request's config is
  // active still uses its own tail sampler, post-processor and export queue.
  settings: Omit<StartExportArguments, 'exporter'>
  /** Traces of the same invocation by the ID of each of their spans, for finding the trace of a new span. */
  siblings: Map<string, LocalTrace>
  state: AnyTraceState
}

export class BatchTraceSpanProcessor implements SpanProcessor {
  // Both maps are weak because the runtime can stop an invocation before its spans end. A processor
  // that invocations share then releases those spans.
  private readonly tracesByConfig = new WeakMap<ResolvedTraceConfig, Map<string, LocalTrace>>()
  private readonly traceBySpan = new WeakMap<SpanContext, LocalTrace>()
  private readonly inprogressExports = new Map<Promise<ExportResult>, number>()
  private readonly exporter: SpanExporter

  constructor(exporter: SpanExporter) {
    this.exporter = exporter
  }

  private export(trace: LocalTrace) {
    trace.state = nextState(trace.state, { actionName: 'startExport', args: { exporter: this.exporter, ...trace.settings } })
    if (trace.state.stateName !== 'exporting') {
      return
    }
    const { promise } = trace.state
    this.forgetAbandonedExports()
    this.inprogressExports.set(promise, Date.now())
    const finish = () => {
      trace.state = nextState(trace.state, { actionName: 'exportDone' })
      this.inprogressExports.delete(promise)
    }
    promise.then(
      (result) => {
        if (result.code === ExportResultCode.FAILED) {
          console.log('Error sending spans to exporter:', result.error)
        }
        finish()
      },
      (error: unknown) => {
        console.log('Error sending spans to exporter:', error)
        finish()
      }
    )
  }

  // An export that an invocation started never settles once the runtime has stopped that invocation.
  private forgetAbandonedExports(): void {
    const now = Date.now()
    for (const [promise, startedAt] of this.inprogressExports) {
      // The map keeps the order in which the exports started.
      if (now - startedAt < EXPORT_DEADLINE_MS) {
        return
      }
      this.inprogressExports.delete(promise)
    }
  }

  private tracesOf(config: ResolvedTraceConfig): Map<string, LocalTrace> {
    let traces = this.tracesByConfig.get(config)
    if (traces === undefined) {
      traces = new Map()
      this.tracesByConfig.set(config, traces)
    }
    return traces
  }

  onStart(span: Span, parentContext: Context): void {
    const config = getConfig(parentContext)
    if (!config) {
      throw new Error('Config is undefined. This is a bug in the instrumentation logic')
    }
    // A parent from another invocation is not found here. The span starts a local trace of its own,
    // because only the invocation that runs it waits for its export.
    const siblings = this.tracesOf(config)
    const parentSpanId = trace.getSpan(parentContext)?.spanContext().spanId
    const localTrace: LocalTrace = (parentSpanId !== undefined ? siblings.get(parentSpanId) : undefined) ?? {
      settings: {
        postProcessor: config.postProcessor,
        queue: exportQueueFor(config),
        tailSampler: config.sampling.tailSampler,
      },
      siblings,
      state: { stateName: 'not_started' },
    }
    siblings.set(span.spanContext().spanId, localTrace)
    this.traceBySpan.set(span.spanContext(), localTrace)
    localTrace.state = nextState(localTrace.state, {
      actionName: 'startSpan',
      forget: (dropped) => {
        siblings.delete(dropped.spanContext().spanId)
      },
      span,
    })
  }

  // A processor that wraps this one can pass on a span with a copy of its context.
  private findBySpanId(span: ReadableSpan): LocalTrace | undefined {
    const config = getActiveConfig()
    return config && this.tracesByConfig.get(config)?.get(span.spanContext().spanId)
  }

  onEnd(span: ReadableSpan): void {
    const localTrace = this.traceBySpan.get(span.spanContext()) ?? this.findBySpanId(span)
    if (localTrace === undefined) {
      return
    }
    localTrace.state = nextState(localTrace.state, { actionName: 'endSpan', span })
    if (localTrace.state.stateName === 'trace_complete') {
      localTrace.state.completedSpans.forEach((completed) => {
        localTrace.siblings.delete(completed.spanContext().spanId)
      })
      this.export(localTrace)
    }
  }

  async forceFlush(): Promise<void> {
    this.forgetAbandonedExports()
    await Promise.allSettled(this.inprogressExports.keys())
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
