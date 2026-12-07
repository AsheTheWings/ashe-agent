import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  AppWindowIcon,
  CheckIcon,
  ChevronDownIcon,
  DownloadIcon,
  FileTextIcon,
  GlobeIcon,
  Loader2Icon,
  Maximize2Icon,
  MoreHorizontalIcon,
  RotateCwIcon,
  Trash2Icon,
  UnlinkIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react"
import type {
  ArtifactCommandDeclaration,
  ArtifactSummary,
  SessionWindowTarget,
  WindowBuiltinTarget,
} from "@ashe-agent/web-shared/artifacts"
import type { PDFDocumentProxy } from "pdfjs-dist"
import { toast } from "sonner"
import { cn } from "cn"
import { useClient } from "@/app/client-context.tsx"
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import { ArtifactAppViewer } from "./artifacts/ArtifactAppViewer.tsx"
import { BuiltinAppHost } from "./artifacts/builtin-registry.tsx"
import { AttachmentFallbackBody } from "./attachment-artwork.tsx"
import {
  PDF_CSS_UNITS,
  acquireCachedPdfDocument,
  computePdfCanvasDimensions,
  getCachedPdfThumbnail,
  loadPdfDocument,
  renderPdfThumbnail,
  retainedPdfThumbnailCacheKey,
  type LoadedPdfDocument,
  type PdfPageSize,
  type PdfThumbnailInfo,
} from "./pdf-preview.ts"
import { formatBytes } from "./types.ts"

export type PdfArtifactSource =
  | {
      readonly kind: "retained"
      readonly sessionId: string
      readonly contentId: string
      readonly referenceId: string
    }
  | {
      readonly kind: "blob"
      readonly blob: Blob
    }

export type AppArtifactItem = {
  readonly id: string
  readonly kind: "app"
  readonly title: string
  readonly description: string
  readonly currentRevision: number
  readonly stateVersion: number
  readonly commands: ReadonlyArray<ArtifactCommandDeclaration>
  readonly networkAllowlist: ReadonlyArray<string>
  readonly updatedAt: number
}

export type BuiltinArtifactItem = {
  readonly id: string
  readonly kind: "builtin"
  readonly app: string
  readonly ref: string
  readonly title: string
  readonly focus?: Readonly<Record<string, unknown>> | undefined
}

export type DocumentArtifactItem = {
  readonly id: string
  readonly kind: "document"
  readonly title: string
  readonly mediaType: string
  readonly byteLength?: number | undefined
  readonly source: PdfArtifactSource
}

/**
 * Discriminated artifact descriptor rendered in the Secondary Window's Artifacts tab
 * and expandable into the full-viewport modal viewer.
 */
export type ArtifactItem = AppArtifactItem | BuiltinArtifactItem | DocumentArtifactItem

export const artifactItemFromSummary = (summary: ArtifactSummary): AppArtifactItem => ({
  id: summary.id,
  kind: "app",
  title: summary.title,
  description: summary.description,
  currentRevision: summary.currentRevision,
  stateVersion: summary.stateVersion,
  commands: summary.commands,
  networkAllowlist: summary.networkAllowlist,
  updatedAt: summary.updatedAt,
})

export const builtinArtifactItemFromTarget = (target: WindowBuiltinTarget): BuiltinArtifactItem => ({
  id: `builtin:${target.app}:${target.ref}`,
  kind: "builtin",
  app: target.app,
  ref: target.ref,
  title: target.title,
  ...(target.focus === undefined ? {} : { focus: target.focus }),
})

export const windowTargetFromArtifact = (artifact: ArtifactItem | null): SessionWindowTarget | null => {
  if (artifact === null) return null
  if (artifact.kind === "app") return { kind: "app", artifactId: artifact.id }
  if (artifact.kind === "builtin") {
    return {
      kind: "builtin",
      app: artifact.app,
      ref: artifact.ref,
      title: artifact.title,
      ...(artifact.focus === undefined ? {} : { focus: artifact.focus }),
    }
  }
  if (artifact.source.kind !== "retained") return null
  return {
    kind: "document",
    contentId: artifact.source.contentId,
    referenceId: artifact.source.referenceId,
    title: artifact.title,
    mediaType: artifact.mediaType,
  }
}

export type PdfZoomMode = "fit" | number

export type ArtifactPdfMeta = {
  readonly artifactId: string
  readonly pageCount: number | null
  readonly byteLength: number | null
  readonly blob: Blob | null
}

export type ArtifactViewerState = {
  readonly zoomMode: PdfZoomMode
  readonly setZoomMode: (next: PdfZoomMode) => void
  readonly fitScale: number
  readonly setFitScale: (scale: number) => void
  readonly effectiveScale: number
  readonly meta: ArtifactPdfMeta | null
  readonly onMetaChange: (meta: ArtifactPdfMeta) => void
  readonly downloading: boolean
  readonly download: () => Promise<void>
}

const ZOOM_PRESETS: ReadonlyArray<number> = [0.25, 0.5, 0.75, 1, 1.5, 2]
const MIN_ZOOM = 0.25
const MAX_ZOOM = 4

const artifactCacheKey = (artifact: DocumentArtifactItem): string =>
  artifact.source.kind === "retained"
    ? retainedPdfThumbnailCacheKey(artifact.source.sessionId, artifact.source.contentId, artifact.source.referenceId)
    : artifact.id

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

/**
 * Computes per-page CSS dimensions and PDF.js render scale so `Zoom to fit` fits EVERY page
 * (including mixed single covers and wide double-page spreads) within the container with zero
 * horizontal overflow, while manual zoom uses standard 96-DPI CSS units (100% = actual size).
 */
