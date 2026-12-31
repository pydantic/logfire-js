---
'@pydantic/logfire-session-replay': patch
---

Stop uploads that only the replay credentials cause. When a `token` or `headers` function made a request, replay recorded that request and uploaded it, which called the function again, also on an idle page. Replay now sends such a request, or a console message of the function, with the next upload.
