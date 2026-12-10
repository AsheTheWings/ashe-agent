import {
  estimateStructured,
  estimateText,
  type CheckpointWindowSnapshot,
  type CheckpointWindowSnapshotItem,
  type ContextMediaProjection,
  type OfferedToolDefinition,
  type SemanticEntry,
  type SemanticPageEntry,
  type SessionProviderUsage,
} from "@ashe-agent/protocol"

/** Formats a token count compactly (`754`, `~754`, `4.7K`, `79.1K`, `1.2M`). */
export const formatTokens = (tokens: number, estimated = false): string => {
  const prefix = estimated ? "~" : ""
  const abs = Math.abs(tokens)
  if (abs < 1_000) return `${prefix}${tokens}`
  if (abs < 1_000_000) {
    const k = Math.round((tokens / 1_000) * 10) / 10
    if (Math.abs(k) >= 1_000) {
      const m = Math.round((tokens / 1_000_000) * 10) / 10
      return `${prefix}${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`
    }
    return `${prefix}${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}K`
  }
  const m = Math.round((tokens / 1_000_000) * 10) / 10
  return `${prefix}${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`
}

/** Exact human-readable token label for tooltips (e.g. `4,710 tokens` or `~754 estimated tokens`). */
export const formatTokensTooltip = (tokens: number, estimated = false): string =>
  `${estimated ? "~" : ""}${tokens.toLocaleString()} ${estimated ? "estimated " : ""}${tokens === 1 ? "token" : "tokens"}`

export type SessionToolStat = {
  readonly name: string
  readonly count: number
  readonly failed: number
}

export type SessionStats = {
  readonly totalMessages: number
  readonly userMessages: number
  readonly agentMessages: number
  readonly developerMessages: number
  readonly thoughts: number
  readonly toolCalls: number
  readonly failedTools: number
  readonly mostUsedTool: SessionToolStat | null
  readonly topTools: ReadonlyArray<SessionToolStat>
}

/** Computes rounded cache hit percentage (`0`–`100`) across cache-reporting calls, or `null` when unavailable. */
export const computeCacheHitPercent = (usage: SessionProviderUsage | undefined): number | null => {
  if (
    usage?.cachedTokens === null ||
    usage?.cachedTokens === undefined ||
    usage.cacheMeasuredInputTokens === null ||
    usage.cacheMeasuredInputTokens === undefined ||
    usage.cacheMeasuredInputTokens <= 0
  ) {
    return null
  }
  return Math.min(100, Math.max(0, Math.round((usage.cachedTokens / usage.cacheMeasuredInputTokens) * 100)))
}

/** Whether a semantic entry carries visible content to display in Session or count as an agent message. */
export const hasVisibleSemanticContent = (entry: SemanticEntry): boolean => {
  if (entry.kind === "agent-message") {
    return entry.parts.some((part) => part.kind !== "text" || part.text.trim() !== "")
  }
  if (entry.kind === "agent-thought") {
    return entry.text.trim() !== ""
  }
  return true
}

/** Computes retained session activity counts from canonical semantic entries. */
export const computeSessionStats = (entries: ReadonlyArray<SemanticPageEntry>): SessionStats => {
  let userMessages = 0
  let agentMessages = 0
  let developerMessages = 0
  let toolCalls = 0
  let failedTools = 0
  let thoughts = 0

  const toolsMap = new Map<string, { count: number; failed: number }>()

  for (const item of entries) {
    const { entry } = item
    if (item.body === null && !hasVisibleSemanticContent(entry)) continue

    if (entry.kind === "user-message") userMessages += 1
    else if (entry.kind === "agent-message") agentMessages += 1
    else if (entry.kind === "developer-message") developerMessages += 1
    else if (entry.kind === "agent-thought") thoughts += 1
    else if (entry.kind === "agent-tool") {
      toolCalls += 1
      const failed = entry.tool.outcome === "failed"
      if (failed) failedTools += 1
      const toolBucket = toolsMap.get(entry.tool.name) ?? { count: 0, failed: 0 }
      toolBucket.count += 1
      if (failed) toolBucket.failed += 1
      toolsMap.set(entry.tool.name, toolBucket)
    }
  }

  const topTools: Array<SessionToolStat> = [...toolsMap.entries()]
    .map(([name, bucket]) => ({ name, count: bucket.count, failed: bucket.failed }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))

  return {
    totalMessages: userMessages + agentMessages,
    userMessages,
    agentMessages,
    developerMessages,
    thoughts,
    toolCalls,
    failedTools,
    mostUsedTool: topTools[0] ?? null,
    topTools,
  }
}

export type WindowSnapshotGroupId = "harness" | "agent-output" | "user-messages"

