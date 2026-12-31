import { diag } from '@opentelemetry/api'
import type { ExportResult } from '@opentelemetry/core'
import { ExportResultCode } from '@opentelemetry/core'

export type ResolveHeaders = () => Promise<Record<string, string>>

interface OtlpExporter<Batch> {
  export(batch: Batch, callback: (result: ExportResult) => void): void
  shutdown(): Promise<void>
}

/**
 * Resolves the headers once for each batch, so that a retry sends the headers of its first attempt.
 * An OTLP exporter calls its header function for each attempt and does not say which batch it is for,
 * so each batch has an exporter of its own.
 */
export class PerBatchExporter<Batch, Exporter extends OtlpExporter<Batch>> implements OtlpExporter<Batch> {
  /** Sends nothing. It reports an invalid configuration when the SDK starts. */
  protected readonly template: Exporter
  private readonly createExporter: (headers: ResolveHeaders) => Exporter
  private readonly limit: number
  private readonly live = new Set<Promise<void>>()
  private readonly resolveHeaders: (batch?: Batch) => Promise<Record<string, string>>
  private closed = false

  constructor(
    createExporter: (headers: ResolveHeaders) => Exporter,
    resolveHeaders: (batch?: Batch) => Promise<Record<string, string>>,
    concurrencyLimit: number
  ) {
    this.createExporter = createExporter
    this.resolveHeaders = resolveHeaders
    this.limit = concurrencyLimit
    this.template = createExporter(async () => resolveHeaders())
  }

  get pendingExports(): number {
    return this.live.size
  }

  export(batch: Batch, callback: (result: ExportResult) => void): void {
    if (this.closed || this.live.size >= this.limit) {
      const reason = this.closed ? 'exporter is closed' : 'concurrency limit reached'
      callback({ code: ExportResultCode.FAILED, error: new Error(`logfire-browser: ${reason}`) })
      return
    }
    let resolved: Record<string, string> | undefined
    // Only a result is kept. A lookup that failed, such as a token request without a network, runs
    // again for a retry.
    const headers = async () => (resolved ??= await this.resolveHeaders(batch))
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    this.live.add(done)
    const settle = (result: ExportResult) => {
      if (this.live.delete(done)) {
        finish()
        callback(result)
      }
    }
    try {
      const exporter = this.createExporter(headers)
      exporter.export(batch, (result) => {
        exporter.shutdown().catch((error: unknown) => {
          diag.warn('logfire-browser: exporter cleanup failed', error)
        })
        settle(result)
      })
    } catch (error) {
      settle({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error(String(error)) })
    }
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.live)
  }

  async shutdown(): Promise<void> {
    this.closed = true
    await this.forceFlush()
    await this.template.shutdown()
  }
}
