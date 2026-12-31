---
'logfire': minor
---

Record errors and argument names in evals in the same way as `span()` and `instrument()`.

- A span of a failing case, task, evaluator, or online call has an error status, the error level, and `exception.cause`. At most ten causes are recorded, and exception text, also of each cause, is scrubbed and then cut to 65,536 characters. These spans have no error fingerprint, so a failing case does not open an issue.
- The exported error text of evaluator and report evaluator failures has the same limit. The local report keeps the full text.
- An error thrown by `teardown` after the case failed is recorded as an event. The status and the cause of the span stay those of the first error.
- `logfire.json_schema` of a passing case and of an experiment describes all attributes of the span. Before, the attributes set at the end replaced the schema of the inputs.
- A thrown value that cannot be read or converted to text is reported as `Unknown error`. Before, it could end the run or lose the other evaluators' results.

**Behavior changes** in `withOnlineEvaluation()`:

- The wrapped function keeps the `length` of the original.
- With `extractArgs: ['user_id']`, the span no longer records the arguments after the listed names. With `extractArgs: true`, it leaves out arguments whose parameter cannot be read, such as those after a default value with a regular expression, and destructured parameters. Evaluators still receive all arguments, those without a name as `arg1`, `arg2`, and so on.
- `context.inputs` uses parameter names for more functions: methods, arrow functions without parentheses such as `async text => ...`, and functions with default values or a rest parameter. An evaluator that received the bare value from such a function now receives an object. Pass `extractArgs: false` to keep positional values.
