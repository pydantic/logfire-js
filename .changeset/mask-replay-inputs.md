---
'@pydantic/logfire-session-replay': minor
---

Mask input and option values in replay snapshots, DOM updates, and interactions when `maskAllInputs` is on, which is the default.

**Behavior change:** with `maskAllInputs: true`, replay now also masks the `value` and `current-value` attributes of custom elements such as `<text-field>`, hides checked states, and omits direct interactions with checkboxes, radio buttons, and select controls. Playback can show a default option regardless of the user's selection. Set `maskAllInputs: false` only if you intend to capture form values and choices.
