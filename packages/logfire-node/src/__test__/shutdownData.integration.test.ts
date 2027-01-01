// Runs the real NodeSDK and instrumentations against loopback servers: what shutdown() and configure() must still send.
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'

import { trace } from '@opentelemetry/api'
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node'
import type { Instrumentation } from '@opentelemetry/instrumentation'
import type http from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { configure, forceFlush, info, shutdown, span } from '../index'
import type { LoopbackCollector } from './loopbackCollector'
import { clearTelemetryEnv, startCollector } from './loopbackCollector'

const RUNTIME_NODE = '@opentelemetry/instrumentation-runtime-node'
const HTTP = '@opentelemetry/instrumentation-http'
const UNDICI = '@opentelemetry/instrumentation-undici'
const RUNTIME_GAUGES = ['nodejs.eventloop.utilization', 'nodejs.eventloop.time', 'v8js.memory.heap.used']
// Only a finished client span has it; the pending span sent at its start does not.
const RESPONSE_ATTRIBUTE = 'http.response.status_code'

const common = { advanced: { processHooks: false }, serviceName: 'shutdown-itest' }
const local = { ...common, metrics: false as const, sendToLogfire: false }

function sendingTo(collector: LoopbackCollector) {
  return { ...common, advanced: { baseUrl: collector.url, processHooks: false }, token: 'token' }
}

function instrumentation(name: typeof HTTP | typeof RUNTIME_NODE | typeof UNDICI): Instrumentation {
  const automatic = getNodeAutoInstrumentations()
  const instance = automatic.find(({ instrumentationName }) => instrumentationName === name)
  // Each one is active from its constructor on.
  for (const other of automatic) {
    if (other !== instance) {
      other.disable()
    }
  }
  if (instance === undefined) {
    throw new Error(`${name} is not in the automatic set`)
  }
  return instance
}

function received(collector: LoopbackCollector, path: string, texts: string[]): string[] {
  return texts.filter((text) => collector.received(path, text))
}

