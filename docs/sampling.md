---
title: Sampling
description: Control Logfire TypeScript SDK trace volume with head and tail sampling.
---

# Sampling

Sampling controls which traces are exported. The TypeScript SDK supports head sampling and tail sampling.

## Head Sampling

Head sampling makes a probabilistic decision when a trace starts:

```ts
import * as logfire from '@pydantic/logfire-node'

logfire.configure({
  sampling: { head: 0.1 },
  serviceName: 'checkout-api',
})
```

In Node.js, `LOGFIRE_TRACE_SAMPLE_RATE=0.1` configures head sampling from the environment. The value must read as a number between `0` and `1`; anything else makes `configure()` throw rather than silently exporting every trace. An explicit `sampling` option takes precedence over the environment variable. An explicit `sampling.head` outside `0` to `1` also makes the Node.js `configure()` throw. In the browser, `configure()` warns through the OpenTelemetry diagnostic logger, ignores the value, and keeps every trace, so a mistake in the option cannot stop the page.

## Tail Sampling

Tail sampling can keep traces based on span level or duration:

```ts
logfire.configure({
  sampling: logfire.levelOrDuration({
    durationThreshold: 2.0,
    levelThreshold: 'warning',
  }),
  serviceName: 'checkout-api',
})
```

You can also provide a callback:

```ts
logfire.configure({
  sampling: {
    tail: (spanInfo) => {
      if (spanInfo.level.gte('error')) return 1.0
      if (spanInfo.duration > 1.5) return 1.0
      return 0.0
    },
  },
  serviceName: 'worker',
})
```

The callback does not run again for a log, or for a span that starts or ends, while it is running. These are exported only when their trace is kept. End the spans that the callback starts before it returns, and do not log from work that it starts asynchronously, such as a promise, because later events run the callback again.

Tail sampling buffers spans until a decision can be made. Be conservative in browsers and long-lived processes because buffering can increase memory usage.

In Node.js, pending-span placeholders respect tail-sampling decisions: accepted
traces can emit pending placeholders for still-open spans, while dropped traces
do not export pending placeholders. A trace continued from a remote parent, such
as a request with a `traceparent` header, is not tail-sampled: its spans are
exported with their pending placeholders. Set `advanced.pendingSpans: false` to stop
sending pending placeholders to Logfire; see
[Pending Spans](configuration.md#pending-spans).

See `examples/node/sampling.ts` for a runnable example.
