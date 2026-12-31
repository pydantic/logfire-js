import type { Attributes, Context, Span, SpanOptions, Tracer } from '@opentelemetry/api'
import { INVALID_SPAN_CONTEXT, SpanKind, TraceFlags, context as api_context, trace } from '@opentelemetry/api'
import { isTracingSuppressed, sanitizeAttributes, suppressTracing } from '@opentelemetry/core'
import type { ReadableSpan, Sampler, SamplingResult, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { SamplingDecision } from '@opentelemetry/sdk-trace-base'

import { getConfig, setConfig } from './config.js'
import { reportFailure } from './failure.js'
import { SpanImpl } from './span.js'
import type { ResolvedTraceConfig } from './types.js'

let withNextSpanAttributes: Attributes
let warnedMissingConfig = false

function callProcessors(spanProcessors: SpanProcessor[], call: (processor: SpanProcessor) => void): void {
  for (const processor of spanProcessors) {
    try {
      call(processor)
    } catch (error) {
      reportFailure('a span processor failed', error)
    }
  }
}

/**
 * Exporting must not create spans: a traced export request would itself be exported, without end. The processors also
 * see the config that the span started with, because a span can end while the config of another request is active.
 */
function endSpan(config: ResolvedTraceConfig, span: ReadableSpan): void {
  api_context.with(suppressTracing(setConfig(config)), () => {
    callProcessors(config.spanProcessors, (processor) => {
      processor.onEnd(span)
    })
  })
}

function sample(sampler: Sampler, ...args: Parameters<Sampler['shouldSample']>): SamplingResult {
  try {
    return sampler.shouldSample(...args)
  } catch (error) {
    reportFailure('the head sampler failed, so the span is not sampled', error)
    return { decision: SamplingDecision.NOT_RECORD }
  }
}

export class WorkerTracer implements Tracer {
  startSpan(name: string, options: SpanOptions = {}, context: Context = api_context.active()): Span {
    if (isTracingSuppressed(context)) {
      return trace.wrapSpanContext(INVALID_SPAN_CONTEXT)
    }
    const config = getConfig(context)
    if (!config) {
      // Code that is not wrapped by `instrument` or `instrumentDO`, such as a Durable Object class
      // exported as is, has no config to export with. Telemetry must not take the application down.
      if (!warnedMissingConfig) {
        warnedMissingConfig = true
        console.warn(
          'Logfire: a span was dropped because it started outside an instrumented handler. Wrap the Worker handler with instrument() and each Durable Object class with instrumentDO().'
        )
      }
      return trace.wrapSpanContext(INVALID_SPAN_CONTEXT)
    }
    const { spanProcessors, resource, scope, idGenerator } = config

    if (options.root === true) {
      context = trace.deleteSpan(context)
    }
    const parentSpan = trace.getSpan(context)
    const parentSpanContext = parentSpan?.spanContext()
    const hasParentContext = parentSpanContext !== undefined && trace.isSpanContextValid(parentSpanContext)

    const traceId = hasParentContext ? parentSpanContext.traceId : idGenerator.generateTraceId()
    const spanKind = options.kind ?? SpanKind.INTERNAL
    const sanitisedAttrs = sanitizeAttributes(options.attributes)

    const samplingDecision = sample(config.sampling.headSampler, context, traceId, name, spanKind, sanitisedAttrs, [])
    const { decision, traceState, attributes: attrs } = samplingDecision

    const attributes = { ...sanitisedAttrs, ...attrs, ...withNextSpanAttributes }
    withNextSpanAttributes = {}

    const spanId = idGenerator.generateSpanId()
    const parentSpanId = hasParentContext ? parentSpanContext.spanId : undefined
    const traceFlags = decision === SamplingDecision.RECORD_AND_SAMPLED ? TraceFlags.SAMPLED : TraceFlags.NONE
    const spanContext = { traceId, spanId, traceFlags, ...(traceState !== undefined ? { traceState } : {}) }

    const span = new SpanImpl({
      attributes,
      name,
      onEnd: (span) => {
        endSpan(config, span as unknown as ReadableSpan)
      },
      resource,
      scope,
      spanContext,
      spanKind,
      ...(parentSpanContext !== undefined ? { parentSpanContext } : {}),
      ...(parentSpanId !== undefined ? { parentSpanId } : {}),
      ...(options.startTime !== undefined ? { startTime: options.startTime } : {}),
    })
    callProcessors(spanProcessors, (processor) => {
      processor.onStart(span, context)
    })
    return span
  }

  startActiveSpan<F extends (span: Span) => ReturnType<F>>(name: string, fn: F): ReturnType<F>
  startActiveSpan<F extends (span: Span) => ReturnType<F>>(name: string, options: SpanOptions, fn: F): ReturnType<F>
  startActiveSpan<F extends (span: Span) => ReturnType<F>>(name: string, options: SpanOptions, context: Context, fn: F): ReturnType<F>
  startActiveSpan<F extends (span: Span) => ReturnType<F>>(name: string, ...args: unknown[]): ReturnType<F> {
    const options = args.length > 1 ? (args[0] as SpanOptions) : {}
    const parentContext = args.length > 2 ? (args[1] as Context) : api_context.active()
    const fn = args[args.length - 1] as F

    const span = this.startSpan(name, options, parentContext)
    const contextWithSpanSet = trace.setSpan(parentContext, span)

    return api_context.with(contextWithSpanSet, fn, undefined, span)
  }
}

export function withNextSpan(attrs: Attributes): void {
  withNextSpanAttributes = { ...withNextSpanAttributes, ...attrs }
}
