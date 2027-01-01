import { createServer } from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface CollectedRequest {
  body: string
  headers: IncomingHttpHeaders
  path: string
}

export interface LoopbackCollector {
  close: () => Promise<void>
  /** Leaves every request, or every request to `path`, unanswered until the returned function is called. */
  hold: (path?: string) => () => void
  /** Answers every request with 503 and asks the client to retry in a second, until the returned function is called. */
  refuse: () => () => void
  requests: CollectedRequest[]
  /** Whether an upload to `path` contains `text`: protobuf keeps strings as plain UTF-8. */
  received: (path: string, text: string) => boolean
  url: string
}

/** Settings of the machine that runs the tests must not choose where telemetry goes or how it is cut. */
export function clearTelemetryEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('LOGFIRE_') || key.startsWith('OTEL_')) {
      Reflect.deleteProperty(process.env, key)
    }
  }
}

export async function startCollector(): Promise<LoopbackCollector> {
  const requests: CollectedRequest[] = []
  let refusing = false
  let held: { path: string | undefined; released: Promise<void> } | undefined
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    request.on('end', () => {
      requests.push({ body: Buffer.concat(chunks).toString('utf8'), headers: request.headers, path: request.url ?? '' })
      const answer = () => (refusing ? response.writeHead(503, { 'retry-after': '1' }) : response.writeHead(200)).end()
      if (held === undefined || (held.path !== undefined && held.path !== request.url)) {
        answer()
      } else {
        held.released.then(answer, answer)
      }
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    close: async () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve()
        })
        server.closeAllConnections()
      }),
    hold: (path) => {
      let release!: () => void
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      held = { path, released }
      return () => {
        held = undefined
        release()
      }
    },
    received: (path, text) => requests.some((request) => request.path === path && request.body.includes(text)),
    refuse: () => {
      refusing = true
      return () => {
        refusing = false
      }
    },
    requests,
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
  }
}
