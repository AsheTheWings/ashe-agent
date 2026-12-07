import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CornerDownLeftIcon,
  GripVerticalIcon,
  Loader2Icon,
  PaperclipIcon,
  PencilIcon,
  PlayIcon,
  RotateCcwIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react"
import {
  ErrorCode,
  type InputMode,
  type Model,
  type PathCompletionItem,
  type RetainedAttachmentRef,
  type RetryReason,
  type SessionObservation,
  type Title,
  type TitleSettings,
} from "@ashe-agent/protocol"
import { cn } from "cn"
import { toast } from "sonner"
import { useClient, useClientState } from "@/app/client-context.tsx"
import { Button } from "@/components/ui/button.tsx"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import { ProtocolError } from "@/session/connection.ts"
import { defaultEffort, titleNamed } from "@/session/efforts.ts"
import type { PendingInput, QuestionsItem, SessionProjection } from "@/session/projection.ts"
import { ArtifactPreviewModal, type ArtifactItem } from "./ArtifactsPanel.tsx"
import { AttachmentFallbackBody } from "./attachment-artwork.tsx"
import {
  AgentQuestion,
  ImageLightbox,
  PdfTileCard,
  Permissions,
  reportDraftFailure,
  transparentImageBackingStyle,
  type LightboxImageItem,
  type PendingChatAttachment,
} from "./blocks.tsx"
import type { PendingUploadMessage } from "./ChatView.tsx"
import type { Draft, DraftAttachment, DraftRecord, DraftStore, Submission } from "./drafts.ts"
import { ClaudeArrowUpIcon, ClaudePlusIcon, ClaudeSendIcon, ClaudeStopIcon } from "./icons.tsx"
import {
  applyAtCompletion,
  extractAtCompletionToken,
  parsePastedHostPaths,
  type AtCompletionToken,
} from "./path-input.ts"
import { PathAutocompletePopup } from "./PathAutocompletePopup.tsx"
import {
  aliasCachedPdfDocument,
  getCachedPdfThumbnail,
  isPdfAttachment,
  preloadPdfJs,
  renderPdfThumbnail,
  retainedPdfThumbnailCacheKey,
  seedPdfThumbnail,
} from "./pdf-preview.ts"
import {
  formatBytes,
  formatPrimaryClickModifier,
  formatTitleLabel,
  isApplePlatform,
  randomId,
  type ShortcutPreferences,
} from "./types.ts"

export type InputComposerNotificationReport = {
  readonly statusText: string | null
  readonly statusTimestamp: number
  readonly storageError: string | null
  readonly storageErrorTimestamp: number
  readonly unacceptedSubmissions: ReadonlyArray<{
    readonly submission: Submission
    readonly onRestore: () => void
  }>
  readonly inTabRecoverables: ReadonlyArray<{
    readonly draft: Draft
    readonly onUse: () => void
  }>
  readonly onCopyDraft: () => void
}

export const MAX_MESSAGE_ATTACHMENTS = 20

const GLOBAL_SUBMIT_OVERLAY_SELECTOR =
  "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']"

const GLOBAL_SUBMIT_EDITABLE_SELECTOR =
  "input, textarea, select, [contenteditable='true'], [contenteditable=''], [role='textbox'], [role='combobox']"

const GLOBAL_SUBMIT_LINK_SELECTOR = "a, [role='link']"

const GLOBAL_SUBMIT_INTERACTIVE_SELECTOR =
  `${GLOBAL_SUBMIT_EDITABLE_SELECTOR}, button, a, summary, [role='button'], [role='link'], [role='menuitem'], [role='option'], [role='tab'], [role='checkbox'], [role='radio'], [role='switch']`

const asClosestTarget = (
  target: EventTarget | null,
): { readonly closest: (selector: string) => Element | null } | null =>
  target !== null && typeof (target as { closest?: unknown }).closest === "function"
    ? (target as unknown as { readonly closest: (selector: string) => Element | null })
    : null

/** Decides whether a window-level Enter or Ctrl/Cmd+Enter keydown outside the composer should submit. */
export const shouldTriggerGlobalComposerSubmit = (
  event: Pick<
    KeyboardEvent,
    "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "defaultPrevented" | "isComposing" | "target"
  >,
  composerTextarea: HTMLTextAreaElement | null,
  doc: Pick<Document, "querySelector"> | null,
  apple = isApplePlatform(),
): { readonly trigger: true; readonly secondaryPressed: boolean } | { readonly trigger: false } => {
  if (event.defaultPrevented || event.isComposing || event.key !== "Enter" || event.shiftKey || event.altKey) {
    return { trigger: false }
  }
  if (!apple && event.metaKey) return { trigger: false }
  const secondaryPressed = apple ? event.metaKey || event.ctrlKey : event.ctrlKey
  if (composerTextarea !== null && event.target === composerTextarea) return { trigger: false }
  if (doc !== null && doc.querySelector(GLOBAL_SUBMIT_OVERLAY_SELECTOR) !== null) return { trigger: false }
  const target = asClosestTarget(event.target)
  if (target !== null) {
    if (target.closest(GLOBAL_SUBMIT_EDITABLE_SELECTOR) !== null) return { trigger: false }
    if (!secondaryPressed && target.closest(GLOBAL_SUBMIT_INTERACTIVE_SELECTOR) !== null) return { trigger: false }
    if (secondaryPressed && target.closest(GLOBAL_SUBMIT_LINK_SELECTOR) !== null) return { trigger: false }
  }
  return { trigger: true, secondaryPressed }
}

type AttachmentPreviewMeta = {
  readonly objectUrl?: string
  readonly pdfThumbnailUrl?: string
  readonly pdfThumbnailLoading?: boolean
  readonly pdfPageCount?: number
  readonly naturalWidth?: number
  readonly naturalHeight?: number
  readonly lineCount?: number
}

const formatEffortLabel = (value: string | null): string | null => {
  if (value === null || value === "") return null
  return value.charAt(0).toUpperCase() + value.slice(1)
}

const isImageAttachment = (attachment: Pick<DraftAttachment, "mediaType" | "name">): boolean =>
  /^image\/(png|jpe?g|webp|gif|avif|bmp|svg\+xml)$/i.test(attachment.mediaType) ||
  /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(attachment.name)

const isTextLikeFile = (file: File): boolean =>
  file.type.startsWith("text/") ||
  /^(application\/(json|xml|javascript|typescript|x-yaml))$/i.test(file.type) ||
  /\.(txt|md|markdown|json|ya?ml|toml|csv|ts|tsx|js|jsx|py|rs|go|sh|css|html|xml|sql|log)$/i.test(file.name)

