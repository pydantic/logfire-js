---
'logfire': patch
'@pydantic/logfire-node': patch
'@pydantic/logfire-cf-workers': patch
'@pydantic/logfire-agent-sandboxes': patch
'@pydantic/logfire-ai-sdk-code-mode': patch
---

Trim Logfire credentials and endpoint overrides before choosing a region or sending a request. Treat blank API keys as missing, and use the effective managed-variable API key for both authorization and region selection. Skip blank Node.js minimum levels and Node.js and Worker deployment environment labels. In Node.js, empty OpAMP settings no longer trigger a Fleet configuration-change warning when their effective values stay the same.
