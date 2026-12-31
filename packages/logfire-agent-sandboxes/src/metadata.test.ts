import { context, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core'
import { MontyRemote } from '@pydantic/monty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSandboxes } from './index'

const TRACE_CONTEXT = { spanId: 'b'.repeat(16), traceFlags: 1, traceId: 'a'.repeat(32) }
const TRACEPARENT = `00-${TRACE_CONTEXT.traceId}-${TRACE_CONTEXT.spanId}-01`

/** The metadata of a checkout made in `active`, read from the callback that Monty calls for each one. */
async function checkoutMetadata(active: typeof ROOT_CONTEXT, options: Parameters<typeof agentSandboxes>[0] = {}): Promise<unknown> {
  const create = vi.spyOn(MontyRemote, 'create')
  await using pool = await agentSandboxes({ apiKey: 'test-key', url: 'http://127.0.0.1:1', ...options })
  expect(pool).toBeInstanceOf(MontyRemote)
  const metadata = create.mock.calls[0]?.[1]?.metadata
  return await context.with(active, async () => metadata?.())
}

describe('checkout metadata', () => {
  beforeEach(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
    propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }))
  })

  afterEach(() => {
    context.disable()
    propagation.disable()
    vi.restoreAllMocks()
  })

  it('carries the trace context without the baggage of the caller', async () => {
    const baggage = propagation.createBaggage({ tenant: { value: 'acme' } })
    const active = propagation.setBaggage(trace.setSpanContext(ROOT_CONTEXT, TRACE_CONTEXT), baggage)

    expect(await checkoutMetadata(active)).toEqual({ authorization: 'Bearer test-key', traceparent: TRACEPARENT })
  })

  it.each([
    ['text outside ASCII', '\ue450'],
    ['a control character', 'a\nb'],
    ['more than 8 KB', 'x'.repeat(8193)],
  ])('leaves out a propagated value with %s', async (_name, value) => {
    propagation.disable()
    propagation.setGlobalPropagator({
      extract: (current) => current,
      fields: () => ['x-custom', 'x-other'],
      inject: (_current, carrier) => {
        Object.assign(carrier as object, { 'x-custom': value, 'x-other': 'kept' })
      },
    })

    expect(await checkoutMetadata(ROOT_CONTEXT)).toEqual({ authorization: 'Bearer test-key', 'x-other': 'kept' })
  })

  it('keeps baggage that the application adds itself', async () => {
    expect(await checkoutMetadata(ROOT_CONTEXT, { metadata: () => ({ Baggage: 'tenant=acme' }) })).toEqual({
      authorization: 'Bearer test-key',
      baggage: 'tenant=acme',
    })
  })
})
