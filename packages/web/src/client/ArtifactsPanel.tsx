import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  CheckIcon,
  ChevronDownIcon,
  DownloadIcon,
  FileTextIcon,
  Loader2Icon,
  Maximize2Icon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react"
import type { PDFDocumentProxy } from "pdfjs-dist"
import { toast } from "sonner"
import { cn } from "cn"
import { useClient } from "@/app/client-context.tsx"
import { Button } from "@/components/ui/button.tsx"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import {
  getCachedPdfThumbnail,
  loadPdfDocument,
  renderPdfThumbnail,
  retainedPdfThumbnailCacheKey,
  type LoadedPdfDocument,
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

/**
 * Discriminated artifact descriptor rendered in the Secondary Window's Artifacts tab
 * and expandable into the full-viewport modal viewer.
 */
export type ArtifactItem = {
  readonly id: string
  readonly kind: "pdf"
  readonly title: string
  readonly mediaType: string
  readonly byteLength?: number | undefined
  readonly source: PdfArtifactSource
}

type PdfZoomMode = "fit" | number

const ZOOM_PRESETS: ReadonlyArray<number> = [0.5, 0.75, 1, 1.5, 2, 4]
const MIN_ZOOM = 0.25
const MAX_ZOOM = 4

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

const PdfPageCanvas = ({
  doc,
  pageNumber,
  scale,
  baseWidth,
  baseHeight,
}: {
  readonly doc: PDFDocumentProxy
  readonly pageNumber: number
  readonly scale: number
  readonly baseWidth: number
  readonly baseHeight: number
}) => {
  const hostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(pageNumber <= 3)
  const [pageBaseSize, setPageBaseSize] = useState<{
    readonly width: number
    readonly height: number
  } | null>(null)

  useEffect(() => {
    setPageBaseSize(null)
  }, [doc, pageNumber])

  useEffect(() => {
    if (visible) return
    const node = hostRef.current
    if (node === null || typeof IntersectionObserver === "undefined") {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: "480px 0px" },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [visible])

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null

    const paint = async () => {
      const canvas = canvasRef.current
      if (canvas === null) return
      const page = await doc.getPage(pageNumber)
      if (cancelled) return
      const naturalViewport = page.getViewport({ scale: 1 })
      setPageBaseSize((current) =>
        current !== null &&
        current.width === naturalViewport.width &&
        current.height === naturalViewport.height
          ? current
          : { width: naturalViewport.width, height: naturalViewport.height },
      )
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const viewport = page.getViewport({ scale })
      const renderViewport = page.getViewport({ scale: scale * dpr })
      canvas.width = Math.max(1, Math.round(renderViewport.width))
      canvas.height = Math.max(1, Math.round(renderViewport.height))
      canvas.style.width = `${Math.round(viewport.width)}px`
      canvas.style.height = `${Math.round(viewport.height)}px`
      const ctx = canvas.getContext("2d")
      if (ctx === null || cancelled) return
      ctx.fillStyle = "#ffffff"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      renderTask = page.render({ canvas, viewport: renderViewport })
      try {
        await renderTask.promise
      } catch {
        // Ignore expected cancellations when scale or document changes mid-paint.
      }
    }

    void paint()
    return () => {
      cancelled = true
      try {
        renderTask?.cancel()
      } catch {}
    }
  }, [doc, pageNumber, scale, visible])

  const resolvedWidth = pageBaseSize?.width ?? baseWidth
  const resolvedHeight = pageBaseSize?.height ?? baseHeight
  const cssWidth = Math.max(1, Math.round(resolvedWidth * scale))
  const cssHeight = Math.max(1, Math.round(resolvedHeight * scale))

  return (
    <div
      ref={hostRef}
      data-slot="pdf-page"
      data-page-number={pageNumber}
      style={{ width: cssWidth, height: cssHeight }}
      className="relative mx-auto shrink-0 overflow-hidden rounded-[4px] bg-white shadow-sm ring-1 ring-black/15"
    >
      <canvas ref={canvasRef} className="block" />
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
            className="text-muted-foreground hover:text-foreground h-7 gap-1 px-2 font-mono text-xs tabular-nums"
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
        <DropdownMenuItem className="justify-between gap-2 rounded-lg text-xs" onClick={() => onSelectZoom("fit")}>
          <span>Zoom to fit</span>
          {zoomMode === "fit" && <CheckIcon className="text-ring size-3.5 shrink-0" />}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {ZOOM_PRESETS.map((preset) => (
          <DropdownMenuItem
            key={preset}
            className="justify-between gap-2 rounded-lg font-mono text-xs tabular-nums"
            onClick={() => onSelectZoom(preset)}
          >
            <span>{Math.round(preset * 100)}%</span>
            {zoomMode === preset && <CheckIcon className="text-ring size-3.5 shrink-0" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const useArtifactPdfDocument = (
  artifact: ArtifactItem,
): {
  readonly doc: PDFDocumentProxy | null
  readonly blob: Blob | null
  readonly pageCount: number | null
  readonly baseSize: { readonly width: number; readonly height: number } | null
  readonly byteLength: number | null
  readonly loading: boolean
  readonly error: string | null
} => {
  const client = useClient()
  const [state, setState] = useState<{
    readonly artifactId: string
    readonly doc: PDFDocumentProxy | null
    readonly blob: Blob | null
    readonly pageCount: number | null
    readonly baseSize: { readonly width: number; readonly height: number } | null
    readonly byteLength: number | null
    readonly loading: boolean
    readonly error: string | null
  }>({
    artifactId: artifact.id,
    doc: null,
    blob: null,
    pageCount: null,
    baseSize: null,
    byteLength: artifact.byteLength ?? null,
    loading: true,
    error: null,
  })

  const sourceKind = artifact.source.kind
  const sourceBlob = artifact.source.kind === "blob" ? artifact.source.blob : null
  const sourceSessionId = artifact.source.kind === "retained" ? artifact.source.sessionId : null
  const sourceContentId = artifact.source.kind === "retained" ? artifact.source.contentId : null
  const sourceReferenceId = artifact.source.kind === "retained" ? artifact.source.referenceId : null

  useEffect(() => {
    let cancelled = false
    let loaded: LoadedPdfDocument | null = null

    setState({
      artifactId: artifact.id,
      doc: null,
      blob: null,
      pageCount: null,
      baseSize: null,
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
        loaded = await loadPdfDocument(blob)
        if (cancelled) {
          void loaded.destroy()
          return
        }
        const firstPage = await loaded.doc.getPage(1)
        if (cancelled) {
          void loaded.destroy()
          return
        }
        const viewport = firstPage.getViewport({ scale: 1 })
        setState({
          artifactId: artifact.id,
          doc: loaded.doc,
          blob,
          pageCount: loaded.doc.numPages,
          baseSize: { width: viewport.width, height: viewport.height },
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
          pageCount: null,
          baseSize: null,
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
  }, [artifact.byteLength, artifact.id, client, sourceBlob, sourceContentId, sourceKind, sourceReferenceId, sourceSessionId])

  if (state.artifactId !== artifact.id) {
    return {
      doc: null,
      blob: null,
      pageCount: null,
      baseSize: null,
      byteLength: artifact.byteLength ?? null,
      loading: true,
      error: null,
    }
  }
  return state
}

type ArtifactPdfMeta = {
  readonly artifactId: string
  readonly pageCount: number | null
  readonly byteLength: number | null
  readonly blob: Blob | null
}

const PdfArtifactViewerBody = ({
  artifact,
  zoomMode,
  onFitScaleChange,
  onMetaChange,
}: {
  readonly artifact: ArtifactItem
  readonly zoomMode: PdfZoomMode
  readonly onFitScaleChange: (scale: number) => void
  readonly onMetaChange: (meta: ArtifactPdfMeta) => void
}) => {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const { doc, blob, pageCount, baseSize, byteLength, loading, error } = useArtifactPdfDocument(artifact)

  useEffect(() => {
    onMetaChange({ artifactId: artifact.id, pageCount, byteLength, blob })
  }, [artifact.id, blob, byteLength, onMetaChange, pageCount])

  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const measure = () => setContainerWidth(el.clientWidth)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const fitScale = useMemo(() => {
    if (baseSize === null || containerWidth <= 0) return 1
    const available = Math.max(120, containerWidth - 32)
    return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, available / Math.max(baseSize.width, 1)))
  }, [baseSize, containerWidth])

  useEffect(() => {
    onFitScaleChange(fitScale)
  }, [fitScale, onFitScaleChange])

  const effectiveScale = zoomMode === "fit" ? fitScale : zoomMode
  const pages = useMemo(
    () => (pageCount !== null ? Array.from({ length: pageCount }, (_, index) => index + 1) : []),
    [pageCount],
  )

  return (
    <div
      ref={scrollRef}
      data-slot="pdf-viewer-canvas"
      className="scrollbar-compact bg-muted/40 dark:bg-black/35 flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4"
    >
      {loading ? (
        <div className="text-muted-foreground flex flex-1 items-center justify-center gap-2 text-xs">
          <Loader2Icon className="size-4 animate-spin" />
          <span>Rendering PDF…</span>
        </div>
      ) : error !== null || doc === null || baseSize === null ? (
        <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2 text-center text-xs">
          <FileTextIcon className="size-6 opacity-60" />
          <p className="text-foreground font-medium">Preview unavailable</p>
          <p className="max-w-xs">{error ?? "Could not render this PDF in the browser."}</p>
        </div>
      ) : (
        pages.map((pageNumber) => (
          <PdfPageCanvas
            key={`${artifact.id}:page:${pageNumber}`}
            doc={doc}
            pageNumber={pageNumber}
            scale={effectiveScale}
            baseWidth={baseSize.width}
            baseHeight={baseSize.height}
          />
        ))
      )}
    </div>
  )
}

/** Claude-style centered PDF/artifact modal dialog (for composer PDFs and Secondary Window Expand). */
export const ArtifactPreviewModal = ({
  artifact,
  onClose,
}: {
  readonly artifact: ArtifactItem
  readonly onClose: () => void
}) => {
  const client = useClient()
  const [zoomMode, setZoomMode] = useState<PdfZoomMode>("fit")
  const [fitScale, setFitScale] = useState(1)
  const [meta, setMeta] = useState<ArtifactPdfMeta>({
    artifactId: artifact.id,
    pageCount: null,
    byteLength: artifact.byteLength ?? null,
    blob: artifact.source.kind === "blob" ? artifact.source.blob : null,
  })
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    setZoomMode("fit")
  }, [artifact.id])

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

  const effectiveMeta =
    meta.artifactId === artifact.id
      ? meta
      : {
          artifactId: artifact.id,
          pageCount: null,
          byteLength: artifact.byteLength ?? null,
          blob: artifact.source.kind === "blob" ? artifact.source.blob : null,
        }

  const handleDownload = async () => {
    if (downloading) return
    setDownloading(true)
    try {
      const blob =
        effectiveMeta.blob ??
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
  }

  const effectiveScale = zoomMode === "fit" ? fitScale : zoomMode
  const subtitleParts: Array<string> = ["PDF"]
  if (effectiveMeta.pageCount !== null) {
    subtitleParts.push(`${effectiveMeta.pageCount} ${effectiveMeta.pageCount === 1 ? "page" : "pages"}`)
  }
  if (effectiveMeta.byteLength !== null && effectiveMeta.byteLength > 0) {
    subtitleParts.push(formatBytes(effectiveMeta.byteLength))
  }

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={artifact.title}
      data-slot="artifact-preview-modal"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/62.5 p-4 backdrop-blur-[1px]"
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className="bg-popover text-popover-foreground border-border/80 flex h-[calc(100dvh-2rem)] max-h-[calc(100dvh-2rem)] w-full max-w-[1152px] flex-col overflow-hidden rounded-2xl border shadow-2xl"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold text-foreground" title={artifact.title}>
              {artifact.title}
            </h2>
            <p className="text-muted-foreground text-xs tabular-nums">
              {subtitleParts.join(" · ")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <PdfZoomMenu zoomMode={zoomMode} effectiveScale={effectiveScale} onSelectZoom={setZoomMode} />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Download ${artifact.title}`}
                    disabled={downloading}
                    onClick={() => void handleDownload()}
                  />
                }
              >
                {downloading ? <Loader2Icon className="size-4 animate-spin" /> : <DownloadIcon className="size-4" />}
              </TooltipTrigger>
              <TooltipContent>Download</TooltipContent>
            </Tooltip>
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

        <PdfArtifactViewerBody
          artifact={artifact}
          zoomMode={zoomMode}
          onFitScaleChange={setFitScale}
          onMetaChange={setMeta}
        />
      </div>
    </div>
  )

  return typeof document === "undefined" ? modal : createPortal(modal, document.body)
}

const ArtifactListRow = ({
  artifact,
  onSelect,
}: {
  readonly artifact: ArtifactItem
  readonly onSelect: (artifact: ArtifactItem) => void
}) => {
  const client = useClient()
  const sourceKind = artifact.source.kind
  const sourceBlob = artifact.source.kind === "blob" ? artifact.source.blob : null
  const sourceSessionId = artifact.source.kind === "retained" ? artifact.source.sessionId : null
  const sourceContentId = artifact.source.kind === "retained" ? artifact.source.contentId : null
  const sourceReferenceId = artifact.source.kind === "retained" ? artifact.source.referenceId : null
  const cacheKey =
    sourceKind === "retained"
      ? retainedPdfThumbnailCacheKey(sourceSessionId!, sourceContentId!, sourceReferenceId!)
      : artifact.id
  const cached = getCachedPdfThumbnail(cacheKey)
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly info: PdfThumbnailInfo | null }>(() => ({
    key: cacheKey,
    info: cached,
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
        if (!cancelled && info !== null) setLoaded({ key: cacheKey, info })
      } catch {}
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [cacheKey, cached, client, sourceBlob, sourceContentId, sourceKind, sourceReferenceId, sourceSessionId])

  const thumb = cached ?? (loaded.key === cacheKey ? loaded.info : null)

  return (
    <button
      type="button"
      data-slot="artifact-list-item"
      onClick={() => onSelect(artifact)}
      className="bg-card hover:bg-accent/55 border-border/75 focus-visible:ring-ring flex w-full items-center gap-3 rounded-xl border p-2.5 text-start transition-colors outline-none focus-visible:ring-2"
    >
      <div className="bg-muted/50 border-border/70 flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border">
        {thumb !== null ? (
          <img src={thumb.dataUrl} alt={artifact.title} className="size-full object-contain" />
        ) : (
          <FileTextIcon className="text-muted-foreground size-5" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium text-foreground">{artifact.title}</p>
        <p className="text-muted-foreground text-[11px] tabular-nums">
          PDF{thumb !== null ? ` · ${thumb.pageCount} ${thumb.pageCount === 1 ? "page" : "pages"}` : ""}
        </p>
      </div>
    </button>
  )
}

/** Full-bleed Secondary Window tab body for PDF artifacts. */
export const ArtifactsTab = ({
  activeArtifact,
  sessionArtifacts,
  onSelectArtifact,
  onCloseArtifact,
  onExpandArtifact,
}: {
  readonly activeArtifact: ArtifactItem | null
  readonly sessionArtifacts: ReadonlyArray<ArtifactItem>
  readonly onSelectArtifact: (artifact: ArtifactItem) => void
  readonly onCloseArtifact: () => void
  readonly onExpandArtifact: (artifact: ArtifactItem) => void
}) => {
  const client = useClient()
  const [zoomMode, setZoomMode] = useState<PdfZoomMode>("fit")
  const [fitScale, setFitScale] = useState(1)
  const [meta, setMeta] = useState<ArtifactPdfMeta | null>(null)
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    setZoomMode("fit")
  }, [activeArtifact?.id])

  const handleMetaChange = useCallback((next: ArtifactPdfMeta) => {
    setMeta(next)
  }, [])

  if (activeArtifact === null) {
    if (sessionArtifacts.length === 0) {
      return (
        <div
          data-slot="artifacts-empty"
          className="flex min-h-full flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
        >
          <p className="text-muted-foreground text-xs">
            No artifacts open. Click a PDF or document in the conversation to inspect it side by side.
          </p>
        </div>
      )
    }

    return (
      <div data-slot="artifacts-list" className="scrollbar-compact flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-4">
        <span className="text-muted-foreground text-[11px] font-medium uppercase tracking-wider">
          Session artifacts ({sessionArtifacts.length})
        </span>
        <div className="flex flex-col gap-2">
          {sessionArtifacts.map((artifact) => (
            <ArtifactListRow key={artifact.id} artifact={artifact} onSelect={onSelectArtifact} />
          ))}
        </div>
      </div>
    )
  }

  const effectiveMeta: ArtifactPdfMeta =
    meta !== null && meta.artifactId === activeArtifact.id
      ? meta
      : {
          artifactId: activeArtifact.id,
          pageCount: null,
          byteLength: activeArtifact.byteLength ?? null,
          blob: activeArtifact.source.kind === "blob" ? activeArtifact.source.blob : null,
        }

  const effectiveScale = zoomMode === "fit" ? fitScale : zoomMode
  const subtitleParts: Array<string> = ["PDF"]
  if (effectiveMeta.pageCount !== null) {
    subtitleParts.push(`${effectiveMeta.pageCount} ${effectiveMeta.pageCount === 1 ? "page" : "pages"}`)
  }
  if (effectiveMeta.byteLength !== null && effectiveMeta.byteLength > 0) {
    subtitleParts.push(formatBytes(effectiveMeta.byteLength))
  }

  const handleDownload = async () => {
    if (downloading) return
    setDownloading(true)
    try {
      const blob =
        effectiveMeta.blob ??
        (activeArtifact.source.kind === "blob"
          ? activeArtifact.source.blob
          : await client.downloadContent(
              activeArtifact.source.sessionId,
              activeArtifact.source.contentId,
              activeArtifact.source.referenceId,
            ))
      triggerBlobDownload(blob, activeArtifact.title)
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : `Could not download ${activeArtifact.title}`)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div data-slot="artifacts-viewer" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="bg-background flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
        <div className="min-w-0 flex-1">
          {sessionArtifacts.length > 1 ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    className="hover:bg-accent/60 focus-visible:ring-ring inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-start text-xs font-medium text-foreground outline-none transition-colors focus-visible:ring-2"
                  />
                }
              >
                <FileTextIcon className="text-muted-foreground size-3.5 shrink-0" />
                <span className="truncate">{activeArtifact.title}</span>
                <ChevronDownIcon className="text-muted-foreground size-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={6} className="max-w-72 rounded-xl p-1 shadow-lg">
                {sessionArtifacts.map((item) => (
                  <DropdownMenuItem
                    key={item.id}
                    className="justify-between gap-2 rounded-lg text-xs"
                    onClick={() => onSelectArtifact(item)}
                  >
                    <span className="truncate">{item.title}</span>
                    {item.id === activeArtifact.id && <CheckIcon className="text-ring size-3.5 shrink-0" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              <FileTextIcon className="text-muted-foreground size-3.5 shrink-0" />
              <span className="truncate text-xs font-medium text-foreground" title={activeArtifact.title}>
                {activeArtifact.title}
              </span>
            </div>
          )}
          <p className="text-muted-foreground truncate ps-5 text-[11px] tabular-nums">
            {subtitleParts.join(" · ")}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <PdfZoomMenu zoomMode={zoomMode} effectiveScale={effectiveScale} onSelectZoom={setZoomMode} />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Download ${activeArtifact.title}`}
                  disabled={downloading}
                  onClick={() => void handleDownload()}
                />
              }
            >
              {downloading ? <Loader2Icon className="size-3.5 animate-spin" /> : <DownloadIcon className="size-3.5" />}
            </TooltipTrigger>
            <TooltipContent>Download</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Expand artifact"
                  data-slot="artifact-expand"
                  onClick={() => onExpandArtifact(activeArtifact)}
                />
              }
            >
              <Maximize2Icon className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>Expand</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Close artifact"
                  data-slot="artifact-close"
                  onClick={onCloseArtifact}
                />
              }
            >
              <XIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>Close</TooltipContent>
          </Tooltip>
        </div>
      </div>

      <PdfArtifactViewerBody
        artifact={activeArtifact}
        zoomMode={zoomMode}
        onFitScaleChange={setFitScale}
        onMetaChange={handleMetaChange}
      />
    </div>
  )
}