export type WindowSnapshotSegment = {
  readonly id: string
  readonly groupId: WindowSnapshotGroupId
  readonly label: string
  readonly detail?: string
  readonly tokens: number
  readonly share: number
  readonly colorToken: string
}

export type WindowSnapshotGroup = {
  readonly id: WindowSnapshotGroupId
  readonly label: string
  readonly detail?: string
  readonly tokens: number
  readonly share: number
  readonly colorToken: string
  readonly subgroups: ReadonlyArray<WindowSnapshotSegment>
}

export type ProviderUsageEntry = {
  readonly modelCallId: string
  readonly metrics: ReadonlyArray<{ readonly key: string; readonly value: string; readonly numeric: number | null }>
}

export type WindowSnapshotStats = {
  readonly snapshotId: string
  readonly checkpointWindowPosition: number
  readonly committedAt: number
  readonly itemCount: number
  readonly toolCount: number
  readonly checkpointWindowTokens: number
  readonly checkpointWindowTokensSource: "provider" | "estimated"
  readonly knownSubtotal: number
  readonly coverage: "complete" | "partial"
  readonly unavailableCount: number
  readonly groups: ReadonlyArray<WindowSnapshotGroup>
  readonly segments: ReadonlyArray<WindowSnapshotSegment>
  readonly providerInputTokens: number | null
  readonly providerOutputTokens: number | null
  readonly providerTotalTokens: number | null
  readonly providerReasoningTokens: number | null
  readonly providerCachedTokens: number | null
  readonly providerUsage: ReadonlyArray<ProviderUsageEntry>
}

const COLORS = {
  system: "var(--chart-2)",
  toolDefinitions: "var(--chart-3)",
  developer: "var(--chart-1)",
  toolResults: "var(--primary)",
  agentOutput: "var(--chart-5)",
  userMessages: "var(--chart-4)",
} as const

type ParsedCallUsage = {
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly totalTokens: number | null
  readonly reasoningTokens: number | null
  readonly cachedTokens: number | null
  readonly entry: ProviderUsageEntry
}

const parseUsageRow = (row: { readonly modelCallId: string; readonly providerUsage: unknown }): ParsedCallUsage => {
  let inputTokens: number | null = null
  let outputTokens: number | null = null
  let totalTokens: number | null = null
  let reasoningTokens: number | null = null
  let cachedTokens: number | null = null
  const raw = row.providerUsage
  const metrics: Array<{ readonly key: string; readonly value: string; readonly numeric: number | null }> = []
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    metrics.push({ key: "raw", value: JSON.stringify(raw), numeric: null })
  } else {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === null) continue
      const numeric = typeof value === "number" && Number.isFinite(value) ? value : null
      metrics.push({
        key,
        value: numeric !== null ? numeric.toLocaleString() : typeof value === "string" ? value : JSON.stringify(value),
        numeric,
      })
      if (numeric !== null) {
        const normalized = key.toLowerCase().replaceAll("_", "")
        if (normalized === "inputtokens" || normalized === "prompttokens") inputTokens = numeric
        else if (normalized === "outputtokens" || normalized === "completiontokens") outputTokens = numeric
        else if (normalized === "totaltokens") totalTokens = numeric
        else if (normalized === "reasoningtokens") reasoningTokens = numeric
        else if (normalized === "cachedtokens") cachedTokens = numeric
      }
    }
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    reasoningTokens,
    cachedTokens,
    entry: { modelCallId: row.modelCallId, metrics },
  }
}

const estimateMediaTokens = (projections: ReadonlyArray<ContextMediaProjection>): number =>
  projections.reduce((sum, projection) => {
    if (projection.kind === "placeholder") return sum + estimateText(projection.reason)
    if (projection.mediaKind === "image") return sum + 1_500
    if (projection.mediaKind === "pdf") return sum + 2_000
    return sum + Math.ceil(projection.byteLength / 4)
  }, 0)

const byteTokens = (bytes: number): number => (bytes > 0 ? Math.max(1, Math.ceil(bytes / 4)) : 0)

/** Estimates tokens for one offered tool definition schema. */
export const estimateToolDefinitionTokens = (tool: OfferedToolDefinition): number =>
  estimateStructured({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  })

/** Estimates tokens contributed by one CheckpointWindowSnapshot item (0 for opaque thoughts). */
export const estimateWindowSnapshotItemTokens = (item: CheckpointWindowSnapshotItem): number => {
  switch (item.kind) {
    case "system-message":
    case "developer-message":
    case "agent-message":
      return byteTokens(item.byteLength)
    case "user-message":
      return byteTokens(item.byteLength) + estimateMediaTokens(item.attachments)
    case "agent-thought":
      return item.opaque ? 0 : byteTokens(item.byteLength)
    case "agent-tool":
      return byteTokens(item.inputByteLength) + byteTokens(item.resultByteLength) + estimateMediaTokens(item.resultMedia)
  }
}

