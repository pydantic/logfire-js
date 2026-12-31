import type { Context } from '@opentelemetry/api'
import { context } from '@opentelemetry/api'
import type { ExporterConfig, ParentRatioSamplingConfig, ResolvedTraceConfig, TraceConfig, Trigger } from './types.js'
import { isSpanProcessorConfig } from './types.js'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import type { ReadableSpan, Sampler, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { AlwaysOnSampler, RandomIdGenerator } from '@opentelemetry/sdk-trace-base'

import { OTLPExporter } from './exporter.js'
import { createResource } from './resource.js'
import { multiTailSampler, isHeadSampled, isRootErrorSpan, createSampler } from './sampling.js'
import { BatchTraceSpanProcessor } from './spanprocessor.js'

const configSymbol = Symbol('Otel Workers Tracing Configuration')

export type Initialiser = (env: Record<string, unknown>, trigger: Trigger) => ResolvedTraceConfig

export function setConfig(config: ResolvedTraceConfig, ctx: Context = context.active()): Context {
  return ctx.setValue(configSymbol, config)
}

export function getActiveConfig(): ResolvedTraceConfig | undefined {
  return context.active().getValue(configSymbol) as ResolvedTraceConfig | undefined
}

/**
 * Prefers the config carried by `ctx`, so a context captured in one request keeps that request's
 * config, and falls back to the active one for contexts built without it (e.g. from ROOT_CONTEXT).
 */
export function getConfig(ctx: Context): ResolvedTraceConfig | undefined {
  return (ctx.getValue(configSymbol) as ResolvedTraceConfig | undefined) ?? getActiveConfig()
}

function isSpanExporter(exporterConfig: ExporterConfig): exporterConfig is SpanExporter {
  return typeof (exporterConfig as SpanExporter).export === 'function'
}

function isSampler(sampler: Sampler | ParentRatioSamplingConfig): sampler is Sampler {
  return typeof (sampler as Sampler).shouldSample === 'function'
}

export function parseConfig(supplied: TraceConfig): ResolvedTraceConfig {
  if (isSpanProcessorConfig(supplied)) {
    return resolveConfig(supplied, Array.isArray(supplied.spanProcessors) ? supplied.spanProcessors : [supplied.spanProcessors])
  }
  const exporter = isSpanExporter(supplied.exporter) ? supplied.exporter : new OTLPExporter(supplied.exporter)
  // Additional processors come first: they may edit a span before it is exported.
  return resolveConfig(supplied, [...(supplied.additionalSpanProcessors ?? []), new BatchTraceSpanProcessor(exporter)])
}

// Reads each option from the supplied object: a copy would lose options that a class defines as methods or
// getters, and writing to it would leak into other requests that reuse the object.
function resolveConfig(supplied: TraceConfig, spanProcessors: SpanProcessor[]): ResolvedTraceConfig {
  const headSampleConf = supplied.sampling?.headSampler
  const headSampler = headSampleConf ? (isSampler(headSampleConf) ? headSampleConf : createSampler(headSampleConf)) : new AlwaysOnSampler()
  if (spanProcessors.length === 0) {
    console.log(
      'Warning! You must either specify an exporter or your own SpanProcessor(s)/Exporter combination in the open-telemetry configuration.'
    )
  }
  return {
    fetch: {
      includeTraceContext: supplied.fetch?.includeTraceContext ?? true,
      captureHeaders: supplied.fetch?.captureHeaders ?? {},
    },
    handlers: {
      email: {
        captureHeaders: supplied.handlers?.email?.captureHeaders ?? false,
      },
      fetch: {
        acceptTraceContext: supplied.handlers?.fetch?.acceptTraceContext ?? true,
        captureHeaders: supplied.handlers?.fetch?.captureHeaders ?? {},
      },
    },
    postProcessor: supplied.postProcessor?.bind(supplied) ?? ((spans: ReadableSpan[]) => spans),
    sampling: {
      headSampler,
      tailSampler: supplied.sampling?.tailSampler ?? multiTailSampler([isHeadSampled, isRootErrorSpan]),
    },
    service: supplied.service,
    spanProcessors,
    resource: createResource(supplied.service, supplied.environment),
    propagator: supplied.propagator ?? new W3CTraceContextPropagator(),
    instrumentation: {
      instrumentGlobalCache: supplied.instrumentation?.instrumentGlobalCache ?? true,
      instrumentGlobalFetch: supplied.instrumentation?.instrumentGlobalFetch ?? true,
    },
    scope: supplied.scope ?? { name: 'cf-worker' },
    idGenerator: supplied.idGenerator ?? new RandomIdGenerator(),
    ...(supplied.environment !== undefined ? { environment: supplied.environment } : {}),
  }
}
