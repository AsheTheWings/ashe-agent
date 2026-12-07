import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  GitForkIcon,
  Loader2Icon,
  PaperclipIcon,
  PencilIcon,
  RotateCcwIcon,
} from "lucide-react"
import type { SessionObservation } from "@ashe-agent/protocol"
import { parseSessionWindowTarget, type SessionWindowTarget } from "@ashe-agent/web-shared/artifacts"
import { cn } from "cn"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard.ts"
import { useTailWindow } from "@/hooks/use-session-scroll.ts"
import type { AgentTurnItem, Item, SessionProjection, UserItem } from "@/session/projection.ts"
import type { ArtifactItem } from "./ArtifactsPanel.tsx"
import { ChatAttachmentPreviews, RetainedMedia, type PendingChatAttachment } from "./blocks.tsx"
import { ClaudeCopyIcon } from "./icons.tsx"
import { MarkdownText, PlainText, type EmbeddedMarkdownImage } from "./markdown.tsx"
import {
  formatTitleLabel,
  formatFriendlyRelativeTime,
  formatFullTime,
  isPrimaryModifierClick,
  isPrimaryModifierKey,
} from "./types.ts"

export type ParentSessionNavigation = {
  readonly sessionId: string
  readonly targetSessionId: string
  readonly inputId: string
}

export type PendingUploadMessage = {
  readonly id: string
  readonly sessionId: string
  readonly text: string
  readonly createdAt: number
  readonly attachments: ReadonlyArray<PendingChatAttachment>
}

const USER_MESSAGE_FOLD_PX = 300

const ACTION_BTN_CLASS =
  "text-muted-foreground hover:text-foreground hover:bg-accent/70 focus-visible:ring-ring/60 inline-flex size-6 items-center justify-center rounded-md bg-transparent outline-none transition-colors disabled:pointer-events-none disabled:opacity-40 focus-visible:ring-2"

