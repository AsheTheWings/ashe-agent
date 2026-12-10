import { useEffect, useState } from "react"
import {
  FileTextIcon,
  LayersIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react"
import type {
  ResolvedPermissionRule,
  SemanticPageEntry,
  SessionProviderUsage,
  TitleInstructions,
} from "@ashe-agent/protocol"
import { cn } from "cn"
import { useClient, useClientState } from "@/app/client-context.tsx"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.tsx"
import { Badge } from "@/components/ui/badge.tsx"
import { Button } from "@/components/ui/button.tsx"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx"
import type { SessionProjection } from "@/session/projection.ts"
import { ArtifactsTab, type ArtifactItem, type ArtifactPdfMeta, type PdfZoomMode } from "./ArtifactsPanel.tsx"
import { Permissions } from "./blocks.tsx"
import { SessionInsightsPanel } from "./Header.tsx"
import { MarkdownText } from "./markdown.tsx"
import { BlockKindIcon } from "./SessionView.tsx"
import {
  DEFAULT_SESSION_DISPLAY_PREFERENCES,
  DEVELOPER_COMPONENT_KINDS,
  DEVELOPER_COMPONENT_LABEL,
  SESSION_BLOCK_KINDS,
  countActiveSessionDisplayRules,
  formatTitleLabel,
  resolveDeveloperSummaryDisplayMode,
  type DeveloperComponentKind,
  type NonDeveloperSessionBlockKind,
  type SessionBlockDisplayMode,
  type SessionBlockKind,
  type SessionDisplayPreferences,
} from "./types.ts"

export type InspectorTab = "title" | "timelines" | "artifacts" | "insights" | "display"

const INSPECTOR_LOADING_DELAY_MS = 250

/** Delays showing a loading message so fast local RPCs never flash before real content renders. */
const useDelayedPending = (pending: boolean, delayMs = INSPECTOR_LOADING_DELAY_MS): boolean => {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!pending) {
      setVisible(false)
      return
    }
    const timer = window.setTimeout(() => setVisible(true), delayMs)
    return () => window.clearTimeout(timer)
  }, [delayMs, pending])
  return pending && visible
}

