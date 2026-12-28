---
"@pydantic/logfire-browser": patch
---

Replace `web_vital.inp.script.invoker` with `web_vital.inp.script.invoker_type` to avoid recording raw URLs and element IDs. Update queries that use the old field to group by invoker type instead. The normalized script URL remains available in `web_vital.inp.script.source_url`.
