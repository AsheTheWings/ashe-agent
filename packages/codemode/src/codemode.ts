import { Effect, Schema } from "effect"
import { diagnostic } from "./diagnostic.js"
import { type Services, type ToolDescription, ToolRuntime } from "./tool-runtime.js"
import type { Tools } from "./tools.js"
import { formatLocation, Runtime as Language } from "psychoscript/effect"

export { formatLocation }

/** A program parsed and compiled by `compile`, which `execute` runs as it would its source. */
export type Script = Language.Script

const compiler = Language.make()

/** Compiles a program without running it, or gives the `Diagnostic` a run of it would fail with first. */
export const compile = (
  code: string,
): { readonly ok: true; readonly value: Script } | { readonly ok: false; readonly error: Diagnostic } => {
  const compiled = compiler.compile(code)
  return compiled.ok ? compiled : { ok: false, error: diagnostic(compiled.error) }
}

/** A tool call admitted during an execution. */
export type { CallResult, Hooks, ToolCall, ToolDescription, ToolInvocation } from "./tool-runtime.js"
/** Signature-construction helpers for host-owned catalog instructions. */
export { searchSignature, toolExpression } from "./tool-runtime.js"

/** Resource budgets enforced independently during each CodeMode program execution. */
export type ExecutionLimits = {
  /**
   * Wall-clock milliseconds before interruption. Result delivery waits for tool cleanup.
   * No default: absent means no timeout.
   */
  readonly timeoutMs?: number
  /** Maximum number of tool calls admitted by the runtime. No default: absent means unlimited. */
  readonly maxToolCalls?: number
  /**
   * Maximum UTF-8 bytes retained from the result and logs. Warnings have a separate equal budget;
   * truncation notices and host formatting are additional.
   */
  readonly maxOutputBytes?: number
}

export type ResolvedExecutionLimits = {
  readonly timeoutMs: number | undefined
  readonly maxToolCalls: number | undefined
  readonly maxOutputBytes: number | undefined
}

/** Configuration shared by `CodeMode.make` and `CodeMode.execute`. */
export type Options<Provided extends Record<string, unknown> = {}> = {
  /** Explicit tools exposed to the program as `tools`. */
  tools?: Provided & Tools<Services<Provided>>
  /** Hooks around every tool call the program makes; see `Hooks`. */
  hooks?: ToolRuntime.Hooks<Services<Provided>>
  /** Resource limits enforced on each execution. */
  limits?: ExecutionLimits
}

/** Options for one CodeMode execution. */
export type ExecuteOptions<Provided extends Record<string, unknown> = {}> = Options<Provided> & {
  /** Source for one program in the supported JavaScript subset. */
  code: string
  /** Read-only JSON values bound in the program's outer global scope (shadowable by top-level declarations). */
  bindings?: Readonly<Record<string, DataValue>>
}

/** A JSON value that can cross the confined interpreter boundary. */
export type DataValue = Schema.Json

/** Schema for a host tool input containing CodeMode source. */
export const Input = Schema.Struct({ code: Schema.String })
export type Input = typeof Input.Type

export const DiagnosticKind = Schema.Literals([
  "ParseError",
  "UnsupportedSyntax",
  "UnknownTool",
  "InvalidToolInput",
  "InvalidToolOutput",
  "InvalidDataValue",
  "ToolCallLimitExceeded",
  "TimeoutExceeded",
  "ToolFailure",
  "ExecutionFailure",
  "Truncated",
])
/** Stable categories produced by program, schema, tool, limit, and truncation diagnostics. */
export type DiagnosticKind = typeof DiagnosticKind.Type

export const Diagnostic = Schema.Struct({
  kind: DiagnosticKind,
  message: Schema.String,
  location: Schema.optionalKey(Schema.Struct({ line: Schema.Number, column: Schema.Number })),
  suggestions: Schema.optionalKey(Schema.Array(Schema.String)),
})
/** A normalized program diagnostic safe to return across an agent tool boundary. */
export type Diagnostic = typeof Diagnostic.Type

