import { useEffect, useState } from "react"
import {
  FileTextIcon,
  LayersIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react"
import type {
  ResolvedPermissionRule,
  SemanticPageEntry,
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
import type { SessionProjection } from "@/session/projection.ts"
import { Permissions } from "./blocks.tsx"
import { SessionInsightsPanel } from "./Header.tsx"
import { formatAgentLabel } from "./types.ts"

export type InspectorTab = "insights" | "timelines" | "permissions"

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
}: {
  readonly mode: "chat" | "session"
  readonly tab: InspectorTab
  readonly onTabChange: (next: InspectorTab) => void
  readonly pendingPermissions: number
}) => {
  const tabs: ReadonlyArray<{ readonly value: InspectorTab; readonly label: string }> =
    mode === "session"
      ? [
          { value: "insights", label: "Insights" },
          { value: "timelines", label: "Timelines" },
          { value: "permissions", label: "Permissions" },
        ]
      : [
          { value: "timelines", label: "Timelines" },
          { value: "permissions", label: "Permissions" },
        ]

  return (
    <div
      role="tablist"
      aria-label="Session inspector"
      data-slot="secondary-window-tabs"
      className="flex min-w-0 items-center gap-1"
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
              "focus-visible:ring-ring/50 inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none transition-colors focus-visible:ring-2 sm:px-2.5",
              selected
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <span>{item.label}</span>
            {item.value === "permissions" && pendingPermissions > 0 && (
              <Badge variant="destructive" className="h-4 min-w-4 px-1 text-[10px]">
                {pendingPermissions}
              </Badge>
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

const PermissionsTab = ({
  sessionId,
  agentTitle,
  pendingCount,
}: {
  readonly sessionId: string
  readonly agentTitle?: string | undefined
  readonly pendingCount: number
}) => {
  const client = useClient()
  const status = useClientState((state) => state.status)
  const cached = useClientState((state) => state.permissions[sessionId] ?? null)
  const [error, setError] = useState<string | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)
  const showLoading = useDelayedPending(cached === null && error === null)

  useEffect(() => {
    setError(null)
    if (status !== "connected") return
    if (cached !== null && (agentTitle === undefined || cached.agentTitle === agentTitle)) return
    let cancelled = false
    void client
      .refreshPermissions(sessionId, agentTitle)
      .catch(() => {
        if (cancelled) return
        setError("Permissions could not be loaded.")
      })
    return () => {
      cancelled = true
    }
  }, [agentTitle, cached, client, sessionId, status])

  const rules = cached?.rules ?? []
  const hasGrants = cached?.hasGrants ?? false
  const resolvedTitle = cached?.agentTitle ?? agentTitle ?? "untitled"

  const handleResetGrants = () => {
    setConfirmReset(false)
    setError(null)
    void client
      .clearGrants(sessionId, resolvedTitle)
      .then(() => client.refreshPermissions(sessionId, resolvedTitle))
      .catch(() => {
        setError("Grants could not be cleared.")
      })
  }

  return (
    <div data-slot="permissions-tab" className="flex flex-col gap-4">
      {pendingCount > 0 && (
        <section className="flex flex-col gap-2">
          <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-warning">
            <ShieldAlertIcon className="size-3.5" />
            Pending requests ({pendingCount})
          </h4>
          <Permissions />
        </section>
      )}

      <section className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            <ShieldCheckIcon className="size-3.5" />
            Effective permissions · {formatAgentLabel(resolvedTitle)}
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

        {error !== null && cached === null ? (
          <p className="text-destructive text-xs">{error}</p>
        ) : cached === null ? (
          <div data-slot="permissions-loading" aria-busy="true" className="min-h-4">
            {showLoading && <p className="text-muted-foreground text-xs">Loading permissions…</p>}
          </div>
        ) : (
          <>
            {error !== null && <p className="text-destructive text-xs">{error}</p>}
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
          </>
        )}
      </section>

      <AlertDialog open={confirmReset} onOpenChange={setConfirmReset}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset permission grants?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes every session “Always allow” grant for “{formatAgentLabel(resolvedTitle)}” and restores the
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

/** Scrollable body for the Secondary Window inspector tabs. */
export const SessionInspectorBody = ({
  sessionId,
  mode,
  tab,
  projection,
  semanticEntries,
}: {
  readonly sessionId: string
  readonly mode: "chat" | "session"
  readonly tab: InspectorTab
  readonly projection: SessionProjection | undefined
  readonly semanticEntries: ReadonlyArray<SemanticPageEntry>
}) => {
  const effectiveTab: InspectorTab = mode === "chat" && tab === "insights" ? "timelines" : tab
  const pendingPermissions = projection?.permissions.length ?? 0

  if (effectiveTab === "insights" && mode === "session") {
    return <SessionInsightsPanel entries={semanticEntries} />
  }
  if (effectiveTab === "permissions") {
    return (
      <PermissionsTab
        sessionId={sessionId}
        agentTitle={projection?.agentTitle}
        pendingCount={pendingPermissions}
      />
    )
  }
  return <TimelinesTab sessionId={sessionId} />
}
