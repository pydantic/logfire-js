import { OTLP_EXPORTER_USER_AGENT } from '@pydantic/otel-cf-workers'
import { resolveBaseUrl } from 'logfire'

import { USER_AGENT } from './userAgent'

const MAX_REQUEST_CHARACTERS = 4_000_000

interface TraceEntry {
  resourceSpans: unknown[]
}

// simplified interface from CF
export interface TraceItem {
  logs: { message: unknown[] }[]
}

/**
 * Sends the traces in a batch of tail events to Logfire. A large batch takes several requests. Returns the first
 * response that is not successful, or else the last one, and `undefined` when there was nothing to send or the first
 * failure was a request without a response.
 */
export async function exportTailEventsToLogfire(
  events: TraceItem[],
  env: Record<string, string | undefined>
): Promise<Response | undefined> {
  const token = env['LOGFIRE_TOKEN']?.trim()
  if (token === undefined || token === '') {
    console.warn('No token provided, not sending payload to Logfire')
    return undefined
  }
  const url = `${resolveBaseUrl(env, undefined, token)}/v1/traces`
  let result: Response | undefined
  let failed = false
  for (const body of requestBodies(events)) {
    // One request at a time, so that a large batch does not take every connection the Worker may open.
    // eslint-disable-next-line no-await-in-loop
    const response = await send(url, token, body)
    if (failed) {
      // The caller gets the first failure and never sees this response, whose body would stay open.
      // eslint-disable-next-line no-await-in-loop
      await discard(response)
      continue
    }
    // eslint-disable-next-line no-await-in-loop
    await discard(result)
    result = response
    failed = response?.ok !== true
  }
  return result
}

async function send(url: string, token: string, body: string): Promise<Response | undefined> {
  try {
    const response = await fetch(url, {
      body,
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
        'User-Agent': `${USER_AGENT} ${OTLP_EXPORTER_USER_AGENT}`,
      },
      method: 'POST',
      // The endpoint is configured explicitly, so a redirect is a configuration mistake that should be visible.
      redirect: 'manual',
    })
    if (response.status >= 300 && response.status < 400) {
      console.warn(
        `Logfire responded with a redirect (statusCode: ${String(response.status)}), which is not followed. Set LOGFIRE_BASE_URL to the final URL.`
      )
    }
    return response
  } catch (e) {
    console.error(e)
    return undefined
  }
}

async function discard(response: Response | undefined): Promise<void> {
  await response?.body?.cancel().catch(() => undefined)
}

/** Each trace is one log line of the traced Worker. They are combined up to about `MAX_REQUEST_CHARACTERS`. */
function* requestBodies(events: TraceItem[]): Generator<string> {
  let traces: string[] = []
  let size = 0
  for (const { resourceSpans } of traceEntries(events)) {
    // Without the brackets, so that the lists of several traces join into one.
    const spans = JSON.stringify(resourceSpans).slice(1, -1)
    if (traces.length > 0 && size + spans.length > MAX_REQUEST_CHARACTERS) {
      yield requestBody(traces)
      traces = []
      size = 0
    }
    traces.push(spans)
    size += spans.length
  }
  if (traces.length > 0) {
    yield requestBody(traces)
  }
}

function requestBody(traces: string[]): string {
  return `{"resourceSpans":[${traces.filter((spans) => spans !== '').join(',')}]}`
}

function* traceEntries(events: TraceItem[]): Generator<TraceEntry> {
  for (const event of events) {
    for (const log of event.logs) {
      if (Array.isArray(log.message)) {
        yield* log.message.filter(isTraceEntry)
      }
    }
  }
}

function isTraceEntry(entry: unknown): entry is TraceEntry {
  return typeof entry === 'object' && entry !== null && 'resourceSpans' in entry && Array.isArray(entry.resourceSpans)
}
