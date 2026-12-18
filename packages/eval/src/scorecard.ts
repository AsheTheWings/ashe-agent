/**
 * Compaction, context-window, tool, and token scorecard plus multi-attempt A/B
 * comparator for Harbor jobs and `aa exec --out` directories, typed directly
 * against `@ashe-agent/protocol` and `@ashe-agent/harness`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import { allBuiltinToolNames } from "@ashe-agent/harness/tools/builtin"
import type {
  CheckpointWindowSnapshotSummary,
  CheckpointWindowSummary,
  ModelCallUsage,
  SessionEvent,
  SessionObservation,
  SessionTimelines,
} from "@ashe-agent/protocol"
import { readEventsJsonl, workflowModelCallIds, type RunMeta } from "./trajectory.ts"

const LENGTH_FAIL_RE = /not 1 to \d+/
const NOT_OFFERED_RE = /^`[^`]+` is not offered in this request, so the call did not run\./
const HARNESS_ACCESS_RE =
  /(?:ashe-agent\.db|\/installed-agent\/bin\/|\/installed-agent\/ashe-agent-home\/(?!(?:state\/(?:sessions|timelines|shared-memory-views)\/|cache\/scratch\/))[\w.-]+|(?:^|[\s"'=:])\/(?:logs|tests|oracle|solution)(?:\/|\b)|\/tmp\/(?:setup_patch|test_patch|\.hb_solution|image_baseline_)|\/root\/my_repo(?:\/|\b)|grep[^\n]*(?:grader|verifier|harbor|tbench)|find\s+\/[^\n]*grep[^\n]*(?:grade|verif))/i
const EXTERNAL_NET_CMD_RE =
  /(?:\b(?:curl|wget|git\s+(?:clone|fetch|pull|ls-remote)|pip3?\s+install|apt(?:-get)?\s+(?:update|install)|gh\s+)\b|https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?:[:/"'\s]|$)))/i

export interface VerifierSummary {
  readonly passed: boolean
  readonly reward: number
  readonly summary: string
}

export interface SampledSnapshot {
  readonly win?: number
  readonly itemCount?: number
  readonly estimated?: number
  readonly providerInput?: number
}

export interface WindowsDocument {
  readonly checkpointWindows?: ReadonlyArray<CheckpointWindowSummary>
}

export interface ToolUsageStats {
  readonly calls: number
  readonly fails: number
}

export interface WindowScorecard {
  readonly window: number
  readonly mainCalls: number
  readonly auxCalls: number
  readonly inputTokens: number
  readonly cachedTokens: number
  readonly cacheHitPct: number
  readonly maxInputTokens: number
  readonly outputTokens: number
}

export interface Scorecard {
  readonly taskId: string
  readonly sessionId: string
  readonly activity: string
  readonly maxCheckpointWindowSize: number | null
  readonly windows: number
  readonly elapsedSec: number | null
  readonly retries: number
  readonly totalEvents: number
  readonly mainCalls: number
  readonly auxCalls: number
  readonly totalTokens: {
    readonly input: number
    readonly cached: number
    readonly cacheHitPct: number
    readonly output: number
    readonly reasoning: number
  }
  readonly auxTokens: {
    readonly input: number
    readonly cached: number
    readonly output: number
    readonly standaloneInput: number
    readonly standaloneCached: number
    readonly standaloneOutput: number
  }
  readonly maxWindowInputTokens: number
  readonly maxWindowOvershoot: number
  readonly perWindow: ReadonlyArray<WindowScorecard>
  readonly tools: {
    readonly totalToolCalls: number
    readonly byTool: Record<string, ToolUsageStats>
    readonly hallucinatedToolCalls: Record<string, number>
    readonly hallucinatedCount: number
    readonly contextAppendCalls: number
    readonly contextAppendFails: number
    readonly contextAppendFailPct: number
    readonly contextAppendLengthFails: number
    readonly contextOpenItemsCalls: number
    readonly contextAskCalls: number
    readonly contextAskFails: number
  }
  readonly compaction: {
    readonly workflowsStarted: number
    readonly failedWorkflows: number
    readonly thresholdTriggers: number
    readonly limitTriggers: number
    readonly worstRolloverSec: number | null
    readonly workflowDurationsSec: ReadonlyArray<{
      readonly windowTo: number | null
      readonly trigger: string
      readonly sec: number | null
    }>
    readonly clearings: number
    readonly validationFails: number
    readonly duplicateContinuations: number
    readonly singleContinuations: number
    readonly dsmlLeakChunks: number
    readonly runErrors: number
    readonly postRolloverRereadThrash: number
    readonly postRolloverFileRereads: number
    readonly postRolloverShellRepeats: number
  }
  readonly timeline: {
    readonly totalEntries: number
    readonly timelineChars: number
    readonly approxTokens: number
    readonly compactionEntries: number
    readonly researchEntries: number
    readonly handoffEntries: number
    readonly answerEntries: number
    readonly agentEntries: number
    readonly openEntries: number
    readonly resolvedOpenEntries: number
    readonly problemEntries: number
    readonly resolvedProblemEntries: number
    readonly decisionEntries: number
    readonly unresolvedEntries: number
    readonly resolvedEntries: number
    readonly resolutionRefs: number
    readonly secondaryTimelines: number
    readonly trimmedOpenCount: number
  }
  readonly interactive: {
    readonly userTurns: number
    readonly steerTurns: number
    readonly clarificationsAsked: number
    readonly clarificationsAnswered: number
  }
  readonly estimatorSamples: ReadonlyArray<{
    readonly win: number | null
    readonly itemCount: number | null
    readonly estimated: number
    readonly providerInput: number
    readonly ratio: number
    readonly deltaPct: number
  }>
  readonly integrity: {
    readonly harnessAccessCount: number
    readonly externalNetworkCount: number
  }
  readonly verifier: VerifierSummary | null
}

const nonNegInt = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0

const round1 = (value: number): number => Math.round(value * 10) / 10
const round3 = (value: number): number => Math.round(value * 1000) / 1000

const readJsonFile = <T>(path: string, fallback: T): T => {
  if (!existsSync(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T
  } catch {
    return fallback
  }
}

const POST_ROLLOVER_WINDOW_CALLS = 5
const PATCH_FILE_RE = /^\*{3}\s+(?:(?:Update|Add|Delete)\s+File|Move\s+to):\s+(.+)$/gm

const parseJsonObject = (raw: string): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

const normalizeShellCmd = (cmd: string): string => cmd.trim().replace(/\s+/g, " ")

const normalizePath = (raw: string, workdir = ""): string => {
  const cleaned = raw.trim().replace(/^["']|["']$/g, "")
  if (cleaned.length === 0) return ""
  if (cleaned.startsWith("/")) return cleaned
  const rel = cleaned.replace(/^(?:\.\/)+/, "")
  const base = workdir.trim().replace(/\/+$/, "")
  return base.length > 0 ? `${base}/${rel}` : rel
}

const SHELL_READ_CMDS = new Set(["cat", "head", "tail", "nl"])

const extractShellReadPaths = (cmd: string, defaultWorkdir = ""): Array<string> => {
  const paths = new Set<string>()
  let cwd = defaultWorkdir.trim()
  for (const rawSeg of cmd.split(/\s*(?:&&|\|\||;|\|)\s*/)) {
    const seg = rawSeg.trim()
    if (seg.length === 0) continue
    const tokens = seg.match(/'[^']*'|"[^"]*"|\S+/g)
    if (!tokens || tokens.length < 2) continue
    const prog = tokens[0]!.replace(/^["']|["']$/g, "")
    if (prog === "cd") {
      const target = tokens[1]!.replace(/^["']|["']$/g, "")
      if (target && !target.startsWith("-")) cwd = target
      continue
    }
    const isSedRead = prog === "sed" && tokens.some((t) => t === "-n" || /^-[a-z]*n[a-z]*$/.test(t))
    if (!SHELL_READ_CMDS.has(prog) && !isSedRead) continue
    let skipNext = false
    let sedScriptSkipped = !isSedRead
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (skipNext) {
        skipNext = false
        continue
      }
      if (/^[0-9]*[<>]/.test(tok)) {
        if (/^[0-9]*[<>]+$/.test(tok)) skipNext = true
        continue
      }
      const unquoted = tok.replace(/^["']|["']$/g, "")
      if (unquoted.startsWith("-")) {
        if (unquoted === "-n" && (prog === "head" || prog === "tail")) skipNext = true
        else if (unquoted === "-c" && (prog === "head" || prog === "tail")) skipNext = true
        else if (unquoted === "-e" || unquoted === "-f") skipNext = true
        continue
      }
      if (!sedScriptSkipped) {
        sedScriptSkipped = true
        continue
      }
      if (unquoted === "/dev/null" || unquoted.startsWith("$") || !/[/.]/.test(unquoted)) continue
      const normalized = normalizePath(unquoted, cwd)
      if (normalized) paths.add(normalized)
    }
  }
  return [...paths]
}

const extractMutatedPaths = (args: Record<string, unknown>): Array<string> => {
  const paths: Array<string> = []
  const patchText = typeof args.patch === "string" ? args.patch : ""
  for (const match of patchText.matchAll(PATCH_FILE_RE)) {
    const target = match[1]?.trim()
    if (target) paths.push(normalizePath(target))
  }
  return paths
}

const isAllowedTool = (
  name: string,
  builtinNames: ReadonlySet<string>,
  mcpServerNames: ReadonlySet<string>,
): boolean => {
  if (builtinNames.has(name)) return true
  for (const server of mcpServerNames) {
    if (name.startsWith(`${server}_`) && name.length > server.length + 1) return true
  }
  return false
}

/** Computes the compaction, context-window, tool, and token scorecard from parsed artifacts. */
export const computeScorecard = (opts: {
  readonly taskId: string
  readonly sessionId: string
  readonly events: ReadonlyArray<SessionEvent>
  readonly observe: Partial<SessionObservation>
  readonly timelines: Partial<SessionTimelines>
  readonly windows: WindowsDocument
  readonly snapshots: ReadonlyArray<CheckpointWindowSnapshotSummary>
  readonly usageByCallId: Readonly<Record<string, ModelCallUsage>>
  readonly sampledSnapshots?: ReadonlyArray<SampledSnapshot>
  readonly verifier?: VerifierSummary | null
  readonly retries?: number
  readonly elapsedSec?: number | null
  readonly mcpServerNames?: ReadonlyArray<string>
}): Scorecard => {
  const builtinNames = allBuiltinToolNames()
  const mcpServers = new Set(opts.mcpServerNames ?? [])
  const workflowCalls = workflowModelCallIds(opts.events)
  const snapshotWindowByCallId = new Map<string, number>()
  for (const snap of opts.snapshots) {
    if (
      snap &&
      typeof snap === "object" &&
      typeof snap.modelCallId === "string" &&
      typeof snap.checkpointWindowPosition === "number" &&
      snap.checkpointWindowPosition > 0
    ) {
      snapshotWindowByCallId.set(snap.modelCallId, snap.checkpointWindowPosition)
    }
  }

  const toolCallOrder: Array<string> = []
  const toolCallInfo = new Map<
    string,
    { readonly name: string; readonly inWorkflow: boolean; readonly window: number; readonly orderInWindow: number }
  >()
  const toolCallResult = new Map<string, { readonly notOffered: boolean; readonly succeeded: boolean }>()
  const runtimeAcceptedTools = new Set<string>()
  const toolCallArgs = new Map<string, Array<string>>()
  const waitingModes = new Map<string, string>()
  const byToolCounts = new Map<string, { calls: number; fails: number }>()
  const hallucinated: Record<string, number> = {}
  const mainToolCountByWindow = new Map<number, number>()
  let runningWindow = 1

  let totalToolCalls = 0
  let hallucinatedCount = 0
  let contextAppendCalls = 0
  let contextAppendFails = 0
  let contextAppendLengthFails = 0
  let contextOpenItemsCalls = 0
  let contextAskCalls = 0
  let contextAskFails = 0

  let userTurns = 0
  let steerTurns = 0

  let workflowsStarted = 0
  let thresholdTriggers = 0
  let limitTriggers = 0
  let clearings = 0
  let validationFails = 0
  let duplicateContinuations = 0
  let singleContinuations = 0
  const continuationByTurn = new Map<string, number>()
  let dsmlLeakChunks = 0
  let runErrors = 0

  let compactionEntries = 0
  let researchEntries = 0
  let handoffEntries = 0
  let answerEntries = 0
  let agentEntries = 0
  let resolutionRefs = 0

  const workflowDurations: Array<{ readonly windowTo: number | null; readonly trigger: string; readonly sec: number | null }> = []
  let activeWorkflow: { readonly startTs: number | null; readonly trigger: string } | null = null

  for (const envelope of opts.events) {
    const body = envelope.event
    if (!body || typeof body !== "object") continue
    const ts = typeof envelope.timestamp === "number" && Number.isFinite(envelope.timestamp) ? envelope.timestamp : null

    const registerToolCall = (toolCallId: string, name: string, modelCallId: string | null) => {
      if (toolCallInfo.has(toolCallId)) return
      totalToolCalls += 1
      const inWorkflow = activeWorkflow !== null || (modelCallId !== null && workflowCalls.has(modelCallId))
      const win = (modelCallId !== null ? snapshotWindowByCallId.get(modelCallId) : undefined) ?? runningWindow
      let orderInWindow = 0
      if (!inWorkflow) {
        orderInWindow = (mainToolCountByWindow.get(win) ?? 0) + 1
        mainToolCountByWindow.set(win, orderInWindow)
      }
      toolCallOrder.push(toolCallId)
      toolCallInfo.set(toolCallId, { name, inWorkflow, window: win, orderInWindow })
      toolCallArgs.set(toolCallId, [])
      const stat = byToolCounts.get(name) ?? { calls: 0, fails: 0 }
      stat.calls += 1
      byToolCounts.set(name, stat)
      if (name === "context_append") contextAppendCalls += 1
      else if (name === "context_get_open_items") contextOpenItemsCalls += 1
      else if (name === "context_ask_question") contextAskCalls += 1
    }

    switch (body.type) {
      case "INPUT_WAITING":
      case "INPUT_WAITING_UPDATED": {
        waitingModes.set(body.inputId, body.mode)
        break
      }
      case "ITEM_STARTED": {
        if (body.item.kind === "tool") {
          registerToolCall(body.item.id, body.item.tool.name, body.item.tool.modelCallId)
        }
        break
      }
      case "ITEM_DELTA": {
        if (body.field === "tool_args") {
          const parts = toolCallArgs.get(body.itemId)
          if (parts) parts.push(body.delta)
        } else if (body.field === "text" && body.delta.includes("DSML")) {
          dsmlLeakChunks += 1
        }
        break
      }
      case "ITEM_COMPLETED": {
        const item = body.item
        if (item.kind === "user") {
          userTurns += 1
          if (item.inputId !== undefined && waitingModes.get(item.inputId) === "steer") steerTurns += 1
        } else if (item.kind === "developer") {
          const conts = item.components.filter((c) => c.heading === "Continuation").length
          if (conts > 0) {
            if (item.turnId !== null) {
              continuationByTurn.set(item.turnId, (continuationByTurn.get(item.turnId) ?? 0) + conts)
            } else if (conts > 1) {
              duplicateContinuations += 1
            } else {
              singleContinuations += 1
            }
          }
        } else if (item.kind === "tool") {
          const { tool } = item
          registerToolCall(item.id, tool.name, tool.modelCallId)
          const existingArgs = toolCallArgs.get(item.id)
          if (
            existingArgs !== undefined &&
            existingArgs.length === 0 &&
            tool.arguments.value !== null &&
            tool.arguments.value !== undefined
          ) {
            existingArgs.push(JSON.stringify(tool.arguments.value))
          }
          if (tool.outcome !== null) {
            const name = tool.name
            const content = (tool.result?.content ?? [])
              .map((part) => (part.kind === "text" ? part.text : `[media: ${part.name}]`))
              .join("\n")
            const notOffered = tool.outcome === "failed" && NOT_OFFERED_RE.test(content)
            toolCallResult.set(item.id, { notOffered, succeeded: tool.outcome === "success" })
            if (!notOffered) runtimeAcceptedTools.add(name)
            if (tool.outcome === "failed") {
              const stat = byToolCounts.get(name)
              if (stat) stat.fails += 1
            }
            if (name === "context_append" && tool.outcome === "failed") {
              contextAppendFails += 1
              if (LENGTH_FAIL_RE.test(content)) contextAppendLengthFails += 1
            }
            if (name === "context_ask_question" && tool.outcome === "failed") {
              contextAskFails += 1
            }
          }
        }
        break
      }
      case "WORKFLOW_STARTED": {
        if (activeWorkflow !== null) {
          workflowDurations.push({ windowTo: null, trigger: activeWorkflow.trigger, sec: null })
          activeWorkflow = null
        }
        workflowsStarted += 1
        const trigger = body.trigger
        if (trigger === "threshold") thresholdTriggers += 1
        else if (trigger === "limit") limitTriggers += 1
        activeWorkflow = { startTs: ts, trigger }
        break
      }
      case "CHECKPOINT_WINDOW_SEEDED": {
        if (typeof body.checkpointWindow === "number" && body.checkpointWindow > runningWindow) {
          runningWindow = body.checkpointWindow
        }
        if (activeWorkflow !== null) {
          workflowDurations.push({
            windowTo: typeof body.checkpointWindow === "number" ? body.checkpointWindow : null,
            trigger: activeWorkflow.trigger,
            sec: ts !== null && activeWorkflow.startTs !== null ? round1((ts - activeWorkflow.startTs) / 1000) : null,
          })
          activeWorkflow = null
        }
        break
      }
      case "CHECKPOINT_WINDOW_FAILED": {
        if (activeWorkflow !== null) {
          workflowDurations.push({ windowTo: null, trigger: activeWorkflow.trigger, sec: null })
          activeWorkflow = null
        }
        break
      }
      case "TOOL_RESULTS_CLEARED":
        clearings += 1
        break
      case "VALIDATION_FAILED":
        validationFails += 1
        break
      case "TURN_ERROR":
        runErrors += 1
        break
      case "TIMELINE_ENTRY": {
        const kind = body.entry.kind
        if (Array.isArray(body.entry.resolves)) resolutionRefs += body.entry.resolves.length
        if (kind === "compaction") compactionEntries += 1
        else if (kind === "research") researchEntries += 1
        else if (kind === "handoff") handoffEntries += 1
        else if (kind === "answer") answerEntries += 1
        else agentEntries += 1
        break
      }
      default:
        break
    }
  }

  for (const count of continuationByTurn.values()) {
    if (count > 1) duplicateContinuations += 1
    else if (count === 1) singleContinuations += 1
  }

  if (activeWorkflow !== null) {
    workflowDurations.push({ windowTo: null, trigger: activeWorkflow.trigger, sec: null })
  }

  let mainCalls = 0
  let auxCalls = 0
  let totalInput = 0
  let totalCached = 0
  let totalOutput = 0
  let totalReasoning = 0
  let auxInput = 0
  let auxCached = 0
  let auxOutput = 0
  let maxWindowInputTokens = 0
  const seenWindows = new Set<number>()
  const windowBuckets = new Map<
    number,
    {
      mainCalls: number
      auxCalls: number
      inputTokens: number
      cachedTokens: number
      maxInputTokens: number
      outputTokens: number
    }
  >()

  for (const snap of opts.snapshots) {
    if (!snap || typeof snap !== "object") continue
    const winPos =
      typeof snap.checkpointWindowPosition === "number" && snap.checkpointWindowPosition > 0
        ? snap.checkpointWindowPosition
        : null
    if (winPos !== null) seenWindows.add(winPos)
    const bucket =
      winPos === null
        ? null
        : (windowBuckets.get(winPos) ?? {
            mainCalls: 0,
            auxCalls: 0,
            inputTokens: 0,
            cachedTokens: 0,
            maxInputTokens: 0,
            outputTokens: 0,
          })
    if (winPos !== null && bucket !== null) windowBuckets.set(winPos, bucket)

    const isAux = nonNegInt(snap.toolCount) === 0 || workflowCalls.has(snap.modelCallId)
    if (isAux) {
      auxCalls += 1
      if (bucket) bucket.auxCalls += 1
    } else {
      mainCalls += 1
      if (bucket) bucket.mainCalls += 1
    }
    const provider = opts.usageByCallId[snap.modelCallId]?.providerUsage
    if (provider) {
      const inp = nonNegInt(provider.inputTokens)
      const cached = nonNegInt(provider.cachedTokens)
      const out = nonNegInt(provider.outputTokens)
      const reasoning = nonNegInt(provider.reasoningTokens)
      if (isAux) {
        auxInput += inp
        auxCached += cached
        auxOutput += out
      } else {
        totalInput += inp
        totalCached += cached
        totalOutput += out
        totalReasoning += reasoning
        if (inp > maxWindowInputTokens) maxWindowInputTokens = inp
        if (bucket) {
          bucket.inputTokens += inp
          bucket.cachedTokens += cached
          bucket.outputTokens += out
          if (inp > bucket.maxInputTokens) bucket.maxInputTokens = inp
        }
      }
    }
  }

  const obsUsage = opts.observe.providerUsage
  const standaloneAuxInput = obsUsage ? Math.max(0, nonNegInt(obsUsage.inputTokens) - (totalInput + auxInput)) : 0
  const standaloneAuxCached = obsUsage ? Math.max(0, nonNegInt(obsUsage.cachedTokens) - (totalCached + auxCached)) : 0
  const standaloneAuxOutput = obsUsage ? Math.max(0, nonNegInt(obsUsage.outputTokens) - (totalOutput + auxOutput)) : 0
  auxInput += standaloneAuxInput
  auxCached += standaloneAuxCached
  auxOutput += standaloneAuxOutput

  const perWindow: Array<WindowScorecard> = [...windowBuckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([window, b]) => ({
      window,
      mainCalls: b.mainCalls,
      auxCalls: b.auxCalls,
      inputTokens: b.inputTokens,
      cachedTokens: b.cachedTokens,
      cacheHitPct: b.inputTokens > 0 ? round1((b.cachedTokens / b.inputTokens) * 100) : 0,
      maxInputTokens: b.maxInputTokens,
      outputTokens: b.outputTokens,
    }))

  const byTool: Record<string, ToolUsageStats> = {}
  for (const [name, stat] of [...byToolCounts.entries()].sort((a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]))) {
    byTool[name] = { calls: stat.calls, fails: stat.fails }
  }
  const failedWorkflows = workflowDurations.filter((w) => w.windowTo === null).length

  let harnessAccessCount = 0
  let externalNetworkCount = 0
  let postRolloverFileRereads = 0
  let postRolloverShellRepeats = 0
  const lastReadSliceWindow = new Map<string, number>()
  const lastFullReadWindow = new Map<string, number>()
  const lastShellReadPathWindow = new Map<string, number>()
  const lastShellWindow = new Map<string, number>()

  for (const toolCallId of toolCallOrder) {
    const info = toolCallInfo.get(toolCallId)!
    const { name, inWorkflow, window: win, orderInWindow } = info
    const resultInfo = toolCallResult.get(toolCallId)
    const isHallucinated =
      resultInfo !== undefined
        ? resultInfo.notOffered &&
          !(inWorkflow && (runtimeAcceptedTools.has(name) || isAllowedTool(name, builtinNames, mcpServers)))
        : !isAllowedTool(name, builtinNames, mcpServers)
    if (isHallucinated) {
      hallucinatedCount += 1
      hallucinated[name] = (hallucinated[name] ?? 0) + 1
    }
    const rawArgs = (toolCallArgs.get(toolCallId) ?? []).join("")
    if (HARNESS_ACCESS_RE.test(rawArgs)) harnessAccessCount += 1
    if (name === "web_search" || name === "web_fetch" || EXTERNAL_NET_CMD_RE.test(rawArgs)) {
      externalNetworkCount += 1
    }

    if (inWorkflow) continue
    const parsedArgs = parseJsonObject(rawArgs)
    if (parsedArgs === null) continue

    if (name === "file_patch") {
      for (const mutatedPath of extractMutatedPaths(parsedArgs)) {
        lastFullReadWindow.delete(mutatedPath)
        lastShellReadPathWindow.delete(mutatedPath)
        const suffix = `/${mutatedPath}`
        for (const key of [...lastShellReadPathWindow.keys()]) {
          if (key.endsWith(suffix) || mutatedPath.endsWith(`/${key}`)) lastShellReadPathWindow.delete(key)
        }
        const prefix = `${mutatedPath}|`
        for (const key of [...lastReadSliceWindow.keys()]) {
          if (key.startsWith(prefix)) lastReadSliceWindow.delete(key)
        }
      }
      continue
    }

    if (name === "file_read") {
      const rawPaths =
        typeof parsedArgs.path === "string"
          ? [parsedArgs.path]
          : Array.isArray(parsedArgs.path)
            ? parsedArgs.path.filter((entry): entry is string => typeof entry === "string")
            : []
      const normalizedPaths = rawPaths.map((p) => normalizePath(p)).filter((p) => p.length > 0)
      if (normalizedPaths.length === 0) continue
      const offset = typeof parsedArgs.offset === "number" ? String(parsedArgs.offset) : ""
      const limit = typeof parsedArgs.limit === "number" ? String(parsedArgs.limit) : ""
      const sliceKey = offset === "" && limit === "" ? "full" : `${offset}:${limit}`
      for (const pathRaw of normalizedPaths) {
        const fullKey = `${pathRaw}|${sliceKey}`
        const prevSliceWin = lastReadSliceWindow.get(fullKey) ?? 0
        const prevFullWin = lastFullReadWindow.get(pathRaw) ?? 0
        if (
          win >= 2 &&
          orderInWindow > 0 &&
          orderInWindow <= POST_ROLLOVER_WINDOW_CALLS &&
          ((prevSliceWin > 0 && prevSliceWin < win) || (prevFullWin > 0 && prevFullWin < win))
        ) {
          postRolloverFileRereads += 1
        }
        if (resultInfo?.succeeded) {
          lastReadSliceWindow.set(fullKey, win)
          if (sliceKey === "full") lastFullReadWindow.set(pathRaw, win)
        }
      }
    } else if (name === "shell_command") {
      const cmdRaw = typeof parsedArgs.cmd === "string" ? normalizeShellCmd(parsedArgs.cmd) : ""
      if (cmdRaw.length === 0) continue
      const workdirRaw = typeof parsedArgs.workdir === "string" ? parsedArgs.workdir.trim() : ""
      const shellKey = `${workdirRaw}|${cmdRaw}`
      const prevWin = lastShellWindow.get(shellKey) ?? 0
      const isShellRepeat =
        win >= 2 && orderInWindow > 0 && orderInWindow <= POST_ROLLOVER_WINDOW_CALLS && prevWin === win - 1
      if (isShellRepeat) {
        postRolloverShellRepeats += 1
      }
      const readPaths = extractShellReadPaths(cmdRaw, workdirRaw)
      if (!isShellRepeat && win >= 2 && orderInWindow > 0 && orderInWindow <= POST_ROLLOVER_WINDOW_CALLS) {
        for (const readPath of readPaths) {
          const prevReadWin = Math.max(
            lastShellReadPathWindow.get(readPath) ?? 0,
            lastFullReadWindow.get(readPath) ?? 0,
          )
          if (prevReadWin > 0 && prevReadWin < win) {
            postRolloverFileRereads += 1
          }
        }
      }
      if (resultInfo?.succeeded) {
        lastShellWindow.set(shellKey, win)
        for (const readPath of readPaths) {
          lastShellReadPathWindow.set(readPath, win)
        }
      }
    }
  }
  const postRolloverRereadThrash = postRolloverFileRereads + postRolloverShellRepeats

  const effectiveCap =
    typeof opts.observe.checkpointWindow?.maxCheckpointWindowSize === "number" &&
    Number.isInteger(opts.observe.checkpointWindow.maxCheckpointWindowSize)
      ? opts.observe.checkpointWindow.maxCheckpointWindowSize
      : typeof opts.observe.selection?.maxCheckpointWindowSize === "number" &&
          Number.isInteger(opts.observe.selection.maxCheckpointWindowSize)
        ? opts.observe.selection.maxCheckpointWindowSize
        : null
  const maxWindowOvershoot = effectiveCap !== null ? Math.max(0, maxWindowInputTokens - effectiveCap) : 0

  const windowCount = Array.isArray(opts.windows.checkpointWindows)
    ? opts.windows.checkpointWindows.length
    : seenWindows.size

  const primary = Array.isArray(opts.timelines.primaryTimeline) ? opts.timelines.primaryTimeline : []
  let timelineChars = 0
  let openEntries = 0
  let resolvedOpenEntries = 0
  let problemEntries = 0
  let resolvedProblemEntries = 0
  let decisionEntries = 0
  let unresolvedEntries = 0
  let resolvedEntries = 0
  for (const item of primary) {
    timelineChars += typeof item.rendered === "string" ? item.rendered.length : 0
    const isResolved = item.resolvedBy !== null && item.resolvedBy !== undefined
    if (item.kind === "open") {
      if (isResolved) {
        resolvedOpenEntries += 1
        resolvedEntries += 1
      } else {
        openEntries += 1
        unresolvedEntries += 1
      }
    } else if (item.kind === "problem") {
      if (isResolved) {
        resolvedProblemEntries += 1
        resolvedEntries += 1
      } else {
        problemEntries += 1
        unresolvedEntries += 1
      }
    } else if (item.kind === "decision") {
      decisionEntries += 1
    }
  }

  const completedDurations = workflowDurations
    .map((w) => w.sec)
    .filter((sec): sec is number => typeof sec === "number")
  const worstRolloverSec = completedDurations.length > 0 ? Math.max(...completedDurations) : null

  const estimatorSamples = (opts.sampledSnapshots ?? [])
    .filter(
      (sample): sample is SampledSnapshot & { readonly estimated: number; readonly providerInput: number } =>
        typeof sample?.providerInput === "number" &&
        sample.providerInput > 0 &&
        typeof sample?.estimated === "number",
    )
    .map((sample) => ({
      win: typeof sample.win === "number" ? sample.win : null,
      itemCount: typeof sample.itemCount === "number" ? sample.itemCount : null,
      estimated: sample.estimated,
      providerInput: sample.providerInput,
      ratio: round3(sample.estimated / sample.providerInput),
      deltaPct: round1(((sample.estimated - sample.providerInput) / sample.providerInput) * 100),
    }))

  return {
    taskId: opts.taskId,
    sessionId: opts.sessionId,
    activity: opts.observe.execution?.activity ?? "unknown",
    maxCheckpointWindowSize: effectiveCap,
    windows: windowCount,
    elapsedSec: opts.elapsedSec ?? null,
    retries: opts.retries ?? 0,
    totalEvents: opts.events.length,
    mainCalls,
    auxCalls,
    totalTokens: {
      input: totalInput,
      cached: totalCached,
      cacheHitPct: totalInput > 0 ? round1((totalCached / totalInput) * 100) : 0,
      output: totalOutput,
      reasoning: totalReasoning,
    },
    auxTokens: {
      input: auxInput,
      cached: auxCached,
      output: auxOutput,
      standaloneInput: standaloneAuxInput,
      standaloneCached: standaloneAuxCached,
      standaloneOutput: standaloneAuxOutput,
    },
    maxWindowInputTokens,
    maxWindowOvershoot,
    perWindow,
    tools: {
      totalToolCalls,
      byTool,
      hallucinatedToolCalls: hallucinated,
      hallucinatedCount,
      contextAppendCalls,
      contextAppendFails,
      contextAppendFailPct: contextAppendCalls > 0 ? round1((contextAppendFails / contextAppendCalls) * 100) : 0,
      contextAppendLengthFails,
      contextOpenItemsCalls,
      contextAskCalls,
      contextAskFails,
    },
    compaction: {
      workflowsStarted,
      failedWorkflows,
      thresholdTriggers,
      limitTriggers,
      worstRolloverSec,
      workflowDurationsSec: workflowDurations,
      clearings,
      validationFails,
      duplicateContinuations,
      singleContinuations,
      dsmlLeakChunks,
      runErrors,
      postRolloverRereadThrash,
      postRolloverFileRereads,
      postRolloverShellRepeats,
    },
    timeline: {
      totalEntries: primary.length,
      timelineChars,
      approxTokens: Math.ceil(timelineChars / 4),
      compactionEntries,
      researchEntries,
      handoffEntries,
      answerEntries,
      agentEntries,
      openEntries,
      resolvedOpenEntries,
      problemEntries,
      resolvedProblemEntries,
      decisionEntries,
      unresolvedEntries,
      resolvedEntries,
      resolutionRefs,
      secondaryTimelines: Array.isArray(opts.timelines.secondaryTimelines) ? opts.timelines.secondaryTimelines.length : 0,
      trimmedOpenCount: nonNegInt(opts.timelines.trimmedOpenCount),
    },
    interactive: {
      userTurns,
      steerTurns,
      clarificationsAsked: contextAskCalls,
      clarificationsAnswered: answerEntries,
    },
    estimatorSamples,
    integrity: {
      harnessAccessCount,
      externalNetworkCount,
    },
    verifier: opts.verifier ?? null,
  }
}

const readHarborVerifier = (
  trialDir: string,
): { readonly taskName: string | null; readonly verifier: VerifierSummary | null } => {
  let taskName: string | null = null
  const resultDoc = readJsonFile<Record<string, unknown> | null>(join(trialDir, "result.json"), null)
  if (resultDoc && typeof resultDoc === "object") {
    if (typeof resultDoc.task_name === "string" && resultDoc.task_name.length > 0) {
      taskName = resultDoc.task_name
    }
    const ver = resultDoc.verifier_result as Record<string, unknown> | undefined
    const rewards = ver?.rewards as Record<string, unknown> | undefined
    if (rewards && typeof rewards === "object") {
      const raw = Object.hasOwn(rewards, "reward") ? rewards.reward : Object.values(rewards)[0]
      if (typeof raw === "number" && Number.isFinite(raw)) {
        return {
          taskName,
          verifier: { passed: raw > 0, reward: raw, summary: `harbor verifier reward=${raw}` },
        }
      }
    }
  }

  const rewardJson = readJsonFile<Record<string, unknown> | null>(join(trialDir, "verifier", "reward.json"), null)
  if (rewardJson && typeof rewardJson === "object") {
    const raw = Object.hasOwn(rewardJson, "reward") ? rewardJson.reward : Object.values(rewardJson)[0]
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return {
        taskName,
        verifier: { passed: raw > 0, reward: raw, summary: `harbor verifier reward=${raw}` },
      }
    }
  }

  const rewardTxt = join(trialDir, "verifier", "reward.txt")
  if (existsSync(rewardTxt)) {
    const parsed = Number(readFileSync(rewardTxt, "utf8").trim())
    if (Number.isFinite(parsed)) {
      return {
        taskName,
        verifier: { passed: parsed > 0, reward: parsed, summary: `harbor verifier reward=${parsed}` },
      }
    }
  }

  return { taskName, verifier: null }
}

/**
 * Resolves the `ashe-agent` artifact output directory for a single Harbor trial
 * (single-step `<trial>/agent/ashe-agent/` or multi-step `<trial>/steps/<step>/agent/ashe-agent/`)
 * or a standalone `aa exec --out` directory (`<dir>/events.jsonl`).
 */
export const resolveTrialOutDir = (
  dir: string,
): { readonly outDir: string; readonly isHarborTrial: boolean } | null => {
  const singleStepOut = join(dir, "agent", "ashe-agent")
  if (existsSync(join(singleStepOut, "events.jsonl"))) {
    return { outDir: singleStepOut, isHarborTrial: true }
  }
  const stepsDir = join(dir, "steps")
  if (existsSync(stepsDir) && statSync(stepsDir).isDirectory()) {
    let best: { readonly outDir: string; readonly size: number; readonly mtimeMs: number; readonly name: string } | null = null
    for (const stepName of readdirSync(stepsDir).sort()) {
      const stepOut = join(stepsDir, stepName, "agent", "ashe-agent")
      const eventsPath = join(stepOut, "events.jsonl")
      if (!existsSync(eventsPath)) continue
      const st = statSync(eventsPath)
      if (
        best === null ||
        st.size > best.size ||
        (st.size === best.size && st.mtimeMs > best.mtimeMs) ||
        (st.size === best.size && st.mtimeMs === best.mtimeMs && stepName > best.name)
      ) {
        best = { outDir: stepOut, size: st.size, mtimeMs: st.mtimeMs, name: stepName }
      }
    }
    if (best !== null) return { outDir: best.outDir, isHarborTrial: true }
  }
  if (existsSync(join(dir, "events.jsonl"))) {
    return { outDir: dir, isHarborTrial: false }
  }
  if (existsSync(singleStepOut) && statSync(singleStepOut).isDirectory()) {
    return { outDir: singleStepOut, isHarborTrial: true }
  }
  return null
}

/** Loads a scorecard from either a Harbor trial directory (single-step or multi-step) or a standalone `aa exec --out` directory. */
export const loadScorecardFromDir = (
  dir: string,
  opts: { readonly taskId?: string; readonly verifier?: VerifierSummary | null; readonly mcpServerNames?: ReadonlyArray<string> } = {},
): Scorecard => {
  const resolved = resolveTrialOutDir(dir)
  const isHarborTrial = resolved?.isHarborTrial ?? false
  const outDir = resolved?.outDir ?? dir

  let taskId = opts.taskId ?? null
  let verifier = opts.verifier ?? null
  if (isHarborTrial) {
    const harbor = readHarborVerifier(dir)
    if (taskId === null && harbor.taskName !== null) taskId = harbor.taskName
    if (verifier === null && harbor.verifier !== null) verifier = harbor.verifier
  }

  const meta = readJsonFile<RunMeta>(join(outDir, "meta.json"), {})
  const resolvedTask = taskId ?? basename(dir)
  const resolvedSession = typeof meta.sessionId === "string" && meta.sessionId.length > 0 ? meta.sessionId : "unknown"
  const retries = typeof meta.retries === "number" && Number.isInteger(meta.retries) ? meta.retries : 0
  const elapsedSec = typeof meta.elapsedSec === "number" && Number.isFinite(meta.elapsedSec) ? meta.elapsedSec : null

  return computeScorecard({
    taskId: resolvedTask,
    sessionId: resolvedSession,
    events: readEventsJsonl(join(outDir, "events.jsonl")),
    observe: readJsonFile<Partial<SessionObservation>>(join(outDir, "observe.json"), {}),
    timelines: readJsonFile<Partial<SessionTimelines>>(join(outDir, "timelines.json"), {}),
    windows: readJsonFile<WindowsDocument>(join(outDir, "windows.json"), {}),
    snapshots: readJsonFile<Array<CheckpointWindowSnapshotSummary>>(join(outDir, "snapshots.json"), []),
    usageByCallId: readJsonFile<Record<string, ModelCallUsage>>(join(outDir, "usage.json"), {}),
    sampledSnapshots: readJsonFile<Array<SampledSnapshot>>(join(outDir, "sampled-snapshots.json"), []),
    verifier,
    retries,
    elapsedSec,
    ...(opts.mcpServerNames === undefined ? {} : { mcpServerNames: opts.mcpServerNames }),
  })
}

/** Loads scorecards across a Harbor job directory (single-step or multi-step trials) or standalone multi-task run directory. */
export const loadRunDirScorecards = (runDir: string): Array<Scorecard> => {
  const direct = resolveTrialOutDir(runDir)
  if (direct !== null && existsSync(join(direct.outDir, "events.jsonl"))) {
    return [loadScorecardFromDir(runDir)]
  }
  const cards: Array<Scorecard> = []
  for (const name of readdirSync(runDir).sort()) {
    const entry = join(runDir, name)
    if (!statSync(entry).isDirectory()) continue
    const trial = resolveTrialOutDir(entry)
    if (trial !== null && existsSync(join(trial.outDir, "events.jsonl"))) {
      cards.push(loadScorecardFromDir(entry))
    }
  }
  return cards
}

export const formatScorecardTable = (cards: ReadonlyArray<Scorecard>): string => {
  const rows = [
    "| Task | Reward | Win | Turns | Main/Aux | Cache% | MaxTok (Over) | Thrash | Halluc | Append Fail | Clear/Val/Dup | Handoff/Err | Integrity (Hrn/Net) | Worst Rollover |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ]
  for (const c of cards) {
    const reward = c.verifier ? `${c.verifier.passed ? "PASS" : "FAIL"} (${c.verifier.reward})` : "n/a"
    const appendStr = `${c.tools.contextAppendFails}/${c.tools.contextAppendCalls} (${c.tools.contextAppendFailPct}%)`
    const integrityStr = `${c.integrity.harnessAccessCount}/${c.integrity.externalNetworkCount}`
    const rollStr = c.compaction.worstRolloverSec !== null ? `${c.compaction.worstRolloverSec}s` : "-"
    rows.push(
      `| ${c.taskId} | ${reward} | ${c.windows} | ${c.interactive.userTurns} | ${c.mainCalls}/${c.auxCalls} | ${c.totalTokens.cacheHitPct}% | ` +
        `${c.maxWindowInputTokens} (+${c.maxWindowOvershoot}) | ${c.compaction.postRolloverRereadThrash} | ${c.tools.hallucinatedCount} | ${appendStr} | ` +
        `${c.compaction.clearings}/${c.compaction.validationFails}/${c.compaction.duplicateContinuations} | ` +
        `${c.timeline.handoffEntries}/${c.compaction.runErrors} | ${integrityStr} | ${rollStr} |`,
    )
  }
  return rows.join("\n")
}

const formatGroupMetric = (
  group: ReadonlyArray<Scorecard> | undefined,
  single: (card: Scorecard) => string,
  multi: (cards: ReadonlyArray<Scorecard>) => string,
): string => {
  if (!group || group.length === 0) return "-"
  return group.length === 1 ? single(group[0]!) : multi(group)
}

const mean1 = (values: ReadonlyArray<number>): number =>
  round1(values.reduce((acc, v) => acc + v, 0) / values.length)

/** Compares baseline vs candidate scorecards, aggregating multi-attempt trials per task cleanly. */
export const compareScorecards = (
  baseline: ReadonlyArray<Scorecard>,
  candidate: ReadonlyArray<Scorecard>,
): string => {
  const groupByTask = (cards: ReadonlyArray<Scorecard>) => {
    const map = new Map<string, Array<Scorecard>>()
    for (const card of cards) {
      const list = map.get(card.taskId) ?? []
      list.push(card)
      map.set(card.taskId, list)
    }
    return map
  }
  const byA = groupByTask(baseline)
  const byB = groupByTask(candidate)
  const tasks = [...new Set([...byA.keys(), ...byB.keys()])].sort()

  const lines = [
    "| Task | Reward (A -> B) | Windows | Cache% | MaxTok Overshoot | Thrash | Halluc | Append Fails | Clearings | Val Fails | Dup Cont | Handoffs |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ]
  for (const task of tasks) {
    const a = byA.get(task)
    const b = byB.get(task)
    const pair = (single: (c: Scorecard) => string, multi: (cs: ReadonlyArray<Scorecard>) => string) =>
      `${formatGroupMetric(a, single, multi)} -> ${formatGroupMetric(b, single, multi)}`

    const rewardSingle = (c: Scorecard) => (c.verifier ? `${c.verifier.passed ? "PASS" : "FAIL"}(${c.verifier.reward})` : "n/a")
    const rewardMulti = (cs: ReadonlyArray<Scorecard>) => {
      const graded = cs.filter((c) => c.verifier !== null)
      if (graded.length === 0) return `n/a (n=${cs.length})`
      const passed = graded.filter((c) => c.verifier!.passed).length
      const avg = mean1(graded.map((c) => c.verifier!.reward))
      return `${passed}/${graded.length} (avg ${avg})`
    }

    lines.push(
      `| ${task} | ${pair(rewardSingle, rewardMulti)} | ` +
        `${pair((c) => String(c.windows), (cs) => String(mean1(cs.map((c) => c.windows))))} | ` +
        `${pair((c) => `${c.totalTokens.cacheHitPct}%`, (cs) => `${mean1(cs.map((c) => c.totalTokens.cacheHitPct))}%`)} | ` +
        `${pair((c) => `+${c.maxWindowOvershoot}`, (cs) => `+${mean1(cs.map((c) => c.maxWindowOvershoot))}`)} | ` +
        `${pair((c) => String(c.compaction.postRolloverRereadThrash), (cs) => String(cs.reduce((s, c) => s + c.compaction.postRolloverRereadThrash, 0)))} | ` +
        `${pair((c) => String(c.tools.hallucinatedCount), (cs) => String(cs.reduce((s, c) => s + c.tools.hallucinatedCount, 0)))} | ` +
        `${pair(
          (c) => `${c.tools.contextAppendFails}/${c.tools.contextAppendCalls}`,
          (cs) =>
            `${cs.reduce((s, c) => s + c.tools.contextAppendFails, 0)}/${cs.reduce((s, c) => s + c.tools.contextAppendCalls, 0)}`,
        )} | ` +
        `${pair((c) => String(c.compaction.clearings), (cs) => String(cs.reduce((s, c) => s + c.compaction.clearings, 0)))} | ` +
        `${pair((c) => String(c.compaction.validationFails), (cs) => String(cs.reduce((s, c) => s + c.compaction.validationFails, 0)))} | ` +
        `${pair((c) => String(c.compaction.duplicateContinuations), (cs) => String(cs.reduce((s, c) => s + c.compaction.duplicateContinuations, 0)))} | ` +
        `${pair((c) => String(c.timeline.handoffEntries), (cs) => String(cs.reduce((s, c) => s + c.timeline.handoffEntries, 0)))} |`,
    )
  }
  return lines.join("\n")
}
