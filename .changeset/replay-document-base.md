---
'@pydantic/logfire-session-replay': patch
---

Resolve relative fetch and XMLHttpRequest URLs against the document base so replay path redaction works on pages with a `<base>` element.
