---
'@pydantic/logfire-session-replay': minor
---

Apply one set of masking rules to page text, metadata, and links, also when a script changes them during a recording.

- Text masking covers the page title and text directly in a shadow root. A text selector that matches a shadow host includes its shadow root.
- The `<meta>` elements that a snapshot leaves out, such as descriptions and social tags, have empty `content` when a script adds them later.
- A link to an element of the page is recorded as the page address and the element ID.

**Behavior change:** with `maskAllImages`, icon links, prefetch links, and other links that can load an image have a placeholder address. Malformed URLs, and URLs longer than 4,096 characters, are recorded as their scheme only. `data:` URLs have no length limit.
