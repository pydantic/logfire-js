---
'logfire': patch
---

Normalize Windows file paths in exception fingerprints, so frames under `src/` or `node_modules/` group the same way as on other platforms. Existing fingerprints of errors raised on Windows can change once.
