import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base'
import { scrubSpanForExport } from 'logfire'

import { splitSpans } from '../../../shared/spanBatches'
import type { IExportTraceServiceRequest, IKeyValue } from './OtlpTransformerTypes'

// The message is built in memory several times over, in an isolate limited to 128 MB.
const MAX_MESSAGE_SPANS = 512
const MAX_MESSAGE_SIZE = 1_000_000

export class TailWorkerExporter implements SpanExporter {
  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    for (const batch of splitSpans(spans, MAX_MESSAGE_SPANS, MAX_MESSAGE_SIZE)) {
      this.sendSpans(batch)
    }
    resultCallback({ code: ExportResultCode.SUCCESS })
  }

  async shutdown(): Promise<void> {
    this.sendSpans([])
    return Promise.resolve()
  }

  private cleanNullValues(message: IExportTraceServiceRequest) {
    if (!message.resourceSpans) {
      return message
    }
    for (const resourceSpan of message.resourceSpans) {
      removeEmptyAttributes(resourceSpan.resource)
      for (const scopeSpan of resourceSpan.scopeSpans) {
        if (scopeSpan.scope) {
          removeEmptyAttributes(scopeSpan.scope)
        }

        for (const span of scopeSpan.spans ?? []) {
          removeEmptyAttributes(span)
        }
      }
    }
    return message
  }

  private sendSpans(spans: ReadableSpan[]): void {
    // The tail worker forwards this output to Logfire as is, so it must leave this worker scrubbed.
    for (const span of spans) {
      scrubSpanForExport(span)
    }
    const bytes = JsonTraceSerializer.serializeRequest(spans)
    const jsonString = new TextDecoder().decode(bytes)
    const response = JSON.parse(jsonString) as IExportTraceServiceRequest

    const exportMessage = this.cleanNullValues(response)

    console.log(exportMessage)
  }
}

function removeEmptyAttributes(obj?: { attributes?: IKeyValue[] | undefined }) {
  if (obj?.attributes) {
    obj.attributes = obj.attributes.filter(nonEmptyAttribute)
  }
}

function nonEmptyAttribute(attribute: IKeyValue) {
  return Object.keys(attribute.value).length > 0
}
