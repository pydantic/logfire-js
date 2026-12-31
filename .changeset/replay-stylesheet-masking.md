---
'@pydantic/logfire-session-replay': minor
---

Read stylesheets with the token rules of CSS Syntax when `maskAllImages` is on, so that every form of an image address gets the placeholder: in nested blocks, in `if()` and other functions, in custom properties, and across the text nodes of one `<style>` element. The work is proportional to the length of the stylesheet.

**Behavior change:** comments, and strings that look like a URL outside image values, such as `content: "https://..."` or `img[src="/a.png"]`, are empty in the recording. Declarations that the browser ignores as malformed are left out. Of the `data:` URLs, only embedded images and fonts stay.

**Behavior change:** `redactUrlPatterns` and `transformUrl` also apply to the font, import, and image URLs that stay in a stylesheet. Redaction keeps a query of the URL's own, such as `?v=4`, unless the query holds a `/`, or the URL has the origin of the page and the page query starts with the same text.
