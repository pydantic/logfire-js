import * as logfire from '../../dist/index.js'

interface AcceptanceState {
  error?: string
  phase: 'starting' | 'exchanging' | 'ready' | 'complete' | 'failed'
  routeClock: boolean
  userAgent: string
}

declare global {
  interface Window {
    logfireRouteClockWebVitalsState: AcceptanceState
  }
}

const routes: Record<string, string> = { '/auth/callback': '/auth/callback', '/projects/1': '/projects/:id' }
const params = new URL(location.href).searchParams
const routeClock = params.get('enabled') !== 'false'
// In the landing mode, the callback page adds its largest element in the task that redirects, so
// the element paints after the handoff.
const landingElement = params.get('mode') === 'landing'
// In the microtask mode, the destination renders in a microtask after the URL change, as Vue does.
const microtaskRender = params.get('mode') === 'microtask'
const state: AcceptanceState = { phase: 'starting', routeClock, userAgent: navigator.userAgent }
window.logfireRouteClockWebVitalsState = state

run().catch(fail)

async function run(): Promise<void> {
  const cleanup = logfire.configure({
    batchSpanProcessorConfig: { maxExportBatchSize: 64, scheduledDelayMillis: 50 },
    rum: {
      session: { getRouteName: () => routes[location.pathname] },
      webVitals: { routeClock },
    },
    traceUrl: '/traces',
  })
  const content = document.querySelector<HTMLElement>('#content')
  const finish = document.querySelector<HTMLButtonElement>('#finish')
  if (content === null || finish === null) {
    throw new Error('fixture elements are missing')
  }

  // The callback page holds the screen while it exchanges the code, then redirects without input.
  state.phase = 'exchanging'
  updateStatus()
  await delay(600)
  if (landingElement) {
    const splash = document.createElement('p')
    splash.textContent = 'Signing in '.repeat(400)
    content.replaceChildren(splash)
  }
  history.replaceState({}, '', '/projects/1')
  if (microtaskRender) {
    await Promise.resolve()
  } else {
    // The destination loads its own data before it paints content.
    await delay(300)
  }
  const heading = document.createElement('h1')
  heading.textContent = 'Project 1'
  if (landingElement) {
    content.appendChild(heading)
  } else {
    const body = document.createElement('p')
    body.textContent = 'Live records '.repeat(400)
    content.replaceChildren(heading, body)
  }
  state.phase = 'ready'
  updateStatus()

  // A trusted click ends LCP observation, and the shutdown flushes the reports.
  finish.addEventListener('click', () => {
    window.setTimeout(() => {
      cleanup()
        .then(async () => {
          state.phase = 'complete'
          updateStatus()
          await publishState()
        })
        .catch(fail)
    }, 500)
  })
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => {
    window.setTimeout(resolve, ms)
  })
}

function updateStatus(): void {
  const status = document.querySelector('#status')
  if (status !== null) {
    status.textContent = state.phase
  }
}

async function publishState(): Promise<void> {
  await fetch('/receipts/state', {
    body: JSON.stringify(state),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
}

function fail(error: unknown): void {
  state.error = error instanceof Error ? (error.stack ?? error.message) : String(error)
  state.phase = 'failed'
  updateStatus()
  publishState().catch(() => undefined)
}
