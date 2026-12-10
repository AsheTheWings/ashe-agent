import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react"
import {
  AlertTriangleIcon,
  BrainIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  Code2Icon,
  EyeIcon,
  EyeOffIcon,
  FileIcon,
  GitForkIcon,
  Loader2Icon,
  TerminalIcon,
  UserIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react"
import { estimateStructured, estimateText, type EntryBodyReference, type SemanticEntry, type SemanticPageEntry } from "@ashe-agent/protocol"
import { cn } from "cn"
import { useClient, useClientState } from "@/app/client-context.tsx"
import { Button } from "@/components/ui/button.tsx"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import { useTailWindow } from "@/hooks/use-session-scroll.ts"
import { buildSessionEntries, formatDeveloperMessageText, type SessionViewEntry } from "@/session/live-views.ts"
import { sessionPath } from "@ashe-agent/web-shared/routes"
import type { ArtifactItem } from "./ArtifactsPanel.tsx"
import { BlockBoundary, RetainedMedia, RetainedMediaCollection, type RetainedMediaItem } from "./blocks.tsx"
import {
  FormattedPayload,
  resolveScrollPaneHeight,
  TOOL_PANE_BASE_HEIGHT,
} from "./json-view.tsx"
import { MarkdownText, PlainText, prepareSessionMarkdown, type EmbeddedMarkdownImage } from "./markdown.tsx"
import { formatTokens, formatTokensTooltip, hasVisibleSemanticContent } from "./stats.ts"
import { hasSpecializedToolRenderer, SpecializedToolView } from "./tool-renderers.tsx"
import {
  DEFAULT_SESSION_DISPLAY_PREFERENCES,
  DEVELOPER_COMPONENT_LABEL,
  decodeBase64,
  developerEntryComponentKind,
  formatTitleLabel,
  formatBytes,
  formatHumanDateTime,
  formatPrimaryClickModifier,
  isPrimaryModifierClick,
  isPrimaryModifierKey,
  resolveSessionBlockDisplayMode,
  type SessionDisplayPreferences,
} from "./types.ts"

type SemanticToolEntry = Extract<SemanticEntry, { kind: "agent-tool" }>

/** Estimates tokens for one Session block header indicator. */
const estimateEntryTokens = (item: SemanticPageEntry): number => {
  if (item.body !== null) return Math.ceil(item.body.byteLength / 4)
  const { entry } = item
  switch (entry.kind) {
    case "system-message":
      return estimateText(entry.content.text)
    case "developer-message":
      return estimateText(formatDeveloperMessageText(entry.components))
    case "user-message":
      return entry.parts.reduce((sum, part) => sum + (part.kind === "text" ? estimateText(part.text) : 1_500), 0)
    case "agent-message":
      return entry.parts.reduce((sum, part) => sum + (part.kind === "text" ? estimateText(part.text) : 1_500), 0)
    case "agent-thought":
      return estimateText(entry.text)
    case "agent-tool": {
      const argTokens = estimateStructured(entry.tool.arguments.value)
      const resultTokens =
        entry.tool.result?.content.reduce(
          (sum, part) => sum + (part.kind === "text" ? estimateText(part.text) : 1_500),
          0,
        ) ?? 0
      return argTokens + resultTokens
    }
  }
}

const MAX_HYDRATED_CACHE = 120
const hydratedBodyCache = new Map<string, SemanticEntry>()

const rememberHydratedBody = (key: string, entry: SemanticEntry) => {
  if (hydratedBodyCache.has(key)) hydratedBodyCache.delete(key)
  hydratedBodyCache.set(key, entry)
  if (hydratedBodyCache.size > MAX_HYDRATED_CACHE) {
    const oldest = hydratedBodyCache.keys().next().value
    if (oldest !== undefined) hydratedBodyCache.delete(oldest)
  }
}

export type PendingBodySpec = {
  readonly entryId: string
  readonly body: EntryBodyReference
}

const readCachedBodies = (
  sessionId: string | null,
  specs: ReadonlyArray<PendingBodySpec>,
): Map<string, SemanticEntry> => {
  const cached = new Map<string, SemanticEntry>()
  if (sessionId === null) return cached
  for (const spec of specs) {
    const entry = hydratedBodyCache.get(`${sessionId}:${spec.entryId}:${spec.body.contentId}`)
    if (entry !== undefined) cached.set(spec.entryId, entry)
  }
  return cached
}

/** Auto-hydrates one or more page-omitted semantic bodies as their block approaches the viewport. */
export const useAutoHydrateSemanticBodies = (
  sessionId: string | null,
  specs: ReadonlyArray<PendingBodySpec>,
  enabled = true,
) => {
  const client = useClient()
  const specsKey =
    sessionId === null || specs.length === 0
      ? ""
      : specs.map((spec) => `${sessionId}:${spec.entryId}:${spec.body.contentId}`).join("|")
  const [hydratedById, setHydratedById] = useState<ReadonlyMap<string, SemanticEntry>>(() =>
    readCachedBodies(sessionId, specs),
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const hostRef = useRef<HTMLElement | null>(null)
  const specsRef = useRef(specs)
  specsRef.current = specs

  useEffect(() => {
    setHydratedById(readCachedBodies(sessionId, specsRef.current))
    setError(null)
  }, [sessionId, specsKey])

  const retry = useCallback(() => {
    setError(null)
    setAttempt((count) => count + 1)
  }, [])

  useEffect(() => {
    if (!enabled || sessionId === null || specsKey === "") return
    const currentSpecs = specsRef.current
    const cachedNow = readCachedBodies(sessionId, currentSpecs)
    const missing = currentSpecs.filter((spec) => !cachedNow.has(spec.entryId))
    if (missing.length === 0) {
      setHydratedById((prev) => {
        let changed = cachedNow.size !== prev.size
        if (!changed) {
          for (const [id, entry] of cachedNow) {
            if (prev.get(id) !== entry) {
              changed = true
              break
            }
          }
        }
        return changed ? cachedNow : prev
      })
      setError(null)
      return
    }

    let cancelled = false
    let started = false

    const startFetch = () => {
      if (started || cancelled) return
      started = true
      setLoading(true)
      setError(null)
      void Promise.allSettled(
        missing.map((spec) =>
          client.semanticBody(sessionId, spec.entryId, spec.body.contentId).then((full) => {
            rememberHydratedBody(`${sessionId}:${spec.entryId}:${spec.body.contentId}`, full)
            return [spec.entryId, full] as const
          }),
        ),
      )
        .then((outcomes) => {
          if (cancelled) return
          setHydratedById((prev) => {
            const next = new Map<string, SemanticEntry>()
            for (const spec of currentSpecs) {
              const fromCache = hydratedBodyCache.get(`${sessionId}:${spec.entryId}:${spec.body.contentId}`)
              const resolved = fromCache ?? prev.get(spec.entryId)
              if (resolved !== undefined) next.set(spec.entryId, resolved)
            }
            for (const outcome of outcomes) {
              if (outcome.status === "fulfilled") {
                const [id, full] = outcome.value
                next.set(id, full)
              }
            }
            return next
          })
          if (outcomes.some((outcome) => outcome.status === "rejected")) {
            setError("Could not load full content.")
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }

    const node = hostRef.current
    if (node === null || typeof IntersectionObserver === "undefined") {
      startFetch()
      return () => {
        cancelled = true
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((candidate) => candidate.isIntersecting)) {
          observer.disconnect()
          startFetch()
        }
      },
      { rootMargin: "600px 0px" },
    )
    observer.observe(node)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [attempt, client, enabled, sessionId, specsKey])

  return { hostRef, hydratedById, loading, error, retry }
}

/** Auto-hydrates a page-omitted semantic body as its block approaches the viewport. */
export const useAutoHydrateSemanticBody = (
  sessionId: string | null,
  entryId: string | undefined,
  body: EntryBodyReference | null,
) => {
  const specs = useMemo<ReadonlyArray<PendingBodySpec>>(
    () => (entryId !== undefined && body !== null ? [{ entryId, body }] : []),
    [body, entryId],
  )
  const { hostRef, hydratedById, loading, error, retry } = useAutoHydrateSemanticBodies(sessionId, specs)
  const hydrated = entryId !== undefined ? (hydratedById.get(entryId) ?? null) : null
  return { hostRef, hydrated, loading, error, retry }
}

export const SEMANTIC_BLOCK_LABEL: Readonly<Record<SemanticEntry["kind"], string>> = {
  "system-message": "SYSTEM-MESSAGE",
  "developer-message": "DEVELOPER-MESSAGE",
  "user-message": "USER-MESSAGE",
  "agent-message": "AGENT-MESSAGE",
  "agent-thought": "AGENT-THOUGHT",
  "agent-tool": "AGENT-TOOL",
}

export const ToolOutcomeBadge = ({ outcome }: { readonly outcome: SemanticToolEntry["tool"]["outcome"] }) => {
  if (outcome === "success") {
    return (
      <span className="text-positive inline-flex items-center gap-1 text-[11px] font-medium">
        <CheckCircle2Icon className="size-3 shrink-0" />
        success
      </span>
    )
  }
  if (outcome === "canceled" || outcome === "interrupted") {
    return (
      <span className="text-warning inline-flex items-center gap-1 text-[11px] font-medium">
        <AlertTriangleIcon className="size-3 shrink-0" />
        {outcome}
      </span>
    )
  }
  if (outcome === "failed" || outcome === "declined") {
    return (
      <span className="text-destructive inline-flex items-center gap-1 text-[11px] font-medium">
        <XCircleIcon className="size-3 shrink-0" />
        {outcome}
      </span>
    )
  }
  return (
    <span className="text-muted-foreground inline-flex items-center gap-1 text-[11px] font-medium">
      <Loader2Icon className="size-3 shrink-0 animate-spin" />
      running
    </span>
  )
}

const AgentMeta = ({
  title,
  modelId,
  sessionLink,
  onOpenSession,
}: {
  readonly title: string
  readonly modelId: string | null
  readonly sessionLink?: string
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
}) => (
  <span className="text-muted-foreground/75 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
    {sessionLink !== undefined && (
      <>
        <a
          href={sessionPath(sessionLink)}
          onClick={(event) => {
            if (onOpenSession === undefined || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            onOpenSession(sessionLink)
          }}
          className="text-brand hover:underline font-mono"
        >
          from {sessionLink}
        </a>
        <span aria-hidden="true">·</span>
      </>
    )}
    <span className="truncate">{formatTitleLabel(title)}</span>
    {modelId !== null && (
      <>
        <span aria-hidden="true">·</span>
        <span className="truncate font-mono">{modelId}</span>
      </>
    )}
  </span>
)

const BrandMarkIcon = ({ className }: { readonly className: string }) => (
  <span
    className={cn(
      "inline-flex h-3.5 shrink-0 items-center text-[12px] font-normal leading-none tracking-tight select-none",
      className,
    )}
    style={{ fontFamily: "var(--font-brand)" }}
    aria-hidden="true"
  >
    AA
  </span>
)

export const BlockKindIcon = ({
  kind,
  peerAgent = false,
}: {
  readonly kind: SemanticEntry["kind"]
  readonly peerAgent?: boolean
}) => {
  switch (kind) {
    case "system-message":
      return <TerminalIcon className="text-muted-foreground size-3.5 shrink-0" />
    case "developer-message":
      return <Code2Icon className="text-muted-foreground size-3.5 shrink-0" />
    case "user-message":
      return peerAgent ? (
        <BrandMarkIcon className="text-brand" />
      ) : (
        <UserIcon className="text-brand size-3.5 shrink-0" />
      )
    case "agent-message":
      return <BrandMarkIcon className="text-foreground" />
    case "agent-thought":
      return <BrainIcon className="text-muted-foreground size-3.5 shrink-0" />
    case "agent-tool":
      return <WrenchIcon className="text-muted-foreground size-3.5 shrink-0" />
  }
}

const isExternalAgentEntry = (entry: SemanticEntry): boolean =>
  entry.kind === "user-message" && entry.sender?.kind === "session"

const displayBlockKind = (entry: SemanticEntry): SemanticEntry["kind"] =>
  isExternalAgentEntry(entry) ? "agent-message" : entry.kind

const blockLabelClass = (kind: SemanticEntry["kind"]): string => {
  switch (kind) {
    case "user-message":
      return "text-brand"
    case "agent-message":
      return "text-foreground"
    default:
      return "text-muted-foreground"
  }
}

export const SemanticBlockHeader = ({
  entry,
  subtitle,
  onOpenSession,
  toolViewMode,
  onToggleToolViewMode,
  extraRight,
  collapsible,
  open = true,
  onHeaderClick,
}: {
  readonly entry: SemanticEntry
  readonly subtitle?: string | undefined
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly toolViewMode?: "rendered" | "raw" | undefined
  readonly onToggleToolViewMode?: (() => void) | undefined
  readonly extraRight?: ReactNode
  readonly collapsible?: boolean | undefined
  readonly open?: boolean | undefined
  readonly onHeaderClick?: ((event: React.MouseEvent<HTMLDivElement>) => void) | undefined
}) => {
  const peerSender = entry.kind === "user-message" && entry.sender?.kind === "session" ? entry.sender : null
  const effectiveKind = peerSender !== null ? "agent-message" : entry.kind
  const showAuthor = entry.kind === "agent-message" || entry.kind === "agent-thought" || entry.kind === "agent-tool"

  const kindBadge = (
    <>
      <BlockKindIcon kind={entry.kind} peerAgent={peerSender !== null} />
      <span className={cn("font-mono font-semibold tracking-wide", blockLabelClass(entry.kind))}>
        {SEMANTIC_BLOCK_LABEL[effectiveKind]}
      </span>
    </>
  )

  return (
    <div
      onClick={onHeaderClick}
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]",
        collapsible && "group/block-header cursor-pointer select-none",
      )}
    >
      {collapsible ? (
        <CollapsibleTrigger
          render={
            <button
              type="button"
              data-slot="session-block-toggle"
              aria-label={`${open ? "Collapse" : "Expand"} ${SEMANTIC_BLOCK_LABEL[effectiveKind]}${subtitle !== undefined ? ` (${subtitle})` : ""}`}
              onClick={(event) => event.stopPropagation()}
              className="focus-visible:ring-ring/50 inline-flex items-center gap-1.5 rounded-sm py-0.5 text-start outline-none transition-colors focus-visible:ring-2"
            />
          }
        >
          <ChevronRightIcon
            className={cn(
              "text-muted-foreground/70 group-hover/block-header:text-foreground size-3.5 shrink-0 transition-transform duration-150",
              open && "rotate-90",
            )}
          />
          {kindBadge}
        </CollapsibleTrigger>
      ) : (
        kindBadge
      )}
      {entry.kind === "system-message" && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          <span className="text-muted-foreground/80 font-normal">Harness instructions</span>
        </>
      )}
      {subtitle !== undefined && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          <span className="text-muted-foreground/80 font-normal">{subtitle}</span>
        </>
      )}
      {entry.kind === "agent-tool" && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          <span className="font-mono text-xs font-semibold text-foreground">{entry.tool.name}</span>
          <ToolOutcomeBadge outcome={entry.tool.outcome} />
          {toolViewMode !== undefined && onToggleToolViewMode !== undefined && (
            <>
              <span className="text-muted-foreground/50" aria-hidden="true">·</span>
              <button
                type="button"
                aria-label={`Tool view: ${toolViewMode === "rendered" ? "Rendered" : "Raw"}. Click to switch.`}
                title={toolViewMode === "rendered" ? "Switch to raw input/result" : "Switch to rendered view"}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggleToolViewMode()
                }}
                className="text-muted-foreground hover:text-foreground cursor-pointer font-mono text-[11px] underline decoration-border underline-offset-2 transition-colors hover:decoration-foreground/60"
              >
                {toolViewMode === "rendered" ? "Rendered" : "Raw"}
              </button>
            </>
          )}
        </>
      )}
      {peerSender !== null && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          <AgentMeta
            title={peerSender.title}
            modelId={peerSender.model.id}
            sessionLink={peerSender.sessionId}
            onOpenSession={onOpenSession}
          />
        </>
      )}
      {showAuthor && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          <AgentMeta
            title={entry.authorship.title}
            modelId={entry.authorship.model.id}
          />
        </>
      )}
      {extraRight !== undefined && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          {extraRight}
        </>
      )}
    </div>
  )
}

