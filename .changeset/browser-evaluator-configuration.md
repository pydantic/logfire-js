---
'@pydantic/logfire-browser': patch
---

Keep the span of an online evaluator with the configuration under which the evaluated call started. If that configuration has ended when the evaluator starts, its span is not recorded, instead of going to the next configuration.
