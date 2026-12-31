---
'logfire': minor
---

Record only named arguments in `instrument()`, and keep the `length` of the function.

**Behavior change:** with `extractArgs: ['user_id']`, arguments after the listed names are no longer recorded as `arg1`, `arg2`, and so on. List a name for every argument to record. With `extractArgs: true`, methods, default values, rest parameters, and arrow functions such as `id => ...` are now recognized, and arguments without a parameter are left out. A destructured object such as `({ id }) => ...` is recorded by position, for example as `arg0`, and scrubbed by its own keys. It is left out when the pattern contains a sensitive name and scrubbing by the keys of the object may not cover the value: in a renamed or nested pattern such as `({ p: password }) => ...`, for an object that is not a plain one, and for a number or boolean. Destructured arrays are left out. When a default value cannot be read from the source of the function, such as a regular expression, the arguments after that parameter are left out. When no parameter can be read, no arguments are recorded.
