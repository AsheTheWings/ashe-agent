import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BrainIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleDotIcon,
  LayersIcon,
  Loader2Icon,
  RotateCcwIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react"
import type {
  CheckpointWindowSnapshot,
  CheckpointWindowSnapshotSummary,
  CheckpointWindowState,
  CheckpointWindowSummary,
  SemanticPageEntry,
  SessionProviderUsage,
} from "@ashe-agent/protocol"
import { cn } from "cn"
import { Badge } from "@/components/ui/badge.tsx"
import { Button } from "@/components/ui/button.tsx"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import type { SessionProjection } from "@/session/projection.ts"
import { findLatestActivity } from "@/session/live-views.ts"
import { SecondaryWindowIcon, SidebarPaneIcon } from "./icons.tsx"
import { NotificationBar, type NotificationEntry } from "./NotificationBar.tsx"
import {
  computeCacheHitPercent,
  computeWindowSnapshotStats,
  computeSessionStats,
  formatTokens,
  formatTokensTooltip,
  type WindowSnapshotSegment,
} from "./stats.ts"
import {
  DROPDOWN_VIEWS,
  VIEWS,
  formatAltShortcut,
  formatCompactTime,
  formatHumanDateTime,
  type ShortcutPreferences,
  type ViewName,
} from "./types.ts"

export { NotificationBar, type NotificationEntry }

const summarizeToolArgs = (argsText: string): string => {
  const trimmed = argsText.trim()
  if (trimmed === "" || trimmed === "{}") return ""
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const key of ["path", "file", "command", "cmd", "query", "url", "pattern", "target"]) {
        const value = parsed[key]
        if (typeof value === "string" && value.trim() !== "") return value.trim().split("\n")[0]!
      }
      const firstString = Object.values(parsed).find((value): value is string => typeof value === "string" && value.trim() !== "")
      if (firstString !== undefined) return firstString.trim().split("\n")[0]!
    }
  } catch {
    // Fall back to first non-empty line of raw args text.
  }
  return trimmed.split("\n")[0] ?? ""
}

/** Chat ViewPanel activity preview showing the latest thought and/or tool call, even when idle. */
const ActivityPreviewContent = ({
  projection,
  semanticEntries,
  onReveal,
}: {
  readonly projection: SessionProjection | undefined
  readonly semanticEntries?: ReadonlyArray<SemanticPageEntry>
  readonly onReveal: (target: string) => void
}) => {
  const active = projection?.runId !== null && projection?.runId !== undefined
  const { thought, tool } = findLatestActivity(projection, semanticEntries)
  const thoughtLine = thought?.text.trim().split(/\r?\n/)[0]?.trim() ?? ""
  const toolSummary = tool === null ? "" : summarizeToolArgs(tool.argsText)
  const toolOutcome = tool?.result?.outcome ?? null
  const toolRunning = tool !== null && tool.result === null && (tool.started || active)
  const split = thought !== null && tool !== null

  if (thought === null && tool === null) {
    return (
      <span className="text-muted-foreground flex h-full min-w-0 flex-1 items-center justify-center gap-1.5 truncate px-2.5 text-center">
        <span>No agent activity yet</span>
      </span>
    )
  }

  return (
    <div className="flex h-full min-w-0 flex-1 items-stretch overflow-hidden">
      {thought !== null && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={() => onReveal(`thought:${thought.modelCallId ?? thought.id}`)}
                className={cn(
                  "hover:bg-accent/70 focus-visible:bg-accent/70 flex h-full min-w-0 items-center gap-1.5 rounded-none px-2.5 text-start outline-none transition-colors",
                  split ? "basis-1/2 border-e border-border/70" : "flex-1",
                )}
              />
            }
          >
            <BrainIcon className={cn("size-3.5 shrink-0", active && tool === null ? "text-primary animate-pulse" : "text-muted-foreground")} />
            <span
              className="text-muted-foreground min-w-0 flex-1 overflow-hidden whitespace-nowrap"
              style={{
                maskImage: "linear-gradient(to right, black calc(100% - 24px), transparent 100%)",
                WebkitMaskImage: "linear-gradient(to right, black calc(100% - 24px), transparent 100%)",
              }}
            >
              {thoughtLine || "Thinking…"}
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-sm break-words">
            {thoughtLine || "Thoughts"}
          </TooltipContent>
        </Tooltip>
      )}
      {tool !== null && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={() => onReveal(`tool:${tool.id}`)}
                className={cn(
                  "hover:bg-accent/70 focus-visible:bg-accent/70 flex h-full min-w-0 items-center gap-1.5 rounded-none px-2.5 text-start outline-none transition-colors",
                  split ? "basis-1/2" : "flex-1",
                )}
              />
            }
          >
            {toolRunning ? (
              <Loader2Icon className="text-primary size-3.5 shrink-0 animate-spin" />
            ) : toolOutcome === "canceled" || toolOutcome === "interrupted" ? (
              <AlertTriangleIcon className="text-warning size-3.5 shrink-0" />
            ) : toolOutcome === "failed" || toolOutcome === "declined" ? (
              <XCircleIcon className="text-destructive size-3.5 shrink-0" />
            ) : toolOutcome === "success" ? (
              <CheckCircle2Icon className="text-positive size-3.5 shrink-0" />
            ) : (
              <WrenchIcon className="text-muted-foreground size-3.5 shrink-0" />
            )}
            <span
              className="min-w-0 flex-1 overflow-hidden whitespace-nowrap"
              style={{
                maskImage: "linear-gradient(to right, black calc(100% - 24px), transparent 100%)",
                WebkitMaskImage: "linear-gradient(to right, black calc(100% - 24px), transparent 100%)",
              }}
            >
              <span className="font-mono text-[11px] text-foreground">{tool.name}</span>
              {toolSummary !== "" && <span className="text-muted-foreground"> · {toolSummary}</span>}
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-sm break-words">
            {`${tool.name}${toolSummary ? ` · ${toolSummary}` : ""}`}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}

