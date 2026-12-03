# @ashe-agent/codemode

Confined JavaScript execution over schema-described harness tools, powered by `psychoscript` and adapted from opencode's Code Mode tool runtime.

Programs cannot directly access the network, filesystem, processes, timers, or host modules. They interact with the outside world exclusively through the `tools` record and the built-in `search(...)` function provided by the host, under configurable time, tool-call, and output-byte limits.

## Usage

```ts
import { CodeMode, Namespace, Tool } from "@ashe-agent/codemode"
import { Effect, Schema } from "effect"

const lookupOrder = Tool.make({
  description: "Look up an order by ID",
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String, status: Schema.String }),
  execute: ({ id }) => Effect.succeed({ id, status: "open" }),
})

const runtime = CodeMode.make({
  tools: {
    orders: Namespace.make({
      description: "Purchases and fulfillment",
      tools: { lookup: lookupOrder },
    }),
  },
  limits: { maxToolCalls: 25, maxOutputBytes: 64 * 1024 },
})

const result = await Effect.runPromise(
  runtime.execute(`
    const order = await tools.orders.lookup({ id: "order_42" })
    return { id: order.id, open: order.status !== "complete" }
  `),
)
```

## API

- `Tool.make` declares a schema-described tool. Effect Schemas validate inputs and outputs; JSON Schemas shape the model-visible signature.
- `Namespace.make` attaches a description to a namespace so it participates in tool search.
- `CodeMode.make` creates a reusable runtime with lazy `runtime.catalog` descriptors and `runtime.execute(code, bindings?)`.
- `CodeMode.execute` runs a single program without constructing a reusable runtime.
- `CodeMode.compile` parses and compiles a program without running it.
- `search(query)` is always available inside programs and accepts either a string query or `{ query?, namespace?, limit?, offset? }`. It uses field-weighted BM25 ranking with stemming, camelCase splitting, and prefix matching, and counts toward `maxToolCalls`.

## Results

Every execution resolves to a `CodeMode.Result` value (`{ ok: true, value, warnings?, logs?, truncated?, toolCalls }` or `{ ok: false, error, logs?, truncated?, toolCalls }`). Program failures are returned as data rather than Effect failures; fiber interruption propagates normally.
