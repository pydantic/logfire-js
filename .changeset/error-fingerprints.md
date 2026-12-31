---
'logfire': patch
---

Compute error fingerprints only from the stack frames. Lines of a message that resemble a frame, and the query and fragment of a page URL, no longer change the fingerprint. At most ten causes and fifty errors count.

Fingerprints change for the errors that this affects, so Logfire can open a new issue for them. Other fingerprints stay the same.