/** Secondary-window panel body for Session insights. */
export const SessionInsightsPanel = ({
  entries,
  providerUsage,
}: {
  readonly entries: ReadonlyArray<SemanticPageEntry>
  readonly providerUsage?: SessionProviderUsage | undefined
}) => {
  const stats = useMemo(() => computeSessionStats(entries), [entries])
  const cacheHitPercent = computeCacheHitPercent(providerUsage)
  const hasProviderIn = providerUsage?.inputTokens !== null && providerUsage?.inputTokens !== undefined
  const hasProviderOut = providerUsage?.outputTokens !== null && providerUsage?.outputTokens !== undefined
  const hasProviderCached = providerUsage?.cachedTokens !== null && providerUsage?.cachedTokens !== undefined
  const hasProviderReasoning = providerUsage?.reasoningTokens !== null && providerUsage?.reasoningTokens !== undefined
  const hasUsage = hasProviderIn || hasProviderOut
  const modelCalls = providerUsage?.modelCalls ?? 0
  const rewindCount = providerUsage?.rewindCount ?? 0

  return (
    <div data-slot="session-insights-panel" className="flex flex-col gap-4">
      <div data-slot="session-insights-usage" className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-muted-foreground text-[11px] font-medium uppercase tracking-wider">Token usage</span>
          {(hasUsage || modelCalls > 0 || rewindCount > 0) && (
            <span className="text-muted-foreground text-[11px] tabular-nums">
              {modelCalls} {modelCalls === 1 ? "call" : "calls"}
              {rewindCount > 0 ? ` · ${rewindCount} ${rewindCount === 1 ? "rewind" : "rewinds"}` : ""}
            </span>
          )}
        </div>
        {!hasUsage ? (
          <p className="text-muted-foreground text-xs">No token usage recorded yet</p>
        ) : (
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="text-muted-foreground">Input</span>
              <span className="font-mono text-[11px] text-foreground">
                {hasProviderIn ? providerUsage!.inputTokens!.toLocaleString() : "—"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="text-muted-foreground">Cached</span>
              <span className="font-mono text-[11px] text-foreground">
                {hasProviderCached ? (
                  <>
                    {providerUsage!.cachedTokens!.toLocaleString()}
                    {cacheHitPercent !== null && (
                      <span className="text-muted-foreground"> ({cacheHitPercent}%)</span>
                    )}
                  </>
                ) : (
                  "—"
                )}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="text-muted-foreground">Output</span>
              <span className="font-mono text-[11px] text-foreground">
                {hasProviderOut ? providerUsage!.outputTokens!.toLocaleString() : "—"}
              </span>
            </div>
            {hasProviderReasoning && (
              <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                <span className="text-muted-foreground">Reasoning</span>
                <span className="font-mono text-[11px] text-foreground">
                  {providerUsage!.reasoningTokens!.toLocaleString()}
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      <div data-slot="session-insights-activity" className="flex flex-col gap-1.5 border-t pt-3">
        <span className="text-muted-foreground text-[11px] font-medium uppercase tracking-wider">Activity</span>
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="text-muted-foreground">User messages</span>
            <span className="font-mono text-[11px] text-foreground">{stats.userMessages}</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="text-muted-foreground">Agent messages</span>
            <span className="font-mono text-[11px] text-foreground">{stats.agentMessages}</span>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="text-muted-foreground">Developer messages</span>
            <span className="font-mono text-[11px] text-foreground">{stats.developerMessages}</span>
          </div>
          {stats.thoughts > 0 && (
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="text-muted-foreground">Thoughts</span>
              <span className="font-mono text-[11px] text-foreground">{stats.thoughts}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="text-muted-foreground">Tool calls</span>
            <span className="font-mono text-[11px] text-foreground">
              {stats.toolCalls}
              {stats.failedTools > 0 && <span className="text-destructive"> ({stats.failedTools} failed)</span>}
            </span>
          </div>
        </div>
      </div>

      {stats.topTools.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t pt-3">
          <span className="text-muted-foreground text-[11px] font-medium uppercase tracking-wider">Tool calls</span>
          <div className="flex flex-col gap-1">
            {stats.topTools.slice(0, 12).map((tool) => (
              <div key={tool.name} className="flex items-center justify-between gap-2 text-xs">
                <code className="truncate font-mono text-[11px] text-foreground">{tool.name}</code>
                <span className="text-muted-foreground shrink-0 tabular-nums">
                  {tool.count}
                  {tool.failed > 0 && <span className="text-destructive"> ({tool.failed} failed)</span>}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** Compact Session stats trigger rendered inside ViewPanel. */
const SessionStatsContent = ({
  entries,
  providerUsage,
  secondaryWindowOpen = false,
  onToggleSecondaryWindow,
}: {
  readonly entries: ReadonlyArray<SemanticPageEntry>
  readonly providerUsage?: SessionProviderUsage | undefined
  readonly secondaryWindowOpen?: boolean
  readonly onToggleSecondaryWindow?: (() => void) | undefined
}) => {
  const stats = useMemo(() => computeSessionStats(entries), [entries])
  const cacheHitPercent = computeCacheHitPercent(providerUsage)
  const hasProviderIn = providerUsage?.inputTokens !== null && providerUsage?.inputTokens !== undefined
  const hasProviderOut = providerUsage?.outputTokens !== null && providerUsage?.outputTokens !== undefined
  const hasProviderCached = providerUsage?.cachedTokens !== null && providerUsage?.cachedTokens !== undefined
  const hasProviderReasoning = providerUsage?.reasoningTokens !== null && providerUsage?.reasoningTokens !== undefined
  const modelCalls = providerUsage?.modelCalls ?? 0
  const rewindCount = providerUsage?.rewindCount ?? 0

  return (
    <button
      type="button"
      aria-expanded={onToggleSecondaryWindow !== undefined ? secondaryWindowOpen : undefined}
      onClick={onToggleSecondaryWindow}
      className={cn(
        "hover:bg-accent/70 focus-visible:bg-accent/70 flex h-full min-w-0 flex-1 items-center justify-center gap-2 overflow-hidden rounded-none px-2 text-start outline-none transition-colors @[440px]/view-panel:gap-2.5 @[440px]/view-panel:px-2.5",
        secondaryWindowOpen && "bg-accent/55",
      )}
    >
      <span className="text-foreground flex shrink-0 items-center gap-1.5 tabular-nums">
        {stats.totalMessages} {stats.totalMessages === 1 ? "msg" : "msgs"}
        <span className="text-muted-foreground hidden @[440px]/view-panel:inline">
          ({stats.userMessages} user · {stats.agentMessages} agent)
        </span>
      </span>

      <span className="bg-border h-3.5 w-px shrink-0" aria-hidden="true" />

      <span className="text-foreground flex shrink-0 items-center gap-1.5 tabular-nums">
        {stats.toolCalls} {stats.toolCalls === 1 ? "tool" : "tools"}
      </span>
      {stats.failedTools > 0 && (
        <span className="text-destructive shrink-0">· {stats.failedTools} failed</span>
      )}

      <span className="bg-border h-3.5 w-px shrink-0" aria-hidden="true" />

      <Tooltip>
        <TooltipTrigger
          render={
            <span
              data-slot="session-provider-usage"
              className="text-muted-foreground flex shrink-0 items-center gap-2 tabular-nums"
            />
          }
        >
          <span className="inline-flex items-center gap-1">
            <span className="text-muted-foreground">R</span>
            <span className="inline-flex items-center gap-0.5">
              <span className={cn(hasProviderIn && "text-foreground")}>
                {hasProviderIn ? formatTokens(providerUsage.inputTokens!) : "—"}
              </span>
              <ArrowUpIcon className="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
            </span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="text-muted-foreground">W</span>
            <span className="inline-flex items-center gap-0.5">
              <span className={cn(hasProviderOut && "text-foreground")}>
                {hasProviderOut ? formatTokens(providerUsage.outputTokens!) : "—"}
              </span>
              <ArrowDownIcon className="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
            </span>
          </span>
          {cacheHitPercent !== null && (
            <span className="hidden items-center gap-1 @[460px]/view-panel:inline-flex">
              <span className="text-muted-foreground">CH</span>
              <span className="text-foreground">{cacheHitPercent}%</span>
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent className="max-w-xs tabular-nums">
          {hasProviderIn || hasProviderOut || modelCalls > 0 ? (
            <div className="flex flex-col gap-0.5 text-xs">
              <div className="font-medium">
                Lifetime usage · {modelCalls} {modelCalls === 1 ? "call" : "calls"}
                {rewindCount > 0 ? ` · ${rewindCount} ${rewindCount === 1 ? "rewind" : "rewinds"}` : ""}
              </div>
              <div className="text-muted-foreground flex flex-wrap gap-x-1.5 gap-y-0.5">
                <span>↑ {hasProviderIn ? providerUsage!.inputTokens!.toLocaleString() : "—"} in</span>
                {hasProviderCached && (
                  <span>
                    ({providerUsage!.cachedTokens!.toLocaleString()} cached
                    {cacheHitPercent !== null ? `, ${cacheHitPercent}%` : ""})
                  </span>
                )}
                <span>· ↓ {hasProviderOut ? providerUsage!.outputTokens!.toLocaleString() : "—"} out</span>
                {hasProviderReasoning && (
                  <span>· {providerUsage!.reasoningTokens!.toLocaleString()} reasoning</span>
                )}
              </div>
            </div>
          ) : rewindCount > 0 ? (
            `No token usage recorded yet · ${rewindCount} ${rewindCount === 1 ? "rewind" : "rewinds"}`
          ) : (
            "No token usage recorded yet"
          )}
        </TooltipContent>
      </Tooltip>
    </button>
  )
}

const WindowSnapshotsDistributionBar = ({
  segments,
  className,
  showSegmentTitles = true,
}: {
  readonly segments: ReadonlyArray<WindowSnapshotSegment>
  readonly className?: string
  readonly showSegmentTitles?: boolean
}) => (
  <div
    className={cn("bg-muted flex overflow-hidden rounded-full border border-border/60", className)}
    aria-label="Window size breakdown"
  >
    {segments.map((segment) => (
      <span
        key={segment.id}
        style={{
          width: `${Math.max(segment.share * 100, 1.5)}%`,
          backgroundColor: segment.colorToken,
        }}
        className="h-full border-e border-background/50 last:border-e-0"
        title={
          showSegmentTitles
            ? `${segment.label}${segment.detail ? ` (${segment.detail})` : ""}: ${formatTokens(segment.tokens, true)} (${Math.round(segment.share * 100)}%)`
            : undefined
        }
      />
    ))}
  </div>
)

/** Secondary-window panel body for Window snapshots breakdown and 2D Checkpoint Window × Snapshot navigation. */
export const WindowSnapshotsInsightsPanel = ({
  snapshot,
  checkpointWindows = [],
  snapshots = [],
  latestSnapshotId = null,
  isHistorical = false,
  onSelectCheckpointWindow,
  onSelectSnapshot,
  entries,
  usage,
}: {
  readonly snapshot: CheckpointWindowSnapshot | null
  readonly checkpointWindows?: ReadonlyArray<CheckpointWindowSummary>
  readonly snapshots?: ReadonlyArray<CheckpointWindowSnapshotSummary>
  readonly latestSnapshotId?: string | null
  readonly isHistorical?: boolean
  readonly onSelectCheckpointWindow?: ((checkpointWindowPosition: number) => void) | undefined
  readonly onSelectSnapshot?: ((snapshotId: string | null) => void) | undefined
  readonly entries: ReadonlyArray<SemanticPageEntry>
  readonly usage: ReadonlyArray<{ readonly modelCallId: string; readonly providerUsage: unknown }>
}) => {
  const stats = useMemo(() => computeWindowSnapshotStats(snapshot, entries, usage), [snapshot, entries, usage])

  const windows = useMemo(() => {
    const grouped = new Map<number, Array<CheckpointWindowSnapshotSummary>>()
    for (const item of snapshots) {
      const bucket = grouped.get(item.checkpointWindowPosition) ?? []
      bucket.push(item)
      grouped.set(item.checkpointWindowPosition, bucket)
    }
    const positions = new Set<number>([
      ...checkpointWindows.map((win) => win.position),
      ...grouped.keys(),
    ])
    const summaryByPosition = new Map<number, CheckpointWindowSummary>(
      checkpointWindows.map((win) => [win.position, win]),
    )
    return [...positions]
      .sort((a, b) => b - a)
      .map((checkpointWindowPosition) => {
        const items = grouped.get(checkpointWindowPosition) ?? []
        const summary = summaryByPosition.get(checkpointWindowPosition)
        return {
          checkpointWindowPosition,
          snapshotCount: summary?.snapshotCount ?? items.length,
          latestSnapshotId: summary?.latestSnapshotId ?? items.at(-1)?.id ?? null,
          snapshots: [...items].reverse(),
        }
      })
  }, [checkpointWindows, snapshots])

  const [browsedCheckpointWindow, setBrowsedCheckpointWindow] = useState<number | null>(null)
  const activeCheckpointWindow = stats?.checkpointWindowPosition ?? windows[0]?.checkpointWindowPosition ?? null

  useEffect(() => {
    setBrowsedCheckpointWindow(null)
  }, [stats?.snapshotId])

  const selectedCheckpointWindowPosition = browsedCheckpointWindow ?? activeCheckpointWindow
  const visibleSnapshots = useMemo(
    () =>
      windows.find((entry) => entry.checkpointWindowPosition === selectedCheckpointWindowPosition)?.snapshots ?? [],
    [selectedCheckpointWindowPosition, windows],
  )

  if (stats === null) {
    return (
      <p className="text-muted-foreground text-xs">
        No retained window snapshots yet.
      </p>
    )
  }

  return (
    <div data-slot="window-snapshots-insights-panel" className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-foreground">
            Window {stats.checkpointWindowPosition} · {formatTokens(stats.checkpointWindowTokens)}
          </p>
          <p className="text-muted-foreground text-[11px] tabular-nums">
            {formatHumanDateTime(stats.committedAt)}
            {stats.coverage === "partial" ? ` · partial (${stats.unavailableCount} unmeasured)` : ""}
          </p>
        </div>
        {isHistorical && onSelectSnapshot !== undefined && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="h-6 shrink-0 gap-1 px-2 text-[11px]"
            onClick={() => onSelectSnapshot(null)}
          >
            <RotateCcwIcon className="size-3" />
            Latest
          </Button>
        )}
      </div>

      {stats.groups.length > 0 && (
        <div className="flex flex-col gap-2.5 border-t pt-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-muted-foreground text-[11px] font-medium uppercase tracking-wider">
              Window breakdown
            </span>
            <span className="text-muted-foreground text-[10px]">est. · ~4 chars/token</span>
          </div>
          <WindowSnapshotsDistributionBar segments={stats.segments} className="h-3.5 w-full" />
          <div className="flex flex-col gap-2 pt-1">
            {stats.groups.map((group) => (
              <div key={group.id} className="flex flex-col gap-1">
                <div
                  className={cn(
                    "flex items-start justify-between gap-2 text-xs tabular-nums",
                    group.tokens === 0 && "opacity-50",
                  )}
                >
                  <div className="flex min-w-0 items-start gap-1.5">
                    {group.subgroups.length === 0 && (
                      <span
                        className="mt-1.5 size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: group.colorToken }}
                        aria-hidden="true"
                      />
                    )}
                    <div className="min-w-0">
                      <span className="block truncate font-semibold text-foreground">{group.label}</span>
                      {group.detail !== undefined && (
                        <span className="text-muted-foreground block truncate text-[11px] leading-tight">
                          {group.detail}
                        </span>
                      )}
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] font-medium text-foreground">
                    {Math.round(group.share * 100)}%{" "}
                    <span className="text-muted-foreground font-normal">({formatTokens(group.tokens, true)})</span>
                  </span>
                </div>
                {group.subgroups.length > 0 && (
                  <div className="flex flex-col gap-1.5 ps-3.5">
                    {group.subgroups.map((subgroup) => (
                      <div
                        key={subgroup.id}
                        className={cn(
                          "flex items-start justify-between gap-2 text-xs tabular-nums",
                          subgroup.tokens === 0 && "opacity-50",
                        )}
                      >
                        <div className="flex min-w-0 items-start gap-1.5">
                          <span
                            className="mt-1.5 size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: subgroup.colorToken }}
                            aria-hidden="true"
                          />
                          <div className="min-w-0">
                            <span className="block truncate text-foreground/90">{subgroup.label}</span>
                            {subgroup.detail !== undefined && (
                              <span className="text-muted-foreground block truncate text-[11px] leading-tight">
                                {subgroup.detail}
                              </span>
                            )}
                          </div>
                        </div>
                        <span className="text-muted-foreground shrink-0 font-mono text-[11px]">
                          {Math.round(subgroup.share * 100)}% ({formatTokens(subgroup.tokens, true)})
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {(windows.length > 1 || visibleSnapshots.length > 1) && onSelectSnapshot !== undefined && (
        <div className="flex flex-col gap-2 border-t pt-3">
          {windows.length > 1 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-muted-foreground text-[11px] font-medium uppercase tracking-wider">
                Windows
              </span>
              <div
                role="tablist"
                aria-label="Checkpoint windows"
                data-slot="window-snapshots-tabs"
                className="flex flex-wrap gap-1"
              >
                {windows.map((entry) => {
                  const selected = entry.checkpointWindowPosition === selectedCheckpointWindowPosition
                  const hasLatest =
                    latestSnapshotId !== null &&
                    (entry.latestSnapshotId === latestSnapshotId ||
                      entry.snapshots.some((item) => item.id === latestSnapshotId))
                  return (
                    <button
                      key={entry.checkpointWindowPosition}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => {
                        setBrowsedCheckpointWindow(entry.checkpointWindowPosition)
                        if (onSelectCheckpointWindow !== undefined) {
                          onSelectCheckpointWindow(entry.checkpointWindowPosition)
                        } else if (
                          entry.latestSnapshotId !== null &&
                          entry.checkpointWindowPosition !== activeCheckpointWindow
                        ) {
                          onSelectSnapshot(
                            entry.latestSnapshotId === latestSnapshotId ? null : entry.latestSnapshotId,
                          )
                        }
                      }}
                      className={cn(
                        "hover:bg-accent/70 focus-visible:ring-ring/50 inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] tabular-nums outline-none transition-colors focus-visible:ring-2",
                        selected
                          ? "bg-accent border-border font-medium text-foreground"
                          : "border-border/60 text-muted-foreground",
                      )}
                    >
                      <span>Window {entry.checkpointWindowPosition}</span>
                      <span className="opacity-70">({entry.snapshotCount})</span>
                      {hasLatest && <span className="bg-primary size-1.5 rounded-full" aria-hidden="true" />}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-[11px] font-medium uppercase tracking-wider">
              Snapshots{windows.length > 1 && selectedCheckpointWindowPosition !== null ? ` · Window ${selectedCheckpointWindowPosition}` : ""}
            </span>
            <div data-slot="window-snapshots-list" className="flex flex-col gap-0.5">
              {visibleSnapshots.map((item, index) => {
                const selected = item.id === stats.snapshotId
                const isLatest = item.id === latestSnapshotId
                const callOrdinal = visibleSnapshots.length - index
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectSnapshot(isLatest ? null : item.id)}
                    className={cn(
                      "hover:bg-accent/70 focus-visible:bg-accent/70 flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-start text-xs outline-none transition-colors",
                      selected && "bg-accent/60 font-medium text-foreground",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5 tabular-nums">
                      <span className="text-foreground">#{callOrdinal}</span>
                      <span className="text-muted-foreground">· {formatCompactTime(item.committedAt)}</span>
                      {isLatest && (
                        <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                          Latest
                        </Badge>
                      )}
                    </span>
                    <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
                      <span>{item.itemCount} blocks</span>
                      {selected ? (
                        <CheckIcon className="text-ring! **:text-ring! size-3 shrink-0" />
                      ) : (
                        <span className="size-3 shrink-0" aria-hidden="true" />
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** Compact Window snapshots stats trigger rendered inside ViewPanel. */
const WindowSnapshotsStatsContent = ({
  snapshot,
  checkpointWindows = [],
  isHistorical = false,
  onSelectCheckpointWindow,
  onSelectSnapshot,
  entries,
  usage,
  secondaryWindowOpen = false,
  onToggleSecondaryWindow,
}: {
  readonly snapshot: CheckpointWindowSnapshot | null
  readonly checkpointWindows?: ReadonlyArray<CheckpointWindowSummary>
  readonly isHistorical?: boolean
  readonly onSelectCheckpointWindow?: ((checkpointWindowPosition: number) => void) | undefined
  readonly onSelectSnapshot?: ((snapshotId: string | null) => void) | undefined
  readonly entries: ReadonlyArray<SemanticPageEntry>
  readonly usage: ReadonlyArray<{ readonly modelCallId: string; readonly providerUsage: unknown }>
  readonly secondaryWindowOpen?: boolean
  readonly onToggleSecondaryWindow?: (() => void) | undefined
}) => {
  const stats = useMemo(() => computeWindowSnapshotStats(snapshot, entries, usage), [snapshot, entries, usage])

  if (stats === null) {
    return (
      <span className="text-muted-foreground flex h-full flex-1 items-center px-2.5">
        No retained window snapshots yet
      </span>
    )
  }

  const sortedWindows = [...checkpointWindows].sort((a, b) => b.position - a.position)
  const canSwitchWindows = sortedWindows.length > 1 && onSelectCheckpointWindow !== undefined

  return (
    <div className="flex h-full min-w-0 flex-1 items-stretch">
      <button
        type="button"
        aria-expanded={onToggleSecondaryWindow !== undefined ? secondaryWindowOpen : undefined}
        onClick={onToggleSecondaryWindow}
        className={cn(
          "hover:bg-accent/70 focus-visible:bg-accent/70 flex h-full min-w-0 flex-1 items-center gap-2.5 overflow-hidden rounded-none px-2.5 text-start outline-none transition-colors",
          secondaryWindowOpen && "bg-accent/55",
        )}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="flex shrink-0 items-center gap-1.5 text-foreground tabular-nums" />
            }
          >
            <LayersIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span>{formatTokens(stats.checkpointWindowTokens)}</span>
            {stats.coverage === "partial" && (
              <span className="text-warning inline-flex items-center gap-0.5 text-[11px] font-normal">
                <AlertTriangleIcon className="size-3" />
                partial
              </span>
            )}
          </TooltipTrigger>
          <TooltipContent>
            Window size: {formatTokensTooltip(stats.checkpointWindowTokens)}
            {stats.coverage === "partial" ? ` · ${stats.unavailableCount} unmeasured` : ""}
          </TooltipContent>
        </Tooltip>

        {stats.segments.length > 0 && (
          <>
            <span className="bg-border h-3.5 w-px shrink-0" aria-hidden="true" />
            <Tooltip>
              <TooltipTrigger
                render={
                  <div
                    data-slot="window-snapshots-bar"
                    className="flex min-w-0 flex-1 items-center py-1"
                  />
                }
              >
                <WindowSnapshotsDistributionBar
                  segments={stats.segments}
                  showSegmentTitles={false}
                  className="h-2 min-w-16 flex-1"
                />
              </TooltipTrigger>
              <TooltipContent className="w-64 p-2.5 tabular-nums">
                <div className="flex w-full flex-col gap-1.5 text-xs">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-muted-foreground text-[10px] font-medium uppercase tracking-wider">
                      Window breakdown
                    </span>
                    <span className="text-muted-foreground text-[10px]">est.</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    {stats.groups.map((group) => (
                      <div key={group.id} className="flex flex-col gap-0.5">
                        <div
                          className={cn(
                            "flex items-center justify-between gap-2",
                            group.tokens === 0 && "opacity-50",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {group.subgroups.length === 0 && (
                              <span
                                className="size-2 shrink-0 rounded-full"
                                style={{ backgroundColor: group.colorToken }}
                                aria-hidden="true"
                              />
                            )}
                            <span className="truncate font-medium text-popover-foreground">{group.label}</span>
                          </span>
                          <span className="text-muted-foreground shrink-0 font-mono text-[11px]">
                            {Math.round(group.share * 100)}% ({formatTokens(group.tokens, true)})
                          </span>
                        </div>
                        {group.subgroups.length > 0 && (
                          <div className="flex flex-col gap-0.5 ps-3">
                            {group.subgroups.map((subgroup) => (
                              <div
                                key={subgroup.id}
                                className={cn(
                                  "flex items-center justify-between gap-2 text-[11px]",
                                  subgroup.tokens === 0 && "opacity-50",
                                )}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span
                                    className="size-1.5 shrink-0 rounded-full"
                                    style={{ backgroundColor: subgroup.colorToken }}
                                    aria-hidden="true"
                                  />
                                  <span className="text-muted-foreground truncate">{subgroup.label}</span>
                                </span>
                                <span className="text-muted-foreground shrink-0 font-mono text-[10px]">
                                  {Math.round(subgroup.share * 100)}% ({formatTokens(subgroup.tokens, true)})
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </TooltipContent>
            </Tooltip>
          </>
        )}

        <Tooltip>
          <TooltipTrigger
            render={
              <span className="text-muted-foreground ml-auto flex shrink-0 items-center gap-1 text-[11px] tabular-nums" />
            }
          >
            <span className="hidden sm:inline">
              {!canSwitchWindows ? `Window ${stats.checkpointWindowPosition} · ` : ""}
              {formatCompactTime(stats.committedAt)}
            </span>
          </TooltipTrigger>
          <TooltipContent>{formatHumanDateTime(stats.committedAt)}</TooltipContent>
        </Tooltip>
      </button>

      {canSwitchWindows && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                aria-label="Switch checkpoint window"
                data-slot="window-snapshots-switcher"
                className="hover:bg-accent/70 focus-visible:bg-accent/70 text-foreground flex h-full shrink-0 items-center gap-1 border-s border-border/70 px-2 text-[11px] tabular-nums outline-none transition-colors"
              />
            }
          >
            <span>Window {stats.checkpointWindowPosition}</span>
            <ChevronDownIcon className="text-muted-foreground size-3 shrink-0" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} className="min-w-44 rounded-xl p-1 shadow-lg">
            {sortedWindows.map((win) => {
              const selected = win.position === stats.checkpointWindowPosition
              return (
                <DropdownMenuItem
                  key={win.position}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs tabular-nums"
                  onClick={() => onSelectCheckpointWindow(win.position)}
                >
                  <span>
                    Window {win.position}{" "}
                    <span className="text-muted-foreground">({win.snapshotCount})</span>
                  </span>
                  {selected && <CheckIcon className="text-ring! **:text-ring! size-3.5 shrink-0" />}
                </DropdownMenuItem>
              )
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {isHistorical && onSelectSnapshot !== undefined && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={() => onSelectSnapshot(null)}
                className="hover:bg-accent/70 focus-visible:bg-accent/70 text-brand flex h-full shrink-0 items-center gap-1 border-s border-border/70 px-2 text-[11px] outline-none transition-colors"
              />
            }
          >
            <RotateCcwIcon className="size-3 shrink-0" />
            <span>Latest</span>
          </TooltipTrigger>
          <TooltipContent>Return to latest window snapshot</TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}

/** View-owned inset panel slot inside the primary header bar. */
export const ViewPanel = ({
  children,
  className,
}: {
  readonly children: ReactNode
  readonly className?: string
}) => (
  <div
    data-slot="view-panel"
    className={cn(
      "@container/view-panel bg-muted/40 border-border/60 flex h-7 min-w-0 flex-1 items-stretch overflow-hidden rounded-lg border text-xs",
      className,
    )}
  >
    {children}
  </div>
)

/** Compact circular progress indicator for current checkpoint window size, placed in the composer footer. */
export const CheckpointWindowSizeRing = ({
  checkpointWindow,
  onClick,
}: {
  readonly checkpointWindow: CheckpointWindowState | null | undefined
  readonly onClick: () => void
}) => {
  if (checkpointWindow === null || checkpointWindow === undefined) return null
  if (checkpointWindow.maxCheckpointWindowSize === null) return null

  const maxSize = checkpointWindow.maxCheckpointWindowSize
  const triggerBudget = maxSize > checkpointWindow.reserve ? maxSize - checkpointWindow.reserve : maxSize
  const currentSize = checkpointWindow.checkpointWindowSize
  const rawPct = (currentSize / triggerBudget) * 100
  const pct = Math.min(100, Math.max(0, Math.round(rawPct)))
  const radius = 6.5
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - pct / 100)
  const toneClass =
    pct >= 90 ? "text-destructive" : pct >= 70 ? "text-warning" : "text-positive"

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="checkpoint-window-size-ring"
            aria-label={`Window size ${pct}% (${formatTokens(currentSize)} of ${formatTokens(triggerBudget)}). Click to inspect latest window snapshot.`}
            onClick={onClick}
            className="text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-ring/50 inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs outline-none transition-colors focus-visible:ring-2"
          />
        }
      >
        <svg viewBox="0 0 18 18" className="size-3.5 -rotate-90 shrink-0" aria-hidden="true">
          <circle
            cx="9"
            cy="9"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            className="text-muted-foreground/25"
          />
          <circle
            cx="9"
            cy="9"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            className={cn("transition-[stroke-dashoffset,color] duration-200", toneClass)}
          />
        </svg>
        <span className="tabular-nums text-[11px]">{pct}%</span>
      </TooltipTrigger>
      <TooltipContent className="tabular-nums">
        Window size {pct}% · {formatTokens(currentSize)} / {formatTokens(triggerBudget)}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Primary workspace header bar (`44px` on desktop) hosting session title, view-owned `ViewPanel`,
 * View switcher (`w-36`), and reserved Secondary Window toggle slot (`w-12`), plus a conditional
 * `NotificationBar` aligned to the exact same right-hand columns.
 */
export const WorkspaceHeader = ({
  title,
  onRenameTitle,
  forkedFrom = null,
  onNavigateForkPoint,
  currentView,
  onViewChange,
  projection,
  onReveal,
  notifications,
  semanticEntries,
  sessionProviderUsage,
  checkpointWindowSnapshot,
  checkpointWindows = [],
  isHistoricalSnapshot = false,
  onSelectCheckpointWindow,
  onSelectSnapshot,
  checkpointWindowUsage,
  sidebarPinned,
  onToggleSidebar,
  onSidebarPeekStart,
  onSidebarPeekEnd,
  attentionCount,
  needsHuman,
  shortcuts: _shortcuts,
  hasSecondaryContent = false,
  secondaryWindowOpen = false,
  onToggleSecondaryWindow,
  sessionInsightsOpen = false,
  onToggleSessionInsights,
}: {
  readonly title: string
  readonly onRenameTitle?: ((nextTitle: string | null) => Promise<void>) | undefined
  readonly forkedFrom?: { readonly sessionId: string; readonly runId: string | null } | null | undefined
  readonly onNavigateForkPoint?: (() => void) | undefined
  readonly currentView: ViewName
  readonly onViewChange: (next: ViewName) => void
  readonly projection?: SessionProjection | undefined
  readonly onReveal?: (target: string) => void
  readonly notifications: ReadonlyArray<NotificationEntry>
  readonly semanticEntries: ReadonlyArray<SemanticPageEntry>
  readonly sessionProviderUsage?: SessionProviderUsage | undefined
  readonly checkpointWindowSnapshot: CheckpointWindowSnapshot | null
  readonly checkpointWindows?: ReadonlyArray<CheckpointWindowSummary>
  readonly isHistoricalSnapshot?: boolean
  readonly onSelectCheckpointWindow?: ((checkpointWindowPosition: number) => void) | undefined
  readonly onSelectSnapshot?: ((snapshotId: string | null) => void) | undefined
  readonly checkpointWindowUsage: ReadonlyArray<{ readonly modelCallId: string; readonly providerUsage: unknown }>
  readonly sidebarPinned: boolean
  readonly onToggleSidebar: () => void
  readonly onSidebarPeekStart?: () => void
  readonly onSidebarPeekEnd?: () => void
  readonly attentionCount: number
  readonly needsHuman: boolean
  readonly shortcuts: ShortcutPreferences
  readonly hasSecondaryContent?: boolean
  readonly secondaryWindowOpen?: boolean
  readonly onToggleSecondaryWindow?: () => void
  readonly sessionInsightsOpen?: boolean
  readonly onToggleSessionInsights?: () => void
}) => {
  const activeViewLabel = VIEWS.find((entry) => entry.value === currentView)?.label ?? "Chat"
  const shortcutHint = formatAltShortcut("I")
  const secondaryShortcutHint = formatAltShortcut("S")
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState(title)
  const titleInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!editingTitle) setTitleDraft(title)
  }, [editingTitle, title])

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus()
      titleInputRef.current?.select()
    }
  }, [editingTitle])

  const commitTitle = () => {
    setEditingTitle(false)
    if (onRenameTitle === undefined) return
    const trimmed = titleDraft.trim()
    if (trimmed === title) return
    void onRenameTitle(trimmed === "" ? null : trimmed)
  }

  const viewPanelContent =
    currentView === "chat" ? (
      <ActivityPreviewContent projection={projection} semanticEntries={semanticEntries} onReveal={onReveal ?? (() => {})} />
    ) : currentView === "session" ? (
      <SessionStatsContent
        entries={semanticEntries}
        providerUsage={sessionProviderUsage}
        secondaryWindowOpen={onToggleSessionInsights !== undefined ? sessionInsightsOpen : secondaryWindowOpen}
        onToggleSecondaryWindow={onToggleSessionInsights ?? onToggleSecondaryWindow}
      />
    ) : (
      <WindowSnapshotsStatsContent
        snapshot={checkpointWindowSnapshot}
        checkpointWindows={checkpointWindows}
        isHistorical={isHistoricalSnapshot}
        onSelectCheckpointWindow={onSelectCheckpointWindow}
        onSelectSnapshot={onSelectSnapshot}
        entries={semanticEntries}
        usage={checkpointWindowUsage}
        secondaryWindowOpen={secondaryWindowOpen}
        onToggleSecondaryWindow={onToggleSecondaryWindow}
      />
    )

  return (
    <div
      data-slot="workspace-header"
      className="bg-background absolute inset-x-0 top-0 z-20"
    >
      <header className="bg-background flex h-11 items-center gap-2 border-b px-3 md:grid md:grid-cols-[minmax(12.5rem,1fr)_minmax(0,42rem)_minmax(12.5rem,1fr)]">
        <div className="flex min-w-0 flex-1 items-center gap-2 md:flex-none">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className={cn("relative shrink-0", sidebarPinned && "md:hidden")}
                  aria-label={sidebarPinned ? "Toggle sidebar" : "Dock sidebar"}
                  onClick={onToggleSidebar}
                  onMouseEnter={() => {
                    if (!sidebarPinned) onSidebarPeekStart?.()
                  }}
                  onMouseLeave={() => {
                    if (!sidebarPinned) onSidebarPeekEnd?.()
                  }}
                />
              }
            >
              <SidebarPaneIcon className="size-4" />
              {attentionCount > 0 && (
                <span className="bg-destructive text-destructive-foreground absolute -end-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-medium">
                  {attentionCount}
                </span>
              )}
            </TooltipTrigger>
            <TooltipContent>{sidebarPinned ? "Toggle sidebar" : "Dock sidebar (hover to preview)"}</TooltipContent>
          </Tooltip>

          <div className="flex min-w-0 flex-1 items-center gap-2">
          {editingTitle && onRenameTitle !== undefined ? (
            <input
              ref={titleInputRef}
              type="text"
              value={titleDraft}
              aria-label="Session title"
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={commitTitle}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  commitTitle()
                } else if (event.key === "Escape") {
                  event.preventDefault()
                  event.stopPropagation()
                  setTitleDraft(title)
                  setEditingTitle(false)
                }
              }}
              className="bg-muted/60 focus-visible:ring-ring/50 h-7 w-full min-w-0 rounded-md border border-border/80 px-2 text-sm font-medium text-foreground outline-none focus-visible:ring-2"
            />
          ) : onRenameTitle !== undefined ? (
            <button
              type="button"
              onClick={() => setEditingTitle(true)}
              title={`${title} — Click to rename`}
              className="hover:bg-accent/60 focus-visible:ring-ring/50 -ms-1.5 min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-sm font-medium text-foreground outline-none transition-colors focus-visible:ring-2"
            >
              {title}
            </button>
          ) : (
            <h2 className="truncate text-sm font-medium text-foreground" title={title}>
              {title}
            </h2>
          )}
          {!editingTitle && forkedFrom !== null && currentView !== "window-snapshots" && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-slot="header-fork-link"
                    onClick={onNavigateForkPoint}
                    aria-label={`Forked from ${forkedFrom.sessionId}. Jump to fork point in Session view.`}
                    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-xs font-normal underline-offset-2 outline-none transition-colors hover:underline focus-visible:ring-2"
                  />
                }
              >
                <span>fork</span>
              </TooltipTrigger>
              <TooltipContent>
                Forked from <span className="font-mono">{forkedFrom.sessionId}</span> · View fork point
              </TooltipContent>
            </Tooltip>
          )}
          {needsHuman && (
            <Badge role="status" variant="destructive" className="shrink-0 gap-1 text-[11px]">
              <CircleDotIcon className="size-2.5" />
              Needs you
            </Badge>
          )}
          </div>
        </div>

        <div className="hidden min-w-0 items-center justify-center px-2 md:flex">
          <ViewPanel className="w-full max-w-2xl">{viewPanelContent}</ViewPanel>
        </div>

        <div className="ml-auto flex shrink-0 items-center justify-end gap-1 md:ml-0">
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label="View"
                        className="hover:bg-accent/70 data-[popup-open]:bg-accent/70 focus-visible:ring-ring/50 inline-flex h-7 w-36 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground outline-none transition-colors focus-visible:ring-2"
                      />
                    }
                  />
                }
              >
                <span className="truncate">{activeViewLabel}</span>
              </TooltipTrigger>
              <TooltipContent>Switch view ({shortcutHint})</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" sideOffset={6} className="min-w-48 rounded-xl p-1 shadow-lg">
              {DROPDOWN_VIEWS.map((entry) => (
                <DropdownMenuItem
                  key={entry.value}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs"
                  onClick={() => onViewChange(entry.value)}
                >
                  <span>{entry.label}</span>
                  {entry.value === currentView && <CheckIcon className="text-ring! **:text-ring! size-3.5 shrink-0" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          <div
            data-slot="secondary-window-toggle-slot"
            className="flex h-7 w-12 shrink-0 items-center justify-center"
          >
            {hasSecondaryContent && !secondaryWindowOpen && onToggleSecondaryWindow !== undefined && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Open secondary window"
                      aria-expanded={false}
                      aria-keyshortcuts="Alt+S"
                      data-slot="secondary-window-toggle"
                      onClick={onToggleSecondaryWindow}
                    />
                  }
                >
                  <SecondaryWindowIcon className="size-4" />
                </TooltipTrigger>
                <TooltipContent>Open secondary window ({secondaryShortcutHint})</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>
      </header>

      <div className="@container/view-panel bg-muted/30 flex h-9 shrink-0 items-stretch border-b text-xs md:hidden">
        {viewPanelContent}
      </div>

      {notifications.length > 0 && <NotificationBar entries={notifications} />}
    </div>
  )
}
