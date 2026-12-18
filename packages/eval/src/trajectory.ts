/**
 * Converter from `aa exec --out <dir>` session artifacts to Harbor ATIF-v1.8
 * trajectories and per-model token usage totals, typed against `@ashe-agent/protocol`.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type {
  CheckpointWindowSnapshotSummary,
  ModelCallUsage,
  SessionEvent,
  SessionObservation,
} from "@ashe-agent/protocol"

export interface ModelUsageBucket {
  readonly n_input_tokens: number
  readonly n_cache_tokens: number
  readonly n_output_tokens: number
}

export interface UsageTotals {
  readonly inputTokens: number
  readonly cachedTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly auxInputTokens: number
  readonly auxCachedTokens: number
  readonly auxOutputTokens: number
  readonly byModel: Record<string, ModelUsageBucket>
}

export interface RunMeta {
  readonly sessionId?: string
  readonly retries?: number
  readonly elapsedSec?: number
  readonly error?: string | null
}

export interface AtifBuildResult {
  readonly trajectory: Record<string, unknown> | null
  readonly usage: UsageTotals
}

const isoTimestamp = (ms: unknown): string | null => {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

const nonNegInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null

const parseToolArguments = (raw: string): Record<string, unknown> => {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { value: parsed }
  } catch {
    return { raw }
  }
}

const readJsonFile = <T>(path: string, fallback: T): T => {
  if (!existsSync(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T
  } catch {
    return fallback
  }
}

export const readEventsJsonl = (path: string): Array<SessionEvent> => {
  if (!existsSync(path)) return []
  const events: Array<SessionEvent> = []
  try {
    const lines = readFileSync(path, "utf8").split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          events.push(parsed as SessionEvent)
        }
      } catch {
        // Ignore truncated trailing JSONL line from an interrupted run.
      }
    }
  } catch {
    return []
  }
  return events
}

const usageToStepMetrics = (entry: ModelCallUsage | undefined): Record<string, unknown> | null => {
  const provider = entry?.providerUsage
  if (!provider) return null
  const prompt = nonNegInt(provider.inputTokens)
  const completion = nonNegInt(provider.outputTokens)
  const cached = nonNegInt(provider.cachedTokens)
  const reasoning = nonNegInt(provider.reasoningTokens)
  const total = nonNegInt(provider.totalTokens)
  const metrics: Record<string, unknown> = {}
  if (prompt !== null) metrics.prompt_tokens = prompt
  if (completion !== null) metrics.completion_tokens = completion
  if (cached !== null) metrics.cached_tokens = cached
  const extra: Record<string, number> = {}
  if (reasoning !== null) extra.reasoning_tokens = reasoning
  if (total !== null) extra.total_tokens = total
  if (Object.keys(extra).length > 0) metrics.extra = extra
  return Object.keys(metrics).length > 0 ? metrics : null
}

/** Collects model call IDs started or committed inside ContextManagement workflow spans. */
export const workflowModelCallIds = (events: ReadonlyArray<SessionEvent>): ReadonlySet<string> => {
  const ids = new Set<string>()
  let inWorkflow = false
  for (const envelope of events) {
    const body = envelope.event
    if (!body || typeof body !== "object") continue
    if (body.type === "WORKFLOW_STARTED") {
      inWorkflow = true
    } else if (body.type === "CHECKPOINT_WINDOW_SEEDED" || body.type === "CHECKPOINT_WINDOW_FAILED") {
      inWorkflow = false
    } else if (
      inWorkflow &&
      (body.type === "MODEL_CALL_STARTED" || body.type === "MODEL_CALL_COMMITTED") &&
      typeof body.modelCallId === "string" &&
      body.modelCallId.length > 0
    ) {
      ids.add(body.modelCallId)
    }
  }
  return ids
}

