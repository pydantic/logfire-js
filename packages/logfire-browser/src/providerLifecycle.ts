import type { Context, ContextManager, Span, SpanOptions, Tracer, TracerOptions, TracerProvider } from '@opentelemetry/api'
import { context, INVALID_SPAN_CONTEXT, propagation, trace } from '@opentelemetry/api'
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core'
import { StackContextManager } from '@opentelemetry/sdk-trace-web'
import { markSdkInternalError } from 'logfire'

import { resetPageOwnerForTests } from './telemetryOwner'

export const ACTIVE_CONFIGURATION_ERROR = 'logfire-browser: a configuration is already active; await its cleanup before configuring again'
export const FAILED_CLEANUP_ERROR = 'logfire-browser: the previous cleanup failed; reload the page before configuring again'
export const FAILED_CONTEXT_ROLLBACK_ERROR =
  'logfire-browser: context manager initialization failed and could not be rolled back; reload the page before configuring again'

const EXTERNAL_CONTEXT_CONFLICT_ERROR =
  'logfire-browser: an OpenTelemetry context manager is already registered; omit contextManager to use the application-owned manager'
const CHANGED_CONTEXT_MANAGER_ERROR = 'logfire-browser: contextManager cannot change after Logfire context initialization'

export type ProviderGenerationToken = symbol

type LifecycleTracerProvider = TracerProvider & { forceFlush?: () => Promise<void> }

type GenerationState =
  | { status: 'idle' }
  | { flush: () => Promise<void>; status: 'active'; provider: LifecycleTracerProvider; token: ProviderGenerationToken }
  | { flush: () => Promise<void>; status: 'cleaning'; provider: LifecycleTracerProvider; token: ProviderGenerationToken }
  | { error: Error; status: 'failed'; token?: ProviderGenerationToken | undefined }

type TraceOwnership = { status: 'external' | 'logfire' | 'uninitialized' }
type ContextOwnership =
  | { status: 'uninitialized' }
  | { contextManager: ContextManager; status: 'logfire' }
  | { status: 'external' }
  | { error: Error; status: 'failed' }
type PropagationOwnership = { status: 'external' | 'logfire' | 'uninitialized' }

class DelegatingTracerProvider implements TracerProvider {
  private readonly getCurrentProvider: () => TracerProvider | undefined

  constructor(getCurrentProvider: () => TracerProvider | undefined) {
    this.getCurrentProvider = getCurrentProvider
  }

  getTracer(name: string, version?: string, options?: TracerOptions): Tracer {
    return new DelegatingTracer(this.getCurrentProvider, name, version, options)
  }
}

const configuredSpans = new WeakSet<Span>()

/**
 * The span of a tracer with no configuration. Like the OpenTelemetry no-op tracer, it keeps the
 * parent, so the spans of an application's own provider stay in their trace. A parent from a
 * Logfire configuration that has ended is dropped, because the next configuration would otherwise
 * continue that trace.
 */
function inactiveSpan(options: SpanOptions | undefined, parentContext: Context): Span {
  const parent = options?.root === true ? undefined : trace.getSpan(parentContext)
  return trace.wrapSpanContext(parent === undefined || configuredSpans.has(parent) ? INVALID_SPAN_CONTEXT : parent.spanContext())
}

class DelegatingTracer implements Tracer {
  private readonly getCurrentProvider: () => TracerProvider | undefined
  private readonly name: string
  private readonly options: TracerOptions | undefined
  private readonly version: string | undefined

  constructor(getCurrentProvider: () => TracerProvider | undefined, name: string, version?: string, options?: TracerOptions) {
    this.getCurrentProvider = getCurrentProvider
    this.name = name
    this.version = version
    this.options = options
  }

  startSpan(name: string, options?: SpanOptions, parentContext?: Context): Span {
    const delegate = this.getDelegate()
    if (delegate === undefined) {
      return inactiveSpan(options, parentContext ?? context.active())
    }
    const span = delegate.startSpan(name, options, parentContext)
    configuredSpans.add(span)
    return span
  }