export const computePdfPageLayout = ({
  pageWidth,
  pageHeight,
  containerWidth,
  zoomMode,
  edgeToEdge,
}: {
  readonly pageWidth: number
  readonly pageHeight: number
  readonly containerWidth: number
  readonly zoomMode: PdfZoomMode
  readonly edgeToEdge: boolean
}): {
  readonly cssWidth: number
  readonly cssHeight: number
  readonly pdfScale: number
  readonly displayZoom: number
} => {
  const safeW = Math.max(pageWidth, 1)
  const safeH = Math.max(pageHeight, 1)
  const naturalCssW = safeW * PDF_CSS_UNITS
  const naturalCssH = safeH * PDF_CSS_UNITS
  if (zoomMode === "fit") {
    const rawAvailable = edgeToEdge ? Math.floor(containerWidth) : Math.floor(containerWidth) - 32
    const available = Math.max(1, rawAvailable)
    const rawZoom = available / naturalCssW
    const clampedZoom = Math.min(MAX_ZOOM, rawZoom)
    const cssWidth = rawZoom <= MAX_ZOOM ? available : Math.max(1, Math.floor(naturalCssW * clampedZoom))
    const cssHeight = Math.max(1, Math.round((safeH / safeW) * cssWidth))
    return {
      cssWidth,
      cssHeight,
      pdfScale: cssWidth / safeW,
      displayZoom: cssWidth / naturalCssW,
    }
  }
  const cssWidth = Math.max(1, Math.round(naturalCssW * zoomMode))
  const cssHeight = Math.max(1, Math.round(naturalCssH * zoomMode))
  return {
    cssWidth,
    cssHeight,
    pdfScale: zoomMode * PDF_CSS_UNITS,
    displayZoom: zoomMode,
  }
}

/**
 * Splits a long filename into a truncatable prefix and preserved tail (including extension)
 * so narrow headers display middle truncation like `short-stories-...ando.pdf`.
 */
export const splitFilenameForMiddleTruncate = (
  name: string,
): { readonly prefix: string; readonly suffix: string } => {
  if (name.length <= 16) return { prefix: name, suffix: "" }
  const dotIdx = name.lastIndexOf(".")
  const extLen = dotIdx > 0 && dotIdx < name.length - 1 && name.length - dotIdx <= 10 ? name.length - dotIdx : 0
  const tailLen = Math.min(name.length - 6, Math.max(8, extLen + 4))
  if (tailLen <= 0 || name.length - tailLen < 6) return { prefix: name, suffix: "" }
  return {
    prefix: name.slice(0, name.length - tailLen),
    suffix: name.slice(name.length - tailLen),
  }
}

const MiddleTruncatedFilename = ({
  name,
  className,
}: {
  readonly name: string
  readonly className?: string | undefined
}) => {
  const { prefix, suffix } = splitFilenameForMiddleTruncate(name)
  return (
    <span
      title={name}
      data-slot="artifact-filename"
      className={cn("inline-flex min-w-0 max-w-full items-baseline text-[13px] font-medium text-foreground", className)}
    >
      <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">{prefix}</span>
      {suffix !== "" && <span className="shrink-0 whitespace-pre">{suffix}</span>}
    </span>
  )
}

export const useArtifactViewerState = (artifact: ArtifactItem | null): ArtifactViewerState => {
  const client = useClient()
  const [zoomMode, setZoomMode] = useState<PdfZoomMode>("fit")
  const [fitScale, setFitScale] = useState(1)
  const [meta, setMeta] = useState<ArtifactPdfMeta | null>(null)
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    setZoomMode("fit")
  }, [artifact?.id])

  const onMetaChange = useCallback((next: ArtifactPdfMeta) => {
    setMeta(next)
  }, [])

  const download = useCallback(async () => {
    if (artifact === null || artifact.kind !== "document" || downloading) return
    setDownloading(true)
    try {
      const cachedBlob = meta !== null && meta.artifactId === artifact.id ? meta.blob : null
      const blob =
        cachedBlob ??
        (artifact.source.kind === "blob"
          ? artifact.source.blob
          : await client.downloadContent(
              artifact.source.sessionId,
              artifact.source.contentId,
              artifact.source.referenceId,
            ))
      triggerBlobDownload(blob, artifact.title)
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : `Could not download ${artifact.title}`)
    } finally {
      setDownloading(false)
    }
  }, [artifact, client, downloading, meta])

  const effectiveScale = zoomMode === "fit" ? fitScale : zoomMode
  return {
    zoomMode,
    setZoomMode,
    fitScale,
    setFitScale,
    effectiveScale,
    meta,
    onMetaChange,
    downloading,
    download,
  }
}

type QueuedRenderJob = {
  readonly pageNumber: number
  readonly run: () => Promise<void>
  cancelled: boolean
}

/**
 * Serializes PDF.js page paints per viewer and always runs the page closest to the current
 * viewport first, preventing worker contention and scroll-fling frame drops.
 */
class PdfRenderQueue {
  private readonly pending: Array<QueuedRenderJob> = []
  private running = false
  private priorityPage = 1

  setPriorityPage(pageNumber: number) {
    this.priorityPage = pageNumber
  }

  enqueue(pageNumber: number, run: () => Promise<void>): () => void {
    const job: QueuedRenderJob = { pageNumber, run, cancelled: false }
    this.pending.push(job)
    this.pump()
    return () => {
      job.cancelled = true
      const idx = this.pending.indexOf(job)
      if (idx >= 0) this.pending.splice(idx, 1)
    }
  }

  private pump() {
    if (this.running) return
    while (this.pending.length > 0) {
      let bestIdx = 0
      let bestDist = Math.abs(this.pending[0]!.pageNumber - this.priorityPage)
      for (let i = 1; i < this.pending.length; i++) {
        const dist = Math.abs(this.pending[i]!.pageNumber - this.priorityPage)
        if (dist < bestDist) {
          bestDist = dist
          bestIdx = i
        }
      }
      const [next] = this.pending.splice(bestIdx, 1)
      if (next === undefined || next.cancelled) continue
      this.running = true
      void next
        .run()
        .catch(() => {})
        .finally(() => {
          this.running = false
          this.pump()
        })
      return
    }
  }
}

