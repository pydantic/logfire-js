---
"logfire": minor
---

Make managed variable rendering stricter and more predictable.

- The result of a function default or function override is plain text. `@{...}@` and `{{...}}` in it are not composed or rendered. If you return templates from a function, move the template to a static default or a provider value. A function result cannot name a field inside a `{{...}}` tag; use `{{lookup inputs "@{name}@"}}`.
- Variable templates support the built-in `if`, `unless`, `each`, `with`, and `lookup` helpers. Partials, decorators, `log`, and helpers registered on the shared Handlebars instance are not available. A value that uses partials, decorators, or a helper with arguments falls back to the code default. A helper without arguments, such as `{{currentYear}}`, renders as an empty string, so pass its text as an input.
- Composition and rendering have fixed limits for output, loop iterations, reference lookups, and input size. A value that exceeds a limit falls back to the code default.
- A regex condition does not apply to an attribute value longer than 512 characters, and a rollout uses the first 4,096 characters of a targeting key.
- `render()` on the result of a template variable returns the rendered value.
- Fallbacks return a copy of the code default.
- `defineTemplateVar().get()` resolves with `value: undefined` when rendering fails and the function default throws.
- Variable warnings and errors no longer quote variable text.
- A span scrubs the value of a variable whose name matches a scrubbing pattern, such as `session_greeting`, and scrubs a composed value like the variable it came from.
- Composition inserts all text of a function result without HTML escaping, also array items and the object keys from `@key`. Escape the resolved value before you insert it into HTML.
