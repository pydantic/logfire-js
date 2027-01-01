---
'@pydantic/logfire-node': patch
---

Keep data and credentials with the configuration, project, and host they belong to:

- When `shutdown()` runs out of time, uploads that go on in the background use the credentials the token provider gave last. The provider is not called again for them. Data is dropped if it had not returned a token yet.
- Managed variables use the host of a linked self-hosted project with `sendToLogfire: false` too, as they do with `LOGFIRE_SEND_TO_LOGFIRE=false`. With an API key and no base URL, `configure()` then reads the credentials file, and throws if the file is not valid.
- `createLogfireAPIClient()` treats a blank `apiKey` or `baseUrl` as unset, and reads `LOGFIRE_API_KEY` or `LOGFIRE_BASE_URL` instead.
- Counters, gauges, and histograms of an earlier configuration record nothing after a new `configure()` call, or after the flush of `shutdown()`.
- Requests that a server receives while `shutdown()` flushes are traced with the settings of the HTTP instrumentation, such as `ignoreIncomingRequestHook`, and with the sampling decision of the caller. The span of a request that takes longer than the flush is not sent.
- Without a `baseUrl` and `LOGFIRE_BASE_URL`, `createLogfireAPIClient()` also uses the host of a linked self-hosted project. It reads the credentials file for this, and throws if the file is not valid.
