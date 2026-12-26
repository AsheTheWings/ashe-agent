import { JsonSchema, Schema } from "effect"
import type { SharedMemorySessionAccess } from "../memory/index.ts"
import { PermissionDenied, PermissionRejected, whollyDenied, type PermissionCheck, type Rule } from "../permissions/rules.ts"
import { IntegrityFailure } from "./failure.ts"
import type { ToolSpec } from "./model.ts"
import type { ToolContent, ToolOutcome } from "./window.ts"

export interface ToolClock {
  now(): number
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface ToolExecutionPolicy {
  /** The limit of each invocation without an exact-name override, in milliseconds. */
  readonly globalTimeoutMs: number
  /** Exact registered tool names with a positive limit, or null to disable only their local limit. */
  readonly timeoutOverrides: Readonly<Record<string, number | null>>
  readonly clock: ToolClock
}

export const systemToolClock: ToolClock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export const toolPolicy = (
  globalTimeoutMs = 300_000,
  timeoutOverrides: Readonly<Record<string, number | null>> = {},
  clock: ToolClock = systemToolClock,
): ToolExecutionPolicy => ({ globalTimeoutMs, timeoutOverrides, clock })

/** The invocation's local limit: an exact-name override, or the global limit. */
export const toolTimeout = (policy: ToolExecutionPolicy, name: string): number | null =>
  Object.hasOwn(policy.timeoutOverrides, name) ? policy.timeoutOverrides[name]! : policy.globalTimeoutMs

export class ToolTimedOut extends Error {
  constructor(readonly tool: string, readonly timeoutMs: number) {
    super(`the ${tool} call exceeded its ${timeoutMs} ms execution budget`)
  }
}

/** What a running tool call knows about itself. */
export interface ToolRun {
  readonly sessionId: string
  readonly runId: string
  /** The calling AgentTurn's frozen selection, used to attribute peer submissions. */
  readonly title?: string
  readonly modelId?: string | null
  readonly temperature?: number | null
  readonly reasoningEffort?: string | null
  readonly maxCheckpointWindowSize?: number | null
  readonly modelCallId?: string
  readonly invocationId?: string
  readonly toolCallId: string
  /** The session directory, where shell commands start and against which relative paths resolve. */
  readonly cwd: string
  /** Whether the turn's model takes images in tool results. */
  readonly imageInput: boolean
  /** Whether the turn's model takes native PDF files in tool results. */
  readonly pdfInput?: boolean
  /** Returns up to `count` most recent inline images from the session window, oldest first. */
  readonly recentImages?: (count: number) => ReadonlyArray<{ readonly mimeType: string; readonly data: string }>
  /** Metadata of a retained attachment referenced by this session, without reading its bytes. */
  readonly retainedAttachmentInfo?: (attachmentId: string) => {
    readonly name: string
    readonly mediaType: string
    readonly format: string
  } | null
  /** The retained original of an attachment referenced by this session. */
  readonly readRetainedAttachment?: (attachmentId: string) => {
    readonly name: string
    readonly mediaType: string
    readonly format: string
    readonly prefix: Uint8Array
    readonly load: () => Uint8Array
  } | null
  /** Session-scoped access to canonical cross-session shared memory under `<cwd>/memory/`. */
  readonly sharedMemory?: SharedMemorySessionAccess
  /** Aborted when the turn is canceled or the server stops. */
  readonly signal: AbortSignal
  /** The invocation's absolute deadline on the tool clock; `Infinity` when no limit applies. */
  readonly deadline: number
  /** The clock measuring the deadline and delegated-action timers. */
  readonly clock: ToolClock
  /**
   * Returns when the permission rules let the call run, after an ask if
   * they ask; throws `PermissionDenied` or `PermissionRejected` otherwise.
   * A tool lets those errors propagate, so the tool step turns them into
   * the call's result. An ask is withdrawn when the call's `signal` or the
   * given `signal` aborts.
   */
  readonly authorize: (check: PermissionCheck, signal?: AbortSignal) => Promise<void>
  /**
   * Marks the call as running, emitting `TOOL_EXECUTION_STARTED` once. A
   * tool calls it after authorization and before the call's first effect,
   * so a call that is refused or fails validation never counts as started.
   */
  readonly started: () => void
  /**
   * Sets a note the call's result carries if the turn is canceled while
   * the call runs, such as how to reach a process it leaves running.
   */
  readonly onCancel: (note: string) => void
  /** The note recorded for a canceled or timed-out invocation, such as a process handle. */
  readonly note: () => string | undefined
  /**
   * Records that a tool call the call's code mode program made ended, by
   * the called tool's permission name, emitting `PROGRAM_CALL_FINISHED`.
   */
  readonly programCall: (tool: string, outcome: ToolOutcome) => void
  /** Whether the session's rules leave `tool` offered: false for a tool they wholly deny. */
  readonly offered: (tool: Tool) => boolean
}

/**
 * A tool call's result. A declined result with `endTurn` is a plain
 * reject: the turn makes no further model call.
 */
export type ToolResult =
  | {
      readonly outcome: "success" | "failed"
      readonly content: ToolContent
      readonly timedOut?: boolean
      /** Text captured before model-facing windowing, when it differs from `content`. */
      readonly capturedText?: string
      /** Bytes already omitted by producer collection. */
      readonly captureLossBytes?: number
      /** The tool already applied its own model-facing window, including its execution metadata. */
      readonly alreadyBounded?: boolean
      /** The already-bounded content omits some captured text that history can retain. */
      readonly projectionTruncated?: boolean
      /** Full output selected for history-owned retention. */
      readonly retention?: { readonly text: string; readonly name: string; readonly mediaType: string; readonly captureLossBytes: number }
      /** The bounded observation to keep if recording the retained file fails. */
      readonly retentionFallback?: ToolContent
    }
  | {
      readonly outcome: "declined"
      readonly content: ToolContent
      readonly endTurn: boolean
      readonly timedOut?: boolean
      readonly capturedText?: string
      readonly captureLossBytes?: number
      readonly alreadyBounded?: boolean
      readonly projectionTruncated?: boolean
      readonly retention?: { readonly text: string; readonly name: string; readonly mediaType: string; readonly captureLossBytes: number }
      readonly retentionFallback?: ToolContent
    }

/**
 * A tool the model can call. `run` receives the model's arguments, parsed
 * from JSON and otherwise unchanged. A tool in a namespace is sent to
 * models as `<namespace>_<name>`. `permission` names the permission its
 * calls are decided under, or null for a tool that asks none.
 */
export interface Tool {
  readonly namespace: string | null
  readonly name: string
  readonly permission: string | null
  /** Additional permissions that can authorize calls to this tool independently of `permission`. */
  readonly extraPermissions?: ReadonlyArray<string>
  /** A tool the turn coordinator runs once after the response's ordinary tools settle. */
  readonly defer?: "fork"
  /** Declared client actions the tool needs to produce a result; it is offered only when a subscriber supports all of them. */
  readonly actions?: ReadonlyArray<string>
  /** Whether calls to this tool are offered through Code Mode (`execute`) rather than as a direct tool. */
  readonly codemode?: boolean
  readonly outputSchema?: Record<string, unknown>
  readonly spec: ToolSpec
  readonly run: (args: unknown, run: ToolRun) => Promise<ToolResult>
}

/**
 * The name the rules withhold a tool by: its permission name, or for a
 * tool that asks none, the name the model calls it by.
 */
export const withholdingName = (tool: Tool) => tool.permission ?? tool.spec.name

/** Whether the rules wholly deny every permission a tool can run under. */
export const isToolWithheld = (rules: ReadonlyArray<Rule>, tool: Tool): boolean => {
  const names = [withholdingName(tool), ...(tool.extraPermissions ?? [])]
  return names.every((name) => whollyDenied(rules, name))
}

/** Strictly accepts only `{}` as tool arguments, emitting a closed draft-07 object schema. */
export const EmptyArgs = Schema.Record(Schema.String, Schema.Never)

/** The draft-07 JSON Schema of an Effect Schema, standing alone, its objects closed to other properties. */
export const draft07 = (schema: Schema.Top): Record<string, unknown> => {
  const document = JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" }))
  return {
    ...document.schema,
    ...(Object.keys(document.definitions).length > 0 ? { definitions: document.definitions } : {}),
  } as Record<string, unknown>
}

const MAX_RETURN_SCHEMA_DEPTH = 3

const resolveSchemaRef = (
  ref: string,
  root: Record<string, unknown>,
): Record<string, unknown> | null => {
  const match = /^#\/(?:definitions|\$defs)\/(.+)$/.exec(ref)
  if (match === null) return null
  const key = match[1]!
  const defs = (root.definitions ?? root.$defs) as Record<string, unknown> | undefined
  if (defs === undefined || !Object.hasOwn(defs, key)) return null
  const target = defs[key]
  return target !== null && typeof target === "object" && !Array.isArray(target)
    ? (target as Record<string, unknown>)
    : null
}

const formatSchemaNode = (
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  depth: number,
  seenRefs: ReadonlySet<string>,
): string => {
  if (typeof node.$ref === "string") {
    if (seenRefs.has(node.$ref) || depth >= MAX_RETURN_SCHEMA_DEPTH) return "unknown"
    const resolved = resolveSchemaRef(node.$ref, root)
    if (resolved === null) return "unknown"
    const nextSeen = new Set(seenRefs)
    nextSeen.add(node.$ref)
    return formatSchemaNode(resolved, root, depth, nextSeen)
  }
  if ("const" in node) return JSON.stringify(node.const)
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return node.enum.map((value) => JSON.stringify(value)).join(" | ")
  }
  const union = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null
  if (union !== null && union.length > 0) {
    const parts = [
      ...new Set(
        union
          .filter((branch): branch is Record<string, unknown> => branch !== null && typeof branch === "object" && !Array.isArray(branch))
          .map((branch) => formatSchemaNode(branch, root, depth, seenRefs)),
      ),
    ]
    return parts.length > 0 ? parts.join(" | ") : "unknown"
  }
  if (Array.isArray(node.type)) {
    const parts = [
      ...new Set(
        node.type
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => (entry === "integer" ? "number" : entry)),
      ),
    ]
    return parts.length > 0 ? parts.join(" | ") : "unknown"
  }
  const type = node.type
  if (type === "string" || type === "number" || type === "boolean" || type === "null") return type
  if (type === "integer") return "number"
  if (type === "array") {
    if (depth >= MAX_RETURN_SCHEMA_DEPTH) return "unknown[]"
    const items = node.items
    const itemType =
      items !== null && typeof items === "object" && !Array.isArray(items)
        ? formatSchemaNode(items as Record<string, unknown>, root, depth + 1, seenRefs)
        : "unknown"
    return itemType.includes(" | ") ? `(${itemType})[]` : `${itemType}[]`
  }
  if (type === "object" || (node.properties !== undefined && typeof node.properties === "object")) {
    const props =
      node.properties !== null && typeof node.properties === "object" && !Array.isArray(node.properties)
        ? (node.properties as Record<string, unknown>)
        : null
    if (props !== null && Object.keys(props).length > 0) {
      if (depth >= MAX_RETURN_SCHEMA_DEPTH) return "object"
      const required = new Set(Array.isArray(node.required) ? node.required.filter((k): k is string => typeof k === "string") : [])
      const entries = Object.entries(props).map(([key, value]) => {
        const valueType =
          value !== null && typeof value === "object" && !Array.isArray(value)
            ? formatSchemaNode(value as Record<string, unknown>, root, depth + 1, seenRefs)
            : "unknown"
        return `${key}${required.has(key) ? "" : "?"}: ${valueType}`
      })
      return `{ ${entries.join(", ")} }`
    }
    const additional = node.additionalProperties
    if (additional !== null && typeof additional === "object" && !Array.isArray(additional) && depth < MAX_RETURN_SCHEMA_DEPTH) {
      const valueType = formatSchemaNode(additional as Record<string, unknown>, root, depth + 1, seenRefs)
      return `Record<string, ${valueType}>`
    }
    return "Record<string, unknown>"
  }
  return "unknown"
}

