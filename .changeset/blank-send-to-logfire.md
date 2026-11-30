---
'logfire': minor
'@pydantic/logfire-node': minor
---

Treat a blank `LOGFIRE_SEND_TO_LOGFIRE` as unset. With the `if-token-present` default, Node.js now exports when a write token is available, including one from local project credentials. If you use a blank value to disable export, set `LOGFIRE_SEND_TO_LOGFIRE=false` before upgrading.
