---
'@pydantic/logfire-node': patch
---

Apply settings that `configure()` receives from a class instance. Options from getters and methods of the class count like the properties of a plain object, also in `variables`, `fleet`, `sampling`, `scrubbing`, and the settings of each package in `nodeAutoInstrumentations`. An option that such a class sets now takes precedence over its environment variable.
