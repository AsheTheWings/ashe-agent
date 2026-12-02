import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  HelpCircleIcon,
  Loader2Icon,
  PaperclipIcon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react"
import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { cn } from "cn"
import { useClient, useClientState } from "@/app/client-context.tsx"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx"
import { Badge } from "@/components/ui/badge.tsx"
import { Button } from "@/components/ui/button.tsx"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx"
import { Input } from "@/components/ui/input.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import { isDisplayableImage } from "@/session/client.ts"
import type { PendingPermission, QuestionsItem, UserAttachmentRef } from "@/session/projection.ts"
import { PlainText } from "./markdown.tsx"

let renderFailureReporter: (() => void) | null = null
let draftFailureReporter: (() => void) | null = null

export const setRenderFailureReporter = (reporter: (() => void) | null) => {
  renderFailureReporter = reporter
}

export const setDraftFailureReporter = (reporter: (() => void) | null) => {
  draftFailureReporter = reporter
}

export const reportDraftFailure = () => {
  draftFailureReporter?.()
}

export class BlockBoundary extends Component<
  { readonly children: ReactNode; readonly fallback?: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    renderFailureReporter?.()
  }
  override render() {
    return this.state.failed ? (
      <Alert variant="destructive" className="my-1">
        <AlertTriangleIcon className="size-4" />
        <AlertTitle>Block render error</AlertTitle>
        <AlertDescription className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span>This block failed to render; the rest of the session remains usable.</span>
            <Button type="button" size="xs" variant="outline" onClick={() => this.setState({ failed: false })}>
              Retry
            </Button>
          </div>
          {this.props.fallback !== undefined && <div>{this.props.fallback}</div>}
        </AlertDescription>
      </Alert>
    ) : (
      this.props.children
    )
  }
}

export const DisclosureCard = ({
  summary,
  children,
  defaultOpen = false,
  className,
}: {
  readonly summary: ReactNode
  readonly children: ReactNode
  readonly defaultOpen?: boolean
  readonly className?: string
}) => {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={cn("bg-card rounded-xl border", className)}>
      <CollapsibleTrigger className="hover:bg-muted/50 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-start text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRightIcon className={cn("text-muted-foreground size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="flex min-w-0 flex-1 items-center gap-2">{summary}</span>
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted className={cn("border-t px-3 py-2.5 text-sm", !open && "hidden")}>
        {children}
      </CollapsibleContent>
    </Collapsible>
  )
}

export type RetainedMediaItem = {
  readonly key: string
  readonly content: { readonly contentId: string; readonly representationId: string; readonly mediaType: string }
  readonly name: string
  readonly referenceId: string
}

const useRetainedImageUrl = (
  contentId: string,
  referenceId: string,
  enabled: boolean,
): { readonly url: string | null; readonly error: string | null } => {
  const client = useClient()
  const sessionId = useClientState((state) => state.activeSessionId)
  const cacheKey = sessionId === null ? "" : `${sessionId}\0${contentId}\0${referenceId}`
  const cached = enabled && sessionId !== null ? client.cachedMediaUrl(sessionId, contentId, referenceId) : null
  const [loaded, setLoaded] = useState<{
    readonly key: string
    readonly url: string | null
    readonly error: string | null
  }>(() => ({ key: cacheKey, url: cached, error: null }))

  useEffect(() => {
    if (!enabled || sessionId === null || cached !== null) return
    let active = true
    void client
      .loadMediaUrl(sessionId, contentId, referenceId)
      .then((nextUrl) => {
        if (!active) return
        setLoaded({ key: cacheKey, url: nextUrl, error: null })
      })
      .catch((failure: unknown) => {
        if (!active) return
        setLoaded({
          key: cacheKey,
          url: null,
          error: failure instanceof Error ? failure.message : "download failed",
        })
      })
    return () => {
      active = false
    }
  }, [cacheKey, cached, client, contentId, enabled, referenceId, sessionId])

  if (!enabled || sessionId === null) return { url: null, error: null }
  if (cached !== null) return { url: cached, error: null }
  if (loaded.key === cacheKey) return { url: loaded.url, error: loaded.error }
  return { url: null, error: null }
}

const triggerBlobDownload = (blob: Blob, filename: string) => {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return
  const objectUrl = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = objectUrl
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => {
    if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(objectUrl)
  }, 1000)
}

