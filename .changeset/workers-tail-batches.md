---
'@pydantic/logfire-cf-workers': patch
---

`exportTailEventsToLogfire()` sends every trace in a batch of tail events. Traces are combined into requests of about 4 million characters, so a large batch takes several requests. The function returns the first response that is not successful, or else the last one.
