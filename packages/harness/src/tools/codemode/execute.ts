/*
 * The execute tool's description and result formatting are ported from
 * opencode v2.4.4, packages/core/src/codemode/tool.ts, under the MIT notice
 * in catalog.ts beside this file.
 */

import { CodeMode, Tool as CodeModeTool, toolError, type ToolError } from "@ashe-agent/codemode"
import { context as otelContext, type Context as TraceContext } from "@opentelemetry/api"
import { Context, Deferred, Effect, Schema } from "effect"
import {
  builtinTool,
  invokeTool,
  toolPolicy,
  withholdingName,
  type Tool,
  type ToolExecutionPolicy,
  type ToolRun,
} from "../../agent/tools.ts"
import type { ToolContentPart, ToolOutcome } from "../../agent/window.ts"
import { endSpan, recordDuration, startSpan } from "../../telemetry/signals.ts"
import { whollyDenied, type Rule } from "../../permissions/rules.ts"
import { renderCatalog, type CatalogTool } from "./catalog.ts"

/** Limits on each program, as the code mode limits input names them. */
export interface CodeModeLimits {
  readonly toolCalls?: number
  readonly outputBytes?: number
}

const description = [
  "Run JavaScript in a confined Code Mode runtime to script tool calls and compose their results.",
  "Each call is a fresh program; nothing carries over from earlier calls.",
  "Imports, network and filesystem access, and timers are unavailable: there is no `fetch`, `setTimeout`, or sleep. All external access goes through `tools`.",
  "Within `{ code }`, the only callable tools are those explicitly listed in the Code Mode catalog instructions or returned by the `search` function. Inside `{ code }`, ignore tools shown outside the Code Mode catalog. They are not available in the Code Mode runtime.",
  'Call tools through `tools` using only exact paths and signatures from the catalog. Do not infer or normalize tool names; preserve bracket notation such as `tools.<namespace>["tool-name"](input)`.',
  "Prefer an explicit `return`; if omitted, the final top-level expression becomes the result.",
  "Await every call whose completion matters; pending calls are interrupted when execution ends. Run independent calls concurrently with `Promise.allSettled`.",
].join("\n")

/** A program call's path segment: the tool's name with the characters a registered name refuses replaced. */
const segment = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_")

interface CallRecord {
  readonly tool: string
  readonly input: unknown
  status: "running" | "completed" | "error"
}

/** What one execution of a program reports back from its tool calls. */
interface Execution {
  readonly run: ToolRun
  /** Image parts of the program's call results, by the order in which the calls started. */
  readonly images: Array<ReadonlyArray<ToolContentPart>>
  /** How many calls the program has started. */
  calls: number
  /** Tool calls started by this program, in start order. */
  readonly records: Array<CallRecord>
  /** Completed when a call is declined by a plain reject, which ends the program and the turn. */
  readonly declined: Deferred.Deferred<string>
  /** The trace context of the `execute` call, the parent of its program's call spans. */
  readonly trace: TraceContext
  readonly policy: ToolExecutionPolicy
}

/** Per-execution context provided to a cached CodeMode runtime. */
class ProgramExecution extends Context.Service<ProgramExecution, Execution>()("@ashe-agent/codemode/ProgramExecution") {}

/**
 * The code mode tools record over `inventory`, namespaced by MCP server.
 * Each call runs the tool as a direct call would, under the tool's own
 * permission and the shared elapsed execution policy.
 */
const programTools = (inventory: ReadonlyArray<Tool>, catalogOnly: boolean) => {
  // Records without a prototype, so a name such as `__proto__` or `constructor` is an ordinary key.
  const tools: Record<string, Record<string, CodeModeTool.Tool<ProgramExecution>>> = Object.create(null)
  for (const tool of inventory) {
    const namespace = segment(tool.namespace ?? "tools")
    const name = segment(tool.name)
    if (!Object.hasOwn(tools, namespace)) tools[namespace] = Object.create(null)
    tools[namespace]![name] = CodeModeTool.make({
      description: tool.spec.description,
      input: tool.spec.parameters as CodeModeTool.JsonSchema,
      output: Schema.NullOr(Schema.String),
      execute: (input) =>
        catalogOnly
          ? Effect.die("not executable")
          : ProgramExecution.use((execution) => call(tool, `${namespace}.${name}`, input, execution)),
    })
  }
  return tools
}

