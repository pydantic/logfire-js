/* eslint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/strict-boolean-expressions */
const scenario = process.argv[2]
assert(['enabled', 'disabled', 'landing', 'microtask'].includes(scenario), 'usage: verify.mjs enabled|disabled|landing|microtask')

const response = await fetch('http://127.0.0.1:4196/receipts')
assert(response.ok, `receipt request failed: ${String(response.status)}`)
const { receipts, state } = await response.json()
assert(state?.phase === 'complete', `fixture failed: ${String(state?.error ?? state?.phase)}`)

const spans = receipts.flatMap((body) => {
  const payload = JSON.parse(body)
  return (payload.resourceSpans ?? []).flatMap((resource) => (resource.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []))
})
const handoffs = spans.filter((span) => span.name === 'route_handoff').map(attributesOf)
const lcps = spans.filter((span) => span.name === 'web_vital.lcp').map(attributesOf)
assert(lcps.length === 1, `expected one LCP span, got ${String(lcps.length)}`)
const [lcp] = lcps

// In the microtask scenario, the destination renders before the tracker reads its route.
if (scenario === 'enabled' || scenario === 'microtask') {
  assert(state.routeClock === true, 'enabled fixture did not enable the route clock')
  assert(handoffs.length === 1, `expected one route_handoff span, got ${String(handoffs.length)}`)
  const [handoff] = handoffs
  assert(handoff['logfire.page.route'] === '/auth/callback', `handoff route is ${String(handoff['logfire.page.route'])}`)
  assert(handoff['logfire.page.url.full'] === 'http://127.0.0.1:4196/auth/callback', 'handoff URL kept the query string')
  assert(handoff['route_handoff.to_route'] === '/projects/:id', `handoff target is ${String(handoff['route_handoff.to_route'])}`)
  const handoffDuration = Number(handoff['route_handoff.duration'])
  assert(handoffDuration >= 600, `handoff took ${String(handoffDuration)} ms, less than the 600 ms exchange`)

  assert(lcp['web_vital.lcp.clock'] === 'route', 'the LCP span is not on the route clock')
  assert(lcp['logfire.page.route'] === '/projects/:id', `LCP route is ${String(lcp['logfire.page.route'])}`)
  assert(lcp['logfire.page.url.path'] === '/projects/1', `LCP path is ${String(lcp['logfire.page.url.path'])}`)
  assert(lcp['web_vital.lcp.landing_route'] === '/auth/callback', 'LCP span lacks the landing route')
  const value = Number(lcp['web_vital.value'])
  const documentValue = Number(lcp['web_vital.lcp.document_value'])
  assert(value > 0 && value < documentValue, `route value ${String(value)} is not below document value ${String(documentValue)}`)
  assert(Math.abs(documentValue - value - handoffDuration) < 1, 'the document and route values differ by more than the handoff time')
  const parts = ['resource_load_delay', 'resource_load_duration', 'element_render_delay'].map((part) =>
    Number(lcp[`web_vital.lcp.${part}`])
  )
  assert(
    Math.abs(parts.reduce((sum, part) => sum + part, 0) - value) < 1,
    `LCP sub-parts ${parts.join(', ')} do not add up to ${String(value)}`
  )
  assert(lcp['web_vital.lcp.time_to_first_byte'] === undefined, 'route-clock LCP kept the document TTFB')
} else if (scenario === 'landing') {
  // The callback page added the winning element, so the LCP keeps the document clock and route.
  assert(handoffs.length === 1, `expected one route_handoff span, got ${String(handoffs.length)}`)
  assert(lcp['web_vital.lcp.handed_off'] === true, 'the LCP span lacks the handoff marker')
  assert(lcp['web_vital.lcp.clock'] === undefined, 'a landing element moved the LCP to the route clock')
  assert(lcp['logfire.page.route'] === '/auth/callback', `landing LCP route is ${String(lcp['logfire.page.route'])}`)
  assert(
    Number(lcp['web_vital.value']) >= Number(handoffs[0]['route_handoff.duration']),
    'the landing element painted before the handoff, so the scenario does not test ownership'
  )
} else {
  assert(state.routeClock === false, 'disabled fixture enabled the route clock')
  assert(handoffs.length === 0, 'disabled fixture exported a route_handoff span')
  assert(lcp['web_vital.lcp.clock'] === undefined, 'disabled fixture changed the LCP clock')
  assert(lcp['logfire.page.route'] === '/auth/callback', `disabled LCP route is ${String(lcp['logfire.page.route'])}`)
}

console.log(JSON.stringify({ scenario, handoffs, lcp, userAgent: state.userAgent }, null, 2))

function attributesOf(span) {
  return Object.fromEntries((span.attributes ?? []).map((attribute) => [attribute.key, Object.values(attribute.value ?? {})[0]]))
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message)
  }
}