const RetainedFileDownload = ({
  entry,
  referenceId,
}: {
  readonly entry: {
    readonly content: { readonly contentId: string; readonly representationId: string; readonly mediaType: string }
    readonly name: string
  }
  readonly referenceId: string
}) => {
  const client = useClient()
  const sessionId = useClientState((state) => state.activeSessionId)
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleDownload = async () => {
    if (sessionId === null || downloading) return
    setDownloading(true)
    setError(null)
    try {
      const blob = await client.downloadContent(sessionId, entry.content.contentId, referenceId)
      triggerBlobDownload(blob, entry.name)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "download failed")
    } finally {
      setDownloading(false)
    }
  }

  if (entry.content.mediaType === "application/pdf") {
    return (
      <div className="bg-muted/40 inline-flex flex-col gap-1 rounded-lg border p-2.5 text-xs">
        <button
          type="button"
          disabled={downloading || sessionId === null}
          onClick={() => void handleDownload()}
          className="text-primary inline-flex items-center gap-1.5 self-start font-medium underline underline-offset-2 disabled:opacity-60"
        >
          {downloading ? <Loader2Icon className="size-3.5 animate-spin" /> : <DownloadIcon className="size-3.5" />}
          Download PDF original
        </button>
        <span className="text-muted-foreground">Retained page images are not available for this representation.</span>
        {error !== null && <span className="text-destructive">{error}</span>}
      </div>
    )
  }

  return (
    <div className="inline-flex flex-col gap-1 text-xs">
      <button
        type="button"
        disabled={downloading || sessionId === null}
        onClick={() => void handleDownload()}
        className="text-primary inline-flex items-center gap-1.5 self-start font-medium underline underline-offset-2 disabled:opacity-60"
      >
        {downloading ? <Loader2Icon className="size-3.5 animate-spin" /> : <DownloadIcon className="size-3.5" />}
        Download {entry.name} ({entry.content.mediaType})
      </button>
      {error !== null && <span className="text-destructive">{error}</span>}
    </div>
  )
}