/** Tabs rendered directly inside the Secondary Window header bar. */
export const SessionInspectorHeaderTabs = ({
  mode,
  tab,
  onTabChange,
  pendingPermissions,
  artifactCount = 0,
}: {
  readonly mode: "chat" | "session"
  readonly tab: InspectorTab
  readonly onTabChange: (next: InspectorTab) => void
  readonly pendingPermissions: number
  readonly artifactCount?: number
}) => {
  const tabs: ReadonlyArray<{ readonly value: InspectorTab; readonly label: string }> =
    mode === "session"
      ? [
          { value: "title", label: "Title" },
          { value: "timelines", label: "Timelines" },
          { value: "artifacts", label: "Artifacts" },
          { value: "insights", label: "Insights" },
          { value: "display", label: "Display" },
        ]
      : [
          { value: "title", label: "Title" },
          { value: "timelines", label: "Timelines" },
          { value: "artifacts", label: "Artifacts" },
        ]

  return (
    <div
      role="tablist"
      aria-label="Session inspector"
      data-slot="secondary-window-tabs"
      className="scrollbar-compact flex min-w-0 items-center gap-0.5 overflow-x-auto @[420px]/secondary:gap-1"
    >
      {tabs.map((item) => {
        const selected = tab === item.value
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onTabChange(item.value)}
            className={cn(
              "focus-visible:ring-ring/50 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 @[420px]/secondary:px-2",
              selected
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <span>{item.label}</span>
            {item.value === "title" && pendingPermissions > 0 && (
              <Badge variant="destructive" className="h-4 min-w-4 px-1 text-[10px]">
                {pendingPermissions}
              </Badge>
            )}
            {item.value === "artifacts" && artifactCount > 0 && (
              <span className="text-muted-foreground font-mono text-[10px] tabular-nums">
                {artifactCount}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

const TimelinesTab = ({
  sessionId,
}: {
  readonly sessionId: string
}) => {
  const client = useClient()
  const status = useClientState((state) => state.status)
  const data = useClientState((state) => state.timelines[sessionId] ?? null)
  const [error, setError] = useState<string | null>(null)
  const showLoading = useDelayedPending(data === null && error === null)

  useEffect(() => {
    setError(null)
    if (data !== null || status !== "connected") return
    let cancelled = false
    void client
      .refreshTimelines(sessionId)
      .catch(() => {
        if (cancelled) return
        setError("Timelines could not be loaded.")
      })
    return () => {
      cancelled = true
    }
  }, [client, data, sessionId, status])

  if (error !== null && data === null) {
    return (
      <div className="flex min-h-full flex-1 items-center justify-center p-4 text-center">
        <p className="text-destructive text-xs">{error}</p>
      </div>
    )
  }

  if (data === null) {
    return (
      <div
        data-slot="timelines-loading"
        aria-busy="true"
        className="flex min-h-full flex-1 items-center justify-center p-4 text-center"
      >
        {showLoading && <p className="text-muted-foreground text-xs">Loading timelines…</p>}
      </div>
    )
  }

  const secondaryTimelines = data.secondaryTimelines
  const primaryTimeline = data.primaryTimeline
  const trimmedOpenCount = data.trimmedOpenCount

  if (secondaryTimelines.length === 0 && primaryTimeline.length === 0 && trimmedOpenCount === 0) {
    return (
      <div
        data-slot="timelines-empty"
        className="flex min-h-full flex-1 items-center justify-center p-6 text-center"
      >
        <p className="text-muted-foreground text-xs">No timelines yet.</p>
      </div>
    )
  }

  const checkpointedEntries = primaryTimeline.filter((entry) => !entry.createdInCurrentCheckpointWindow)
  const currentWindowEntries = primaryTimeline.filter((entry) => entry.createdInCurrentCheckpointWindow)

  return (
    <div data-slot="timelines-tab" className="flex flex-col gap-4">
      {secondaryTimelines.length > 0 && (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              <FileTextIcon className="size-3.5" />
              Secondary timelines
            </h4>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {secondaryTimelines.length}
            </span>
          </div>
          <ul className="flex flex-col gap-1.5">
            {secondaryTimelines.map((timeline) => (
              <li
                key={timeline.path}
                className="bg-card flex flex-col gap-0.5 rounded-lg border border-border/70 p-2.5 text-xs"
              >
                <span className="font-mono text-[11px] font-medium text-foreground break-all">
                  {timeline.path}
                </span>
                <span className="text-muted-foreground leading-snug">{timeline.description}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(primaryTimeline.length > 0 || trimmedOpenCount > 0) && (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              <LayersIcon className="size-3.5" />
              Primary timeline
            </h4>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {primaryTimeline.length}
            </span>
          </div>

          {trimmedOpenCount > 0 && (
            <p className="text-muted-foreground text-[11px] leading-snug">
              {trimmedOpenCount} open {trimmedOpenCount === 1 ? "item is" : "items are"} only in secondary timelines.
            </p>
          )}

          <div className="flex flex-col gap-2">
            {checkpointedEntries.map((entry) => (
              <pre
                key={entry.number}
                className="bg-card overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 p-2.5 font-mono text-[11px] leading-relaxed text-foreground"
              >
                {entry.rendered}
              </pre>
            ))}

            {currentWindowEntries.length > 0 && (
              <>
                {checkpointedEntries.length > 0 && (
                  <div
                    data-slot="primary-timeline-current-window-separator"
                    className="my-1 flex items-center gap-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground"
                  >
                    <span className="bg-border h-px flex-1" />
                    <span>Created in this window</span>
                    <span className="bg-border h-px flex-1" />
                  </div>
                )}
                {currentWindowEntries.map((entry) => (
                  <pre
                    key={entry.number}
                    className="bg-card overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 p-2.5 font-mono text-[11px] leading-relaxed text-foreground"
                  >
                    {entry.rendered}
                  </pre>
                ))}
              </>
            )}
          </div>
        </section>
      )}
    </div>
  )
}

const ACTION_BADGE_STYLE: Record<ResolvedPermissionRule["action"], string> = {
  allow: "border-positive/40 bg-positive-background/40 text-positive",
  ask: "border-warning/40 bg-warning-background/40 text-warning",
  deny: "border-destructive/40 bg-destructive/10 text-destructive",
}

const INSTRUCTION_SOURCE_LABEL: Record<TitleInstructions["source"], string> = {
  title: "Title file",
  global: "Global",
  none: "None",
  refused: "Refused",
}

const TitleTab = ({
  sessionId,
  title,
  pendingCount,
}: {
  readonly sessionId: string
  readonly title?: string | undefined
  readonly pendingCount: number
}) => {
  const client = useClient()
  const status = useClientState((state) => state.status)
  const titles = useClientState((state) => state.titles)
  const cached = useClientState((state) => state.titleViews[sessionId] ?? null)
  const [error, setError] = useState<string | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)
  const [revokingPosition, setRevokingPosition] = useState<number | null>(null)
  const showLoading = useDelayedPending(cached === null && error === null)

  useEffect(() => {
    setError(null)
    if (status !== "connected") return
    if (cached !== null && (title === undefined || cached.title === title)) return
    let cancelled = false
    void client
      .refreshTitleView(sessionId, title)
      .catch(() => {
        if (cancelled) return
        setError("Title configuration could not be loaded.")
      })
    return () => {
      cancelled = true
    }
  }, [cached, client, sessionId, status, title])

  const rules = cached?.rules ?? []
  const grants = cached?.grants ?? []
  const hasGrants = cached?.hasGrants ?? false
  const resolvedTitle = cached?.title ?? title ?? "untitled"
  const displayTitle = cached?.displayTitle ?? formatTitleLabel(resolvedTitle, titles)
  const preferred = cached?.preferredSettings ?? null
  const hasPreferredSummary =
    preferred !== null && (preferred.model !== undefined || preferred.maxCheckpointWindowSize !== undefined)

  const handleRevokeGrant = (position: number) => {
    setRevokingPosition(position)
    setError(null)
    void client
      .revokeGrant(sessionId, resolvedTitle, position)
      .then(() => client.refreshTitleView(sessionId, resolvedTitle))
      .catch(() => {
        setError("Grant could not be revoked.")
      })
      .finally(() => {
        setRevokingPosition((current) => (current === position ? null : current))
      })
  }

  const handleResetGrants = () => {
    setConfirmReset(false)
    setError(null)
    void client
      .clearGrants(sessionId, resolvedTitle)
      .then(() => client.refreshTitleView(sessionId, resolvedTitle))
      .catch(() => {
        setError("Grants could not be cleared.")
      })
  }

  return (
    <div data-slot="title-tab" className="flex flex-col gap-4">
      {pendingCount > 0 && (
        <section className="flex flex-col gap-2">
          <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-warning">
            <ShieldAlertIcon className="size-3.5" />
            Pending requests ({pendingCount})
          </h4>
          <Permissions />
        </section>
      )}

      {error !== null && cached === null ? (
        <p className="text-destructive text-xs">{error}</p>
      ) : cached === null ? (
        <div data-slot="title-loading" aria-busy="true" className="min-h-4">
          {showLoading && <p className="text-muted-foreground text-xs">Loading title…</p>}
        </div>
      ) : (
        <>
          {error !== null && <p className="text-destructive text-xs">{error}</p>}

          <section className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-sm font-semibold text-foreground">{displayTitle}</h4>
              {resolvedTitle !== displayTitle && (
                <Badge variant="secondary" className="font-mono text-[10px]">
                  {resolvedTitle}
                </Badge>
              )}
            </div>
            {cached.description !== null && cached.description.trim() !== "" && (
              <p className="text-muted-foreground text-xs leading-relaxed">{cached.description}</p>
            )}
          </section>

          {hasPreferredSummary && (
            <section data-slot="title-preferred-settings" className="flex flex-col gap-2">
              <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <SlidersHorizontalIcon className="size-3.5" />
                Preferred settings
              </h4>
              <div className="bg-card divide-y divide-border/60 rounded-lg border border-border/70 px-2.5 text-xs">
                {preferred.model !== undefined && (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <span className="text-muted-foreground">Model</span>
                    <span className="truncate font-mono text-[11px] text-foreground">{preferred.model.id}</span>
                  </div>
                )}
                {preferred.model?.reasoningEffort !== undefined && (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <span className="text-muted-foreground">Reasoning effort</span>
                    <span className="font-mono text-[11px] text-foreground">{preferred.model.reasoningEffort}</span>
                  </div>
                )}
                {preferred.model?.temperature !== undefined && (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <span className="text-muted-foreground">Temperature</span>
                    <span className="font-mono text-[11px] text-foreground">{preferred.model.temperature}</span>
                  </div>
                )}
                {preferred.maxCheckpointWindowSize !== undefined && (
                  <div className="flex items-center justify-between gap-2 py-2">
                    <span className="text-muted-foreground">Max window</span>
                    <span className="font-mono text-[11px] text-foreground tabular-nums">
                      {preferred.maxCheckpointWindowSize.toLocaleString()}
                    </span>
                  </div>
                )}
              </div>
            </section>
          )}

          <section data-slot="title-instructions" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Instructions
              </h4>
              <Badge
                variant={cached.instructions.source === "refused" ? "destructive" : "secondary"}
                className="text-[10px]"
              >
                {INSTRUCTION_SOURCE_LABEL[cached.instructions.source]}
              </Badge>
            </div>
            {cached.instructions.source === "none" ? (
              <p className="text-muted-foreground text-xs">No instructions configured for this title.</p>
            ) : cached.instructions.source === "refused" ? (
              <p className="text-destructive text-xs">
                Instructions file could not be loaded: {cached.instructions.reason}
              </p>
            ) : (
              <div
                data-slot="title-instructions-body"
                className="bg-card scrollbar-compact max-h-64 overflow-auto rounded-lg border border-border/70 p-2.5"
              >
                <MarkdownText text={cached.instructions.text} compact className="text-foreground" />
              </div>
            )}
          </section>

          <section data-slot="title-permissions" className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Permissions
              </h4>
              {hasGrants && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="text-muted-foreground hover:text-destructive h-6 gap-1 px-2 text-[11px]"
                  onClick={() => setConfirmReset(true)}
                >
                  <RotateCcwIcon className="size-3" />
                  Reset grants
                </Button>
              )}
            </div>

            {grants.length > 0 && (
              <div data-slot="title-grants" className="flex flex-col gap-1.5">
                <span className="text-muted-foreground text-[11px] font-medium">Session grants</span>
                <ul className="flex flex-col gap-1.5">
                  {grants.map((grant) => (
                    <li
                      key={`${grant.position}:${grant.permission}:${grant.pattern}`}
                      className="bg-card flex items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-2 text-xs"
                    >
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate font-mono text-[11px] font-medium text-foreground">
                          {grant.permission}
                        </span>
                        <span
                          className="truncate font-mono text-[11px] text-muted-foreground"
                          title={grant.pattern}
                        >
                          {grant.pattern}
                        </span>
                      </div>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Revoke grant ${grant.permission} ${grant.pattern}`}
                        disabled={revokingPosition === grant.position}
                        className="text-muted-foreground hover:text-destructive shrink-0"
                        onClick={() => handleRevokeGrant(grant.position)}
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <ul className="flex flex-col gap-1.5">
              {rules.map((rule, index) => (
                <li
                  key={`${rule.permission}:${rule.pattern}:${index}`}
                  className="bg-card flex items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-2 text-xs"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate font-mono text-[11px] font-medium text-foreground">
                      {rule.permission}
                    </span>
                    <span
                      className="truncate font-mono text-[11px] text-muted-foreground"
                      title={rule.pattern}
                    >
                      {rule.pattern}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {rule.granted && (
                      <span
                        className="text-muted-foreground text-[10px]"
                        title="Updated by a session grant"
                      >
                        granted
                      </span>
                    )}
                    <Badge
                      variant="outline"
                      className={cn("h-5 px-1.5 font-mono text-[10px] uppercase", ACTION_BADGE_STYLE[rule.action])}
                    >
                      {rule.action}
                    </Badge>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}

      <AlertDialog open={confirmReset} onOpenChange={setConfirmReset}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset permission grants?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes every session “Always allow” grant for “{displayTitle}” and restores the
              base permission rules.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleResetGrants}>Reset grants</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

const SESSION_BLOCK_DISPLAY_LABEL: Readonly<Record<SessionBlockKind, string>> = {
  "system-message": "System",
  "developer-message": "Developer",
  "user-message": "User",
  "agent-thought": "Thought",
  "agent-tool": "Tool",
  "agent-message": "Agent",
}

const DisplayModeSegmentedControl = ({
  value,
  ariaLabel,
  onChange,
}: {
  readonly value: SessionBlockDisplayMode | null
  readonly ariaLabel: string
  readonly onChange: (nextMode: SessionBlockDisplayMode) => void
}) => (
  <Tabs
    className="shrink-0"
    value={value}
    onValueChange={(next) => {
      if (next === "show" || next === "collapse" || next === "hide") {
        onChange(next)
      }
    }}
  >
    <TabsList aria-label={ariaLabel} className="h-7 p-[2px]">
      <TabsTrigger value="show" className="px-2 text-[11px]">
        Show
      </TabsTrigger>
      <TabsTrigger value="collapse" className="px-2 text-[11px]">
        Collapse
      </TabsTrigger>
      <TabsTrigger value="hide" className="px-2 text-[11px]">
        Hide
      </TabsTrigger>
    </TabsList>
  </Tabs>
)

const SessionDisplayTab = ({
  preferences,
  onChange,
}: {
  readonly preferences: SessionDisplayPreferences
  readonly onChange?: ((next: SessionDisplayPreferences) => void) | undefined
}) => {
  const activeRules = countActiveSessionDisplayRules(preferences)
  const developerSummaryMode = resolveDeveloperSummaryDisplayMode(preferences)

  const handleBlockModeChange = (kind: NonDeveloperSessionBlockKind, nextMode: SessionBlockDisplayMode) => {
    if (onChange === undefined || preferences.blocks[kind] === nextMode) return
    onChange({
      ...preferences,
      blocks: {
        ...preferences.blocks,
        [kind]: nextMode,
      },
    })
  }

  const handleAllDeveloperModeChange = (nextMode: SessionBlockDisplayMode) => {
    if (onChange === undefined || developerSummaryMode === nextMode) return
    onChange({
      ...preferences,
      developerComponents: {
        seed: nextMode,
        notification: nextMode,
        state: nextMode,
      },
    })
  }

  const handleDeveloperComponentModeChange = (
    componentKind: DeveloperComponentKind,
    nextMode: SessionBlockDisplayMode,
  ) => {
    if (onChange === undefined || preferences.developerComponents[componentKind] === nextMode) return
    onChange({
      ...preferences,
      developerComponents: {
        ...preferences.developerComponents,
        [componentKind]: nextMode,
      },
    })
  }

  return (
    <div data-slot="session-display-tab" className="flex flex-col gap-4">
      <section data-slot="session-display-blocks" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Blocks
          </h4>
          {activeRules > 0 && onChange !== undefined && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="text-muted-foreground hover:text-foreground h-6 gap-1 px-2 text-[11px]"
              onClick={() => onChange(DEFAULT_SESSION_DISPLAY_PREFERENCES)}
            >
              <RotateCcwIcon className="size-3" />
              Reset
            </Button>
          )}
        </div>
        <p className="text-muted-foreground text-xs leading-relaxed">
          Choose whether each block type opens expanded, starts collapsed, or is hidden in Session view.
        </p>
        <div className="bg-card divide-y divide-border/60 rounded-lg border border-border/70">
          {SESSION_BLOCK_KINDS.map((kind) => {
            const label = SESSION_BLOCK_DISPLAY_LABEL[kind]
            if (kind === "developer-message") {
              return (
                <div
                  key={kind}
                  data-slot="session-display-block-row"
                  data-block-kind={kind}
                  data-mixed={developerSummaryMode === null ? "true" : undefined}
                  className="flex flex-col"
                >
                  <div className="flex items-center justify-between gap-2 px-2.5 py-2">
                    <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
                      <BlockKindIcon kind={kind} />
                      <span className="truncate">{label}</span>
                    </span>
                    <DisplayModeSegmentedControl
                      value={developerSummaryMode}
                      ariaLabel={`${label} block display`}
                      onChange={handleAllDeveloperModeChange}
                    />
                  </div>
                  <div className="px-2.5 pb-2">
                    <div className="ml-[7px] flex flex-col gap-1.5 border-l border-border/60 pl-3.5">
                      {DEVELOPER_COMPONENT_KINDS.map((componentKind) => {
                        const componentLabel = DEVELOPER_COMPONENT_LABEL[componentKind]
                        return (
                          <div
                            key={componentKind}
                            data-slot="session-display-developer-row"
                            data-developer-type={componentKind}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="truncate text-xs text-muted-foreground">
                              {componentLabel}
                            </span>
                            <DisplayModeSegmentedControl
                              value={preferences.developerComponents[componentKind]}
                              ariaLabel={`Developer ${componentLabel} display`}
                              onChange={(nextMode) =>
                                handleDeveloperComponentModeChange(componentKind, nextMode)
                              }
                            />
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>
              )
            }
            const mode = preferences.blocks[kind]
            return (
              <div
                key={kind}
                data-slot="session-display-block-row"
                data-block-kind={kind}
                className="flex items-center justify-between gap-2 px-2.5 py-2"
              >
                <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
                  <BlockKindIcon kind={kind} />
                  <span className="truncate">{label}</span>
                </span>
                <DisplayModeSegmentedControl
                  value={mode}
                  ariaLabel={`${label} block display`}
                  onChange={(nextMode) => handleBlockModeChange(kind, nextMode)}
                />
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}

/** Scrollable body for the Secondary Window inspector tabs. */
export const SessionInspectorBody = ({
  sessionId,
  mode,
  tab,
  projection,
  selectedTitle,
  semanticEntries,
  providerUsage,
  displayPreferences = DEFAULT_SESSION_DISPLAY_PREFERENCES,
  onDisplayPreferencesChange,
  activeArtifact = null,
  sessionArtifacts = [],
  artifactZoomMode = "fit",
  artifactReloadSeq = 0,
  onReloadArtifact,
  onArtifactFitScaleChange,
  onArtifactMetaChange,
  onSelectArtifact,
  onUnlinkArtifact,
  onDeleteArtifact,
}: {
  readonly sessionId: string
  readonly mode: "chat" | "session"
  readonly tab: InspectorTab
  readonly projection: SessionProjection | undefined
  readonly selectedTitle?: string | undefined
  readonly semanticEntries: ReadonlyArray<SemanticPageEntry>
  readonly providerUsage?: SessionProviderUsage | undefined
  readonly displayPreferences?: SessionDisplayPreferences | undefined
  readonly onDisplayPreferencesChange?: ((next: SessionDisplayPreferences) => void) | undefined
  readonly activeArtifact?: ArtifactItem | null
  readonly sessionArtifacts?: ReadonlyArray<ArtifactItem>
  readonly artifactZoomMode?: PdfZoomMode
  readonly artifactReloadSeq?: number
  readonly onReloadArtifact?: (() => void) | undefined
  readonly onArtifactFitScaleChange?: ((scale: number) => void) | undefined
  readonly onArtifactMetaChange?: ((meta: ArtifactPdfMeta) => void) | undefined
  readonly onSelectArtifact?: ((artifact: ArtifactItem) => void) | undefined
  readonly onUnlinkArtifact?: ((artifactId: string) => void) | undefined
  readonly onDeleteArtifact?: ((artifactId: string) => void) | undefined
}) => {
  const effectiveTab: InspectorTab = mode === "chat" && (tab === "insights" || tab === "display") ? "title" : tab
  const pendingPermissions = projection?.permissions.length ?? 0

  if (effectiveTab === "artifacts") {
    return (
      <ArtifactsTab
        sessionId={sessionId}
        activeArtifact={activeArtifact}
        sessionArtifacts={sessionArtifacts}
        zoomMode={artifactZoomMode}
        reloadSeq={artifactReloadSeq}
        onReloadArtifact={onReloadArtifact}
        onFitScaleChange={onArtifactFitScaleChange}
        onMetaChange={onArtifactMetaChange}
        onSelectArtifact={onSelectArtifact ?? (() => {})}
        onUnlinkArtifact={onUnlinkArtifact}
        onDeleteArtifact={onDeleteArtifact}
      />
    )
  }
  if (effectiveTab === "insights" && mode === "session") {
    return <SessionInsightsPanel entries={semanticEntries} providerUsage={providerUsage} />
  }
  if (effectiveTab === "display" && mode === "session") {
    return <SessionDisplayTab preferences={displayPreferences} onChange={onDisplayPreferencesChange} />
  }
  if (effectiveTab === "title") {
    return (
      <TitleTab
        sessionId={sessionId}
        title={selectedTitle ?? projection?.title}
        pendingCount={pendingPermissions}
      />
    )
  }
  return <TimelinesTab sessionId={sessionId} />
}
