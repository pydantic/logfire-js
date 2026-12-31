/* eslint-disable @typescript-eslint/unbound-method */
import type { Attributes, HrTime, Link, SpanContext } from '@opentelemetry/api'
import type { IdGenerator, ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags } from '@opentelemetry/api'
import { describe, expect, test, vi } from 'vite-plus/test'

import { ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY, ATTRIBUTES_SAMPLE_RATE_KEY, ATTRIBUTES_SPAN_TYPE_KEY, INVALID_SPAN_ID } from './constants'
import { PendingSpanProcessor } from './PendingSpanProcessor'
import { setPendingSpanSuppressed } from './pendingSpanSuppression'

const TRACE_ID = '11111111111111111111111111111111'
const SPAN_ID = '2222222222222222'
const PARENT_SPAN_ID = '3333333333333333'
const PENDING_SPAN_ID = '4444444444444444'

function makeIdGenerator(spanId = PENDING_SPAN_ID): IdGenerator {
  return {
    generateSpanId: () => spanId,
    generateTraceId: () => '55555555555555555555555555555555',
  }
}

function makeWrappedProcessor(): SpanProcessor {
  return {
    forceFlush: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    onEnd: vi.fn<(span: ReadableSpan) => void>(),
    onStart: vi.fn<(span: Span) => void>(),
    shutdown: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  }
}

function getExportedSpan(processor: SpanProcessor): ReadableSpan {
  const call = vi.mocked(processor.onEnd).mock.calls[0]
  if (call === undefined) {
    throw new Error('expected wrapped processor onEnd call')
  }
  return call[0]
}