export const SemanticToolBody = ({
  entry,
  onOpenSession,
  onOpenArtifact,
  plain = false,
  viewMode: controlledViewMode,
}: {
  readonly entry: SemanticToolEntry
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly onOpenArtifact?: ((artifact: ArtifactItem) => void) | undefined
  readonly plain?: boolean
  readonly viewMode?: "rendered" | "raw" | undefined
}) => {
  const client = useClient()
  const sessionId = useClientState((state) => state.activeSessionId)
  const hasSpecialized = !plain && hasSpecializedToolRenderer(entry.tool.name)
  const viewMode = controlledViewMode ?? (hasSpecialized ? "rendered" : "raw")
  const [capture, setCapture] = useState<{ name: string; data: string; offset: number; byteLength: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [inputNeeded, setInputNeeded] = useState(0)
  const [resultNeeded, setResultNeeded] = useState(0)

  const handleInputHeight = useCallback((height: number) => {
    setInputNeeded((prev) => (prev === height ? prev : height))
  }, [])
  const handleResultHeight = useCallback((height: number) => {
    setResultNeeded((prev) => (prev === height ? prev : height))
  }, [])

  const sharedHeight = resolveScrollPaneHeight([inputNeeded, resultNeeded])
  const paneStyle = sharedHeight > TOOL_PANE_BASE_HEIGHT ? { height: sharedHeight } : undefined

  const resultValue: unknown =
    entry.tool.result === null
      ? null
      : entry.tool.result.structured !== null
        ? entry.tool.result.structured.value
        : entry.tool.result.content
            .map((part) => (part.kind === "text" ? part.text : `[${part.name} ${part.content.mediaType}]`))
            .join("\n")

  return (
    <div className="flex flex-col gap-2.5" data-content-id={entry.contentId}>
      {hasSpecialized && viewMode === "rendered" ? (
        <SpecializedToolView entry={entry} onOpenSession={onOpenSession} />
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          <div className="min-w-0">
            <div className="text-muted-foreground mb-1 text-[10px] font-medium uppercase tracking-wider">Input</div>
            <FormattedPayload
              value={entry.tool.arguments.value}
              className="h-52"
              style={paneStyle}
              onNeededHeightChange={handleInputHeight}
            />
          </div>
          <div className="min-w-0">
            <div className="text-muted-foreground mb-1 text-[10px] font-medium uppercase tracking-wider">Result</div>
            <FormattedPayload
              value={resultValue}
              emptyText="No retained result."
              className="h-52"
              style={paneStyle}
              onNeededHeightChange={handleResultHeight}
            />
          </div>
        </div>
      )}

      {(() => {
        const mediaItems: Array<RetainedMediaItem> = []
        for (const part of entry.tool.result?.content ?? []) {
          if (part.kind === "media") {
            mediaItems.push({
              key: part.id,
              content: part.content,
              name: part.name,
              referenceId: entry.id,
            })
          }
        }
        return mediaItems.length > 0 ? (
          <RetainedMediaCollection items={mediaItems} onOpenArtifact={onOpenArtifact} />
        ) : null
      })()}

      {entry.tool.captures.length > 0 && (
        <div className="flex flex-col gap-1.5 text-xs">
          {entry.tool.captures.map((captureRef) => (
            <div key={captureRef.contentId} className="flex flex-wrap items-center gap-2 border-t pt-2">
              <span className="font-mono font-medium">{captureRef.name}</span>
              <span className="text-muted-foreground tabular-nums">
                {captureRef.mediaType} · {formatBytes(captureRef.byteLength)}
                {captureRef.captureLossBytes > 0 ? ` · ${formatBytes(captureRef.captureLossBytes)} lost` : ""}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="ml-auto"
                onClick={() => {
                  if (sessionId === null) return
                  void client
                    .capture(sessionId, entry.id, captureRef.contentId, 0, 65_536)
                    .then((result) =>
                      setCapture({
                        name: result.name,
                        data: decodeBase64(result.data),
                        offset: result.offset,
                        byteLength: result.byteLength,
                      }),
                    )
                    .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : "capture read failed"))
                }}
              >
                <EyeIcon className="size-3" />
                Preview
              </Button>
            </div>
          ))}
          {error !== null && <p className="text-destructive">{error}</p>}
          {capture !== null && <FormattedPayload value={capture.data} className="h-52" fitAlmostFull />}
        </div>
      )}
    </div>
  )
}

