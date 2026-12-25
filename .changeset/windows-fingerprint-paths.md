---
'logfire': patch
---

Normalize Windows file paths in exception fingerprints, so the same error groups into one issue whatever directory the app runs from. Existing fingerprints of errors raised on Windows change once.
