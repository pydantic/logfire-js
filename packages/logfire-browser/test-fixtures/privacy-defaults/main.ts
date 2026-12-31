import * as logfire from '../../dist/index.js'

type Scenario = 'default' | 'images-only' | 'opt-in'
type Phase = 'starting' | 'running' | 'complete' | 'failed'

interface AcceptanceState {
  error?: string
  phase: Phase
  scenario: Scenario
}

declare global {
  interface Window {
    __logfirePrivacyDefaults: AcceptanceState
  }
}

const scenario: Scenario = window.location.pathname.startsWith('/opt-in/')
  ? 'opt-in'
  : window.location.pathname.startsWith('/images-only/')
    ? 'images-only'
    : 'default'
const state: AcceptanceState = { phase: 'starting', scenario }
Reflect.set(window, '__logfirePrivacyDefaults', state)

let replayRuntime: { flush(): Promise<void> } | undefined
let markReplayReady!: () => void
const replayReady = new Promise<void>((resolve) => {
  markReplayReady = resolve
})

const rawPageAttributes = (url: URL) => ({ full: url.href, path: url.pathname })
const cleanup = logfire.configure({
  autoInstrumentations: false,
  batchSpanProcessorConfig: {
    maxExportBatchSize: 8,
    scheduledDelayMillis: 100,
  },
  rum: {
    session: scenario === 'opt-in' ? { urlAttributes: rawPageAttributes } : true,
  },
  serviceName: `privacy-defaults-${scenario}`,
  sessionReplay: {
    ...(scenario === 'opt-in'
      ? {
          captureConsole: true,
          maskAllText: false,
          redactUrlPatterns: [],
        }
      : scenario === 'images-only'
        ? { maskAllImages: true, maskAllText: false }
        : {}),
    flushIntervalMs: 60_000,
    ignoreUrlPatterns: [/\/receipts(?:\/|$)/u],
    minSessionDurationMs: 0,
    load: async () => {
      const replayModule = await import('lf-privacy-recorder')
      return {
        startSessionReplay(config) {
          const runtime = replayModule.startSessionReplay(config)
          replayRuntime = runtime
          markReplayReady()
          return runtime
        },
      }
    },
    replayUrl: '/client-replay',
    sessionSampleRate: 1,
  },
  traceUrl: '/client-traces',
})

run().catch(fail)

async function run(): Promise<void> {
  await replayReady
  await delay(100)
  await fetch('/receipts/reset', { method: 'POST' })
  state.phase = 'running'
  setStatus('running')

  logfire.info('privacy-defaults-page-span', { 'acceptance.scenario': scenario })
  await delay(50)

  const mutatedText = document.querySelector('#mutated-text')
  if (mutatedText === null) {
    throw new Error('missing mutation target')
  }
  mutatedText.textContent = 'mutated-visible-secret'
  await delay(50)

  const input = document.querySelector<HTMLInputElement>('#private-input')
  if (input === null) {
    throw new Error('missing input target')
  }
  const checkbox = document.querySelector<HTMLInputElement>('#private-checkbox')
  if (checkbox === null) {
    throw new Error('missing checkbox')
  }
  checkbox.click()
  checkbox.checked = false
  checkbox.setAttribute('checked', '')
  input.value = 'input-event-secret'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await delay(50)

  const hiddenInput = document.querySelector<HTMLInputElement>('#hidden-input')
  const image = document.querySelector<HTMLImageElement>('#private-image')
  if (hiddenInput === null || image === null) {
    throw new Error('missing attribute targets')
  }
  hiddenInput.value = 'hidden-event-secret'
  document.getElementById('private-meta')?.setAttribute('content', 'metadata-mutation-secret')
  document.getElementById('private-frame')?.setAttribute('srcdoc', '<p>frame-mutation-secret</p>')
  document.getElementById('private-link')?.setAttribute('ping', '/track?code=ping-mutation-secret')
  image.setAttribute('title', 'title-mutation-secret')
  image.style.backgroundImage = "url('/api/image?mutation_style_secret=visible')"
  image.setAttribute('src', '/api/image?mutation_src_secret=visible')
  // Images added before they load have no natural size to record yet. One gets its source from
  // `srcset` alone, at 2x density.
  image.insertAdjacentHTML(
    'afterend',
    '<img id="late-image" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAEElEQVR42mM4IScHRwzIHABvCggh7qR9+QAAAABJRU5ErkJggg=="><img id="srcset-image" srcset="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAEElEQVR42mM4IScHRwzIHABvCggh7qR9+QAAAABJRU5ErkJggg== 2x">'
  )
  const lateImage = document.querySelector<HTMLImageElement>('#late-image')
  const srcsetImage = document.querySelector<HTMLImageElement>('#srcset-image')
  if (lateImage === null || srcsetImage === null) {
    throw new Error('missing late images')
  }
  await Promise.all([lateImage.decode(), srcsetImage.decode()])
  await delay(50)
  // Playback must follow a later size change rather than keep the recorded size.
  lateImage.setAttribute('width', '8')
  await delay(50)

  await changeStylesheets()

  console.warn('privacy-console-secret', { scenario })
  await fetch('/api/fetch?fetch_secret=visible#fetch_fragment=visible')
  await xhr('/api/xhr?xhr_secret=visible#xhr_fragment=visible')

  history.pushState({}, '', `/${scenario}/pushed?push_secret=visible#push_fragment=visible`)
  await delay(50)
  history.replaceState({}, '', `/${scenario}/replaced?replace_secret=visible#replace_fragment=visible`)
  await delay(50)
  await traverseBack()
  await delay(100)

  await replayRuntime?.flush()
  await cleanup()
  state.phase = 'complete'
  setStatus('complete')
}