export const SemanticEntryContent = ({
  entry,
  onOpenSession,
  onOpenArtifact,
  plain = false,
  toolViewMode,
}: {
  readonly entry: SemanticEntry
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly onOpenArtifact?: ((artifact: ArtifactItem) => void) | undefined
  readonly plain?: boolean
  readonly toolViewMode?: "rendered" | "raw" | undefined
}) => {
  if (entry.kind === "system-message") {
    if (plain) {
      return <PlainText text={entry.content.text} className="text-xs leading-relaxed text-foreground" />
    }
    return <MarkdownText text={prepareSessionMarkdown(entry.content.text)} compact className="text-foreground" />
  }
  if (entry.kind === "developer-message") {
    const raw = formatDeveloperMessageText(entry.components)
    if (plain) {
      return <PlainText text={raw} className="text-xs leading-relaxed text-foreground/85" />
    }
    return <MarkdownText text={prepareSessionMarkdown(raw)} compact className="text-foreground/90" />
  }
  if (entry.kind === "user-message") {
    const isPeerAgent = entry.sender?.kind === "session"
    const segments: Array<
      | { readonly kind: "text"; readonly key: string; readonly text: string }
      | { readonly kind: "media"; readonly key: string; readonly items: Array<RetainedMediaItem> }
    > = []
    for (let index = 0; index < entry.parts.length; index++) {
      const part = entry.parts[index]!
      if (part.kind === "text") {
        segments.push({ kind: "text", key: `text:${index}`, text: part.text })
      } else {
        const mediaItem: RetainedMediaItem = {
          key: `${part.attachmentId}:${index}`,
          content: part.content,
          name: part.name,
          referenceId: part.attachmentId,
        }
        const last = segments.at(-1)
        if (last?.kind === "media") last.items.push(mediaItem)
        else segments.push({ kind: "media", key: `media:${index}`, items: [mediaItem] })
      }
    }
    return (
      <div className="flex flex-col gap-2">
        {segments.map((segment) =>
          segment.kind === "text" ? (
            isPeerAgent ? (
              <MarkdownText key={segment.key} text={segment.text} />
            ) : (
              <PlainText key={segment.key} text={segment.text} className="text-sm leading-6 text-foreground" />
            )
          ) : (
            <RetainedMediaCollection key={segment.key} items={segment.items} showSingleCaption onOpenArtifact={onOpenArtifact} />
          ),
        )}
      </div>
    )
  }
  if (entry.kind === "agent-message") {
    const embeddedImages: Array<EmbeddedMarkdownImage> = []
    const segments: Array<
      | { readonly kind: "text"; readonly key: string; readonly text: string }
      | { readonly kind: "media"; readonly key: string; readonly items: Array<RetainedMediaItem> }
    > = []
    for (let index = 0; index < entry.parts.length; index++) {
      const part = entry.parts[index]!
      if (part.kind === "text") {
        segments.push({ kind: "text", key: `text:${index}`, text: part.text })
      } else if (part.source !== undefined) {
        embeddedImages.push({
          source: part.source,
          name: part.name,
          content: part.content,
          referenceId: part.referenceId ?? entry.id,
          metadata: part.metadata,
        })
      } else {
        const mediaItem: RetainedMediaItem = {
          key: `${part.content.contentId}:${index}`,
          content: part.content,
          name: part.name,
          referenceId: part.referenceId ?? entry.id,
        }
        const last = segments.at(-1)
        if (last?.kind === "media") last.items.push(mediaItem)
        else segments.push({ kind: "media", key: `media:${index}`, items: [mediaItem] })
      }
    }
    const renderEmbedded = (image: EmbeddedMarkdownImage, alt: string) => (
      <RetainedMedia
        entry={{ content: image.content, name: alt || image.name }}
        referenceId={image.referenceId}
        onOpenArtifact={onOpenArtifact}
      />
    )
    return (
      <div className="flex flex-col gap-2">
        {segments.map((segment) =>
          segment.kind === "text" ? (
            <MarkdownText
              key={segment.key}
              text={segment.text}
              embeddedImages={embeddedImages}
              renderEmbeddedImage={renderEmbedded}
            />
          ) : (
            <RetainedMediaCollection key={segment.key} items={segment.items} onOpenArtifact={onOpenArtifact} />
          ),
        )}
      </div>
    )
  }
  if (entry.kind === "agent-thought") {
    if (plain) {
      return <PlainText text={entry.text} className="text-xs leading-relaxed text-muted-foreground" />
    }
    return <MarkdownText text={entry.text} compact className="text-muted-foreground" />
  }
  return (
    <SemanticToolBody
      entry={entry}
      onOpenSession={onOpenSession}
      onOpenArtifact={onOpenArtifact}
      plain={plain}
      viewMode={toolViewMode}
    />
  )
}

