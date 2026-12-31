---
'@pydantic/logfire-node': minor
---

Follow the configuration that the application wrote:

- An instrumentation instance passed through `instrumentations` replaces the automatic one for the same package, together with its `nodeAutoInstrumentations` configuration. A passed mysql2 instance gets `maskStatement: true` unless it sets that option.
- For a project linked to a self-hosted Logfire through its credentials file, managed variables use that host, as telemetry does. Set `variables.baseUrl` to use another one.
- A blank `advanced.baseUrl` or `variables.baseUrl` counts as unset, and `variables: { config: undefined }` selects remote variables.
