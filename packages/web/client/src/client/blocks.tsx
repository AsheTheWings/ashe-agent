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
  ZoomInIcon,
} from "lucide-react"
import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { toast } from "sonner"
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
import { ArtifactPreviewModal, type ArtifactItem } from "./ArtifactsPanel.tsx"
import { AttachmentFallbackBody } from "./attachment-artwork.tsx"
import { PlainText } from "./markdown.tsx"
import {
  getCachedPdfThumbnail,
  isPdfAttachment,
  renderPdfThumbnail,
  retainedPdfThumbnailCacheKey,
  type PdfThumbnailInfo,
} from "./pdf-preview.ts"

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

export type PendingChatAttachment = {
  readonly id: string
  readonly name: string
  readonly mediaType: string
  readonly isImage: boolean
  readonly previewUrl?: string | undefined
  readonly naturalWidth?: number | undefined
  readonly naturalHeight?: number | undefined
  readonly pending: boolean
  readonly file?: File | undefined
}

export type LightboxImageItem = {
  readonly key: string
  readonly name: string
  readonly url?: string | undefined
  readonly content?: { readonly contentId: string; readonly representationId: string; readonly mediaType: string } | undefined
  readonly referenceId?: string | undefined
  readonly downloadable?: boolean | undefined
}

