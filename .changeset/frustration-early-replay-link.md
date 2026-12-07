---
'@pydantic/logfire-browser': patch
---

Link rage, dead, and slow clicks from the first seconds of a recording to their replay. A full recording links spans only after it passes its minimum duration, so a signal from a click before then had no `logfire.session_replay.id`, and Logfire left it out of the replay's frustration counts, filters, and timeline. The SDK now holds such a signal until the recording passes the minimum, then adds the replay attributes. If the recording ends first, or the page hides, the SDK reports the signal without the link, as before.