const ToolCallSchema = Schema.Struct({ name: Schema.String })
export const Success = Schema.Struct({
  ok: Schema.Literal(true),
  value: Schema.Json,
  warnings: Schema.optionalKey(Schema.Array(Diagnostic)),
  logs: Schema.optionalKey(Schema.Array(Schema.String)),
  truncated: Schema.optionalKey(Schema.Boolean),
  toolCalls: Schema.Array(ToolCallSchema),
})
/** Successful execution after the result has crossed the plain-data boundary. */
export type Success = typeof Success.Type

export const Failure = Schema.Struct({
  ok: Schema.Literal(false),
  error: Diagnostic,
  logs: Schema.optionalKey(Schema.Array(Schema.String)),
  truncated: Schema.optionalKey(Schema.Boolean),
  toolCalls: Schema.Array(ToolCallSchema),
})
/** Failed execution with calls admitted before the diagnostic was produced. */
export type Failure = typeof Failure.Type

/** Schema for the structured success or diagnostic returned by CodeMode execution. */
export const Result = Schema.Union([Success, Failure])
/** Result of executing a CodeMode program. Program failures are data, not Effect failures. */
export type Result = typeof Result.Type

/** Reusable confined runtime over explicit tools. */
export type Runtime<R = never> = {
  readonly catalog: ReadonlyArray<ToolDescription>
  readonly execute: (code: string | Script, bindings?: Readonly<Record<string, DataValue>>) => Effect.Effect<Result, never, R>
}

const resolveExecutionLimits = (limits?: ExecutionLimits): ResolvedExecutionLimits => ({
  timeoutMs: validateLimit("timeoutMs", limits?.timeoutMs, 1),
  maxToolCalls: validateLimit("maxToolCalls", limits?.maxToolCalls, 0),
  maxOutputBytes: validateLimit("maxOutputBytes", limits?.maxOutputBytes, 0),
})

const validateLimit = (name: string, value: number | undefined, minimum: number) => {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum)) {
    throw new RangeError(`${name} must be a safe integer greater than or equal to ${minimum}.`)
  }
  return value
}

/** Executes one Effect-native CodeMode program without constructing a reusable runtime. */
export const execute = <const Provided extends Record<string, unknown>>(
  options: ExecuteOptions<Provided>,
): Effect.Effect<Result, never, Services<Provided>> => make(options).execute(options.code, options.bindings)

/** Creates an Effect-native runtime over explicit, schema-described tools. */
export function make<const Provided extends Record<string, unknown> = {}>(
  options: Options<Provided> = {},
): Runtime<Services<Provided>> {
  type R = Services<Provided>
  const prepared = ToolRuntime.prepare<R>((options.tools ?? {}) as Tools<R>)
  const limits = resolveExecutionLimits(options.limits)
  const hooks = options.hooks ?? {}
  let language: Language.Runtime<R> | undefined
  const runtime = () =>
    (language ??= Language.make({
      globals: (run) => ToolRuntime.globals(prepared, hooks, run, limits.maxToolCalls),
      limits: {
        ...(limits.timeoutMs === undefined ? {} : { timeoutMs: limits.timeoutMs }),
        ...(limits.maxOutputBytes === undefined ? {} : { maxOutputBytes: limits.maxOutputBytes }),
      },
      // Arguments cross as JSON would carry them: functions are left out and promises are awaited.
      translate: { functions: "drop", promises: "await" },
    }) as unknown as Language.Runtime<R>)
  return {
    get catalog() {
      return prepared.catalog
    },
    execute: (code, bindings) =>
      Effect.suspend(() =>
        Effect.map(runtime().program(code, { bindings }).run(), result).pipe(Effect.scoped),
      ),
  }
}

const result = (ended: Language.Outcome): Result => {
  if (ended.ok === "suspended") {
    return {
      ok: false,
      error: { kind: "ExecutionFailure", message: "The program suspended, which is not supported." },
      toolCalls: ToolRuntime.toolCalls(ended.state.header.metadata),
    }
  }
  const { metadata, ...rest } = ended
  const toolCalls = ToolRuntime.toolCalls(metadata)
  if (!rest.ok) return { ...rest, error: diagnostic(rest.error), toolCalls }
  const { warnings, ...value } = rest
  return { ...value, ...(warnings && { warnings: warnings.map(diagnostic) }), toolCalls }
}
