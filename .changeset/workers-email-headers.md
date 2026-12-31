---
'@pydantic/otel-cf-workers': minor
'@pydantic/logfire-cf-workers': minor
---

Make email header capture opt-in for Cloudflare Workers, as it already is for request and response headers. Email handler spans no longer record every message header as `email.header.<name>`. To keep the headers you use, select them with the new `handlers.email.captureHeaders` option, for example `['subject']`, or set it to `true` for all headers. The recipient and the `Message-Id` are still recorded.
