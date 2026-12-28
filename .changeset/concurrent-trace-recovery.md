---
'@pydantic/logfire-browser': patch
---

Avoid unnecessary trace retries when exporter cleanup fails, when live exports need a recovery slot, or when concurrent recovery encounters a header error. An upload can still be delivered twice if its acknowledgment is lost.
