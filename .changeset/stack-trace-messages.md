---
'logfire': patch
---

Scrub each error message in `exception.stacktrace` as one value. A message of several lines that contains a sensitive word is replaced as a whole. Lines that only resemble a stack frame, such as `at password reset 12:30:45`, count as part of the message.
