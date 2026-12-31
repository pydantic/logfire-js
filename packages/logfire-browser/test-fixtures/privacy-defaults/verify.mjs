/* eslint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/restrict-template-expressions, typescript/strict-boolean-expressions */
import { gunzipSync } from 'node:zlib'

const scenario = process.argv[2]
assert(scenario === 'default' || scenario === 'images-only' || scenario === 'opt-in', 'usage: verify.mjs default|images-only|opt-in')
const snapshot = await pollForEvidence(Date.now() + 10_000)

// Each stylesheet marker names the rrweb path that must carry it. A marker that rrweb never recorded
// fails the opt-in check, so a masked scenario cannot pass because a path was not exercised.
const stylesheetMarkerPaths = {
  css_added_sheet_secret: 'mutation',
  css_added_text_secret: 'mutation',
  css_adopted_secret: 'adopted',
  css_declaration_secret: 'declaration',
  css_inserted_rule_secret: 'rule',
  css_late_link_secret: 'mutation',
  css_linked_secret: 'snapshot',
  css_replace_async_secret: 'rule',
  css_replace_sync_secret: 'rule',
  css_snapshot_secret: 'snapshot',
  css_text_mutation_secret: 'mutation',
}
const eventSourcePaths = { 0: 'mutation', 8: 'rule', 13: 'declaration', 15: 'adopted' }
const eventPath = (event) => (event?.type === 2 ? 'snapshot' : (eventSourcePaths[event?.data?.source] ?? 'other'))
const pathsWith = (predicate) =>
  [...new Set(snapshot.events.filter((event) => collectStrings(event).some(predicate)).map(eventPath))].sort()
const stylesheetPlaceholder =
  'url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mO4cuUGAAUAAoG6haGKAAAAAElFTkSuQmCC")'
const keptStylesheetValues = ['font_kept=visible', 'url("#fixture-filter")', "xmlns='http://www.w3.org/2000/svg'/%3E"]
if (scenario === 'opt-in') {
  for (const [marker, path] of Object.entries(stylesheetMarkerPaths)) {
    assertDeepEqual(
      `${marker} paths`,
      pathsWith((text) => text.includes(marker)),
      [path]
    )
  }
} else {
  for (const marker of Object.keys(stylesheetMarkerPaths)) {
    assertDeepEqual(
      `${marker} paths`,
      pathsWith((text) => text.includes(marker)),
      []
    )
  }
  assertDeepEqual(
    'stylesheet placeholder paths',
    pathsWith((text) => text.includes(stylesheetPlaceholder)),
    ['adopted', 'declaration', 'mutation', 'rule', 'snapshot']
  )
  for (const value of keptStylesheetValues) {
    assertDeepEqual(
      `${value} paths`,
      pathsWith((text) => text.includes(value)),
      ['snapshot']
    )
  }
}
if (scenario === 'images-only') {
  // rrweb masks a text mutation itself when all text is masked, so only this scenario reaches the
  // recorder with stylesheet text in `texts`.
  const maskedTexts = snapshot.events
    .filter((event) => event?.type === 3 && event?.data?.source === 0)
    .flatMap((event) => event.data.texts ?? [])
    .filter((text) => typeof text.value === 'string' && text.value.includes(stylesheetPlaceholder))
  assertEqual('masked stylesheet text mutations', maskedTexts.length, 1)
  console.log(JSON.stringify({ replayReceipts: snapshot.replays.length, scenario }, null, 2))
  process.exit(0)
}
const expectedBase = `http://127.0.0.1:4178/${scenario}/`
const rawPage = `${expectedBase}?page_secret=${scenario}-page-secret#${scenario}-fragment-secret`
const expectedPage = scenario === 'default' ? expectedBase : rawPage
const rawFetch = '/api/fetch?fetch_secret=visible#fetch_fragment=visible'
const rawXhr = '/api/xhr?xhr_secret=visible#xhr_fragment=visible'
const rawPush = `http://127.0.0.1:4178/${scenario}/pushed?push_secret=visible#push_fragment=visible`
const rawReplace = `http://127.0.0.1:4178/${scenario}/replaced?replace_secret=visible#replace_fragment=visible`
const expectedFetch = scenario === 'default' ? 'http://127.0.0.1:4178/api/fetch' : rawFetch
const expectedXhr = scenario === 'default' ? 'http://127.0.0.1:4178/api/xhr' : rawXhr
const expectedPush = scenario === 'default' ? `http://127.0.0.1:4178/${scenario}/pushed` : rawPush
const expectedReplace = scenario === 'default' ? `http://127.0.0.1:4178/${scenario}/replaced` : rawReplace

