/* eslint-disable no-underscore-dangle -- The fix overrides private members of the upstream user interaction instrumentation. */
import type { Span } from '@opentelemetry/api'
import { context, diag, trace } from '@opentelemetry/api'

import type { Instrumentation } from '@opentelemetry/instrumentation'
import { UserInteractionInstrumentation } from '@opentelemetry/instrumentation-user-interaction'
import type { UserInteractionInstrumentationConfig } from '@opentelemetry/instrumentation-user-interaction'

export const USER_INTERACTION_INSTRUMENTATION = '@opentelemetry/instrumentation-user-interaction'

type CreateSpan = (element: unknown, eventName: string, parentSpan?: Span) => Span | undefined

type ListenerMethod = (
  this: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions
) => void
type ListenerPatch = (original: ListenerMethod) => ListenerMethod

interface UserInteractionInternals {
  _wrappedListeners?: WeakMap<object, unknown>
  _patchAddEventListener?: () => ListenerPatch
  _patchRemoveEventListener?: () => ListenerPatch
  _createSpan?: CreateSpan
  _isEnabled?: boolean
  _spansData?: WeakMap<Span, unknown>
  _updateInteractionName?: (url: string) => void
  _patchHistoryApi?: () => void
}

export function createUserInteractionInstrumentation(config?: UserInteractionInstrumentationConfig): Instrumentation | undefined {
  if (config?.enabled === false) {
    return undefined
  }
  // OpenTelemetry wraps add before remove. If only add succeeds, the application
  // cannot detach its listeners because the browser registered different callbacks.
  if (!isZoneAvailable() && typeof EventTarget !== 'undefined') {
    for (const method of ['addEventListener', 'removeEventListener']) {
      if (Object.getOwnPropertyDescriptor(EventTarget.prototype, method)?.configurable === false) {
        diag.warn(`logfire-browser: cannot wrap ${method}; skipping interaction tracing`)
        return undefined
      }
    }
  }

  // With enabled: true the base constructor patches EventTarget before the listener maps
  // exist. Defer enable() to registerInstrumentations so a failed patch cannot strand
  // every listener on a partially constructed instance.
  const instrumentation = new UserInteractionInstrumentation({ ...config, enabled: false })
  const internals = instrumentation as unknown as UserInteractionInternals
  separateListenerPhases(internals)
  const patchHistory = internals._patchHistoryApi
  if (typeof patchHistory === 'function') {
    internals._patchHistoryApi = () => {
      try {
        patchHistory.call(instrumentation)
      } catch (error) {
        // History only adds the navigation destination to an interaction.
        diag.warn('logfire-browser: could not instrument the History API', error)
      }
    }
  }
  return instrumentation
}

function separateListenerPhases(instrumentation: UserInteractionInternals): void {
  const { _patchAddEventListener, _patchRemoveEventListener, _wrappedListeners } = instrumentation
  if (!_patchAddEventListener || !_patchRemoveEventListener || !(_wrappedListeners instanceof WeakMap)) {
    return
  }
  // OpenTelemetry keys listeners by callback, event type and target, omitting capture.
  // Give capture its own registry but inherit the shared event-to-span map so both
  // phases of a click run in one span, including when a once listener removes itself.
  const capture = Object.create(instrumentation) as UserInteractionInternals
  capture._wrappedListeners = new WeakMap()
  function byPhase(patch: () => ListenerPatch): () => ListenerPatch {
    return () => (original) => {
      const onCapture = patch.call(capture)(original)
      const onBubble = patch.call(instrumentation)(original)
      return function (type, listener, options) {
        const useCapture = typeof options === 'boolean' ? options : Boolean(options?.capture)
        const handler = useCapture ? onCapture : onBubble
        handler.call(this, type, listener, options)
      }
    }
  }
  instrumentation._patchAddEventListener = byPhase(_patchAddEventListener)
  instrumentation._patchRemoveEventListener = byPhase(_patchRemoveEventListener)
}

// The first span of an interaction, by each listener span that stands in for it.
const recordingSpans = new WeakMap<Span, Span>()

/**
 * Without Zone.js, the user interaction instrumentation creates one span for each listener that an
 * event reaches, and it parents each span to the span of the previous listener for that event. One
 * click then becomes a chain of identical click spans. The instrumentation passes the previous span
 * only for the same event, so this keeps the first span and runs every later listener in a
 * non-recording span with the same context. Work that a later listener starts stays a child of the
 * one click span. https://github.com/open-telemetry/opentelemetry-browser/issues/22
 *
 * The instrumentation ends the span when the first listener returns, and never when it throws. The
 * first listener is often a library's capture listener, such as the replay recorder's, so the span
 * would end before the application's handler starts its work. Tail sampling then decides the trace
 * without that work. The span ends instead one task later, at the time the last listener returned.
 */