/** Deterministically formats a JSON Schema into a compact single-line return type hint for model tool descriptions. */
export const formatReturnSchema = (schema: Record<string, unknown>): string =>
  formatSchemaNode(schema, schema, 0, new Set())

/** Appends a deterministic return-shape hint to a tool description when an output schema is declared. */
export const appendReturnHint = (description: string, outputSchema: Record<string, unknown> | undefined): string => {
  if (outputSchema === undefined) return description
  const summary = formatReturnSchema(outputSchema)
  if (summary === "" || summary === "unknown") return description
  const base = description.trim().replace(/\.$/, "")
  return base === "" ? `Returns ${summary}.` : `${base}. Returns ${summary}.`
}

/**
 * A built-in tool: the model is offered the draft-07 JSON Schema of `args`,
 * and its arguments are decoded with `args` before `run`. Arguments that do
 * not decode, an argument `args` does not name included, give a failed
 * result naming the problem, and `run` is not
 * called. With `prepare`, the decoded call is authorized by the check it
 * returns, and `run` receives its plan, so the call acts on exactly what
 * was authorized; a result from `prepare` ends the call without running
 * it. The call is marked started just before `run`.
 */
export const builtinTool = <S extends Schema.Codec<unknown, unknown, never, never>, P = undefined>(definition: {
  readonly namespace?: string
  readonly name: string
  readonly permission: string | null
  readonly extraPermissions?: ReadonlyArray<string>
  readonly description: string
  readonly actions?: ReadonlyArray<string>
  readonly defer?: "fork"
  readonly codemode?: boolean
  readonly args: S
  readonly output?: Schema.Top
  readonly prepare?: (args: S["Type"], run: ToolRun) => Prepared<P> | ToolResult | Promise<Prepared<P> | ToolResult>
  readonly run: (args: S["Type"], run: ToolRun, plan: P) => Promise<ToolResult>
}): Tool => {
  const decode = Schema.decodeUnknownExit(definition.args, { onExcessProperty: "error" })
  const namespace = definition.namespace ?? null
  const specName = namespace === null ? definition.name : `${namespace}_${definition.name}`
  const rawParameters = draft07(definition.args)
  if (rawParameters.type !== "object") {
    throw new Error(`tool ${specName} parameters schema must have root type "object", got ${JSON.stringify(rawParameters.type)}`)
  }
  const parameters: Record<string, unknown> =
    rawParameters.properties === undefined && rawParameters.additionalProperties === false
      ? { type: "object", properties: {}, ...rawParameters }
      : rawParameters
  const outputSchema = definition.output === undefined ? undefined : draft07(definition.output)
  return {
    namespace,
    name: definition.name,
    permission: definition.permission,
    ...(definition.extraPermissions === undefined ? {} : { extraPermissions: definition.extraPermissions }),
    ...(definition.defer === undefined ? {} : { defer: definition.defer }),
    ...(definition.actions === undefined ? {} : { actions: definition.actions }),
    ...(definition.codemode === undefined ? {} : { codemode: definition.codemode }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    spec: {
      name: specName,
      description: appendReturnHint(definition.description, outputSchema),
      parameters,
    },
    run: async (args, run) => {
      const decoded = decode(args)
      if (decoded._tag === "Failure") {
        return { outcome: "failed", content: `The arguments do not match the tool's schema: ${String(decoded.cause)}` }
      }
      let plan = undefined as P
      if (definition.prepare !== undefined) {
        const prepared = await definition.prepare(decoded.value, run)
        if ("outcome" in prepared) return prepared
        await run.authorize(prepared.check)
        if (prepared.extraChecks !== undefined) {
          for (const extra of prepared.extraChecks) {
            await run.authorize(extra)
          }
        }
        plan = prepared.plan
      }
      run.started()
      return definition.run(decoded.value, run, plan)
    },
  }
}

/** What a call is authorized for, and the plan it then carries out. */
export interface Prepared<P> {
  readonly check: PermissionCheck
  /** Additional checks that must also pass before `run.started()` emits `TOOL_EXECUTION_STARTED`. */
  readonly extraChecks?: ReadonlyArray<PermissionCheck>
  readonly plan: P
}

/** The result of a tool call that threw: a denial, a reject, or a failure. */
export const failedResult = (error: unknown): ToolResult => {
  if (error instanceof PermissionDenied) {
    return { outcome: "failed", content: "This tool call was denied by configuration and did not run." }
  }
  if (error instanceof PermissionRejected) {
    return error.reason === undefined
      ? { outcome: "declined", content: "The user declined this tool call.", endTurn: true }
      : { outcome: "failed", content: `The user rejected this tool call: ${error.reason}` }
  }
  return { outcome: "failed", content: `The tool failed: ${error instanceof Error ? error.message : String(error)}` }
}

const timeoutResult = (tool: string, timeoutMs: number, started: boolean, note?: string): ToolResult => ({
  outcome: "failed",
  timedOut: true,
  content:
    `${tool} timed out after ${timeoutMs} ms of elapsed execution. ` +
    (started
      ? `Execution had started, so external effects may be partial; this call cannot claim rollback or guaranteed remote termination. Check its effects before deciding whether to retry.${note === undefined ? "" : ` ${note}`}`
      : "Execution had not started, so this invocation changed nothing."),
})

/**
 * Invokes a tool under the common elapsed-time boundary: validation,
 * permission collection, effects, and settlement share one deadline, and a
 * nested call is bounded by the earlier of its own limit and its parent's
 * deadline.
 */
export const invokeTool = async (
  tool: Tool,
  args: unknown,
  run: ToolRun,
  policy: ToolExecutionPolicy,
): Promise<ToolResult> => {
  const { clock } = policy
  const local = toolTimeout(policy, tool.spec.name)
  const startedAt = clock.now()
  const deadline = local === null ? run.deadline : Math.min(run.deadline, startedAt + local)
  if (deadline !== Number.POSITIVE_INFINITY && deadline <= startedAt) {
    return timeoutResult(tool.spec.name, Math.max(0, deadline - startedAt), false)
  }
  const controller = new AbortController()
  const signal = AbortSignal.any([run.signal, controller.signal])
  let started = false
  let timer: unknown = null
  const budget = deadline === Number.POSITIVE_INFINITY ? null : deadline - startedAt
  const expired =
    budget === null
      ? null
      : new Promise<ToolResult>((resolve) => {
          timer = clock.setTimeout(() => {
            const error = new ToolTimedOut(tool.spec.name, budget)
            controller.abort(error)
            resolve(timeoutResult(tool.spec.name, budget, started, run.note()))
          }, budget)
        })
  const execution = (async () => {
    try {
      const inner: ToolRun = {
        ...run,
        signal,
        deadline,
        started: () => {
          started = true
          run.started()
        },
        authorize: (check, also) => run.authorize(check, also === undefined ? signal : AbortSignal.any([signal, also])),
      }
      const result = await tool.run(args, inner)
      if (deadline !== Number.POSITIVE_INFINITY && clock.now() >= deadline) {
        controller.abort(new ToolTimedOut(tool.spec.name, budget ?? 0))
        return timeoutResult(tool.spec.name, budget ?? 0, started, run.note())
      }
      return result
    } catch (error) {
      if (run.signal.aborted) throw error
      if (error instanceof IntegrityFailure) throw error
      return failedResult(error)
    }
  })()
  let onAbort: (() => void) | null = null
  const cancelled =
    run.signal.aborted
      ? Promise.reject(run.signal.reason)
      : new Promise<ToolResult>((_resolve, reject) => {
          onAbort = () => reject(run.signal.reason)
          run.signal.addEventListener("abort", onAbort, { once: true })
        })
  try {
    return expired === null ? await Promise.race([execution, cancelled]) : await Promise.race([execution, expired, cancelled])
  } finally {
    if (timer !== null) clock.clearTimeout(timer)
    if (onAbort !== null) run.signal.removeEventListener("abort", onAbort)
  }
}

const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  let curr = new Array<number>(b.length + 1)
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[b.length]!
}

