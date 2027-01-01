---
'@pydantic/logfire-cf-workers': patch
---

`instrument()`, `instrumentInProcess()`, `instrumentDO()` and `instrumentTail()` apply options that a configuration class defines as getters, such as `handlers` or `sampling`. They were ignored before.

`instrumentTail()` writes a large trace as several log messages of at most 512 spans and about 1 MB, instead of one message that has to be built in memory at once.
