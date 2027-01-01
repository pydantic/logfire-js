---
'@pydantic/logfire-session-replay': patch
---

Stop uploads that only the replay credentials cause. When a `token` or `headers` function made a request, replay recorded that request and uploaded it, which called the function again, also on an idle page. A request or console message that starts while replay waits for the function now goes with the next upload instead of scheduling one. If the function leaves requests running after it returns, add their addresses to `ignoreUrlPatterns`.