const pageSpans = snapshot.spans.filter((span) => span.name === 'privacy-defaults-page-span')
assertEqual('manual page spans', pageSpans.length, 1)
assertEqual('page url.full', spanAttribute(pageSpans[0], 'logfire.page.url.full'), expectedPage)
assertEqual('page url.path', spanAttribute(pageSpans[0], 'logfire.page.url.path'), `/${scenario}/`)

const metaUrls = snapshot.events
  .filter((event) => event?.type === 4 && typeof event?.data?.href === 'string')
  .map((event) => event.data.href)
assertDeepEqual('rrweb Meta URLs', [...new Set(metaUrls)], [expectedPage])

const customEvents = snapshot.events.filter((event) => event?.type === 5)
const consoleEvents = customEvents.filter((event) => event?.data?.tag === 'logfire.console')
const networkEvents = customEvents.filter((event) => event?.data?.tag === 'logfire.network')
const navigationEvents = customEvents.filter((event) => event?.data?.tag === 'logfire.navigation')
assertEqual('network event count', networkEvents.length, 2)
assertEqual('navigation event count', navigationEvents.length, 3)
assertDeepEqual('network methods', networkEvents.map((event) => event.data.payload.method).sort(), ['GET', 'POST'])
assert(
  networkEvents.every((event) => event.data.payload.status === 200),
  'network status was not preserved'
)
assertDeepEqual('navigation kinds', navigationEvents.map((event) => event.data.payload.kind).sort(), ['pop', 'push', 'replace'])
assertEqual('fetch URL', eventByPayload(networkEvents, 'method', 'GET').data.payload.url, expectedFetch)
assertEqual('XHR URL', eventByPayload(networkEvents, 'method', 'POST').data.payload.url, expectedXhr)
assertEqual('push URL', eventByPayload(navigationEvents, 'kind', 'push').data.payload.url, expectedPush)
assertEqual('replace URL', eventByPayload(navigationEvents, 'kind', 'replace').data.payload.url, expectedReplace)
assertEqual('pop URL', eventByPayload(navigationEvents, 'kind', 'pop').data.payload.url, expectedPage)

const envelopeUrls = [...new Set(snapshot.replays.flatMap((replay) => replay.meta?.urls ?? []))]
assertDeepEqual('replay envelope meta.urls', envelopeUrls, [expectedPage, expectedPush, expectedReplace])

const fullSnapshot = snapshot.events.find((event) => event?.type === 2)
assert(fullSnapshot !== undefined, 'missing rrweb full snapshot')
const initialTextNode = findElementById(fullSnapshot.data?.node, 'initial-text')
const privateInputNode = findElementById(fullSnapshot.data?.node, 'private-input')
assert(initialTextNode !== undefined, 'missing initial text element in full snapshot')
assert(privateInputNode !== undefined, 'missing private input in full snapshot')
const initialText = collectText([initialTextNode])
const mutationText = collectText(snapshot.events.filter((event) => event?.type === 3))
const initialInputValue = privateInputNode.attributes?.value
assert(typeof initialInputValue === 'string' && /^\*+$/u.test(initialInputValue), 'initial input value was not masked')
const hiddenInputNode = findElementById(fullSnapshot.data?.node, 'hidden-input')
const imageNode = findElementById(fullSnapshot.data?.node, 'private-image')
assert(hiddenInputNode !== undefined, 'missing hidden input in full snapshot')
assert(imageNode !== undefined, 'missing private image in full snapshot')
assertEqual('masked hidden input value', hiddenInputNode.attributes?.value, '*'.repeat('hidden-value-secret'.length))
assertEqual('UI state data attribute', imageNode.attributes?.['data-state'], 'open')