describe('data that shutdown() and configure() still send', () => {
  let app: LoopbackCollector
  let collector: LoopbackCollector

  beforeEach(async () => {
    clearTelemetryEnv()
    app = await startCollector()
    collector = await startCollector()
  })

  afterEach(async () => {
    await shutdown().catch(() => undefined)
    await app.close()
    await collector.close()
  })

  async function startRequest(path = '/app-work'): Promise<Promise<string>[]> {
    const response = fetch(`${app.url}${path}`).then(async (answer) => answer.text())
    await vi.waitFor(() => {
      expect(app.requests.some((request) => request.path === path)).toBe(true)
    })
    // In an array, so that awaiting this function does not await the response.
    return [response]
  }

  it.each([{ flush: true }, { flush: false }])('sends the runtime gauges in shutdown(%j)', async (options) => {
    configure(sendingTo(collector))
    await shutdown(options)

    expect(received(collector, '/v1/metrics', RUNTIME_GAUGES)).toEqual(RUNTIME_GAUGES)
  })

  it('sends the runtime gauges of a replaced configuration', async () => {
    configure(sendingTo(collector))
    configure(local)

    await vi.waitFor(() => {
      expect(received(collector, '/v1/metrics', RUNTIME_GAUGES)).toEqual(RUNTIME_GAUGES)
    })
  })

  it('stops the runtime instrumentation when shutdown() has finished', async () => {
    const runtimeNode = instrumentation(RUNTIME_NODE)
    const disable = vi.spyOn(runtimeNode, 'disable')
    configure({ ...sendingTo(collector), instrumentations: [runtimeNode] })
    await shutdown()

    expect(disable).toHaveBeenCalledTimes(1)
  })

  it('keeps a runtime instrumentation that a later configuration took back into use', async () => {
    const runtimeNode = instrumentation(RUNTIME_NODE)
    const disable = vi.spyOn(runtimeNode, 'disable')
    const notReused = instrumentation(RUNTIME_NODE)
    const disableNotReused = vi.spyOn(notReused, 'disable')
    const release = collector.hold()
    configure({ ...sendingTo(collector), instrumentations: [runtimeNode, notReused] })
    configure(local)
    await vi.waitFor(() => {
      expect(collector.received('/v1/metrics', 'v8js')).toBe(true)
    })
    configure({ ...sendingTo(app), instrumentations: [runtimeNode] })
    release()
    // The first configuration disables both in one step, once it has shut down.
    await vi.waitFor(() => {
      expect(disableNotReused).toHaveBeenCalledTimes(1)
    })
    expect(disable).not.toHaveBeenCalled()

    await shutdown()
    expect(received(app, '/v1/metrics', RUNTIME_GAUGES)).toEqual(RUNTIME_GAUGES)
  })

  it('sends the span and duration of a request that completes while shutdown() flushes', async () => {
    configure(sendingTo(collector))
    const answer = app.hold()
    const [response] = await startRequest()
    const release = collector.hold('/v1/traces')
    span('queued', { callback: () => undefined })

    const done = shutdown()
    await vi.waitFor(() => {
      expect(collector.received('/v1/traces', 'queued')).toBe(true)
    })
    answer()
    await response
    await delay(20)
    release()
    await done

    expect(collector.received('/v1/traces', RESPONSE_ATTRIBUTE)).toBe(true)
    expect(collector.received('/v1/metrics', 'http.client.request.duration')).toBe(true)
  })

  it('sends the span of such a request in time when the metrics endpoint does not answer', async () => {
    configure(sendingTo(collector))
    const answer = app.hold()
    const [response] = await startRequest()
    const release = collector.hold('/v1/metrics')

    const done = shutdown({ timeoutMillis: 1000 }).catch((e: unknown) => e)
    await vi.waitFor(() => {
      expect(collector.received('/v1/metrics', 'shutdown-itest')).toBe(true)
    })
    answer()
    await response
    const error = await done
    const sentInTime = collector.received('/v1/traces', RESPONSE_ATTRIBUTE)
    release()

    expect(error).toBeInstanceOf(Error)
    expect(sentInTime).toBe(true)
  })

  it('adds no trace context, baggage or metric to what a span processor requests while shutdown() flushes', async () => {
    const processor: SpanProcessor = {
      forceFlush: async () => {
        await fetch(`${app.url}/own-upload`).then(async (answer) => answer.text())
      },
      onEnd: () => undefined,
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    configure({ ...sendingTo(collector), additionalSpanProcessors: [processor] })
    await trace.getTracer('app').startActiveSpan('main', async (main) => {
      await shutdown()
      main.end()
    })

    expect(app.requests.map(({ headers, path }) => [path, headers['traceparent'], headers['baggage']])).toEqual([
      ['/own-upload', undefined, undefined],
    ])
    expect(collector.received('/v1/metrics', 'http.client.request.duration')).toBe(false)
  })

  it.each(['during', 'after'])('traces requests again with an undici instrumentation reused %s shutdown()', async (when) => {
    const undici = instrumentation(UNDICI)
    configure({ ...sendingTo(collector), instrumentations: [undici] })
    const done = shutdown()
    if (when === 'after') {
      await done
    }
    configure({ ...sendingTo(collector), instrumentations: [undici] })
    await done
    const [response] = await startRequest('/reused')
    await response
    await delay(20)
    await forceFlush()

    expect(app.requests[0]?.headers['traceparent']).toBeDefined()
    expect(collector.received('/v1/traces', RESPONSE_ATTRIBUTE)).toBe(true)
  })

  it('traces no request after shutdown()', async () => {
    const undici = instrumentation(UNDICI)
    configure({ ...local, instrumentations: [undici] })
    await shutdown()
    const [response] = await startRequest('/after')
    await response

    expect(app.requests[0]?.headers['traceparent']).toBeUndefined()
    expect(undici.getConfig().enabled).toBe(true)
  })

  async function serve(): Promise<{ close: () => void; url: string }> {
    // Not imported: the instrumentation patches the module as `require` returns it.
    const { createServer } = createRequire(import.meta.url)('node:http') as typeof http
    const server = createServer((request, response) => {
      info('handled {path}', { path: request.url })
      response.end()
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const close = () => {
      server.close()
    }
    return { close, url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` }
  }

  it('applies the request settings of the application to requests that arrive while shutdown() flushes', async () => {
    const httpInstrumentation = instrumentation(HTTP)
    const ignoreIncomingRequestHook = (request: { url?: string }) => request.url?.startsWith('/private') === true
    httpInstrumentation.setConfig({ ignoreIncomingRequestHook } as never)
    configure({ ...sendingTo(collector), instrumentations: [httpInstrumentation], metrics: false })
    const served = await serve()
    const release = collector.hold('/v1/traces')
    span('queued', { callback: () => undefined })

    const done = shutdown()
    await vi.waitFor(() => {
      expect(collector.received('/v1/traces', 'queued')).toBe(true)
    })
    const unsampled = { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00' }
    await fetch(`${served.url}/private/arrived`)
    await fetch(`${served.url}/unsampled/arrived`, { headers: unsampled })
    await fetch(`${served.url}/public/arrived`)
    release()
    await done
    served.close()

    const paths = ['/private/arrived', '/unsampled/arrived', '/public/arrived']
    expect(received(collector, '/v1/traces', paths)).toEqual(['/public/arrived'])
  })

  it('traces no outgoing http request that starts while shutdown() flushes, and puts the hook back', async () => {
    const httpInstrumentation = instrumentation(HTTP)
    const ignoreOutgoingRequestHook = () => false
    httpInstrumentation.setConfig({ ignoreOutgoingRequestHook } as never)
    const { get } = createRequire(import.meta.url)('node:http') as typeof http
    const processor: SpanProcessor = {
      forceFlush: async () =>
        new Promise((resolve) => {
          get(`${app.url}/own-upload`, (response) => {
            response.resume().on('end', resolve)
          })
        }),
      onEnd: () => undefined,
      onStart: () => undefined,
      shutdown: async () => Promise.resolve(),
    }
    configure({ ...local, additionalSpanProcessors: [processor], instrumentations: [httpInstrumentation] })
    await shutdown()

    expect(app.requests.map(({ headers, path }) => [path, headers['traceparent']])).toEqual([['/own-upload', undefined]])
    expect(httpInstrumentation.getConfig()).toMatchObject({ enabled: true, ignoreOutgoingRequestHook })
  })
})