/**
 * Computes checkpoint window snapshot size (provider-reported when available) and the
 * estimated 3-group semantic distribution (`Harness`, `Agent output`, `User messages`).
 */
export const computeWindowSnapshotStats = (
  snapshot: CheckpointWindowSnapshot | null,
  semanticEntries: ReadonlyArray<SemanticPageEntry>,
  usage: ReadonlyArray<{ readonly modelCallId: string; readonly providerUsage: unknown }>,
): WindowSnapshotStats | null => {
  if (snapshot === null) return null

  const entryById = new Map<string, SemanticEntry>(semanticEntries.map((item) => [item.entry.id, item.entry]))
  const usageByCallId = new Map<string, ParsedCallUsage>()
  for (const row of usage) usageByCallId.set(row.modelCallId, parseUsageRow(row))

  const currentUsage = usageByCallId.get(snapshot.modelCallId) ?? null

  let systemTokens = 0
  let toolDefTokens = 0
  let developerTokens = 0
  let toolResultTokens = 0
  let visibleAgentTokens = 0
  let userTokens = 0

  const developerLabels = new Set<string>()
  const visibleAgentOutputByCall = new Map<string, number>()
  const opaqueThoughtCallIds = new Set<string>()
  let hasOpaqueReplay = false

  for (const tool of snapshot.tools) {
    toolDefTokens += estimateToolDefinitionTokens(tool)
  }

  for (const item of snapshot.items) {
    switch (item.kind) {
      case "system-message":
        systemTokens += byteTokens(item.byteLength)
        break
      case "developer-message": {
        developerTokens += byteTokens(item.byteLength)
        for (const part of item.parts) {
          if (part.kind === "component") {
            developerLabels.add(part.component.heading.trim() || "Developer")
          } else {
            const matched = entryById.get(part.sourceEntryId)
            if (matched?.kind === "developer-message") {
              for (const component of matched.components) {
                developerLabels.add(component.heading.trim() || component.type)
              }
            }
          }
        }
        break
      }
      case "user-message":
        userTokens += byteTokens(item.byteLength) + estimateMediaTokens(item.attachments)
        break
      case "agent-thought":
        if (item.opaque) {
          hasOpaqueReplay = true
          if (item.modelCallId !== null) opaqueThoughtCallIds.add(item.modelCallId)
        } else {
          const tokens = byteTokens(item.byteLength)
          visibleAgentTokens += tokens
          if (item.modelCallId !== null) {
            visibleAgentOutputByCall.set(item.modelCallId, (visibleAgentOutputByCall.get(item.modelCallId) ?? 0) + tokens)
          }
        }
        break
      case "agent-message": {
        const tokens = byteTokens(item.byteLength)
        visibleAgentTokens += tokens
        if (item.modelCallId !== null) {
          visibleAgentOutputByCall.set(item.modelCallId, (visibleAgentOutputByCall.get(item.modelCallId) ?? 0) + tokens)
        }
        break
      }
      case "agent-tool": {
        const inputTokens = byteTokens(item.inputByteLength)
        visibleAgentTokens += inputTokens
        if (item.modelCallId !== null) {
          visibleAgentOutputByCall.set(item.modelCallId, (visibleAgentOutputByCall.get(item.modelCallId) ?? 0) + inputTokens)
        }
        toolResultTokens += byteTokens(item.resultByteLength) + estimateMediaTokens(item.resultMedia)
        break
      }
    }
  }

  const harnessTokens = systemTokens + toolDefTokens + developerTokens + toolResultTokens
  const visibleTotal = harnessTokens + visibleAgentTokens + userTokens

  let opaqueAgentTokens = 0
  if (hasOpaqueReplay && currentUsage !== null && currentUsage.inputTokens !== null) {
    let replayedCap = 0
    for (const callId of opaqueThoughtCallIds) {
      const prior = usageByCallId.get(callId)
      if (prior === undefined) continue
      if (prior.reasoningTokens !== null) {
        replayedCap += prior.reasoningTokens
      } else if (prior.outputTokens !== null) {
        replayedCap += Math.max(0, prior.outputTokens - (visibleAgentOutputByCall.get(callId) ?? 0))
      }
    }
    const gap = Math.max(0, currentUsage.inputTokens - visibleTotal)
    opaqueAgentTokens = Math.min(replayedCap, gap)
  }

  const agentOutputTokens = visibleAgentTokens + opaqueAgentTokens
  const totalEstimated = harnessTokens + agentOutputTokens + userTokens
  const shareOf = (tokens: number) => (totalEstimated > 0 ? tokens / totalEstimated : 0)

  const developerSummary = [...developerLabels].slice(0, 3).join(", ")
  const developerDetail =
    developerLabels.size > 3
      ? `${developerSummary} +${developerLabels.size - 3}`
      : developerSummary || undefined

  const harnessSubgroups: Array<WindowSnapshotSegment> = [
    {
      id: "harness:system",
      groupId: "harness" as const,
      label: "System message",
      tokens: systemTokens,
      share: shareOf(systemTokens),
      colorToken: COLORS.system,
    },
    {
      id: "harness:tool-definitions",
      groupId: "harness" as const,
      label: "Tool definitions",
      detail: `${snapshot.tools.length} offered tool${snapshot.tools.length === 1 ? "" : "s"}`,
      tokens: toolDefTokens,
      share: shareOf(toolDefTokens),
      colorToken: COLORS.toolDefinitions,
    },
    {
      id: "harness:developer",
      groupId: "harness" as const,
      label: "Developer messages",
      detail: developerDetail ?? "None",
      tokens: developerTokens,
      share: shareOf(developerTokens),
      colorToken: COLORS.developer,
    },
    {
      id: "harness:tool-results",
      groupId: "harness" as const,
      label: "Tool results",
      tokens: toolResultTokens,
      share: shareOf(toolResultTokens),
      colorToken: COLORS.toolResults,
    },
  ]

  const agentDetail =
    opaqueAgentTokens > 0
      ? "includes opaque reasoning"
      : hasOpaqueReplay
        ? "opaque reasoning unmeasured"
        : undefined

  const groups: Array<WindowSnapshotGroup> = [
    {
      id: "harness" as const,
      label: "Harness",
      tokens: harnessTokens,
      share: shareOf(harnessTokens),
      colorToken: COLORS.toolDefinitions,
      subgroups: harnessSubgroups,
    },
    {
      id: "agent-output" as const,
      label: "Agent output",
      ...(agentDetail === undefined ? {} : { detail: agentDetail }),
      tokens: agentOutputTokens,
      share: shareOf(agentOutputTokens),
      colorToken: COLORS.agentOutput,
      subgroups: [],
    },
    {
      id: "user-messages" as const,
      label: "User messages",
      tokens: userTokens,
      share: shareOf(userTokens),
      colorToken: COLORS.userMessages,
      subgroups: [],
    },
  ]

  const segments: Array<WindowSnapshotSegment> = [
    ...harnessSubgroups.filter((segment) => segment.tokens > 0),
    ...(agentOutputTokens > 0
      ? [{
          id: "agent-output",
          groupId: "agent-output" as const,
          label: "Agent output",
          ...(agentDetail === undefined ? {} : { detail: agentDetail }),
          tokens: agentOutputTokens,
          share: shareOf(agentOutputTokens),
          colorToken: COLORS.agentOutput,
        }]
      : []),
    ...(userTokens > 0
      ? [{
          id: "user-messages",
          groupId: "user-messages" as const,
          label: "User messages",
          tokens: userTokens,
          share: shareOf(userTokens),
          colorToken: COLORS.userMessages,
        }]
      : []),
  ]

  const providerInputTokens = currentUsage?.inputTokens ?? null
  const providerOutputTokens = currentUsage?.outputTokens ?? null
  const providerTotalTokens = currentUsage?.totalTokens ?? null
  const providerReasoningTokens = currentUsage?.reasoningTokens ?? null
  const providerCachedTokens = currentUsage?.cachedTokens ?? null

  return {
    snapshotId: snapshot.id,
    checkpointWindowPosition: snapshot.checkpointWindowPosition,
    committedAt: snapshot.committedAt,
    itemCount: snapshot.items.length,
    toolCount: snapshot.tools.length,
    checkpointWindowTokens: providerInputTokens ?? snapshot.measurement.knownSubtotal,
    checkpointWindowTokensSource: providerInputTokens !== null ? "provider" : "estimated",
    knownSubtotal: snapshot.measurement.knownSubtotal,
    coverage: snapshot.measurement.coverage,
    unavailableCount: snapshot.measurement.unavailable.length,
    groups,
    segments,
    providerInputTokens,
    providerOutputTokens,
    providerTotalTokens,
    providerReasoningTokens,
    providerCachedTokens,
    providerUsage: currentUsage !== null && currentUsage.entry.metrics.length > 0 ? [currentUsage.entry] : [],
  }
}