const serializedEvents = JSON.stringify(snapshot.events)
for (const id of ['private-radio', 'private-checkbox']) {
  const choice = findElementById(fullSnapshot.data?.node, id)
  assert(choice !== undefined, 'missing choice control')
  assert(!('checked' in choice.attributes), 'initial checked state was recorded')
  assert(
    !snapshot.events.some((event) => event.type === 3 && [2, 5].includes(event.data.source) && event.data.id === choice.id),
    'choice interaction was recorded'
  )
}
for (const marker of ['radio-value-secret', 'checkbox-value-secret', '"checked":', '"isChecked":']) {
  assert(!serializedEvents.includes(marker), `${marker} was recorded`)
}
assert(!serializedEvents.includes('hidden-value-secret'), 'hidden input value was recorded')
assert(!serializedEvents.includes('hidden-event-secret'), 'hidden input value change was recorded')
const urlSecrets = ['src_secret', 'srcset_secret', 'style_secret', 'mutation_style_secret', 'mutation_src_secret']
const maskedImageSource =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mO4cuUGAAUAAoG6haGKAAAAAElFTkSuQmCC'
const textAttributeSecrets = [
  'metadata-secret',
  'metadata-mutation-secret',
  'alt-secret',
  'title-secret',
  'aria-secret',
  'data-secret',
  'title-mutation-secret',
]
const attributeMutations = snapshot.events
  .filter((event) => event?.type === 3 && event?.data?.source === 0)
  .flatMap((event) => event.data.attributes ?? [])
const mutationStyles = attributeMutations.map((item) => item.attributes?.style?.['background-image']).filter((value) => value !== undefined)
const sourcesOf = (id) =>
  attributeMutations.filter((item) => item.id === id && item.attributes?.src !== undefined).map((item) => item.attributes.src)
const sizedImagePlaceholder = (width, height) =>
  `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}' viewBox='0 0 ${width} ${height}' preserveAspectRatio='none'%3E%3Crect width='100%25' height='100%25' fill='%23d4d4d8'/%3E%3C/svg%3E`
const addedImageId = (elementId) =>
  snapshot.events
    .filter((event) => event?.type === 3 && event?.data?.source === 0)
    .flatMap((event) => event.data.adds ?? [])
    .find((add) => add.node?.attributes?.id === elementId)?.node.id

const inputValues = snapshot.events
  .filter((event) => event?.type === 3 && event?.data?.source === 5)
  .map((event) => event.data.text)
  .filter((value) => typeof value === 'string')
assert(inputValues.length > 0, 'missing rrweb input event')
assert(!inputValues.includes('input-event-secret'), 'input value was not masked')

if (scenario === 'default') {
  assertEqual('embedded HTML', findElementById(fullSnapshot.data?.node, 'private-frame')?.attributes?.srcdoc, '')
  assertEqual('ping URL', findElementById(fullSnapshot.data?.node, 'private-link')?.attributes?.ping, '')
  for (const marker of ['frame-secret', 'frame-mutation-secret', 'ping-secret', 'ping-mutation-secret']) {
    assert(!serializedEvents.includes(marker), `${marker} was recorded`)
  }
  assertEqual('masked data attribute', privateInputNode.attributes?.['data-query-bearing'], '*'.repeat('?attribute_secret=visible'.length))
  assertEqual('image src', imageNode.attributes?.src, maskedImageSource)
  assertEqual('image srcset', imageNode.attributes?.srcset, '')
  assertDeepEqual('mutated image src', sourcesOf(imageNode.id), [maskedImageSource])
  const lateImageId = addedImageId('late-image')
  const srcsetImageId = addedImageId('srcset-image')
  assert(lateImageId !== undefined && srcsetImageId !== undefined, 'missing added late images')
  assertDeepEqual('late image size', sourcesOf(lateImageId), [sizedImagePlaceholder(4, 2)])
  assertDeepEqual('srcset image size', sourcesOf(srcsetImageId), [sizedImagePlaceholder(2, 1)])
  assertEqual('image title', imageNode.attributes?.title, '*'.repeat('title-secret'.length))
  assertEqual('image style', imageNode.attributes?.style, '')
  assertDeepEqual('mutated style URL', mutationStyles, [''])
  for (const secret of [...urlSecrets, ...textAttributeSecrets]) {
    assert(!serializedEvents.includes(secret), `${secret} was recorded`)
  }
  assertEqual('console events', consoleEvents.length, 0)
  assertDeepEqual('masked initial rendered text', initialText, ['*'.repeat('initial-visible-secret'.length)])
  assert(mutationText.includes('*'.repeat('mutated-visible-secret'.length)), 'mutated rendered text was not masked')
} else {
  assertEqual('raw data attribute', privateInputNode.attributes?.['data-query-bearing'], '?attribute_secret=visible')
  for (const secret of [...urlSecrets, ...textAttributeSecrets]) {
    assert(serializedEvents.includes(secret), `${secret} opt-in marker missing`)
  }
  assert(!serializedEvents.includes('privacy-console-secret'), 'console argument was not scrubbed')
  assertDeepEqual(
    'opt-in console arguments',
    consoleEvents.map((event) => event.data.payload.args),
    [['[Scrubbed]', JSON.stringify({ scenario })]]
  )
  assertDeepEqual('raw initial rendered text', initialText, ['initial-visible-secret'])
  assert(mutationText.includes('mutated-visible-secret'), 'mutated rendered text opt-in marker missing')
}