const AttachmentTile = ({
  attachment,
  preview,
  onPreview,
  onRemove,
  onReupload,
}: {
  readonly attachment: DraftAttachment
  readonly preview: AttachmentPreviewMeta | undefined
  readonly onPreview?: (() => void) | undefined
  readonly onRemove: () => void
  readonly onReupload: () => void
}) => {
  const isImg = isImageAttachment(attachment)
  const isPdf = !isImg && isPdfAttachment(attachment.mediaType, attachment.name)
  const isPending = attachment.state === "preparing"
  const needsAttention = attachment.state === "failed" || attachment.state === "expired"
  const subtitle = isPending
    ? "Uploading…"
    : attachment.state === "failed"
      ? attachment.failure ?? "Upload failed"
      : attachment.state === "expired"
        ? "Expired"
        : preview?.pdfPageCount !== undefined
          ? `${preview.pdfPageCount} ${preview.pdfPageCount === 1 ? "page" : "pages"}`
          : preview?.lineCount !== undefined
            ? `${preview.lineCount.toLocaleString()} ${preview.lineCount === 1 ? "line" : "lines"}`
            : attachment.size > 0
              ? formatBytes(attachment.size)
              : undefined

  return (
    <div
      data-slot="attachment-tile"
      data-kind={isImg ? "image" : isPdf ? "pdf" : "document"}
      data-state={isPending ? "pending" : needsAttention ? "error" : "ready"}
      aria-busy={isPending ? "true" : undefined}
      className="group/tile relative isolate size-[120px] shrink-0 rounded-[10px]"
    >
      {isImg ? (
        <div
          className={cn(
            "bg-card relative flex size-full items-center justify-center overflow-hidden rounded-[10px] border border-border/80 shadow-xs transition-colors hover:border-ring/60",
            needsAttention && "border-destructive/60",
          )}
          title={attachment.name}
        >
          {preview?.objectUrl !== undefined ? (
            <button
              type="button"
              aria-label={`Preview ${attachment.name}`}
              disabled={isPending || onPreview === undefined}
              onClick={onPreview}
              className={cn(
                "focus-visible:ring-ring relative flex size-full items-center justify-center overflow-hidden rounded-[inherit] p-0 outline-none focus-visible:ring-2",
                !isPending && onPreview !== undefined && "cursor-zoom-in",
              )}
            >
              <img
                src={preview.objectUrl}
                alt={attachment.name}
                style={transparentImageBackingStyle(6)}
                className={cn(
                  "max-h-full max-w-full h-auto w-auto rounded-[6px] object-contain transition-opacity duration-200",
                  isPending ? "opacity-50" : "opacity-100",
                )}
              />
            </button>
          ) : (
            <AttachmentFallbackBody
              name={attachment.name}
              mediaType={attachment.mediaType || "image/png"}
              subtitle={subtitle}
              subtitleDestructive={attachment.state === "failed"}
              className={isPending ? "opacity-75" : undefined}
            />
          )}

          {isPending && (
            <span aria-hidden="true" className="attachment-shimmer pointer-events-none absolute inset-0 rounded-[inherit]" />
          )}

          {needsAttention && (
            <div className="bg-background/85 absolute inset-x-1.5 bottom-1.5 flex items-center justify-between gap-1 rounded-md px-1.5 py-1 text-[10px] backdrop-blur-xs">
              <span className="text-destructive inline-flex items-center gap-1 truncate font-medium" title={attachment.failure}>
                <AlertTriangleIcon className="size-3 shrink-0" />
                {attachment.state === "expired" ? "Expired" : "Failed"}
              </span>
              <button
                type="button"
                className="text-primary shrink-0 font-medium underline underline-offset-2"
                onClick={onReupload}
              >
                Retry
              </button>
            </div>
          )}
        </div>
      ) : isPdf ? (
        <div className="relative size-full">
          <PdfTileCard
            name={attachment.name}
            thumbnailUrl={preview?.pdfThumbnailUrl}
            thumbnailLoading={preview?.pdfThumbnailLoading === true}
            pending={isPending}
            showPendingPreview
            needsAttention={needsAttention}
            onClick={onPreview}
            ariaLabel={`Preview ${attachment.name}`}
          />
          {needsAttention && (
            <div className="bg-background/85 absolute inset-x-1.5 bottom-1.5 flex items-center justify-between gap-1 rounded-md px-1.5 py-1 text-[10px] backdrop-blur-xs">
              <span className="text-destructive inline-flex items-center gap-1 truncate font-medium" title={attachment.failure}>
                <AlertTriangleIcon className="size-3 shrink-0" />
                {attachment.state === "expired" ? "Expired" : "Failed"}
              </span>
              <button
                type="button"
                className="text-primary shrink-0 font-medium underline underline-offset-2"
                onClick={onReupload}
              >
                Retry
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          className={cn(
            "bg-card hover:border-ring/60 relative flex size-full flex-col overflow-hidden rounded-[10px] border border-border/80 text-start shadow-xs transition-colors",
            needsAttention && "border-destructive/60",
          )}
          title={attachment.failure ? `${attachment.name} — ${attachment.failure}` : attachment.name}
        >
          <AttachmentFallbackBody
            name={attachment.name}
            mediaType={attachment.mediaType}
            subtitle={subtitle}
            subtitleDestructive={attachment.state === "failed"}
            className={isPending ? "opacity-75" : undefined}
            badgeTrailing={
              needsAttention ? (
                <button
                  type="button"
                  className="text-primary shrink-0 text-[10px] font-medium underline underline-offset-2"
                  onClick={onReupload}
                >
                  Re-upload
                </button>
              ) : undefined
            }
          />

          {isPending && (
            <span aria-hidden="true" className="attachment-shimmer pointer-events-none absolute inset-0 rounded-[inherit]" />
          )}
        </div>
      )}

      <button
        type="button"
        aria-label={`Remove ${attachment.name}`}
        onClick={onRemove}
        className={cn(
          "bg-popover text-muted-foreground hover:text-foreground border-border absolute -end-2 -top-2 z-10 inline-flex size-5 items-center justify-center rounded-full border shadow-xs outline-none transition-opacity focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring",
          needsAttention ? "opacity-100" : "opacity-0 group-hover/tile:opacity-100 [@media(hover:none)]:opacity-100",
        )}
      >
        <XIcon className="size-3" />
      </button>
    </div>
  )
}

const AttachmentsStrip = ({
  sessionId,
  attachments,
  previews,
  localFiles,
  onRemove,
  onReupload,
}: {
  readonly sessionId: string | null
  readonly attachments: ReadonlyArray<DraftAttachment>
  readonly previews: ReadonlyMap<string, AttachmentPreviewMeta>
  readonly localFiles: ReadonlyMap<string, File>
  readonly onRemove: (attachment: DraftAttachment) => void
  readonly onReupload: (attachment: DraftAttachment) => void
}) => {
  const rowRef = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false })
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const [pdfModalArtifact, setPdfModalArtifact] = useState<ArtifactItem | null>(null)

  const previewableImages = useMemo<ReadonlyArray<{ readonly uploadId: string; readonly item: LightboxImageItem }>>(
    () =>
      attachments.flatMap((attachment) => {
        if (!isImageAttachment(attachment)) return []
        const meta =
          previews.get(attachment.uploadId) ??
          (attachment.stagingUploadId !== undefined ? previews.get(attachment.stagingUploadId) : undefined)
        if (meta?.objectUrl === undefined) return []
        return [
          {
            uploadId: attachment.uploadId,
            item: {
              key: attachment.uploadId,
              name: attachment.name,
              url: meta.objectUrl,
              downloadable: false,
            },
          },
        ]
      }),
    [attachments, previews],
  )

  const updateFade = useCallback(() => {
    const el = rowRef.current
    if (el === null) return
    const left = el.scrollLeft > 4
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4
    setFade((current) => (current.left === left && current.right === right ? current : { left, right }))
  }, [])

  useLayoutEffect(() => {
    updateFade()
    const el = rowRef.current
    if (el === null || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(updateFade)
    observer.observe(el)
    return () => observer.disconnect()
  }, [attachments.length, updateFade])

  const maskImage =
    fade.left && fade.right
      ? "linear-gradient(to right, transparent, black 28px, black calc(100% - 28px), transparent)"
      : fade.right
        ? "linear-gradient(to right, black, black calc(100% - 28px), transparent)"
        : fade.left
          ? "linear-gradient(to right, transparent, black 28px, black)"
          : undefined

  return (
    <div className="px-1 pt-1 pb-1.5">
      <div
        ref={rowRef}
        data-slot="composer-attachments"
        onScroll={updateFade}
        style={maskImage === undefined ? undefined : { maskImage, WebkitMaskImage: maskImage }}
        className="scrollbar-compact -m-2 -mt-2.5 -me-2.5 flex items-end gap-2 overflow-x-auto overscroll-x-contain p-2 pt-2.5 pe-2.5 pb-1.5"
      >
        {attachments.map((attachment) => {
          const meta =
            previews.get(attachment.uploadId) ??
            (attachment.stagingUploadId !== undefined ? previews.get(attachment.stagingUploadId) : undefined)
          const imageIdx = previewableImages.findIndex((entry) => entry.uploadId === attachment.uploadId)
          const localFile =
            localFiles.get(attachment.uploadId) ??
            (attachment.stagingUploadId !== undefined ? localFiles.get(attachment.stagingUploadId) : undefined)
          const isPdf = !isImageAttachment(attachment) && isPdfAttachment(attachment.mediaType, attachment.name)

          const onPreview =
            imageIdx >= 0
              ? () => setLightboxIndex(imageIdx)
              : isPdf && localFile !== undefined
                ? () =>
                    setPdfModalArtifact({
                      id: `draft-pdf:${attachment.stagingUploadId ?? attachment.uploadId}`,
                      kind: "document",
                      title: attachment.name,
                      mediaType: attachment.mediaType || "application/pdf",
                      byteLength: localFile.size,
                      source: { kind: "blob", blob: localFile },
                    })
                : isPdf && attachment.attachment !== undefined && attachment.stagingUploadId === undefined && sessionId !== null
                  ? () =>
                      setPdfModalArtifact({
                        id: retainedPdfThumbnailCacheKey(
                          sessionId,
                          attachment.attachment!.contentId,
                          attachment.attachment!.attachmentId,
                        ),
                        kind: "document",
                        title: attachment.name,
                        mediaType: attachment.mediaType || "application/pdf",
                        source: {
                          kind: "retained",
                          sessionId,
                          contentId: attachment.attachment!.contentId,
                          referenceId: attachment.attachment!.attachmentId,
                        },
                      })
                  : undefined

          return (
            <AttachmentTile
              key={attachment.uploadId}
              attachment={attachment}
              preview={meta}
              onPreview={onPreview}
              onRemove={() => onRemove(attachment)}
              onReupload={() => onReupload(attachment)}
            />
          )
        })}
      </div>

      {lightboxIndex !== null && previewableImages.length > 0 && (
        <ImageLightbox
          images={previewableImages.map((entry) => entry.item)}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}

      {pdfModalArtifact !== null && (
        <ArtifactPreviewModal artifact={pdfModalArtifact} onClose={() => setPdfModalArtifact(null)} />
      )}
    </div>
  )
}

const ModelAndEffortPicker = ({
  models,
  defaultModelId,
  model,
  effort,
  onSelectModel,
  side = "top",
}: {
  readonly models: ReadonlyArray<Model>
  readonly defaultModelId: string | null
  readonly model: string | null
  readonly effort: string | null
  readonly onSelectModel: (modelId: string, effort: string | null) => void
  readonly side?: "top" | "bottom"
}) => {
  const [open, setOpen] = useState(false)
  const lastPointerTypeRef = useRef<string>("mouse")
  const selected = models.find((candidate) => candidate.id === model)
  const efforts = selected?.reasoningEfforts ?? []
  const inheritedEffort = selected !== undefined ? defaultEffort(selected) : null
  const effectiveEffort = effort ?? inheritedEffort
  const displayName = selected?.name ?? (models.length === 0 || model === null ? "No model" : model)
  const displayEffort = efforts.length > 0 ? formatEffortLabel(effectiveEffort) : null

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={displayEffort === null ? `Model: ${displayName}` : `Model: ${displayName} ${displayEffort}`}
            className="hover:bg-accent/70 focus-visible:ring-ring/50 inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md px-2 text-xs leading-5 outline-none transition-colors focus-visible:ring-2"
          />
        }
      >
        <span className={cn("min-w-0 truncate font-medium", selected === undefined ? "text-muted-foreground" : "text-foreground")}>
          {displayName}
        </span>
        {displayEffort !== null && (
          <span className="text-muted-foreground shrink-0 font-normal">{displayEffort}</span>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side={side} sideOffset={6} className="w-72 rounded-xl p-1 shadow-lg">
        <div className="scrollbar-compact max-h-64 overflow-y-auto">
          {models.length === 0 ? (
            <p className="text-muted-foreground px-2.5 py-2 text-xs">No models configured</p>
          ) : (
            models.map((candidate) => {
              const active = model === candidate.id
              const isDefaultModel = candidate.id === defaultModelId
              const candidateEfforts = candidate.reasoningEfforts
              const modelLabel = (
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-xs font-medium text-foreground">{candidate.name}</span>
                    {isDefaultModel && <span className="text-muted-foreground shrink-0 text-[11px]">default</span>}
                  </span>
                  <span className="text-muted-foreground block truncate font-mono text-[11px]">{candidate.id}</span>
                </span>
              )
              if (candidateEfforts.length === 0) {
                return (
                  <DropdownMenuItem
                    key={candidate.id}
                    className="flex items-start justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs"
                    onClick={() => onSelectModel(candidate.id, null)}
                  >
                    {modelLabel}
                    {active && <CheckIcon className="text-ring! **:text-ring! mt-0.5 size-3.5 shrink-0" />}
                  </DropdownMenuItem>
                )
              }
              const candidateInheritedEffort = defaultEffort(candidate)
              return (
                <DropdownMenuSub key={candidate.id}>
                  <DropdownMenuSubTrigger
                    className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs [&_svg:not([class*='size-'])]:size-3.5"
                    onPointerDown={(event) => {
                      lastPointerTypeRef.current = event.pointerType
                    }}
                    onClick={(event) => {
                      if (event.detail > 0 && lastPointerTypeRef.current === "mouse") {
                        onSelectModel(candidate.id, null)
                        setOpen(false)
                      }
                    }}
                  >
                    {modelLabel}
                    {active && <CheckIcon className="text-ring! **:text-ring! size-3.5 shrink-0" />}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent side="right" sideOffset={6} className="w-52 rounded-xl p-1 shadow-lg">
                    <p className="text-muted-foreground px-2.5 pt-1.5 pb-1.5 text-[11px] leading-snug">
                      Higher effort means more thorough responses, but takes longer.
                    </p>
                    {candidateEfforts.map((choice) => {
                      const isInherited = choice === candidateInheritedEffort
                      const isActive = active && effectiveEffort === choice
                      return (
                        <DropdownMenuItem
                          key={choice}
                          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs"
                          onClick={() => onSelectModel(candidate.id, isInherited ? null : choice)}
                        >
                          <span className="flex items-center gap-1.5">
                            <span>{formatEffortLabel(choice)}</span>
                            {isInherited && <span className="text-muted-foreground text-[11px]">default</span>}
                          </span>
                          {isActive && <CheckIcon className="text-ring! **:text-ring! size-3.5 shrink-0" />}
                        </DropdownMenuItem>
                      )
                    })}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )
            })
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Chooses the single right-hand composer action: Stop while a turn runs unless a ready submission replaces it. */
/** Returns true only for submission states that require user attention or recovery. */
export const isActionableSubmissionState = (state: Submission["state"]): boolean =>
  state === "rejected" || state === "unknown"

/** Grace window before showing PendingInputQueue on empty->non-empty transitions so idle sends never flash. */
export const PENDING_QUEUE_REVEAL_DELAY_MS = 200

export const OPTIMISTIC_PENDING_INPUT_PREFIX = "optimistic:"

export const isOptimisticPendingInput = (entry: Pick<PendingInput, "inputId">): boolean =>
  entry.inputId.startsWith(OPTIMISTIC_PENDING_INPUT_PREFIX)

const EMPTY_PENDING_INPUTS: ReadonlyArray<PendingInput> = []
const EMPTY_TITLE_SETTINGS: Readonly<Record<string, TitleSettings>> = {}

/**
 * Decides whether revealing a newly non-empty pending input queue should wait briefly.
 * Already-visible queues and while-running pending entries (`steer` or `queue`) show
 * immediately; idle sends wait briefly so immediate admission never flashes the banner.
 */
export const shouldDelayPendingQueueReveal = ({
  wasVisible,
  inputs,
  isRunning,
}: {
  readonly wasVisible: boolean
  readonly inputs: ReadonlyArray<PendingInput>
  readonly isRunning: boolean
}): boolean => {
  if (wasVisible || inputs.length === 0) return false
  return !isRunning
}

/**
 * Returns true when an outgoing submission will enter PendingInputQueue rather than starting
 * an immediate idle turn, so the composer can show an optimistic queue entry on Frame 0.
 */
export const shouldShowOptimisticPendingQueueEntry = ({
  isRunning,
  effectiveMode,
  pendingCount,
}: {
  readonly isRunning: boolean
  readonly effectiveMode: InputMode
  readonly pendingCount: number
}): boolean => isRunning || effectiveMode === "queue" || pendingCount > 0

/**
 * Merges optimistic in-flight submissions with harness-backed pending inputs, deduplicating by
 * `submissionId` and coalescing optimistic `steer` submissions into any existing `steer` entry.
 */
export const mergePendingInputs = (
  serverPending: ReadonlyArray<PendingInput>,
  optimisticPending: ReadonlyArray<PendingInput>,
): ReadonlyArray<PendingInput> => {
  if (optimisticPending.length === 0) return serverPending
  const settledSubmissions = new Set(
    serverPending.flatMap((entry) => (entry.submissionId === undefined ? [] : [entry.submissionId])),
  )
  const merged: Array<PendingInput> = [...serverPending]
  for (const candidate of optimisticPending) {
    if (candidate.submissionId !== undefined && settledSubmissions.has(candidate.submissionId)) continue
    if (candidate.mode === "steer") {
      const existingIdx = merged.findIndex((entry) => entry.mode === "steer")
      if (existingIdx >= 0) {
        const existing = merged[existingIdx]!
        const mergedText =
          existing.text.trim() === ""
            ? candidate.text
            : candidate.text.trim() === ""
              ? existing.text
              : `${existing.text}\n\n${candidate.text}`
        const seen = new Set((existing.attachments ?? []).map((attachment) => attachment.attachmentId))
        const mergedAttachments = [
          ...(existing.attachments ?? []),
          ...(candidate.attachments ?? []).filter((attachment) => !seen.has(attachment.attachmentId)),
        ]
        merged[existingIdx] = {
          ...existing,
          text: mergedText,
          ...(mergedAttachments.length === 0 ? {} : { attachments: mergedAttachments }),
        }
        continue
      }
    }
    merged.push(candidate)
  }
  return merged.sort((a, b) => {
    if (a.mode !== b.mode) return a.mode === "steer" ? -1 : 1
    const orderDiff = (a.order ?? a.seq) - (b.order ?? b.seq)
    return orderDiff !== 0 ? orderDiff : a.seq - b.seq
  })
}

/**
 * Shows an optimistic uploading message in Chat only when the submission will enter Chat
 * immediately (idle session, empty pending queue, not queued). Queued inputs and inputs
 * sent behind an active turn or non-empty queue wait in PendingInputQueue instead.
 */
export const shouldShowOptimisticPendingUpload = ({
  hasInFlightUploads,
  isRunning,
  effectiveMode,
  pendingCount,
}: {
  readonly hasInFlightUploads: boolean
  readonly isRunning: boolean
  readonly effectiveMode: InputMode
  readonly pendingCount: number
}): boolean => hasInFlightUploads && !isRunning && effectiveMode !== "queue" && pendingCount === 0

export const composerPrimaryAction = ({
  isRunning,
  stopping,
  canSend,
  editing = false,
}: {
  readonly isRunning: boolean
  readonly stopping: boolean
  readonly canSend: boolean
  readonly editing?: boolean
}): "stop" | "send" => (!editing && isRunning && (stopping || !canSend) ? "stop" : "send")

const QueueModeTag = ({ mode }: { readonly mode: InputMode }) => (
  <span
    className={cn(
      "inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
      mode === "steer" ? "bg-primary/12 text-primary" : "bg-muted text-muted-foreground",
    )}
  >
    {mode === "steer" ? "Steer" : "Queue"}
  </span>
)

const previewQueueText = (entry: PendingInput): string => {
  const collapsed = entry.text.replace(/\s+/g, " ").trim()
  if (collapsed !== "") return collapsed
  const count = entry.attachments?.length ?? 0
  return count > 0 ? `${count} attachment${count === 1 ? "" : "s"}` : "(empty)"
}

export type PendingDropPosition = "before" | "after"

/**
 * Computes the reordered pending-input id list when moving `sourceId` before or after `targetId`
 * within the same mode, or `null` when the move is invalid or leaves the order unchanged.
 */
export const computeReorderedPendingIds = (
  inputs: ReadonlyArray<Pick<PendingInput, "inputId" | "mode">>,
  sourceId: string,
  targetId: string,
  position: PendingDropPosition,
): ReadonlyArray<string> | null => {
  if (sourceId === targetId) return null
  const source = inputs.find((entry) => entry.inputId === sourceId)
  const target = inputs.find((entry) => entry.inputId === targetId)
  if (source === undefined || target === undefined || source.mode !== target.mode) return null
  const sameMode = inputs.filter((entry) => entry.mode === source.mode).map((entry) => entry.inputId)
  const fromIdx = sameMode.indexOf(sourceId)
  const targetIdx = sameMode.indexOf(targetId)
  if (fromIdx < 0 || targetIdx < 0) return null
  const rawInsertIdx = position === "before" ? targetIdx : targetIdx + 1
  if (rawInsertIdx === fromIdx || rawInsertIdx === fromIdx + 1) return null
  const reorderedMode = [...sameMode]
  const [moved] = reorderedMode.splice(fromIdx, 1)
  const insertIdx = rawInsertIdx > fromIdx ? rawInsertIdx - 1 : rawInsertIdx
  reorderedMode.splice(insertIdx, 0, moved!)
  const nextOrder: Array<string> = []
  let modeCursor = 0
  for (const entry of inputs) {
    if (entry.mode === source.mode) {
      nextOrder.push(reorderedMode[modeCursor++]!)
    } else {
      nextOrder.push(entry.inputId)
    }
  }
  return nextOrder
}

/** Harness-backed pending steer/queue strip rendered inside InputComposerBanner (or standalone). */
export const PendingInputQueue = ({
  inputs,
  editingInputId,
  busyInputId,
  paused = false,
  isRunning = false,
  embedded = false,
  onSendNow,
  onEdit,
  onCancelEdit,
  onDelete,
  onReorder,
  defaultExpanded = false,
}: {
  readonly inputs: ReadonlyArray<PendingInput>
  readonly editingInputId: string | null
  readonly busyInputId: string | null
  readonly paused?: boolean
  readonly isRunning?: boolean
  readonly embedded?: boolean
  readonly onSendNow?: ((entry: PendingInput) => void) | undefined
  readonly onEdit: (entry: PendingInput) => void
  readonly onCancelEdit?: (() => void) | undefined
  readonly onDelete: (entry: PendingInput) => void
  readonly onReorder?: ((inputIds: ReadonlyArray<string>) => void) | undefined
  readonly defaultExpanded?: boolean
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{
    readonly inputId: string
    readonly position: PendingDropPosition
  } | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (inputs.length === 0 && expanded) setExpanded(false)
  }, [inputs.length, expanded])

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

  if (inputs.length === 0) return null
  const top = inputs[0]!
  const topAttachments = top.attachments?.length ?? 0
  const editingEntry = editingInputId === null ? null : (inputs.find((entry) => entry.inputId === editingInputId) ?? null)
  const canSendNowEntry = (entry: PendingInput): boolean =>
    onSendNow !== undefined && !isOptimisticPendingInput(entry) && (paused || (isRunning && entry.mode === "queue"))
  const modeCounts = {
    steer: inputs.filter((entry) => entry.mode === "steer").length,
    queue: inputs.filter((entry) => entry.mode === "queue").length,
  }

  const moveByStep = (entry: PendingInput, delta: -1 | 1) => {
    if (onReorder === undefined) return
    const sameMode = inputs.filter((candidate) => candidate.mode === entry.mode)
    const idx = sameMode.findIndex((candidate) => candidate.inputId === entry.inputId)
    const target = sameMode[idx + delta]
    if (target === undefined) return
    const nextOrder = computeReorderedPendingIds(
      inputs,
      entry.inputId,
      target.inputId,
      delta < 0 ? "before" : "after",
    )
    if (nextOrder !== null) onReorder(nextOrder)
  }

  const renderSendNowButton = (entry: PendingInput) => {
    const busy = busyInputId === entry.inputId
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              disabled={busy}
              aria-label="Send now"
              onClick={(event) => {
                event.stopPropagation()
                setExpanded(false)
                onSendNow?.(entry)
              }}
              className="text-muted-foreground hover:bg-accent/70 hover:text-foreground inline-flex size-6 items-center justify-center rounded-md transition-colors disabled:opacity-40"
            />
          }
        >
          {busy ? <Loader2Icon className="size-3 animate-spin" /> : <CornerDownLeftIcon className="size-3.5" />}
        </TooltipTrigger>
        <TooltipContent>Send now</TooltipContent>
      </Tooltip>
    )
  }

  const renderRowActions = (entry: PendingInput, showReorder = false) => {
    const busy = busyInputId === entry.inputId
    const disabled = busy || isOptimisticPendingInput(entry)
    const showSendNow = canSendNowEntry(entry)
    return (
      <div className="flex shrink-0 items-center gap-0.5">
        {showReorder && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={`Reorder ${entry.mode} input`}
                  disabled={disabled}
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowUp") {
                      event.preventDefault()
                      event.stopPropagation()
                      moveByStep(entry, -1)
                    } else if (event.key === "ArrowDown") {
                      event.preventDefault()
                      event.stopPropagation()
                      moveByStep(entry, 1)
                    }
                  }}
                  className="text-muted-foreground hover:bg-accent/70 hover:text-foreground inline-flex size-6 cursor-grab items-center justify-center rounded-md transition-colors active:cursor-grabbing disabled:opacity-40"
                />
              }
            >
              <GripVerticalIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>Drag to reorder (or ↑ / ↓)</TooltipContent>
          </Tooltip>
        )}
        {showSendNow && renderSendNowButton(entry)}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={`Edit ${entry.mode} input`}
                disabled={disabled}
                onClick={(event) => {
                  event.stopPropagation()
                  setExpanded(false)
                  onEdit(entry)
                }}
                className="text-muted-foreground hover:bg-accent/70 hover:text-foreground inline-flex size-6 items-center justify-center rounded-md transition-colors disabled:opacity-40"
              />
            }
          >
            <PencilIcon className="size-3" />
          </TooltipTrigger>
          <TooltipContent>Edit input</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={`Delete ${entry.mode} input`}
                disabled={disabled}
                onClick={(event) => {
                  event.stopPropagation()
                  onDelete(entry)
                }}
                className="text-muted-foreground hover:bg-destructive/12 hover:text-destructive inline-flex size-6 items-center justify-center rounded-md transition-colors disabled:opacity-40"
              />
            }
          >
            {busy ? <Loader2Icon className="size-3 animate-spin" /> : <XIcon className="size-3.5" />}
          </TooltipTrigger>
          <TooltipContent>Remove from queue</TooltipContent>
        </Tooltip>
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      data-slot="pending-input-queue"
      data-expanded={expanded ? "true" : "false"}
      data-editing={editingEntry !== null ? "true" : "false"}
      data-paused={paused ? "true" : "false"}
      className={cn(
        "relative text-xs",
        !embedded && "bg-popover/95 text-popover-foreground border-border/80 rounded-[12px] border shadow-xs",
      )}
    >
      {!expanded ? (
        editingEntry !== null ? (
          <div
            role="button"
            tabIndex={0}
            aria-expanded={false}
            aria-label={`Editing ${editingEntry.mode} input (${inputs.length} pending)`}
            onClick={(event) => {
              const target = event.target as HTMLElement | null
              if (target?.closest("button")) return
              if (inputs.length > 1) setExpanded(true)
            }}
            onKeyDown={(event) => {
              if (inputs.length > 1 && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault()
                setExpanded(true)
              }
            }}
            className={cn(
              "bg-primary/[0.06] flex h-9 items-center gap-2 px-3 transition-colors select-none",
              inputs.length > 1 && "hover:bg-primary/[0.1] cursor-pointer",
              !embedded && "rounded-[12px]",
            )}
          >
            <PencilIcon className="text-primary size-3 shrink-0" />
            <span className="text-primary font-medium">Editing</span>
            <QueueModeTag mode={editingEntry.mode} />
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              {onCancelEdit !== undefined && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation()
                    onCancelEdit()
                  }}
                  className="text-muted-foreground hover:text-foreground cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors"
                >
                  Cancel
                </button>
              )}
              {inputs.length > 1 && (
                <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1 text-[11px] font-medium tabular-nums">
                  <span>{inputs.length}</span>
                  <ChevronUpIcon className="size-3.5" />
                </span>
              )}
            </div>
          </div>
        ) : (
          <div
            role="button"
            tabIndex={0}
            aria-expanded={false}
            aria-label={`Pending input queue (${inputs.length})`}
            onClick={(event) => {
              const target = event.target as HTMLElement | null
              if (target?.closest("button")) return
              setExpanded(true)
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault()
                setExpanded(true)
              }
            }}
            className={cn(
              "hover:bg-accent/40 flex h-9 cursor-pointer items-center gap-2 px-3 transition-colors select-none",
              !embedded && "rounded-[12px]",
            )}
          >
            <QueueModeTag mode={top.mode} />
            {paused && (
              <span className="bg-warning/15 text-warning inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-medium">
                Paused
              </span>
            )}
            <span className="min-w-0 flex-1 truncate text-foreground/90" title={top.text}>
              {previewQueueText(top)}
            </span>
            {topAttachments > 0 && (
              <span className="text-muted-foreground inline-flex shrink-0 items-center gap-0.5 tabular-nums text-[11px]">
                <PaperclipIcon className="size-3" />
                {topAttachments}
              </span>
            )}
            {inputs.length === 1 ? (
              <div className="flex shrink-0 items-center gap-1">
                {renderRowActions(top)}
                <span className="text-muted-foreground px-1 text-[11px] font-medium tabular-nums">1</span>
              </div>
            ) : (
              <div className="flex shrink-0 items-center gap-1">
                {canSendNowEntry(top) && renderSendNowButton(top)}
                <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1 text-[11px] font-medium tabular-nums">
                  <span>{inputs.length}</span>
                  <ChevronUpIcon className="size-3.5" />
                </span>
              </div>
            )}
          </div>
        )
      ) : (
        <div className="flex flex-col">
          <button
            type="button"
            aria-expanded={true}
            onClick={() => setExpanded(false)}
            className="hover:bg-accent/40 flex h-8 w-full cursor-pointer items-center justify-between gap-2 border-b border-border/60 px-3 text-left transition-colors select-none"
          >
            <span className="text-muted-foreground flex items-center gap-1.5 font-medium">
              <span>Pending inputs</span>
              <span className="tabular-nums">({inputs.length})</span>
              {paused && (
                <span className="bg-warning/15 text-warning inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium">
                  Paused
                </span>
              )}
            </span>
            <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" />
          </button>
          <div
            role="list"
            aria-label="Pending inputs"
            data-slot="pending-input-queue-list"
            className="scrollbar-compact max-h-[185px] overflow-y-auto divide-y divide-border/60"
          >
            {inputs.map((entry, index) => {
              const attachmentCount = entry.attachments?.length ?? 0
              const isEditing = editingInputId === entry.inputId
              const canReorder =
                onReorder !== undefined && !isOptimisticPendingInput(entry) && modeCounts[entry.mode] > 1
              const isDragging = draggingId === entry.inputId
              const dropPosition =
                dropTarget?.inputId === entry.inputId &&
                draggingId !== null &&
                computeReorderedPendingIds(inputs, draggingId, entry.inputId, dropTarget.position) !== null
                  ? dropTarget.position
                  : null
              return (
                <div
                  key={entry.inputId}
                  role="listitem"
                  data-slot="pending-input-queue-row"
                  data-mode={entry.mode}
                  draggable={canReorder}
                  onDragStart={(event) => {
                    if (!canReorder) return
                    setDraggingId(entry.inputId)
                    setDropTarget(null)
                    event.dataTransfer.effectAllowed = "move"
                    event.dataTransfer.setData("text/plain", entry.inputId)
                  }}
                  onDragOver={(event) => {
                    if (!canReorder || draggingId === null) return
                    const dragged = inputs.find((candidate) => candidate.inputId === draggingId)
                    if (dragged?.mode !== entry.mode) {
                      if (dropTarget !== null) setDropTarget(null)
                      return
                    }
                    const rect = event.currentTarget.getBoundingClientRect()
                    const position: PendingDropPosition =
                      event.clientY < rect.top + rect.height / 2 ? "before" : "after"
                    if (computeReorderedPendingIds(inputs, draggingId, entry.inputId, position) === null) {
                      if (dropTarget !== null) setDropTarget(null)
                      return
                    }
                    event.preventDefault()
                    event.dataTransfer.dropEffect = "move"
                    setDropTarget((current) =>
                      current?.inputId === entry.inputId && current.position === position
                        ? current
                        : { inputId: entry.inputId, position },
                    )
                  }}
                  onDragLeave={(event) => {
                    const related = event.relatedTarget as Node | null
                    if (related !== null && event.currentTarget.contains(related)) return
                    setDropTarget((current) => (current?.inputId === entry.inputId ? null : current))
                  }}
                  onDrop={(event) => {
                    if (!canReorder) return
                    event.preventDefault()
                    const sourceId = draggingId ?? event.dataTransfer.getData("text/plain")
                    const rect = event.currentTarget.getBoundingClientRect()
                    const position: PendingDropPosition =
                      dropTarget?.inputId === entry.inputId
                        ? dropTarget.position
                        : event.clientY < rect.top + rect.height / 2
                          ? "before"
                          : "after"
                    setDraggingId(null)
                    setDropTarget(null)
                    if (!sourceId) return
                    const nextOrder = computeReorderedPendingIds(inputs, sourceId, entry.inputId, position)
                    if (nextOrder !== null) onReorder(nextOrder)
                  }}
                  onDragEnd={() => {
                    setDraggingId(null)
                    setDropTarget(null)
                  }}
                  className={cn(
                    "hover:bg-accent/35 relative flex min-h-9 items-center gap-2 px-3 py-1.5 transition-colors",
                    isEditing && "bg-accent/45",
                    isDragging && "opacity-50",
                  )}
                >
                  {dropPosition !== null && (
                    <span
                      aria-hidden="true"
                      data-slot="pending-input-drop-indicator"
                      data-position={dropPosition}
                      className={cn(
                        "pointer-events-none absolute inset-x-3 z-10 h-[2px] rounded-full bg-ring",
                        dropPosition === "before"
                          ? index === 0
                            ? "top-0"
                            : "-top-px"
                          : index === inputs.length - 1
                            ? "bottom-0"
                            : "-bottom-px",
                      )}
                    />
                  )}
                  <QueueModeTag mode={entry.mode} />
                  <span className="min-w-0 flex-1 truncate text-foreground/90" title={entry.text}>
                    {previewQueueText(entry)}
                  </span>
                  {attachmentCount > 0 && (
                    <span className="text-muted-foreground inline-flex shrink-0 items-center gap-0.5 tabular-nums text-[11px]">
                      <PaperclipIcon className="size-3" />
                      {attachmentCount}
                    </span>
                  )}
                  {isEditing && <span className="text-primary shrink-0 text-[10px] font-medium">Editing</span>}
                  {renderRowActions(entry, canReorder)}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

/** Unified banner emerging from the top of InputComposer hosting AgentQuestion, Permissions, PendingInputQueue, and session notices. */
export const InputComposerBanner = ({
  openQuestions = [],
  hasPermissions = false,
  inputs,
  editingInputId,
  busyInputId,
  isRunning,
  canRetry,
  retryReason,
  retrying = false,
  retryDisabled = false,
  onSendNow,
  onEdit,
  onCancelEdit,
  onDelete,
  onReorder,
  onRetry,
  className,
}: {
  readonly openQuestions?: ReadonlyArray<QuestionsItem>
  readonly hasPermissions?: boolean
  readonly inputs: ReadonlyArray<PendingInput>
  readonly editingInputId: string | null
  readonly busyInputId: string | null
  readonly isRunning: boolean
  readonly canRetry: boolean
  readonly retryReason: RetryReason | null
  readonly retrying?: boolean
  readonly retryDisabled?: boolean
  readonly onSendNow: (entry: PendingInput) => void
  readonly onEdit: (entry: PendingInput) => void
  readonly onCancelEdit?: (() => void) | undefined
  readonly onDelete: (entry: PendingInput) => void
  readonly onReorder?: ((inputIds: ReadonlyArray<string>) => void) | undefined
  readonly onRetry?: (() => void) | undefined
  readonly className?: string | undefined
}) => {
  const visibleQuestions = openQuestions.filter((item) => item.open && item.questions.length > 0)
  const showQuestions = visibleQuestions.length > 0
  const showQueue = inputs.length > 0
  const showRetry = canRetry && retryReason !== null && onRetry !== undefined
  if (!showQuestions && !hasPermissions && !showQueue && !showRetry) return null

  const retryLabel = retryReason === "failed" ? "Retry" : "Resume"
  const retryText =
    retryReason === "failed"
      ? "Last turn failed"
      : retryReason === "cancelled"
        ? "Last turn cancelled"
        : "Last turn interrupted"

  return (
    <div
      data-slot="input-composer-banner"
      className={cn(
        "bg-muted/55 dark:bg-card text-card-foreground border-border/80 mx-3 overflow-hidden rounded-t-[12px] rounded-b-none border border-b-0 text-xs divide-y divide-border/60",
        className,
      )}
    >
      {visibleQuestions.map((item) => (
        <AgentQuestion key={item.id} item={item} />
      ))}

      {hasPermissions && <Permissions embedded />}

      {showQueue && (
        <PendingInputQueue
          embedded
          inputs={inputs}
          editingInputId={editingInputId}
          busyInputId={busyInputId}
          paused={canRetry}
          isRunning={isRunning}
          onSendNow={onSendNow}
          onEdit={onEdit}
          onCancelEdit={onCancelEdit}
          onDelete={onDelete}
          onReorder={onReorder}
        />
      )}

      {showRetry && (
        <div
          data-slot="input-composer-session-notice"
          data-reason={retryReason}
          className={cn(
            "flex min-h-9 items-center gap-2 px-3 py-1.5",
            retryReason === "failed" && "bg-destructive/5",
          )}
        >
          {retryReason === "failed" ? (
            <XCircleIcon className="text-destructive size-3.5 shrink-0" />
          ) : (
            <AlertTriangleIcon className="text-warning size-3.5 shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate">
            <span className={cn("font-medium", retryReason === "failed" ? "text-destructive" : "text-foreground")}>
              {retryText}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={retrying || retryDisabled}
              className="h-6 gap-1 px-2.5 text-[11px]"
              onClick={onRetry}
            >
              {retrying ? (
                <Loader2Icon className="size-3 animate-spin" />
              ) : retryReason === "failed" ? (
                <RotateCcwIcon className="size-3" />
              ) : (
                <PlayIcon className="size-3" />
              )}
              <span>{retryLabel}</span>
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

export const InputComposer = ({
  sessionId,
  draftStore,
  authority,
  draft,
  onDraft,
  projection,
  observation,
  pending,
  shortcuts,
  onNotificationsChange,
  onMessageSent,
  onPendingUploadStart,
  onPendingUploadAttachmentSettled,
  onPendingUploadEnd,
  onRetry,
  retrying = false,
  onCreateSession,
  onCreateSessionError,
  checkpointWindowControl,
  variant = "docked",
}: {
  readonly sessionId: string | null
  readonly draftStore: DraftStore | null
  readonly authority: string | null
  readonly draft: Draft | null
  readonly onDraft: (draft: Draft | null) => void
  readonly projection: SessionProjection | undefined
  readonly observation: SessionObservation | undefined
  readonly pending: ReadonlyArray<PendingInput>
  readonly shortcuts?: ShortcutPreferences
  readonly onNotificationsChange?: (report: InputComposerNotificationReport) => void
  readonly onMessageSent?: () => void
  readonly onPendingUploadStart?: (message: PendingUploadMessage, ownedObjectUrls: ReadonlyArray<string>) => void
  readonly onPendingUploadAttachmentSettled?: (submissionId: string, attachmentId: string) => void
  readonly onPendingUploadEnd?: (submissionId: string) => void
  readonly onRetry?: (() => void) | undefined
  readonly retrying?: boolean
  readonly onCreateSession?: (options: {
    readonly title?: string
    readonly model?: string | null
    readonly temperature?: number | null
    readonly reasoningEffort?: string | null
    readonly maxCheckpointWindowSize?: number | null
    readonly initialText?: string
  }) => Promise<string>
  readonly onCreateSessionError?: (failure: unknown) => void
  readonly checkpointWindowControl?: ReactNode
  readonly variant?: "docked" | "centered"
}) => {
  const client = useClient()
  const models = useClientState((state) => state.models)
  const defaultModel = useClientState((state) => state.defaultModel)
  const titles = useClientState((state) => state.titles)
  const defaultTitle = useClientState((state) => state.defaultTitle)
  const session = useClientState((state) =>
    sessionId === null ? undefined : state.sessions.find((candidate) => candidate.id === sessionId),
  )
  const status = useClientState((state) => state.status)
  const [draftTitleSettings, setDraftTitleSettings] = useState<Readonly<Record<string, TitleSettings>>>({})
  const newSessionDraftId = sessionId === null ? (draft?.id ?? null) : null
  useEffect(() => {
    setDraftTitleSettings({})
  }, [sessionId, newSessionDraftId])
  const [statusNotice, setStatusNotice] = useState<{ readonly text: string | null; readonly at: number }>({ text: null, at: 0 })
  const [stopping, setStopping] = useState<string | null>(null)
  const [creatingSession, setCreatingSession] = useState(false)
  const [editingEntry, setEditingEntry] = useState<PendingInput | null>(null)
  const [savingEdit, setSavingEdit] = useState(false)
  const [busyQueueInputId, setBusyQueueInputId] = useState<string | null>(null)
  const [optimisticPending, setOptimisticPending] = useState<
    ReadonlyArray<{ readonly sessionId: string; readonly entry: PendingInput }>
  >([])
  const optimisticSeqRef = useRef(0)
  const stashedDraftRef = useRef<{
    readonly text: string
    readonly attachments: ReadonlyArray<DraftAttachment>
    readonly selection: Draft["selection"]
  } | null>(null)
  const [storageNotice, setStorageNotice] = useState<{ readonly text: string | null; readonly at: number }>({ text: null, at: 0 })
  const [record, setRecord] = useState<DraftRecord | null>(null)
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [wrappedMultiline, setWrappedMultiline] = useState(false)
  const [previews, setPreviews] = useState<ReadonlyMap<string, AttachmentPreviewMeta>>(() => new Map())
  const previewsRef = useRef<ReadonlyMap<string, AttachmentPreviewMeta>>(previews)
  previewsRef.current = previews
  const previewUrlsRef = useRef<Set<string>>(new Set())
  const inFlightUploadsRef = useRef<Map<string, Promise<RetainedAttachmentRef>>>(new Map())
  const localFilesRef = useRef<Map<string, File>>(new Map())
  const stagedHydrationsRef = useRef<Set<string>>(new Set())
  const failedStagedHydrationsRef = useRef<Set<string>>(new Set())
  const submitQueuesRef = useRef<Map<string, Promise<void>>>(new Map())
  const [cursorPos, setCursorPos] = useState(0)
  const [dismissedAtToken, setDismissedAtToken] = useState<AtCompletionToken | null>(null)
  const [pathItems, setPathItems] = useState<ReadonlyArray<PathCompletionItem>>([])
  const [pathLoading, setPathLoading] = useState(false)
  const [pathSelectedIndex, setPathSelectedIndex] = useState(0)
  const pathRequestSeqRef = useRef(0)
  const pathPopupId = useId()
  const mountedRef = useRef(true)
  const sessionIdRef = useRef<string | null>(sessionId)
  sessionIdRef.current = sessionId
  const draftRef = useRef<Draft | null>(draft)
  useEffect(() => {
    draftRef.current = draft
  }, [draft])
  const onDraftRef = useRef(onDraft)
  useEffect(() => {
    onDraftRef.current = onDraft
  }, [onDraft])
  const onNotificationsChangeRef = useRef(onNotificationsChange)
  useEffect(() => {
    onNotificationsChangeRef.current = onNotificationsChange
  }, [onNotificationsChange])
  const fileInput = useRef<HTMLInputElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)

  const setStatusText = useCallback((text: string | null) => {
    setStatusNotice({ text, at: text === null ? 0 : Date.now() })
  }, [])

  const setStorageError = useCallback((text: string | null) => {
    setStorageNotice((current) => (current.text === text ? current : { text, at: text === null ? 0 : Date.now() }))
  }, [])

  // Clean up any blob preview URLs on unmount.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const url of previewUrlsRef.current) URL.revokeObjectURL(url)
      previewUrlsRef.current.clear()
    }
  }, [])

  const connected = status === "connected"
  const isRunning = observation?.execution.activeTurnId != null
  const sendWhileRunning = shortcuts?.sendWhileRunning ?? "steer-on-enter"
  const primaryRunningMode: InputMode = sendWhileRunning === "queue-on-enter" ? "queue" : "steer"
  const secondaryRunningMode: InputMode = primaryRunningMode === "steer" ? "queue" : "steer"
  const userPending = useMemo(() => {
    const items = pending.filter((entry) => entry.sender.kind !== "session")
    return [...items].sort((a, b) => {
      if (a.mode !== b.mode) return a.mode === "steer" ? -1 : 1
      const orderDiff = (a.order ?? a.seq) - (b.order ?? b.seq)
      return orderDiff !== 0 ? orderDiff : a.seq - b.seq
    })
  }, [pending])
  const sessionOptimisticPending = useMemo(
    () =>
      sessionId === null
        ? EMPTY_PENDING_INPUTS
        : optimisticPending.filter((item) => item.sessionId === sessionId).map((item) => item.entry),
    [optimisticPending, sessionId],
  )
  const effectiveUserPending = useMemo(
    () => mergePendingInputs(userPending, sessionOptimisticPending),
    [sessionOptimisticPending, userPending],
  )
  const [queueVisible, setQueueVisible] = useState(() => effectiveUserPending.length > 0)
  const queueSessionRef = useRef<string | null>(sessionId)
  const delayQueueReveal = shouldDelayPendingQueueReveal({
    wasVisible: queueVisible,
    inputs: effectiveUserPending,
    isRunning,
  })
  useEffect(() => {
    if (queueSessionRef.current !== sessionId) {
      queueSessionRef.current = sessionId
      setQueueVisible(effectiveUserPending.length > 0)
      return
    }
    if (effectiveUserPending.length === 0) {
      setQueueVisible(false)
      return
    }
    if (!delayQueueReveal) {
      setQueueVisible(true)
      return
    }
    const timer = window.setTimeout(() => setQueueVisible(true), PENDING_QUEUE_REVEAL_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [delayQueueReveal, effectiveUserPending.length, sessionId])
  const visibleUserPending =
    effectiveUserPending.length === 0 || delayQueueReveal ? EMPTY_PENDING_INPUTS : effectiveUserPending
  const isSendableAttachment = (attachment: DraftAttachment): boolean =>
    attachment.state === "ready" ||
    (attachment.state === "preparing" && inFlightUploadsRef.current.has(attachment.uploadId))
  const sendableAttachments = draft?.attachments.filter(isSendableAttachment) ?? []
  const blocked = draft?.attachments.some((attachment) => !isSendableAttachment(attachment)) ?? false
  const sessionTitleSettings = observation?.titleSettings ?? session?.titleSettings ?? EMPTY_TITLE_SETTINGS
  const appliedTitle = sessionId === null ? (defaultTitle ?? "untitled") : (projection?.title ?? "untitled")
  const requested = draft?.selection ?? {}
  const title = requested.title ?? appliedTitle
  const selectedTitle = titleNamed(titles, title)
  const appliedTitleObj = titleNamed(titles, appliedTitle)
  const appliedTitlePreferred = appliedTitleObj?.preferredSettings ?? null
  const fallbackModel = defaultModel ?? models[0]?.id ?? null
  const effectiveDefaultModel = selectedTitle?.preferredSettings?.model?.id ?? fallbackModel
  const appliedModel =
    sessionId === null ? (appliedTitlePreferred?.model?.id ?? fallbackModel) : (projection?.model ?? null)
  const appliedTemperature =
    sessionId === null ? (appliedTitlePreferred?.model?.temperature ?? null) : (projection?.temperature ?? null)
  const appliedEffort =
    sessionId === null
      ? (appliedTitlePreferred?.model?.reasoningEffort ?? null)
      : (projection?.reasoningEffort ?? null)
  const appliedMaxCheckpointWindowSize =
    sessionId === null
      ? (appliedTitlePreferred?.maxCheckpointWindowSize ?? null)
      : (projection?.maxCheckpointWindowSize ?? null)
  const requestedModelId = requested.model?.id
  const model =
    requestedModelId === undefined
      ? appliedModel
      : sessionId === null && models.length > 0 && !models.some((candidate) => candidate.id === requestedModelId)
        ? appliedModel
        : requestedModelId
  const temperature = requested.model?.temperature === undefined ? appliedTemperature : requested.model.temperature
  const effort = requested.model?.reasoningEffort === undefined ? appliedEffort : requested.model.reasoningEffort
  const maxCheckpointWindowSize =
    requested.maxCheckpointWindowSize === undefined
      ? appliedMaxCheckpointWindowSize
      : requested.maxCheckpointWindowSize
  const selectedModelObj = models.find((candidate) => candidate.id === model)
  const hasConfiguredModel = selectedModelObj !== undefined
  const canSend =
    connected &&
    !creatingSession &&
    !savingEdit &&
    draft !== null &&
    (editingEntry !== null || hasConfiguredModel) &&
    (draft.text.trim() !== "" || sendableAttachments.length > 0) &&
    !blocked
  const canRetry = observation?.execution.canRetry === true
  const retryReason = observation?.execution.retryReason ?? null

  const centered = variant === "centered"
  const hasAttachments = (draft?.attachments.length ?? 0) > 0
  const hasExplicitNewline = draft?.text.includes("\n") ?? false
  const isMultiline = centered || hasAttachments || hasExplicitNewline || wrappedMultiline

  // Auto-size textarea from its minimum height up to Claude's ~296px / 40dvh cap and detect soft-wrap multiline transition.
  useLayoutEffect(() => {
    const el = textarea.current
    if (el === null) return
    const minHeight = centered ? 56 : 28
    const maxHeight = Math.min(384, Math.max(180, Math.round(window.innerHeight * 0.4)))
    el.style.height = "auto"
    const natural = el.scrollHeight
    el.style.height = `${Math.max(minHeight, Math.min(natural, maxHeight))}px`
    if (centered) return
    if ((draft?.text ?? "") === "") {
      if (wrappedMultiline) setWrappedMultiline(false)
    } else if (!wrappedMultiline && natural > 34) {
      setWrappedMultiline(true)
    }
  }, [centered, draft?.text, isMultiline, wrappedMultiline])

  const save = (change: Partial<Draft>) => {
    const current = draftRef.current
    if (current === null) return
    const next = { ...current, ...change, updatedAt: Date.now() }
    draftRef.current = next
    onDraft(next)
    if (sessionId !== null && draftStore !== null && authority !== null) {
      const result = draftStore.save(authority, sessionId, {
        text: next.text,
        mode: next.mode,
        selection: next.selection,
        attachments: next.attachments,
      })
      setStorageError(result.ok ? null : "Not saved locally: browser storage is unavailable. Copy or export this draft.")
      if (!result.ok) reportDraftFailure()
    }
  }

  useEffect(() => {
    if (sessionId === null || draftStore === null || authority === null) {
      setRecord(null)
      return
    }
    setRecord(draftStore.load(authority, sessionId))
    return draftStore.subscribe((changedAuthority, changedSessionId) => {
      if (changedAuthority === authority && changedSessionId === sessionId) {
        setRecord(draftStore.load(authority, sessionId))
      }
    })
  }, [authority, draftStore, sessionId])

  useEffect(() => {
    if (sessionId === null || status !== "connected" || draftStore === null || authority === null) return
    const current = draftStore.load(authority, sessionId)
    const unknown = current.submissions.filter((submission) => submission.state === "unknown")
    for (const submission of unknown) {
      void client
        .inputReceipt(sessionId, submission.submissionId)
        .then((receipt) => {
          if (receipt !== null) {
            draftStore.updateSubmission(authority, sessionId, submission.submissionId, { state: "accepted" })
            void client.reconcileSubmission(sessionId, submission.submissionId)
          }
          setRecord(draftStore.load(authority, sessionId))
        })
        .catch(() => {})
    }
  }, [authority, client, draftStore, sessionId, status])

  const pendingIdsKey = pending
    .flatMap((input) => (input.submissionId === undefined ? [] : [input.submissionId]))
    .join(",")

  // Report all composer alerts/status/recovery records up to NotificationBar (zero alerts above composer).
  useEffect(() => {
    const report = onNotificationsChangeRef.current
    if (report === undefined) return
    const pendingSet = new Set(pendingIdsKey === "" ? [] : pendingIdsKey.split(","))
    const unaccepted = (record?.submissions ?? [])
      .filter(
        (submission) =>
          isActionableSubmissionState(submission.state) && !pendingSet.has(submission.submissionId),
      )
      .map((submission) => ({
        submission,
        onRestore: () => {
          if (sessionId === null || draftStore === null || authority === null) return
          draftStore.restore(authority, sessionId, submission)
          const next = draftStore.load(authority, sessionId)
          setRecord(next)
          if (next.active !== null) onDraftRef.current(next.active)
        },
      }))
    const inTabRecoverables = (record?.recoverable ?? []).map((candidate) => ({
      draft: candidate,
      onUse: () => {
        if (sessionId === null || draftStore === null || authority === null) return
        draftStore.promote(authority, sessionId, candidate.id)
        const next = draftStore.load(authority, sessionId)
        setRecord(next)
        if (next.active !== null) onDraftRef.current(next.active)
      },
    }))
    report({
      statusText: statusNotice.text,
      statusTimestamp: statusNotice.at,
      storageError: storageNotice.text,
      storageErrorTimestamp: storageNotice.at,
      unacceptedSubmissions: unaccepted,
      inTabRecoverables,
      onCopyDraft: () => {
        const current = draftRef.current
        if (current === null) return
        void navigator.clipboard
          ?.writeText(
            JSON.stringify(
              { text: current.text, mode: current.mode, selection: current.selection, attachments: current.attachments },
              null,
              2,
            ),
          )
          .catch(() => {})
      },
    })
  }, [authority, draftStore, pendingIdsKey, record, sessionId, statusNotice, storageNotice])

  const selectTitle = (nextTitle: string) => {
    if (nextTitle === title) return
    const currentSettings: TitleSettings = {
      model: { id: model, temperature, reasoningEffort: effort },
      maxCheckpointWindowSize,
    }
    const nextDraftSettings: Record<string, TitleSettings> = {
      ...draftTitleSettings,
      [title]: currentSettings,
    }
    setDraftTitleSettings(nextDraftSettings)

    const nextTitleObj = titleNamed(titles, nextTitle)
    const remembered =
      nextDraftSettings[nextTitle] ?? (sessionId !== null ? sessionTitleSettings[nextTitle] : undefined)
    const preferred = nextTitleObj?.preferredSettings ?? null
    let nextSettings: TitleSettings
    if (remembered !== undefined) {
      nextSettings = remembered
    } else if (preferred?.model !== undefined) {
      nextSettings = {
        model: {
          id: preferred.model.id,
          temperature: preferred.model.temperature ?? null,
          reasoningEffort: preferred.model.reasoningEffort ?? null,
        },
        maxCheckpointWindowSize: preferred.maxCheckpointWindowSize ?? null,
      }
    } else if (sessionId === null) {
      nextSettings = {
        model: { id: fallbackModel, temperature: null, reasoningEffort: null },
        maxCheckpointWindowSize: preferred?.maxCheckpointWindowSize ?? null,
      }
    } else {
      nextSettings = {
        model: currentSettings.model,
        maxCheckpointWindowSize: preferred?.maxCheckpointWindowSize ?? currentSettings.maxCheckpointWindowSize,
      }
    }

    const matchesApplied =
      sessionId !== null &&
      nextTitle === appliedTitle &&
      nextSettings.model.id === appliedModel &&
      nextSettings.model.temperature === appliedTemperature &&
      nextSettings.model.reasoningEffort === appliedEffort &&
      nextSettings.maxCheckpointWindowSize === appliedMaxCheckpointWindowSize
    save({
      selection: matchesApplied
        ? {}
        : {
            title: nextTitle,
            model: nextSettings.model,
            maxCheckpointWindowSize: nextSettings.maxCheckpointWindowSize,
          },
    })
  }

  const selectModel = (nextModelId: string, nextEffort: string | null) => {
    const modelChanged = nextModelId !== model
    const nextTemperature = modelChanged ? null : temperature
    const nextMaxWindow = modelChanged ? null : maxCheckpointWindowSize
    setDraftTitleSettings((prev) => ({
      ...prev,
      [title]: {
        model: { id: nextModelId, temperature: nextTemperature, reasoningEffort: nextEffort },
        maxCheckpointWindowSize: nextMaxWindow,
      },
    }))
    const matchesApplied =
      sessionId !== null &&
      title === appliedTitle &&
      nextModelId === appliedModel &&
      nextTemperature === appliedTemperature &&
      nextEffort === appliedEffort &&
      nextMaxWindow === appliedMaxCheckpointWindowSize
    save({
      selection: matchesApplied
        ? {}
        : {
            ...(requested.title === undefined ? {} : { title: requested.title }),
            model: {
              id: nextModelId,
              temperature: nextTemperature,
              reasoningEffort: nextEffort,
            },
            maxCheckpointWindowSize: nextMaxWindow,
          },
    })
  }

  const attachMany = (files: Iterable<File>) => {
    const list = Array.from(files)
    if (list.length === 0) return
    const currentCount = draftRef.current?.attachments.length ?? 0
    if (currentCount + list.length > MAX_MESSAGE_ATTACHMENTS) {
      toast.error(`You can add at most ${MAX_MESSAGE_ATTACHMENTS} attachments to a message. Please select fewer attachments.`)
      return
    }
    for (const file of list) void attach(file)
  }

  const populateStagedPreviewFromFile = useCallback(
    (
      stagingUploadId: string,
      ref: RetainedAttachmentRef,
      file: File,
      draftSessionId: string | null,
      isStillCurrent: () => boolean,
    ) => {
      const key = ref.attachmentId
      const wantsImage = isImageAttachment({ mediaType: ref.mediaType, name: ref.name })
      const wantsPdf = isPdfAttachment(ref.mediaType, ref.name)
      if (!wantsImage && !wantsPdf) return
      if (draftSessionId !== null) {
        client.seedMediaBlob(draftSessionId, ref.contentId, ref.attachmentId, file)
      }
      if (wantsImage && typeof URL.createObjectURL === "function") {
        const objectUrl = URL.createObjectURL(file)
        previewUrlsRef.current.add(objectUrl)
        setPreviews((current) => {
          const next = new Map(current)
          next.set(key, { ...(next.get(key) ?? {}), objectUrl })
          return next
        })
        if (typeof Image !== "undefined") {
          const probe = new Image()
          probe.onload = () => {
            if (!isStillCurrent() || probe.naturalWidth <= 0 || probe.naturalHeight <= 0) return
            setPreviews((current) => {
              const existing = current.get(key)
              if (existing === undefined) return current
              const next = new Map(current)
              next.set(key, {
                ...existing,
                naturalWidth: probe.naturalWidth,
                naturalHeight: probe.naturalHeight,
              })
              return next
            })
          }
          probe.src = objectUrl
        }
      } else if (wantsPdf) {
        preloadPdfJs()
        const draftPdfKey = `draft-pdf:${stagingUploadId}`
        const cachedThumb = getCachedPdfThumbnail(draftPdfKey)
        if (cachedThumb !== null) {
          if (draftSessionId !== null) {
            const retainedKey = retainedPdfThumbnailCacheKey(draftSessionId, ref.contentId, ref.attachmentId)
            seedPdfThumbnail(retainedKey, cachedThumb)
            aliasCachedPdfDocument(draftPdfKey, retainedKey)
          }
          setPreviews((current) => {
            const next = new Map(current)
            next.set(key, {
              ...(next.get(key) ?? {}),
              pdfThumbnailLoading: false,
              pdfThumbnailUrl: cachedThumb.dataUrl,
              pdfPageCount: cachedThumb.pageCount,
            })
            return next
          })
          return
        }
        setPreviews((current) => {
          const next = new Map(current)
          next.set(key, { ...(next.get(key) ?? {}), pdfThumbnailLoading: true })
          return next
        })
        void renderPdfThumbnail(file, draftPdfKey)
          .then((info) => {
            if (!isStillCurrent()) return
            if (info !== null && draftSessionId !== null) {
              const retainedKey = retainedPdfThumbnailCacheKey(draftSessionId, ref.contentId, ref.attachmentId)
              seedPdfThumbnail(retainedKey, info)
              aliasCachedPdfDocument(draftPdfKey, retainedKey)
            }
            setPreviews((current) => {
              const next = new Map(current)
              const patch: Partial<AttachmentPreviewMeta> =
                info === null
                  ? { pdfThumbnailLoading: false }
                  : {
                      pdfThumbnailLoading: false,
                      pdfThumbnailUrl: info.dataUrl,
                      pdfPageCount: info.pageCount,
                    }
              next.set(key, { ...(next.get(key) ?? {}), ...patch })
              return next
            })
          })
          .catch(() => {
            if (!isStillCurrent()) return
            setPreviews((current) => {
              const next = new Map(current)
              next.set(key, { ...(next.get(key) ?? {}), pdfThumbnailLoading: false })
              return next
            })
          })
      }
    },
    [client],
  )

  const hydrateStagedUploadPreview = useCallback(
    (
      stagingUploadId: string,
      ref: RetainedAttachmentRef,
      draftSessionId: string | null,
      draftId: string,
    ) => {
      const key = ref.attachmentId
      const wantsImage = isImageAttachment({ mediaType: ref.mediaType, name: ref.name })
      const wantsPdf = isPdfAttachment(ref.mediaType, ref.name)
      if (!wantsImage && !wantsPdf) return
      const isStillCurrent = (): boolean =>
        mountedRef.current &&
        sessionIdRef.current === draftSessionId &&
        draftRef.current?.id === draftId &&
        draftRef.current.attachments.some(
          (candidate) => candidate.uploadId === key && candidate.stagingUploadId === stagingUploadId,
        )
      const cachedFile = localFilesRef.current.get(key) ?? localFilesRef.current.get(stagingUploadId)
      if (cachedFile !== undefined) {
        populateStagedPreviewFromFile(stagingUploadId, ref, cachedFile, draftSessionId, isStillCurrent)
        return
      }
      if (wantsPdf) {
        preloadPdfJs()
        setPreviews((current) => {
          const next = new Map(current)
          next.set(key, { ...(next.get(key) ?? {}), pdfThumbnailLoading: true })
          return next
        })
      }
      void client
        .downloadUploadContent(stagingUploadId)
        .then((blob) => {
          if (!isStillCurrent()) {
            stagedHydrationsRef.current.delete(stagingUploadId)
            return
          }
          const typedBlob = blob.type === ref.mediaType ? blob : new Blob([blob], { type: ref.mediaType })
          const file = new File([typedBlob], ref.name, { type: ref.mediaType })
          localFilesRef.current.set(key, file)
          populateStagedPreviewFromFile(stagingUploadId, ref, file, draftSessionId, isStillCurrent)
        })
        .catch(() => {
          stagedHydrationsRef.current.delete(stagingUploadId)
          if (!isStillCurrent()) return
          failedStagedHydrationsRef.current.add(stagingUploadId)
          if (!wantsPdf) return
          setPreviews((current) => {
            const next = new Map(current)
            next.set(key, { ...(next.get(key) ?? {}), pdfThumbnailLoading: false })
            return next
          })
        })
    },
    [client, populateStagedPreviewFromFile],
  )

  const spliceTextIntoDraft = (
    inserted: string,
    draftId: string,
    originalText: string,
    selectionStart: number,
    selectionEnd: number,
  ) => {
    const latest = draftRef.current
    if (latest === null || latest.id !== draftId) return
    let nextText: string
    let nextCursor: number
    if (latest.text === originalText) {
      const start = Math.max(0, Math.min(selectionStart, latest.text.length))
      const end = Math.max(start, Math.min(selectionEnd, latest.text.length))
      nextText = `${latest.text.slice(0, start)}${inserted}${latest.text.slice(end)}`
      nextCursor = start + inserted.length
    } else {
      const separator = latest.text === "" || /\s$/.test(latest.text) ? "" : " "
      nextText = `${latest.text}${separator}${inserted}`
      nextCursor = nextText.length
    }
    save({ text: nextText })
    setCursorPos(nextCursor)
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        const el = textarea.current
        if (el !== null && document.activeElement === el) {
          el.setSelectionRange(nextCursor, nextCursor)
        }
      })
    }
  }

  const attachPastedHostPaths = async (
    candidates: ReadonlyArray<string>,
    context: {
      readonly draftId: string
      readonly draftSessionId: string | null
      readonly originalText: string
      readonly selectionStart: number
      readonly selectionEnd: number
      readonly rawPastedText: string
    },
  ) => {
    const seen = new Set<string>()
    const unique: Array<string> = []
    for (const candidate of candidates) {
      if (!seen.has(candidate)) {
        seen.add(candidate)
        unique.push(candidate)
      }
    }

    let stagedCount = 0
    const fallbackCandidates: Array<string> = []

    for (const candidate of unique) {
      const latestBefore = draftRef.current
      if (latestBefore === null || latestBefore.id !== context.draftId) return
      if (latestBefore.attachments.length >= MAX_MESSAGE_ATTACHMENTS) {
        toast.error(
          `You can add at most ${MAX_MESSAGE_ATTACHMENTS} attachments to a message. Please select fewer attachments.`,
        )
        fallbackCandidates.push(candidate)
        continue
      }
      try {
        const result = await client.stagePath(context.draftId, context.draftSessionId, candidate)
        const latest = draftRef.current
        if (latest === null || latest.id !== context.draftId) return
        if (result.kind === "staged") {
          stagedCount += 1
          const alreadyAttached = latest.attachments.some(
            (existing) => existing.uploadId === result.attachment.attachmentId,
          )
          if (!alreadyAttached) {
            const staged: DraftAttachment = {
              uploadId: result.attachment.attachmentId,
              stagingUploadId: result.upload.uploadId,
              name: result.attachment.name,
              mediaType: result.attachment.mediaType,
              size: result.upload.size ?? 0,
              sha256: result.attachment.digest,
              state: "ready",
              attachment: result.attachment,
            }
            save({ attachments: [...latest.attachments, staged] })
          }
        } else if (result.kind === "rejected") {
          toast.error(result.message)
          fallbackCandidates.push(candidate)
        } else {
          fallbackCandidates.push(candidate)
        }
      } catch {
        fallbackCandidates.push(candidate)
      }
    }

    if (fallbackCandidates.length > 0) {
      const inserted = stagedCount === 0 ? context.rawPastedText : fallbackCandidates.join("\n")
      spliceTextIntoDraft(
        inserted,
        context.draftId,
        context.originalText,
        context.selectionStart,
        context.selectionEnd,
      )
    }
  }

  const handleComposerPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = event.clipboardData?.files
    if (files !== undefined && files.length > 0) {
      event.preventDefault()
      preloadPdfJs()
      attachMany(files)
      return
    }
    const pastedText = event.clipboardData?.getData("text/plain") ?? ""
    if (pastedText === "" || !connected || draftRef.current === null) return
    const candidates = parsePastedHostPaths(pastedText, MAX_MESSAGE_ATTACHMENTS)
    if (candidates === null) return
    event.preventDefault()
    const el = event.currentTarget
    void attachPastedHostPaths(candidates, {
      draftId: draftRef.current.id,
      draftSessionId: sessionIdRef.current,
      originalText: draftRef.current.text,
      selectionStart: el.selectionStart ?? draftRef.current.text.length,
      selectionEnd: el.selectionEnd ?? draftRef.current.text.length,
      rawPastedText: pastedText,
    })
  }

  const attach = async (file: File) => {
    const currentDraft = draftRef.current
    if (currentDraft === null) return
    const draftId = currentDraft.id
    const draftSessionId = sessionIdRef.current
    const localId = randomId()
    const local: DraftAttachment = {
      uploadId: localId,
      name: file.name,
      mediaType: file.type,
      size: file.size,
      sha256: null,
      state: "preparing",
    }

    let resolvedAttachmentId: string | null = null
    let resolvedRef: RetainedAttachmentRef | null = null

    // Build client-side thumbnail preview, PDF page-1 thumbnail, or text line count for Claude-style attachment cards.
    if (isImageAttachment(local) && typeof URL.createObjectURL === "function") {
      const objectUrl = URL.createObjectURL(file)
      previewUrlsRef.current.add(objectUrl)
      setPreviews((current) => {
        const next = new Map(current)
        next.set(localId, { objectUrl })
        return next
      })
      if (typeof Image !== "undefined") {
        const probe = new Image()
        probe.onload = () => {
          if (probe.naturalWidth > 0 && probe.naturalHeight > 0) {
            setPreviews((current) => {
              const existingLocal = current.get(localId)
              const existingResolved = resolvedAttachmentId !== null ? current.get(resolvedAttachmentId) : undefined
              if (existingLocal === undefined && existingResolved === undefined) return current
              const next = new Map(current)
              if (existingLocal !== undefined) {
                next.set(localId, {
                  ...existingLocal,
                  naturalWidth: probe.naturalWidth,
                  naturalHeight: probe.naturalHeight,
                })
              }
              if (resolvedAttachmentId !== null && existingResolved !== undefined) {
                next.set(resolvedAttachmentId, {
                  ...existingResolved,
                  naturalWidth: probe.naturalWidth,
                  naturalHeight: probe.naturalHeight,
                })
              }
              return next
            })
          }
        }
        probe.src = objectUrl
      }
    } else if (isPdfAttachment(local.mediaType, local.name)) {
      const draftPdfKey = `draft-pdf:${localId}`
      setPreviews((current) => {
        const next = new Map(current)
        next.set(localId, { ...(next.get(localId) ?? {}), pdfThumbnailLoading: true })
        return next
      })
      void renderPdfThumbnail(file, draftPdfKey)
        .then((info) => {
          if (info !== null && resolvedRef !== null && draftSessionId !== null) {
            const retainedKey = retainedPdfThumbnailCacheKey(draftSessionId, resolvedRef.contentId, resolvedRef.attachmentId)
            seedPdfThumbnail(retainedKey, info)
            aliasCachedPdfDocument(draftPdfKey, retainedKey)
          }
          setPreviews((current) => {
            const next = new Map(current)
            const patch: Partial<AttachmentPreviewMeta> =
              info === null
                ? { pdfThumbnailLoading: false }
                : {
                    pdfThumbnailLoading: false,
                    pdfThumbnailUrl: info.dataUrl,
                    pdfPageCount: info.pageCount,
                  }
            next.set(localId, { ...(next.get(localId) ?? {}), ...patch })
            if (resolvedAttachmentId !== null) {
              next.set(resolvedAttachmentId, { ...(next.get(resolvedAttachmentId) ?? {}), ...patch })
            }
            return next
          })
        })
        .catch(() => {
          setPreviews((current) => {
            const next = new Map(current)
            next.set(localId, { ...(next.get(localId) ?? {}), pdfThumbnailLoading: false })
            if (resolvedAttachmentId !== null) {
              next.set(resolvedAttachmentId, { ...(next.get(resolvedAttachmentId) ?? {}), pdfThumbnailLoading: false })
            }
            return next
          })
        })
    } else if (isTextLikeFile(file) && file.size <= 512 * 1024) {
      void file
        .text()
        .then((content) => {
          const lineCount = content === "" ? 0 : content.split(/\r?\n/).length
          setPreviews((current) => {
            const next = new Map(current)
            next.set(localId, { ...(next.get(localId) ?? {}), lineCount })
            if (resolvedAttachmentId !== null) {
              next.set(resolvedAttachmentId, { ...(next.get(resolvedAttachmentId) ?? {}), lineCount })
            }
            return next
          })
        })
        .catch(() => {})
    }

    localFilesRef.current.set(localId, file)
    const uploadPromise = client.uploadFile(file, draftId)
    inFlightUploadsRef.current.set(localId, uploadPromise)
    save({ attachments: [...currentDraft.attachments, local] })
    try {
      const ref = await uploadPromise
      resolvedRef = ref
      resolvedAttachmentId = ref.attachmentId
      inFlightUploadsRef.current.delete(localId)
      if (draftSessionId !== null) {
        client.seedMediaBlob(draftSessionId, ref.contentId, ref.attachmentId, file)
        const draftKey = `draft-pdf:${localId}`
        const retainedKey = retainedPdfThumbnailCacheKey(draftSessionId, ref.contentId, ref.attachmentId)
        const cachedThumb = getCachedPdfThumbnail(draftKey)
        if (cachedThumb !== null) {
          seedPdfThumbnail(retainedKey, cachedThumb)
        }
        aliasCachedPdfDocument(draftKey, retainedKey)
      }
      if (localFilesRef.current.get(localId) === file) {
        localFilesRef.current.delete(localId)
        localFilesRef.current.set(ref.attachmentId, file)
      }
      const latest = draftRef.current
      if (latest === null || latest.id !== draftId || !latest.attachments.some((a) => a.uploadId === localId)) return
      setPreviews((current) => {
        const existing = current.get(localId)
        if (existing === undefined) return current
        const next = new Map(current)
        next.set(ref.attachmentId, existing)
        return next
      })
      save({
        attachments: latest.attachments.map((attachment) =>
          attachment.uploadId === localId
            ? { ...attachment, uploadId: ref.attachmentId, stagingUploadId: localId, sha256: ref.digest, state: "ready", attachment: ref }
            : attachment,
        ),
      })
    } catch (failure) {
      inFlightUploadsRef.current.delete(localId)
      localFilesRef.current.delete(localId)
      const latest = draftRef.current
      if (latest === null || latest.id !== draftId || !latest.attachments.some((a) => a.uploadId === localId)) return
      save({
        attachments: latest.attachments.map((attachment) =>
          attachment.uploadId === localId
            ? { ...attachment, state: "failed", failure: failure instanceof Error ? failure.message : "upload failed" }
            : attachment,
        ),
      })
    }
  }

  const removeAttachment = (attachment: DraftAttachment) => {
    if (draft === null) return
    inFlightUploadsRef.current.delete(attachment.uploadId)
    localFilesRef.current.delete(attachment.uploadId)
    if (attachment.stagingUploadId !== undefined) {
      inFlightUploadsRef.current.delete(attachment.stagingUploadId)
      localFilesRef.current.delete(attachment.stagingUploadId)
      stagedHydrationsRef.current.delete(attachment.stagingUploadId)
      failedStagedHydrationsRef.current.delete(attachment.stagingUploadId)
    }
    const meta = previews.get(attachment.uploadId) ?? (attachment.stagingUploadId ? previews.get(attachment.stagingUploadId) : undefined)
    if (meta?.objectUrl !== undefined && previewUrlsRef.current.has(meta.objectUrl)) {
      URL.revokeObjectURL(meta.objectUrl)
      previewUrlsRef.current.delete(meta.objectUrl)
    }
    setPreviews((current) => {
      const next = new Map(current)
      next.delete(attachment.uploadId)
      if (attachment.stagingUploadId !== undefined) next.delete(attachment.stagingUploadId)
      return next
    })
    save({
      attachments: draft.attachments.filter((candidate) => candidate.uploadId !== attachment.uploadId),
    })
  }

  const captureAttachments = (attachments: ReadonlyArray<DraftAttachment>) =>
    attachments.map((attachment) => {
      const uploadPromise =
        attachment.state === "preparing" ? inFlightUploadsRef.current.get(attachment.uploadId) : undefined
      const file =
        localFilesRef.current.get(attachment.uploadId) ??
        (attachment.stagingUploadId !== undefined ? localFilesRef.current.get(attachment.stagingUploadId) : undefined)
      return { attachment, uploadPromise, file }
    })

  const resolveCapturedAttachments = async (
    captured: ReadonlyArray<{
      readonly attachment: DraftAttachment
      readonly uploadPromise: Promise<RetainedAttachmentRef> | undefined
      readonly file: File | undefined
    }>,
    targetSessionId: string,
  ): Promise<ReadonlyArray<RetainedAttachmentRef>> => {
    const resolved: Array<RetainedAttachmentRef> = []
    for (const item of captured) {
      let ref: RetainedAttachmentRef
      if (item.attachment.state === "ready" && item.attachment.attachment !== undefined) {
        ref = item.attachment.attachment
      } else if (item.uploadPromise !== undefined) {
        ref = await item.uploadPromise
      } else {
        throw new Error(`Attachment "${item.attachment.name}" is no longer uploading; reselect it.`)
      }
      if (item.file !== undefined) {
        client.seedMediaBlob(targetSessionId, ref.contentId, ref.attachmentId, item.file)
      }
      const draftKey = `draft-pdf:${item.attachment.stagingUploadId ?? item.attachment.uploadId}`
      const retainedKey = retainedPdfThumbnailCacheKey(targetSessionId, ref.contentId, ref.attachmentId)
      const cachedThumb = getCachedPdfThumbnail(draftKey)
      if (cachedThumb !== null) {
        seedPdfThumbnail(retainedKey, cachedThumb)
      }
      aliasCachedPdfDocument(draftKey, retainedKey)
      resolved.push(ref)
    }
    return resolved
  }

  const enqueueSessionSubmit = (targetSessionId: string, task: () => Promise<void>) => {
    const previous = submitQueuesRef.current.get(targetSessionId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(task)
    submitQueuesRef.current.set(targetSessionId, next)
    void next.finally(() => {
      if (submitQueuesRef.current.get(targetSessionId) === next) {
        submitQueuesRef.current.delete(targetSessionId)
      }
    })
  }

  const send = async (overrideMode?: InputMode) => {
    if (draft === null || !canSend || !hasConfiguredModel) return
    const isNewSession = sessionId === null
    if (!isNewSession && (draftStore === null || authority === null)) return
    const effectiveMode: InputMode = overrideMode ?? (isRunning ? primaryRunningMode : "steer")
    const outgoingSelection: Draft["selection"] = isNewSession ? {} : draft.selection
    const captured = captureAttachments(draft.attachments)
    const hasInFlightUploads = captured.some((item) => item.attachment.state === "preparing")
    const showOptimisticInChat =
      onPendingUploadStart !== undefined &&
      shouldShowOptimisticPendingUpload({
        hasInFlightUploads,
        isRunning,
        effectiveMode,
        pendingCount: effectiveUserPending.length,
      })
    const showOptimisticInQueue =
      !isNewSession &&
      shouldShowOptimisticPendingQueueEntry({
        isRunning,
        effectiveMode,
        pendingCount: effectiveUserPending.length,
      })
    const handedOffUrls = new Set<string>()
    const pendingItems: Array<PendingChatAttachment> = showOptimisticInChat
      ? captured.map((item) => {
          const meta =
            previews.get(item.attachment.uploadId) ??
            (item.attachment.stagingUploadId !== undefined ? previews.get(item.attachment.stagingUploadId) : undefined)
          const isImg = isImageAttachment(item.attachment)
          if (meta?.objectUrl !== undefined && previewUrlsRef.current.has(meta.objectUrl)) {
            handedOffUrls.add(meta.objectUrl)
            previewUrlsRef.current.delete(meta.objectUrl)
          }
          return {
            id: item.attachment.uploadId,
            name: item.attachment.name,
            mediaType: item.attachment.mediaType,
            isImage: isImg,
            previewUrl: isImg ? meta?.objectUrl : meta?.pdfThumbnailUrl,
            naturalWidth: meta?.naturalWidth,
            naturalHeight: meta?.naturalHeight,
            pending: item.attachment.state === "preparing",
            file: item.file,
          }
        })
      : []
    let targetSessionId = sessionId
    if (targetSessionId === null) {
      if (onCreateSession === undefined) {
        for (const url of handedOffUrls) previewUrlsRef.current.add(url)
        return
      }
      setCreatingSession(true)
      try {
        targetSessionId = await onCreateSession({
          title,
          model,
          temperature,
          reasoningEffort: effort,
          maxCheckpointWindowSize,
          initialText: draft.text,
        })
      } catch (failure) {
        if (mountedRef.current) {
          for (const url of handedOffUrls) previewUrlsRef.current.add(url)
          setCreatingSession(false)
        } else {
          for (const url of handedOffUrls) URL.revokeObjectURL(url)
        }
        onCreateSessionError?.(failure)
        return
      }
      if (mountedRef.current) setCreatingSession(false)
    }
    const submissionId = randomId()
    const snapshot = {
      submissionId,
      text: draft.text,
      mode: effectiveMode,
      selection: outgoingSelection,
      attachments: draft.attachments,
    }
    if (draftStore !== null && authority !== null) {
      const detached = draftStore.detach(authority, targetSessionId, snapshot)
      if (!isNewSession) setRecord(draftStore.load(authority, targetSessionId))
      if (!detached.ok) {
        reportDraftFailure()
        if (!isNewSession) {
          setStorageError("Not saved locally: the submission identity could not be stored. Keep this tab open.")
        }
      }
    }
    if (showOptimisticInQueue) {
      const seq = Number.MAX_SAFE_INTEGER - 1_000_000 + ++optimisticSeqRef.current
      const optimisticAttachments: ReadonlyArray<RetainedAttachmentRef> = snapshot.attachments.map((att) => ({
        attachmentId: att.attachment?.attachmentId ?? att.uploadId,
        contentId: att.attachment?.contentId ?? "",
        representationId: att.attachment?.representationId ?? "",
        name: att.name,
        mediaType: att.mediaType,
        digest: att.sha256 ?? "",
      }))
      const optimisticEntry: PendingInput = {
        inputId: `${OPTIMISTIC_PENDING_INPUT_PREFIX}${submissionId}`,
        submissionId,
        seq,
        order: seq,
        mode: effectiveMode,
        text: snapshot.text,
        sender: { kind: "login", loginId: "owner" },
        ...(optimisticAttachments.length === 0 ? {} : { attachments: optimisticAttachments }),
      }
      setOptimisticPending((current) => [...current, { sessionId: targetSessionId, entry: optimisticEntry }])
    }
    if (showOptimisticInChat) {
      onPendingUploadStart(
        {
          id: submissionId,
          sessionId: targetSessionId,
          text: draft.text,
          createdAt: Date.now(),
          attachments: pendingItems,
        },
        Array.from(handedOffUrls),
      )
      for (const item of captured) {
        if (item.uploadPromise !== undefined) {
          void item.uploadPromise
            .then(() => {
              onPendingUploadAttachmentSettled?.(submissionId, item.attachment.uploadId)
            })
            .catch(() => {})
        }
      }
    }
    for (const item of captured) {
      localFilesRef.current.delete(item.attachment.uploadId)
      if (item.attachment.stagingUploadId !== undefined) {
        localFilesRef.current.delete(item.attachment.stagingUploadId)
      }
    }
    for (const url of previewUrlsRef.current) {
      if (!handedOffUrls.has(url)) URL.revokeObjectURL(url)
    }
    previewUrlsRef.current.clear()
    setPreviews(new Map())
    setWrappedMultiline(false)
    setDraftTitleSettings({})
    const clearedDraft = { ...draft, text: "", attachments: [], selection: {}, updatedAt: Date.now() }
    draftRef.current = clearedDraft
    onDraft(clearedDraft)
    onMessageSent?.()
    setStatusText(null)
    const resolvedTargetSessionId = targetSessionId
    enqueueSessionSubmit(resolvedTargetSessionId, async () => {
      try {
        let resolvedAttachments: ReadonlyArray<RetainedAttachmentRef>
        try {
          resolvedAttachments = await resolveCapturedAttachments(captured, resolvedTargetSessionId)
        } catch (failure) {
          if (draftStore !== null && authority !== null) {
            draftStore.updateSubmission(authority, resolvedTargetSessionId, submissionId, {
              state: "rejected",
              message: failure instanceof Error ? failure.message : "upload failed",
            })
            if (sessionIdRef.current === resolvedTargetSessionId) {
              setRecord(draftStore.load(authority, resolvedTargetSessionId))
            }
          }
          if (sessionIdRef.current === resolvedTargetSessionId) {
            setStatusText("Attachment upload failed; restore or revise the draft.")
          }
          return
        }
        try {
          const receipt = await client.submit(resolvedTargetSessionId, {
            text: snapshot.text,
            mode: snapshot.mode,
            submissionId,
            ...(isNewSession ? {} : { selection: snapshot.selection }),
            ...(resolvedAttachments.length === 0 ? {} : { attachments: resolvedAttachments }),
          })
          if (draftStore !== null && authority !== null) {
            draftStore.updateSubmission(authority, resolvedTargetSessionId, submissionId, {
              state: receipt.disposition === "removed" ? "rejected" : "accepted",
            })
            if (sessionIdRef.current === resolvedTargetSessionId) {
              setRecord(draftStore.load(authority, resolvedTargetSessionId))
            }
          }
          if (sessionIdRef.current === resolvedTargetSessionId) setStatusText(null)
        } catch (failure) {
          const rejected = failure instanceof ProtocolError
          if (draftStore !== null && authority !== null) {
            draftStore.updateSubmission(authority, resolvedTargetSessionId, submissionId, {
              state: rejected ? "rejected" : "unknown",
              message: failure instanceof Error ? failure.message : "unknown",
            })
            if (sessionIdRef.current === resolvedTargetSessionId) {
              setRecord(draftStore.load(authority, resolvedTargetSessionId))
            }
          }
          if (sessionIdRef.current === resolvedTargetSessionId) {
            setStatusText(
              rejected
                ? "Submission was rejected; restore or revise the draft."
                : "Acceptance unknown; checking the receipt before retrying.",
            )
          }
          if (rejected) return
          void client
            .inputReceipt(resolvedTargetSessionId, submissionId)
            .then((receipt) => {
              if (receipt !== null) {
                if (draftStore !== null && authority !== null) {
                  draftStore.updateSubmission(authority, resolvedTargetSessionId, submissionId, { state: "accepted" })
                }
                void client.reconcileSubmission(resolvedTargetSessionId, submissionId)
              }
              if (sessionIdRef.current === resolvedTargetSessionId && draftStore !== null && authority !== null) {
                setRecord(draftStore.load(authority, resolvedTargetSessionId))
              }
            })
            .catch(() => {})
        }
      } finally {
        if (showOptimisticInQueue && mountedRef.current) {
          setOptimisticPending((current) => current.filter((item) => item.entry.submissionId !== submissionId))
        }
        if (showOptimisticInChat) {
          onPendingUploadEnd?.(submissionId)
        }
      }
    })
  }

  const stop = async () => {
    const turnId = observation?.execution.activeTurnId ?? projection?.runId ?? null
    if (turnId === null) return
    setStopping(turnId)
    try {
      const result = await client.cancel(turnId)
      if (result?.outcome === "no_longer_current") setStatusText("That turn already ended; execution reconciled.")
    } catch (failure) {
      setStatusText(failure instanceof Error ? failure.message : "Stop failed; retry.")
      setStopping(null)
    }
  }

  useEffect(() => {
    setEditingEntry(null)
    stashedDraftRef.current = null
    setSavingEdit(false)
    setBusyQueueInputId(null)
    setStopping(null)
    setStatusText(null)
    setWrappedMultiline(false)
    setDismissedAtToken(null)
    setPathItems([])
    setPathLoading(false)
    setPathSelectedIndex(0)
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url)
    previewUrlsRef.current.clear()
    stagedHydrationsRef.current.clear()
    failedStagedHydrationsRef.current.clear()
    const emptyPreviews = new Map<string, AttachmentPreviewMeta>()
    previewsRef.current = emptyPreviews
    setPreviews(emptyPreviews)
  }, [sessionId, setStatusText])

  useEffect(() => {
    if (connected) failedStagedHydrationsRef.current.clear()
  }, [connected])

  const activeAtToken = useMemo(
    () => (draft === null ? null : extractAtCompletionToken(draft.text, cursorPos)),
    [cursorPos, draft],
  )
  const atTokenDismissed =
    activeAtToken !== null &&
    dismissedAtToken !== null &&
    dismissedAtToken.start === activeAtToken.start &&
    dismissedAtToken.end === activeAtToken.end &&
    dismissedAtToken.query === activeAtToken.query
  const atPopupOpen = activeAtToken !== null && !atTokenDismissed
  const atPopupOpenRef = useRef(atPopupOpen)
  atPopupOpenRef.current = atPopupOpen

  useEffect(() => {
    if (dismissedAtToken === null) return
    if (
      activeAtToken === null ||
      activeAtToken.start !== dismissedAtToken.start ||
      activeAtToken.end !== dismissedAtToken.end ||
      activeAtToken.query !== dismissedAtToken.query
    ) {
      setDismissedAtToken(null)
    }
  }, [activeAtToken, dismissedAtToken])

  useEffect(() => {
    if (!atPopupOpen || activeAtToken === null) {
      pathRequestSeqRef.current += 1
      setPathItems([])
      setPathLoading(false)
      setPathSelectedIndex(0)
      return
    }
    if (!connected) {
      pathRequestSeqRef.current += 1
      setPathItems([])
      setPathLoading(false)
      setPathSelectedIndex(0)
      return
    }
    const query = activeAtToken.query
    const seq = ++pathRequestSeqRef.current
    setPathLoading(true)
    const delayMs = query === "" || query.endsWith("/") ? 0 : 60
    const timer = setTimeout(() => {
      void client
        .completePaths(sessionId, query, 15)
        .then((result) => {
          if (!mountedRef.current || pathRequestSeqRef.current !== seq) return
          setPathItems(result.items)
          setPathLoading(false)
          setPathSelectedIndex(0)
        })
        .catch(() => {
          if (!mountedRef.current || pathRequestSeqRef.current !== seq) return
          setPathItems([])
          setPathLoading(false)
          setPathSelectedIndex(0)
        })
    }, delayMs)
    return () => clearTimeout(timer)
  }, [activeAtToken?.query, atPopupOpen, client, connected, sessionId])

  const selectPathCompletion = (item: PathCompletionItem, requestedMode: "accept" | "drill") => {
    const currentDraft = draftRef.current
    if (currentDraft === null) return
    const liveCursor = textarea.current?.selectionStart ?? cursorPos
    const token = extractAtCompletionToken(currentDraft.text, liveCursor) ?? activeAtToken
    if (token === null) return
    const mode: "accept" | "drill" =
      requestedMode === "drill" && item.kind === "directory" && !/\s/.test(item.path) ? "drill" : "accept"
    const applied = applyAtCompletion(currentDraft.text, token, item, mode)
    setDismissedAtToken(null)
    save({ text: applied.text })
    setCursorPos(applied.cursor)
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        const el = textarea.current
        if (el !== null) {
          el.focus()
          el.setSelectionRange(applied.cursor, applied.cursor)
        }
      })
    }
  }

  const syncTextareaCursor = (target: HTMLTextAreaElement) => {
    const next = target.selectionStart ?? target.value.length
    setCursorPos((current) => (current === next ? current : next))
  }

  const handleAtAutocompleteKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!atPopupOpen || event.nativeEvent.isComposing) return false
    if (event.key === "ArrowDown") {
      event.preventDefault()
      if (pathItems.length > 0) {
        setPathSelectedIndex((current) => (current + 1) % pathItems.length)
      }
      return true
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      if (pathItems.length > 0) {
        setPathSelectedIndex((current) => (current - 1 + pathItems.length) % pathItems.length)
      }
      return true
    }
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      setDismissedAtToken(activeAtToken)
      return true
    }
    if (event.key === "Tab" && pathItems.length > 0) {
      const selected = pathItems[pathSelectedIndex] ?? pathItems[0]
      if (selected !== undefined) {
        event.preventDefault()
        selectPathCompletion(selected, selected.kind === "directory" ? "drill" : "accept")
        return true
      }
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      pathItems.length > 0
    ) {
      const selected = pathItems[pathSelectedIndex] ?? pathItems[0]
      if (selected !== undefined) {
        event.preventDefault()
        selectPathCompletion(selected, "accept")
        return true
      }
    }
    return false
  }

  // Hydrate image and PDF previews for unclaimed staged uploads (via `/v1/uploads/:id/content`)
  // and claimed retained draft attachments (via `/v1/content/...`, e.g. pending-input edits).
  const retainedAttachments = draft?.attachments
  const activeDraftId = draft?.id ?? null
  useEffect(() => {
    if (activeDraftId === null || retainedAttachments === undefined || retainedAttachments.length === 0) return
    let active = true
    for (const attachment of retainedAttachments) {
      const ref = attachment.attachment
      if (ref === undefined) continue
      const key = attachment.uploadId
      if (attachment.stagingUploadId !== undefined) {
        const hasPreview =
          previewsRef.current.has(key) || previewsRef.current.has(attachment.stagingUploadId)
        if (hasPreview || stagedHydrationsRef.current.has(attachment.stagingUploadId)) {
          continue
        }
        const hasCachedFile =
          localFilesRef.current.has(key) || localFilesRef.current.has(attachment.stagingUploadId)
        if (!hasCachedFile) {
          if (
            !connected ||
            attachment.state !== "ready" ||
            failedStagedHydrationsRef.current.has(attachment.stagingUploadId)
          ) {
            continue
          }
        }
        stagedHydrationsRef.current.add(attachment.stagingUploadId)
        hydrateStagedUploadPreview(attachment.stagingUploadId, ref, sessionId, activeDraftId)
        continue
      }
      if (sessionId === null) continue
      if (isImageAttachment(attachment)) {
        const cachedUrl = client.cachedMediaUrl(sessionId, ref.contentId, ref.attachmentId)
        if (cachedUrl !== null) {
          setPreviews((current) => {
            if (current.get(key)?.objectUrl === cachedUrl) return current
            const next = new Map(current)
            next.set(key, { ...(next.get(key) ?? {}), objectUrl: cachedUrl })
            return next
          })
          continue
        }
        void client
          .loadMediaUrl(sessionId, ref.contentId, ref.attachmentId)
          .then((url) => {
            if (!active) return
            setPreviews((current) => {
              if (current.get(key)?.objectUrl === url) return current
              const next = new Map(current)
              next.set(key, { ...(next.get(key) ?? {}), objectUrl: url })
              return next
            })
          })
          .catch(() => {})
      } else if (isPdfAttachment(attachment.mediaType, attachment.name)) {
        const retainedKey = retainedPdfThumbnailCacheKey(sessionId, ref.contentId, ref.attachmentId)
        const cachedThumb = getCachedPdfThumbnail(retainedKey)
        if (cachedThumb !== null) {
          setPreviews((current) => {
            if (current.get(key)?.pdfThumbnailUrl === cachedThumb.dataUrl) return current
            const next = new Map(current)
            next.set(key, {
              ...(next.get(key) ?? {}),
              pdfThumbnailUrl: cachedThumb.dataUrl,
              pdfPageCount: cachedThumb.pageCount,
              pdfThumbnailLoading: false,
            })
            return next
          })
          continue
        }
        setPreviews((current) => {
          const existing = current.get(key)
          if (existing?.pdfThumbnailUrl !== undefined || existing?.pdfThumbnailLoading === true) return current
          const next = new Map(current)
          next.set(key, { ...(existing ?? {}), pdfThumbnailLoading: true })
          return next
        })
        void client
          .downloadContent(sessionId, ref.contentId, ref.attachmentId)
          .then((blob) => renderPdfThumbnail(blob, retainedKey))
          .then((info) => {
            if (!active) return
            setPreviews((current) => {
              const next = new Map(current)
              next.set(key, {
                ...(next.get(key) ?? {}),
                pdfThumbnailLoading: false,
                ...(info === null ? {} : { pdfThumbnailUrl: info.dataUrl, pdfPageCount: info.pageCount }),
              })
              return next
            })
          })
          .catch(() => {
            if (!active) return
            setPreviews((current) => {
              const next = new Map(current)
              next.set(key, { ...(next.get(key) ?? {}), pdfThumbnailLoading: false })
              return next
            })
          })
      }
    }
    return () => {
      active = false
    }
  }, [activeDraftId, client, connected, hydrateStagedUploadPreview, retainedAttachments, sessionId])

  useEffect(() => {
    if (editingEntry === null) return
    const stillWaiting = userPending.some((entry) => entry.inputId === editingEntry.inputId)
    if (!stillWaiting) {
      setEditingEntry(null)
      stashedDraftRef.current = null
      setStatusText("That queued message was already sent — your draft is kept here.")
    }
  }, [editingEntry, setStatusText, userPending])

  const beginEditQueueEntry = (entry: PendingInput) => {
    const current = draftRef.current
    if (current === null) return
    if (editingEntry === null) {
      stashedDraftRef.current = {
        text: current.text,
        attachments: current.attachments,
        selection: current.selection,
      }
    }
    const restoredAttachments: ReadonlyArray<DraftAttachment> = (entry.attachments ?? []).map((attachment) => ({
      uploadId: attachment.attachmentId,
      name: attachment.name,
      mediaType: attachment.mediaType,
      size: 0,
      sha256: attachment.digest,
      state: "ready",
      attachment,
    }))
    setEditingEntry(entry)
    setStatusText(null)
    save({ text: entry.text, attachments: restoredAttachments })
    requestAnimationFrame(() => {
      const el = textarea.current
      if (el !== null) {
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      }
    })
  }

  const cancelEditQueueEntry = () => {
    const stashed = stashedDraftRef.current
    stashedDraftRef.current = null
    setEditingEntry(null)
    if (stashed !== null) {
      save({ text: stashed.text, attachments: stashed.attachments, selection: stashed.selection })
    } else {
      save({ text: "", attachments: [] })
    }
  }

  const saveEditQueueEntry = async () => {
    if (editingEntry === null || sessionId === null || draft === null || !canSend) return
    const captured = captureAttachments(draft.attachments)
    setSavingEdit(true)
    setStatusText(null)
    try {
      const resolvedAttachments = await resolveCapturedAttachments(captured, sessionId)
      await client.updatePendingInput(sessionId, editingEntry.inputId, {
        text: draft.text,
        attachments: resolvedAttachments,
        ...(Object.keys(draft.selection).length === 0 ? {} : { selection: draft.selection }),
      })
      const stashed = stashedDraftRef.current
      stashedDraftRef.current = null
      setEditingEntry(null)
      setWrappedMultiline(false)
      if (stashed !== null) {
        save({ text: stashed.text, attachments: stashed.attachments, selection: stashed.selection })
      } else {
        save({ text: "", attachments: [] })
      }
    } catch (failure) {
      if (failure instanceof ProtocolError && failure.code === ErrorCode.notFound) {
        stashedDraftRef.current = null
        setEditingEntry(null)
        setStatusText("That queued message was already sent — your draft is kept here.")
      } else {
        setStatusText(failure instanceof Error ? failure.message : "Could not update queued message.")
      }
    } finally {
      setSavingEdit(false)
    }
  }

  const sendNowQueueEntry = async (entry: PendingInput) => {
    if (sessionId === null) return
    setBusyQueueInputId(entry.inputId)
    try {
      await client.sendNowPendingInput(sessionId, entry.inputId)
      if (editingEntry?.inputId === entry.inputId) {
        cancelEditQueueEntry()
      }
      onMessageSent?.()
    } catch (failure) {
      if (failure instanceof ProtocolError && failure.code === ErrorCode.notFound) {
        if (editingEntry?.inputId === entry.inputId) {
          stashedDraftRef.current = null
          setEditingEntry(null)
        }
      } else {
        setStatusText(failure instanceof Error ? failure.message : "Could not send pending input now.")
      }
    } finally {
      setBusyQueueInputId((current) => (current === entry.inputId ? null : current))
    }
  }

  const deleteQueueEntry = async (entry: PendingInput) => {
    if (sessionId === null) return
    setBusyQueueInputId(entry.inputId)
    try {
      await client.deletePendingInput(sessionId, entry.inputId)
      if (editingEntry?.inputId === entry.inputId) {
        cancelEditQueueEntry()
      }
    } catch (failure) {
      if (failure instanceof ProtocolError && failure.code === ErrorCode.notFound) {
        if (editingEntry?.inputId === entry.inputId) {
          stashedDraftRef.current = null
          setEditingEntry(null)
        }
      } else {
        setStatusText(failure instanceof Error ? failure.message : "Could not remove queued message.")
      }
    } finally {
      setBusyQueueInputId((current) => (current === entry.inputId ? null : current))
    }
  }

  const reorderQueueEntries = async (inputIds: ReadonlyArray<string>) => {
    if (sessionId === null || inputIds.length < 2) return
    try {
      await client.reorderPendingInputs(sessionId, inputIds)
    } catch (failure) {
      if (!(failure instanceof ProtocolError && failure.code === ErrorCode.notFound)) {
        setStatusText(failure instanceof Error ? failure.message : "Could not reorder pending inputs.")
      }
    }
  }

  const submitFromKeyboard = (secondaryPressed: boolean) => {
    if (!canSend) return
    if (editingEntry !== null) {
      void saveEditQueueEntry()
      return
    }
    if (isRunning) {
      void send(secondaryPressed ? secondaryRunningMode : primaryRunningMode)
      return
    }
    void send("steer")
  }

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (handleAtAutocompleteKeyDown(event)) return
    if (event.key === "Escape" && editingEntry !== null) {
      event.preventDefault()
      event.stopPropagation()
      cancelEditQueueEntry()
      return
    }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
      const apple = isApplePlatform()
      if (!apple && event.metaKey) return
      event.preventDefault()
      const secondaryPressed = apple ? event.metaKey || event.ctrlKey : event.ctrlKey
      submitFromKeyboard(secondaryPressed)
    }
  }

  const globalKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {})
  globalKeyDownRef.current = (event: KeyboardEvent) => {
    if (!canSend || atPopupOpenRef.current) return
    const decision = shouldTriggerGlobalComposerSubmit(
      event,
      textarea.current,
      typeof document === "undefined" ? null : document,
    )
    if (!decision.trigger) return
    event.preventDefault()
    submitFromKeyboard(decision.secondaryPressed)
  }

  useEffect(() => {
    if (typeof window === "undefined") return
    const onKeyDown = (event: KeyboardEvent) => globalKeyDownRef.current(event)
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  useEffect(() => {
    if (stopping !== null && observation !== undefined && observation.execution.activeTurnId !== stopping) {
      setStopping(null)
    }
  }, [observation, stopping])

  const openQuestions = useMemo(
    () =>
      (projection?.items ?? []).filter(
        (item): item is Extract<typeof item, { kind: "questions" }> => item.kind === "questions" && item.open,
      ),
    [projection?.items],
  )
  const hasPermissions = (projection?.permissions.length ?? 0) > 0

  if (draft === null) return null

  const attachButton = (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label="Attach files"
            className="text-foreground/85 hover:bg-foreground/[0.08] hover:text-foreground active:bg-foreground/[0.12] focus-visible:ring-ring/60 inline-flex size-7 shrink-0 items-center justify-center rounded-[8px] bg-transparent outline-none transition-colors focus-visible:ring-2"
            onPointerEnter={() => preloadPdfJs()}
            onFocus={() => preloadPdfJs()}
            onClick={() => {
              preloadPdfJs()
              fileInput.current?.click()
            }}
          />
        }
      >
        <ClaudePlusIcon className="size-5" />
      </TooltipTrigger>
      <TooltipContent>Attach files</TooltipContent>
    </Tooltip>
  )

  const showStop = composerPrimaryAction({
    isRunning,
    stopping: stopping !== null,
    canSend,
    editing: editingEntry !== null,
  }) === "stop"
  const clickMod = formatPrimaryClickModifier()
  const sendTooltip = !canSend
    ? !connected
      ? "Reconnect to send"
      : !hasConfiguredModel
        ? "Select a configured model to send"
        : "Write a message to send"
    : editingEntry !== null
      ? "Save edit (Enter)"
      : isRunning
        ? primaryRunningMode === "steer"
          ? `Steer (Enter) · Queue (${clickMod}+Enter)`
          : `Queue (Enter) · Steer (${clickMod}+Enter)`
        : "Send message"
  const dropdownSide = centered ? "bottom" : "top"

  const titleChoices: ReadonlyArray<Title> =
    titles.length > 0
      ? titles
      : [
          {
            key: "untitled",
            title: "Untitled",
            description: null,
            preferredSettings: null,
            titleFile: { state: "absent" },
            builtin: true,
            providerId: null,
            toolsets: [],
          },
        ]
  const effectiveDefaultTitle = defaultTitle ?? "untitled"

  const titlePicker = (
    <Select
      value={title}
      onValueChange={(value) => {
        if (value !== null) selectTitle(value)
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label="Title"
        className={cn(
          "text-muted-foreground hover:bg-accent/70 hover:text-foreground min-w-0 max-w-full overflow-hidden border-transparent bg-transparent px-2 text-xs shadow-none dark:bg-transparent dark:hover:bg-accent/70",
          centered ? "h-7 rounded-[8px]" : "h-6",
        )}
      >
        <SelectValue className="min-w-0 truncate">{formatTitleLabel(title, titleChoices)}</SelectValue>
      </SelectTrigger>
      <SelectContent align="start" side={dropdownSide} sideOffset={6} className="rounded-xl p-1 shadow-lg">
        {titleChoices.map((candidate) => (
          <SelectItem
            key={candidate.key}
            value={candidate.key}
            className="rounded-lg py-1.5 pr-8 pl-2.5 text-xs"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{candidate.title}</span>
              {candidate.key === effectiveDefaultTitle && (
                <span className="text-muted-foreground shrink-0 text-[11px]">default</span>
              )}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )

  const modelPicker = (
    <ModelAndEffortPicker
      models={models}
      defaultModelId={effectiveDefaultModel}
      model={model}
      effort={effort}
      side={dropdownSide}
      onSelectModel={selectModel}
    />
  )

  const rightActions = (
    <div className="flex shrink-0 items-center">
      {showStop ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label="Stop"
                disabled={stopping !== null}
                className="text-foreground hover:bg-foreground/[0.08] active:bg-foreground/[0.12] focus-visible:ring-ring/60 inline-flex size-7 items-center justify-center rounded-[8px] bg-transparent outline-none transition-colors disabled:opacity-40 focus-visible:ring-2"
                onClick={() => void stop()}
              />
            }
          >
            <ClaudeStopIcon className="size-5" />
          </TooltipTrigger>
          <TooltipContent>{stopping !== null ? "Stopping…" : "Stop"}</TooltipContent>
        </Tooltip>
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                disabled={!canSend}
                className={cn(
                  "focus-visible:ring-ring/60 inline-flex size-7 items-center justify-center rounded-[8px] outline-none transition-colors focus-visible:ring-2",
                  centered
                    ? canSend
                      ? "bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80"
                      : "bg-transparent text-foreground/30"
                    : canSend
                      ? "bg-transparent text-foreground hover:bg-foreground/[0.08] active:bg-foreground/[0.12]"
                      : "bg-transparent text-foreground/30",
                )}
                onClick={() => {
                  if (editingEntry !== null) void saveEditQueueEntry()
                  else void send()
                }}
              />
            }
          >
            {savingEdit ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : centered ? (
              <ClaudeArrowUpIcon className="size-4" />
            ) : (
              <ClaudeSendIcon className="size-5" />
            )}
            <span className="sr-only">{editingEntry !== null ? "Save edit" : "Send"}</span>
          </TooltipTrigger>
          <TooltipContent>{sendTooltip}</TooltipContent>
        </Tooltip>
      )}
    </div>
  )

  const fileInputEl = (
    <input
      ref={fileInput}
      type="file"
      className="hidden"
      multiple
      onChange={(event) => {
        if (event.target.files !== null) attachMany(event.target.files)
        event.target.value = ""
      }}
    />
  )

  const attachmentsEl = hasAttachments ? (
    <AttachmentsStrip
      sessionId={sessionId}
      attachments={draft.attachments}
      previews={previews}
      localFiles={localFilesRef.current}
      onRemove={removeAttachment}
      onReupload={(attachment) => {
        removeAttachment(attachment)
        fileInput.current?.click()
      }}
    />
  ) : null

  const cardDropProps = {
    onClick: (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null
      if (target?.closest("button, a, [role='button'], input, textarea")) return
      textarea.current?.focus()
    },
    onDragEnter: (event: React.DragEvent<HTMLDivElement>) => {
      if (event.dataTransfer.types.includes("Files")) {
        preloadPdfJs()
      }
    },
    onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
      if (event.dataTransfer.types.includes("Files")) {
        event.preventDefault()
        setDraggingFiles(true)
      }
    },
    onDragLeave: () => setDraggingFiles(false),
    onDrop: (event: React.DragEvent<HTMLDivElement>) => {
      if (event.dataTransfer.files.length > 0) {
        event.preventDefault()
        setDraggingFiles(false)
        attachMany(event.dataTransfer.files)
      }
    },
  }

  const bannerEl = (
    <InputComposerBanner
      openQuestions={openQuestions}
      hasPermissions={hasPermissions}
      inputs={visibleUserPending}
      editingInputId={editingEntry?.inputId ?? null}
      busyInputId={busyQueueInputId}
      isRunning={isRunning}
      canRetry={canRetry}
      retryReason={retryReason}
      retrying={retrying}
      retryDisabled={!hasConfiguredModel}
      onSendNow={(entry) => void sendNowQueueEntry(entry)}
      onEdit={beginEditQueueEntry}
      onCancelEdit={cancelEditQueueEntry}
      onDelete={(entry) => void deleteQueueEntry(entry)}
      onReorder={(inputIds) => void reorderQueueEntries(inputIds)}
      onRetry={onRetry}
      className={centered ? "mx-3.5" : undefined}
    />
  )

  const pathPopupEmptyHint = !connected
    ? "Reconnect to search paths"
    : sessionId === null &&
        activeAtToken !== null &&
        !activeAtToken.query.startsWith("/") &&
        !activeAtToken.query.startsWith("~")
      ? "Type / or ~/ to browse host paths"
      : "No matching files or directories"

  const pathPopupEl = atPopupOpen ? (
    <PathAutocompletePopup
      id={pathPopupId}
      items={pathItems}
      selectedIndex={Math.min(pathSelectedIndex, Math.max(0, pathItems.length - 1))}
      loading={pathLoading}
      emptyHint={pathPopupEmptyHint}
      placement={centered ? "below" : "above"}
      onSelect={selectPathCompletion}
      onHoverIndex={setPathSelectedIndex}
    />
  ) : null

  const textareaAriaProps = atPopupOpen
    ? {
        "aria-autocomplete": "list" as const,
        "aria-expanded": true,
        "aria-controls": pathPopupId,
        "aria-activedescendant":
          pathItems.length > 0
            ? `${pathPopupId}-option-${Math.min(pathSelectedIndex, pathItems.length - 1)}`
            : undefined,
      }
    : {
        "aria-autocomplete": "list" as const,
        "aria-expanded": false,
      }

  const handleTextareaChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    save({ text: event.target.value })
    syncTextareaCursor(event.target)
  }

  if (centered) {
    return (
      <div data-slot="composer-centered-host" className="flex w-full max-w-[42rem] flex-col">
        {bannerEl}
        <div
          data-slot="composer-card"
          data-variant="centered"
          data-multiline="true"
          data-dragging={draggingFiles ? "true" : "false"}
          {...cardDropProps}
          className={cn(
            "composer-card bg-popover text-popover-foreground relative z-10 flex flex-col gap-y-2 rounded-[16px] px-3.5 pt-3.5 pb-2.5 transition-shadow duration-150",
            draggingFiles && "bg-accent/25",
          )}
        >
          {pathPopupEl}
          {fileInputEl}
          {attachmentsEl}
          <textarea
            ref={textarea}
            aria-label="Message"
            {...textareaAriaProps}
            rows={2}
            className="scrollbar-compact min-h-[56px] max-h-[min(24rem,40dvh)] w-full resize-none overflow-y-auto bg-transparent px-1 py-0.5 text-[15px] leading-[22px] text-foreground outline-none placeholder:text-muted-foreground"
            placeholder={connected ? "How can I help you today?" : "Draft saved here; reconnect to send"}
            value={draft.text}
            onChange={handleTextareaChange}
            onSelect={(event) => syncTextareaCursor(event.currentTarget)}
            onClick={(event) => syncTextareaCursor(event.currentTarget)}
            onKeyUp={(event) => syncTextareaCursor(event.currentTarget)}
            onPaste={handleComposerPaste}
            onKeyDown={(event) => {
              if (handleAtAutocompleteKeyDown(event)) return
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault()
                if (canSend) void send()
              }
            }}
          />
          <div className="mt-1 flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 shrink items-center gap-1">
              {attachButton}
              {titlePicker}
            </div>
            <div className="flex min-w-0 shrink items-center gap-1.5">
              {modelPicker}
              {rightActions}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="composer-dock-host pointer-events-auto px-4 pb-2.5">
      <div className="mx-auto flex w-full max-w-3xl flex-col">
        <div className="flex flex-col">
          {bannerEl}

          <div
            data-slot="composer-card"
            data-variant="docked"
            data-multiline={isMultiline ? "true" : "false"}
            data-dragging={draggingFiles ? "true" : "false"}
            {...cardDropProps}
            className={cn(
              "composer-card bg-popover text-popover-foreground relative z-10 flex flex-col gap-y-2 rounded-[14px] p-2 transition-shadow duration-150",
              draggingFiles && "bg-accent/25",
            )}
          >
            {pathPopupEl}
            {fileInputEl}
            {attachmentsEl}

            {isMultiline ? (
              <>
                <textarea
                  ref={textarea}
                  aria-label="Message"
                  {...textareaAriaProps}
                  rows={1}
                  className="scrollbar-compact min-h-[28px] max-h-[min(24rem,40dvh)] w-full resize-none overflow-y-auto bg-transparent px-2 py-[3.5px] text-[15px] leading-[21px] text-foreground outline-none placeholder:text-muted-foreground"
                  placeholder={connected ? "Write a message…" : "Draft saved here; reconnect to send"}
                  value={draft.text}
                  onChange={handleTextareaChange}
                  onSelect={(event) => syncTextareaCursor(event.currentTarget)}
                  onClick={(event) => syncTextareaCursor(event.currentTarget)}
                  onKeyUp={(event) => syncTextareaCursor(event.currentTarget)}
                  onPaste={handleComposerPaste}
                  onKeyDown={handleComposerKeyDown}
                />
                <div className="flex h-7 items-center justify-between gap-2">
                  {attachButton}
                  {rightActions}
                </div>
              </>
            ) : (
              <div className="flex items-end gap-2">
                {attachButton}
                <textarea
                  ref={textarea}
                  aria-label="Message"
                  {...textareaAriaProps}
                  rows={1}
                  className="scrollbar-compact min-h-[28px] max-h-[min(24rem,40dvh)] min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-[3.5px] text-[15px] leading-[21px] text-foreground outline-none placeholder:text-muted-foreground"
                  placeholder={connected ? "Write a message…" : "Draft saved here; reconnect to send"}
                  value={draft.text}
                  onChange={handleTextareaChange}
                  onSelect={(event) => syncTextareaCursor(event.currentTarget)}
                  onClick={(event) => syncTextareaCursor(event.currentTarget)}
                  onKeyUp={(event) => syncTextareaCursor(event.currentTarget)}
                  onPaste={handleComposerPaste}
                  onKeyDown={handleComposerKeyDown}
                />
                {rightActions}
              </div>
            )}
          </div>
        </div>

        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {titlePicker}
            {checkpointWindowControl}
          </div>

          <div className="ml-auto flex min-w-0 max-w-full items-center">
            {modelPicker}
          </div>
        </div>
      </div>
    </div>
  )
}
