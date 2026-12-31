---
'@pydantic/logfire-session-replay': patch
---

Mask input and option values in replay snapshots, DOM updates, and interactions by default. Replay now hides checked states and omits direct interactions with checkboxes, radio buttons, and select controls. Playback can show a default option regardless of the user’s selection. Set `maskAllInputs: false` only if you intend to capture form values and choices.
