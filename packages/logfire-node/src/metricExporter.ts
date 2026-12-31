import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto'
import type { PeriodicExportingMetricReader, PeriodicExportingMetricReaderOptions, PushMetricExporter } from '@opentelemetry/sdk-metrics'

import { logfireConfig } from './logfireConfig'
import { RuntimeScope, ScopedMetricReader } from './runtimeScope'
import { USER_AGENT } from './userAgent'
import { VoidMetricExporter } from './VoidMetricExporter'

export type PeriodicMetricReaderOptions = Omit<PeriodicExportingMetricReaderOptions, 'exporter'>

export function metricExporter(scope: RuntimeScope = new RuntimeScope()): PushMetricExporter {
  if (!logfireConfig.sendToLogfire) {
    return new VoidMetricExporter()
  }

  const token = logfireConfig.token
  if (!(typeof token === 'function' || (token !== undefined && token !== ''))) {
    throw new Error('Logfire token is required')
  }
  return new OTLPMetricExporter({
    headers: scope.bindHeaders(logfireConfig.authorizationHeaders),
    url: logfireConfig.metricExporterUrl,
    userAgent: USER_AGENT,
  })
}

export function periodicMetricReader(
  options?: PeriodicMetricReaderOptions,
  scope: RuntimeScope = new RuntimeScope()
): PeriodicExportingMetricReader {
  return new ScopedMetricReader({ exporter: metricExporter(scope), ...options }, scope)
}