const ImageLightbox = ({
  images,
  index,
  onIndexChange,
  onClose,
}: {
  readonly images: ReadonlyArray<RetainedMediaItem>
  readonly index: number
  readonly onIndexChange: (nextIndex: number) => void
  readonly onClose: () => void
}) => {
  const clampedIndex = Math.max(0, Math.min(index, images.length - 1))
  const current = images[clampedIndex]
  const { url, error } = useRetainedImageUrl(
    current?.content.contentId ?? "",
    current?.referenceId ?? "",
    current !== undefined,
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      } else if (event.key === "ArrowLeft" && images.length > 1) {
        event.preventDefault()
        event.stopPropagation()
        onIndexChange((clampedIndex - 1 + images.length) % images.length)
      } else if (event.key === "ArrowRight" && images.length > 1) {
        event.preventDefault()
        event.stopPropagation()
        onIndexChange((clampedIndex + 1) % images.length)
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [clampedIndex, images.length, onClose, onIndexChange])

  if (current === undefined) return null

  const overlay = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={current.name}
      data-slot="image-lightbox"
      onClick={onClose}
      className="fixed inset-0 z-50 flex flex-col bg-black/85 p-4 backdrop-blur-xs sm:p-6"
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3 pb-3 text-white/90"
      >
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="truncate font-mono">{current.name}</span>
          {images.length > 1 && (
            <span className="shrink-0 text-white/60 tabular-nums">
              {clampedIndex + 1} / {images.length}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {url !== null && (
            <a
              href={url}
              download={current.name}
              aria-label={`Download ${current.name}`}
              className="inline-flex size-8 items-center justify-center rounded-md text-white/80 transition-colors hover:bg-white/10 hover:text-white"
            >
              <DownloadIcon className="size-4" />
            </a>
          )}
          <button
            type="button"
            aria-label="Close image preview"
            onClick={onClose}
            className="inline-flex size-8 items-center justify-center rounded-md text-white/80 transition-colors hover:bg-white/10 hover:text-white"
          >
            <XIcon className="size-4" />
          </button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center">
        {images.length > 1 && (
          <button
            type="button"
            aria-label="Previous image"
            onClick={(event) => {
              event.stopPropagation()
              onIndexChange((clampedIndex - 1 + images.length) % images.length)
            }}
            className="absolute left-0 z-10 inline-flex size-10 items-center justify-center rounded-full bg-black/50 text-white/85 transition-colors hover:bg-black/75 hover:text-white"
          >
            <ChevronLeftIcon className="size-5" />
          </button>
        )}

        {error !== null ? (
          <span className="text-destructive text-sm" onClick={(event) => event.stopPropagation()}>
            {error}
          </span>
        ) : url === null ? (
          <Loader2Icon className="size-6 animate-spin text-white/75" />
        ) : (
          <img
            src={url}
            alt={current.name}
            onClick={(event) => event.stopPropagation()}
            className="max-h-[84vh] max-w-[90vw] rounded-lg object-contain shadow-2xl"
          />
        )}

        {images.length > 1 && (
          <button
            type="button"
            aria-label="Next image"
            onClick={(event) => {
              event.stopPropagation()
              onIndexChange((clampedIndex + 1) % images.length)
            }}
            className="absolute right-0 z-10 inline-flex size-10 items-center justify-center rounded-full bg-black/50 text-white/85 transition-colors hover:bg-black/75 hover:text-white"
          >
            <ChevronRightIcon className="size-5" />
          </button>
        )}
      </div>
    </div>
  )

  return typeof document === "undefined" ? overlay : createPortal(overlay, document.body)
}

const RetainedImageView = ({
  item,
  variant,
  onOpen,
}: {
  readonly item: RetainedMediaItem
  readonly variant: "single" | "grid" | "chat-thumb"
  readonly onOpen: () => void
}) => {
  const { url, error } = useRetainedImageUrl(item.content.contentId, item.referenceId, true)

  if (variant === "chat-thumb") {
    if (error !== null) {
      return (
        <span
          title={`${item.name}: ${error}`}
          className="border-destructive/40 bg-destructive/10 text-destructive inline-flex size-16 items-center justify-center rounded-lg border px-1 text-center text-[10px]"
        >
          Failed
        </span>
      )
    }
    return (
      <button
        type="button"
        data-slot="chat-image-thumb"
        title={item.name}
        aria-label={`Preview ${item.name}`}
        onClick={onOpen}
        className="border-border/60 bg-background/40 focus-visible:ring-ring relative size-16 shrink-0 overflow-hidden rounded-lg border transition-opacity outline-none hover:opacity-90 focus-visible:ring-2"
      >
        {url === null ? (
          <span className="bg-muted/50 block h-full w-full animate-pulse" />
        ) : (
          <img src={url} alt={item.name} className="h-full w-full object-cover" />
        )}
      </button>
    )
  }

  if (variant === "grid") {
    return (
      <button
        type="button"
        data-slot="media-grid-item"
        title={item.name}
        aria-label={`Preview ${item.name}`}
        onClick={onOpen}
        className="border-border/70 bg-muted/25 hover:border-ring/60 focus-visible:ring-ring group flex flex-col overflow-hidden rounded-lg border text-start transition-colors outline-none focus-visible:ring-2"
      >
        <div className="flex h-48 w-full items-center justify-center overflow-hidden p-1.5">
          {error !== null ? (
            <span className="text-destructive px-2 text-center text-xs">{error}</span>
          ) : url === null ? (
            <span className="bg-muted/50 block h-full w-full animate-pulse rounded" />
          ) : (
            <img src={url} alt={item.name} className="max-h-full max-w-full rounded-sm object-contain" />
          )}
        </div>
        <div className="border-border/60 bg-background/70 text-muted-foreground w-full truncate border-t px-2 py-1 font-mono text-[11px]">
          {item.name}
        </div>
      </button>
    )
  }

  if (error !== null) return <span className="text-destructive text-xs">{error}</span>
  if (url === null) {
    return (
      <div
        data-slot="media-image-placeholder"
        className="bg-muted/40 h-48 w-64 max-w-full animate-pulse rounded-lg border"
      />
    )
  }
  return (
    <button
      type="button"
      data-slot="media-image-single"
      title={`Inspect ${item.name}`}
      aria-label={`Preview ${item.name}`}
      onClick={onOpen}
      className="focus-visible:ring-ring inline-flex max-w-full self-start rounded-lg outline-none focus-visible:ring-2"
    >
      <img
        src={url}
        alt={item.name}
        className="max-h-96 max-w-full cursor-zoom-in rounded-lg border object-contain"
      />
    </button>
  )
}

export const RetainedMedia = ({
  entry,
  referenceId,
}: {
  readonly entry: {
    readonly content: { readonly contentId: string; readonly representationId: string; readonly mediaType: string }
    readonly name: string
  }
  readonly referenceId: string
}) => {
  const [lightboxOpen, setLightboxOpen] = useState(false)
  if (!isDisplayableImage(entry.content.mediaType)) {
    return <RetainedFileDownload entry={entry} referenceId={referenceId} />
  }
  const item: RetainedMediaItem = {
    key: `${entry.content.contentId}:${referenceId}`,
    content: entry.content,
    name: entry.name,
    referenceId,
  }
  return (
    <>
      <RetainedImageView item={item} variant="single" onOpen={() => setLightboxOpen(true)} />
      {lightboxOpen && (
        <ImageLightbox
          images={[item]}
          index={0}
          onIndexChange={() => {}}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </>
  )
}

export const RetainedMediaCollection = ({
  items,
  showSingleCaption = false,
}: {
  readonly items: ReadonlyArray<RetainedMediaItem>
  readonly showSingleCaption?: boolean
}) => {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const images = items.filter((item) => isDisplayableImage(item.content.mediaType))
  const files = items.filter((item) => !isDisplayableImage(item.content.mediaType))

  return (
    <div className="flex flex-col gap-2">
      {images.length === 1 && images[0] !== undefined && (
        <div className="flex flex-col gap-1">
          {showSingleCaption && (
            <span className="font-mono text-xs text-muted-foreground">{images[0].name}</span>
          )}
          <RetainedImageView item={images[0]} variant="single" onOpen={() => setLightboxIndex(0)} />
        </div>
      )}

      {images.length >= 2 && (
        <div
          data-slot="media-grid"
          className={cn(
            "grid gap-2",
            images.length === 2 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-2 sm:grid-cols-3",
          )}
        >
          {images.map((item, index) => (
            <RetainedImageView
              key={item.key}
              item={item}
              variant="grid"
              onOpen={() => setLightboxIndex(index)}
            />
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {files.map((item) => (
            <div key={item.key} className="flex flex-col gap-0.5">
              {showSingleCaption && (
                <span className="font-mono text-xs text-muted-foreground">{item.name}</span>
              )}
              <RetainedFileDownload entry={item} referenceId={item.referenceId} />
            </div>
          ))}
        </div>
      )}

      {lightboxIndex !== null && images.length > 0 && (
        <ImageLightbox
          images={images}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  )
}

export const ChatAttachmentPreviews = ({
  attachments,
  fallbackNames,
}: {
  readonly attachments?: ReadonlyArray<UserAttachmentRef> | undefined
  readonly fallbackNames?: ReadonlyArray<string> | undefined
}) => {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const structured = attachments ?? []
  const images: ReadonlyArray<RetainedMediaItem> = structured
    .filter((attachment) => isDisplayableImage(attachment.mediaType))
    .map((attachment) => ({
      key: `${attachment.attachmentId}:${attachment.contentId}`,
      content: {
        contentId: attachment.contentId,
        representationId: attachment.representationId,
        mediaType: attachment.mediaType,
      },
      name: attachment.name,
      referenceId: attachment.attachmentId,
    }))
  const nonImageNames =
    structured.length > 0
      ? structured.filter((attachment) => !isDisplayableImage(attachment.mediaType)).map((attachment) => attachment.name)
      : (fallbackNames ?? [])

  if (images.length === 0 && nonImageNames.length === 0) return null

  return (
    <div data-slot="user-message-attachments" className="flex flex-col gap-1.5">
      {images.length > 0 && (
        <div data-slot="chat-image-previews" className="flex flex-wrap items-center gap-1.5">
          {images.map((item, index) => (
            <RetainedImageView
              key={item.key}
              item={item}
              variant="chat-thumb"
              onOpen={() => setLightboxIndex(index)}
            />
          ))}
        </div>
      )}

      {nonImageNames.length > 0 && (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                data-slot="chat-file-attachments"
                title={nonImageNames.join(", ")}
                className="text-muted-foreground inline-flex w-fit cursor-default items-center gap-1 text-xs"
              />
            }
          >
            <PaperclipIcon className="size-3 shrink-0 opacity-75" />
            <span>{nonImageNames.length === 1 ? "1 attachment" : `${nonImageNames.length} attachments`}</span>
          </TooltipTrigger>
          <TooltipContent>{nonImageNames.join(", ")}</TooltipContent>
        </Tooltip>
      )}

      {lightboxIndex !== null && images.length > 0 && (
        <ImageLightbox
          images={images}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  )
}

export const PatchDiffPre = ({ patch }: { readonly patch: string }) => (
  <pre className="scrollbar-compact bg-muted/50 max-h-96 overflow-auto rounded-lg border p-2.5 font-mono text-xs leading-relaxed">
    {patch.split("\n").map((line, index) => {
      const tone =
        line.startsWith("+") && !line.startsWith("+++")
          ? "bg-positive-background/70 text-positive"
          : line.startsWith("-") && !line.startsWith("---")
            ? "bg-destructive/10 text-destructive"
            : line.startsWith("@@") || line.startsWith("***")
              ? "text-muted-foreground font-medium"
              : ""
      return (
        <span key={index} className={cn("block px-1", tone)}>
          {line || " "}
        </span>
      )
    })}
  </pre>
)

export const AgentQuestion = ({ item }: { readonly item: QuestionsItem }) => {
  const client = useClient()
  const owned = useClientState((state) => state.owned.questions.includes(item.id))
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [index, setIndex] = useState(0)

  useEffect(() => {
    setIndex(0)
  }, [item.id])

  if (!item.open || item.questions.length === 0) return null

  const total = item.questions.length
  const safeIndex = Math.min(index, total - 1)
  const question = item.questions[safeIndex]!
  const isLast = safeIndex === total - 1

  const submitAnswers = () => {
    void client
      .answerQuestion(
        item.id,
        item.questions.map((candidate) => {
          const selection = answers[candidate.id]
          const note = notes[candidate.id]?.trim()
          return {
            id: candidate.id,
            ...(selection === undefined ? {} : { selection }),
            ...(note ? { note } : {}),
          }
        }),
      )
      .catch(() => {})
  }

  return (
    <section
      data-slot="agent-question"
      data-attention="question"
      className="flex flex-col"
    >
      <div className="flex min-h-9 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <HelpCircleIcon className="text-primary size-3.5 shrink-0" />
          <span className="font-medium text-foreground">Agent question</span>
          {question.header.trim() !== "" && (
            <>
              <span className="text-muted-foreground/60" aria-hidden="true">·</span>
              <span className="text-muted-foreground truncate text-[11px] font-medium uppercase tracking-wide">
                {question.header}
              </span>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {total > 1 && (
            <button
              type="button"
              aria-label="Previous question"
              disabled={safeIndex === 0}
              onClick={() => setIndex((current) => Math.max(0, current - 1))}
              className="text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-ring/50 inline-flex size-6 items-center justify-center rounded-md outline-none transition-colors disabled:opacity-35 focus-visible:ring-2"
            >
              <ChevronLeftIcon className="size-3.5" />
            </button>
          )}
          <span
            data-slot="agent-question-progress"
            className="text-muted-foreground px-1 font-mono text-[11px] tabular-nums"
          >
            {safeIndex + 1}/{total}
          </span>
          {total > 1 && (
            <button
              type="button"
              aria-label="Next question"
              disabled={isLast}
              onClick={() => setIndex((current) => Math.min(total - 1, current + 1))}
              className="text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-ring/50 inline-flex size-6 items-center justify-center rounded-md outline-none transition-colors disabled:opacity-35 focus-visible:ring-2"
            >
              <ChevronRightIcon className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2.5 px-3 py-2.5">
        {item.feedback !== null && (
          <PlainText text={item.feedback} className="text-muted-foreground text-xs leading-snug" />
        )}

        <fieldset key={question.id} className="flex flex-col gap-2">
          <legend className="sr-only">{question.header}</legend>
          <p className="text-[13px] font-medium leading-snug text-foreground">{question.question}</p>

          <div className="flex flex-col gap-1.5">
            {question.options.map((option) => {
              const selected = answers[question.id] === option.label
              return (
                <button
                  key={option.label}
                  type="button"
                  disabled={!owned}
                  aria-pressed={selected}
                  onClick={() =>
                    setAnswers((current) => {
                      if (current[question.id] === option.label) {
                        const { [question.id]: _, ...rest } = current
                        return rest
                      }
                      return { ...current, [question.id]: option.label }
                    })
                  }
                  className={cn(
                    "focus-visible:ring-ring/50 flex w-full items-start gap-2 rounded-lg border px-2.5 py-1.5 text-start outline-none transition-colors disabled:opacity-60 focus-visible:ring-2",
                    selected
                      ? "border-primary/60 bg-primary/10 text-foreground"
                      : "border-border/70 bg-background/60 hover:bg-accent/55 text-foreground",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border transition-colors",
                      selected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-muted-foreground/45 bg-transparent",
                    )}
                  >
                    {selected && <CheckIcon className="size-2.5 stroke-[3]" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-xs font-medium leading-snug text-foreground">{option.label}</span>
                    {option.description.trim() !== "" && (
                      <span className="text-muted-foreground text-[11px] leading-snug">{option.description}</span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        </fieldset>

        {owned ? (
          <div className="flex items-center gap-2 pt-0.5">
            <Input
              type="text"
              value={notes[question.id] ?? ""}
              onChange={(event) => setNotes((current) => ({ ...current, [question.id]: event.target.value }))}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault()
                  if (event.metaKey || event.ctrlKey || isLast) {
                    submitAnswers()
                  } else {
                    setIndex((current) => Math.min(total - 1, current + 1))
                  }
                }
              }}
              maxLength={2000}
              placeholder="Add a note or custom answer…"
              aria-label={`Note for ${question.header}`}
              className="bg-background/70 h-8 min-w-0 flex-1 text-[13px]"
            />
            {isLast ? (
              <Button type="button" size="sm" className="h-8 shrink-0 px-3 text-xs" onClick={submitAnswers}>
                {total > 1 ? "Send answers" : "Send answer"}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                className="h-8 shrink-0 px-3 text-xs"
                onClick={() => setIndex((current) => Math.min(total - 1, current + 1))}
              >
                Next
              </Button>
            )}
          </div>
        ) : (
          <p className="text-muted-foreground text-xs">This question belongs to another connected browser.</p>
        )}
      </div>
    </section>
  )
}

const NO_PERMISSIONS: ReadonlyArray<PendingPermission> = []

export const Permissions = ({ embedded = false }: { readonly embedded?: boolean } = {}) => {
  const client = useClient()
  const permissions = useClientState((state) =>
    state.activeSessionId === null ? NO_PERMISSIONS : (state.projections[state.activeSessionId]?.permissions ?? NO_PERMISSIONS),
  )
  const owned = useClientState((state) => state.owned.permissions)
  if (permissions.length === 0) return null
  return (
    <div
      className={cn(embedded ? "divide-y divide-border/60" : "flex flex-col gap-2")}
      data-attention="permission"
    >
      {permissions.map((permission) =>
        owned.includes(permission.requestId) ? (
          <div
            key={permission.requestId}
            className={cn(
              "flex flex-wrap items-center gap-2",
              embedded
                ? "bg-warning-background/25 min-h-9 px-3 py-2 text-xs"
                : "bg-warning-background/40 border-warning/40 rounded-xl border p-3 text-sm",
            )}
          >
            <ShieldAlertIcon className="text-warning size-3.5 shrink-0" />
            <Badge variant="outline" className="font-mono text-[11px]">{permission.permission}</Badge>
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{permission.subjects.join(", ")}</span>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" variant="default" onClick={() => void client.answerPermission(permission.requestId, "once").catch(() => {})}>
                Allow once
              </Button>
              <Button type="button" size="xs" variant="outline" onClick={() => void client.answerPermission(permission.requestId, "always").catch(() => {})}>
                Always allow
              </Button>
              <Button type="button" size="xs" variant="destructive" onClick={() => void client.answerPermission(permission.requestId, "reject").catch(() => {})}>
                Reject
              </Button>
            </div>
          </div>
        ) : (
          <p
            key={permission.requestId}
            className={cn("text-muted-foreground text-xs", embedded && "px-3 py-2")}
          >
            Waiting on another connected browser for {permission.permission}.
          </p>
        ),
      )}
    </div>
  )
}
