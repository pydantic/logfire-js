# Pydantic Logfire — JavaScript SDK

From the team behind [Pydantic Validation](https://pydantic.dev/), **Pydantic Logfire** is an observability platform built on the same belief as our open source library — that the most powerful tools can be easy to use.

What sets Logfire apart:

- **Simple and Powerful:** Logfire's dashboard is simple relative to the power it provides, ensuring your entire engineering team will actually use it.
- **SQL:** Query your data using standard SQL — all the control and (for many) nothing new to learn. Using SQL also means you can query your data with existing BI tools and database querying libraries.
- **OpenTelemetry:** Logfire is an opinionated wrapper around OpenTelemetry, allowing you to leverage existing tooling, infrastructure, and instrumentation for many common packages, and enabling support for virtually any language.

See the [documentation](https://logfire.pydantic.dev/docs/) for more information.

**Feel free to report issues and ask any questions about Logfire in this repository!**

This repo contains the JavaScript Browser SDK; the server application for recording and displaying data is closed source.

If you need to instrument your Node.js application, see the [`logfire` package](https://www.npmjs.com/package/logfire).
If you're instrumenting Cloudflare, see the [Logfire CF workers package](https://www.npmjs.com/package/@pydantic/logfire-cf-workers).

## Basic usage

Create a frontend application under **Frontend > Applications** and paste its generated setup into your browser code. Its token can only write telemetry for that frontend application and cannot read project data. Follow the [Frontend guide](https://pydantic.dev/docs/logfire/observe/frontend/) for setup and verification, then use the [Browser package docs](https://pydantic.dev/docs/logfire/instrument/typescript/packages/browser/) for SDK options.

```js
import * as logfire from '@pydantic/logfire-browser'

const cleanup = logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
})
```

`configureFrontend()` enables auto-instrumentation, global error capture, and
Web Vitals metrics by default. Set `autoInstrumentations: false`,
`captureGlobalErrors: false`, or `rum: { webVitals: false }` to disable them.
Nested capture options preserve unrelated defaults. Replay is opt-in, and the
returned handle stops the SDK when called. Use `profile: 'errors'` for an
errors-and-replay setup without performance data. Use `configure()` for custom
transports and proxies; its capture features remain opt-in, except global error
capture.

`configureFrontend()` removes query strings, fragments, and URL credentials from
standard page/request URL attributes (`http.url`, `url.full`, `http.target`, and
`http.referrer`) before downstream span processors export them. It also removes
`url.query` and `url.fragment`, including on resource timing events.
The same policy applies to HTTP(S) URLs in exception messages, stack traces,
nested error causes, span status messages, and HTTP status text. It also
removes inline `data:` payloads and query strings and fragments from paths
such as `/app.js?version=1` in these fields. If redaction changes a property
name in a nested error cause, Logfire omits that entry and its schema property
so that distinct URLs cannot overwrite each other. A truncated or invalid JSON
`exception.cause` is replaced with `[REDACTED]`.

This policy preserves URL paths. Keep personal data and tokens out of paths
and arbitrary log messages. Set
`captureUrlQueryAndFragment: true` only when full URL capture is intended; URLs
can contain authentication tokens. RUM page URL attributes and replay URLs have
separate capture options. The lower-level `configure()` keeps its existing URL
behavior.

Ready to run examples are available in the repository [in vanilla browser](https://github.com/pydantic/logfire-js/tree/main/examples/browser), [with RUM and replay](https://github.com/pydantic/logfire-js/tree/main/examples/browser-rum-replay), and [in Next.js variants](https://github.com/pydantic/logfire-js/tree/main/examples/nextjs-client-side-instrumentation).

Build the workspace packages before running the Vite examples. The standalone
examples use same-origin browser URLs and development-only Express helpers that
bind to `127.0.0.1`, accept exact configured origins, and inject the Logfire
write token server-side. They demonstrate a local proxy, not a production proxy
design. For direct ingest, use a restricted frontend application token. Never
put a normal Logfire write token in browser code.

## Resource timing detail

When browser auto-instrumentation is enabled, compact resource timing keeps the
`documentLoad`, `documentFetch`, and per-asset `resourceFetch` spans while
omitting their DNS, connection, TLS, request, response, and DOM timing events:

```js
logfire.configure({
  traceUrl: '/client-traces',
  autoInstrumentations: true,
  resourceTiming: { detail: 'summary' },
})
```

`summary` is the default when `resourceTiming` is configured. Use
`detail: 'full'` for detailed phase events at a higher telemetry volume.
Omitting `resourceTiming` preserves the OpenTelemetry default and any raw
document-load configuration.

This option does not enable auto-instrumentation or an explicitly disabled
document-load instrumentation. It takes precedence over the raw
`ignoreNetworkEvents` field when both are present and preserves other raw
document-load options. Summary mode keeps paint events; use the upstream
`ignorePerformancePaintEvents` option to omit those separately.

## Managed Variables

Browser applications can use local managed variables from `logfire/vars` when
the app already depends on the core `logfire` package. Do not configure the
remote provider in browser bundles because it requires a Logfire API key.

## Resource attributes

Use `resourceAttributes` for stable browser application or session metadata that
should be attached to all telemetry from the configured provider:

```js
import * as logfire from '@pydantic/logfire-browser'

const frontendOptions = {
  baseUrl: '<generated-regional-base-url>',
  token: '<frontend-application-token>',
}

logfire.configureFrontend({
  ...frontendOptions,
  resourceAttributes: {
    'app.installation.id': '<stable-installation-id>',
  },
})
```

`frontendOptions` contains the regional URL and restricted token
shown under **Frontend > Applications**. That application
owns the service name, namespace, and optional environment.

Do not use resource attributes for per-request values or sensitive user data.
`configureFrontend()` accepts `serviceVersion`, which takes precedence over
the corresponding `resourceAttributes` key. Service name and environment belong
to the frontend application.

## RUM session identity

Enable `rum.session` to add a browser session id to every span started by the
configured browser provider:

```js
import * as logfire from '@pydantic/logfire-browser'

logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  rum: { session: true },
})
```

The SDK stores the session in `sessionStorage`, so it is scoped to the browser
tab and survives page reloads. Sessions rotate after 30 minutes of inactivity
or 2 hours of total duration by default. Spans get the OpenTelemetry
`session.id` semantic attribute.

Use `getRouteName` for the application's normalized route template and
`getSessionAttributes` for low-cardinality dimensions that should remain stable
for a browser session. Use `getUser` for the application's current user:

```js
import { vueRouterRouteName } from '@pydantic/logfire-browser/vue-router'

logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  rum: {
    session: {
      getRouteName: vueRouterRouteName(router),
      getSessionAttributes: () => ({
        account_tier: currentAccount.tier,
        beta_user: currentUser?.isBeta,
      }),
      getUser: () =>
        currentUser === undefined
          ? undefined
          : {
              id: currentUser.id,
              name: currentUser.name,
              email: currentUser.email,
            },
    },
  },
})
```

`getRouteName` is evaluated for each span and becomes `logfire.page.route`. See
[Route names](#route-names) for the contract and router recipes.
`getUser` is also evaluated for each span. A non-empty `id` becomes `user.id`;
non-empty `name` and `email` values become `user.name` and `user.email`.
Use an opaque application id. Name and email are opt-in PII. The SDK emits
accepted strings unchanged, does not persist them, does not add them to Web
Vitals metric labels, and does not rotate the browser session when the current
user changes or logs out. Returning `undefined` represents an anonymous user or
logout. These client-asserted values are observational context, not
authentication, authorization, billing, or audit evidence.

`getSessionAttributes` is evaluated once for each browser session, persisted
across same-tab reloads, and refreshed when the session rotates. Accepted
values become span attributes prefixed with `logfire.session.` and are also
copied into replay chunk metadata when replay is enabled. Invalid entries are
omitted. Keys must match
`^[a-z][a-z0-9_]{0,63}$`; at most 20 entries are retained. Values must be
booleans, finite numbers, or strings no longer than 200 Unicode code points.
Treat these dimensions as non-PII: they are persisted in `sessionStorage` for
the session lifetime.

By default, session-enabled spans also get `logfire.page.url.full` and
`logfire.page.url.path` from the current page URL. The full value is
`location.origin + location.pathname`, while the path value is
`location.pathname`; query strings and fragments are excluded. Network spans
may independently use OpenTelemetry `url.*` attributes for their request
target. Provide a callback to customize page attributes, explicitly restore the
raw page URL, or suppress them:

```js
logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  rum: {
    session: {
      urlAttributes: (url) => ({ full: url.href, path: url.pathname }),
    },
  },
})

logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  rum: {
    session: {
      urlAttributes: false,
    },
  },
})
```

The callback also applies to the page URL that click and document-load spans
carry in `http.url` or `url.full`, and to the URL of an inline script in
`web_vital.inp.script.source_url` and the Long Animation Frame
`script.source_url` attributes. With `urlAttributes: false` these attributes are
left out. A callback that returns no `full` value leaves them out as well. A page
that has no path of its own, such as a `data:` page, reports only its scheme.

The `rum.session` callbacks run at the start of every span. A span that starts
while one of them runs, such as a log inside `getRouteName`, gets no values from
the callbacks. Do not log from a promise or timer that a callback starts: each
of those logs calls the callback again. From a promise, one span can then cause
thousands of logs, and the page does not respond until they are recorded. After
5,000 calls of these callbacks in one browser task, the SDK uses the values from
earlier in that task. A background tab can take longer to notice that a task
ended. From a timer, the logs do not stop.

Use `getBrowserSessionId()` after `configure({ rum: { session: true } })` when
another browser integration needs the SDK-owned session id before the first
span is created.

### Route names

Set `getRouteName` in every single-page application. Without it, the only page
dimension is `logfire.page.url.path`, so each id in a URL makes a separate page.
`/projects/123` and `/projects/456` become two pages, and page tables, filters,
and Web Vitals breakdowns split one screen into many rows. The route gives
every view of one screen the same value, so page-level analysis can group by
screen instead of by URL.

The callback has this contract:

- Return the matched route template, such as `/projects/:id`. Never return the
  concrete path.
- Return a fixed name for catch-all and not-found routes, such as `/*`. Do not
  fall back to the URL.
- Do not put ids, slugs, or user data in the value.
- The SDK calls the callback for every new span. With Web Vitals it also calls
  it in `configure()`, and with `reportSoftNavs` or `routeClock` one task after
  each URL change.
  Keep it synchronous and cheap. Read router state, or a variable that the
  application updates on navigation.
- Change the value together with the URL. A span that starts after the URL
  changes but before the value changes gets the previous route.
- Return `undefined` until the router resolves the first route. The SDK then
  omits the attribute.

Each recipe below returns one value for both `/acme/shop/agents` and
`/globex/web/agents`.

#### React Router

Pass the route objects and React Router's `matchRoutes` to
`reactRouterRouteName`. It reports the route template of the current URL, for
example `/projects/:id`, and adds no dependency on a React Router version:

```ts
import { reactRouterRouteName } from '@pydantic/logfire-browser/react-router'
import { createBrowserRouter, matchRoutes } from 'react-router'

const router = createBrowserRouter(routes)

logfire.configureFrontend({
  ...frontendOptions,
  rum: {
    session: {
      getRouteName: reactRouterRouteName({ matchRoutes, routes }),
    },
  },
})
```

Pass the same `routes` as the router, and its `basename` as `basename` when it
has one. In declarative mode, build the route objects from the `<Route>`
elements with `createRoutesFromElements`. In React Router 6, import
`matchRoutes` from `react-router-dom`.

The helper matches the URL path, not `router.state.matches`. A back or forward
navigation changes the URL before its loaders finish, so a span that starts
while they run gets the new route. Other navigations change the URL after
their loaders finish, so spans that start while those loaders run belong to
the previous page, with its URL and route. Pathless layout and index routes add
nothing to the template. A splat route keeps its `*`, for example `/files/*`.
A URL that no route matches reports `/*`. The helper supports routers that
keep the route in the URL path, such as `createBrowserRouter` and
`<BrowserRouter>`. It does not support hash or memory routers, or routes that
the application adds at runtime with `patchRoutesOnNavigation`.

The helper is tested with React Router 7 and 8. React Router 6 has the same
`matchRoutes` API and is expected to work, but it is not tested. The
[React Router example](https://github.com/pydantic/logfire-js/tree/main/examples/react-router)
is a runnable app that uses it.

#### TanStack Router

Pass the router to `tanStackRouterRouteName`. It reports the route template
that the router matches for the current URL, for example
`/projects/$projectId`. It reads only the router core that the React, Solid,
and Vue routers share, and adds no dependency:

```ts
import { tanStackRouterRouteName } from '@pydantic/logfire-browser/tanstack-router'
import { createRouter } from '@tanstack/react-router'

const router = createRouter({ routeTree })

logfire.configureFrontend({
  ...frontendOptions,
  rum: {
    session: {
      getRouteName: tanStackRouterRouteName(router),
    },
  },
})
```

If the application creates the router after it configures Logfire, pass a
function that returns the router, such as `tanStackRouterRouteName(() => router)`.
Until the function returns a router, the SDK omits the route.

The helper matches the current URL, not `router.state.matches`. TanStack
Router changes the URL before its loaders finish, so a span that starts while a
loader runs gets the new route. The helper removes the router's `basepath`,
applies its URL rewrites, and reports the deepest match's `fullPath`. Pathless
layout routes add nothing to the template. Index routes end with a slash, for
example `/projects/`. An unknown URL matches only the root route and reports
`/*`. TanStack Router also matches the longest known prefix of a path. If no
route matches all of `/projects/1/extra`, the helper reports
`/projects/$projectId`. A loader that revalidates cached data in the
background reports the route of the page that is current when it runs, which
can be a later page.

The helper is tested with TanStack's React router 1.170. The Solid and Vue
routers share its router core and are expected to work, but they are not
tested. The
[TanStack Router example](https://github.com/pydantic/logfire-js/tree/main/examples/tanstack-router)
is a runnable app that uses it.

#### Vue Router

Pass the router to `vueRouterRouteName`. It reports the route template of the
current URL, for example `/:org/:project/agents`, and adds no dependency:

```ts
import { vueRouterRouteName } from '@pydantic/logfire-browser/vue-router'
import { createRouter, createWebHistory } from 'vue-router'

const router = createRouter({ history: createWebHistory(), routes })

logfire.configureFrontend({
  ...frontendOptions,
  rum: {
    session: {
      getRouteName: vueRouterRouteName(router),
    },
  },
})
```

If the application creates the router after it configures Logfire, pass a
function that returns the router, such as `vueRouterRouteName(() => router)`.

The helper resolves the current history location, not `router.currentRoute`.
A back or forward navigation changes the URL before its guards finish, so a
span that starts while they run gets the new route. The history base is not
part of the template. An alias reports the path of the route that it aliases.
A URL that no route matches reports `/*`, and a catch-all route reports its own
path, for example `/:pathMatch(.*)*`. The development build of Vue Router logs
a warning when the helper resolves a URL that no route matches. A route's
`beforeEnter` guard does not run when only its params change, such as from
`/projects/1` to `/projects/2`, so load per-page data in a global
`router.beforeResolve` guard or in the component.

The helper is tested with Vue Router 4 and 5. The
[Vue Router example](https://github.com/pydantic/logfire-js/tree/main/examples/vue-router)
is a runnable app that uses it.

#### Next.js Pages Router

`router.pathname` is the page file path, for example `/blog/[slug]`. Store it
in `pages/_app.tsx`:

```tsx
import type { AppProps } from 'next/app'
import { useRouter } from 'next/router'

import { setRouteName } from '../lib/logfire-route'

export default function App({ Component, pageProps }: AppProps) {
  setRouteName(useRouter().pathname)
  return <Component {...pageProps} />
}
```

```ts
// lib/logfire-route.ts
let routeName: string | undefined

export function setRouteName(value: string | undefined): void {
  routeName = value
}

export function getRouteName(): string | undefined {
  return routeName
}
```

Pass `getRouteName` from this module to `rum.session.getRouteName`.

#### Next.js App Router

The App Router has no public API that returns the matched route template.
Rebuild it from `usePathname()` and `useParams()` in a client component that
the root layout renders. The function replaces each parameter value with its
`[name]` segment. It starts from the end of the path, because Next.js lists the
parameters in segment order and a catch-all is always last:

```tsx
'use client'

import { useParams, usePathname } from 'next/navigation'
import { Suspense, useEffect } from 'react'

import { setRouteName } from '../lib/logfire-route'

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function routeTemplate(pathname: string, params: Record<string, string | string[] | undefined>): string {
  const segments = pathname.split('/')
  let end = segments.length - 1
  for (const [name, value] of Object.entries(params).reverse()) {
    if (value === undefined) {
      continue
    }
    if (Array.isArray(value)) {
      const start = segments.length - value.length
      segments.splice(start, value.length, `[...${name}]`)
      end = start - 1
      continue
    }
    let index = end
    while (index > 0 && decodeSegment(segments[index] ?? '') !== value) {
      index--
    }
    if (index > 0) {
      segments[index] = `[${name}]`
      end = index - 1
    }
  }
  return segments.join('/') || '/'
}

function RouteName() {
  const pathname = usePathname()
  const params = useParams()
  useEffect(() => {
    setRouteName(routeTemplate(pathname, params))
  }, [pathname, params])
  return null
}

export function LogfireRouteName() {
  return (
    <Suspense fallback={null}>
      <RouteName />
    </Suspense>
  )
}
```

With `cacheComponents` enabled, `useParams()` suspends during prerendering on a
route whose parameters `generateStaticParams` does not cover. The `Suspense`
boundary keeps that from failing the build.

This is an approximation, and it has these limits:

- The template does not show route groups.
- A static segment after a parameter with the same text can take the
  parameter's place.
- An optional catch-all (`[[...slug]]`) gives two values. Next.js omits the
  parameter when it is empty, so `/shop` stays `/shop` while `/shop/a` becomes
  `/shop/[...slug]`. Map such routes to one name in the application.
- A not-found page has no parameters, so the helper returns its raw path. No
  public API tells the component that the page is not found. Set a fixed name,
  such as `/*`, from the `not-found` page instead.
- The effect runs after the new page renders, so spans that start during that
  render get the previous route.

#### SvelteKit

`route.id` is the route directory, for example `/blog/[slug]`. Store it from the
root `+layout.svelte`, and pass the same `getRouteName` to
`rum.session.getRouteName`:

```svelte
<script lang="ts">
  import { afterNavigate } from '$app/navigation'

  import { setRouteName } from '$lib/logfire-route'

  afterNavigate(({ to }) => {
    if (to !== null) {
      setRouteName(to.route.id ?? '/*')
    }
  })
</script>
```

SvelteKit sets `route.id` to `null` when no route matches, so the recipe uses
`/*` for not-found pages. `afterNavigate` runs after the new page renders, so spans that start during
that render get the previous route. `$lib/logfire-route` is the same module as
in the Next.js Pages Router recipe.

## RUM Web Vitals

Enable `rum.webVitals` to report Core Web Vitals from real browser sessions:

```js
import * as logfire from '@pydantic/logfire-browser'

logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  rum: { webVitals: true },
})
```

The SDK dynamically loads `web-vitals/attribution` only when `rum.webVitals` is
enabled. It records LCP, INP, CLS, FCP, and TTFB as short spans named
`web_vital.lcp`, `web_vital.inp`, `web_vital.cls`, `web_vital.fcp`, and
`web_vital.ttfb`. These point events carry exact
`logfire.span_type = 'log'`.

After the browser restores a page from the back/forward cache, the SDK reports
the Web Vitals of the restored page with
`web_vital.navigation_type = 'back-forward-cache'`. A restore has no document
request, so the SDK reports no TTFB for it: no `web_vital.ttfb` span and no
`logfire.browser.web_vital.ttfb` histogram point. For the same reason, the FCP
and LCP spans of a restore have no `web_vital.fcp.time_to_first_byte` or
`web_vital.lcp.time_to_first_byte` attribute.

Each span includes base attributes such as `web_vital.name`,
`web_vital.value`, `web_vital.delta`, `web_vital.id`, `web_vital.rating`, and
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
session and URL attributes. If you need to sanitize URLs, pass session options
alongside Web Vitals:

```js
logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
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

Web Vitals observers live for the page lifetime. The first successful startup
fixes `reportAllChanges`, `generateTarget`, `stableSelectors`,
`includeProcessedEventEntries`, and `reportSoftNavs`; later `configure()` calls can update the tracer
and metric destination but ignore changed observer options with a diagnostic
warning. If the initial lazy load or observer startup fails, a later
`configure()` call retries it.

To emit native OpenTelemetry histogram metrics in parallel with those spans,
configure a browser-safe metrics endpoint and opt Web Vitals into metrics:

```js
logfire.configure({
  traceUrl: '/client-traces',
  metrics: {
    metricUrl: '/client-metrics',
  },
  serviceName: 'browser-app',
  rum: {
    webVitals: {
      metrics: true,
    },
  },
})
```

Metric export is disabled unless top-level `metrics.metricUrl` is configured,
and `rum.webVitals.metrics` requires that transport. The SDK uses a local
OpenTelemetry `MeterProvider`; it does not replace the application's global
meter provider. If that metrics runtime fails to start, the SDK emits an
explicit diagnostic and continues Web Vitals span reporting without a metric
recorder. It never retries configured authentication with empty headers.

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

```js
logfire.configure({
  traceUrl: '/client-traces',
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

## RUM Long Animation Frames

Enable `rum.longAnimationFrames` to detect and diagnose severe main-thread
congestion in supported Chromium browsers:

```js
import * as logfire from '@pydantic/logfire-browser'

logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  serviceVersion: '2026.09.03',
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

```js
logfire.configure({
  traceUrl: '/client-traces',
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

## Session replay

Session replay is in beta and available on every Logfire plan. Its API and
behavior can change between releases. See [Pricing](https://pydantic.dev/pricing)
for the replay units that each plan includes.

Install the optional replay package when you want rrweb session recording:

```bash
npm install @pydantic/logfire-session-replay
```

Pass the replay integration to `configureFrontend()`. The integration keeps
the recorder out of the initial application bundle:

```js
import * as logfire from '@pydantic/logfire-browser'
import { sessionReplayIntegration } from '@pydantic/logfire-session-replay/integration'

const cleanup = logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
  sessionReplay: sessionReplayIntegration(),
})

// The property exists synchronously whenever sessionReplay is configured.
await cleanup.sessionReplay?.flush()
await cleanup.sessionReplay?.stop() // replay only; tracing remains active
await cleanup() // full SDK cleanup
```

By default, replay records one session in ten in full (`sessionSampleRate: 0.1`).
It buffers every other session in memory and uploads it only if an error occurs
(`onErrorSampleRate: 1`). Each uploaded recording counts toward your replay
usage, so choose the full-session rate from your traffic:

| Sessions per day  | `sessionSampleRate` |
| ----------------- | ------------------- |
| Fewer than 10,000 | `0.25`              |
| 10,000 to 100,000 | `0.1`               |
| More than 100,000 | `0.01`              |

Record every session in development:

```js
logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
  sessionReplay: sessionReplayIntegration({
    sessionSampleRate: location.hostname === 'localhost' ? 1 : 0.1,
  }),
})
```

`sessionReplay` implies default browser session attributes. Replay chunks and
browser spans share `session.id`. Spans started after
replay has loaded and sampled into `full` or `buffer` mode get
`logfire.session_replay.active` and `logfire.session_replay.mode`. Those active
attributes are truthful best-effort annotations, not the primary correlation
key; early spans should be correlated to replay by browser session id and replay
time bounds. The browser integration intentionally does not poll active trace
context into replay chunks.

Before lazy replay startup completes, after startup failure, and after replay is
stopped, the facade reports `mode: 'off'` and `recording: false`. Its `stop()`
method is idempotent and generation-scoped. Session identity remains available
through `getBrowserSessionId()`, not the replay facade.

Browser-session inactivity currently means span inactivity: replay startup
initializes and touches the session once before loading the recorder, but
subsequent replay events only peek at the session id and do not refresh the
timeout. Span starts are the ongoing automatic activity;
`getBrowserSessionId()` also explicitly touches the session.

Each replay chunk snapshots `rum.session.getUser()` once and reports its `id`,
`name`, and `email` as `meta.user`, so recordings can be displayed and searched
by the same user as spans. Name and email are optional personal data; omit
them from `getUser` unless replay viewers need them. Other fields of the
returned object are not sent, and the user is never written to rrweb events or
`sessionStorage`. `meta.user` is omitted when `getUser` is not configured,
returns no user, or throws, and later chunks follow login, logout, and user
switches.

When `sessionReplay.getDistinctId` is not configured, replay uses the same
snapshot's `id` as `meta.distinctId`, so replay rows and span `user.id` agree.
An explicit `getDistinctId` remains authoritative, and `distinctId` and
`user.id` are then reported independently. A static `sessionReplay.distinctId`
remains the fallback while the selected live getter returns `undefined`.

`configureFrontend()` reuses the restricted frontend application token
and regional URL for traces, metrics, and session replay:

```js
import * as logfire from '@pydantic/logfire-browser'
import { sessionReplayIntegration } from '@pydantic/logfire-session-replay/integration'

logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
  sessionReplay: sessionReplayIntegration(),
})
```

For a first-party ingest domain, put a path-preserving reverse proxy on a
neutral subdomain you control and use that origin as `baseUrl`. A DNS CNAME
alone is not sufficient: the proxy must terminate TLS and forward `/v1/traces`,
`/v1/metrics`, and `/v1/replay/{session_id}?seq={sequence_number}` to the same
paths on the generated regional Logfire origin. See the
[frontend custom domain guide](https://pydantic.dev/docs/logfire/instrument/typescript/frontend-custom-domain/)
for a Cloudflare Worker example, security requirements, CORS, CSP, and custom
path configuration.

After a replay reaches the minimum duration, hiding the document or receiving
`pagehide` makes a bounded best-effort start of the earliest compressed chunks.
Its 48,000-byte aggregate
budget is shared across its own unfinished keepalive requests, while the
browser's keepalive quota is also shared with unrelated page traffic. Delivery
after page freeze or termination is therefore not guaranteed. Functional
`headers` and `token` values are resolved for every upload; an asynchronous
resolver can finish too late for a lifecycle request. The generated frontend
application headers are synchronous and work for these uploads.

Replays shorter than `minSessionDurationMs` are not uploaded (10 seconds by
default). An earlier flush remains buffered until the minimum is reached, and
stopping earlier discards the replay. Set `minSessionDurationMs: 0` only when
shorter replays must be delivered.

Ordinary replay uploads automatically fall back to synchronous gzip if a
restrictive Content Security Policy blocks the compressor worker. The fallback
preserves the batch and is remembered for the active replay controller, but it
may briefly use the main thread.

Replay masks all rendered text, input values, and images by default, leaves console
capture off, and removes query strings and fragments from captured page,
fetch/XHR, and navigation URLs. Network and navigation capture remain enabled.
These defaults are inherited when the corresponding browser options are
omitted.

Image masking (`maskAllImages`) follows `maskAllText` unless it is set
explicitly, and replaces image sources with a placeholder before upload.

Use `blockSelector` to omit a subtree. Set `maskAllText: false` only when
visible text recording is acceptable; `maskTextSelector` can then selectively
mask sensitive regions. `captureConsole: true` is an explicit opt-in, and
`redactUrlPatterns: []` explicitly restores raw replay URLs. Text masking does
not scrub DOM attributes, CSS content, resource URLs, or arbitrary custom-event
payloads, so those values still require application-side care.

When testing replay locally, browser privacy extensions or ad blockers may block
requests or dynamic imports whose URLs contain terms such as `session-replay`.
If replay fails to start with `ERR_BLOCKED_BY_CLIENT`, test in a clean profile
or disable the extension for the local app. Vite workspace examples may also
need to load `@rrweb/record`'s browser ESM build
(`@rrweb/record/dist/record.js`) rather than its CommonJS build when importing
unpublished workspace output directly.

## Errors

`configure()` and `configureFrontend()` report uncaught errors and unhandled
promise rejections as error-level spans named `Uncaught error` and
`Unhandled promise rejection`. The application does not need its own `error` or
`unhandledrejection` listener. Resource load failures, such as a broken image,
are not reported. Pass `captureGlobalErrors: false` to turn global capture off.
A page can report a burst of 100 of these errors. After that, the SDK reports one
each second until the errors slow down. `reportError()` has no such limit.

Errors that the SDK raises about itself, such as an invalid configuration or a
lost replay chunk, carry the span attribute `logfire.sdk.internal = true`. Use it
to separate SDK failures from application errors in queries and alerts. Errors
from application code never carry it, including an error that an application
callback throws into the SDK.

Report caught errors with `reportError()`:

```ts
try {
  await saveOrder()
} catch (error) {
  logfire.reportError('Order save failed', error, { route: '/checkout' })
}
```

An error object is reported once. When the application reports an error and
then rethrows it, or reports it from its own `window` `error` listener, global
capture skips it. Global capture waits for the rest of the event dispatch before
it reports, so a listener registered after `configure()` still takes precedence.

With session replay, every `reportError()` call, including the calls that
global capture makes, adds the error to the replay and promotes an
error-buffered replay to a recorded one. The replay package's own global error
listeners are turned off, so an uncaught error appears in the replay once.
Replay loads after `configure()` returns. The SDK holds up to 10 errors reported
in the meantime and adds them when replay starts, with the time each error
occurred as `timestamp` in the error event. Such an error still promotes the
replay, but the recording starts after it.

## Errors and replay profile

Use `profile: 'errors'` when the application needs errors and the replays around
them, not performance data:

```ts
import * as logfire from '@pydantic/logfire-browser'
import { sessionReplayIntegration } from '@pydantic/logfire-session-replay/integration'

logfire.configureFrontend({
  baseUrl: 'https://logfire-us.pydantic.dev',
  token: '<frontend-application-token>',
  profile: 'errors',
  sessionReplay: sessionReplayIntegration(),
})
```

The profile keeps direct ingest, the restricted frontend application token, and
the default privacy settings. It changes these defaults:

- Tail sampling exports a trace only when one of its spans has an error level,
  an error status, or an HTTP 5xx response. The whole trace is kept, so the
  click and the request around a failure stay together. Healthy traces are
  dropped in the browser.
- Web Vitals spans and metrics, and document-load spans, are off. Long Animation
  Frames stay off.
- Session replay records only sessions with an error: `sessionSampleRate`
  defaults to `0` and `onErrorSampleRate` to `1`. Replay keeps a bounded buffer
  in memory and uploads it when an error is reported.

Options that you pass explicitly take precedence. For example,
`rum: { webVitals: true }` keeps Web Vitals, `sampling: { head: 0.5 }` adds head
sampling to the profile's tail rule, and `sessionReplay: { ...sessionReplayIntegration(), sessionSampleRate: 0.05 }`
records 5% of sessions in full.

### Verify the setup

You can check the setup in the Logfire UI. You do not need CLI access or SQL
queries.

1. Trigger a handled error, for example a button handler that calls
   `logfire.reportError('Checkout failed', new Error('verification'))`.
2. Trigger an unhandled error, for example
   `setTimeout(() => { throw new Error('verification uncaught') })`.
3. Use the application normally for a few clicks without errors.
4. In the frontend application's Live view, find the two error-level spans:
   `Checkout failed` with the click span that started it in the same trace, and
   `Uncaught error`. The healthy clicks from step 3 do not appear.
5. The error spans carry `logfire.session_replay.id`. Open that replay. It
   contains both errors as error events, and it starts before the first one,
   because the buffer covers the time before the error.

A replay needs at least 10 seconds of recording before it uploads
(`minSessionDurationMs`), so keep the page open until at least 10 seconds of
recording have elapsed.

## Custom span processors

Use `spanProcessors` to register additional OpenTelemetry span processors with
the browser tracer provider:

```js
logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  spanProcessors: [customProcessor],
})
```

Custom processors are advanced OpenTelemetry extension points. They are
registered before Logfire's built-in exporting processor and before Logfire
tail sampling, so use them for enrichment or integration hooks rather than
duplicate exporting unless that is intentional.

## Baggage span attributes

Use `baggage.spanAttributes` to copy selected active OpenTelemetry baggage
values onto Logfire manual spans and logs:

```js
import * as logfire from '@pydantic/logfire-browser'

logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  baggage: {
    spanAttributes: ['tenant', 'region'],
  },
})
```

Projection is disabled by default and allowlisted. Configured baggage key
`tenant` is emitted as `baggage.tenant`. Explicit span attributes win on
conflict, missing keys are ignored, and values are truncated to 1000
characters. Do not store secrets, credentials, session cookies, raw emails, or
other sensitive user data in baggage because baggage propagates across service
boundaries.

## Minimum level filtering

Use `minLevel` to suppress low-severity manual Logfire telemetry before spans
are created:

```js
import * as logfire from '@pydantic/logfire-browser'

logfire.configure({
  traceUrl: '/client-traces',
  serviceName: 'browser-app',
  minLevel: 'warning',
})
```

Browser configuration does not read Logfire environment variables. Pass
`minLevel` in code, or pass `minLevel: null` to clear a previous setting. Log
helpers and `reportError()` are filtered by their level. Duration-style APIs
such as `span()`, `startSpan()`, `startPendingSpan()`, and `instrument()` are
filtered only when the call or scoped client sets an explicit level.

## Runtime lifecycle

`configure()` returns an async cleanup function. Call it when your application is
tearing down the configured browser provider, such as in tests, previews, or
single-page app shells that replace the whole telemetry setup. Cleanup is
idempotent: repeated or concurrent calls share one promise and run the lifecycle
once in this order:

1. before the call returns: report the interactions and long frames observed so
   far, stop session replay recording, unregister the instrumentations, and
   record no new spans
2. await the last session replay upload when enabled
3. await Web Vitals startup and shutdown when enabled
4. force-flush and shut down metrics when configured
5. force-flush spans
6. shut down the tracer provider
7. clear SDK-owned browser session state
8. restore the shared options, such as `scrubbing`, `minLevel`, `baggage`, and
   `errorFingerprinting`, that were set before this configuration

Spans that are open when cleanup starts are still exported if they end before
the provider shuts down. Largest Contentful Paint, Cumulative Layout Shift, and
Interaction to Next Paint are reported when the page is hidden, so values that
are still held at cleanup are not reported.

If any cleanup step fails, Logfire still attempts the later steps before
returning the first failure. Later calls return the same settled cleanup promise
rather than starting another cleanup cycle.

Await cleanup before configuring Logfire again on the same page:

```js
const cleanupA = logfire.configure({
  traceUrl: '/client-traces/a',
  serviceName: 'browser-app-a',
})

await cleanupA()

const cleanupB = logfire.configure({
  traceUrl: '/client-traces/b',
  serviceName: 'browser-app-b',
})
```

A new configuration for the same page continues the browser session only when it
sends data to the same place. When the URL, Logfire token, `rum.session.storageKey`, or
`tracePersistence.key` differs, a new session starts, and what the browser
measured before the switch, such as the document load, its Web Vitals, and
buffered long frames, is not sent to the new destination. With `configure()`,
the measurements are also left out when any trace header differs.

`configure()` does not know the token when `traceExporterConfig.headers` is a
function, or when `traceExporterHeaders` returns a promise or throws. If this is
so for the new configuration or for an earlier one that used
the session, a new session starts and
the earlier measurements are left out, also when the account is the same. After a
page load the session continues. The rules for measurements also apply to the
metrics URL and `metricExporterHeaders`, but only for Web Vitals metrics.

Logfire cannot see that the account changed when a proxy sets the token, when
you send credentials that are not Logfire tokens, or when a function returns
another token after a page load: give each account its own
`rum.session.storageKey`.

Trace headers from a callback are read once for each batch, and a retry sends
the same headers. A callback that failed runs again for the retry. `configure()`
also calls `traceExporterHeaders` and `metricExporterHeaders` once.

A request that a header callback makes before its first `await` is not traced. A
later one is traced, because browsers do not keep the context after an `await`,
and its span needs headers of its own. When two batches in a row contain only
spans that started while a header callback was running, the second one uses the
latest headers, if they are less than a minute old, and does not call the
callback. When lookups fail, this starts with the sixth batch. Work that goes on
after the callback returned, after its promise settled, or for more than 30
seconds is not recognized and can cause such requests without end. To leave
these requests out, add the token URL to the `ignoreUrls` option of
`@opentelemetry/instrumentation-fetch` in `autoInstrumentations`.

The same applies to the `headers` and `token` callbacks of session replay. Replay
also records the requests of all these callbacks, and a recorded request can start
an upload that needs headers again. If a callback leaves requests running after it
returns, add their address to `sessionReplay.ignoreUrlPatterns` as well. With
`@pydantic/logfire-session-replay` 0.16.0 or earlier, do this for every request
that these callbacks make.

To change the account behind a callback, await `cleanup()`, let the callback
return the new account, and call `configure()` again. `forceFlush()` is not
enough, because the configuration keeps the totals of its metrics and the traces
that tail sampling still holds. Each metrics export repeats the totals since
`configure()`.

Calling `configure()` while a configuration is active or cleaning throws
`logfire-browser: a configuration is already active; await its cleanup before configuring again`.
New spans are non-recording between configurations. Spans retain the provider
generation selected when they start, so end A spans before cleanup A to
guarantee their export; they are not migrated to B. If cleanup rejects, later
configuration is refused until the page reloads because an old producer may
still be active.

Logfire installs one page-stable OpenTelemetry tracer provider, context manager,
and default propagator only when those globals are not already application-owned.
Normal cleanup never disables page globals. If the application owns a context
manager, register it before Logfire and omit `contextManager` from
`configure()`. A Logfire-owned manager remains enabled across generations and
cannot be replaced with a different instance.

Same-page reconfiguration requires bundler deduplication of both
`@pydantic/logfire-browser` and `logfire`. Reconfiguration across duplicate
physical package copies is unsupported because their lifecycle state is not
shared.

Browser pages also flush on document hide. Logfire calls the tracer provider's
`forceFlush()` when the document becomes hidden or the window emits `pagehide`,
which helps export spans during navigation away from the page. The flush sends
the newest spans first in a small keepalive request, and the older spans in a
second request. You can disable that OpenTelemetry behavior with
`batchSpanProcessorConfig.disableAutoFlushOnDocumentHide`, but doing so means
only explicit cleanup or normal batch timing will flush spans.

Recovery is disabled by default. Set `tracePersistence: true` in `configure()` or
`configureFrontend()` to retain unacknowledged trace requests in `sessionStorage`, including
requests already in flight when navigation starts. When the SDK starts in the next
same-origin document in that tab, it retries those requests with their original
span IDs, timestamps, resource, and session attributes. It removes each copy after
successful acknowledgment. This is at-least-once delivery: even an ordinary
navigation can cause duplicates if the collector accepted a request but its
acknowledgment did not reach the old document. Only enable recovery if your
application can accept duplicate spans; do not assume backend deduplication.

The newest chunk sized for keepalive is sent without a stored copy, to avoid
replaying an upload that survives navigation. If keepalive is rejected or disabled
because its shared budget is exhausted, that chunk can be lost. An oversized
newest span remains eligible for recovery. Other requests can still be duplicated
when an acknowledgment is lost.

The SDK stores the scrubbed OTLP payload, without request headers or credentials.
Recovery is isolated by the absolute trace endpoint, a SHA-256 fingerprint of the
configured request headers, and an optional key. For a proxy whose destination
depends on cookies or other state outside those headers, pass
`tracePersistence: { key: 'stable-destination-id' }` in place of `true`, and
change the key when the destination changes. Each request uses a snapshot of its resolved headers, including on retries.

Storage is limited to 32 requests and 2 MiB of UTF-16 data across SDK destinations;
the oldest copies are evicted first, and requests larger than the limit are not
saved. Copies expire after five minutes. Recovery needs Web Crypto, Web Locks,
and writable session storage; it is best effort when those are unavailable, storage is full,
the tab closes, or no instrumented same-origin page opens before expiry. Spans
that were never created, such as resource spans on departures before `load`, are
outside this recovery path. Each request waits for its destination fingerprint
before it is saved and sent, including the first request after headers change.

Web Locks prevent another live SDK instance or same-origin iframe from retrying
requests still owned by a live document. Background recovery sends at most four
requests concurrently, shares the export concurrency limit, and gives new exports
priority. It does not delay `forceFlush()`. Successful requests and permanent
HTTP failures are removed; transient failures are retained for the next document.

Set `tracePersistence: false` in `configure()` or `configureFrontend()` to disable
both storing and recovering requests. Existing copies then remain unused until
they expire on a later enabled startup or the browser clears the tab's storage.

A record that must arrive even if the page unloads soon after, such as the start
of a page-load measurement, can be exported at once with `forceFlush()`. The
request leaves while the page is still alive, so the document-hide flush does
not have to carry it:

```js
import * as logfire from '@pydantic/logfire-browser'

logfire.info('page load started', { route: '/dashboard' })
logfire.forceFlush().catch(() => undefined)
```

`forceFlush()` exports every span that the active configuration has buffered.
Like the document-hide flush, it sends the newest spans first in a small
keepalive request, and the older spans in a second request. So the record you
just ended leads, even when the buffer already holds a whole page load. It rejects when the export fails, and resolves at once when no configuration is
active.

## Pending spans

Browser `configure()` does not install automatic pending-span processing.
Browser apps often produce many short-lived fetch and interaction spans, so
automatic pending spans can significantly increase span volume, network
pressure, and ingestion cost in a user-facing environment.

For long-running browser operations where an immediate placeholder is useful,
call `startPendingSpan()` explicitly:

```js
import * as logfire from '@pydantic/logfire-browser'

const span = logfire.startPendingSpan('Load dashboard', { route: '/dashboard' })
try {
  await loadDashboard()
} finally {
  span.end()
}
```

Manual pending spans still add one placeholder span for each call. Node.js
applications get automatic pending spans from `@pydantic/logfire-node`; Browser
keeps this behavior explicit.

## Contributing

See [CONTRIBUTING.md](https://github.com/pydantic/logfire-js/blob/main/CONTRIBUTING.md) for development instructions.

## License

MIT