function makeSpan(
  options: {
    attributes?: Attributes
    events?: ReadableSpan['events']
    links?: Link[]
    parentSpanContext?: SpanContext
    recording?: boolean
    spanId?: string
    startTime?: HrTime
    traceFlags?: number
    traceId?: string
    traceState?: SpanContext['traceState']
  } = {}
): Span {
  const traceId = options.traceId ?? TRACE_ID
  const spanContext: SpanContext = {
    isRemote: false,
    spanId: options.spanId ?? SPAN_ID,
    traceFlags: options.traceFlags ?? TraceFlags.SAMPLED,
    traceId,
    ...(options.traceState !== undefined ? { traceState: options.traceState } : {}),
  }
  const startTime = options.startTime ?? ([123, 456] as HrTime)
  const links = options.links ?? [
    {
      attributes: { linked: true },
      context: {
        spanId: '6666666666666666',
        traceFlags: TraceFlags.SAMPLED,
        traceId: '77777777777777777777777777777777',
      },
    },
  ]
  const events = options.events ?? [
    {
      attributes: { event: 'value' },
      name: 'event-name',
      time: [124, 0] as HrTime,
    },
  ]

  return {
    attributes: options.attributes ?? { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span', custom: 'value' },
    droppedAttributesCount: 1,
    droppedEventsCount: 2,
    droppedLinksCount: 3,
    duration: [0, 0] as HrTime,
    ended: false,
    endTime: [0, 0] as HrTime,
    events,
    instrumentationScope: { name: 'test-scope', version: '1.0.0' },
    isRecording: () => options.recording ?? true,
    kind: SpanKind.INTERNAL,
    links,
    name: 'real span',
    ...(options.parentSpanContext !== undefined ? { parentSpanContext: options.parentSpanContext } : {}),
    resource: { attributes: { 'service.name': 'test-service' } },
    spanContext: () => spanContext,
    startTime,
    status: { code: SpanStatusCode.OK, message: 'ok' },
  } as unknown as Span
}

describe('PendingSpanProcessor', () => {
  test('emits one synthetic pending span on normal span start', async () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })
    const parentSpanContext: SpanContext = {
      isRemote: true,
      spanId: PARENT_SPAN_ID,
      traceFlags: TraceFlags.SAMPLED,
      traceId: TRACE_ID,
    }
    const traceState: NonNullable<SpanContext['traceState']> = {
      get: () => 'value',
      serialize: () => 'vendor=value',
      set: () => traceState,
      unset: () => traceState,
    }
    const startTime: HrTime = [1000, 500]
    const realSpan = makeSpan({ parentSpanContext, startTime, traceFlags: TraceFlags.SAMPLED, traceState })

    processor.onStart(realSpan, ROOT_CONTEXT)
    await Promise.resolve()

    expect(wrapped.onEnd).toHaveBeenCalledTimes(1)
    const pendingSpan = getExportedSpan(wrapped)
    expect(pendingSpan.name).toBe(realSpan.name)
    expect(pendingSpan.kind).toBe(realSpan.kind)
    expect(pendingSpan.resource).toBe(realSpan.resource)
    expect(pendingSpan.instrumentationScope).toBe(realSpan.instrumentationScope)
    expect(pendingSpan.links).toEqual(realSpan.links)
    expect(pendingSpan.links).not.toBe(realSpan.links)
    expect(pendingSpan.events).toEqual(realSpan.events)
    expect(pendingSpan.events).not.toBe(realSpan.events)
    expect(pendingSpan.status).toEqual(realSpan.status)
    expect(pendingSpan.status).not.toBe(realSpan.status)
    expect(pendingSpan.droppedAttributesCount).toBe(realSpan.droppedAttributesCount)
    expect(pendingSpan.droppedEventsCount).toBe(realSpan.droppedEventsCount)
    expect(pendingSpan.droppedLinksCount).toBe(realSpan.droppedLinksCount)
    expect(pendingSpan.startTime).toBe(startTime)
    expect(pendingSpan.endTime).toBe(startTime)
    expect(pendingSpan.duration).toEqual([0, 0])
    expect(pendingSpan.ended).toBe(true)
    expect(pendingSpan.parentSpanContext).toEqual(realSpan.spanContext())
    expect(pendingSpan.spanContext()).toEqual({
      isRemote: false,
      spanId: PENDING_SPAN_ID,
      traceFlags: TraceFlags.SAMPLED,
      traceId: TRACE_ID,
      traceState,
    })
    expect(pendingSpan.attributes).toEqual({
      ...realSpan.attributes,
      [ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY]: PARENT_SPAN_ID,
      [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span',
    })
  })

  test('records an all-zero real parent ID for root spans', async () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })

    processor.onStart(makeSpan({ attributes: { custom: 'value' } }), ROOT_CONTEXT)
    await Promise.resolve()

    const pendingSpan = getExportedSpan(wrapped)
    expect(pendingSpan.attributes[ATTRIBUTES_PENDING_SPAN_REAL_PARENT_KEY]).toBe(INVALID_SPAN_ID)
    expect(pendingSpan.attributes[ATTRIBUTES_SPAN_TYPE_KEY]).toBe('pending_span')
  })

  test('skips automatic pending emission when the start context is suppressed', () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })

    processor.onStart(makeSpan(), setPendingSpanSuppressed(ROOT_CONTEXT))

    expect(wrapped.onEnd).not.toHaveBeenCalled()
  })

  test('does not suppress descendants when their own start context is unmarked', async () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })
    const realSpan = makeSpan()
    const childSpan = makeSpan({
      parentSpanContext: realSpan.spanContext(),
      spanId: 'child00000000000',
    })

    processor.onStart(realSpan, setPendingSpanSuppressed(ROOT_CONTEXT))
    processor.onStart(childSpan, ROOT_CONTEXT)
    await Promise.resolve()

    expect(wrapped.onEnd).toHaveBeenCalledTimes(1)
    expect(getExportedSpan(wrapped).attributes[ATTRIBUTES_SPAN_TYPE_KEY]).toBe('pending_span')
  })

  test('skips log spans and already-pending spans', () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })

    processor.onStart(makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'log' } }), ROOT_CONTEXT)
    processor.onStart(makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span' } }), ROOT_CONTEXT)

    expect(wrapped.onEnd).not.toHaveBeenCalled()
  })

  test('skips non-recording spans and unsampled contexts', () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })

    processor.onStart(makeSpan({ recording: false }), ROOT_CONTEXT)
    processor.onStart(makeSpan({ traceFlags: TraceFlags.NONE }), ROOT_CONTEXT)

    expect(wrapped.onEnd).not.toHaveBeenCalled()
  })

  test('respects logfire sample-rate attributes', async () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })

    processor.onStart(
      makeSpan({
        attributes: { [ATTRIBUTES_SAMPLE_RATE_KEY]: 0, [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      }),
      ROOT_CONTEXT
    )
    await Promise.resolve()
    expect(wrapped.onEnd).not.toHaveBeenCalled()

    processor.onStart(
      makeSpan({
        attributes: { [ATTRIBUTES_SAMPLE_RATE_KEY]: 1, [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      }),
      ROOT_CONTEXT
    )
    await Promise.resolve()
    expect(wrapped.onEnd).toHaveBeenCalledTimes(1)

    processor.onStart(
      makeSpan({
        attributes: { [ATTRIBUTES_SAMPLE_RATE_KEY]: 0.5, [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
        traceId: '80000000000000000000000000000000',
      }),
      ROOT_CONTEXT
    )
    await Promise.resolve()
    expect(wrapped.onEnd).toHaveBeenCalledTimes(1)

    processor.onStart(
      makeSpan({
        attributes: { [ATTRIBUTES_SAMPLE_RATE_KEY]: 0.5, [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
        traceId: '7ffffffe000000000000000000000000',
      }),
      ROOT_CONTEXT
    )
    await Promise.resolve()
    expect(wrapped.onEnd).toHaveBeenCalledTimes(2)
  })

  test('copies the attributes after the task that started the span', async () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })
    const span = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span', 'url.query': 'a=1' } })

    processor.onStart(span, ROOT_CONTEXT)
    span.attributes['url.query'] = 'removed'
    await Promise.resolve()

    expect(getExportedSpan(wrapped).attributes['url.query']).toBe('removed')
  })

  test('emits nothing for a span that ended in the task that started it', async () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })
    let recording = true

    processor.onStart(Object.assign(makeSpan(), { isRecording: () => recording }), ROOT_CONTEXT)
    recording = false
    await Promise.resolve()

    expect(wrapped.onEnd).not.toHaveBeenCalled()
  })

  test('hands over waiting spans before it flushes the wrapped processor', async () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })

    processor.onStart(makeSpan(), ROOT_CONTEXT)
    const flushed = processor.forceFlush()
    expect(wrapped.onEnd).toHaveBeenCalledTimes(1)
    await flushed

    expect(wrapped.forceFlush).toHaveBeenCalledTimes(1)
    expect(wrapped.onEnd).toHaveBeenCalledTimes(1)
  })

  test('does not forward final spans or own lifecycle calls', async () => {
    const wrapped = makeWrappedProcessor()
    const processor = new PendingSpanProcessor(wrapped, { idGenerator: makeIdGenerator() })
    const finalSpan = makeSpan()

    processor.onEnd(finalSpan)
    await processor.forceFlush()
    await processor.shutdown()

    expect(wrapped.onEnd).not.toHaveBeenCalled()
    expect(wrapped.forceFlush).not.toHaveBeenCalled()
    expect(wrapped.shutdown).not.toHaveBeenCalled()
  })
})