/** One program call, traced as a child span of the `execute` call. */
const call = (tool: Tool, path: string, input: unknown, execution: Execution): Effect.Effect<string | null, ToolError> =>
  Effect.suspend(() => {
    const attributes = { "ashe_agent.tool": tool.spec.name, "ashe_agent.tool.in_program": true }
    const span = startSpan("ashe_agent.tool_call", attributes, execution.trace)
    const startedAt = performance.now()
    let outcome: ToolOutcome = "canceled"
    let timedOut = false
    return Effect.ensuring(
      runCall(tool, path, input, execution, (ended, expired) => {
        outcome = ended
        timedOut = expired
      }),
      Effect.sync(() => {
        endSpan(
          span,
          { "ashe_agent.tool.outcome": outcome, "ashe_agent.tool.timed_out": timedOut },
          outcome === "canceled" ? "canceled" : undefined,
        )
        recordDuration("ashe_agent.tool_call.duration", (performance.now() - startedAt) / 1000, {
          ...attributes,
          "ashe_agent.tool.outcome": outcome,
          "ashe_agent.tool.timed_out": timedOut,
        })
      }),
    )
  })

const runCall = (
  tool: Tool,
  path: string,
  input: unknown,
  execution: Execution,
  ended: (outcome: ToolOutcome, timedOut: boolean) => void,
): Effect.Effect<string | null, ToolError> =>
  Effect.gen(function* () {
    const index = execution.calls++
    const record: CallRecord = { tool: path, input, status: "running" }
    execution.records.push(record)
    const outer = execution.run
    const result = yield* Effect.promise((signal) => {
      const inner: ToolRun = {
        ...outer,
        signal: AbortSignal.any([outer.signal, signal]),
        authorize: async (check, also) => outer.authorize(check, also === undefined ? signal : AbortSignal.any([signal, also])),
        started: () => {},
        onCancel: () => {},
        programCall: () => {},
      }
      return invokeTool(tool, input, inner, execution.policy)
    })
    ended(result.outcome, result.timedOut === true)
    record.status = result.outcome === "success" ? "completed" : "error"
    if (!outer.signal.aborted) outer.programCall(tool.spec.name, result.outcome)
    const parts = typeof result.content === "string" ? [{ type: "text" as const, text: result.content }] : result.content
    const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
    if (result.outcome === "declined" && result.endTurn) {
      yield* Deferred.succeed(execution.declined, tool.spec.name)
      return yield* Effect.never
    }
    if (result.outcome !== "success") return yield* Effect.fail(toolError(text))
    execution.images[index] = parts.filter((part) => part.type === "image")
    return text === "" ? null : text
  })

/** The callable signatures of `inventory` for the code mode catalog. */
export const catalogTools = (inventory: ReadonlyArray<Tool>): ReadonlyArray<CatalogTool> =>
  CodeMode.make({ tools: programTools(inventory, true) }).catalog

/** The tools code mode may discover and execute: direct-only session, context, artifact, and db tools are excluded. */
export const codeModeInventory = (inventory: ReadonlyArray<Tool>): ReadonlyArray<Tool> =>
  inventory.filter(
    (tool) => tool.namespace !== "session" && tool.namespace !== "context" && tool.namespace !== "artifact" && tool.namespace !== "db",
  )

/**
 * The code mode catalog of a session with `rules`, over the tools
 * `inventory` gives: null when the rules wholly deny `execute`, and
 * without the tools they wholly deny.
 */
export const sessionCodeModeCatalog =
  (inventory: () => ReadonlyArray<Tool>) =>
  (rules: ReadonlyArray<Rule>): string | null =>
    whollyDenied(rules, "execute")
      ? null
      : renderCatalog(
          catalogTools(
            codeModeInventory(inventory()).filter((tool) => !whollyDenied(rules, withholdingName(tool))),
          ),
        )

const sameInventory = (left: ReadonlyArray<Tool>, right: ReadonlyArray<Tool>): boolean =>
  left.length === right.length && left.every((tool, index) => tool === right[index])

/**
 * `execute`: runs a code mode program over the tools `inventory` gives at
 * the call that the session's rules leave offered, under the `execute`
 * permission by `*` and `limits`.
 */
