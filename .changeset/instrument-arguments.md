---
'logfire': minor
---

Record only named arguments in `instrument()`, and keep the `length` of the function.

**Behavior change:** with `extractArgs: ['user_id']`, arguments after the listed names are no longer recorded as `arg1`, `arg2`, and so on. List a name for every argument to record. With `extractArgs: true`, methods, default values, rest parameters, and arrow functions such as `id => ...` are now recognized, and arguments without a parameter are left out. A destructured object such as `({ id }) => ...` is recorded by position, for example as `arg0`, and scrubbed by its own keys. It is left out when the pattern gives a sensitive name to a value under another key, as in `({ p: password }) => ...`. Destructured arrays are left out. When a default value cannot be read from the source of the function, such as a regular expression, the arguments after that parameter are left out. When no parameter can be read, no arguments are recorded.
