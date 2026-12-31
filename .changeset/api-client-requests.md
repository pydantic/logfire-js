---
'logfire': patch
---

Make requests of the hosted datasets and managed variables clients stricter:

- Redirects of requests to the datasets API, and of requests that fetch the variables, are not followed. Set `baseUrl` or `LOGFIRE_BASE_URL` to the final URL of the API.
- An empty dataset, case, or variable id, `.`, and `..` are rejected before a request is sent, because they resolve to another endpoint.
- An API key with characters that an HTTP header cannot hold is reported with a message that does not repeat the key.
- `serializeValue` receives a shortened `context.path` when the path of the parent value is longer than 500 characters.