const SessionBlock = memo(({
  item,
  mergedItems,
  live = false,
  pinAnchor = null,
  deferOffscreen = false,
  defaultCollapsed = false,
  forceExpanded = false,
  modHeld,
  onOpenSession,
  onOpenArtifact,
  onInspectModelCall,
}: {
  readonly item: SemanticPageEntry
  readonly mergedItems?: ReadonlyArray<SemanticPageEntry> | undefined
  readonly live?: boolean
  readonly pinAnchor?: string | null
  readonly deferOffscreen?: boolean
  readonly defaultCollapsed?: boolean
  readonly forceExpanded?: boolean
  readonly modHeld: boolean
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly onOpenArtifact?: ((artifact: ArtifactItem) => void) | undefined
  readonly onInspectModelCall?: ((modelCallId: string) => void) | undefined
}) => {
  const sessionId = useClientState((state) => state.activeSessionId)
  const [open, setOpen] = useState(!defaultCollapsed || forceExpanded)

  useEffect(() => {
    setOpen(!defaultCollapsed)
  }, [defaultCollapsed])

  useEffect(() => {
    if (forceExpanded) setOpen(true)
  }, [forceExpanded])

  const constituents = mergedItems ?? [item]
  const bodySpecs = useMemo<ReadonlyArray<PendingBodySpec>>(
    () =>
      constituents.flatMap((part) =>
        part.body === null ? [] : [{ entryId: part.entry.id, body: part.body }],
      ),
    [constituents],
  )
  const { hostRef, hydratedById, loading, error, retry } = useAutoHydrateSemanticBodies(sessionId, bodySpecs, open)
  const pendingSpecs = bodySpecs.filter((spec) => !hydratedById.has(spec.entryId))
  const pendingBody = pendingSpecs.length > 0
  const pendingByteLength = pendingSpecs.reduce((sum, spec) => sum + spec.body.byteLength, 0)

  const entry: SemanticEntry = useMemo(() => {
    if (mergedItems === undefined) {
      return hydratedById.get(item.entry.id) ?? item.entry
    }
    if (item.entry.kind !== "developer-message") return item.entry
    const expectedIds = new Set(item.entry.components.map((component) => component.id))
    const components = mergedItems.flatMap((part) => {
      const resolved = hydratedById.get(part.entry.id) ?? part.entry
      if (resolved.kind !== "developer-message") return []
      const partHadIds = part.entry.kind === "developer-message" && part.entry.components.length > 0
      return expectedIds.size === 0 || !partHadIds
        ? resolved.components
        : resolved.components.filter((component) => expectedIds.has(component.id))
    })
    return { ...item.entry, components }
  }, [hydratedById, item.entry, mergedItems])

  const hasSpecializedTool = entry.kind === "agent-tool" && hasSpecializedToolRenderer(entry.tool.name)
  const [toolViewMode, setToolViewMode] = useState<"rendered" | "raw">("rendered")

  if (!pendingBody && !hasVisibleSemanticContent(entry)) return null

  const developerKind = entry.kind === "developer-message" ? developerEntryComponentKind(entry) : undefined
  const tokenCount = !pendingBody
    ? estimateEntryTokens({ entry, body: null })
    : constituents.reduce((sum, part) => {
        const resolved = hydratedById.get(part.entry.id)
        if (resolved !== undefined) return sum + estimateEntryTokens({ entry: resolved, body: null })
        return sum + estimateEntryTokens(part)
      }, 0)
  const inspectCallId =
    !live && (entry.kind === "agent-message" || entry.kind === "agent-thought")
      ? entry.modelCallId
      : !live && entry.kind === "agent-tool"
        ? entry.tool.modelCallId
        : null

  const handleBlockClick = (event: React.MouseEvent<HTMLElement>) => {
    if (!isPrimaryModifierClick(event) || inspectCallId === null || onInspectModelCall === undefined) return
    const selection = typeof window !== "undefined" ? window.getSelection() : null
    if (selection !== null && !selection.isCollapsed) return
    event.preventDefault()
    onInspectModelCall(inspectCallId)
  }

  const handleHeaderClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (isPrimaryModifierClick(event)) return
    const target = event.target as HTMLElement | null
    if (target?.closest("a, button")) return
    const selection = typeof window !== "undefined" ? window.getSelection() : null
    if (selection !== null && !selection.isCollapsed) return
    setOpen((current) => !current)
  }

  return (
    <article
      ref={(node) => {
        hostRef.current = node
      }}
      onClick={handleBlockClick}
      className={cn(
        "py-5",
        deferOffscreen && "[content-visibility:auto] [contain-intrinsic-size:auto_180px]",
        inspectCallId !== null && onInspectModelCall !== undefined && modHeld && "cursor-pointer",
      )}
      data-entry-id={entry.id}
      data-content-id={entry.contentId}
      data-kind={displayBlockKind(entry)}
      data-developer-type={developerKind}
      data-sender-kind={isExternalAgentEntry(entry) ? "session" : undefined}
      data-collapsed={open ? undefined : "true"}
      data-live={live ? "true" : undefined}
      data-pin-anchor={pinAnchor ?? undefined}
      data-user-anchor={entry.kind === "user-message" ? (entry.turnId ?? entry.id) : undefined}
      data-model-call-id={inspectCallId ?? undefined}
      data-tool-id={entry.kind === "agent-tool" ? (entry.tool.providerCallId ?? entry.tool.id) : undefined}
      data-thought-id={entry.kind === "agent-thought" ? (entry.modelCallId ?? entry.id) : undefined}
    >
      <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col">
        <SemanticBlockHeader
          entry={entry}
          subtitle={developerKind !== undefined ? DEVELOPER_COMPONENT_LABEL[developerKind] : undefined}
          collapsible
          open={open}
          onHeaderClick={handleHeaderClick}
          onOpenSession={onOpenSession}
          toolViewMode={hasSpecializedTool ? toolViewMode : undefined}
          onToggleToolViewMode={
            hasSpecializedTool
              ? () => setToolViewMode((current) => (current === "rendered" ? "raw" : "rendered"))
              : undefined
          }
          extraRight={
            <span className="text-muted-foreground/75 flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
              {entry.createdAt > 0 && (
                <>
                  <time dateTime={new Date(entry.createdAt).toISOString()}>
                    {formatHumanDateTime(entry.createdAt)}
                  </time>
                  <span className="text-muted-foreground/50" aria-hidden="true">·</span>
                </>
              )}
              <Tooltip>
                <TooltipTrigger render={<span className="cursor-default" />}>
                  {formatTokens(tokenCount, true)}
                </TooltipTrigger>
                <TooltipContent>
                  {formatTokensTooltip(tokenCount, true)}
                  {inspectCallId !== null ? ` · ${formatPrimaryClickModifier()}+click block to inspect window snapshot` : ""}
                </TooltipContent>
              </Tooltip>
            </span>
          }
        />

        <CollapsibleContent className="pt-2.5">
          {open && (
            pendingBody ? (
              <div className="text-muted-foreground flex items-center gap-2 py-1 text-xs">
                {error !== null ? (
                  <>
                    <span className="text-destructive">{error}</span>
                    <Button type="button" size="xs" variant="ghost" onClick={retry}>
                      Retry
                    </Button>
                  </>
                ) : (
                  <>
                    <Loader2Icon className={cn("size-3.5 shrink-0", loading && "animate-spin")} />
                    <span>Loading content ({formatBytes(pendingByteLength)})…</span>
                  </>
                )}
              </div>
            ) : (
              <SemanticEntryContent
                entry={entry}
                onOpenSession={onOpenSession}
                onOpenArtifact={onOpenArtifact}
                toolViewMode={hasSpecializedTool ? toolViewMode : undefined}
              />
            )
          )}
        </CollapsibleContent>
      </Collapsible>
    </article>
  )
})