export const executeTool = (
  inventory: () => ReadonlyArray<Tool>,
  limits: CodeModeLimits,
  policy: ToolExecutionPolicy = toolPolicy(),
): Tool => {
  // Reuse the prepared CodeMode runtime across calls while the offered tool list is unchanged.
  let cached: { readonly tools: ReadonlyArray<Tool>; readonly runtime: CodeMode.Runtime<ProgramExecution> } | undefined
  const runtimeFor = (tools: ReadonlyArray<Tool>) => {
    if (cached !== undefined && sameInventory(cached.tools, tools)) return cached.runtime
    const runtime = CodeMode.make({
      tools: programTools(tools, false),
      limits: {
        ...(limits.toolCalls === undefined ? {} : { maxToolCalls: limits.toolCalls }),
        ...(limits.outputBytes === undefined ? {} : { maxOutputBytes: limits.outputBytes }),
      },
    })
    cached = { tools, runtime }
    return runtime
  }

  return builtinTool({
    name: "execute",
    permission: "execute",
    description,
    args: CodeMode.Input,
    prepare: () => ({ check: { permission: "execute", subjects: ["*"], patterns: ["*"] }, plan: undefined }),
    run: async ({ code }, run) => {
      const trace = otelContext.active()
      const offered = codeModeInventory(inventory()).filter(run.offered)
      const runtime = runtimeFor(offered)
      const program = Effect.gen(function* () {
        const execution: Execution = {
          run,
          images: [],
          calls: 0,
          records: [],
          declined: yield* Deferred.make<string>(),
          trace,
          policy,
        }
        const ended = yield* Effect.raceFirst(
          Effect.map(runtime.execute(code).pipe(Effect.provideService(ProgramExecution, execution)), (result) => ({
            result,
          })),
          Effect.map(Deferred.await(execution.declined), (tool) => ({ declined: tool })),
        )
        return { ended, images: execution.images.flatMap((parts) => parts ?? []), records: execution.records }
      })
      const { ended, images, records } = await Effect.runPromise(program, { signal: run.signal })
      const declined = "declined" in ended
      const output = declined
        ? `The user declined the program's call to ${ended.declined}, which ended the program.`
        : formatResult(ended.result, records)
      const { text, kept } = boundImages(output, images, limits.outputBytes)
      const content = kept.length === 0 ? text : [{ type: "text" as const, text }, ...kept]
      if (declined) return { outcome: "declined", content, endTurn: true }
      return { outcome: ended.result.ok ? "success" : "failed", content }
    },
  })
}

/**
 * Keeps the images, in order, while the text and their data fit in
 * `outputBytes`; the text then says how many were left out. That note is
 * host formatting, which the limit does not cover, like the interpreter's
 * own truncation notice.
 */
const boundImages = (text: string, images: ReadonlyArray<ToolContentPart>, outputBytes: number | undefined) => {
  if (outputBytes === undefined || images.length === 0) return { text, kept: images }
  let remaining = outputBytes - Buffer.byteLength(text)
  const kept: Array<ToolContentPart> = []
  for (const image of images) {
    const size = image.type === "image" ? Buffer.byteLength(image.data) : 0
    if (size > remaining) break
    kept.push(image)
    remaining -= size
  }
  const omitted = images.length - kept.length
  if (omitted === 0) return { text, kept }
  return { text: `${text}\n\n${omitted === 1 ? "1 image was" : `${omitted} images were`} left out: the output limit was reached.`, kept }
}

const formatResult = (result: CodeMode.Result, calls: ReadonlyArray<CallRecord>) => {
  const output = result.ok
    ? formatValue(result.value)
    : [
        result.error.message || result.error.kind,
        ...(result.error.suggestions ?? []).filter((hint) => !result.error.message.includes(hint)),
        ...(result.error.kind === "ToolFailure" ? failedCall(calls) : []),
      ]
        .join("\n")
        .trim()
  const warnings =
    result.ok && result.warnings !== undefined && result.warnings.length > 0
      ? `Warnings:\n${result.warnings.map((item) => `- [${item.kind}] ${item.message}`).join("\n")}`
      : undefined
  const logs = result.logs !== undefined && result.logs.length > 0 ? `Logs:\n${result.logs.join("\n")}` : undefined
  // A program that only logs returns undefined (sent as null); omit a bare "null" line before warnings or logs.
  const value = result.ok && result.value === null && (warnings !== undefined || logs !== undefined) ? undefined : output
  return [value, warnings, logs].filter((part) => part !== undefined && part !== "").join("\n\n")
}

const failedCall = (calls: ReadonlyArray<CallRecord>): ReadonlyArray<string> => {
  const failed = calls.filter((entry) => entry.status === "error")
  if (failed.length !== 1 || calls.length < 2) return []
  const [entry] = failed
  const input = JSON.stringify(entry!.input ?? {}) ?? "{}"
  const preview = input.length > 300 ? `${input.slice(0, 300)}…` : input
  const completed = calls.filter((item) => item.status === "completed").length
  return [
    "",
    `Failed call: ${entry!.tool}(${preview})`,
    ...(completed > 0 ? [`Other calls completed: ${completed}. A failed script doesn't undo them.`] : []),
  ]
}

const formatValue = (value: CodeMode.DataValue) => (typeof value === "string" ? value : (JSON.stringify(value) ?? String(value)))