console.log(
  JSON.stringify({ consoleEvents: consoleEvents.length, pageUrl: expectedPage, replayReceipts: snapshot.replays.length, scenario }, null, 2)
)

async function pollForEvidence(deadline) {
  const snapshot = await readSnapshot()
  if (snapshot.traces.length > 0 && snapshot.replays.length > 0) {
    return snapshot
  }
  if (Date.now() >= deadline) {
    throw new Error(`timed out waiting for ${scenario} receipts`)
  }
  await new Promise((resolve) => {
    setTimeout(resolve, 50)
  })
  return pollForEvidence(deadline)
}

async function readSnapshot() {
  const response = await fetch('http://127.0.0.1:4178/receipts')
  assert(response.ok, `receipt request failed: ${response.status}`)
  const { receipts } = await response.json()
  const traces = receipts.filter((receipt) => receipt.kind === 'trace').map(decodeJson)
  const replays = receipts.filter((receipt) => receipt.kind === 'replay').map(decodeReplay)
  return {
    events: replays.flatMap((replay) => replay.events ?? []),
    replays,
    spans: traces.flatMap((payload) =>
      (payload.resourceSpans ?? []).flatMap((resource) => (resource.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []))
    ),
    traces,
  }
}

function collectStrings(value, into = []) {
  if (typeof value === 'string') {
    into.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, into)
    }
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) {
      collectStrings(item, into)
    }
  }
  return into
}

function collectText(events) {
  const values = []
  const visit = (value, key) => {
    if (key === 'textContent' && typeof value === 'string') {
      values.push(value)
    }
    if (Array.isArray(value)) {
      value.forEach((item) => {
        visit(item)
      })
    } else if (value !== null && typeof value === 'object') {
      Object.entries(value).forEach(([childKey, child]) => {
        visit(child, childKey)
      })
    }
  }
  for (const value of events) {
    visit(value)
  }
  return values
}

function findElementById(value, id) {
  if (value === null || typeof value !== 'object') {
    return undefined
  }
  if (value.attributes?.id === id) {
    return value
  }
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const match = findElementById(child, id)
    if (match !== undefined) {
      return match
    }
  }
  return undefined
}

function eventByPayload(events, key, value) {
  const matches = events.filter((event) => event?.data?.payload?.[key] === value)
  assertEqual(`${key}=${value} event count`, matches.length, 1)
  return matches[0]
}

function spanAttribute(span, key) {
  return span.attributes?.find((attribute) => attribute.key === key)?.value?.stringValue
}

function decodeJson(receipt) {
  return JSON.parse(Buffer.from(receipt.body, 'base64').toString('utf8'))
}

function decodeReplay(receipt) {
  return JSON.parse(gunzipSync(Buffer.from(receipt.body, 'base64')).toString('utf8'))
}

function assertDeepEqual(label, actual, expected) {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`
  )
}

function assertEqual(label, actual, expected) {
  assert(actual === expected, `${label}: expected ${String(expected)}, received ${String(actual)}`)
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message)
  }
}
