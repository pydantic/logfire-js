---
'logfire': minor
'@pydantic/logfire-browser': patch
---

Scrub values that are described by something next to them, and keep the size of scrubbed output bounded.

**Behavior changes:** more values are redacted, and a few are now kept.

- In an object that keeps a sensitive name and its value in separate members, such as `{ loc: ['body', 'password'], input }` or `{ name: 'password', value }`, the value is redacted and the other members are kept. The members that count as values are `actual`, `data`, `input`, `received`, `rejectedValue`, `value`, and `values`. A sensitive `name` or `label` redacts text in the `data`, `input`, or `values` next to it, also in a list. An object there, also as JSON text, is scrubbed by its own names and text, so the input of a tool call such as `{ name: 'create_session', input: { user: 'ann' } }` is kept. Also redacted are the value of a `[name, value]` entry in a list, the argument after a flag such as `--password`, and the matching values in `rawHeaders`. The name in such a list stays readable when it has no digits and matches no custom pattern; otherwise it is scrubbed like other text.
- A `{field}` in a message template is redacted by the name of the field, as the attribute is. Numbers and booleans are kept.
- `db.query.text` and `db.statement` are scrubbed for Redis, Valkey, Memcached, DynamoDB, Cloudflare KV, and Durable Objects. SQL text is still exempt.
- Attribute names that are exempt from scrubbing, such as `http.url`, are exempt only as attributes, not inside a nested value.
- `String` objects and byte arrays are checked as text. `pass_word` and `pass-word` count as `password`.
- Requests, sockets, and other event emitters are recorded without their `_` fields, and nested emitters as their class name, such as `[Socket]`.
- Text that matches an `extraPatterns` entry with regular expression syntax is replaced with `[Scrubbed due to 'custom pattern']`, without quoting the match. A value that consists only of the match is no longer exempt.
- `logfire.scrubbed` lists at most 100 redactions. Values with more than 1,000,000 members are replaced, sparse arrays are recorded as an object of their members, and a message template prints arrays nested more than 20 levels deep as `[array]`.
- In a message, a sensitive name next to JSON text redacts the whole text, as it does in the attributes.
- An `extraPatterns` entry with regular expression syntax that also matches a default word, such as `.*word` and `password`, no longer hides that word in a name.