// Each change reaches the recording through a different rrweb path, and carries its own marker.
async function changeStylesheets(): Promise<void> {
  const mutableStyle = document.querySelector('#mutable-style')
  if (mutableStyle === null) {
    throw new Error('missing mutable style')
  }
  mutableStyle.textContent = '.added-text-image { background-image: url("/api/image?css_added_text_secret=visible"); }'
  await delay(50)
  const text = mutableStyle.firstChild
  if (!(text instanceof Text)) {
    throw new Error('missing mutable style text')
  }
  text.data = '.text-mutation-image { background-image: url("/api/image?css_text_mutation_secret=visible"); }'
  await delay(50)

  // A stylesheet that a script links later, such as a lazy CSS chunk, reaches rrweb once it loads.
  const lateLink = document.createElement('link')
  lateLink.rel = 'stylesheet'
  lateLink.href = '/late-styles.css'
  const lateLinkLoaded = new Promise((resolve, reject) => {
    lateLink.addEventListener('load', resolve)
    lateLink.addEventListener('error', reject)
  })
  document.head.appendChild(lateLink)
  await lateLinkLoaded
  await delay(50)

  const addedStyle = document.createElement('style')
  addedStyle.textContent = '.added-sheet-image { background-image: url("/api/image?css_added_sheet_secret=visible"); }'
  document.head.appendChild(addedStyle)
  await delay(50)
  const sheet = addedStyle.sheet
  if (sheet === null) {
    throw new Error('missing added stylesheet')
  }
  sheet.insertRule('.inserted-rule-image { background-image: url("/api/image?css_inserted_rule_secret=visible"); color: rgb(7, 8, 9); }', 0)
  const insertedRule = sheet.cssRules[0]
  if (!(insertedRule instanceof CSSStyleRule)) {
    throw new Error('missing inserted rule')
  }
  insertedRule.style.setProperty('background-image', 'url("/api/image?css_declaration_secret=visible")')
  await delay(50)

  const adopted = new CSSStyleSheet()
  adopted.replaceSync('.adopted-image { background-image: url("/api/image?css_adopted_secret=visible"); }')
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, adopted]
  await delay(50)
  adopted.replaceSync('.replaced-image { background-image: url("/api/image?css_replace_sync_secret=visible"); }')
  await delay(50)
  await adopted.replace(
    '.replaced-image { background-image: url("/api/image?css_replace_async_secret=visible"); } #adopted-target { color: rgb(4, 5, 6); }'
  )
  await delay(50)
}

async function traverseBack(): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('timed out waiting for popstate'))
    }, 2_000)
    window.addEventListener(
      'popstate',
      () => {
        clearTimeout(timeout)
        resolve()
      },
      { once: true }
    )
    history.back()
  })
}

async function xhr(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('POST', url)
    request.addEventListener('load', () => {
      resolve()
    })
    request.addEventListener('error', () => {
      reject(new Error(`XHR failed: ${url}`))
    })
    request.send('fixture-body')
  })
}

function fail(error: unknown): void {
  state.error = error instanceof Error ? (error.stack ?? error.message) : String(error)
  state.phase = 'failed'
  setStatus('failed')
}

async function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

function setStatus(value: string): void {
  const status = document.querySelector('#status')
  if (status !== null) {
    status.textContent = value
  }
}
