---
title: Scrubbing
description: Scrub sensitive data from Logfire TypeScript SDK span attributes before export.
---

# Scrubbing

The TypeScript SDK scrubs sensitive-looking attribute values before export. Scrubbing applies to every exported span, including spans from automatic instrumentation and attributes set after a span starts, and to span event attributes, span link attributes, Node.js log records, and the result events of [online evaluation](evals.md#online-evaluation) in every runtime.

In the browser and in Cloudflare Workers, span processors you add yourself (`spanProcessors` and `additionalSpanProcessors`) run before this pass and receive unscrubbed spans. In Node.js, `additionalSpanProcessors` receive scrubbed spans when a span ends, with tail sampling too. A tail sampling callback sees the recorded values.

Metrics are not scrubbed. Metric attributes identify a series, and redacting them would merge series that are different. Do not put sensitive values in metric attributes.

In Node.js, `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` and `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT` cut span values after scrubbing. Log record attributes are cut as they are recorded, before scrubbing.

Exception messages are scrubbed wherever they appear: the `exception.message` attribute, the exception event, the span status message, and the message and `Caused by` lines of `exception.stacktrace`. Stack frame lines are kept as they are. Of an exception text longer than 262,144 characters, only the start and the last stack frames are scrubbed and exported; the rest is left out. A stack trace longer than 10,000,000 characters is left out completely, unless you declare `exception.stacktrace` as a safe key. In the browser, `configureFrontend` removes query strings and fragments from URL attributes and from the URLs inside exception stack traces.

Scrubbing looks at the name of a value and at its text, and it looks inside objects, arrays, and JSON text. The name can be a key, a neighbour, or a list item: `{ name: 'password', value }`, `['--password', value]`, and `{ loc: ['body', 'password'], input }` all have their value redacted. A sensitive `name` or `label` redacts text in the `data`, `input`, or `values` next to it, also in a list, and an object there is scrubbed by its own names and text. So `{ name: 'password', data: 'abc' }` is redacted, and the tool call `{ name: 'create_session', input: { user: 'ann' } }` is kept. An object written as JSON text counts as an object, except inside a list. Bytes, dates, URLs, errors, and other objects with their own `toString()` count as text. Numbers and booleans are kept.

The text of an error names the value next to it: in `{ error: 'password is too short', value }`, a `value` that is text is redacted. This applies to `error`, and to `message`, `msg`, `detail`, and `reason` when their text reads like an error. The text itself is redacted when it quotes the value of a sensitive field, as in `{ loc: ['password'], msg: "'abc' is too short" }`. A list that alternates header names and values, such as `rawHeaders` of a Node.js request, is recognized under any name when it has a common header such as `Host`.

The name of a property is exported too, so a name that can hold a sensitive value itself is replaced, for example `{ 'password=abc': 1 }` or `{ 'session:9f8e7d': 1 }`. Field names, routes, hosts, package names, URLs without credentials or a query, and names of up to three words, such as `Session count`, are kept, unless a part of them looks like a generated token. The names of attributes that instrumentation sets directly on a span are not changed. An HTTPS agent of Node.js lists its connections under names that contain its TLS options. Such a name is shortened to the host and port, as in `api.example.com:443 [connection options]`.

SQL text in `db.query.text` and `db.statement` is not scrubbed. The same attributes are scrubbed for key-value stores such as Redis, Memcached, and DynamoDB, whose commands contain keys and values. Span names are not scrubbed, so keep them free of user input.

## Add Patterns

```ts
import * as logfire from '@pydantic/logfire-node'

logfire.configure({
  scrubbing: {
    extraPatterns: ['secret_token', 'internal_customer_note'],
  },
  serviceName: 'checkout-api',
})
```

A pattern is a regular expression, matched without regard to case. When it is a plain word, the replacement quotes the match, as in `[Scrubbed due to 'secret_token']`. When it has regular expression syntax, the match can be the sensitive value itself, so the replacement is `[Scrubbed due to 'custom pattern']`.

## Declare Safe Attribute Keys

Scrubbing checks values as well as keys, so a code-defined label such as `checkout_authenticated` is redacted because it contains `auth`. Declare the attribute keys your application sets from code-defined values to keep them intact:

```ts
logfire.configure({
  scrubbing: {
    safeKeyPrefixes: ['app.checkout.'],
    safeKeys: ['app.result'],
  },
  serviceName: 'checkout-api',
})
```

- `safeKeys` lists exact attribute keys.
- `safeKeyPrefixes` lists key prefixes. Include the trailing separator, so `app.checkout.` does not also match `app.checkout_token`. An empty prefix is rejected.

Neither the key nor the value of a matching attribute is scrubbed, and `extraPatterns` and `callback` do not apply to it. This covers top-level attributes on every exported span, including spans you create with the OpenTelemetry tracer directly, span event and span link attributes, Node.js log record attributes, and message template fields. A field such as `{http.url}` that walks into a nested object is scrubbed. Keys nested inside an object or array attribute value, the span status message, and log record bodies are still scrubbed. `@pydantic/logfire-node`, `@pydantic/logfire-browser`, and `@pydantic/logfire-cf-workers` accept these options, and the browser SDK keeps exempting its own session and URL attributes.

Declare only keys whose values your code controls. A declared key is sent as is, even if a value later carries user input.

## Disable Scrubbing

Disable scrubbing only when you are certain telemetry cannot contain sensitive data:

```ts
logfire.configure({
  scrubbing: false,
  serviceName: 'local-test',
})
```

## Custom Callback

Use a callback for application-specific handling:

```ts
logfire.configure({
  scrubbing: {
    callback: (match) => {
      if (match.path.includes('debug')) return match.value
      return '[scrubbed]'
    },
  },
  serviceName: 'checkout-api',
})
```

Prefer not to attach secrets to span attributes in the first place. Scrubbing is a backstop, not a replacement for careful telemetry design.