export const FORK_POINT_ANCHOR = "__fork-point__"

export type ForkProvenance = {
  readonly sessionId: string
  readonly runId: string | null
}

/**
 * Computes the insertion index for the fork-point boundary inside `entries`:
 * immediately after the last inherited entry, or `0` when no inherited entries exist
 * and no older history remains unloaded. Returns `null` while older history may still
 * contain the inherited prefix.
 */
export const findForkPointIndex = (
  entries: ReadonlyArray<SessionViewEntry>,
  hasOlderHistory: boolean,
): number | null => {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.item.entry.ownership.kind === "inherited") return i + 1
  }
  return hasOlderHistory ? null : 0
}

const ForkPointBlock = memo(({
  forkedFrom,
  createdAt,
  onOpenForkParent,
  onOpenSession,
}: {
  readonly forkedFrom: ForkProvenance
  readonly createdAt?: number | undefined
  readonly onOpenForkParent?: ((target: ForkProvenance) => void) | undefined
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
}) => (
  <article
    data-slot="fork-point-block"
    data-fork-parent-id={forkedFrom.sessionId}
    className="flex flex-wrap items-center gap-x-2 gap-y-1 py-3.5 text-[11px]"
  >
    <GitForkIcon className="text-brand size-3.5 shrink-0" aria-hidden="true" />
    <span className="font-mono font-semibold tracking-wide text-foreground">FORK-POINT</span>
    <span className="text-muted-foreground/50" aria-hidden="true">·</span>
    <span className="text-muted-foreground/80">forked from</span>
    <a
      href={sessionPath(forkedFrom.sessionId)}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        if (onOpenForkParent !== undefined) {
          event.preventDefault()
          onOpenForkParent(forkedFrom)
        } else if (onOpenSession !== undefined) {
          event.preventDefault()
          onOpenSession(forkedFrom.sessionId)
        }
      }}
      className="text-brand focus-visible:ring-ring/50 rounded-xs font-mono font-medium outline-none hover:underline focus-visible:ring-2"
    >
      {forkedFrom.sessionId}
    </a>
    {createdAt !== undefined && createdAt > 0 && (
      <>
        <span className="text-muted-foreground/50" aria-hidden="true">·</span>
        <time
          dateTime={new Date(createdAt).toISOString()}
          className="text-muted-foreground/75 font-mono text-[11px] tabular-nums"
        >
          {formatHumanDateTime(createdAt)}
        </time>
      </>
    )}
  </article>
))

