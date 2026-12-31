---
'logfire': patch
---

Make evals results export and print as intended when their text is long, wrapped in an object, or named by a sensitive key.

- An evaluator that returns a `String`, `Number` or `Boolean` object, such as the result of Hono's `html` helper, now gives one result. Before, a `String` object gave one label per character.
- Scrubbing now also covers evals text that is moved away from its key or cut. This applies to `ConfusionMatrixEvaluator` classes read from a sensitive label or metadata key, online labels and reasons with a sensitive result name, as on case spans, label text in the experiment averages, and `Contains` reasons that show only part of the output. The class labels are also scrubbed in the local report. Matrix rows and counts do not change. A shortened `Contains` reason now names the matched word, as in `(includes 'password')`, or gives only the length of the text.
- With `recordReturn`, the return value is scrubbed when it is recorded, before span processors see it.
- A baggage entry with several scrubbing matches is replaced as a whole on online evaluation records, so records stay small when a call has many results. Matches that a scrubbing callback replaces are not counted.
- Online evaluation results are exported only while the logger provider that was registered when the call started is still in place. Call `waitForEvaluations()` before `shutdown()` or another `configure()` to export all of them. Sinks still receive every result.
- `renderReport()` pads columns to at most 200 characters, so one very long cell no longer widens every row. The report and `progress: true` print control characters as escapes, and mark the continuation lines of an error message with `|`.
- Syntax errors in a dataset file no longer quote the source when the file has text that scrubbing would redact. A YAML error still gives the reason, the line and the column. A JSON error gives a position when the engine reports one.