const toolNameTokens = (name: string): ReadonlySet<string> =>
  new Set(name.split(/[_-]+/).filter((token) => token.length > 0))

const splitToolPrefix = (name: string): { readonly prefix: string | null; readonly rest: string } => {
  const idx = name.indexOf("_")
  return idx > 0 && idx < name.length - 1
    ? { prefix: name.slice(0, idx), rest: name.slice(idx + 1) }
    : { prefix: null, rest: name }
}

/**
 * Returns the closest offered tool name when one clearly resembles `requested`,
 * or `null` when no offered tool is a close match.
 */
export const closestOfferedTool = (requested: string, offered: ReadonlyArray<string>): string | null => {
  const query = requested.trim().toLowerCase()
  if (query.length === 0 || offered.length === 0) return null
  const queryTokens = toolNameTokens(query)
  const queryParts = splitToolPrefix(query)
  let best: { readonly name: string; readonly score: number; readonly distance: number } | null = null

  for (const candidate of offered) {
    const target = candidate.toLowerCase()
    if (target.length === 0) continue
    const distance = levenshtein(query, target)
    const editSim = 1 - distance / Math.max(query.length, target.length)
    const targetTokens = toolNameTokens(target)
    let shared = 0
    for (const token of queryTokens) if (targetTokens.has(token)) shared += 1
    const union = queryTokens.size + targetTokens.size - shared
    const tokenJaccard = union > 0 ? shared / union : 0

    // Prevent a shared namespace prefix alone (e.g. `db_`, `file_`) from suggesting an unrelated tool.
    const targetParts = splitToolPrefix(target)
    if (queryParts.prefix !== null && queryParts.prefix === targetParts.prefix) {
      const restDist = levenshtein(queryParts.rest, targetParts.rest)
      const restSim = 1 - restDist / Math.max(queryParts.rest.length, targetParts.rest.length)
      if (restSim < 0.6 && tokenJaccard < 0.5) continue
    }

    const score = Math.max(editSim, tokenJaccard)
    if (score < 0.6) continue
    if (
      best === null ||
      score > best.score ||
      (score === best.score && distance < best.distance) ||
      (score === best.score && distance === best.distance && candidate < best.name)
    ) {
      best = { name: candidate, score, distance }
    }
  }
  return best?.name ?? null
}