export function collapseUserInteractionSpans(instrumentations: readonly Instrumentation[]): void {
  for (const instrumentation of instrumentations) {
    if (instrumentation.instrumentationName !== USER_INTERACTION_INSTRUMENTATION) {
      continue
    }
    const internals = instrumentation as unknown as UserInteractionInternals
    const createSpan = internals._createSpan
    if (typeof createSpan !== 'function') {
      diag.warn('logfire-browser: the user interaction instrumentation has no _createSpan; it can export one span per event listener')
      continue
    }
    const listenerEnds = new WeakMap<Span, () => void>()
    let warnedCreateSpanError = false
    internals._createSpan = (element, eventName, parentSpan) => {
      if (parentSpan !== undefined && internals._isEnabled !== false) {
        const listenerSpan = trace.wrapSpanContext(parentSpan.spanContext())
        // The instrumentation passes the span returned for the previous listener, so each listener
        // span carries the recorder on to the next one.
        const recordListenerEnd = listenerEnds.get(parentSpan)
        if (recordListenerEnd !== undefined) {
          listenerSpan.end = recordListenerEnd
          listenerEnds.set(listenerSpan, recordListenerEnd)
        }
        // The instrumentation renames the active span when a listener changes the history. Each
        // listener span keeps the recording span, so that a rename takes one step.
        const recordingSpan = recordingSpans.get(parentSpan) ?? parentSpan
        recordingSpans.set(listenerSpan, recordingSpan)
        listenerSpan.updateName = (name) => {
          recordingSpan.updateName(name)
          return listenerSpan
        }
        return listenerSpan
      }
      let span: Span | undefined
      try {
        span = createSpan.call(instrumentation, element, eventName, parentSpan)
      } catch (error) {
        // The instrumentation reads `localName` up the tree for the target's XPath outside its own
        // try. Firefox throws `Permission denied to access property "localName"` for a node that the
        // page script cannot access, such as one a browser extension inserted. Without a span the
        // instrumentation runs the listener untraced.
        if (!warnedCreateSpanError) {
          warnedCreateSpanError = true
          diag.warn('logfire-browser: the user interaction instrumentation could not create a span; skipping the event', error)
        }
        return undefined
      }
      if (span !== undefined && internals._isEnabled !== false && !isZoneAvailable()) {
        listenerEnds.set(span, endAfterDispatch(span))
      }
      return span
    }
  }
}

/**
 * The instrumentation renames the active span after a route change. Only its own spans take the
 * destination, and an application span keeps the name that the application gave it.
 */
export function keepApplicationSpanNames(instrumentations: readonly Instrumentation[]): void {
  for (const instrumentation of instrumentations) {
    if (instrumentation.instrumentationName !== USER_INTERACTION_INSTRUMENTATION) {
      continue
    }
    const internals = instrumentation as unknown as UserInteractionInternals
    const updateInteractionName = internals._updateInteractionName
    if (typeof updateInteractionName !== 'function') {
      diag.warn('logfire-browser: the user interaction instrumentation has no _updateInteractionName; route changes can rename spans')
      continue
    }
    internals._updateInteractionName = (url) => {
      const span = trace.getSpan(context.active())
      if (span !== undefined && (recordingSpans.has(span) || internals._spansData?.has(span) === true)) {
        updateInteractionName.call(instrumentation, url)
      }
    }
  }
}

const pendingEnds = new Set<() => void>()

/** Ends the interaction spans whose event is still being dispatched, so a flush carries them. */
export function endPendingInteractionSpans(): void {
  for (const end of pendingEnds) {
    end()
  }
}

function endAfterDispatch(span: Span): () => void {
  const end = span.end.bind(span)
  let lastListenerEnd: number | undefined
  const endOnce = () => {
    if (pendingEnds.delete(endOnce)) {
      end(lastListenerEnd)
    }
  }
  pendingEnds.add(endOnce)
  const recordListenerEnd = () => {
    lastListenerEnd = performance.now()
  }
  span.end = recordListenerEnd
  setTimeout(endOnce, 0)
  return recordListenerEnd
}

// With Zone.js, the instrumentation ends the span itself once the zone's tasks complete.
function isZoneAvailable(): boolean {
  return typeof window !== 'undefined' && (window as { Zone?: unknown }).Zone !== undefined
}
