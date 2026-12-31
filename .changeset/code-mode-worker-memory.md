---
'@pydantic/logfire-ai-sdk-code-mode': patch
---

Code mode starts a new sandbox session when Monty ends the worker at its memory limit, for example because a tool result does not fit in the sandbox's memory. The error tells the model that the session was reset and lists the tool calls that already started, so the agent run can continue.
