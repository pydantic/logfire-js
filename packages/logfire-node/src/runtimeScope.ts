import { createNoopMeter } from '@opentelemetry/api'
import type { Context, Meter, MeterProvider } from '@opentelemetry/api'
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
  private credentialsFixed: boolean = false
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

  /** From now on, what is left is sent with the last credentials the token provider gave. */
  fixCredentials(): void {
    this.credentialsFixed = true
  }

  /** Closes the scope for a new configuration. */
  replace(): void {
    this.closed = true
    this.credentialsFixed = true
    this.replaced = true
  }

  /**
   * A token provider answers for the account that the application uses now, which can be another one as soon as
   * this configuration is replaced or shut down. What is left then goes out with the last headers it gave before.
   */
  bindHeaders(headers: AuthorizationHeaders): AuthorizationHeaders {
    if (typeof headers !== 'function') {
      return headers
    }
    return async () => {
      if (!this.credentialsFixed) {
        const resolved = await headers()
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- it can change while the provider runs.
        if (!this.credentialsFixed) {
          this.lastHeaders = resolved
          return resolved
        }
      }
      if (this.lastHeaders === undefined) {
        throw new Error('the configuration ended before its token function returned a token, so the data left is dropped')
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

type SyncInstrument = Partial<Record<'add' | 'record', (...args: unknown[]) => void>>
const SYNC_INSTRUMENT_FACTORIES = ['createCounter', 'createGauge', 'createHistogram', 'createUpDownCounter'] as const

/**
 * Makes the instruments that the application creates from `provider` stop with the scope. The last collection
 * reads their totals only after it has waited for the observable ones, so later measurements would be in it.
 * Changes the provider in place, because applications also use the SDK methods of the registered one.
 */
export function scopeMeterProvider(provider: MeterProvider, scope: RuntimeScope): void {
  // Every provider that has shut down returns this one, and the whole process shares it.
  const scoped = new WeakSet<Meter>([createNoopMeter()])
  const getMeter = provider.getMeter.bind(provider)
  provider.getMeter = (...args) => {
    const meter = getMeter(...args)
    // The provider returns the same meter for the same name.
    if (!scoped.has(meter)) {
      scoped.add(meter)
      scopeInstruments(meter as unknown as Record<string, (...args: unknown[]) => SyncInstrument>, scope)
    }
    return meter
  }
}

function scopeInstruments(meter: Record<string, (...args: unknown[]) => SyncInstrument>, scope: RuntimeScope): void {
  for (const factory of SYNC_INSTRUMENT_FACTORIES) {
    const create = meter[factory]?.bind(meter)
    if (create === undefined) {
      continue
    }
    meter[factory] = (...args) => {
      const instrument = create(...args)
      for (const method of ['add', 'record'] as const) {
        const measure = instrument[method]?.bind(instrument)
        if (measure !== undefined) {
          instrument[method] = (...measurement) => {
            if (scope.acceptsTelemetry) {
              measure(...measurement)
            }
          }
        }
      }
      return instrument
    }
  }
}

/** Collects once more after a replacement, for what was measured until then. */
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
