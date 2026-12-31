---
'logfire': patch
---

Make online evaluation use less memory and scrub its records in every setup.

- Calls, evaluators and sinks that never settle no longer keep the spans, arguments and output of the call in memory.
- `gen_ai.evaluation.result` events are scrubbed before they are emitted, also when the application registered its own `LoggerProvider`.
- The baggage of a call is scrubbed once instead of once per result, and calls with many results let other work run between the events.
- Numbered baggage keys no longer take the place of the evaluation name and score when an event reaches the attribute limit.
- The span of an evaluator that starts after another `configure()` call is no longer sent to the new configuration, except in the browser.
