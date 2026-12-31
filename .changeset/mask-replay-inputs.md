---
'@pydantic/logfire-session-replay': patch
---

Mask input and option values in replay snapshots, DOM updates, and interactions by default. Replay now hides checked states and omits direct interactions with checkboxes and radio buttons. Set `maskAllInputs: false` only if you intend to capture form values and choices.
