/* eslint-disable @typescript-eslint/unbound-method */
import type { IdGenerator, ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { diag, ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags } from '@opentelemetry/api'
import { describe, expect, test, vi } from 'vite-plus/test'

import { ATTRIBUTES_LEVEL_KEY, ATTRIBUTES_SPAN_TYPE_KEY } from './constants'
import { PendingSpanProcessor } from './PendingSpanProcessor'
import { setPendingSpanSuppressed } from './pendingSpanSuppression'
import { checkTraceIdRatio, levelOrDuration, SpanLevel } from './sampling'
import type { TailSamplingSpanInfo } from './sampling'
import { TailSamplingProcessor } from './TailSamplingProcessor'

describe('SpanLevel', () => {
  test('fromSpan reads logfire.level_num attribute', () => {
    const span = { attributes: { [ATTRIBUTES_LEVEL_KEY]: 17 } } as unknown as ReadableSpan
    const level = SpanLevel.fromSpan(span)
    expect(level.number).toBe(17)
    expect(level.name).toBe('error')
  })

  test('fromSpan defaults to info when attribute is missing', () => {
    const span = { attributes: {} } as unknown as ReadableSpan
    const level = SpanLevel.fromSpan(span)
    expect(level.number).toBe(9)
    expect(level.name).toBe('info')
  })

  test('name returns undefined for non-standard level numbers', () => {
    const level = new SpanLevel(42)
    expect(level.name).toBeUndefined()
  })

  test('comparison methods work correctly', () => {
    const level = new SpanLevel(10) // notice

    expect(level.gte('notice')).toBe(true)
    expect(level.gte('warning')).toBe(false)
    expect(level.gt('info')).toBe(true)
    expect(level.gt('notice')).toBe(false)
    expect(level.lte('notice')).toBe(true)
    expect(level.lte('info')).toBe(false)
    expect(level.lt('warning')).toBe(true)
    expect(level.lt('notice')).toBe(false)
  })
})

describe('checkTraceIdRatio', () => {
  test('rate 1.0 always returns true', () => {
    expect(checkTraceIdRatio('00000000000000000000000000000000', 1.0)).toBe(true)
    expect(checkTraceIdRatio('ffffffffffffffffffffffffffffffff', 1.0)).toBe(true)
  })

  test('rate 0.0 always returns false', () => {
    expect(checkTraceIdRatio('00000000000000000000000000000000', 0.0)).toBe(false)
    expect(checkTraceIdRatio('ffffffffffffffffffffffffffffffff', 0.0)).toBe(false)
  })

  test('deterministic for the same trace ID', () => {
    const traceId = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
    const result1 = checkTraceIdRatio(traceId, 0.5)
    const result2 = checkTraceIdRatio(traceId, 0.5)
    expect(result1).toBe(result2)
  })

  test('all-zeros trace ID is always sampled at any positive rate', () => {
    expect(checkTraceIdRatio('00000000000000000000000000000000', 0.001)).toBe(true)
  })

  test('matches OTel exclusive bound at the 0.5 threshold accumulation', () => {
    // 7fffffff XOR remaining zeros = 2147483647 = floor(0.5 * 0xffffffff).
    // OTel TraceIdRatioBasedSampler uses accumulation < upperBound, not <=.
    expect(checkTraceIdRatio('7fffffff000000000000000000000000', 0.5)).toBe(false)
    expect(checkTraceIdRatio('7ffffffe000000000000000000000000', 0.5)).toBe(true)
  })
})

describe('levelOrDuration', () => {
  test('returns sampling options with default thresholds', () => {
    const options = levelOrDuration()
    expect(options.head).toBeUndefined()
    expect(options.tail).toBeDefined()
  })

  test('tail callback returns 1.0 for spans at or above notice level', () => {
    const { tail } = levelOrDuration()
    const spanInfo = {
      context: null,
      duration: 0,
      event: 'start' as const,
      level: new SpanLevel(10), // notice
      span: {} as ReadableSpan,
    }
    expect(tail?.(spanInfo)).toBe(1.0)
  })

  test('tail callback returns 1.0 for spans exceeding duration threshold', () => {
    const { tail } = levelOrDuration()
    const spanInfo = {
      context: null,
      duration: 6.0,
      event: 'end' as const,
      level: new SpanLevel(9), // info (below notice)
      span: {} as ReadableSpan,
    }
    expect(tail?.(spanInfo)).toBe(1.0)
  })

  test('tail callback returns backgroundRate for non-matching spans', () => {
    const { tail } = levelOrDuration({ backgroundRate: 0.1 })
    const spanInfo = {
      context: null,
      duration: 1.0,
      event: 'start' as const,
      level: new SpanLevel(9), // info
      span: {} as ReadableSpan,
    }
    expect(tail?.(spanInfo)).toBe(0.1)
  })

  test('respects custom thresholds', () => {
    const { tail } = levelOrDuration({ durationThreshold: 2.0, levelThreshold: 'error' })
    const noticeSpan = {
      context: null,
      duration: 1.0,
      event: 'start' as const,
      level: new SpanLevel(10), // notice — below error
      span: {} as ReadableSpan,
    }
    expect(tail?.(noticeSpan)).toBe(0.0)

    const errorSpan = { ...noticeSpan, level: new SpanLevel(17) }
    expect(tail?.(errorSpan)).toBe(1.0)

    const longSpan = { ...noticeSpan, duration: 2.5 }
    expect(tail?.(longSpan)).toBe(1.0)
  })

  test('passes through head option', () => {
    const options = levelOrDuration({ head: 0.5 })
    expect(options.head).toBe(0.5)
  })
})

// --- TailSamplingProcessor tests ---

type TestSpan = ReadableSpan &
  Span & {
    setRecording(recording: boolean): void
  }

function makeSpan(options: {
  attributes?: Record<string, unknown>
  endTime?: [number, number]
  name?: string
  parentSpanContext?: object
  recording?: boolean
  spanId?: string
  startTime?: [number, number]
  traceId?: string
}): TestSpan {
  const traceId = options.traceId ?? 'a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'
  const spanId = options.spanId ?? '1234567890abcdef'
  let recording = options.recording ?? true
  return {
    attributes: options.attributes ?? {},
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
    duration: [0, 0],
    ended: !recording,
    endTime: options.endTime ?? options.startTime ?? [1000, 0],
    events: [],
    instrumentationScope: { name: 'test-scope' },
    isRecording: () => recording,
    kind: SpanKind.INTERNAL,
    links: [],
    name: options.name ?? options.spanId ?? 'test span',
    parentSpanContext: options.parentSpanContext,
    resource: { attributes: {} },
    setRecording: (nextRecording: boolean) => {
      recording = nextRecording
    },
    spanContext: () => ({ isRemote: false, spanId, traceFlags: TraceFlags.SAMPLED, traceId }),
    startTime: options.startTime ?? [1000, 0],
    status: { code: SpanStatusCode.UNSET },
  } as unknown as TestSpan
}

function makeProcessor(): SpanProcessor & { calls: { event: string; span: unknown }[] } {
  const calls: { event: string; span: unknown }[] = []
  return {
    calls,
    forceFlush: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    onEnd: vi.fn<(span: ReadableSpan) => void>((span) => {
      calls.push({ event: 'end', span })
    }),
    onStart: vi.fn<(span: Span) => void>((span) => {
      calls.push({ event: 'start', span })
    }),
    shutdown: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  }
}

function makeIdGenerator(): IdGenerator {
  let spanId = 1000
  return {
    generateSpanId: () => {
      spanId++
      return spanId.toString(16).padStart(16, '0')
    },
    generateTraceId: () => '11111111111111111111111111111111',
  }
}

function getPendingSpanNames(calls: { event: string; span: unknown }[]): string[] {
  return calls
    .filter(({ event, span }) => event === 'end' && (span as ReadableSpan).attributes[ATTRIBUTES_SPAN_TYPE_KEY] === 'pending_span')
    .map(({ span }) => (span as ReadableSpan).name)
}

describe('TailSamplingProcessor', () => {
  test('buffers spans and flushes when tail callback returns 1.0', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 1.0)

    const root = makeSpan({ attributes: { [ATTRIBUTES_LEVEL_KEY]: 9 }, startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)

    expect(downstream.calls).toHaveLength(1)
    expect(downstream.calls[0]).toEqual({ event: 'start', span: root })
  })

  test('buffers spans and discards when root ends without meeting criteria', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0)

    const root = makeSpan({ startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    expect(downstream.calls).toHaveLength(0)

    const child = makeSpan({ parentSpanContext: { spanId: '1234567890abcdef' }, spanId: 'child00000000000', startTime: [1001, 0] })
    processor.onStart(child, ROOT_CONTEXT)
    expect(downstream.calls).toHaveLength(0)

    processor.onEnd(child)
    expect(downstream.calls).toHaveLength(0)

    processor.onEnd(root)
    expect(downstream.calls).toHaveLength(0)
  })

  test('discards a dropped trace span that ends after the root', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0)

    const root = makeSpan({ startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    // Detached child, still running when the root closes.
    const child = makeSpan({ parentSpanContext: { spanId: '1234567890abcdef' }, spanId: 'child00000000000', startTime: [1001, 0] })
    processor.onStart(child, ROOT_CONTEXT)

    processor.onEnd(root)
    expect(downstream.calls).toHaveLength(0)

    processor.onEnd(child)
    expect(downstream.calls).toHaveLength(0)
  })

  test('drops a span that starts after its trace was dropped', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0)

    const root = makeSpan({ name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    processor.onEnd(root)
    // A listener that runs after the root ended still has the root as its parent.
    const late = makeSpan({ name: 'late', parentSpanContext: root.spanContext(), spanId: 'late000000000000', startTime: [1001, 0] })
    processor.onStart(late, ROOT_CONTEXT)
    processor.onEnd(late)

    expect(downstream.calls).toEqual([])
  })

  test('exports a span that starts after its trace was dropped when it meets the criteria itself', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, (info) => (info.span.name === 'late error' ? 1.0 : 0.0))

    const root = makeSpan({ name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    processor.onEnd(root)
    const late = makeSpan({ name: 'late error', parentSpanContext: root.spanContext(), spanId: 'late000000000000', startTime: [1001, 0] })
    processor.onStart(late, ROOT_CONTEXT)
    processor.onEnd(late)
    // Once part of the trace was sampled, its later spans are exported as usual.
    const after = makeSpan({ name: 'after', parentSpanContext: root.spanContext(), spanId: 'after00000000000', startTime: [1002, 0] })
    processor.onStart(after, ROOT_CONTEXT)
    processor.onEnd(after)

    expect(downstream.calls).toEqual([
      { event: 'start', span: late },
      { event: 'end', span: late },
      { event: 'start', span: after },
      { event: 'end', span: after },
    ])
  })

  test('measures a late span of a dropped trace from the trace start', () => {
    const downstream = makeProcessor()
    const tail = levelOrDuration({ durationThreshold: 5.0 }).tail
    if (tail === undefined) {
      throw new Error('expected tail sampler')
    }
    const processor = new TailSamplingProcessor(downstream, tail)

    const root = makeSpan({ endTime: [1001, 0], name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    processor.onEnd(root)
    // An early late span is dropped too, and must not reset the start of the trace.
    const early = makeSpan({
      endTime: [1002, 0],
      name: 'early',
      parentSpanContext: root.spanContext(),
      spanId: 'early00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(early, ROOT_CONTEXT)
    processor.onEnd(early)
    // Starts 10 seconds into the trace but runs for only one second.
    const late = makeSpan({
      endTime: [1011, 0],
      name: 'late',
      parentSpanContext: root.spanContext(),
      spanId: 'late000000000000',
      startTime: [1010, 0],
    })
    processor.onStart(late, ROOT_CONTEXT)
    processor.onEnd(late)

    expect(downstream.calls).toEqual([
      { event: 'start', span: late },
      { event: 'end', span: late },
    ])
  })

  test('exports a sampled trace span that ends after the root through both processors', () => {
    const downstream = makeProcessor()
    const deferred = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 1.0, { deferredProcessor: deferred })

    const root = makeSpan({ startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    const child = makeSpan({ parentSpanContext: { spanId: '1234567890abcdef' }, spanId: 'child00000000000', startTime: [1001, 0] })
    processor.onStart(child, ROOT_CONTEXT)

    processor.onEnd(root)
    processor.onEnd(child)

    // The late child reaches both processors, not just one of them.
    expect(downstream.calls.filter((c) => c.event === 'end').map((c) => c.span)).toEqual([root, child])
    expect(deferred.calls.filter((c) => c.event === 'end').map((c) => c.span)).toEqual([root, child])
  })

  test('a late span can flip a trace the root already lost to sampled', () => {
    // Keeping the buffer past root end means `checkSpan` still runs for late spans, so a
    // duration-based tail rate can accept a trace after its root ended below the threshold.
    // The whole trace replays at that point, root included.
    const downstream = makeProcessor()
    const tail = levelOrDuration({ durationThreshold: 2.0 }).tail
    if (tail === undefined) {
      throw new Error('expected tail sampler')
    }
    const processor = new TailSamplingProcessor(downstream, tail)

    const root = makeSpan({ endTime: [1001, 0], name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    const child = makeSpan({
      endTime: [1005, 0],
      name: 'slow child',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(child, ROOT_CONTEXT)

    root.setRecording(false)
    processor.onEnd(root)
    // The root closed under the threshold, so nothing has been exported yet.
    expect(downstream.calls).toHaveLength(0)

    child.setRecording(false)
    processor.onEnd(child)
    expect(downstream.calls).toEqual([
      { event: 'start', span: root },
      { event: 'start', span: child },
      { event: 'end', span: root },
      { event: 'end', span: child },
    ])
  })

  test('degrades to unconditional export past the retention cap', () => {
    // The cap is the one place the guarantee is deliberately broken: a trace whose spans never
    // end would otherwise be pinned forever. The oldest retained trace is evicted, and its late
    // span then takes the unbuffered path.
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0)

    const traceId = (index: number): string => index.toString(16).padStart(32, '0')
    const openChildren: TestSpan[] = []
    // 1001 traces, each with a child still running when its root ends.
    for (let index = 0; index < 1001; index++) {
      const root = makeSpan({ spanId: `root${index.toString().padStart(12, '0')}`, traceId: traceId(index) })
      processor.onStart(root, ROOT_CONTEXT)
      const child = makeSpan({
        parentSpanContext: root.spanContext(),
        spanId: `kid${index.toString().padStart(13, '0')}`,
        traceId: traceId(index),
      })
      processor.onStart(child, ROOT_CONTEXT)
      processor.onEnd(root)
      openChildren.push(child)
    }
    expect(downstream.calls).toHaveLength(0)

    // The first trace was evicted to make room for the 1001st, so its child is no longer
    // recognised as belonging to a dropped trace.
    processor.onEnd(openChildren[0] as unknown as ReadableSpan)
    expect(downstream.calls).toEqual([{ event: 'end', span: openChildren[0] }])

    // A trace still inside the cap keeps the guarantee.
    processor.onEnd(openChildren[1000] as unknown as ReadableSpan)
    expect(downstream.calls).toHaveLength(1)
  })

  test('flushes buffered spans when a later span meets criteria', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, (info) => {
      return info.level.gte('error') ? 1.0 : 0.0
    })

    const root = makeSpan({ startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    expect(downstream.calls).toHaveLength(0)

    // Child span with error level triggers flush on onStart
    const child = makeSpan({
      attributes: { [ATTRIBUTES_LEVEL_KEY]: 17 },
      parentSpanContext: { spanId: '1234567890abcdef' },
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(child, ROOT_CONTEXT)
    // Flush replays root.onStart + child.onStart
    expect(downstream.calls).toEqual([
      { event: 'start', span: root },
      { event: 'start', span: child },
    ])

    // After flush, subsequent spans pass through directly
    processor.onEnd(child)
    expect(downstream.calls).toHaveLength(3)

    processor.onEnd(root)
    expect(downstream.calls).toHaveLength(4)
    expect(downstream.calls[3]).toEqual({ event: 'end', span: root })
  })

  test('passes through spans after buffer is flushed', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 1.0)

    const root = makeSpan({ startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    // Immediately flushed since tail returns 1.0
    expect(downstream.calls).toHaveLength(1)

    // Subsequent spans for this trace should pass through
    const child = makeSpan({
      parentSpanContext: { spanId: '1234567890abcdef' },
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(child, ROOT_CONTEXT)
    expect(downstream.calls).toHaveLength(2)

    processor.onEnd(child)
    expect(downstream.calls).toHaveLength(3)
  })

  test('emits pending spans for accepted traces and later children accepted from onStart', async () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(
      downstream,
      (info) => (info.event === 'start' && info.span.name === 'child a' ? 1.0 : 0.0),
      { deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }) }
    )

    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    expect(downstream.calls).toHaveLength(0)

    const childA = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'child a',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(childA, ROOT_CONTEXT)
    await Promise.resolve()
    expect(getPendingSpanNames(downstream.calls)).toEqual(['root', 'child a'])

    const childB = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'child b',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000001',
      startTime: [1002, 0],
    })
    processor.onStart(childB, ROOT_CONTEXT)
    await Promise.resolve()
    expect(getPendingSpanNames(downstream.calls)).toEqual(['root', 'child a', 'child b'])
  })

  test('emits pending spans when a duration-threshold tail callback accepts a deferred trace', async () => {
    const downstream = makeProcessor()
    const tail = levelOrDuration({ durationThreshold: 2.0 }).tail
    if (tail === undefined) {
      throw new Error('expected tail sampler')
    }
    const processor = new TailSamplingProcessor(downstream, tail, {
      deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }),
    })

    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)

    const child = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'slow child',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000000',
      startTime: [1003, 0],
    })
    processor.onStart(child, ROOT_CONTEXT)

    await Promise.resolve()
    expect(getPendingSpanNames(downstream.calls)).toEqual(['root', 'slow child'])
  })

  test('flushes when the ending root span crosses the duration threshold', () => {
    const downstream = makeProcessor()
    const tail = levelOrDuration({ durationThreshold: 2.0 }).tail
    if (tail === undefined) {
      throw new Error('expected tail sampler')
    }
    const processor = new TailSamplingProcessor(downstream, tail)

    const root = makeSpan({ endTime: [1010, 0], name: 'slow root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    expect(downstream.calls).toHaveLength(0)

    root.setRecording(false)
    processor.onEnd(root)
    expect(downstream.calls).toEqual([
      { event: 'start', span: root },
      { event: 'end', span: root },
    ])
  })

  test('flushes when an ending child span crosses the duration threshold', () => {
    const downstream = makeProcessor()
    const tail = levelOrDuration({ durationThreshold: 2.0 }).tail
    if (tail === undefined) {
      throw new Error('expected tail sampler')
    }
    const processor = new TailSamplingProcessor(downstream, tail)

    const root = makeSpan({ name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)

    const child = makeSpan({
      endTime: [1005, 0],
      name: 'slow child',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(child, ROOT_CONTEXT)
    expect(downstream.calls).toHaveLength(0)

    child.setRecording(false)
    processor.onEnd(child)
    expect(downstream.calls).toEqual([
      { event: 'start', span: root },
      { event: 'start', span: child },
      { event: 'end', span: child },
    ])
  })

  test('emits pending spans for later children after acceptance from onEnd', async () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, (info) => (info.event === 'end' && info.span.name === 'child a' ? 1.0 : 0.0), {
      deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }),
    })

    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)

    const childA = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'child a',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(childA, ROOT_CONTEXT)
    childA.setRecording(false)
    processor.onEnd(childA)
    await Promise.resolve()
    expect(getPendingSpanNames(downstream.calls)).toEqual(['root'])
    expect(downstream.calls).toContainEqual({ event: 'end', span: childA })

    const childB = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'child b',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000001',
      startTime: [1002, 0],
    })
    processor.onStart(childB, ROOT_CONTEXT)
    await Promise.resolve()
    expect(getPendingSpanNames(downstream.calls)).toEqual(['root', 'child b'])
  })

  test('does not emit pending spans for dropped traces or their late children', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0, {
      deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }),
    })

    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    root.setRecording(false)
    processor.onEnd(root)
    expect(downstream.calls).toHaveLength(0)

    const lateChild = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'late child',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(lateChild, ROOT_CONTEXT)
    // The late child is buffered with what is left of the dropped trace instead of exported.
    expect(downstream.calls).toEqual([])
    expect(getPendingSpanNames(downstream.calls)).toEqual([])
  })

  test('does not call the tail callback for manual pending placeholders', () => {
    const downstream = makeProcessor()
    const tail = vi.fn<() => number>(() => 0.0)
    const processor = new TailSamplingProcessor(downstream, tail)
    const pendingRoot = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span' },
      name: 'manual pending',
      startTime: [1000, 0],
    })

    processor.onStart(pendingRoot, ROOT_CONTEXT)
    processor.onEnd(pendingRoot)

    expect(tail).not.toHaveBeenCalled()
    expect(downstream.calls).toHaveLength(0)
  })

  test('exports manual pending placeholders when the real trace is accepted', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, (info) =>
      info.event === 'end' && info.span.name === 'manual root' ? 1.0 : 0.0
    )
    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'manual root', startTime: [1000, 0] })
    const pendingRoot = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span' },
      name: 'manual root',
      parentSpanContext: root.spanContext(),
      spanId: 'pending000000000',
      startTime: [1000, 0],
    })

    processor.onStart(root, ROOT_CONTEXT)
    processor.onStart(pendingRoot, ROOT_CONTEXT)
    processor.onEnd(pendingRoot)
    processor.onEnd(root)

    expect(getPendingSpanNames(downstream.calls)).toEqual(['manual root'])
  })

  test('accepts a tail-buffered trace from a real manual child but not its pending placeholder', () => {
    const downstream = makeProcessor()
    const tail = vi.fn<(info: TailSamplingSpanInfo) => number>((info) =>
      info.event === 'start' && info.span.name === 'manual child' ? 1.0 : 0.0
    )
    const processor = new TailSamplingProcessor(downstream, tail)
    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'root', startTime: [1000, 0] })
    const child = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'manual child',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    const pendingChild = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span' },
      name: 'manual child',
      parentSpanContext: child.spanContext(),
      spanId: 'pending000000000',
      startTime: [1001, 0],
    })

    processor.onStart(root, ROOT_CONTEXT)
    processor.onStart(child, setPendingSpanSuppressed(ROOT_CONTEXT))
    processor.onStart(pendingChild, ROOT_CONTEXT)
    processor.onEnd(pendingChild)

    expect(tail.mock.calls.map(([info]) => info.span.name)).toEqual(['root', 'manual child'])
    expect(getPendingSpanNames(downstream.calls)).toEqual(['manual child'])
  })

  test('drops manual pending placeholders when the real trace is dropped', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0)
    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'manual root', startTime: [1000, 0] })
    const pendingRoot = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span' },
      name: 'manual root',
      parentSpanContext: root.spanContext(),
      spanId: 'pending000000000',
      startTime: [1000, 0],
    })

    processor.onStart(root, ROOT_CONTEXT)
    processor.onStart(pendingRoot, ROOT_CONTEXT)
    processor.onEnd(pendingRoot)
    processor.onEnd(root)

    expect(downstream.calls).toHaveLength(0)
  })

  test('does not duplicate manual pending placeholders when deferred pending processing replays buffered starts', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(
      downstream,
      (info) => (info.event === 'end' && info.span.name === 'manual root' ? 1.0 : 0.0),
      { deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }) }
    )
    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'manual root', startTime: [1000, 0] })
    const pendingRoot = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'pending_span' },
      name: 'manual root',
      parentSpanContext: root.spanContext(),
      spanId: 'pending000000000',
      startTime: [1000, 0],
    })

    processor.onStart(root, setPendingSpanSuppressed(ROOT_CONTEXT))
    processor.onStart(pendingRoot, ROOT_CONTEXT)
    processor.onEnd(pendingRoot)
    processor.onEnd(root)

    expect(getPendingSpanNames(downstream.calls)).toEqual(['manual root'])
  })

  test('emits a pending span for a child that starts after its accepted root ended', async () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 1.0, {
      deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }),
    })

    const root = makeSpan({ attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' }, name: 'root', startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)
    await Promise.resolve()
    expect(getPendingSpanNames(downstream.calls)).toEqual(['root'])

    root.setRecording(false)
    processor.onEnd(root)

    // The kept trace is no longer buffered, so the late child is exported unconditionally and gets its pending span.
    const lateChild = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'late child',
      parentSpanContext: root.spanContext(),
      spanId: 'child00000000000',
      startTime: [1001, 0],
    })
    processor.onStart(lateChild, ROOT_CONTEXT)
    await Promise.resolve()
    expect(getPendingSpanNames(downstream.calls)).toEqual(['root', 'late child'])
  })

  test('bypasses the tail callback for a remote parent and emits pending spans for the span and its children', async () => {
    const downstream = makeProcessor()
    const tail = vi.fn<() => number>(() => 0.0)
    const processor = new TailSamplingProcessor(downstream, tail, {
      deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }),
    })
    const remoteParent = {
      isRemote: true,
      spanId: 'remote0000000000',
      traceFlags: TraceFlags.SAMPLED,
      traceId: 'b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0',
    }

    const entry = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'entry',
      parentSpanContext: remoteParent,
      spanId: 'entry00000000000',
      traceId: remoteParent.traceId,
    })
    processor.onStart(entry, ROOT_CONTEXT)
    const child = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'span' },
      name: 'child',
      parentSpanContext: entry.spanContext(),
      spanId: 'child00000000000',
      traceId: remoteParent.traceId,
    })
    processor.onStart(child, ROOT_CONTEXT)
    await Promise.resolve()
    processor.onEnd(child)
    processor.onEnd(entry)

    expect(tail).not.toHaveBeenCalled()
    expect(getPendingSpanNames(downstream.calls)).toEqual(['entry', 'child'])
    expect(downstream.calls.filter(({ event }) => event === 'start').map(({ span }) => (span as ReadableSpan).name)).toEqual([
      'entry',
      'child',
    ])
  })

  test('applies pending-span skip rules through deferred replay', () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 1.0, {
      deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }),
    })

    const logSpan = makeSpan({
      attributes: { [ATTRIBUTES_SPAN_TYPE_KEY]: 'log' },
      name: 'log event',
      startTime: [1000, 0],
    })
    processor.onStart(logSpan, ROOT_CONTEXT)

    expect(downstream.calls).toEqual([{ event: 'start', span: logSpan }])
    expect(getPendingSpanNames(downstream.calls)).toEqual([])
  })

  test('computes duration from trace start', () => {
    const downstream = makeProcessor()
    const durations: number[] = []
    const processor = new TailSamplingProcessor(downstream, (info) => {
      durations.push(info.duration)
      return 0.0
    })

    const root = makeSpan({ startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)

    const child = makeSpan({
      parentSpanContext: { spanId: '1234567890abcdef' },
      spanId: 'child00000000000',
      startTime: [1003, 500000000],
    })
    processor.onStart(child, ROOT_CONTEXT)

    expect(durations[0]).toBe(0) // root start - trace start = 0
    expect(durations[1]).toBeCloseTo(3.5) // child start is 3.5s after root start
  })

  test('forceFlush delegates to wrapped processor', async () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0)
    await processor.forceFlush()
    expect(downstream.forceFlush).toHaveBeenCalled()
  })

  test('forceFlush with deferred pending processor does not double-flush the wrapped processor', async () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0, {
      deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }),
    })

    await processor.forceFlush()

    expect(downstream.forceFlush).toHaveBeenCalledTimes(1)
  })

  test('shutdown clears buffers and delegates', async () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0)

    const root = makeSpan({ startTime: [1000, 0] })
    processor.onStart(root, ROOT_CONTEXT)

    await processor.shutdown()
    expect(downstream.shutdown).toHaveBeenCalled()
  })

  test('forwards forceFlush and shutdown to the deferred processor', async () => {
    const downstream = makeProcessor()
    const deferred = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 1.0, { deferredProcessor: deferred })

    await processor.forceFlush()
    await processor.shutdown()

    // This processor owns the deferred one, so nothing else can flush or shut it down.
    expect(deferred.forceFlush).toHaveBeenCalledTimes(1)
    expect(deferred.shutdown).toHaveBeenCalledTimes(1)
    // The wrapped processor is still called exactly once for each.
    expect(downstream.forceFlush).toHaveBeenCalledTimes(1)
    expect(downstream.shutdown).toHaveBeenCalledTimes(1)
  })

  test('a throwing callback reaches neither the caller nor the sampling decision', () => {
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, ({ event, span }) => {
      if (span.name === 'broken') {
        throw new Error(`tail failed on ${event}`)
      }
      return span.name === 'keep' && event === 'end' ? 1.0 : 0.0
    })

    const root = makeSpan({ name: 'root' })
    const broken = makeSpan({ name: 'broken', parentSpanContext: root.spanContext(), spanId: 'broken0000000000' })
    const keep = makeSpan({ name: 'keep', parentSpanContext: root.spanContext(), spanId: 'keep000000000000' })

    processor.onStart(root, ROOT_CONTEXT)
    expect(() => {
      processor.onStart(broken, ROOT_CONTEXT)
    }).not.toThrow()
    // The broken span ends while the trace is still buffered, so the callback runs and throws on end too.
    expect(() => {
      processor.onEnd(broken)
    }).not.toThrow()
    processor.onStart(keep, ROOT_CONTEXT)
    expect(downstream.calls).toEqual([])

    processor.onEnd(keep)
    processor.onEnd(root)

    expect(diagError.mock.calls).toEqual([
      ['logfire: tail sampling callback failed', new Error('tail failed on start')],
      ['logfire: tail sampling callback failed', new Error('tail failed on end')],
    ])
    expect(downstream.calls).toEqual([
      { event: 'start', span: root },
      { event: 'start', span: broken },
      { event: 'end', span: broken },
      { event: 'start', span: keep },
      { event: 'end', span: keep },
      { event: 'end', span: root },
    ])
    diagError.mockRestore()
  })

  test('does not run the callback for spans that the callback starts itself', () => {
    const downstream = makeProcessor()
    const checked: string[] = []
    const root = makeSpan({ name: 'root' })
    const logged = makeSpan({ name: 'logged', parentSpanContext: root.spanContext(), spanId: 'logged0000000000' })
    const processor: TailSamplingProcessor = new TailSamplingProcessor(downstream, ({ event, span }) => {
      checked.push(`${span.name} ${event}`)
      // A limit, so that a failure of this test ends.
      if (checked.length < 10) {
        processor.onStart(logged, ROOT_CONTEXT)
        processor.onEnd(logged)
      }
      return event === 'end' ? 1.0 : 0.0
    })

    processor.onStart(root, ROOT_CONTEXT)
    processor.onEnd(root)

    expect(checked).toEqual(['root start', 'root end'])
    // The span logged from the callback is still exported with the trace that was kept.
    expect(downstream.calls.filter(({ event, span }) => event === 'end' && span === logged)).toHaveLength(2)
  })

  test('a processor that fails on one buffered span still receives the others', () => {
    const diagError = vi.spyOn(diag, 'error').mockImplementation(() => undefined)
    const ended: string[] = []
    const failure = new Error('export failed')
    const downstream = makeProcessor()
    vi.mocked(downstream.onEnd).mockImplementation((span) => {
      ended.push(span.name)
      if (span.name === 'broken') {
        throw failure
      }
    })
    const processor = new TailSamplingProcessor(downstream, ({ span }) => (span.name === 'keep' ? 1.0 : 0.0))
    const root = makeSpan({ name: 'root' })
    const broken = makeSpan({ name: 'broken', parentSpanContext: root.spanContext(), spanId: 'broken0000000000' })
    const sibling = makeSpan({ name: 'sibling', parentSpanContext: root.spanContext(), spanId: 'sibling000000000' })
    const keep = makeSpan({ name: 'keep', parentSpanContext: root.spanContext(), spanId: 'keep000000000000' })

    processor.onStart(root, ROOT_CONTEXT)
    for (const span of [broken, sibling]) {
      processor.onStart(span, ROOT_CONTEXT)
      processor.onEnd(span)
    }
    expect(() => {
      processor.onStart(keep, ROOT_CONTEXT)
    }).not.toThrow()

    expect(ended).toEqual(['broken', 'sibling'])
    expect(diagError.mock.calls).toEqual([['logfire: processing a buffered span failed', failure]])
    diagError.mockRestore()
  })

  test('still reaches the deferred processor when the wrapped one rejects', async () => {
    const downstream = makeProcessor()
    const flushFailure = new Error('flush failed')
    const shutdownFailure = new Error('shutdown failed')
    vi.mocked(downstream.forceFlush).mockRejectedValueOnce(flushFailure)
    vi.mocked(downstream.shutdown).mockRejectedValueOnce(shutdownFailure)
    const deferred = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 1.0, { deferredProcessor: deferred })

    // A wrapped processor that cannot flush is exactly when the deferred one still has to, and
    // the failure is still reported rather than swallowed.
    await expect(processor.forceFlush()).rejects.toBe(flushFailure)
    expect(deferred.forceFlush).toHaveBeenCalledTimes(1)

    await expect(processor.shutdown()).rejects.toBe(shutdownFailure)
    expect(deferred.shutdown).toHaveBeenCalledTimes(1)
  })

  test('reports a rejection whose value is undefined, and keeps a first rejection of null', async () => {
    const downstream = makeProcessor()
    vi.mocked(downstream.forceFlush).mockRejectedValueOnce(undefined)
    vi.mocked(downstream.shutdown).mockRejectedValueOnce(new Error('wrapped shutdown failed'))
    const deferred = makeProcessor()
    vi.mocked(deferred.shutdown).mockRejectedValueOnce(null)
    const processor = new TailSamplingProcessor(downstream, () => 1.0, { deferredProcessor: deferred })

    // `undefined` is a legal rejection value; reading the value as the failure sentinel would
    // report this flush as having succeeded.
    await expect(processor.forceFlush()).rejects.toEqual(new Error('undefined'))
    expect(deferred.forceFlush).toHaveBeenCalledTimes(1)

    // A first rejection of `null` wins over the second failure like any other first failure.
    await expect(processor.shutdown()).rejects.toEqual(new Error('null'))
    expect(downstream.shutdown).toHaveBeenCalledTimes(1)
  })

  test('shutdown with deferred pending processor does not double-shutdown the wrapped processor', async () => {
    const downstream = makeProcessor()
    const processor = new TailSamplingProcessor(downstream, () => 0.0, {
      deferredProcessor: new PendingSpanProcessor(downstream, { idGenerator: makeIdGenerator() }),
    })

    await processor.shutdown()

    expect(downstream.shutdown).toHaveBeenCalledTimes(1)
  })
})
