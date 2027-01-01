---
'@pydantic/logfire-agent-sandboxes': patch
---

`agentSandboxes()` connects to the host of a linked self-hosted project when neither `url` nor `LOGFIRE_BASE_URL` is set. It reads the credentials file for this, and throws if the file is not valid.