const AgentBlock = memo(({
  item,
  now,
  modHeld,
  onInspectModelCall,
  onOpenWindowTarget,
}: {
  readonly item: AgentTurnItem
  readonly now: number
  readonly modHeld: boolean
  readonly onInspectModelCall?: ((modelCallId: string) => void) | undefined
  readonly onOpenWindowTarget?: ((target: SessionWindowTarget) => void) | undefined
}) => {
  const { isCopied, copyToClipboard } = useCopyToClipboard()
  const visibleParts = item.parts.filter((part) => part.type === "text")

  if (visibleParts.length === 0) return null

  const copyableText = visibleParts
    .map((part) => part.text)
    .join("\n\n")
    .trim()

  const handlePartClick = (event: React.MouseEvent, modelCallId: string) => {
    if (!isPrimaryModifierClick(event) || onInspectModelCall === undefined) return
    const selection = typeof window !== "undefined" ? window.getSelection() : null
    if (selection !== null && !selection.isCollapsed) return
    event.preventDefault()
    onInspectModelCall(modelCallId)
  }

  const renderEmbeddedImage = useCallback(
    (image: EmbeddedMarkdownImage, alt: string) => {
      const target = parseSessionWindowTarget(image.metadata?.windowTarget)
      return (
        <RetainedMedia
          entry={{ content: image.content, name: alt || image.name }}
          referenceId={image.referenceId}
          onPrimaryClick={
            target !== null && onOpenWindowTarget !== undefined
              ? () => onOpenWindowTarget(target)
              : undefined
          }
          primaryActionLabel={
            target !== null ? `Open ${alt || image.name} in Secondary Window` : undefined
          }
        />
      )
    },
    [onOpenWindowTarget],
  )

  return (
    <div className="group flex flex-col gap-2" data-run-id={item.runId} data-item-id={item.id}>
      {visibleParts.map((part) => (
        <div
          key={part.id}
          data-model-call-id={part.modelCallId}
          onClick={(event) => handlePartClick(event, part.modelCallId)}
          className={cn(onInspectModelCall !== undefined && modHeld && "cursor-pointer")}
        >
          <MarkdownText
            text={part.text}
            embeddedImages={part.embeddedImages}
            renderEmbeddedImage={renderEmbeddedImage}
            streaming={item.status === "running" && part === item.parts[item.parts.length - 1]}
            className="font-serif text-[15px] leading-[1.55] text-foreground"
          />
        </div>
      ))}

      {(copyableText !== "" || item.timestamp !== undefined) && (
        <div
          data-slot="agent-message-actions"
          className="-ms-1 flex items-center gap-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
        >
          {copyableText !== "" && (
            <div className="flex items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={isCopied ? "Copied" : "Copy"}
                      className={ACTION_BTN_CLASS}
                      onClick={() => copyToClipboard(copyableText)}
                    />
                  }
                >
                  {isCopied ? <CheckIcon className="size-3.5" /> : <ClaudeCopyIcon className="size-4" />}
                  <span className="sr-only">{isCopied ? "Copied" : "Copy"}</span>
                </TooltipTrigger>
                <TooltipContent>{isCopied ? "Copied" : "Copy"}</TooltipContent>
              </Tooltip>
            </div>
          )}
          {item.timestamp !== undefined && item.timestamp > 0 && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <time
                    dateTime={new Date(item.timestamp).toISOString()}
                    className="text-muted-foreground/60 cursor-default text-[11px] tabular-nums"
                  />
                }
              >
                {formatFriendlyRelativeTime(item.timestamp, now)}
              </TooltipTrigger>
              <TooltipContent>{formatFullTime(item.timestamp)}</TooltipContent>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  )
})

const UserBubble = memo(({
  sessionId,
  item,
  now,
  observation,
  activeRunId,
  modHeld,
  onRewind,
  onEdit,
  onFork,
  onOpenParentSession,
  onOpenArtifact,
}: {
  readonly sessionId: string
  readonly item: UserItem
  readonly now: number
  readonly observation: SessionObservation | undefined
  readonly activeRunId: string | null
  readonly modHeld: boolean
  readonly onRewind: (item: UserItem) => void
  readonly onEdit?: ((item: UserItem, text: string) => Promise<boolean>) | undefined
  readonly onFork: (item: UserItem) => void
  readonly onOpenParentSession?: ((target: ParentSessionNavigation) => void) | undefined
  readonly onOpenArtifact?: ((artifact: ArtifactItem) => void) | undefined
}) => {
  const { isCopied, copyToClipboard } = useCopyToClipboard()
  const fullText = item.messages
    .map((message) => message.text)
    .filter((text) => text !== "")
    .join("\n\n")
  const attachmentNames = item.messages.flatMap((message) => message.attachmentNames ?? [])
  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(fullText)
  const [saving, setSaving] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const editTextareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!editing) setDraftText(fullText)
  }, [editing, fullText])

  // Measure rendered body height to fold long user messages at Claude's 300px threshold.
  useLayoutEffect(() => {
    if (editing) return
    const el = bodyRef.current
    if (el === null) return
    const measure = () => {
      setOverflows(el.scrollHeight > USER_MESSAGE_FOLD_PX + 2)
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [editing, fullText])

  const isWideEdit = draftText.includes("\n") || draftText.length > 60

  // Auto-size inline edit textarea up to 40svh / 24rem matching Claude's message-edit-box.
  useLayoutEffect(() => {
    if (!editing) return
    const el = editTextareaRef.current
    if (el === null) return
    const maxHeight = Math.min(384, Math.max(160, Math.round(window.innerHeight * 0.4)))
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`
  }, [draftText, editing, isWideEdit])

  useEffect(() => {
    if (!editing) return
    const el = editTextareaRef.current
    if (el === null) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [editing])

  const canModify = item.runId !== null && observation !== undefined && observation.execution.canRewind
  const isActiveTurn =
    item.runId !== null &&
    (observation?.execution.activeTurnId === item.runId || activeRunId === item.runId)
  const canForkTurn =
    item.runId !== null &&
    observation !== undefined &&
    observation.execution.canFork &&
    !isActiveTurn
  const canSave = !saving && draftText.trim() !== "" && draftText !== fullText

  const submitEdit = async () => {
    if (!canSave) return
    if (onEdit === undefined) {
      setEditing(false)
      onRewind(item)
      return
    }
    setSaving(true)
    try {
      const ok = await onEdit(item, draftText)
      if (ok) setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  const stableMessageId = item.messages[0]?.id ?? item.id
  const userAnchor = item.runId ?? stableMessageId
  const userTimestamp = item.timestamp ?? item.messages[0]?.timestamp
  const peerMessage = item.messages.find((message) => message.sender.kind === "session")
  const peerSender = peerMessage !== undefined && peerMessage.sender.kind === "session" ? peerMessage.sender : null
  const canNavigateParent = peerSender !== null && peerMessage !== undefined && onOpenParentSession !== undefined

  if (editing) {
    return (
      <div
        data-slot="user-message-edit"
        data-user-item-id={item.id}
        data-user-message-id={stableMessageId}
        data-user-anchor={userAnchor}
        data-run-id={item.runId ?? undefined}
        className="group flex w-full flex-col items-end gap-2"
      >
        <div
          onClick={(event) => {
            if (event.target !== editTextareaRef.current) editTextareaRef.current?.focus()
          }}
          className={cn(
            "bg-background text-foreground max-w-[85%] cursor-text overflow-hidden rounded-[12px] p-0 shadow-[0_0_0_1px_var(--border)] transition-shadow focus-within:shadow-[0_0_0_1px_var(--ring),0_0_6px_1px_color-mix(in_srgb,var(--ring)_40%,transparent)]",
            isWideEdit ? "w-[85%]" : "w-fit min-w-[min(100%,10rem)]",
          )}
        >
          <textarea
            ref={editTextareaRef}
            rows={1}
            dir="auto"
            aria-label="Edit message"
            disabled={saving}
            value={draftText}
            onChange={(event) => setDraftText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault()
                event.stopPropagation()
                if (!saving) {
                  setDraftText(fullText)
                  setEditing(false)
                }
              } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                void submitEdit()
              }
            }}
            className={cn(
              "scrollbar-compact block max-h-[min(40svh,24rem)] w-full max-w-full resize-none overflow-y-auto border-0 bg-transparent px-4 py-3 text-[15px] leading-[21px] font-normal text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50",
              !isWideEdit && "[field-sizing:content]",
            )}
          />
          {attachmentNames.length > 0 && (
            <div
              data-slot="user-message-edit-attachments"
              className="border-border/60 flex flex-wrap items-center gap-1.5 border-t px-4 py-2 text-xs text-muted-foreground"
            >
              {attachmentNames.map((name, index) => (
                <span
                  key={`${name}:${index}`}
                  className="bg-muted/60 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px]"
                >
                  <PaperclipIcon className="size-3 shrink-0" />
                  <span>{name}</span>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setDraftText(fullText)
              setEditing(false)
            }}
            className="text-foreground hover:bg-accent/70 focus-visible:ring-ring/60 inline-flex h-6 items-center justify-center rounded-[6px] bg-transparent px-2.5 text-xs font-normal outline-none transition-colors disabled:opacity-40 focus-visible:ring-2"
          >
            Cancel
          </button>

          <button
            type="button"
            disabled={!canSave}
            onClick={() => void submitEdit()}
            className={cn(
              "focus-visible:ring-ring/60 inline-flex h-6 items-center justify-center gap-1 rounded-[6px] px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2",
              canSave
                ? "bg-foreground text-background hover:bg-foreground/90"
                : "bg-muted text-muted-foreground/50",
            )}
          >
            {saving && <Loader2Icon className="size-3 animate-spin" />}
            Save
          </button>
        </div>
      </div>
    )
  }

  const folded = overflows && !expanded
  const structuredAttachments = item.messages.flatMap((message) => message.attachments ?? [])
  const fallbackAttachmentNames =
    structuredAttachments.length === 0 ? item.messages.flatMap((message) => message.attachmentNames ?? []) : []
  const hasAttachments = structuredAttachments.length > 0 || fallbackAttachmentNames.length > 0
  const showTextBubble = fullText !== "" || peerSender !== null || !hasAttachments

  return (
    <div
      data-user-item-id={item.id}
      data-user-message-id={stableMessageId}
      data-user-anchor={userAnchor}
      className="group flex w-full flex-col items-end gap-2"
      data-run-id={item.runId ?? undefined}
    >
      {hasAttachments && (
        <ChatAttachmentPreviews
          attachments={structuredAttachments}
          fallbackNames={fallbackAttachmentNames}
          onOpenArtifact={onOpenArtifact}
        />
      )}

      {showTextBubble && (
        <div
          data-slot="user-message-bubble"
          data-sender-kind={peerSender !== null ? "session" : "human"}
          data-sender-session-id={peerSender?.sessionId}
          onClick={
            canNavigateParent
              ? (event) => {
                  if (!isPrimaryModifierClick(event)) return
                  if ((event.target as HTMLElement | null)?.closest("button, a")) return
                  const selection = typeof window !== "undefined" ? window.getSelection() : null
                  if (selection !== null && !selection.isCollapsed) return
                  event.preventDefault()
                  onOpenParentSession({
                    sessionId: peerSender.sessionId,
                    targetSessionId: sessionId,
                    inputId: peerMessage.id,
                  })
                }
              : undefined
          }
          className={cn(
            "flex max-w-[85%] flex-col rounded-[12px] border px-4 py-3 font-sans text-[15px] leading-[21px] transition-colors",
            peerSender !== null
              ? "bg-secondary-accent-surface text-secondary-accent-surface-foreground border-secondary-accent/30"
              : "bg-tint text-foreground border-border/70",
            canNavigateParent && modHeld && "cursor-pointer hover:border-ring/60",
          )}
        >
          {peerSender !== null && (
            <div
              data-slot="user-message-sender-header"
              className="text-secondary-accent-surface-foreground/80 mb-1.5 flex items-center gap-1.5 text-[11px] font-medium"
            >
              <span
                className="text-secondary-accent inline-flex h-3.5 shrink-0 items-center text-[11px] font-normal leading-none tracking-tight select-none"
                style={{ fontFamily: "var(--font-brand)" }}
                aria-hidden="true"
              >
                AA
              </span>
              <span className="text-secondary-accent-surface-foreground/75 shrink-0 font-mono text-[10.5px]">
                {peerSender.sessionId}
              </span>
              <span className="opacity-45" aria-hidden="true">·</span>
              <span className="truncate text-secondary-accent-surface-foreground/95">
                {formatTitleLabel(peerSender.title)}
              </span>
            </div>
          )}
          <div
            ref={bodyRef}
            data-slot="user-message-body"
            data-folded={folded ? "true" : "false"}
            style={
              folded
                ? {
                    maxHeight: `${USER_MESSAGE_FOLD_PX}px`,
                    maskImage: "linear-gradient(to bottom, black calc(100% - 3rem), transparent 100%)",
                    WebkitMaskImage: "linear-gradient(to bottom, black calc(100% - 3rem), transparent 100%)",
                  }
                : undefined
            }
            className={cn("min-w-0 break-words", folded && "overflow-hidden")}
          >
            {item.messages.map((message) =>
              message.text !== "" ? (
                <div key={message.id} className="flex flex-col gap-1.5">
                  <PlainText text={message.text} className="leading-[21px]" />
                </div>
              ) : null,
            )}
          </div>

          {overflows && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((current) => !current)}
              className="text-muted-foreground hover:text-foreground mt-1.5 inline-flex items-center gap-1 self-start text-xs font-medium transition-colors"
            >
              {expanded ? (
                <>
                  <ChevronUpIcon className="size-3.5" />
                  <span>Show less</span>
                </>
              ) : (
                <>
                  <ChevronDownIcon className="size-3.5" />
                  <span>Show more</span>
                </>
              )}
            </button>
          )}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        {userTimestamp !== undefined && userTimestamp > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <time
                  dateTime={new Date(userTimestamp).toISOString()}
                  className="text-muted-foreground/60 cursor-default text-[11px] tabular-nums"
                />
              }
            >
              {formatFriendlyRelativeTime(userTimestamp, now)}
            </TooltipTrigger>
            <TooltipContent>{formatFullTime(userTimestamp)}</TooltipContent>
          </Tooltip>
        )}
        <div
          data-slot="user-message-actions"
          className="flex items-center justify-end gap-0.5"
        >
        {item.runId !== null && observation !== undefined && (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Rewind"
                    className={ACTION_BTN_CLASS}
                    disabled={!canModify}
                    onClick={() => onRewind(item)}
                  />
                }
              >
                <RotateCcwIcon className="size-3.5" />
                <span className="sr-only">Rewind</span>
              </TooltipTrigger>
              <TooltipContent>Rewind</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Edit"
                    className={ACTION_BTN_CLASS}
                    disabled={!canModify}
                    onClick={() => {
                      setDraftText(fullText)
                      setEditing(true)
                    }}
                  />
                }
              >
                <PencilIcon className="size-3.5" />
                <span className="sr-only">Edit</span>
              </TooltipTrigger>
              <TooltipContent>Edit</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Fork"
                    className={ACTION_BTN_CLASS}
                    disabled={!canForkTurn}
                    onClick={() => onFork(item)}
                  />
                }
              >
                <GitForkIcon className="size-3.5" />
                <span className="sr-only">Fork</span>
              </TooltipTrigger>
              <TooltipContent>Fork</TooltipContent>
            </Tooltip>
          </>
        )}

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={isCopied ? "Copied" : "Copy"}
                className={ACTION_BTN_CLASS}
                onClick={() => copyToClipboard(fullText)}
              />
            }
          >
            {isCopied ? <CheckIcon className="size-3.5" /> : <ClaudeCopyIcon className="size-4" />}
            <span className="sr-only">{isCopied ? "Copied" : "Copy"}</span>
          </TooltipTrigger>
          <TooltipContent>{isCopied ? "Copied" : "Copy"}</TooltipContent>
        </Tooltip>
        </div>
      </div>
    </div>
  )
})

const INITIAL_CHAT_WINDOW = 60
const CHAT_WINDOW_STEP = 60

const isVisibleChatItem = (item: Item): boolean =>
  item.kind === "user" || item.kind === "agent" || (item.kind === "questions" && item.open)

export const ChatView = ({
  projection,
  observation,
  pendingUploads = [],
  onRewind,
  onEdit,
  onFork,
  onInspectModelCall,
  onOpenParentSession,
  onOpenArtifact,
  onOpenWindowTarget,
  elasticRoomPx = 0,
  scrollerRef,
  runProgrammaticScroll,
  hasOlderHistory = false,
  loadingOlder = false,
  onLoadOlder,
  ensureAnchorVisible = null,
}: {
  readonly projection: SessionProjection
  readonly observation: SessionObservation | undefined
  readonly pendingUploads?: ReadonlyArray<PendingUploadMessage>
  readonly onRewind: (item: UserItem) => void
  readonly onEdit?: (item: UserItem, text: string) => Promise<boolean>
  readonly onFork: (item: UserItem) => void
  readonly onInspectModelCall?: (modelCallId: string) => void
  readonly onOpenParentSession?: (target: ParentSessionNavigation) => void
  readonly onOpenArtifact?: (artifact: ArtifactItem) => void
  readonly onOpenWindowTarget?: (target: SessionWindowTarget) => void
  readonly elasticRoomPx?: number
  readonly scrollerRef?: RefObject<HTMLDivElement | null>
  readonly runProgrammaticScroll?: (fn: (el: HTMLDivElement) => void) => void
  readonly hasOlderHistory?: boolean
  readonly loadingOlder?: boolean
  readonly onLoadOlder?: () => void
  readonly ensureAnchorVisible?: string | null
}) => {
  const [now, setNow] = useState(() => Date.now())
  const [modHeld, setModHeld] = useState(false)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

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

  const chatItems = useMemo(() => projection.items.filter(isVisibleChatItem), [projection.items])
  const getItemKey = useCallback(
    (item: Item) => (item.kind === "user" ? (item.messages[0]?.id ?? item.id) : item.id),
    [],
  )
  const ensureVisibleIndex = useMemo(() => {
    if (ensureAnchorVisible === null) return -1
    return chatItems.findIndex((item) => {
      if (item.kind !== "user") return false
      const stableId = item.messages[0]?.id ?? item.id
      const anchor = item.runId ?? stableId
      return anchor === ensureAnchorVisible || stableId === ensureAnchorVisible || item.id === ensureAnchorVisible
    })
  }, [chatItems, ensureAnchorVisible])

  const { visibleItems, hasMoreAbove, topSentinelRef, loadMore } = useTailWindow({
    sessionKey: projection.sessionId,
    items: chatItems,
    getKey: getItemKey,
    initialWindow: INITIAL_CHAT_WINDOW,
    step: CHAT_WINDOW_STEP,
    scrollerRef,
    runProgrammaticScroll,
    hasOlderRemote: hasOlderHistory,
    loadingOlderRemote: loadingOlder,
    onLoadOlderRemote: onLoadOlder,
    ensureVisibleIndex,
  })

  return (
    <div data-slot="chat-transcript" className="mx-auto flex w-full max-w-3xl flex-col px-4 pt-6 pb-4">
      <div className="flex flex-col gap-3">
        {hasMoreAbove && (
          <div
            ref={topSentinelRef}
            data-slot="history-top-sentinel"
            className="text-muted-foreground flex items-center justify-center py-2 text-xs"
          >
            {loadingOlder ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2Icon className="size-3.5 animate-spin" />
                Loading earlier messages…
              </span>
            ) : (
              <button
                type="button"
                onClick={loadMore}
                className="hover:text-foreground rounded-md px-2.5 py-1 transition-colors"
              >
                Load earlier messages
              </button>
            )}
          </div>
        )}
        {visibleItems.map((item) => {
          if (item.kind === "user") {
            const stableMessageId = item.messages[0]?.id ?? item.id
            return (
              <UserBubble
                key={stableMessageId}
                sessionId={projection.sessionId}
                item={item}
                now={now}
                observation={observation}
                activeRunId={projection.runId}
                modHeld={modHeld}
                onRewind={onRewind}
                onEdit={onEdit}
                onFork={onFork}
                onOpenParentSession={onOpenParentSession}
                onOpenArtifact={onOpenArtifact}
              />
            )
          }
          if (item.kind === "agent") {
            return (
              <AgentBlock
                key={item.id}
                item={item}
                now={now}
                modHeld={modHeld}
                onInspectModelCall={onInspectModelCall}
                onOpenWindowTarget={onOpenWindowTarget}
              />
            )
          }
          return null
        })}
        {pendingUploads.map((entry) => (
          <div
            key={entry.id}
            data-slot="pending-upload-message"
            data-user-message-id={entry.id}
            className="flex w-full flex-col items-end gap-2"
          >
            {entry.attachments.length > 0 && (
              <ChatAttachmentPreviews
                pendingAttachments={entry.attachments}
                onOpenArtifact={onOpenArtifact}
              />
            )}
            {entry.text.trim() !== "" && (
              <div
                data-slot="user-message-bubble"
                data-sender-kind="human"
                className="bg-tint text-foreground border-border/70 flex max-w-[85%] flex-col rounded-[12px] border px-4 py-3 font-sans text-[15px] leading-[21px]"
              >
                <PlainText text={entry.text} className="leading-[21px]" />
              </div>
            )}
          </div>
        ))}
      </div>
      <div
        aria-hidden="true"
        data-slot="chat-extra-space"
        style={elasticRoomPx !== undefined && elasticRoomPx > 0 ? { minHeight: `${elasticRoomPx}px` } : undefined}
        className="shrink-0"
      />
    </div>
  )
}
