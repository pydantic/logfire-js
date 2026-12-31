import type { SpanOptions, Exception } from '@opentelemetry/api'
import { trace, SpanKind, context as api_context, SpanStatusCode } from '@opentelemetry/api'
import type { Initialiser } from '../config.js'
import { setConfig } from '../config.js'
import { exportSpans, getHandlerMember, handlerWithReceiver, proxyExecutionContext } from './common.js'
import { instrumentEnv } from './env.js'
import { wrap } from '../wrap.js'
import { ATTR_FAAS_COLDSTART, ATTR_FAAS_CRON, ATTR_FAAS_TIME, ATTR_FAAS_TRIGGER } from '../semconv.js'
import { versionAttributes } from './version.js'

type ScheduledHandler = ExportedHandlerScheduledHandler
export type ScheduledHandlerArgs = Parameters<ScheduledHandler>

const traceIdSymbol = Symbol('traceId')

let cold_start = true
export async function executeScheduledHandler(scheduledFn: ScheduledHandler, [controller, env, ctx]: ScheduledHandlerArgs): Promise<void> {
  const tracer = trace.getTracer('scheduledHandler')
  const attributes = {
    [ATTR_FAAS_TRIGGER]: 'timer',
    [ATTR_FAAS_COLDSTART]: cold_start,
    [ATTR_FAAS_CRON]: controller.cron,
    [ATTR_FAAS_TIME]: new Date(controller.scheduledTime).toISOString(),
  }
  cold_start = false
  Object.assign(attributes, versionAttributes(env))
  const options: SpanOptions = {
    attributes,
    kind: SpanKind.SERVER,
  }

  const promise = tracer.startActiveSpan(`scheduledHandler ${controller.cron}`, options, async (span) => {
    const traceId = span.spanContext().traceId
    api_context.active().setValue(traceIdSymbol, traceId)
    try {
      await scheduledFn(controller, env, ctx)
    } catch (error) {
      span.recordException(error as Exception)
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw error
    } finally {
      span.end()
    }
  })
  return promise
}

export function createScheduledHandler(scheduledFn: ScheduledHandler, initialiser: Initialiser): ScheduledHandler {
  const scheduledHandler: ProxyHandler<ScheduledHandler> = {
    get: getHandlerMember,
    async apply(target, thisArg, argArray: Parameters<ScheduledHandler>): Promise<void> {
      const [controller, orig_env, orig_ctx] = argArray
      const config = initialiser(orig_env as Record<string, unknown>, controller)
      const env = instrumentEnv(orig_env as Record<string, unknown>)
      const { ctx, tracker, waitUntil } = proxyExecutionContext(orig_ctx)
      const context = setConfig(config)

      try {
        const args: ScheduledHandlerArgs = [controller, env, ctx]
        await api_context.with(context, executeScheduledHandler, undefined, handlerWithReceiver(target, thisArg), args)
      } finally {
        waitUntil(exportSpans(config, tracker))
      }
    },
  }
  return wrap(scheduledFn, scheduledHandler)
}
