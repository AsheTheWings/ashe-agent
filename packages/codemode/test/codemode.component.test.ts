import { describe, expect, test } from "bun:test"
import { Context, Effect, Fiber, Schema } from "effect"
import { CodeMode, Tool, toolError } from "../src/index.js"

const echo = Tool.make({
  description: "Echo text back to the caller",
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.String,
  execute: ({ text }) => Effect.succeed(text),
})

class Counter extends Context.Service<Counter, { readonly next: () => number }>()("test/Counter") {}

describe("CodeMode execution and limits", () => {
  test("runs programs with tools, bindings, compile, and Effect services", async () => {
    const count = Tool.make({
      description: "Return next counter value",
      input: Schema.Struct({}),
      output: Schema.Number,
      execute: () => Counter.use((counter) => Effect.sync(() => counter.next())),
    })
    const runtime = CodeMode.make({ tools: { math: { count }, text: { echo } } })
    const compiled = CodeMode.compile(`
      const first = await tools.math.count()
      const second = await tools.math.count()
      const msg = await tools.text.echo({ text: label })
      return { first, second, msg }
    `)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return

    let n = 0
    const result = await Effect.runPromise(
      runtime.execute(compiled.value, { label: "ok" }).pipe(
        Effect.provideService(Counter, { next: () => ++n }),
      ),
    )
    expect(result).toEqual({
      ok: true,
      value: { first: 1, second: 2, msg: "ok" },
      toolCalls: [{ name: "math.count" }, { name: "math.count" }, { name: "text.echo" }],
    })
  })

  test("supports classes, getters/setters, bounded BigInt, and stack traces", async () => {
    const runtime = CodeMode.make({ tools: {} })
    const ok = await Effect.runPromise(
      runtime.execute(`
        class Box {
          constructor(v) { this._v = v }
          get value() { return this._v }
          set value(next) { this._v = next }
        }
        const box = new Box(41)
        box.value = box.value + 1
        const big = (100000000000000000000n + 23n).toString()
        return { value: box.value, big }
      `),
    )
    expect(ok).toEqual({ ok: true, value: { value: 42, big: "100000000000000000023" }, toolCalls: [] })

    const err = await Effect.runPromise(
      runtime.execute(`
        function boom() { throw new Error("kaboom") }
        boom()
      `),
    )
    expect(err.ok).toBe(false)
    if (err.ok) return
    expect(err.error.kind).toBe("ExecutionFailure")
    expect(err.error.message).toContain("kaboom")
    expect(err.error.message).toContain("at boom")
  })

  test("enforces tool.before and tool.after hooks", async () => {
    const trace: Array<string> = []
    const runtime = CodeMode.make({
      tools: { text: { echo } },
      hooks: {
        "tool.before": (call) =>
          Effect.gen(function* () {
            trace.push(`before:${call.name}`)
            if ((call.input as { text: string }).text === "block") {
              return yield* Effect.fail(toolError("blocked by hook"))
            }
          }),
        "tool.after": (call, result) =>
          Effect.sync(() => {
            trace.push(`after:${call.name}:${result.status}`)
          }),
      },
    })

    const result = await Effect.runPromise(
      runtime.execute(`
        const allowed = await tools.text.echo({ text: "hi" })
        let caught = null
        try {
          await tools.text.echo({ text: "block" })
        } catch (error) {
          caught = error.message
        }
        return { allowed, caught }
      `),
    )
    expect(result).toEqual({
      ok: true,
      value: { allowed: "hi", caught: "blocked by hook" },
      toolCalls: [{ name: "text.echo" }, { name: "text.echo" }],
    })
    expect(trace).toEqual(["before:text.echo", "after:text.echo:success", "before:text.echo"])
  })

  test("ranks tools with field-weighted BM25, stemming, camelCase, prefixes, and exact-match pagination", async () => {
    const stub = (description: string, params: Record<string, { type: "string" }> = {}) =>
      Tool.make({
        description,
        input: { type: "object", properties: params },
        output: Schema.Null,
        execute: () => Effect.succeed(null),
      })

    const runtime = CodeMode.make({
      tools: {
        github: {
          listUsers: stub("List organization users"),
          listUserGroups: stub("List organization user groups"),
          getTerminal: stub("Inspect terminal session"),
          createIssue: stub("Create a new issue", { repository: { type: "string" } }),
        },
        billing: {
          getStatuses: stub("Fetch account statuses"),
        },
      },
    })

    const users = await Effect.runPromise(runtime.execute(`return search("user").items.map((item) => item.path)`))
    expect(users).toMatchObject({ ok: true, value: ["tools.github.listUsers", "tools.github.listUserGroups"] })

    const prefix = await Effect.runPromise(runtime.execute(`return search("term").items.map((item) => item.path)`))
    expect(prefix).toMatchObject({ ok: true, value: ["tools.github.getTerminal"] })

    const stemmed = await Effect.runPromise(runtime.execute(`return search("status").items.map((item) => item.path)`))
    expect(stemmed).toMatchObject({ ok: true, value: ["tools.billing.getStatuses"] })

    const exactPastOffset = await Effect.runPromise(
      runtime.execute(`return search({ query: "github.createIssue", offset: 1 })`),
    )
    expect(exactPastOffset).toMatchObject({ ok: true, value: { items: [], remaining: 0, next: null } })
  })

  test("enforces maxToolCalls, maxOutputBytes, timeoutMs, and host responsiveness", async () => {
    expect(() => CodeMode.make({ limits: { maxToolCalls: -1 } })).toThrow(RangeError)
    expect(() => CodeMode.make({ limits: { timeoutMs: 0 } })).toThrow(RangeError)
    expect(() => CodeMode.make({ limits: { maxOutputBytes: -1 } })).toThrow(RangeError)

    const limitedCalls = CodeMode.make({ tools: { text: { echo } }, limits: { maxToolCalls: 1 } })
    const callErr = await Effect.runPromise(
      limitedCalls.execute(`await tools.text.echo({ text: "a" }); return await tools.text.echo({ text: "b" })`),
    )
    expect(callErr).toMatchObject({ ok: false, error: { kind: "ToolCallLimitExceeded" }, toolCalls: [{ name: "text.echo" }] })

    const limitedOut = CodeMode.make({ tools: {}, limits: { maxOutputBytes: 16 } })
    const outRes = await Effect.runPromise(limitedOut.execute(`return "x".repeat(500)`))
    expect(outRes.ok).toBe(true)
    if (outRes.ok) {
      expect(outRes.truncated).toBe(true)
      expect(String(outRes.value)).not.toContain("x".repeat(17))
    }

    const timed = CodeMode.make({ tools: {}, limits: { timeoutMs: 50 } })
    const timeoutRes = await Effect.runPromise(timed.execute(`while (true) {}`))
    expect(timeoutRes).toMatchObject({ ok: false, error: { kind: "TimeoutExceeded" } })

    let ticks = 0
    const responsive = await Effect.runPromise(
      Effect.gen(function* () {
        const counter = yield* Effect.forkChild(
          Effect.forever(Effect.andThen(Effect.yieldNow, Effect.sync(() => { ticks += 1 }))),
        )
        const result = yield* CodeMode.make({ tools: {} }).execute(
          `let t = 0; for (let i = 0; i < 500_000; i++) t += i % 3; return t`,
        )
        yield* Fiber.interrupt(counter)
        return result
      }),
    )
    expect(responsive).toMatchObject({ ok: true, value: 499_999 })
    expect(ticks).toBeGreaterThan(0)
  })
})