const WHITE_SVG_BACKING_DATA_URL = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" rx="8" fill="white"/></svg>')}")`

export const transparentImageBackingStyle = (radius = 8): React.CSSProperties => ({
  backgroundImage:
    radius === 8
      ? WHITE_SVG_BACKING_DATA_URL
      : `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" rx="${radius}" fill="white"/></svg>`)}")`,
  backgroundPosition: "center center",
  backgroundRepeat: "no-repeat",
  backgroundSize: "calc(100% - 2px) calc(100% - 2px)",
  colorScheme: "light",
})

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

const useRetainedPdfThumbnail = (
  contentId: string,
  referenceId: string,
  enabled: boolean,
): { readonly info: PdfThumbnailInfo | null; readonly loading: boolean } => {
  const client = useClient()
  const sessionId = useClientState((state) => state.activeSessionId)
  const cacheKey = sessionId === null ? "" : retainedPdfThumbnailCacheKey(sessionId, contentId, referenceId)
  const cached = enabled && cacheKey !== "" ? getCachedPdfThumbnail(cacheKey) : null
  const [loaded, setLoaded] = useState<{
    readonly key: string
    readonly info: PdfThumbnailInfo | null
    readonly settled: boolean
  }>(() => ({
    key: cacheKey,
    info: cached,
    settled: cached !== null,
  }))

  useEffect(() => {
    if (!enabled || sessionId === null || cached !== null) return
    let active = true
    void client
      .downloadContent(sessionId, contentId, referenceId)
      .then((blob) => renderPdfThumbnail(blob, cacheKey))
      .then((info) => {
        if (active) setLoaded({ key: cacheKey, info, settled: true })
      })
      .catch(() => {
        if (active) setLoaded({ key: cacheKey, info: null, settled: true })
      })
    return () => {
      active = false
    }
  }, [cacheKey, cached, client, contentId, enabled, referenceId, sessionId])

  if (!enabled || sessionId === null) return { info: null, loading: false }
  if (cached !== null) return { info: cached, loading: false }
  if (loaded.key === cacheKey && loaded.settled) return { info: loaded.info, loading: false }
  return { info: null, loading: true }
}

/** Claude-style 120×120 PDF thumbnail tile (rendered page 1 + floating bottom-left PDF pill). */
export const PdfTileCard = ({
  name,
  thumbnailUrl,
  thumbnailLoading = false,
  retained,
  pending = false,
  showPendingPreview = false,
  needsAttention = false,
  onClick,
  ariaLabel,
  className,
}: {
  readonly name: string
  readonly thumbnailUrl?: string | undefined
  readonly thumbnailLoading?: boolean
  readonly retained?: { readonly contentId: string; readonly referenceId: string } | undefined
  readonly pending?: boolean
  readonly showPendingPreview?: boolean
  readonly needsAttention?: boolean
  readonly onClick?: (() => void) | undefined
  readonly ariaLabel?: string | undefined
  readonly className?: string | undefined
}) => {
  const retainedThumb = useRetainedPdfThumbnail(
    retained?.contentId ?? "",
    retained?.referenceId ?? "",
    retained !== undefined && thumbnailUrl === undefined && !pending,
  )
  const resolvedThumbUrl = thumbnailUrl ?? retainedThumb.info?.dataUrl
  const showPendingThumbnail = pending && showPendingPreview && resolvedThumbUrl !== undefined
  const showFallback = resolvedThumbUrl === undefined || (pending && !showPendingThumbnail)
  const showShimmer = showFallback && (pending || thumbnailLoading || retainedThumb.loading)

  return (
    <button
      type="button"
      data-slot="pdf-attachment-tile"
      data-state={pending ? "pending" : "ready"}
      aria-busy={pending || showShimmer ? "true" : undefined}
      title={name}
      aria-label={ariaLabel ?? `Preview ${name}`}
      disabled={pending || onClick === undefined}
      onClick={onClick}
      className={cn(
        "bg-card border-border/80 hover:border-ring/60 focus-visible:ring-ring relative flex size-[120px] shrink-0 flex-col overflow-hidden rounded-[10px] border p-0 text-start shadow-xs transition-colors outline-none focus-visible:ring-2 disabled:cursor-default",
        needsAttention && "border-destructive/60",
        className,
      )}
    >
      {showFallback ? (
        <AttachmentFallbackBody name={name} mediaType="application/pdf" compactBadgeOnly />
      ) : (
        <img
          src={resolvedThumbUrl}
          alt={name}
          className={cn(
            "size-full object-contain transition-opacity duration-200",
            showPendingThumbnail && "attachment-pending-pulse",
          )}
        />
      )}

      {showShimmer && (
        <span aria-hidden="true" className="attachment-shimmer pointer-events-none absolute inset-0 rounded-[inherit]" />
      )}

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center px-2.5 pb-2.5">
        <span className="bg-card inline-flex rounded-full shadow-xs">
          <span className="bg-muted text-muted-foreground inline-flex h-[18px] items-center rounded-full px-2 text-[11px] font-medium uppercase tracking-wide">
            PDF
          </span>
        </span>
      </div>
    </button>
  )
}

const RetainedDocumentTile = ({
  entry,
  referenceId,
  onOpenArtifact,
}: {
  readonly entry: {
    readonly content: { readonly contentId: string; readonly representationId: string; readonly mediaType: string }
    readonly name: string
  }
  readonly referenceId: string
  readonly onOpenArtifact?: ((artifact: ArtifactItem) => void) | undefined
}) => {
  const client = useClient()
  const sessionId = useClientState((state) => state.activeSessionId)
  const [downloading, setDownloading] = useState(false)
  const [localModalArtifact, setLocalModalArtifact] = useState<ArtifactItem | null>(null)
  const isPdf = isPdfAttachment(entry.content.mediaType, entry.name)

  if (isPdf && sessionId !== null) {
    const artifact: ArtifactItem = {
      id: retainedPdfThumbnailCacheKey(sessionId, entry.content.contentId, referenceId),
      kind: "document",
      title: entry.name,
      mediaType: entry.content.mediaType,
      source: {
        kind: "retained",
        sessionId,
        contentId: entry.content.contentId,
        referenceId,
      },
    }
    return (
      <>
        <PdfTileCard
          name={entry.name}
          retained={{ contentId: entry.content.contentId, referenceId }}
          onClick={() => {
            if (onOpenArtifact !== undefined) onOpenArtifact(artifact)
            else setLocalModalArtifact(artifact)
          }}
        />
        {localModalArtifact !== null && (
          <ArtifactPreviewModal artifact={localModalArtifact} onClose={() => setLocalModalArtifact(null)} />
        )}
      </>
    )
  }

  const handleDownload = async () => {
    if (sessionId === null || downloading) return
    setDownloading(true)
    try {
      const blob = await client.downloadContent(sessionId, entry.content.contentId, referenceId)
      triggerBlobDownload(blob, entry.name)
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : `Could not download ${entry.name}`)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <button
      type="button"
      data-slot="file-attachment-tile"
      title={entry.name}
      aria-label={`Download ${entry.name}`}
      disabled={downloading || sessionId === null}
      onClick={() => void handleDownload()}
      className="bg-card border-border/80 hover:border-ring/60 focus-visible:ring-ring relative flex size-[120px] shrink-0 flex-col overflow-hidden rounded-[10px] border p-0 text-start shadow-xs transition-colors outline-none focus-visible:ring-2 disabled:opacity-60"
    >
      <AttachmentFallbackBody
        name={entry.name}
        mediaType={entry.content.mediaType}
        badgeTrailing={downloading ? <Loader2Icon className="text-muted-foreground size-3 shrink-0 animate-spin" /> : undefined}
      />
    </button>
  )
}

/** Claude-style image lightbox: centered image, floating Close + Download pinned at top-right edge, filename below. */
export const ImageLightbox = ({
  images,
  index,
  onIndexChange,
  onClose,
}: {
  readonly images: ReadonlyArray<LightboxImageItem>
  readonly index: number
  readonly onIndexChange: (nextIndex: number) => void
  readonly onClose: () => void
}) => {
  const clampedIndex = Math.max(0, Math.min(index, images.length - 1))
  const current = images[clampedIndex]
  const needsRetainedFetch = current !== undefined && current.url === undefined && current.content !== undefined
  const retained = useRetainedImageUrl(
    current?.content?.contentId ?? "",
    current?.referenceId ?? "",
    needsRetainedFetch,
  )
  const url = current?.url ?? retained.url
  const error = current?.url !== undefined ? null : retained.error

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
      className="fixed inset-0 z-50 grid place-items-center bg-black/62.5 p-4 outline-none sm:p-10"
    >
      {images.length > 1 && (
        <button
          type="button"
          aria-label="Previous image"
          onClick={(event) => {
            event.stopPropagation()
            onIndexChange((clampedIndex - 1 + images.length) % images.length)
          }}
          className="fixed left-3 top-1/2 z-10 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white/85 transition-colors hover:bg-black/70 hover:text-white sm:left-5"
        >
          <ChevronLeftIcon className="size-5" />
        </button>
      )}

      <div className="w-full min-w-0 sm:max-w-[min(90vw,calc(100vw-9rem))]">
        <div
          onClick={(event) => event.stopPropagation()}
          className="relative mx-auto w-fit max-w-full"
        >
          <div
            role="group"
            aria-label="Image preview actions"
            className="mb-1.5 flex items-center justify-end gap-1 sm:absolute sm:start-full sm:top-0 sm:mb-0 sm:ms-1.5 sm:flex-col sm:items-stretch"
          >
            {current.downloadable !== false && url !== null && (
              <a
                href={url}
                download={current.name}
                aria-label={`Download ${current.name}`}
                data-slot="image-lightbox-download"
                className="focus-visible:ring-ring order-1 inline-flex size-7 items-center justify-center rounded-md text-white/90 transition-colors outline-none hover:bg-white/15 hover:text-white focus-visible:ring-2 sm:order-2"
              >
                <DownloadIcon className="size-4" />
              </a>
            )}
            <button
              type="button"
              aria-label="Close image preview"
              data-slot="image-lightbox-close"
              onClick={onClose}
              className="focus-visible:ring-ring order-2 inline-flex size-7 items-center justify-center rounded-md text-white/90 transition-colors outline-none hover:bg-white/15 hover:text-white focus-visible:ring-2 sm:order-1"
            >
              <XIcon className="size-4" />
            </button>
          </div>

          <div
            className="w-fit max-w-full overflow-hidden rounded-md"
            style={{
              boxShadow: "0 4px 32px rgb(0 0 0 / 30%), 0 0 0 0.5px rgb(0 0 0 / 25%)",
            }}
          >
            {error !== null ? (
              <div className="bg-popover text-destructive px-5 py-4 text-sm">{error}</div>
            ) : url === null ? (
              <div className="flex size-48 items-center justify-center bg-black/30">
                <Loader2Icon className="size-6 animate-spin text-white/75" />
              </div>
            ) : (
              <img
                src={url}
                alt={current.name}
                style={{
                  maxHeight: "calc(100dvh - 8.5rem)",
                  ...transparentImageBackingStyle(6),
                }}
                className="block h-auto w-auto max-w-full"
              />
            )}
          </div>
        </div>

        <div
          onClick={(event) => event.stopPropagation()}
          className="pt-1.5 text-center text-sm break-words text-white"
          style={{ textShadow: "0 0 8px rgb(0 0 0 / 35%)" }}
        >
          <span>{current.name}</span>
          {images.length > 1 && (
            <span className="ms-2 text-xs text-white/70 tabular-nums">
              {clampedIndex + 1} / {images.length}
            </span>
          )}
        </div>
      </div>

      {images.length > 1 && (
        <button
          type="button"
          aria-label="Next image"
          onClick={(event) => {
            event.stopPropagation()
            onIndexChange((clampedIndex + 1) % images.length)
          }}
          className="fixed right-3 top-1/2 z-10 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white/85 transition-colors hover:bg-black/70 hover:text-white sm:right-5"
        >
          <ChevronRightIcon className="size-5" />
        </button>
      )}
    </div>
  )

  return typeof document === "undefined" ? overlay : createPortal(overlay, document.body)
}

const ChatImageTile = ({
  item,
  localUrl,
  initialSize,
  pending = false,
  onOpen,
}: {
  readonly item: { readonly key: string; readonly name: string; readonly content?: RetainedMediaItem["content"]; readonly referenceId?: string }
  readonly localUrl?: string | undefined
  readonly initialSize?: { readonly width: number; readonly height: number } | undefined
  readonly pending?: boolean
  readonly onOpen: () => void
}) => {
  const retained = useRetainedImageUrl(
    item.content?.contentId ?? "",
    item.referenceId ?? "",
    localUrl === undefined && item.content !== undefined,
  )
  const url = localUrl ?? retained.url
  const error = localUrl !== undefined ? null : retained.error
  const [measured, setMeasured] = useState<{ readonly width: number; readonly height: number } | null>(
    initialSize ?? null,
  )

  const dims = measured ?? initialSize ?? null
  const ratio = dims !== null && dims.height > 0 ? dims.width / dims.height : null

  if (error !== null) {
    return (
      <span
        title={`${item.name}: ${error}`}
        className="border-destructive/40 bg-destructive/10 text-destructive inline-flex size-[120px] items-center justify-center rounded-[10px] border px-2 text-center text-xs"
      >
        Failed
      </span>
    )
  }

  return (
    <button
      type="button"
      data-slot="chat-image-thumb"
      data-square={dims === null ? "true" : undefined}
      data-pending={pending ? "true" : undefined}
      title={item.name}
      aria-label={`Preview ${item.name}`}
      onClick={onOpen}
      className={cn(
        "chat-attachment-image focus-visible:ring-ring outline-none focus-visible:ring-2",
        pending && "attachment-pending-pulse",
      )}
    >
      {url === null ? (
        <span aria-hidden="true" className="attachment-shimmer absolute inset-0 rounded-[inherit]" />
      ) : (
        <img
          src={url}
          alt={item.name}
          onLoad={(event) => {
            const img = event.currentTarget
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setMeasured((prev) =>
                prev !== null && prev.width === img.naturalWidth && prev.height === img.naturalHeight
                  ? prev
                  : { width: img.naturalWidth, height: img.naturalHeight },
              )
            }
          }}
          style={
            dims !== null && ratio !== null
              ? {
                  width: `min(${dims.width}px, calc(var(--chat-img-tall) * ${ratio}))`,
                  aspectRatio: `${dims.width} / ${dims.height}`,
                  ...transparentImageBackingStyle(10),
                }
              : transparentImageBackingStyle(10)
          }
        />
      )}
    </button>
  )
}

const RetainedImageView = ({
  item,
  variant,
  onOpen,
  onPrimaryClick,
  primaryActionLabel,
}: {
  readonly item: RetainedMediaItem
  readonly variant: "single" | "grid"
  readonly onOpen: () => void
  readonly onPrimaryClick?: (() => void) | undefined
  readonly primaryActionLabel?: string | undefined
}) => {
  const { url, error } = useRetainedImageUrl(item.content.contentId, item.referenceId, true)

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
        <div className="flex aspect-[4/3] w-full items-center justify-center overflow-hidden p-1.5 sm:aspect-auto sm:h-48">
          {error !== null ? (
            <span className="text-destructive px-2 text-center text-xs">{error}</span>
          ) : url === null ? (
            <span className="attachment-shimmer block h-full w-full rounded" />
          ) : (
            <img
              src={url}
              alt={item.name}
              style={transparentImageBackingStyle(4)}
              className="max-h-full max-w-full rounded-sm object-contain"
            />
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
      <span
        data-slot="media-image-placeholder"
        className="attachment-shimmer inline-block h-48 w-64 max-w-full rounded-lg border"
      />
    )
  }
  if (onPrimaryClick !== undefined) {
    return (
      <span className="group/media-target relative inline-flex max-w-full self-start">
        <button
          type="button"
          data-slot="media-image-single"
          data-window-target="true"
          title={primaryActionLabel ?? `Open ${item.name} in Secondary Window`}
          aria-label={primaryActionLabel ?? `Open ${item.name} in Secondary Window`}
          onClick={onPrimaryClick}
          className="focus-visible:ring-ring inline-flex max-w-full self-start rounded-lg outline-none focus-visible:ring-2"
        >
          <img
            src={url}
            alt={item.name}
            style={transparentImageBackingStyle(8)}
            className="max-h-96 max-w-full cursor-pointer rounded-lg border object-contain"
          />
        </button>
        <button
          type="button"
          data-slot="media-image-zoom"
          title={`Zoom ${item.name}`}
          aria-label={`Zoom ${item.name}`}
          onClick={(event) => {
            event.stopPropagation()
            onOpen()
          }}
          className="bg-background/85 text-foreground hover:bg-background border-border/80 focus-visible:ring-ring absolute right-2 bottom-2 inline-flex size-7 items-center justify-center rounded-md border shadow-xs backdrop-blur-xs transition-opacity outline-none focus-visible:ring-2"
        >
          <ZoomInIcon className="size-3.5" />
        </button>
      </span>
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
        style={transparentImageBackingStyle(8)}
        className="max-h-96 max-w-full cursor-zoom-in rounded-lg border object-contain"
      />
    </button>
  )
}

export const RetainedMedia = ({
  entry,
  referenceId,
  onOpenArtifact,
  onPrimaryClick,
  primaryActionLabel,
}: {
  readonly entry: {
    readonly content: { readonly contentId: string; readonly representationId: string; readonly mediaType: string }
    readonly name: string
  }
  readonly referenceId: string
  readonly onOpenArtifact?: ((artifact: ArtifactItem) => void) | undefined
  readonly onPrimaryClick?: (() => void) | undefined
  readonly primaryActionLabel?: string | undefined
}) => {
  const [lightboxOpen, setLightboxOpen] = useState(false)
  if (!isDisplayableImage(entry.content.mediaType)) {
    return <RetainedDocumentTile entry={entry} referenceId={referenceId} onOpenArtifact={onOpenArtifact} />
  }
  const item: RetainedMediaItem = {
    key: `${entry.content.contentId}:${referenceId}`,
    content: entry.content,
    name: entry.name,
    referenceId,
  }
  return (
    <>
      <RetainedImageView
        item={item}
        variant="single"
        onOpen={() => setLightboxOpen(true)}
        onPrimaryClick={onPrimaryClick}
        primaryActionLabel={primaryActionLabel}
      />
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
  onOpenArtifact,
}: {
  readonly items: ReadonlyArray<RetainedMediaItem>
  readonly showSingleCaption?: boolean
  readonly onOpenArtifact?: ((artifact: ArtifactItem) => void) | undefined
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
        <div className="flex flex-wrap items-end gap-2">
          {files.map((item) => (
            <RetainedDocumentTile
              key={item.key}
              entry={item}
              referenceId={item.referenceId}
              onOpenArtifact={onOpenArtifact}
            />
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
  pendingAttachments,
  onOpenArtifact,
}: {
  readonly attachments?: ReadonlyArray<UserAttachmentRef> | undefined
  readonly fallbackNames?: ReadonlyArray<string> | undefined
  readonly pendingAttachments?: ReadonlyArray<PendingChatAttachment> | undefined
  readonly onOpenArtifact?: ((artifact: ArtifactItem) => void) | undefined
}) => {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const [localPdfModal, setLocalPdfModal] = useState<ArtifactItem | null>(null)
  const structured = attachments ?? []
  const pending = pendingAttachments ?? []

  const committedImages: ReadonlyArray<RetainedMediaItem> = structured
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

  const committedFiles: ReadonlyArray<RetainedMediaItem> = structured
    .filter((attachment) => !isDisplayableImage(attachment.mediaType))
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

  const pendingImages = pending.filter((item) => item.isImage)
  const pendingFiles = pending.filter((item) => !item.isImage)
  const unbackedFallbackNames = structured.length === 0 && pending.length === 0 ? (fallbackNames ?? []) : []

  const lightboxImages: ReadonlyArray<LightboxImageItem> = [
    ...committedImages,
    ...pendingImages.map((item) => ({
      key: item.id,
      name: item.name,
      url: item.previewUrl,
      downloadable: false,
    })),
  ]

  const hasImages = committedImages.length > 0 || pendingImages.length > 0
  const hasFiles = committedFiles.length > 0 || pendingFiles.length > 0 || unbackedFallbackNames.length > 0
  if (!hasImages && !hasFiles) return null

  return (
    <div data-slot="user-message-attachments" className="flex w-full flex-col items-end gap-2">
      {hasImages && (
        <div data-slot="chat-image-previews" className="chat-attachment-row">
          {committedImages.map((item, index) => (
            <ChatImageTile
              key={item.key}
              item={item}
              onOpen={() => setLightboxIndex(index)}
            />
          ))}
          {pendingImages.map((item, index) => (
            <ChatImageTile
              key={item.id}
              item={{ key: item.id, name: item.name }}
              localUrl={item.previewUrl}
              initialSize={
                item.naturalWidth !== undefined && item.naturalHeight !== undefined
                  ? { width: item.naturalWidth, height: item.naturalHeight }
                  : undefined
              }
              pending={item.pending}
              onOpen={() => setLightboxIndex(committedImages.length + index)}
            />
          ))}
        </div>
      )}

      {hasFiles && (
        <div data-slot="chat-file-attachments" className="chat-attachment-row">
          {committedFiles.map((item) => (
            <RetainedDocumentTile
              key={item.key}
              entry={item}
              referenceId={item.referenceId}
              onOpenArtifact={onOpenArtifact}
            />
          ))}
          {pendingFiles.map((item) =>
            isPdfAttachment(item.mediaType, item.name) ? (
              <PdfTileCard
                key={item.id}
                name={item.name}
                thumbnailUrl={item.previewUrl}
                pending={item.pending}
                showPendingPreview
                onClick={
                  item.file !== undefined && !item.pending
                    ? () => {
                        const artifact: ArtifactItem = {
                          id: `local-pdf:${item.id}`,
                          kind: "document",
                          title: item.name,
                          mediaType: item.mediaType,
                          byteLength: item.file!.size,
                          source: { kind: "blob", blob: item.file! },
                        }
                        if (onOpenArtifact !== undefined) onOpenArtifact(artifact)
                        else setLocalPdfModal(artifact)
                      }
                    : undefined
                }
              />
            ) : (
              <div
                key={item.id}
                data-slot="file-attachment-tile"
                data-state={item.pending ? "pending" : "ready"}
                aria-busy={item.pending ? "true" : undefined}
                title={item.name}
                className="bg-card border-border/80 relative flex size-[120px] shrink-0 flex-col overflow-hidden rounded-[10px] border text-start shadow-xs"
              >
                <AttachmentFallbackBody
                  name={item.name}
                  mediaType={item.mediaType}
                  className={item.pending ? "opacity-75" : undefined}
                />
                {item.pending && (
                  <span aria-hidden="true" className="attachment-shimmer pointer-events-none absolute inset-0 rounded-[inherit]" />
                )}
              </div>
            ),
          )}
          {unbackedFallbackNames.map((name, index) => (
            <div
              key={`fallback:${name}:${index}`}
              data-slot="file-attachment-tile"
              title={name}
              className="bg-card border-border/80 relative flex size-[120px] shrink-0 flex-col overflow-hidden rounded-[10px] border text-start shadow-xs"
            >
              <AttachmentFallbackBody name={name} mediaType="" />
            </div>
          ))}
        </div>
      )}

      {lightboxIndex !== null && lightboxImages.length > 0 && (
        <ImageLightbox
          images={lightboxImages}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}

      {localPdfModal !== null && (
        <ArtifactPreviewModal artifact={localPdfModal} onClose={() => setLocalPdfModal(null)} />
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
          <p className="text-muted-foreground text-xs">Question pending — reconnect to answer.</p>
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
            Permission request pending for {permission.permission}.
          </p>
        ),
      )}
    </div>
  )
}
