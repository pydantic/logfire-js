---
'@pydantic/logfire-session-replay': patch
---

Keep recording after a RUM session rotation when the browser grants the new recording's lock late. A new recording's lock no longer has a wait bound, because no other document can hold it; a late grant used to end recording for the rest of the session.
