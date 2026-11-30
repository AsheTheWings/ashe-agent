import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react"
import {
  BrainIcon,
  CheckCircle2Icon,
  Code2Icon,
  EyeIcon,
  FileDiffIcon,
  FileIcon,
  Loader2Icon,
  TerminalIcon,
  UserIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react"
import type { EntryBodyReference, SemanticEntry, SemanticPageEntry } from "@ashe-agent/protocol"
import { cn } from "cn"
import { useClient, useClientState } from "@/app/client-context.tsx"
import { Badge } from "@/components/ui/badge.tsx"
import { Button } from "@/components/ui/button.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import { useTailWindow } from "@/hooks/use-session-scroll.ts"
import { sessionPinAnchorForEntry, type SessionViewEntry } from "@/session/live-views.ts"
import { sessionPath } from "@/shared/routes.ts"
import { BlockBoundary, RetainedMedia } from "./blocks.tsx"
import {
  FormattedPayload,
  resolveScrollPaneHeight,
  TOOL_PANE_BASE_HEIGHT,
} from "./json-view.tsx"
import { MarkdownText, PlainText } from "./markdown.tsx"
import { estimateEntryTokens, formatTokens, formatTokensTooltip, hasVisibleSemanticContent } from "./stats.ts"
import { hasSpecializedToolRenderer, SpecializedToolView } from "./tool-renderers.tsx"
import {
  decodeBase64,
  formatAgentLabel,
  formatBytes,
  formatFullTime,
  formatHumanDateTime,
  formatPrimaryClickModifier,
  isPrimaryModifierClick,
  isPrimaryModifierKey,
} from "./types.ts"

type SemanticToolEntry = Extract<SemanticEntry, { kind: "agent-tool" }>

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

/** Auto-hydrates a page-omitted semantic body as its block approaches the viewport. */
export const useAutoHydrateSemanticBody = (
  sessionId: string | null,
  entryId: string | undefined,
  body: EntryBodyReference | null,
) => {
  const client = useClient()
  const cacheKey = sessionId !== null && entryId !== undefined && body !== null ? `${sessionId}:${entryId}:${body.contentId}` : null
  const [hydrated, setHydrated] = useState<SemanticEntry | null>(() =>
    cacheKey !== null ? (hydratedBodyCache.get(cacheKey) ?? null) : null,
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const hostRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    setHydrated(cacheKey !== null ? (hydratedBodyCache.get(cacheKey) ?? null) : null)
    setError(null)
  }, [cacheKey])

  const retry = useCallback(() => {
    setError(null)
    setAttempt((count) => count + 1)
  }, [])

  useEffect(() => {
    if (cacheKey === null || sessionId === null || entryId === undefined || body === null) return
    if (hydratedBodyCache.has(cacheKey)) {
      setHydrated(hydratedBodyCache.get(cacheKey)!)
      return
    }
    let cancelled = false
    let started = false

    const startFetch = () => {
      if (started || cancelled) return
      started = true
      setLoading(true)
      setError(null)
      void client
        .semanticBody(sessionId, entryId, body.contentId)
        .then((full) => {
          if (cancelled) return
          rememberHydratedBody(cacheKey, full)
          setHydrated(full)
        })
        .catch(() => {
          if (!cancelled) setError("Could not load full content.")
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
  }, [attempt, body, cacheKey, client, entryId, sessionId])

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
  if (outcome === "failed" || outcome === "declined" || outcome === "canceled" || outcome === "interrupted") {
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

const AgentIdentityMeta = ({
  agentTitle,
  modelId,
  sessionLink,
  onOpenSession,
}: {
  readonly agentTitle: string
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
    <span className="truncate">{formatAgentLabel(agentTitle)}</span>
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

const BlockKindIcon = ({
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
  onOpenSession,
  toolViewMode,
  onToggleToolViewMode,
  extraRight,
}: {
  readonly entry: SemanticEntry
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly toolViewMode?: "rendered" | "raw" | undefined
  readonly onToggleToolViewMode?: (() => void) | undefined
  readonly extraRight?: ReactNode
}) => {
  const peerSender = entry.kind === "user-message" && entry.sender?.kind === "session" ? entry.sender : null
  const showAuthor = entry.kind === "agent-message" || entry.kind === "agent-thought" || entry.kind === "agent-tool"

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
      <BlockKindIcon kind={entry.kind} peerAgent={peerSender !== null} />
      <span className={cn("font-mono font-semibold tracking-wide", blockLabelClass(entry.kind))}>
        {SEMANTIC_BLOCK_LABEL[entry.kind]}
      </span>
      {entry.kind === "system-message" && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          <span className="text-muted-foreground/80 font-normal">Harness instructions</span>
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
      {entry.ownership.kind === "inherited" && (
        <Badge variant="secondary" className="text-[10px]">
          inherited from {entry.ownership.sourceSessionId}
        </Badge>
      )}
      {peerSender !== null && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          <AgentIdentityMeta
            agentTitle={peerSender.agentTitle}
            modelId={peerSender.modelId}
            sessionLink={peerSender.sessionId}
            onOpenSession={onOpenSession}
          />
        </>
      )}
      {showAuthor && (
        <>
          <span className="text-muted-foreground/50" aria-hidden="true">·</span>
          <AgentIdentityMeta
            agentTitle={entry.authorship.agentTitle}
            modelId={entry.authorship.modelId}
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
  plain = false,
  viewMode: controlledViewMode,
}: {
  readonly entry: SemanticToolEntry
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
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

      {entry.tool.result?.content.map((part) =>
        part.kind === "media" ? <div key={part.id}><RetainedMedia entry={part} /></div> : null,
      )}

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
  plain = false,
  toolViewMode,
}: {
  readonly entry: SemanticEntry
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly plain?: boolean
  readonly toolViewMode?: "rendered" | "raw" | undefined
}) => {
  if (entry.kind === "system-message") {
    return <PlainText text={entry.content.text} className="text-xs leading-relaxed text-foreground" />
  }
  if (entry.kind === "developer-message") {
    return (
      <div className="flex flex-col divide-y divide-border/60">
        {entry.components.map((component) => (
          <div key={component.id} className="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-foreground">{component.heading || component.type}</span>
              <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 font-mono text-[10px] uppercase">
                {component.type}
              </span>
            </div>
            <PlainText text={component.text} className="text-xs leading-relaxed text-muted-foreground" />
          </div>
        ))}
      </div>
    )
  }
  if (entry.kind === "user-message") {
    const isPeerAgent = entry.sender?.kind === "session"
    return (
      <div className="flex flex-col gap-2">
        {entry.parts.map((part, index) =>
          part.kind === "text" ? (
            isPeerAgent ? (
              <MarkdownText key={index} text={part.text} />
            ) : (
              <PlainText key={index} text={part.text} className="text-sm leading-6 text-foreground" />
            )
          ) : (
            <div key={index} className="flex flex-col gap-1">
              <span className="font-mono text-xs text-muted-foreground">{part.name}</span>
              <RetainedMedia entry={part} />
            </div>
          ),
        )}
      </div>
    )
  }
  if (entry.kind === "agent-message") {
    return (
      <div className="flex flex-col gap-2">
        {entry.parts.map((part, index) =>
          part.kind === "text" ? (
            <MarkdownText key={index} text={part.text} />
          ) : (
            <RetainedMedia key={index} entry={part} />
          ),
        )}
      </div>
    )
  }
  if (entry.kind === "agent-thought") {
    return <PlainText text={entry.text} className="text-xs leading-relaxed text-muted-foreground" />
  }
  return <SemanticToolBody entry={entry} onOpenSession={onOpenSession} plain={plain} viewMode={toolViewMode} />
}

const SessionBlock = memo(({
  item,
  live = false,
  pinAnchor = null,
  deferOffscreen = false,
  modHeld,
  onOpenSession,
  onInspectModelCall,
}: {
  readonly item: SemanticPageEntry
  readonly live?: boolean
  readonly pinAnchor?: string | null
  readonly deferOffscreen?: boolean
  readonly modHeld: boolean
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  readonly onInspectModelCall?: ((modelCallId: string) => void) | undefined
}) => {
  const sessionId = useClientState((state) => state.activeSessionId)
  const { hostRef, hydrated, loading, error, retry } = useAutoHydrateSemanticBody(sessionId, item.entry.id, item.body)
  const entry = hydrated ?? item.entry
  const pendingBody = hydrated === null && item.body !== null
  const hasSpecializedTool = entry.kind === "agent-tool" && hasSpecializedToolRenderer(entry.tool.name)
  const [toolViewMode, setToolViewMode] = useState<"rendered" | "raw">("rendered")

  if (!pendingBody && !hasVisibleSemanticContent(entry)) return null

  const tokenCount = estimateEntryTokens({ entry, body: pendingBody ? item.body : null })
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

  return (
    <article
      ref={(node) => {
        hostRef.current = node
      }}
      onClick={handleBlockClick}
      className={cn(
        "flex flex-col gap-2.5 py-5",
        deferOffscreen && "[content-visibility:auto] [contain-intrinsic-size:auto_180px]",
        inspectCallId !== null && onInspectModelCall !== undefined && modHeld && "cursor-pointer",
      )}
      data-entry-id={entry.id}
      data-content-id={entry.contentId}
      data-kind={entry.kind}
      data-live={live ? "true" : undefined}
      data-pin-anchor={pinAnchor ?? undefined}
      data-user-anchor={entry.kind === "user-message" ? (entry.turnId ?? entry.id) : undefined}
      data-model-call-id={inspectCallId ?? undefined}
      data-tool-id={entry.kind === "agent-tool" ? (entry.tool.providerCallId ?? entry.tool.id) : undefined}
      data-thought-id={entry.kind === "agent-thought" ? (entry.modelCallId ?? entry.id) : undefined}
    >
      <SemanticBlockHeader
        entry={entry}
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

      {pendingBody ? (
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
              <span>Loading content ({formatBytes(item.body!.byteLength)})…</span>
            </>
          )}
        </div>
      ) : (
        <SemanticEntryContent
          entry={entry}
          onOpenSession={onOpenSession}
          toolViewMode={hasSpecializedTool ? toolViewMode : undefined}
        />
      )}
    </article>
  )
})

const INITIAL_SESSION_WINDOW = 80
const SESSION_WINDOW_STEP = 80
const EXACT_LAYOUT_TAIL_COUNT = 40

export const SessionView = ({
  entries,
  liveEntries,
  sessionId = "session",
  onOpenSession,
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
  readonly onOpenSession?: (sessionId: string) => void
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

  const visibleEntries = useMemo<ReadonlyArray<SessionViewEntry>>(() => {
    const source: ReadonlyArray<SessionViewEntry> =
      liveEntries ??
      entries.map((item) => ({
        item,
        live: false,
        pinAnchor: sessionPinAnchorForEntry(item.entry),
      }))
    return source.filter(({ item }) => item.body !== null || hasVisibleSemanticContent(item.entry))
  }, [entries, liveEntries])

  const getEntryKey = useCallback((entry: SessionViewEntry) => entry.item.entry.id, [])
  const ensureVisibleIndex = useMemo(() => {
    if (ensureAnchorVisible === null) return -1
    return visibleEntries.findIndex(({ item, pinAnchor }) => {
      const entry = item.entry
      const userAnchor = entry.kind === "user-message" ? (entry.turnId ?? entry.id) : null
      const toolId = entry.kind === "agent-tool" ? (entry.tool.providerCallId ?? entry.tool.id) : null
      const thoughtId = entry.kind === "agent-thought" ? (entry.modelCallId ?? entry.id) : null
      return (
        entry.id === ensureAnchorVisible ||
        userAnchor === ensureAnchorVisible ||
        pinAnchor === ensureAnchorVisible ||
        toolId === ensureAnchorVisible ||
        thoughtId === ensureAnchorVisible
      )
    })
  }, [ensureAnchorVisible, visibleEntries])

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

  const exactTailStart = Math.max(0, visibleItems.length - EXACT_LAYOUT_TAIL_COUNT)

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
          <BlockBoundary
            key={entry.item.entry.id}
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
              live={entry.live}
              pinAnchor={entry.pinAnchor}
              deferOffscreen={index < exactTailStart}
              modHeld={modHeld}
              onOpenSession={onOpenSession}
              onInspectModelCall={onInspectModelCall}
            />
          </BlockBoundary>
        ))}
        <div aria-hidden="true" data-slot="session-extra-space" className="shrink-0 !border-t-0" />
      </div>
      {visibleEntries.length === 0 && (
        <div className="text-muted-foreground flex flex-col items-center justify-center gap-2 py-20 text-center">
          <div className="bg-muted flex size-10 items-center justify-center rounded-xl border">
            <FileIcon className="size-5" />
          </div>
          <p className="text-sm font-medium text-foreground">No canonical history yet</p>
          <p className="max-w-xs text-xs">Canonical semantic blocks appear here as the session executes.</p>
        </div>
      )}
    </div>
  )
}
