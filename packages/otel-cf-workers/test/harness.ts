/// <reference types="@cloudflare/workers-types" />

import type { IExportTraceServiceRequest } from '@opentelemetry/otlp-transformer/build/src/trace/internal-types'

export const COLLECTOR_URL = 'https://collector.test/v1/traces'

// This package does not depend on the Node.js types.
export const runLater = Reflect.get(globalThis, 'setImmediate') as (callback: () => void) => void

const MAX_CALLS = 2000
const NEVER = deferred<Response>().promise

export interface ExportedSpan {
  attributes: Record<string, unknown>
  name: string
  parentSpanId: string | undefined
  traceId: string
}

type FetchArguments = [input: RequestInfo | URL, init?: RequestInit]

/**
 * Replaces the global `fetch` before the SDK patches it. The SDK patches it once per isolate, so a
 * test file installs one network and changes `respond` between tests.
 */
export class FakeNetwork {
  readonly calls: FetchArguments[] = []
  respond: (...args: FetchArguments) => Promise<Response> = async () => Promise.resolve(new Response('ok'))

  install(): void {
    globalThis.fetch = async (...args: FetchArguments) => {
      this.calls.push(args)
      // A request loop would otherwise exhaust the test process instead of failing its test.
      return this.calls.length > MAX_CALLS ? NEVER : this.respond(...args)
    }
  }

  reset(): void {
    this.calls.length = 0
    this.respond = async () => Promise.resolve(new Response('ok'))
  }

  uploads(): FetchArguments[] {
    return this.calls.filter(([input]) => urlOf(input) === COLLECTOR_URL)
  }

  uploadedSpans(): ExportedSpan[] {
    return this.uploads().flatMap(([, init]) => spansInBody(init?.body as string))
  }
}

export function urlOf(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input)
}

function spansInBody(body: string): ExportedSpan[] {
  const message = JSON.parse(body) as IExportTraceServiceRequest
  return (message.resourceSpans ?? []).flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) =>
      (scope.spans ?? []).map((span) => ({
        attributes: Object.fromEntries(span.attributes.map(({ key, value }) => [key, plainValue(value)])),
        name: span.name,
        parentSpanId: span.parentSpanId as string | undefined,
        traceId: span.traceId as string,
      }))
    )
  )
}

function plainValue(value: object): unknown {
  const [content] = Object.values(value) as unknown[]
  if (typeof content === 'object' && content !== null && 'values' in content) {
    return (content.values as object[]).map(plainValue)
  }
  return content
}

export interface TestContext extends Pick<ExecutionContext, 'passThroughOnException' | 'props' | 'waitUntil'> {
  /** Resolves when everything passed to `waitUntil` has settled, including promises added meanwhile. */
  settled: () => Promise<void>
  waitUntilPromises: Promise<unknown>[]
}

export function createExecutionContext(): TestContext {
  const waitUntilPromises: Promise<unknown>[] = []
  return {
    passThroughOnException: () => undefined,
    props: {},
    settled: async () => settleAll(waitUntilPromises),
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise)
    },
    waitUntilPromises,
  }
}

export async function settleAll(promises: Promise<unknown>[]): Promise<void> {
  let settled = 0
  while (settled < promises.length) {
    settled = promises.length
    // eslint-disable-next-line no-await-in-loop -- a settled promise may have added another one
    await Promise.all(promises)
  }
}

export type AnyHandler = (...args: unknown[]) => Promise<unknown>

export function handlerOf(exported: object, name: string): AnyHandler {
  return (Reflect.get(exported, name) as AnyHandler).bind(exported)
}

export async function sendRequest(
  exported: object,
  request: Request = new Request('https://app.test/'),
  env: unknown = {}
): Promise<Response> {
  const ctx = createExecutionContext()
  const response = (await handlerOf(exported, 'fetch')(request, env, ctx)) as Response
  await ctx.settled()
  return response
}

/** Waits with a real timer. */
export async function sleep(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

/** Lets already queued promise callbacks run without waiting on a timer. */
export async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => {
    runLater(resolve)
  })
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** In-memory stand-in for the runtime's `DurableObjectState`, limited to what the SDK touches. */
export function createObjectState(storage: object = {}): {
  pending: () => number
  settled: () => Promise<void>
  state: DurableObjectState
} {
  const waitUntilPromises: Promise<unknown>[] = []
  let finished = 0
  const finish = () => {
    finished += 1
  }
  return {
    pending: () => waitUntilPromises.length - finished,
    settled: async () => settleAll(waitUntilPromises),
    state: {
      id: { equals: () => false, name: 'room', toString: () => 'room-id' },
      storage,
      waitUntil: (promise: Promise<unknown>) => {
        waitUntilPromises.push(promise)
        promise.then(finish, finish)
      },
    } as unknown as DurableObjectState,
  }
}