const PdfPageCanvas = ({
  doc,
  pageNumber,
  cssWidth,
  cssHeight,
  pageWidth,
  edgeToEdge,
  active,
  renderQueue,
  placeholderThumbUrl,
  registerNode,
}: {
  readonly doc: PDFDocumentProxy
  readonly pageNumber: number
  readonly cssWidth: number
  readonly cssHeight: number
  readonly pageWidth: number
  readonly edgeToEdge: boolean
  readonly active: boolean
  readonly renderQueue: PdfRenderQueue
  readonly placeholderThumbUrl?: string | undefined
  readonly registerNode: (pageNumber: number, node: HTMLDivElement | null) => void
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const paintedRef = useRef(false)
  const [painted, setPainted] = useState(false)

  useEffect(() => {
    paintedRef.current = false
    setPainted(false)
  }, [doc, pageNumber])

  useEffect(() => {
    if (!active) {
      // Release GPU backing store when a page scrolls far out of the viewport window.
      const canvas = canvasRef.current
      if (canvas !== null) {
        canvas.width = 0
        canvas.height = 0
      }
      paintedRef.current = false
      setPainted(false)
      return
    }
    if (cssWidth <= 0 || cssHeight <= 0) return

    let cancelled = false
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null
    let cancelQueued: (() => void) | null = null

    const schedulePaint = () => {
      cancelQueued = renderQueue.enqueue(pageNumber, async () => {
        if (cancelled) return
        const targetCanvas = canvasRef.current
        if (targetCanvas === null) return
        const page = await doc.getPage(pageNumber)
        if (cancelled) return
        const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1
        const { width: pixelW, height: pixelH } = computePdfCanvasDimensions(cssWidth, cssHeight, dpr)
        const renderScale = pixelW / Math.max(pageWidth, 1)
        const renderViewport = page.getViewport({ scale: renderScale })
        // Render into a scratch canvas and swap atomically so resize/zoom never flashes blank white.
        const scratch = document.createElement("canvas")
        scratch.width = Math.max(1, pixelW)
        scratch.height = Math.max(1, pixelH)
        const scratchCtx = scratch.getContext("2d", { alpha: false })
        if (scratchCtx === null || cancelled) return
        scratchCtx.fillStyle = "#ffffff"
        scratchCtx.fillRect(0, 0, scratch.width, scratch.height)
        renderTask = page.render({ canvas: scratch, viewport: renderViewport })
        try {
          await renderTask.promise
          if (cancelled) return
          const live = canvasRef.current
          if (live === null) return
          live.width = scratch.width
          live.height = scratch.height
          const liveCtx = live.getContext("2d", { alpha: false })
          if (liveCtx !== null) liveCtx.drawImage(scratch, 0, 0)
          paintedRef.current = true
          setPainted(true)
        } catch {
          // Ignore expected cancellations when scrolling past or changing zoom mid-paint.
        } finally {
          scratch.width = 0
          scratch.height = 0
        }
      })
    }

    // Paint immediately on first reveal; debounce re-rasterization during live resize/zoom drags.
    const debounceTimer = paintedRef.current ? window.setTimeout(schedulePaint, 80) : null
    if (debounceTimer === null) schedulePaint()

    return () => {
      cancelled = true
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      cancelQueued?.()
      try {
        renderTask?.cancel()
      } catch {}
    }
  }, [active, cssHeight, cssWidth, doc, pageNumber, pageWidth, renderQueue])

  return (
    <div
      ref={(node) => registerNode(pageNumber, node)}
      data-slot="pdf-page"
      data-page-number={pageNumber}
      style={{ width: cssWidth, height: cssHeight }}
      className={cn(
        "relative mx-auto shrink-0 overflow-hidden bg-white [contain:layout_paint_style]",
        edgeToEdge ? "shadow-xs" : "rounded-[4px] shadow-sm ring-1 ring-black/15",
      )}
    >
      {placeholderThumbUrl !== undefined && !painted && (
        <img
          src={placeholderThumbUrl}
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 size-full object-fill"
        />
      )}
      {active && <canvas ref={canvasRef} className="block size-full" />}
    </div>
  )
}

const PdfZoomMenu = ({
  zoomMode,
  effectiveScale,
  onSelectZoom,
}: {
  readonly zoomMode: PdfZoomMode
  readonly effectiveScale: number
  readonly onSelectZoom: (next: PdfZoomMode) => void
}) => {
  const pct = Math.max(1, Math.round(effectiveScale * 100))

  const stepZoom = (direction: 1 | -1) => {
    const current = effectiveScale
    if (direction > 0) {
      const next = ZOOM_PRESETS.find((value) => value > current + 0.02) ?? Math.min(MAX_ZOOM, current * 1.25)
      onSelectZoom(next)
    } else {
      const lower = [...ZOOM_PRESETS].reverse().find((value) => value < current - 0.02)
      onSelectZoom(lower ?? Math.max(MIN_ZOOM, current / 1.25))
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-slot="artifact-zoom-control"
            aria-label={`Zoom: ${pct}%`}
            className="text-muted-foreground hover:text-foreground h-7 gap-1 px-2 text-xs font-medium tabular-nums"
          />
        }
      >
        <span>{pct}%</span>
        <ChevronDownIcon className="size-3 opacity-70" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="min-w-36 rounded-xl p-1 shadow-lg">
        <DropdownMenuItem className="gap-2 rounded-lg text-xs" onClick={() => stepZoom(1)}>
          <ZoomInIcon className="size-3.5 text-muted-foreground" />
          <span>Zoom in</span>
        </DropdownMenuItem>
        <DropdownMenuItem className="gap-2 rounded-lg text-xs" onClick={() => stepZoom(-1)}>
          <ZoomOutIcon className="size-3.5 text-muted-foreground" />
          <span>Zoom out</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="justify-between gap-2 rounded-lg text-xs" onClick={() => onSelectZoom("fit")}>
          <span>Zoom to fit</span>
          {zoomMode === "fit" && <CheckIcon className="text-ring! **:text-ring! size-3.5 shrink-0" />}
        </DropdownMenuItem>
        {ZOOM_PRESETS.map((preset) => (
          <DropdownMenuItem
            key={preset}
            className="justify-between gap-2 rounded-lg text-xs tabular-nums"
            onClick={() => onSelectZoom(preset)}
          >
            <span>{Math.round(preset * 100)}%</span>
            {zoomMode === preset && <CheckIcon className="text-ring! **:text-ring! size-3.5 shrink-0" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const ApprovedOriginsBadge = ({
  origins,
  compact = false,
}: {
  readonly origins: ReadonlyArray<string>
  readonly compact?: boolean | undefined
}) => {
  if (origins.length === 0) return null
  const label = compact
    ? `${origins.length}`
    : origins.length === 1
      ? new URL(origins[0]!).host
      : `${origins.length} origins`
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            variant="secondary"
            data-slot="artifact-network-badge"
            aria-label={`Approved network origins: ${origins.join(", ")}`}
            className={cn(
              "h-5 shrink-0 gap-1 px-1.5 font-mono text-[10px] font-normal",
              compact ? "max-w-14" : "max-w-36",
            )}
          />
        }
      >
        <GlobeIcon className="size-3 shrink-0" />
        <span className="truncate">{label}</span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs">
        <div className="flex flex-col gap-0.5 text-[11px]">
          <span className="font-medium">Approved network origins</span>
          {origins.map((origin) => (
            <span key={origin} className="font-mono opacity-90">
              {origin}
            </span>
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  )
}

/** Single-row header rendered directly inside the Secondary Window header bar when viewing an artifact. */
export const ArtifactViewerHeader = ({
  artifact,
  zoomMode,
  effectiveScale,
  onSelectZoom,
  downloading,
  onDownload,
  onReloadArtifact,
  onCloseArtifact,
  onExpandArtifact,
}: {
  readonly artifact: ArtifactItem
  readonly zoomMode: PdfZoomMode
  readonly effectiveScale: number
  readonly onSelectZoom: (next: PdfZoomMode) => void
  readonly downloading: boolean
  readonly onDownload: () => void
  readonly onReloadArtifact?: (() => void) | undefined
  readonly onCloseArtifact: () => void
  readonly onExpandArtifact: (artifact: ArtifactItem) => void
}) => (
  <div data-slot="artifact-viewer-header" className="flex min-w-0 flex-1 items-center justify-between gap-2">
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {artifact.kind === "app" || artifact.kind === "builtin" ? (
        <AppWindowIcon className="text-muted-foreground size-4 shrink-0" />
      ) : (
        <FileTextIcon className="text-muted-foreground size-4 shrink-0" />
      )}
      <MiddleTruncatedFilename name={artifact.title} />
      {artifact.kind === "app" && <ApprovedOriginsBadge origins={artifact.networkAllowlist} compact />}
    </div>

    <div className="flex shrink-0 items-center gap-0.5">
      {artifact.kind === "document" ? (
        <>
          <PdfZoomMenu zoomMode={zoomMode} effectiveScale={effectiveScale} onSelectZoom={onSelectZoom} />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Download ${artifact.title}`}
                  data-slot="artifact-download"
                  disabled={downloading}
                  onClick={onDownload}
                />
              }
            >
              {downloading ? <Loader2Icon className="size-4 animate-spin" /> : <DownloadIcon className="size-4" />}
            </TooltipTrigger>
            <TooltipContent>Download</TooltipContent>
          </Tooltip>
        </>
      ) : artifact.kind === "app" && onReloadArtifact !== undefined ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`Reload ${artifact.title}`}
                data-slot="artifact-reload"
                onClick={onReloadArtifact}
              />
            }
          >
            <RotateCwIcon className="size-4" />
          </TooltipTrigger>
          <TooltipContent>Reload app</TooltipContent>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close artifact"
              data-slot="artifact-close"
              onClick={onCloseArtifact}
            />
          }
        >
          <XIcon className="size-4" />
        </TooltipTrigger>
        <TooltipContent>Close artifact</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Expand artifact"
              data-slot="artifact-expand"
              onClick={() => onExpandArtifact(artifact)}
            />
          }
        >
          <Maximize2Icon className="size-4" />
        </TooltipTrigger>
        <TooltipContent>Expand</TooltipContent>
      </Tooltip>
    </div>
  </div>
)

const useArtifactPdfDocument = (
  artifact: DocumentArtifactItem,
): {
  readonly doc: PDFDocumentProxy | null
  readonly blob: Blob | null
  readonly pageSizes: ReadonlyArray<PdfPageSize>
  readonly byteLength: number | null
  readonly loading: boolean
  readonly error: string | null
} => {
  const client = useClient()
  const cacheKey = artifactCacheKey(artifact)
  const sourceKind = artifact.source.kind
  const sourceBlob = artifact.source.kind === "blob" ? artifact.source.blob : null
  const sourceSessionId = artifact.source.kind === "retained" ? artifact.source.sessionId : null
  const sourceContentId = artifact.source.kind === "retained" ? artifact.source.contentId : null
  const sourceReferenceId = artifact.source.kind === "retained" ? artifact.source.referenceId : null

  const [state, setState] = useState<{
    readonly artifactId: string
    readonly doc: PDFDocumentProxy | null
    readonly blob: Blob | null
    readonly pageSizes: ReadonlyArray<PdfPageSize>
    readonly byteLength: number | null
    readonly loading: boolean
    readonly error: string | null
  }>(() => {
    const warm = acquireCachedPdfDocument(cacheKey)
    if (warm !== null) {
      // Release the initial probe immediately; the effect below acquires the lifecycle-owned handle.
      void warm.destroy()
      const cachedBlob =
        sourceKind === "blob"
          ? sourceBlob
          : client.cachedContentBlob(sourceSessionId!, sourceContentId!, sourceReferenceId!)
      return {
        artifactId: artifact.id,
        doc: warm.doc,
        blob: cachedBlob,
        pageSizes: warm.pageSizes,
        byteLength: cachedBlob?.size ?? artifact.byteLength ?? null,
        loading: false,
        error: null,
      }
    }
    return {
      artifactId: artifact.id,
      doc: null,
      blob: sourceBlob,
      pageSizes: [],
      byteLength: artifact.byteLength ?? null,
      loading: true,
      error: null,
    }
  })

  useEffect(() => {
    let cancelled = false
    let loaded: LoadedPdfDocument | null = null

    const warm = acquireCachedPdfDocument(cacheKey)
    if (warm !== null) {
      loaded = warm
      const cachedBlob =
        sourceKind === "blob"
          ? sourceBlob
          : client.cachedContentBlob(sourceSessionId!, sourceContentId!, sourceReferenceId!)
      setState({
        artifactId: artifact.id,
        doc: warm.doc,
        blob: cachedBlob,
        pageSizes: warm.pageSizes,
        byteLength: cachedBlob?.size ?? artifact.byteLength ?? null,
        loading: false,
        error: null,
      })
      return () => {
        cancelled = true
        void warm.destroy()
      }
    }

    setState({
      artifactId: artifact.id,
      doc: null,
      blob: sourceBlob,
      pageSizes: [],
      byteLength: artifact.byteLength ?? null,
      loading: true,
      error: null,
    })

    const load = async () => {
      try {
        const blob =
          sourceKind === "blob"
            ? sourceBlob!
            : await client.downloadContent(sourceSessionId!, sourceContentId!, sourceReferenceId!)
        if (cancelled) return
        loaded = await loadPdfDocument(blob, cacheKey)
        if (cancelled) {
          void loaded.destroy()
          return
        }
        setState({
          artifactId: artifact.id,
          doc: loaded.doc,
          blob,
          pageSizes: loaded.pageSizes,
          byteLength: blob.size,
          loading: false,
          error: null,
        })
      } catch (failure) {
        if (cancelled) return
        setState({
          artifactId: artifact.id,
          doc: null,
          blob: null,
          pageSizes: [],
          byteLength: artifact.byteLength ?? null,
          loading: false,
          error: failure instanceof Error ? failure.message : "Could not render PDF preview.",
        })
      }
    }

    void load()
    return () => {
      cancelled = true
      if (loaded !== null) {
        try {
          void loaded.destroy()
        } catch {}
      }
    }
  }, [artifact.byteLength, artifact.id, cacheKey, client, sourceBlob, sourceContentId, sourceKind, sourceReferenceId, sourceSessionId])

  if (state.artifactId !== artifact.id) {
    return {
      doc: null,
      blob: null,
      pageSizes: [],
      byteLength: artifact.byteLength ?? null,
      loading: true,
      error: null,
    }
  }
  return state
}

const PdfArtifactViewerBody = ({
  artifact,
  zoomMode,
  edgeToEdge = false,
  onFitScaleChange,
  onMetaChange,
}: {
  readonly artifact: DocumentArtifactItem
  readonly zoomMode: PdfZoomMode
  readonly edgeToEdge?: boolean
  readonly onFitScaleChange: (scale: number) => void
  readonly onMetaChange: (meta: ArtifactPdfMeta) => void
}) => {
  const scrollRef = useRef<HTMLDivElement>(null)
  const pageNodesRef = useRef<Map<number, HTMLDivElement>>(new Map())
  const [renderQueue] = useState(() => new PdfRenderQueue())
  const [containerWidth, setContainerWidth] = useState(0)
  const [activePage, setActivePage] = useState(1)
  const [mountedPages, setMountedPages] = useState<ReadonlySet<number>>(() => new Set([1]))
  const { doc, blob, pageSizes, byteLength, loading, error } = useArtifactPdfDocument(artifact)
  const cacheKey = artifactCacheKey(artifact)
  const cachedPageOneThumb = getCachedPdfThumbnail(cacheKey)?.dataUrl
  const pageCount = pageSizes.length > 0 ? pageSizes.length : null

  useEffect(() => {
    setActivePage(1)
    setMountedPages(new Set([1]))
    renderQueue.setPriorityPage(1)
  }, [artifact.id, renderQueue])

  useEffect(() => {
    onMetaChange({ artifactId: artifact.id, pageCount, byteLength, blob })
  }, [artifact.id, blob, byteLength, onMetaChange, pageCount])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const measure = () => {
      const next = el.clientWidth
      setContainerWidth((current) => (current === next ? current : next))
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const pageLayouts = useMemo(() => {
    if (containerWidth <= 0 || pageSizes.length === 0) return []
    return pageSizes.map((size) =>
      computePdfPageLayout({
        pageWidth: size.width,
        pageHeight: size.height,
        containerWidth,
        zoomMode,
        edgeToEdge,
      }),
    )
  }, [containerWidth, edgeToEdge, pageSizes, zoomMode])

  // Track active page and virtualize mounted canvases to ±600px around the scroll viewport.
  useEffect(() => {
    const root = scrollRef.current
    if (root === null || pageLayouts.length === 0) return
    if (typeof IntersectionObserver === "undefined") {
      setMountedPages(new Set(Array.from({ length: Math.min(pageLayouts.length, 3) }, (_, i) => i + 1)))
      return
    }
    const visibleRatios = new Map<number, number>()
    const mountObserver = new IntersectionObserver(
      (entries) => {
        setMountedPages((current) => {
          let changed = false
          const next = new Set(current)
          for (const entry of entries) {
            const num = Number((entry.target as HTMLElement).dataset.pageNumber)
            if (!Number.isFinite(num)) continue
            if (entry.isIntersecting) {
              if (!next.has(num)) {
                next.add(num)
                changed = true
              }
            } else if (next.has(num)) {
              next.delete(num)
              changed = true
            }
          }
          if (next.size === 0) next.add(1)
          return changed ? next : current
        })
      },
      { root, rootMargin: "600px 0px" },
    )
    const activeObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const num = Number((entry.target as HTMLElement).dataset.pageNumber)
          if (!Number.isFinite(num)) continue
          if (entry.isIntersecting) visibleRatios.set(num, entry.intersectionRatio)
          else visibleRatios.delete(num)
        }
        let bestPage = 1
        let bestRatio = -1
        for (const [num, ratio] of visibleRatios) {
          if (ratio > bestRatio || (ratio === bestRatio && num < bestPage)) {
            bestRatio = ratio
            bestPage = num
          }
        }
        if (bestRatio >= 0) {
          renderQueue.setPriorityPage(bestPage)
          setActivePage((current) => (current === bestPage ? current : bestPage))
        }
      },
      { root, threshold: [0, 0.25, 0.5, 0.75, 1] },
    )
    for (const node of pageNodesRef.current.values()) {
      mountObserver.observe(node)
      activeObserver.observe(node)
    }
    return () => {
      mountObserver.disconnect()
      activeObserver.disconnect()
    }
  }, [doc, pageLayouts.length, renderQueue])

  const registerNode = useCallback((pageNumber: number, node: HTMLDivElement | null) => {
    if (node === null) pageNodesRef.current.delete(pageNumber)
    else pageNodesRef.current.set(pageNumber, node)
  }, [])

  const activeLayout = pageLayouts[Math.min(Math.max(activePage - 1, 0), Math.max(pageLayouts.length - 1, 0))]
  const reportedFitScale = activeLayout?.displayZoom ?? 1

  useEffect(() => {
    onFitScaleChange(reportedFitScale)
  }, [onFitScaleChange, reportedFitScale])

  return (
    <div
      ref={scrollRef}
      data-slot="pdf-viewer-canvas"
      data-edge-to-edge={edgeToEdge ? "true" : "false"}
      className={cn(
        "scrollbar-compact bg-muted/40 dark:bg-black/35 flex min-h-0 flex-1 flex-col will-change-scroll",
        zoomMode === "fit" ? "overflow-x-hidden overflow-y-auto" : "overflow-auto",
        edgeToEdge ? "gap-1.5 p-0" : "gap-3 p-4",
      )}
    >
      {loading ? (
        <div className="text-muted-foreground flex flex-1 items-center justify-center gap-2 p-6 text-xs">
          <Loader2Icon className="size-4 animate-spin" />
          <span>Rendering PDF…</span>
        </div>
      ) : error !== null || doc === null || pageSizes.length === 0 ? (
        <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs">
          <FileTextIcon className="size-6 opacity-60" />
          <p className="text-foreground font-medium">Preview unavailable</p>
          <p className="max-w-xs">{error ?? "Could not render this PDF in the browser."}</p>
        </div>
      ) : (
        pageLayouts.map((layout, index) => {
          const pageNumber = index + 1
          const size = pageSizes[index]!
          return (
            <PdfPageCanvas
              key={`${artifact.id}:page:${pageNumber}`}
              doc={doc}
              pageNumber={pageNumber}
              cssWidth={layout.cssWidth}
              cssHeight={layout.cssHeight}
              pageWidth={size.width}
              edgeToEdge={edgeToEdge}
              active={mountedPages.has(pageNumber)}
              renderQueue={renderQueue}
              placeholderThumbUrl={pageNumber === 1 ? cachedPageOneThumb : undefined}
              registerNode={registerNode}
            />
          )
        })
      )}
    </div>
  )
}

/** Centered full-viewport modal dialog for expanded PDF documents and interactive app artifacts. */
export const ArtifactPreviewModal = ({
  artifact,
  sessionId,
  onClose,
}: {
  readonly artifact: ArtifactItem
  readonly sessionId?: string | null | undefined
  readonly onClose: () => void
}) => {
  const viewer = useArtifactViewerState(artifact)
  const [modalReloadSeq, setModalReloadSeq] = useState(0)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [onClose])

  const subtitle = (() => {
    if (artifact.kind === "app") {
      const parts = ["Custom app", `rev ${artifact.currentRevision}`]
      if (artifact.description.trim() !== "") parts.push(artifact.description.trim())
      return parts.join(" · ")
    }
    if (artifact.kind === "builtin") {
      return `Built-in app · ${artifact.app}`
    }
    const effectiveMeta: ArtifactPdfMeta =
      viewer.meta !== null && viewer.meta.artifactId === artifact.id
        ? viewer.meta
        : {
            artifactId: artifact.id,
            pageCount: null,
            byteLength: artifact.byteLength ?? null,
            blob: artifact.source.kind === "blob" ? artifact.source.blob : null,
          }
    const subtitleParts: Array<string> = ["PDF"]
    if (effectiveMeta.pageCount !== null) {
      subtitleParts.push(`${effectiveMeta.pageCount} ${effectiveMeta.pageCount === 1 ? "page" : "pages"}`)
    }
    if (effectiveMeta.byteLength !== null && effectiveMeta.byteLength > 0) {
      subtitleParts.push(formatBytes(effectiveMeta.byteLength))
    }
    return subtitleParts.join(" · ")
  })()

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={artifact.title}
      data-slot="artifact-preview-modal"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/62.5 p-4"
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className="bg-popover text-popover-foreground border-border/80 flex h-[calc(100dvh-2rem)] max-h-[calc(100dvh-2rem)] w-full max-w-[1152px] flex-col overflow-hidden rounded-2xl border shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-semibold text-foreground" title={artifact.title}>
                {artifact.title}
              </h2>
              {artifact.kind === "app" && <ApprovedOriginsBadge origins={artifact.networkAllowlist} />}
            </div>
            <p className="text-muted-foreground truncate text-xs tabular-nums">{subtitle}</p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {artifact.kind === "document" ? (
              <>
                <PdfZoomMenu
                  zoomMode={viewer.zoomMode}
                  effectiveScale={viewer.effectiveScale}
                  onSelectZoom={viewer.setZoomMode}
                />
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Download ${artifact.title}`}
                        disabled={viewer.downloading}
                        onClick={() => void viewer.download()}
                      />
                    }
                  >
                    {viewer.downloading ? <Loader2Icon className="size-4 animate-spin" /> : <DownloadIcon className="size-4" />}
                  </TooltipTrigger>
                  <TooltipContent>Download</TooltipContent>
                </Tooltip>
              </>
            ) : artifact.kind === "app" ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Reload ${artifact.title}`}
                      onClick={() => setModalReloadSeq((n) => n + 1)}
                    />
                  }
                >
                  <RotateCwIcon className="size-4" />
                </TooltipTrigger>
                <TooltipContent>Reload app</TooltipContent>
              </Tooltip>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close preview"
              data-slot="artifact-modal-close"
              onClick={onClose}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        {artifact.kind === "app" && sessionId !== undefined && sessionId !== null ? (
          <ArtifactAppViewer
            key={artifact.id}
            sessionId={sessionId}
            artifact={artifact}
            reloadSeq={modalReloadSeq}
            onRequestReload={() => setModalReloadSeq((n) => n + 1)}
          />
        ) : artifact.kind === "builtin" && sessionId !== undefined && sessionId !== null ? (
          <BuiltinAppHost
            key={artifact.id}
            sessionId={sessionId}
            target={{
              kind: "builtin",
              app: artifact.app,
              ref: artifact.ref,
              title: artifact.title,
              ...(artifact.focus === undefined ? {} : { focus: artifact.focus }),
            }}
          />
        ) : artifact.kind === "document" ? (
          <PdfArtifactViewerBody
            artifact={artifact}
            zoomMode={viewer.zoomMode}
            onFitScaleChange={viewer.setFitScale}
            onMetaChange={viewer.onMetaChange}
          />
        ) : (
          <div className="text-muted-foreground flex flex-1 items-center justify-center p-6 text-xs">
            Open a session to view this app artifact.
          </div>
        )}
      </div>
    </div>
  )

  return typeof document === "undefined" ? modal : createPortal(modal, document.body)
}

const DocumentArtifactPickerCard = ({
  artifact,
  onSelect,
}: {
  readonly artifact: DocumentArtifactItem
  readonly onSelect: (artifact: ArtifactItem) => void
}) => {
  const client = useClient()
  const sourceKind = artifact.source.kind
  const sourceBlob = artifact.source.kind === "blob" ? artifact.source.blob : null
  const sourceSessionId = artifact.source.kind === "retained" ? artifact.source.sessionId : null
  const sourceContentId = artifact.source.kind === "retained" ? artifact.source.contentId : null
  const sourceReferenceId = artifact.source.kind === "retained" ? artifact.source.referenceId : null
  const cacheKey = artifactCacheKey(artifact)
  const cached = getCachedPdfThumbnail(cacheKey)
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
    if (cached !== null) return
    let cancelled = false
    const load = async () => {
      try {
        const blob =
          sourceKind === "blob"
            ? sourceBlob!
            : await client.downloadContent(sourceSessionId!, sourceContentId!, sourceReferenceId!)
        if (cancelled) return
        const info = await renderPdfThumbnail(blob, cacheKey)
        if (!cancelled) setLoaded({ key: cacheKey, info, settled: true })
      } catch {
        if (!cancelled) setLoaded({ key: cacheKey, info: null, settled: true })
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [cacheKey, cached, client, sourceBlob, sourceContentId, sourceKind, sourceReferenceId, sourceSessionId])

  const thumb = cached ?? (loaded.key === cacheKey ? loaded.info : null)
  const loading = cached === null && !(loaded.key === cacheKey && loaded.settled)

  return (
    <button
      type="button"
      data-slot="artifact-list-item"
      title={artifact.title}
      onClick={() => onSelect(artifact)}
      className="group/artifact focus-visible:ring-ring flex flex-col gap-1.5 rounded-xl text-start outline-none focus-visible:ring-2"
    >
      <div className="bg-card border-border/80 group-hover/artifact:border-ring/60 relative flex h-[120px] w-full items-center justify-center overflow-hidden rounded-[10px] border shadow-xs transition-colors">
        {thumb !== null ? (
          <img src={thumb.dataUrl} alt={artifact.title} className="size-full object-contain" />
        ) : (
          <AttachmentFallbackBody name={artifact.title} mediaType={artifact.mediaType} compactBadgeOnly />
        )}
        {loading && (
          <span aria-hidden="true" className="attachment-shimmer pointer-events-none absolute inset-0 rounded-[inherit]" />
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center px-2.5 pb-2.5">
          <span className="bg-card inline-flex rounded-full shadow-xs">
            <span className="bg-muted text-muted-foreground inline-flex h-[18px] items-center rounded-full px-2 text-[11px] font-medium uppercase tracking-wide">
              PDF
            </span>
          </span>
        </div>
      </div>
      <div className="min-w-0 px-0.5">
        <p className="truncate text-xs font-medium text-foreground">{artifact.title}</p>
        {thumb !== null && (
          <p className="text-muted-foreground text-[11px] tabular-nums">
            {thumb.pageCount} {thumb.pageCount === 1 ? "page" : "pages"}
          </p>
        )}
      </div>
    </button>
  )
}

const AppArtifactPickerCard = ({
  artifact,
  onSelect,
  onUnlink,
  onRequestDelete,
}: {
  readonly artifact: AppArtifactItem
  readonly onSelect: (artifact: ArtifactItem) => void
  readonly onUnlink?: ((artifactId: string) => void) | undefined
  readonly onRequestDelete?: ((artifact: AppArtifactItem) => void) | undefined
}) => (
  <div className="group/artifact relative flex flex-col gap-1.5">
    <button
      type="button"
      data-slot="artifact-list-item"
      data-artifact-kind="app"
      title={artifact.title}
      onClick={() => onSelect(artifact)}
      className="focus-visible:ring-ring flex w-full flex-col gap-1.5 rounded-xl text-start outline-none focus-visible:ring-2"
    >
      <div className="bg-card border-border/80 group-hover/artifact:border-ring/60 relative flex h-[120px] w-full flex-col justify-between overflow-hidden rounded-[10px] border p-2.5 shadow-xs transition-colors">
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-1 pt-1">
          <div className="bg-muted/70 text-foreground flex size-8 shrink-0 items-center justify-center rounded-lg">
            <AppWindowIcon className="size-4" />
          </div>
          {artifact.description.trim() !== "" && (
            <p className="text-muted-foreground line-clamp-2 text-center text-[11px] leading-snug">
              {artifact.description}
            </p>
          )}
        </div>
        <div className="pointer-events-none flex shrink-0 items-center justify-between gap-1 pt-1">
          <span className="bg-card inline-flex rounded-full shadow-xs">
            <span className="bg-muted text-muted-foreground inline-flex h-[18px] items-center rounded-full px-2 text-[11px] font-medium uppercase tracking-wide">
              App
            </span>
          </span>
          {artifact.networkAllowlist.length > 0 && (
            <span
              className="bg-card inline-flex rounded-full shadow-xs"
              title={`Approved origins: ${artifact.networkAllowlist.join(", ")}`}
            >
              <span className="bg-muted text-muted-foreground inline-flex h-[18px] items-center gap-1 rounded-full px-1.5 text-[10px] font-medium">
                <GlobeIcon className="size-2.5" />
                {artifact.networkAllowlist.length}
              </span>
            </span>
          )}
        </div>
      </div>
      <div className="min-w-0 px-0.5">
        <p className="truncate text-xs font-medium text-foreground">{artifact.title}</p>
        <p className="text-muted-foreground text-[11px] tabular-nums">rev {artifact.currentRevision}</p>
      </div>
    </button>

    {(onUnlink !== undefined || onRequestDelete !== undefined) && (
      <div className="absolute top-1.5 right-1.5">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="secondary"
                size="icon-xs"
                aria-label={`Actions for ${artifact.title}`}
                data-slot="artifact-card-actions"
                onClick={(event) => event.stopPropagation()}
                className="bg-card/90 size-6 opacity-80 shadow-xs backdrop-blur-xs hover:opacity-100"
              />
            }
          >
            <MoreHorizontalIcon className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={4} className="min-w-36 rounded-xl p-1 shadow-lg">
            {onUnlink !== undefined && (
              <DropdownMenuItem
                className="gap-2 rounded-lg text-xs"
                onClick={(event) => {
                  event.stopPropagation()
                  onUnlink(artifact.id)
                }}
              >
                <UnlinkIcon className="size-3.5 text-muted-foreground" />
                <span>Unlink from session</span>
              </DropdownMenuItem>
            )}
            {onRequestDelete !== undefined && (
              <DropdownMenuItem
                className="text-destructive focus:text-destructive gap-2 rounded-lg text-xs"
                onClick={(event) => {
                  event.stopPropagation()
                  onRequestDelete(artifact)
                }}
              >
                <Trash2Icon className="size-3.5" />
                <span>Delete artifact</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    )}
  </div>
)

/** Full-bleed Secondary Window tab body for interactive app artifacts and PDF documents. */
export const ArtifactsTab = ({
  sessionId,
  activeArtifact,
  sessionArtifacts,
  zoomMode = "fit",
  reloadSeq = 0,
  onReloadArtifact,
  onFitScaleChange,
  onMetaChange,
  onSelectArtifact,
  onUnlinkArtifact,
  onDeleteArtifact,
}: {
  readonly sessionId?: string | null | undefined
  readonly activeArtifact: ArtifactItem | null
  readonly sessionArtifacts: ReadonlyArray<ArtifactItem>
  readonly zoomMode?: PdfZoomMode
  readonly reloadSeq?: number
  readonly onReloadArtifact?: (() => void) | undefined
  readonly onFitScaleChange?: ((scale: number) => void) | undefined
  readonly onMetaChange?: ((meta: ArtifactPdfMeta) => void) | undefined
  readonly onSelectArtifact: (artifact: ArtifactItem) => void
  readonly onUnlinkArtifact?: ((artifactId: string) => void) | undefined
  readonly onDeleteArtifact?: ((artifactId: string) => void) | undefined
}) => {
  const noopFit = useCallback(() => {}, [])
  const noopMeta = useCallback(() => {}, [])
  const [confirmDelete, setConfirmDelete] = useState<AppArtifactItem | null>(null)

  if (activeArtifact === null) {
    const chessLauncherCard = (
      <button
        type="button"
        data-slot="builtin-app-launcher"
        data-builtin-app="chess"
        onClick={() =>
          onSelectArtifact({
            id: "builtin:chess:lobby",
            kind: "builtin",
            app: "chess",
            ref: "lobby",
            title: "Chess",
          })
        }
        className="group/artifact focus-visible:ring-ring flex flex-col gap-1.5 rounded-xl text-start outline-none focus-visible:ring-2"
      >
        <div className="bg-card border-border/80 group-hover/artifact:border-ring/60 relative flex h-[120px] w-full flex-col justify-between overflow-hidden rounded-[10px] border p-2.5 shadow-xs transition-colors">
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-1 pt-1">
            <div className="bg-primary/10 text-primary flex size-9 shrink-0 items-center justify-center rounded-lg text-lg leading-none">
              ♞
            </div>
            <p className="text-muted-foreground line-clamp-2 text-center text-[11px] leading-snug">
              Play Stockfish, play your agent, or analyze positions
            </p>
          </div>
          <div className="pointer-events-none flex shrink-0 items-center justify-between gap-1 pt-1">
            <span className="bg-card inline-flex rounded-full shadow-xs">
              <span className="bg-muted text-muted-foreground inline-flex h-[18px] items-center rounded-full px-2 text-[11px] font-medium uppercase tracking-wide">
                Built-in
              </span>
            </span>
          </div>
        </div>
        <div className="min-w-0 px-0.5">
          <p className="truncate text-xs font-medium text-foreground">Chess</p>
          <p className="text-muted-foreground text-[11px]">Board &amp; Stockfish</p>
        </div>
      </button>
    )

    return (
      <>
        <div data-slot="artifacts-list" className="scrollbar-compact flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-foreground">Built-in Apps</h4>
              <span className="text-muted-foreground font-mono text-[11px] tabular-nums">1</span>
            </div>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(8.5rem,100%),1fr))] gap-3">
              {chessLauncherCard}
            </div>
          </section>

          {sessionArtifacts.length > 0 ? (
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-foreground">Content</h4>
                <span className="text-muted-foreground font-mono text-[11px] tabular-nums">
                  {sessionArtifacts.length}
                </span>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(8.5rem,100%),1fr))] gap-3">
                {sessionArtifacts.map((artifact) =>
                  artifact.kind === "app" ? (
                    <AppArtifactPickerCard
                      key={artifact.id}
                      artifact={artifact}
                      onSelect={onSelectArtifact}
                      onUnlink={onUnlinkArtifact}
                      onRequestDelete={onDeleteArtifact === undefined ? undefined : setConfirmDelete}
                    />
                  ) : artifact.kind === "document" ? (
                    <DocumentArtifactPickerCard key={artifact.id} artifact={artifact} onSelect={onSelectArtifact} />
                  ) : null,
                )}
              </div>
            </section>
          ) : (
            <div
              data-slot="artifacts-empty"
              className="border-border/70 bg-muted/20 rounded-xl border border-dashed p-4 text-center"
            >
              <p className="text-muted-foreground text-xs">
                No session artifacts yet. Ask the agent to build an app or click a PDF document to inspect it side by side.
              </p>
            </div>
          )}
        </div>
        <AlertDialog open={confirmDelete !== null} onOpenChange={(open) => { if (!open) setConfirmDelete(null) }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete artifact?</AlertDialogTitle>
              <AlertDialogDescription>
                This permanently deletes “{confirmDelete?.title}” across every linked session.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  const target = confirmDelete
                  setConfirmDelete(null)
                  if (target !== null) onDeleteArtifact?.(target.id)
                }}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    )
  }

  return (
    <div data-slot="artifacts-viewer" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {activeArtifact.kind === "app" && sessionId !== undefined && sessionId !== null ? (
        <ArtifactAppViewer
          key={activeArtifact.id}
          sessionId={sessionId}
          artifact={activeArtifact}
          reloadSeq={reloadSeq}
          onRequestReload={onReloadArtifact}
        />
      ) : activeArtifact.kind === "builtin" && sessionId !== undefined && sessionId !== null ? (
        <BuiltinAppHost
          key={activeArtifact.id}
          sessionId={sessionId}
          target={{
            kind: "builtin",
            app: activeArtifact.app,
            ref: activeArtifact.ref,
            title: activeArtifact.title,
            ...(activeArtifact.focus === undefined ? {} : { focus: activeArtifact.focus }),
          }}
        />
      ) : activeArtifact.kind === "document" ? (
        <PdfArtifactViewerBody
          artifact={activeArtifact}
          zoomMode={zoomMode}
          edgeToEdge
          onFitScaleChange={onFitScaleChange ?? noopFit}
          onMetaChange={onMetaChange ?? noopMeta}
        />
      ) : (
        <div className="text-muted-foreground flex flex-1 items-center justify-center p-6 text-xs">
          Select a session to display this app artifact.
        </div>
      )}
    </div>
  )
}
