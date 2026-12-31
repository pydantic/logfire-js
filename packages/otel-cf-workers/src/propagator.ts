import type { Context, TextMapGetter, TextMapPropagator, TextMapSetter } from '@opentelemetry/api'
import { diag } from '@opentelemetry/api'

import { getActiveConfig, getConfig } from './config.js'

/**
 * The global propagator is registered once per isolate, but each request may resolve a
 * different config. Delegating keeps `propagation.inject/extract` on the request's propagator.
 * Errors are logged and not thrown, as in the propagators of the other OpenTelemetry SDKs.
 */
export class ActiveConfigPropagator implements TextMapPropagator {
  private readonly fallback: TextMapPropagator

  constructor(fallback: TextMapPropagator) {
    this.fallback = fallback
  }

  private propagatorFor(context: Context): TextMapPropagator {
    return getConfig(context)?.propagator ?? this.fallback
  }

  inject(context: Context, carrier: unknown, setter: TextMapSetter): void {
    try {
      this.propagatorFor(context).inject(context, carrier, setter)
    } catch (error) {
      diag.warn('Failed to inject the trace context', error)
    }
  }

  extract(context: Context, carrier: unknown, getter: TextMapGetter): Context {
    try {
      return this.propagatorFor(context).extract(context, carrier, getter)
    } catch (error) {
      diag.warn('Failed to extract the trace context', error)
      return context
    }
  }

  fields(): string[] {
    return (getActiveConfig()?.propagator ?? this.fallback).fields()
  }
}
