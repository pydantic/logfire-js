---
'@pydantic/logfire-browser': minor
---

Add `rum.webVitals.routeClock`. A route that redirects to another route before the first input, such as a sign-in callback, now reports a `route_handoff` span with the time it held the screen. When a later route painted the largest element, the LCP span carries that route and a value measured from that route's start, and it keeps the browser's value in `web_vital.lcp.document_value`. Web Vitals metrics keep the browser's value. The option is off by default.
