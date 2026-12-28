---
'@pydantic/logfire-browser': patch
---

Keep application listeners and click tracing working when the browser prevents changes to the History API. Click messages can omit the navigation destination in these browsers. If the browser locks event listener methods, skip tracing that would prevent listeners from being removed. Registering the same callback for capture and bubble now keeps each registration independent.
