import type { Attributes } from '@opentelemetry/api'
import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import { OTLPExporterError } from '@opentelemetry/otlp-exporter-base'
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base'
import { Buffer } from 'node:buffer'
import { unwrap } from './wrap.js'

export interface OTLPExporterConfig {
  url: string
  headers?: Record<string, string>
  /**
   * Product identifier prepended to the exporter's default User-Agent,
   * following the OTLP recommendation that distributions retain the default
   * exporter identifier.
   */
  userAgent?: string
}

// The body is built in memory several times over, in an isolate limited to 128 MB.
const MAX_REQUEST_SPANS = 512
const MAX_REQUEST_SIZE = 4_000_000
const SPAN_OVERHEAD = 500

function valueSize(value: unknown): number {
  if (typeof value === 'string') {
    return Buffer.byteLength(value)
  }
  return Array.isArray(value) ? value.reduce<number>((size, item) => size + valueSize(item), 0) : 8
}

function attributesSize(attributes: Attributes | undefined): number {
  return Object.entries(attributes ?? {}).reduce((size, [key, value]) => size + key.length + valueSize(value), 0)
}

/** Rough size of a span in the request, in bytes. */
function spanSize(span: ReadableSpan): number {
  let size = SPAN_OVERHEAD + span.name.length + attributesSize(span.attributes)
  for (const event of span.events) {
    size += event.name.length + attributesSize(event.attributes)
  }
  for (const link of span.links) {
    size += attributesSize(link.attributes)
  }
  return size
}

function splitIntoRequests(spans: ReadableSpan[]): ReadableSpan[][] {
  let current: ReadableSpan[] = []
  let currentSize = 0
  const requests = [current]
  for (const span of spans) {
    const size = spanSize(span)
    if (current.length > 0 && (current.length === MAX_REQUEST_SPANS || currentSize + size > MAX_REQUEST_SIZE)) {
      current = []
      currentSize = 0
      requests.push(current)
    }
    current.push(span)
    currentSize += size
  }
  return requests
}

export const OTLP_EXPORTER_USER_AGENT: string = `otel-cf-workers/${PACKAGE_VERSION}`

const defaultHeaders: Record<string, string> = {
  accept: 'application/json',
  'content-type': 'application/json',
}

export class OTLPExporter implements SpanExporter {
  private readonly headers: Record<string, string>
  private readonly url: string
  constructor(config: OTLPExporterConfig) {
    this.url = config.url
    const headers: Record<string, string> = {}
    let headerUserAgent: string | undefined
    for (const [key, value] of Object.entries(config.headers ?? {})) {
      if (key.toLowerCase() === 'user-agent') {
        headerUserAgent = value
      } else {
        headers[key] = value
      }
    }
    const prefix = config.userAgent ?? headerUserAgent
    this.headers = {
      ...defaultHeaders,
      ...headers,
      'user-agent': prefix === undefined ? OTLP_EXPORTER_USER_AGENT : `${prefix} ${OTLP_EXPORTER_USER_AGENT}`,
    }
  }

  /** Equal for exporters whose spans can share a request. */
  destination(): string {
    return JSON.stringify([this.url, this.headers])
  }

  export(items: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.exportItems(items)
      .then(() => {
        resultCallback({ code: ExportResultCode.SUCCESS })
      })
      .catch((error) => {
        resultCallback({ code: ExportResultCode.FAILED, error: toError(error) })
      })
  }

  private async exportItems(items: ReadableSpan[]): Promise<void> {
    const errors: unknown[] = []
    for (const request of splitIntoRequests(items)) {
      try {
        // One request at a time, so that only one body is in memory.
        // eslint-disable-next-line no-await-in-loop
        await this.exportRequest(request)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) {
      throw errors[0]
    }
  }

  private async exportRequest(items: ReadableSpan[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      try {
        this.send(items, resolve, reject)
      } catch (error) {
        reject(toError(error))
      }
    })
  }

  send(items: ReadableSpan[], onSuccess: () => void, onError: (error: OTLPExporterError) => void): void {
    const decoder = new TextDecoder()
    const exportMessage = JsonTraceSerializer.serializeRequest(items)

    const body = decoder.decode(exportMessage)
    const params: RequestInit = {
      method: 'POST',
      headers: this.headers,
      body,
      // The endpoint is configured explicitly, so a redirect is a configuration mistake that should be visible.
      redirect: 'manual',
    }

    unwrap(fetch)(this.url, params)
      .then((response) => {
        if (response.ok) {
          onSuccess()
        } else if (response.status >= 300 && response.status < 400) {
          onError(
            new OTLPExporterError(
              `Exporter received a redirect (statusCode: ${String(response.status)}), which is not followed. Configure the final URL of the endpoint.`
            )
          )
        } else {
          onError(new OTLPExporterError(`Exporter received a statusCode: ${String(response.status)}`))
        }
      })
      .catch((error) => {
        const err = toError(error)
        onError(new OTLPExporterError(`Exception during export: ${err.message}`, undefined, err.stack))
      })
  }

  async shutdown(): Promise<void> {
    return Promise.resolve()
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
