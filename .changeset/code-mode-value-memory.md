---
'@pydantic/logfire-ai-sdk-code-mode': patch
---

Code mode uses less host memory and time for large tool arguments and results.

- Results that the code has not awaited yet stay JSON text on the host. The arguments of calls that run together, and the results that arrive together, can need about 1 GB of host memory (or 10 times `limits.toolBytes` or 30 times `limits.toolOutputBytes`, when that is more). A call past that fails with a Python `RuntimeError` that asks the code to wait for fewer calls at a time.
- Dicts with many integer keys no longer block the event loop for seconds when code mode converts them. It can still take long when Monty's client reads them as keyword arguments (`tool(**values)`), and when the tool's schema copies them, as `z.record()` does.
- The list of started calls in an error message shows `<scrubbed>` for a value that the scrubber redacts in the `arguments` attribute because of the data around it, such as `{ loc: ['body', 'password'], input: '...' }`. An error about invalid arguments that quotes such a value names the sensitive word at its end, so that the scrubber redacts the error too, or shows only its length.
