import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vite-plus/test'

const PACKAGE_ROOT = resolve(import.meta.dirname, '../..')
const SDK_ENTRYPOINT = resolve(PACKAGE_ROOT, 'dist/index.js')
// Windows has no SIGTERM handlers: kill() ends the child before any listener runs.
const isWindows = process.platform === 'win32'
const HANG_LIMIT_MILLIS = 10_000

const PRELUDE = `
  import { appendFileSync } from 'node:fs'
  import * as logfire from ${JSON.stringify(SDK_ENTRYPOINT)}
  const record = (value) => appendFileSync(process.env.RECORDS_PATH, value + '\\n')
  const recorder = {
    onStart() {},
    onEnd(span) { record('span:' + span.name) },
    async forceFlush() { record('flushed') },
    async shutdown() { record('closed') },
  }
  const base = { additionalSpanProcessors: [recorder], metrics: false, nodeAutoInstrumentations: {}, serviceName: 'process-itest' }
`

interface ChildResult {
  code: number | null
  records: string[]
  signal: NodeJS.Signals | null
}

const cleanups: (() => Promise<void> | void)[] = []

/** Runs `script` and sends SIGTERM once it has recorded `ready`. */
async function runChild(script: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<ChildResult> {
  const dir = mkdtempSync(join(tmpdir(), 'logfire-node-process-lifecycle-'))
  cleanups.push(() => {
    rmSync(dir, { force: true, recursive: true })
  })
  const recordsPath = join(dir, 'records.txt')
  const read = (): string[] => {
    try {
      return readFileSync(recordsPath, 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  // Only what Node needs to run: inherited LOGFIRE_* or OTEL_* settings would change where telemetry goes.
  const child = spawn(process.execPath, ['--input-type=module', '-e', PRELUDE + script], {
    cwd: PACKAGE_ROOT,
    env: { PATH: process.env['PATH'], RECORDS_PATH: recordsPath, ...extraEnv },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  let terminated = false
  const poll = setInterval(() => {
    if (!terminated && read().includes('ready')) {
      terminated = true
      child.kill('SIGTERM')
    }
  }, 25)
  const hang = setTimeout(() => {
    child.kill('SIGKILL')
  }, HANG_LIMIT_MILLIS)
  return new Promise((resolveResult) => {
    child.on('exit', (code, signal) => {
      clearInterval(poll)
      clearTimeout(hang)
      resolveResult({ code, records: read(), signal })
    })
  })
}

describe('process lifecycle', () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      // eslint-disable-next-line no-await-in-loop -- each cleanup closes one resource
      await cleanup()
    }
  })

  it.skipIf(isWindows).each(['before', 'after'])(
    'terminates on SIGTERM when signal-exit was loaded %s configure()',
    async (order) => {
      const load = `const { onExit } = await import('signal-exit'); onExit((code, signal) => { record('exit handler:' + signal) })`
      const configure = `logfire.configure({ ...base, sendToLogfire: false })`
      const result = await runChild(`
        ${order === 'before' ? `${load}\n${configure}` : `${configure}\n${load}`}
        logfire.info('work')
        setInterval(() => undefined, 1_000)
        record('ready')
      `)

      expect(result).toEqual({
        code: null,
        records: ['span:work', 'ready', 'flushed', 'closed', 'exit handler:SIGTERM'],
        signal: 'SIGTERM',
      })
    },
    30_000
  )

  it.skipIf(isWindows)(
    'leaves termination to an application SIGTERM handler that runs beside signal-exit',
    async () => {
      const result = await runChild(`
        const { onExit } = await import('signal-exit')
        onExit(() => undefined)
        logfire.configure({ ...base, sendToLogfire: false })
        const server = setInterval(() => undefined, 1_000)
        process.on('SIGTERM', () => {
          record('draining')
          clearInterval(server)
        })
        record('ready')
      `)

      expect(result.records.filter((entry) => entry === 'draining')).toEqual(['draining'])
      expect(result.code).toBe(0)
    },
    30_000
  )

  it.skipIf(isWindows).each(['a registered variable', 'variables options only'])(
    'lets the process end after an application SIGTERM handler drains while updates stream for %s',
    async (use) => {
      const registered = use === 'a registered variable'
      let streams = 0
      const server = createServer((request, response) => {
        if (request.url === '/v1/variable-updates/') {
          streams++
          response.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\n\n')
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            variables: {
              limit: {
                labels: { on: { serialized_value: '5', version: 1 } },
                name: 'limit',
                overrides: [],
                rollout: { labels: { on: 1 } },
              },
            },
          })
        )
      })
      await new Promise<void>((done) => {
        server.listen(0, '127.0.0.1', done)
      })
      cleanups.push(() => {
        server.closeAllConnections()
        server.close()
      })
      const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`

      const result = await runChild(
        `
        import { defineVar } from ${JSON.stringify(resolve(PACKAGE_ROOT, 'dist/vars.js'))}
        logfire.configure({ ...base, sendToLogfire: false, ${registered ? '' : 'variables: {},'} })
        const limit = ${registered ? "defineVar('limit', { default: 1 })" : 'undefined'}
        record('limit:' + (await limit?.get())?.value)
        const work = setInterval(() => undefined, 1_000)
        process.on('SIGTERM', async () => {
          await new Promise((resolve) => setTimeout(resolve, 200))
          record('limit while draining:' + (await limit?.get())?.value)
          clearInterval(work)
        })
        ${registered ? '' : 'await new Promise((resolve) => setTimeout(resolve, 300))'}
        record('ready')
      `,
        { LOGFIRE_API_KEY: 'test-key', LOGFIRE_BASE_URL: url }
      )

      expect(streams).toBeGreaterThan(0)
      expect(result.records.filter((entry) => entry.startsWith('limit'))).toEqual(
        registered ? ['limit:5', 'limit while draining:5'] : ['limit:undefined', 'limit while draining:undefined']
      )
      expect({ code: result.code, signal: result.signal }).toEqual({ code: 0, signal: null })
    },
    30_000
  )

  it('reports an unhandled rejection once when exporting causes another one', async () => {
    const result = await runChild(`
      const rejecting = { ...recorder, async forceFlush() { record('flushed'); Promise.reject(new Error('from the flush')) } }
      logfire.configure({ ...base, additionalSpanProcessors: [rejecting], sendToLogfire: false })
      Promise.reject(new Error('from the application'))
      setTimeout(() => process.exit(0), 1_000)
    `)

    // The first records are enough, and keep the output of a failure short.
    expect(result.records.slice(0, 5)).toEqual(['span:Unhandled promise rejection', 'flushed'])
  }, 30_000)
})