/** Computes aggregate, auxiliary, and per-model token usage from saved session artifacts. */
export const computeUsageTotals = (opts: {
  readonly usageByCallId: Readonly<Record<string, ModelCallUsage>>
  readonly snapshots: ReadonlyArray<CheckpointWindowSnapshotSummary>
  readonly observe: Partial<SessionObservation>
  readonly modelByCallId: Readonly<Record<string, string>>
  readonly defaultModel: string | null
  readonly events?: ReadonlyArray<SessionEvent>
}): UsageTotals => {
  const auxCallIds = new Set<string>(opts.events ? workflowModelCallIds(opts.events) : [])
  for (const snap of opts.snapshots) {
    if (snap && snap.toolCount === 0 && typeof snap.modelCallId === "string" && snap.modelCallId.length > 0) {
      auxCallIds.add(snap.modelCallId)
    }
  }

  let inputTokens = 0
  let cachedTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let auxInputTokens = 0
  let auxCachedTokens = 0
  let auxOutputTokens = 0
  const byModel: Record<string, { n_input_tokens: number; n_cache_tokens: number; n_output_tokens: number }> = {}

  const entries = Object.entries(opts.usageByCallId)
  if (entries.length > 0) {
    for (const [callId, entry] of entries) {
      const provider = entry?.providerUsage
      if (!provider) continue
      const inp = nonNegInt(provider.inputTokens) ?? 0
      const cached = nonNegInt(provider.cachedTokens) ?? 0
      const out = nonNegInt(provider.outputTokens) ?? 0
      const reasoning = nonNegInt(provider.reasoningTokens) ?? 0
      inputTokens += inp
      cachedTokens += cached
      outputTokens += out
      reasoningTokens += reasoning
      if (auxCallIds.has(callId)) {
        auxInputTokens += inp
        auxCachedTokens += cached
        auxOutputTokens += out
      }
      const modelName = opts.modelByCallId[callId] ?? opts.defaultModel
      if (modelName && (inp > 0 || out > 0 || cached > 0)) {
        const bucket = (byModel[modelName] ??= { n_input_tokens: 0, n_cache_tokens: 0, n_output_tokens: 0 })
        bucket.n_input_tokens += inp
        bucket.n_cache_tokens += cached
        bucket.n_output_tokens += out
      }
    }
    // Standalone auxiliary calls (compaction, research, handoff) do not emit window snapshots;
    // their provider usage appears in observe.providerUsage above the per-snapshot sum.
    if (opts.observe.providerUsage) {
      const obs = opts.observe.providerUsage
      const standaloneIn = Math.max(0, (nonNegInt(obs.inputTokens) ?? 0) - inputTokens)
      const standaloneCached = Math.max(0, (nonNegInt(obs.cachedTokens) ?? 0) - cachedTokens)
      const standaloneOut = Math.max(0, (nonNegInt(obs.outputTokens) ?? 0) - outputTokens)
      const standaloneReasoning = Math.max(0, (nonNegInt(obs.reasoningTokens) ?? 0) - reasoningTokens)
      if (standaloneIn > 0 || standaloneOut > 0 || standaloneCached > 0 || standaloneReasoning > 0) {
        inputTokens += standaloneIn
        cachedTokens += standaloneCached
        outputTokens += standaloneOut
        reasoningTokens += standaloneReasoning
        auxInputTokens += standaloneIn
        auxCachedTokens += standaloneCached
        auxOutputTokens += standaloneOut
        if (opts.defaultModel && (standaloneIn > 0 || standaloneOut > 0 || standaloneCached > 0)) {
          const bucket = (byModel[opts.defaultModel] ??= { n_input_tokens: 0, n_cache_tokens: 0, n_output_tokens: 0 })
          bucket.n_input_tokens += standaloneIn
          bucket.n_cache_tokens += standaloneCached
          bucket.n_output_tokens += standaloneOut
        }
      }
    }
  } else if (opts.observe.providerUsage) {
    const obs = opts.observe.providerUsage
    inputTokens = nonNegInt(obs.inputTokens) ?? 0
    cachedTokens = nonNegInt(obs.cachedTokens) ?? 0
    outputTokens = nonNegInt(obs.outputTokens) ?? 0
    reasoningTokens = nonNegInt(obs.reasoningTokens) ?? 0
    if (opts.defaultModel && (inputTokens > 0 || outputTokens > 0 || cachedTokens > 0)) {
      byModel[opts.defaultModel] = {
        n_input_tokens: inputTokens,
        n_cache_tokens: cachedTokens,
        n_output_tokens: outputTokens,
      }
    }
  }

  return {
    inputTokens,
    cachedTokens,
    outputTokens,
    reasoningTokens,
    auxInputTokens,
    auxCachedTokens,
    auxOutputTokens,
    byModel,
  }
}

