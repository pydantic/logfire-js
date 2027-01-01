---
'logfire': patch
---

Scrub the names of properties, and more of the places where a name and its value are apart.

- A property name that can hold a sensitive value itself is replaced, such as `password=abc`, `session:9f8e7d`, or a URL with credentials. Field names, routes, hosts, packages, and short names such as `Session count` are kept. When several names get the same replacement, the later ones are numbered. A scrubbing callback is also called for such a name, with the name as the value.
- The connections of a Node.js `https.Agent` are recorded under their host and port, without the TLS options that Node.js adds to the name.
- A text value next to an error text that contains a sensitive word is redacted, as in `{ error: 'password is too short', value }`. More members count as values and names, such as `originalValue`, `rejected`, `newValue`, and `attribute`. An error text that quotes the value of a sensitive field is redacted.
- A list of alternating header names and values is recognized under any name, not only as `rawHeaders`.
- A message field that walks into a nested object, such as `{http.url}` for `{ http: { url } }`, or into a list, is scrubbed like the attribute. Names of the semantic conventions are exempt only as top-level attributes.
- A sensitive name that JSON spells with escapes is also found when the JSON is only a part of a text, such as the first line of a stack trace.
- A property name of more than 1,000,000 characters in an object is recorded as `[long name]`.
