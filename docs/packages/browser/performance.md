---
title: Browser performance
description: Measure page loads, Web Vitals, and main-thread congestion in browser applications.
---

# Browser performance

`configureFrontend()` enables Web Vitals by default. Long Animation Frame
reporting is opt-in. Use the [Frontend page](https://pydantic.dev/docs/logfire/observe/frontend/)
to investigate the collected data.

The examples use `frontendOptions` from the [browser setup](../browser.md#configure).
Add these options to your application's existing `configureFrontend()` call.

## Web Vitals

`configureFrontend()` records Core Web Vitals from real browser sessions by default:

```ts
logfire.configureFrontend({
  ...frontendOptions,
  rum: { webVitals: true },
})
```

The browser SDK dynamically loads `web-vitals/attribution` only when
`rum.webVitals` is enabled. It records LCP, INP, CLS, FCP, and TTFB as short
OpenTelemetry spans named `web_vital.lcp`, `web_vital.inp`, `web_vital.cls`,
`web_vital.fcp`, and `web_vital.ttfb`. These point events carry exact
`logfire.span_type = 'log'`.

After the browser restores a page from the back/forward cache, the SDK reports
the Web Vitals of the restored page with
`web_vital.navigation_type = 'back-forward-cache'`. A restore has no document
request, so the SDK reports no TTFB for it: no `web_vital.ttfb` span and no
`logfire.browser.web_vital.ttfb` histogram point. For the same reason, the FCP
and LCP spans of a restore have no `web_vital.fcp.time_to_first_byte` or
`web_vital.lcp.time_to_first_byte` attribute.

### Captured attributes

Every Web Vital span includes `web_vital.name`, `web_vital.value`,
`web_vital.delta`, `web_vital.id`, `web_vital.rating`, and
`web_vital.navigation_type`. It also includes available navigation identity,
interaction, and start-time fields as `web_vital.navigation_*`. Attribution fields include values such as
`web_vital.lcp.target`, `web_vital.inp.target`, and
`web_vital.cls.largest_shift_target`.
When INP attribution identifies a culprit Long Animation Frame script, the INP
span also includes its normalized source URL, bounded function name, invoker
type, and duration as `web_vital.inp.script.*` attributes. Use
`web_vital.inp.script.invoker_type` to group scripts by how they ran, such as
`event-listener` or `module-script`. Logfire omits the raw invoker because it
can contain URLs or element IDs. These fields appear only on spans.

`rum.webVitals` implies default `rum.session` behavior so Web Vital spans get
session and URL attributes. To sanitize URLs while reporting Web Vitals, pass
session options alongside Web Vitals:

```ts
logfire.configureFrontend({
  ...frontendOptions,
  rum: {
    session: {
      urlAttributes: (url) => ({
        full: `${url.origin}${url.pathname}`,
        path: url.pathname,
      }),
    },
    webVitals: {
      reportAllChanges: true,
    },
  },
})
```

### Target names

Web Vitals report the element behind LCP, INP, and the largest layout shift in
`web_vital.lcp.target`, `web_vital.inp.target`, and
`web_vital.cls.largest_shift_target`. By default the value is the CSS selector
that `web-vitals` generates, such as `div.card.wide>p.title` or
`#:r1:>span`. A selector follows the markup: it changes when class names
change, and an id that a framework generates at render time gives a different
value on each page view, so the same element does not group across builds or
sessions.

To give an element a stable name, add `data-logfire-component` to it or to an
element that contains it:

```html
<section data-logfire-component="MessageList">
  <div class="card wide"><p class="title">...</p></div>
</section>
```

Every Web Vital target inside that section is reported as
`component:MessageList`. The nearest named ancestor wins, an empty value is
skipped, and the target is limited to 100 characters. Use names that are the
same for every user and build, and put no user data in them. Name the
components that you want to tell apart: a name on a page-level wrapper gives
every unnamed element inside it that one name, which is a coarser group than
the selectors it replaces. An element with no named ancestor keeps its CSS
selector, so an application that does not use the attribute reports the same
targets as before.

A named target also keeps the CSS selector of the element, in
`web_vital.lcp.target_selector`, `web_vital.inp.target_selector`, and
`web_vital.cls.largest_shift_target_selector`. Group by the target, and read
the selector to find which element inside the component a record is about. A
target that is a selector has no `target_selector` attribute.

To change the naming, pass `rum.webVitals.generateTarget`, which replaces the
default. It receives the DOM node, and a return value of `undefined` falls back
to the `web-vitals` selector, so `generateTarget: () => undefined` reports CSS
selectors for every element. The SDK adds no `target_selector` attribute to a
target that your function returns.

If IDs or class names contain user data, return a safe value for every node,
such as `generateTarget: (node) => node?.nodeName ?? 'unknown'`. This setting
applies only to Web Vitals. To avoid XPath collection on interaction spans,
disable `@opentelemetry/instrumentation-user-interaction` in `autoInstrumentations`.

### Stable selectors

`web-vitals` ends a selector at the first element that has an id. When a
framework generates that id at render time, the selector changes between page
views: `#:r1:>span` on one view is `#:r3:>span` on the next. To leave those ids
out of the selector, set `stableSelectors`:

```ts
logfire.configure({
  traceUrl: '/logfire-proxy/v1/traces',
  rum: {
    webVitals: {
      stableSelectors: true,
    },
  },
})
```

The SDK then treats an element with a generated id as an element with no id,
and the selector continues to the next ancestor that has a stable id, or to the
document: `#:r1:>span` becomes `#app>div.card>span`. The 100-character limit
stays. A selector with no generated id in it is not changed.

The SDK detects these ids:

| Source                                                 | Examples                                                                                           |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| React `useId`, and ids that a library builds on it     | `:r1:`, `:R1mcq:`, `«r1»`, `_r_1_`, `radix-:r1:`, `headlessui-menu-button-:r1:`, `react-aria-:r1:` |
| Counter ids from Radix UI, Headless UI, and React Aria | `radix-1`, `headlessui-menu-button-1`, `react-aria-1`                                              |

Limits:

- An id from a different generator is not detected, and neither is a React id
  with a custom `identifierPrefix`. The selector keeps those ids.
- A hand-written id that matches a pattern is skipped: an id that holds a
  React-style token, such as `tab-:r2:`, or an id that starts with `radix`,
  `headlessui`, or `react-aria` and ends with a number, such as
  `radix-demo-2`. The selector then holds the tag and class names of that
  element and continues to the next ancestor id, so it is longer but stays
  stable.
- Class names stay in the selector. Class names that a build tool generates
  still change between builds; use `data-logfire-component` for those elements.
- `web-vitals` does not ask the SDK for a target in two cases, so these targets
  can still hold a generated id: an LCP element that was removed from the page
  is reported by its id, and an INP target that was removed is reported by the
  selector that the browser recorded.

The option changes the selector only. A component name still wins, and its
`target_selector` attribute holds the selector with no generated id. With your
own `generateTarget`, the option applies where that function returns
`undefined`.

### Observer options

Web Vitals observers live for the page lifetime. The first successful startup
fixes `reportAllChanges`, `generateTarget`, `stableSelectors`,
`includeProcessedEventEntries`, and `reportSoftNavs`; later `configure()` calls can update the tracer
and metric destination but ignore changed observer options with a diagnostic
warning. A new destination gets only the metrics of navigations that start after
the switch. If the initial lazy load or observer startup fails, a later
`configure()` call retries it.

### Metrics

`configureFrontend()` enables Web Vitals histogram metrics by default. To keep
Web Vitals spans while disabling histogram emission:

```ts
logfire.configureFrontend({
  ...frontendOptions,
  rum: {
    webVitals: {
      metrics: false,
    },
  },
})
```

`configureFrontend()` derives the metrics endpoint from `baseUrl` automatically.
With the lower-level `configure()`, metric export is disabled unless top-level
`metrics.metricUrl` is configured, and `rum.webVitals.metrics` requires that
transport. The SDK uses a local
OpenTelemetry `MeterProvider`; it does not replace the application's global
meter provider. If that metrics runtime fails to start, the SDK emits an
explicit diagnostic and continues Web Vitals span reporting without a metric
recorder. It never retries configured authentication with empty headers.

Each export repeats the totals since `configure()`. When
`metricExporterHeaders` has to return another account, await `cleanup()` before
the change and call `configure()` again after it, so that the next account starts
with new totals.

Web Vitals metrics are histograms named
`logfire.browser.web_vital.lcp`, `logfire.browser.web_vital.inp`,
`logfire.browser.web_vital.cls`, `logfire.browser.web_vital.fcp`, and
`logfire.browser.web_vital.ttfb`. LCP, INP, FCP, and TTFB use unit `ms`; CLS
uses unit `1`.

Metric data point attributes are intentionally low-cardinality:
`web_vital.name` and `web_vital.rating` by default. When soft-navigation
reporting is enabled, they also include `web_vital.navigation_type`. They do not include
`session.id`, `logfire.page.url.full`, `logfire.page.url.path`,
`logfire.page.route`, `logfire.session.*`, Web Vital
ids/deltas, DOM selectors, attribution fields, or raw PerformanceEntry data. Use
spans for raw-sample drilldown, session/replay correlation, exact page context,
and attribution selectors. When metrics are configured, Logfire Platform should
treat these histograms as the aggregate Web Vitals surface.

### Single-page app navigation

By default, Web Vitals use the standard document-level measurement method. Web
Vital span URL attributes describe the navigation that produced the measurement,
even when its callback runs after the browser URL changes. The span's
`logfire.page.route` is the route of that same navigation. The SDK remembers the
first route that `getRouteName` returned while each navigation's URL was
current, and it uses that route for a late report, even after the application
changes its route state or returns to the same URL. If the SDK never observed a
route for that navigation, the span omits `logfire.page.route` instead of using
the current route. If the browser does not supply a valid navigation URL for a
document report, the span falls back to the current sanitized URL and route.

Chromium 151 and newer can also report metrics separately for browser-detected
soft navigations in single-page applications:

```ts
logfire.configureFrontend({
  ...frontendOptions,
  rum: {
    webVitals: {
      reportSoftNavs: true,
    },
  },
})
```

This option remains document-level in Firefox, Safari, and older Chromium. A
soft navigation requires a user interaction, URL change, and resulting paint,
so browser detection can differ from application router events. Enabling it
also finalizes the initial navigation when the first soft navigation occurs.
Soft-navigation LCP considers newly painted content, which can differ from a
cold load of the same URL. A soft navigation has no document request, so the SDK
reports no TTFB for it: no `web_vital.ttfb` span and no
`logfire.browser.web_vital.ttfb` histogram point. For the same reason, the FCP
and LCP spans of a soft navigation have no `web_vital.fcp.time_to_first_byte` or
`web_vital.lcp.time_to_first_byte` attribute.

Soft-navigation spans use the metric's sanitized navigation URL. They carry
`logfire.page.route` when the SDK observed a route for that navigation, and omit
it otherwise. Web Vitals metrics do not carry the route. To add a
low-cardinality route dimension to metrics, derive it from the metric's
`navigationURL` in `rum.webVitals.metrics.attributes`.

### Routes that redirect before the first input

An application can show a route that redirects to another route before the
user does anything, such as a sign-in callback that exchanges a code and then
opens the app. The browser measures one LCP for the whole document, so by
default that LCP belongs to the first route, even when a later route painted
the largest element. Enable `routeClock` to give each route its own time:

```js
logfire.configure({
  traceUrl: '/client-traces',
  rum: {
    session: { getRouteName },
    webVitals: {
      routeClock: true,
    },
  },
})
```

With `routeClock`, a route that hands the screen to another route before the
first `keydown` or `click` reports a `route_handoff` span when the handoff
happens:

- `logfire.page.route` and `logfire.page.url.*` describe the route that
  handed off.
- `route_handoff.duration` is the time in milliseconds from the start of that
  route (the document start, or the activation of a prerendered document) to
  the URL change.
- `route_handoff.to_route` is the next route, and `route_handoff.index` is the
  position in a redirect chain, 0 for the landing route.

A URL change that keeps the route, such as a query-string update, is not a
handoff. A redirect while the browser prerenders the document is not a
handoff either, because the user does not see it. A synthetic `click()` from
application code does not end the handoff period. A route change after the first input follows the user, and
`reportSoftNavs` reports those navigations.

When the winning LCP paint belongs to a later route, the `web_vital.lcp` span
describes that route:

- `logfire.page.route` and `logfire.page.url.*` are the painting route.
- `web_vital.value` and `web_vital.rating` are measured from the start of
  that route. `web_vital.lcp.document_value` keeps the browser's value.
- `web_vital.lcp.resource_load_delay`, `web_vital.lcp.resource_load_duration`,
  and `web_vital.lcp.element_render_delay` still add up to the value. Time
  before the route started leaves the earliest part first.
- `web_vital.lcp.clock` is `route`, `web_vital.lcp.page_index` is the
  route's position in the chain, and `web_vital.lcp.landing_route` is the
  first route.
- The span has no `web_vital.delta` and no `web_vital.lcp.time_to_first_byte`.

Every LCP span of a document that handed off carries
`web_vital.lcp.handed_off: true`. When the landing route painted the winning
element before it handed off, the span keeps the browser's value and
describes the landing route.
If the paint time is unknown, the span stays as it is. Web Vitals metrics
always record the browser's value. A document that starts hidden, or a
prerendered document that activates in a hidden tab, gets no handoff spans,
because the browser reports no LCP for it.

The route clock has these limits:

- A page without a route name is compared by origin and path. A hash change
  is not a new page for it, so a hash router needs `getRouteName`.
- The page that added the winning element to the DOM owns the LCP, also when
  the element paints after the handoff. The tracker records added elements
  until the first input. An element added after a URL change, before the
  tracker reads the route one task later, counts for the next page if the URL
  change started one. An element added before the URL change counts for the
  earlier page. If the tracker cannot
  tell, for example because the element was removed before the report, the
  span keeps the document clock. A router that changes the route before the
  outgoing page stops adding content can still credit that content to the next
  route.
- A trusted `keydown` or `click`, a Back or Forward press, or a hidden page
  ends the handoff period. A paint after a Back or Forward press keeps the
  document clock. A navigation on `pointerdown` before a click counts as a
  handoff, because web-vitals also keeps observing LCP after it. Without the
  Navigation API, a Back press that changes only the hash looks like a hash
  redirect and counts as a handoff.
- Only the first `configure()` of a document tracks handoffs, also when it
  cannot track because the page is hidden. A later `configure()` keeps the
  document clock. So does a first `configure()` after the first input, in a
  browser that exposes the `first-input` entry, such as Chromium. Call
  `configure()` at startup. A first `configure()` after a redirect treats the
  current page as the landing page and measures it from the document start.
- An application capture listener that the page adds before `configure()` can
  navigate on the first input before the tracker sees that input. A redirect
  that was still pending then is not reported.
- In a browser without the Navigation API, a hash change is timed when its
  `hashchange` event arrives, which can be later than the URL change.

## Long Animation Frames

Enable `rum.longAnimationFrames` to detect and diagnose severe main-thread
congestion in supported Chromium browsers:

```ts
logfire.configureFrontend({
  ...frontendOptions,
  rum: {
    longAnimationFrames: true,
  },
})
```

The Long Animation Frames API observes frames over 50 ms. It is available in
Chromium-based browsers, but not in Firefox or Safari at the time of writing.
It does not cover all main-thread work and cannot attribute cross-origin
frames, workers, or extension isolated worlds. Treat it as a high-coverage
sentinel for severe congestion, complementary to INP, request volume, journey
timing, and synthetic monitoring.

The feature is off by default. When enabled, the SDK feature-detects
`long-animation-frame`, samples 10% of browser sessions, and observes with
`buffered: true`. Sampled-out and unsupported sessions do not install an
observer, timer, or lifecycle listeners.

For sampled sessions, the SDK emits two log-type span shapes:

- `browser.long_animation_frame` diagnoses frames whose `blockingDuration` is
  at least 100 ms. Frames are ranked within each foreground window, and the
  worst frames are emitted up to a fixed cap of 20 per browser session.
- `browser.main_thread_window` summarizes each foreground window with its real
  foreground duration, total blocking duration, LoAF count, dropped diagnostic
  count, and the top three scripts by summed duration. Hidden time is excluded,
  and a partial window is emitted on document hide or `pagehide`.

The default ranking and summary window is 60 seconds. You can tune collection
without changing the SDK-owned event and script caps:

```ts
logfire.configureFrontend({
  ...frontendOptions,
  rum: {
    longAnimationFrames: {
      blockingDurationThresholdMs: 150,
      sessionSampleRate: 0.25,
      windowDurationMs: 30_000,
    },
  },
})
```

`sessionSampleRate` is clamped to `0..1`. The window has a 10-second minimum to
prevent accidental span floods. HTTP(S) script source URLs have credentials,
query strings, and fragments removed and are capped at 2,048 Unicode code
points. Payload-bearing and per-load URL schemes use stable scheme or origin
placeholders. Function names are capped at 200 Unicode code points. Periodic
window summaries do not extend the browser session idle timeout, but diagnostic
frame spans count as session activity. LoAF data is emitted only as spans, never
as OpenTelemetry metrics. The existing browser session processor adds session
id, route, sanitized page URL, replay state, and service-version context to both
span shapes.

## Resource timing detail

Use compact resource timing to keep the `documentLoad`, `documentFetch`, and
per-asset `resourceFetch` spans while omitting their DNS, connection, TLS,
request, response, and DOM timing events:

```ts
logfire.configureFrontend({
  ...frontendOptions,
  resourceTiming: { detail: 'summary' },
})
```

`summary` is the default when `resourceTiming` is configured, so
`resourceTiming: {}` is equivalent. Use `detail: 'full'` when you need the
phase events for detailed diagnostics. Full detail increases telemetry volume,
especially on pages with many static assets.

`resourceTiming` controls only the document-load instrumentation created by
`autoInstrumentations`; it does not enable auto-instrumentation or override an
explicitly disabled document-load instrumentation. When the raw
`@opentelemetry/instrumentation-document-load.ignoreNetworkEvents` option is
also present, `resourceTiming.detail` takes precedence. Other raw document-load
options remain unchanged. Summary mode does not remove `firstPaint` or
`firstContentfulPaint`; use the upstream `ignorePerformancePaintEvents` option
if you also want to omit paint events.