interface CallAccumulator {
  readonly modelCallId: string
  readonly timestamp: string | null
  readonly modelName: string | null
  readonly reasoningEffort: string | null
  readonly textOrder: Array<string>
  readonly textParts: Record<string, Array<string>>
  readonly reasoningOrder: Array<string>
  readonly reasoningParts: Record<string, Array<string>>
  readonly toolOrder: Array<string>
  readonly tools: Record<string, { readonly name: string; readonly args: Array<string>; committedArgs?: unknown }>
  readonly results: Record<string, { readonly content: string; readonly outcome: string | null }>
  discarded: boolean
}

type RawTimelineItem =
  | { readonly kind: "user" | "system"; readonly timestamp: string | null; readonly message: string }
  | { readonly kind: "call"; readonly callId: string }

/** Pure converter from parsed `aa exec --out` artifacts to an ATIF-v1.8 document and usage totals. */
export const buildAtifTrajectoryFromArtifacts = (opts: {
  readonly events: ReadonlyArray<SessionEvent>
  readonly observe?: Partial<SessionObservation>
  readonly usageByCallId?: Readonly<Record<string, ModelCallUsage>>
  readonly snapshots?: ReadonlyArray<CheckpointWindowSnapshotSummary>
  readonly meta?: RunMeta
  readonly agentName?: string
  readonly agentVersion?: string
  readonly defaultModel?: string | null
}): AtifBuildResult => {
  const observe = opts.observe ?? {}
  const usageByCallId = opts.usageByCallId ?? {}
  const snapshots = opts.snapshots ?? []
  const meta = opts.meta ?? {}
  const agentName = opts.agentName ?? "ashe-agent"
  const agentVersion = opts.agentVersion ?? "unknown"

  const observeModel = observe.selection?.model ?? null
  const fallbackModel =
    typeof observeModel?.id === "string" && observeModel.id.length > 0
      ? observeModel.id
      : (opts.defaultModel ?? null)

  let sessionId: string | null =
    typeof meta.sessionId === "string" && meta.sessionId.length > 0
      ? meta.sessionId
      : typeof observe.sessionId === "string" && observe.sessionId.length > 0
        ? observe.sessionId
        : null

  let currentModel: string | null = fallbackModel
  let currentEffort: string | null =
    typeof observeModel?.reasoningEffort === "string" && observeModel.reasoningEffort.length > 0
      ? observeModel.reasoningEffort
      : null

  const modelByCallId: Record<string, string> = {}
  const rawItems: Array<RawTimelineItem> = []
  const calls = new Map<string, CallAccumulator>()
  const itemToToolCall = new Map<string, { readonly callId: string; readonly tcId: string }>()

  const ensureCall = (callId: string, timestamp: string | null): CallAccumulator => {
    let call = calls.get(callId)
    if (!call) {
      call = {
        modelCallId: callId,
        timestamp,
        modelName: currentModel,
        reasoningEffort: currentEffort,
        textOrder: [],
        textParts: {},
        reasoningOrder: [],
        reasoningParts: {},
        toolOrder: [],
        tools: {},
        results: {},
        discarded: false,
      }
      calls.set(callId, call)
      if (currentModel) modelByCallId[callId] = currentModel
      rawItems.push({ kind: "call", callId })
    }
    return call
  }

  for (const envelope of opts.events) {
    if (sessionId === null && typeof envelope.sessionId === "string" && envelope.sessionId.length > 0) {
      sessionId = envelope.sessionId
    }
    const body = envelope.event
    if (!body || typeof body !== "object") continue
    const ts = isoTimestamp(envelope.timestamp)

    switch (body.type) {
      case "SESSION_CREATED":
      case "TURN_STARTED":
      case "SELECTION_CHANGED": {
        const model = body.selection?.model
        if (model) {
          if (typeof model.id === "string" && model.id.length > 0) currentModel = model.id
          currentEffort =
            typeof model.reasoningEffort === "string" && model.reasoningEffort.length > 0
              ? model.reasoningEffort
              : null
        }
        break
      }
      case "MODEL_CALL_STARTED": {
        if (typeof body.modelCallId === "string" && body.modelCallId.length > 0) {
          ensureCall(body.modelCallId, ts)
        }
        break
      }
      case "MODEL_CALL_DISCARDED": {
        const call = calls.get(body.modelCallId)
        if (call) call.discarded = true
        break
      }
      case "ITEM_STARTED": {
        const item = body.item
        if (item.kind === "assistant" && item.modelCallId !== null) {
          const call = ensureCall(item.modelCallId, ts)
          if (!Object.hasOwn(call.textParts, item.id)) {
            call.textOrder.push(item.id)
            call.textParts[item.id] = []
          }
        } else if (item.kind === "reasoning" && item.modelCallId !== null) {
          const call = ensureCall(item.modelCallId, ts)
          if (!Object.hasOwn(call.reasoningParts, item.id)) {
            call.reasoningOrder.push(item.id)
            call.reasoningParts[item.id] = []
          }
        } else if (item.kind === "tool" && item.tool.modelCallId !== null) {
          const call = ensureCall(item.tool.modelCallId, ts)
          const tcId = item.tool.providerCallId ?? item.id
          itemToToolCall.set(item.id, { callId: item.tool.modelCallId, tcId })
          if (!Object.hasOwn(call.tools, tcId)) {
            call.toolOrder.push(tcId)
            call.tools[tcId] = { name: item.tool.name, args: [] }
          }
        }
        break
      }
      case "ITEM_DELTA": {
        if (body.modelCallId === null) break
        const call = ensureCall(body.modelCallId, ts)
        if (body.field === "text") {
          if (!Object.hasOwn(call.textParts, body.itemId)) {
            call.textOrder.push(body.itemId)
            call.textParts[body.itemId] = []
          }
          call.textParts[body.itemId]!.push(body.delta)
        } else if (body.field === "reasoning") {
          if (!Object.hasOwn(call.reasoningParts, body.itemId)) {
            call.reasoningOrder.push(body.itemId)
            call.reasoningParts[body.itemId] = []
          }
          call.reasoningParts[body.itemId]!.push(body.delta)
        } else if (body.field === "tool_args") {
          const mapped = itemToToolCall.get(body.itemId)
          const tcId = mapped?.tcId ?? body.itemId
          const tool = call.tools[tcId]
          if (tool) tool.args.push(body.delta)
        }
        break
      }
      case "ITEM_COMPLETED": {
        const item = body.item
        if (item.kind === "user") {
          const text = item.parts
            .flatMap((part) => (part.kind === "text" ? [part.text] : []))
            .join("\n")
          rawItems.push({ kind: "user", timestamp: ts, message: text })
        } else if (item.kind === "developer") {
          const joined = item.components
            .map((comp) => (typeof comp?.text === "string" ? comp.text.trim() : ""))
            .filter((text) => text.length > 0)
            .join("\n\n")
          if (joined.length > 0) {
            rawItems.push({ kind: "system", timestamp: ts, message: joined })
          }
        } else if (item.kind === "assistant" && item.modelCallId !== null) {
          const call = ensureCall(item.modelCallId, ts)
          const text = item.parts
            .flatMap((part) => (part.kind === "text" ? [part.text] : []))
            .join("")
          if (!Object.hasOwn(call.textParts, item.id)) call.textOrder.push(item.id)
          call.textParts[item.id] = text.length > 0 ? [text] : []
        } else if (item.kind === "reasoning" && item.modelCallId !== null) {
          const call = ensureCall(item.modelCallId, ts)
          if (!Object.hasOwn(call.reasoningParts, item.id)) call.reasoningOrder.push(item.id)
          call.reasoningParts[item.id] = item.text.length > 0 ? [item.text] : []
        } else if (item.kind === "tool" && item.tool.modelCallId !== null) {
          const call = ensureCall(item.tool.modelCallId, ts)
          const tcId = item.tool.providerCallId ?? item.id
          itemToToolCall.set(item.id, { callId: item.tool.modelCallId, tcId })
          // Register only tool invocations observed before settlement; ignore orphan settled tool results.
          if (item.tool.outcome === null && !Object.hasOwn(call.tools, tcId)) {
            call.toolOrder.push(tcId)
            call.tools[tcId] = { name: item.tool.name, args: [] }
          }
          if (Object.hasOwn(call.tools, tcId)) {
            if (item.tool.arguments.value !== null && item.tool.arguments.value !== undefined) {
              call.tools[tcId]!.committedArgs = item.tool.arguments.value
            }
            if (item.tool.outcome !== null) {
              const content = (item.tool.result?.content ?? [])
                .map((part) => (part.kind === "text" ? part.text : `[media: ${part.name}]`))
                .join("\n")
              call.results[tcId] = { content, outcome: item.tool.outcome }
            }
          }
        }
        break
      }
      default:
        break
    }
  }

  const usage = computeUsageTotals({
    usageByCallId,
    snapshots,
    observe,
    modelByCallId,
    defaultModel: fallbackModel,
    events: opts.events,
  })

  const steps: Array<Record<string, unknown>> = []
  for (const item of rawItems) {
    if (item.kind !== "call") {
      const step: Record<string, unknown> = {
        step_id: steps.length + 1,
        source: item.kind,
        message: item.message,
      }
      if (item.timestamp !== null) step.timestamp = item.timestamp
      steps.push(step)
      continue
    }

    const call = calls.get(item.callId)
    if (!call || call.discarded) continue

    const message = call.textOrder
      .map((id) => call.textParts[id]!.join(""))
      .filter((part) => part.length > 0)
      .join("\n\n")
    const reasoning = call.reasoningOrder
      .map((id) => call.reasoningParts[id]!.join(""))
      .filter((part) => part.length > 0)
      .join("\n\n")
    const toolCalls = call.toolOrder.map((tcId) => {
      const tool = call.tools[tcId]!
      const rawJoined = tool.args.join("")
      const resolvedArgs =
        rawJoined.trim().length > 0
          ? parseToolArguments(rawJoined)
          : tool.committedArgs !== undefined &&
              typeof tool.committedArgs === "object" &&
              tool.committedArgs !== null &&
              !Array.isArray(tool.committedArgs)
            ? (tool.committedArgs as Record<string, unknown>)
            : tool.committedArgs !== undefined
              ? { value: tool.committedArgs }
              : {}
      return {
        tool_call_id: tcId,
        function_name: tool.name,
        arguments: resolvedArgs,
      }
    })
    const obsResults: Array<Record<string, unknown>> = []
    for (const tcId of call.toolOrder) {
      const res = call.results[tcId]
      if (!res) continue
      const obs: Record<string, unknown> = { source_call_id: tcId, content: res.content }
      if (res.outcome !== null) obs.extra = { outcome: res.outcome }
      obsResults.push(obs)
    }

    const stepMetrics = usageToStepMetrics(usageByCallId[call.modelCallId])
    if (!message && !reasoning && toolCalls.length === 0 && stepMetrics === null) continue

    const step: Record<string, unknown> = {
      step_id: steps.length + 1,
      source: "agent",
      message,
      llm_call_count: 1,
    }
    if (call.timestamp !== null) step.timestamp = call.timestamp
    if (call.modelName !== null) step.model_name = call.modelName
    if (call.reasoningEffort !== null) step.reasoning_effort = call.reasoningEffort
    if (reasoning.length > 0) step.reasoning_content = reasoning
    if (toolCalls.length > 0) step.tool_calls = toolCalls
    if (obsResults.length > 0) step.observation = { results: obsResults }
    if (stepMetrics !== null) step.metrics = stepMetrics
    step.extra = { model_call_id: call.modelCallId }
    steps.push(step)
  }

  if (steps.length === 0) return { trajectory: null, usage }

  const agentMeta: Record<string, unknown> = { name: agentName, version: agentVersion }
  if (fallbackModel !== null) agentMeta.model_name = fallbackModel

  const finalMetrics: Record<string, unknown> = {
    total_prompt_tokens: usage.inputTokens,
    total_completion_tokens: usage.outputTokens,
    total_cached_tokens: usage.cachedTokens,
    total_steps: steps.length,
  }
  if (usage.reasoningTokens > 0 || usage.auxInputTokens > 0 || usage.auxOutputTokens > 0) {
    finalMetrics.extra = {
      total_reasoning_tokens: usage.reasoningTokens,
      auxiliary_prompt_tokens: usage.auxInputTokens,
      auxiliary_cached_tokens: usage.auxCachedTokens,
      auxiliary_completion_tokens: usage.auxOutputTokens,
    }
  }

  const trajectory: Record<string, unknown> = {
    schema_version: "ATIF-v1.8",
    agent: agentMeta,
    steps,
    final_metrics: finalMetrics,
  }
  if (sessionId !== null) trajectory.session_id = sessionId

  const extra: Record<string, unknown> = {}
  if (typeof meta.elapsedSec === "number" && Number.isFinite(meta.elapsedSec)) extra.elapsed_sec = meta.elapsedSec
  if (typeof meta.retries === "number" && Number.isInteger(meta.retries)) extra.retries = meta.retries
  if (typeof meta.error === "string" && meta.error.length > 0) extra.error = meta.error
  if (Object.keys(extra).length > 0) trajectory.extra = extra

  return { trajectory, usage }
}

/** Reads `aa exec --out <dir>` artifacts from disk and converts them to ATIF-v1.8. */
export const buildAtifTrajectory = (
  outDir: string,
  opts: {
    readonly agentName?: string
    readonly agentVersion?: string
    readonly defaultModel?: string | null
  } = {},
): AtifBuildResult =>
  buildAtifTrajectoryFromArtifacts({
    events: readEventsJsonl(join(outDir, "events.jsonl")),
    observe: readJsonFile<Partial<SessionObservation>>(join(outDir, "observe.json"), {}),
    usageByCallId: readJsonFile<Record<string, ModelCallUsage>>(join(outDir, "usage.json"), {}),
    snapshots: readJsonFile<Array<CheckpointWindowSnapshotSummary>>(join(outDir, "snapshots.json"), []),
    meta: readJsonFile<RunMeta>(join(outDir, "meta.json"), {}),
    ...(opts.agentName === undefined ? {} : { agentName: opts.agentName }),
    ...(opts.agentVersion === undefined ? {} : { agentVersion: opts.agentVersion }),
    ...(opts.defaultModel === undefined ? {} : { defaultModel: opts.defaultModel }),
  })