const INITIAL_SESSION_WINDOW = 80
const SESSION_WINDOW_STEP = 80
const EXACT_LAYOUT_TAIL_COUNT = 40

export const SessionView = ({
  entries,
  liveEntries,
  sessionId = "session",
  forkedFrom = null,
  forkCreatedAt,
  displayPreferences = DEFAULT_SESSION_DISPLAY_PREFERENCES,
  onResetDisplayPreferences,
  onOpenSession,
  onOpenForkParent,
  onOpenArtifact,
  onInspectModelCall,
  scrollerRef,
  runProgrammaticScroll,
  hasOlderHistory = false,
  loadingOlder = false,
  onLoadOlder,
  ensureAnchorVisible = null,
}: {
  readonly entries: ReadonlyArray<SemanticPageEntry>
  readonly liveEntries?: ReadonlyArray<SessionViewEntry>
  readonly sessionId?: string
  readonly forkedFrom?: ForkProvenance | null
  readonly forkCreatedAt?: number | undefined
  readonly displayPreferences?: SessionDisplayPreferences | undefined
  readonly onResetDisplayPreferences?: (() => void) | undefined
  readonly onOpenSession?: (sessionId: string) => void
  readonly onOpenForkParent?: (target: ForkProvenance) => void
  readonly onOpenArtifact?: (artifact: ArtifactItem) => void
  readonly onInspectModelCall?: (modelCallId: string) => void
  readonly scrollerRef?: RefObject<HTMLDivElement | null>
  readonly runProgrammaticScroll?: (fn: (el: HTMLDivElement) => void) => void
  readonly hasOlderHistory?: boolean
  readonly loadingOlder?: boolean
  readonly onLoadOlder?: () => void
  readonly ensureAnchorVisible?: string | null
}) => {
  const [modHeld, setModHeld] = useState(false)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isPrimaryModifierKey(event)) setModHeld(true)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (!isPrimaryModifierKey({ key: "", ctrlKey: event.ctrlKey, metaKey: event.metaKey })) setModHeld(false)
    }
    const onBlur = () => setModHeld(false)
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("keyup", onKeyUp)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("keyup", onKeyUp)
      window.removeEventListener("blur", onBlur)
    }
  }, [])

  const unfilteredEntries = useMemo<ReadonlyArray<SessionViewEntry>>(() => {
    const source: ReadonlyArray<SessionViewEntry> = liveEntries ?? buildSessionEntries(entries, undefined)
    return source.filter(({ item, mergedItems }) =>
      item.body !== null ||
      (mergedItems !== undefined && mergedItems.some((part) => part.body !== null)) ||
      hasVisibleSemanticContent(item.entry),
    )
  }, [entries, liveEntries])

  const visibleEntries = useMemo<ReadonlyArray<SessionViewEntry>>(
    () =>
      unfilteredEntries.filter(
        ({ item }) => resolveSessionBlockDisplayMode(item.entry, displayPreferences) !== "hide",
      ),
    [displayPreferences, unfilteredEntries],
  )
  const hiddenByDisplayCount = unfilteredEntries.length - visibleEntries.length

  const forkPointIndex = useMemo(
    () => (forkedFrom === null ? null : findForkPointIndex(visibleEntries, hasOlderHistory)),
    [forkedFrom, hasOlderHistory, visibleEntries],
  )

  const getEntryKey = useCallback((entry: SessionViewEntry) => entry.item.entry.id, [])
  const ensureVisibleIndex = useMemo(() => {
    if (ensureAnchorVisible === null) return -1
    if (ensureAnchorVisible === FORK_POINT_ANCHOR) {
      if (forkPointIndex === null || visibleEntries.length === 0) return -1
      return Math.min(Math.max(0, forkPointIndex - 1), visibleEntries.length - 1)
    }
    return visibleEntries.findIndex(({ item, mergedItems, pinAnchor }) => {
      const entry = item.entry
      const userAnchor = entry.kind === "user-message" ? (entry.turnId ?? entry.id) : null
      const toolId = entry.kind === "agent-tool" ? (entry.tool.providerCallId ?? entry.tool.id) : null
      const thoughtId = entry.kind === "agent-thought" ? (entry.modelCallId ?? entry.id) : null
      const mergedMatch =
        mergedItems !== undefined && mergedItems.some((part) => part.entry.id === ensureAnchorVisible)
      return (
        entry.id === ensureAnchorVisible ||
        mergedMatch ||
        userAnchor === ensureAnchorVisible ||
        pinAnchor === ensureAnchorVisible ||
        toolId === ensureAnchorVisible ||
        thoughtId === ensureAnchorVisible
      )
    })
  }, [ensureAnchorVisible, forkPointIndex, visibleEntries])

  const { visibleItems, hasMoreAbove, topSentinelRef, loadMore } = useTailWindow({
    sessionKey: sessionId,
    items: visibleEntries,
    getKey: getEntryKey,
    initialWindow: INITIAL_SESSION_WINDOW,
    step: SESSION_WINDOW_STEP,
    scrollerRef,
    runProgrammaticScroll,
    hasOlderRemote: hasOlderHistory,
    loadingOlderRemote: loadingOlder,
    onLoadOlderRemote: onLoadOlder,
    ensureVisibleIndex,
  })

  const hiddenCount = visibleEntries.length - visibleItems.length
  const visibleForkIndex =
    forkedFrom !== null && forkPointIndex !== null && forkPointIndex >= hiddenCount
      ? forkPointIndex - hiddenCount
      : null

  const exactTailStart =
    ensureVisibleIndex >= 0
      ? Math.min(Math.max(0, visibleItems.length - EXACT_LAYOUT_TAIL_COUNT), ensureVisibleIndex)
      : Math.max(0, visibleItems.length - EXACT_LAYOUT_TAIL_COUNT)

  const forkPointElement =
    forkedFrom !== null && visibleForkIndex !== null ? (
      <ForkPointBlock
        key="fork-point"
        forkedFrom={forkedFrom}
        createdAt={forkCreatedAt}
        onOpenForkParent={onOpenForkParent}
        onOpenSession={onOpenSession}
      />
    ) : null

  const ensureVisibleEntryId =
    ensureAnchorVisible !== FORK_POINT_ANCHOR && ensureVisibleIndex >= 0
      ? (visibleEntries[ensureVisibleIndex]?.item.entry.id ?? null)
      : null

  return (
    <div className="w-full px-6 sm:px-10 lg:px-12 xl:px-16">
      {hasMoreAbove && (
        <div
          ref={topSentinelRef}
          data-slot="history-top-sentinel"
          className="text-muted-foreground flex items-center justify-center py-3 text-xs"
        >
          {loadingOlder ? (
            <span className="inline-flex items-center gap-1.5">
              <Loader2Icon className="size-3.5 animate-spin" />
              Loading earlier blocks…
            </span>
          ) : (
            <button
              type="button"
              onClick={loadMore}
              className="hover:text-foreground rounded-md px-2.5 py-1 transition-colors"
            >
              Load earlier blocks
            </button>
          )}
        </div>
      )}
      <div data-slot="session-transcript" className="divide-y divide-border">
        {visibleItems.map((entry, index) => (
          <Fragment key={entry.item.entry.id}>
            {visibleForkIndex === index && forkPointElement}
            <BlockBoundary
              fallback={
                <pre className="max-h-72 overflow-auto py-5 whitespace-pre-wrap font-mono text-xs">
                  {JSON.stringify(entry.item.entry).slice(0, 4_096)}
                  {typeof entry.item.body === "string"
                    ? entry.item.body
                    : entry.item.body === null
                      ? ""
                      : `\n${JSON.stringify(entry.item.body)}`}
                </pre>
              }
            >
              <SessionBlock
                item={entry.item}
                mergedItems={entry.mergedItems}
                live={entry.live}
                pinAnchor={entry.pinAnchor}
                deferOffscreen={index < exactTailStart}
                defaultCollapsed={resolveSessionBlockDisplayMode(entry.item.entry, displayPreferences) === "collapse"}
                forceExpanded={ensureVisibleEntryId === entry.item.entry.id}
                modHeld={modHeld}
                onOpenSession={onOpenSession}
                onOpenArtifact={onOpenArtifact}
                onInspectModelCall={onInspectModelCall}
              />
            </BlockBoundary>
          </Fragment>
        ))}
        {visibleForkIndex === visibleItems.length && forkPointElement}
        <div aria-hidden="true" data-slot="session-extra-space" className="shrink-0 !border-t-0" />
      </div>
      {visibleEntries.length === 0 && (
        hiddenByDisplayCount > 0 ? (
          <div
            data-slot="session-all-hidden"
            className="text-muted-foreground flex flex-col items-center justify-center gap-2 py-20 text-center"
          >
            <div className="bg-muted flex size-10 items-center justify-center rounded-xl border">
              <EyeOffIcon className="size-5" />
            </div>
            <p className="text-sm font-medium text-foreground">All blocks are hidden</p>
            <p className="max-w-xs text-xs">
              {hiddenByDisplayCount} {hiddenByDisplayCount === 1 ? "block is" : "blocks are"} hidden by Session display settings.
            </p>
            {onResetDisplayPreferences !== undefined && (
              <Button type="button" size="xs" variant="outline" className="mt-1" onClick={onResetDisplayPreferences}>
                Show all blocks
              </Button>
            )}
          </div>
        ) : (
          <div className="text-muted-foreground flex flex-col items-center justify-center gap-2 py-20 text-center">
            <div className="bg-muted flex size-10 items-center justify-center rounded-xl border">
              <FileIcon className="size-5" />
            </div>
            <p className="text-sm font-medium text-foreground">No canonical history yet</p>
            <p className="max-w-xs text-xs">Canonical semantic blocks appear here as the session executes.</p>
          </div>
        )
      )}
    </div>
  )
}