  startActiveSpan<F extends (span: Span) => unknown>(name: string, fn: F): ReturnType<F>
  startActiveSpan<F extends (span: Span) => unknown>(name: string, options: SpanOptions, fn: F): ReturnType<F>
  startActiveSpan<F extends (span: Span) => unknown>(name: string, options: SpanOptions, parentContext: Context, fn: F): ReturnType<F>
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    optionsOrCallback: SpanOptions | F,
    contextOrCallback?: Context | F,
    callback?: F
  ): ReturnType<F> {
    const activeCallback =
      typeof optionsOrCallback === 'function'
        ? optionsOrCallback
        : typeof contextOrCallback === 'function'
          ? contextOrCallback
          : (callback as F)
    const parentContext =
      typeof optionsOrCallback === 'function' || typeof contextOrCallback === 'function'
        ? context.active()
        : (contextOrCallback ?? context.active())
    const span = this.startSpan(name, typeof optionsOrCallback === 'function' ? {} : optionsOrCallback, parentContext)
    return context.with(trace.setSpan(parentContext, span), activeCallback as (span: Span) => ReturnType<F>, undefined, span)
  }

  private getDelegate(): Tracer | undefined {
    return this.getCurrentProvider()?.getTracer(this.name, this.version, this.options)
  }
}

class BrowserProviderLifecycle {
  private contextOwnership: ContextOwnership = { status: 'uninitialized' }
  private generation: GenerationState = { status: 'idle' }
  private propagationOwnership: PropagationOwnership = { status: 'uninitialized' }
  private traceOwnership: TraceOwnership = { status: 'uninitialized' }
  readonly stableProvider = new DelegatingTracerProvider(() => this.getCurrentProvider())

  assertAvailable(): void {
    if (this.contextOwnership.status === 'failed') {
      throw this.contextOwnership.error
    }
    if (this.generation.status === 'failed') {
      throw markSdkInternalError(new Error(FAILED_CLEANUP_ERROR, { cause: this.generation.error }))
    }
    if (this.generation.status !== 'idle') {
      throw markSdkInternalError(new Error(ACTIVE_CONFIGURATION_ERROR))
    }
  }

  initializeGlobals(requestedContextManager: ContextManager | undefined): void {
    this.assertAvailable()
    this.initializeContext(requestedContextManager)
    this.initializeTrace()
    this.initializePropagation()
  }

  activate(provider: LifecycleTracerProvider, flush: () => Promise<void> = async () => provider.forceFlush?.()): ProviderGenerationToken {
    this.assertAvailable()
    const token = Symbol('logfire-browser-provider-generation')
    this.generation = { flush, provider, status: 'active', token }
    return token
  }

  beginCleanup(token: ProviderGenerationToken): void {
    if (this.generation.status === 'active' && this.generation.token === token) {
      const { flush, provider } = this.generation
      this.generation = { flush, provider, status: 'cleaning', token }
    }
  }

  settleCleanup(token: ProviderGenerationToken, error?: Error): void {
    if (this.generation.status !== 'cleaning' || this.generation.token !== token) {
      return
    }
    this.generation = error === undefined ? { status: 'idle' } : { error, status: 'failed', token: this.generation.token }
  }

  rollbackActivation(token: ProviderGenerationToken, error?: Error): void {
    if (this.generation.status !== 'active' || this.generation.token !== token) {
      return
    }
    this.generation = error === undefined ? { status: 'idle' } : { error, status: 'failed', token }
  }

  resetForTests(): void {
    resetPageOwnerForTests()
    this.generation = { status: 'idle' }
    this.contextOwnership = { status: 'uninitialized' }
    this.traceOwnership = { status: 'uninitialized' }
    this.propagationOwnership = { status: 'uninitialized' }
    safelyDisable(() => {
      context.disable()
    })
    safelyDisable(() => {
      propagation.disable()
    })
    safelyDisable(() => {
      trace.disable()
    })
  }

  getStateForTests(): GenerationState {
    return this.generation
  }

  async forceFlush(): Promise<void> {
    if (this.generation.status === 'active' || this.generation.status === 'cleaning') {
      await this.generation.flush()
    }
  }

  private getCurrentProvider(): LifecycleTracerProvider | undefined {
    return this.generation.status === 'active' ? this.generation.provider : undefined
  }

