import { useEffect, useRef, useState } from "react"
import {
  AlertTriangleIcon,
  BellIcon,
  InfoIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react"
import { cn } from "cn"
import { Badge } from "@/components/ui/badge.tsx"
import { Button } from "@/components/ui/button.tsx"

export type NotificationEntry = {
  readonly id: string
  readonly kind: "notice"
  readonly tone: "info" | "warning" | "destructive"
  readonly timestamp: number
  readonly sessionId?: string
  readonly sessionTitle?: string
  readonly isOtherSession?: boolean
  readonly message: string
  readonly detail?: string
  readonly badge?: string
  readonly actionLabel?: string
  readonly onAction?: () => void
  readonly secondaryActionLabel?: string
  readonly onSecondaryAction?: () => void
  readonly onDismiss?: () => void
}

const NotificationEntryRow = ({
  entry,
  onActionComplete,
  onDismissEntry,
  inBar = false,
  totalCount = 1,
  bellToneClass,
}: {
  readonly entry: NotificationEntry
  readonly onActionComplete?: () => void
  readonly onDismissEntry?: ((entry: NotificationEntry) => void) | undefined
  readonly inBar?: boolean
  readonly totalCount?: number
  readonly bellToneClass?: string
}) => {
  const ToneIcon =
    entry.tone === "destructive"
      ? XCircleIcon
      : entry.tone === "warning"
        ? AlertTriangleIcon
        : InfoIcon
  const toneClass =
    entry.tone === "destructive"
      ? "text-destructive"
      : entry.tone === "warning"
        ? "text-warning"
        : "text-muted-foreground"
  const handleDismiss =
    entry.onDismiss !== undefined
      ? entry.onDismiss
      : onDismissEntry !== undefined
        ? () => onDismissEntry(entry)
        : undefined

  return (
    <div
      data-slot="notification-entry"
      data-kind="notice"
      data-tone={entry.tone}
      className={cn(
        "flex min-h-9 min-w-0 flex-1 items-center gap-2 py-1.5 ps-3 pe-3 text-xs",
        !inBar && entry.tone === "destructive" && "bg-destructive/5",
      )}
    >
      <ToneIcon className={cn("size-3.5 shrink-0", toneClass)} />
      {entry.isOtherSession && entry.sessionTitle !== undefined && (
        <Badge variant="outline" className="max-w-28 shrink-0 truncate text-[10px] font-normal">
          {entry.sessionTitle}
        </Badge>
      )}
      {entry.badge !== undefined && (
        <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">
          {entry.badge}
        </Badge>
      )}
      <span
        className={cn("min-w-0 flex-1 truncate", entry.tone === "destructive" ? "text-destructive font-medium" : "text-foreground")}
        title={entry.detail ? `${entry.message} — ${entry.detail}` : entry.message}
      >
        {entry.message}
        {entry.detail !== undefined && entry.detail !== "" && (
          <span className="text-muted-foreground font-normal"> · {entry.detail}</span>
        )}
      </span>

      <div className="ml-auto flex shrink-0 items-center gap-1">
        {entry.secondaryActionLabel !== undefined && entry.onSecondaryAction !== undefined && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-6 px-2 text-[11px]"
            onClick={(event) => {
              event.stopPropagation()
              entry.onSecondaryAction?.()
              onActionComplete?.()
            }}
          >
            {entry.secondaryActionLabel}
          </Button>
        )}

        <div
          data-slot="notification-primary-action-slot"
          className="flex w-28 shrink-0 items-center justify-center"
        >
          {entry.actionLabel !== undefined && entry.onAction !== undefined && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-6 w-full px-2 text-[11px]"
              onClick={(event) => {
                event.stopPropagation()
                entry.onAction?.()
                onActionComplete?.()
              }}
            >
              {entry.actionLabel}
            </Button>
          )}
        </div>

        <div
          data-slot="notification-trailing-slot"
          className="flex w-12 shrink-0 items-center justify-between gap-1"
        >
          {handleDismiss !== undefined ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Dismiss notification"
              className={cn(
                "size-6 shrink-0",
                entry.tone === "destructive"
                  ? "text-destructive/70 hover:bg-destructive/15 hover:text-destructive"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={(event) => {
                event.stopPropagation()
                handleDismiss()
              }}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : (
            <span className="size-6 shrink-0" aria-hidden="true" />
          )}

          {inBar ? (
            <span
              data-slot="notification-bar-indicator"
              aria-hidden="true"
              className="relative flex size-5 shrink-0 items-center justify-center select-none"
            >
              <BellIcon className={cn("size-3.5 shrink-0", bellToneClass)} />
              {totalCount > 1 && (
                <span
                  className={cn(
                    "bg-background absolute -end-1 -top-1 flex min-w-3.5 items-center justify-center rounded-full px-0.5 text-[9px] leading-3 font-semibold tabular-nums",
                    bellToneClass,
                  )}
                >
                  {totalCount}
                </span>
              )}
            </span>
          ) : (
            <span className="size-5 shrink-0" aria-hidden="true" />
          )}
        </div>
      </div>
    </div>
  )
}

/** Expandable workspace notification bar aligned with the primary header's view switcher column. */
export const NotificationBar = ({
  entries,
  defaultExpanded = false,
  onDismissEntry,
  className,
}: {
  readonly entries: ReadonlyArray<NotificationEntry>
  readonly defaultExpanded?: boolean
  readonly onDismissEntry?: ((entry: NotificationEntry) => void) | undefined
  readonly className?: string
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const containerRef = useRef<HTMLDivElement>(null)
  const latest = entries[0]

  useEffect(() => {
    if (!expanded) return
    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current !== null && !containerRef.current.contains(event.target as Node)) {
        setExpanded(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation()
        setExpanded(false)
      }
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [expanded])

  const handleBarClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    if (target?.closest("button, a, [role='button']")) return
    setExpanded((open) => !open)
  }

  const hasDestructive = entries.some((entry) => entry.tone === "destructive")
  const hasWarning = entries.some((entry) => entry.tone === "warning")
  const hasAlert = entries.length > 0
  const bellToneClass = hasDestructive
    ? "text-destructive"
    : hasWarning
      ? "text-warning"
      : hasAlert
        ? "text-brand"
        : "text-muted-foreground"
  const collapsedDestructive = !expanded && latest?.tone === "destructive"

  return (
    <div
      ref={containerRef}
      data-slot="notification-bar"
      data-expanded={expanded ? "true" : "false"}
      className={cn(
        "relative flex h-9 shrink-0 cursor-pointer items-stretch border-b text-xs transition-colors",
        expanded
          ? "bg-accent/40"
          : collapsedDestructive
            ? "bg-destructive/5 hover:bg-destructive/10"
            : "bg-muted/30 hover:bg-accent/45",
        className,
      )}
      onClick={handleBarClick}
    >
      {expanded ? (
        <div className={cn("flex min-w-0 flex-1 items-center gap-2 px-3", bellToneClass)}>
          <BellIcon className="size-3.5 shrink-0" />
          <span className="font-medium">Notifications</span>
          <span className="tabular-nums">({entries.length})</span>
        </div>
      ) : latest !== undefined ? (
        <NotificationEntryRow
          entry={latest}
          inBar
          totalCount={entries.length}
          bellToneClass={bellToneClass}
          onDismissEntry={onDismissEntry}
        />
      ) : (
        <span className="text-muted-foreground flex flex-1 items-center px-3">No notifications</span>
      )}

      {expanded && (
        <div
          role="region"
          aria-label="Notifications"
          data-slot="notification-bar-list"
          className="bg-popover text-popover-foreground scrollbar-compact absolute inset-x-0 top-full z-30 max-h-[185px] cursor-default overflow-y-auto border-b shadow-md divide-y divide-border/60"
        >
          {entries.map((entry) => (
            <div key={entry.id} className="hover:bg-accent/35 flex min-h-9 items-stretch transition-colors">
              <NotificationEntryRow
                entry={entry}
                onDismissEntry={onDismissEntry}
                onActionComplete={() => setExpanded(false)}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
