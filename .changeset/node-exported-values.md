---
'@pydantic/logfire-node': minor
---

Prepare span values in one order for processors, the console, and export:

- `additionalSpanProcessors` receive scrubbed spans at span end with every sampling configuration, tail sampling included.
- `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` and `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT` apply to span values after scrubbing.
- Console output shows the IDs of parent and linked spans without their trace state, and prints one array entry per line.
- SDK diagnostics show the name, status, and scrubbed message of an error.