  private initializeContext(requestedContextManager: ContextManager | undefined): void {
    if (this.contextOwnership.status === 'failed') {
      throw this.contextOwnership.error
    }
    if (this.contextOwnership.status === 'logfire') {
      if (requestedContextManager !== undefined && requestedContextManager !== this.contextOwnership.contextManager) {
        throw markSdkInternalError(new Error(CHANGED_CONTEXT_MANAGER_ERROR))
      }
      return
    }
    if (this.contextOwnership.status === 'external') {
      if (requestedContextManager !== undefined) {
        throw markSdkInternalError(new Error(EXTERNAL_CONTEXT_CONFLICT_ERROR))
      }
      return
    }

    const contextManager = requestedContextManager ?? new StackContextManager()
    if (!context.setGlobalContextManager(contextManager)) {
      this.contextOwnership = { status: 'external' }
      if (requestedContextManager !== undefined) {
        throw markSdkInternalError(new Error(EXTERNAL_CONTEXT_CONFLICT_ERROR))
      }
      return
    }

    try {
      contextManager.enable()
      this.contextOwnership = { contextManager, status: 'logfire' }
    } catch (enableError) {
      try {
        context.disable()
        this.contextOwnership = { status: 'uninitialized' }
      } catch (rollbackError) {
        const error = markSdkInternalError(
          new Error(FAILED_CONTEXT_ROLLBACK_ERROR, {
            cause: { enableError, rollbackError },
          })
        )
        this.contextOwnership = { error, status: 'failed' }
        throw error
      }
      throw enableError
    }
  }

  private initializeTrace(): void {
    if (this.traceOwnership.status !== 'uninitialized') {
      return
    }
    this.traceOwnership = { status: trace.setGlobalTracerProvider(this.stableProvider) ? 'logfire' : 'external' }
  }

  private initializePropagation(): void {
    if (this.propagationOwnership.status !== 'uninitialized') {
      return
    }
    const propagator = new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    })
    this.propagationOwnership = { status: propagation.setGlobalPropagator(propagator) ? 'logfire' : 'external' }
  }
}

function safelyDisable(disable: () => void): void {
  try {
    disable()
  } catch {
    // Isolated tests may intentionally install a manager whose disable throws.
  }
}

const providerLifecycle = new BrowserProviderLifecycle()

export function assertProviderLifecycleAvailable(): void {
  providerLifecycle.assertAvailable()
}

export function initializeProviderLifecycleGlobals(contextManager?: ContextManager): void {
  providerLifecycle.initializeGlobals(contextManager)
}

/**
 * `flush` runs for the public `forceFlush()`. It defaults to the provider's own flush.
 */
export function activateProviderGeneration(provider: LifecycleTracerProvider, flush?: () => Promise<void>): ProviderGenerationToken {
  return providerLifecycle.activate(provider, flush)
}

export function beginProviderCleanup(token: ProviderGenerationToken): void {
  providerLifecycle.beginCleanup(token)
}

/**
 * The provider that the instrumentations and features of one configuration use. Some of them keep
 * a timer that their own shutdown does not cancel, so nothing starts a span after `close()`.
 */
export function createProviderGate(provider: TracerProvider): { close: () => void; provider: TracerProvider } {
  let open = true
  return {
    close: () => {
      open = false
    },
    provider: new DelegatingTracerProvider(() => (open ? provider : undefined)),
  }
}

export function settleProviderCleanup(token: ProviderGenerationToken, error?: Error): void {
  providerLifecycle.settleCleanup(token, error)
}

export function rollbackProviderGeneration(token: ProviderGenerationToken, error?: Error): void {
  providerLifecycle.rollbackActivation(token, error)
}

export async function forceFlushActiveProvider(): Promise<void> {
  await providerLifecycle.forceFlush()
}

export function getStableBrowserTracer(scope: string, version?: string, options?: TracerOptions): Tracer {
  return providerLifecycle.stableProvider.getTracer(scope, version, options)
}

/** For spans on a scope that `logfire` chooses. The global provider can belong to the application. */
export function getStableBrowserTracerProvider(): TracerProvider {
  return providerLifecycle.stableProvider
}

export function resetProviderLifecycleForTests(): void {
  providerLifecycle.resetForTests()
}

export function getProviderLifecycleStateForTests(): GenerationState {
  return providerLifecycle.getStateForTests()
}
