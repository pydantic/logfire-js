import type { Context } from '@opentelemetry/api'
import type { LogRecordProcessor, SdkLogRecord } from '@opentelemetry/sdk-logs'
import type { CollectionResult } from '@opentelemetry/sdk-metrics'
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { resourceFromAttributes } from '@opentelemetry/resources'
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'

import type { AuthorizationHeaders } from './logfireConfig'

/**
 * What one `configure()` call started. Tracers, loggers, meters and exporters outlive the call that
 * replaces them, so each of them asks its scope whether it may still act.
 */
export class RuntimeScope {
  private closed: boolean = false
  private lastHeaders: Record<string, string> | undefined
  private replaced: boolean = false

  /** Whether telemetry recorded now still belongs to this configuration. */
  get acceptsTelemetry(): boolean {
    return !this.closed
  }

  get isReplaced(): boolean {
    return this.replaced
  }

  /** Stops accepting telemetry. What was accepted before can still be sent. */
  close(): void {
    this.closed = true
  }

  /** Closes the scope for a new configuration. */
  replace(): void {
    this.closed = true
    this.replaced = true
  }

  /**
   * A token provider answers for the application's current configuration. After a replacement, what is left is
   * sent with the last headers it gave before that.
   */
  bindHeaders(headers: AuthorizationHeaders): AuthorizationHeaders {
    if (typeof headers !== 'function') {
      return headers
    }
    return async () => {
      if (!this.replaced) {
        const resolved = await headers()
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- it can be replaced while the provider runs.
        if (!this.replaced) {
          this.lastHeaders = resolved
          return resolved
        }
      }
      if (this.lastHeaders === undefined) {
        throw new Error('configure() was called again before the token function returned a token for the previous configuration')
      }
      return this.lastHeaders
    }
  }
}

/** The scope that used each processor last. The application can pass one processor to several configurations. */
const processorOwners = new WeakMap<SpanProcessor, RuntimeScope>()

// The Fleet client finds exporters by walking the enumerable properties of a processor, so `wrapped` must stay one.
export class ScopedSpanProcessor implements SpanProcessor {
  private readonly scope: RuntimeScope
  /** Present only when the wrapped processor has it, because OpenTelemetry looks for the method. */
  readonly onEnding?: (span: Span) => void
  readonly wrapped: SpanProcessor

  constructor(wrapped: SpanProcessor, scope: RuntimeScope) {
    this.scope = scope
    this.wrapped = wrapped
    if (wrapped.onEnding !== undefined) {
      this.onEnding = (span) => {
        if (scope.acceptsTelemetry) {
          wrapped.onEnding?.(span)
        }
      }
    }
  }

  async forceFlush(): Promise<void> {
    await this.wrapped.forceFlush()
  }

  onEnd(span: ReadableSpan): void {
    if (this.scope.acceptsTelemetry) {
      this.wrapped.onEnd(span)
    }
  }

  onStart(span: Span, parentContext: Context): void {
    if (this.scope.acceptsTelemetry) {
      this.wrapped.onStart(span, parentContext)
    }
  }

  /** Called after a successful start only: until then, the configuration that used the processor before shuts it down. */
  claim(): void {
    processorOwners.set(this.wrapped, this.scope)
  }

  async shutdown(): Promise<void> {
    const owner = processorOwners.get(this.wrapped)
    if (owner === undefined || owner === this.scope) {
      await this.wrapped.shutdown()
    }
  }
}

export class ScopedLogRecordProcessor implements LogRecordProcessor {
  private readonly scope: RuntimeScope
  private readonly wrapped: LogRecordProcessor

  constructor(wrapped: LogRecordProcessor, scope: RuntimeScope) {
    this.scope = scope
    this.wrapped = wrapped
  }

  async forceFlush(): Promise<void> {
    await this.wrapped.forceFlush()
  }

  onEmit(logRecord: SdkLogRecord, context?: Context): void {
    if (this.scope.acceptsTelemetry) {
      this.wrapped.onEmit(logRecord, context)
    }
  }

  async shutdown(): Promise<void> {
    await this.wrapped.shutdown()
  }
}

/**
 * Instruments keep adding to their totals after a replacement, so the reader, not the instrument, ends
 * the reporting: it collects once more, for what was measured until then.
 */
export class ScopedMetricReader extends PeriodicExportingMetricReader {
  private readonly scope: RuntimeScope
  private hasCollectedLast: boolean = false

  constructor(options: ConstructorParameters<typeof PeriodicExportingMetricReader>[0], scope: RuntimeScope) {
    super(options)
    this.scope = scope
  }

  override async collect(options?: Parameters<PeriodicExportingMetricReader['collect']>[0]): Promise<CollectionResult> {
    if (this.scope.isReplaced) {
      if (this.hasCollectedLast) {
        return { errors: [], resourceMetrics: { resource: resourceFromAttributes({}), scopeMetrics: [] } }
      }
      this.hasCollectedLast = true
    }
    return super.collect(options)
  }
}
