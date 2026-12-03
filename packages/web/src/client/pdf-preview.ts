import type { PDFDocumentProxy } from "pdfjs-dist"

export type PdfThumbnailInfo = {
  readonly dataUrl: string
  readonly pageCount: number
  readonly width: number
  readonly height: number
}

const MAX_THUMBNAIL_CACHE = 80
const thumbnailCache = new Map<string, PdfThumbnailInfo>()
const inFlightThumbnails = new Map<string, Promise<PdfThumbnailInfo | null>>()

type PdfJsModule = typeof import("pdfjs-dist")
let pdfJsPromise: Promise<PdfJsModule> | null = null

const canRenderPdfInBrowser = (): boolean =>
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  typeof HTMLCanvasElement !== "undefined"

const loadPdfJs = async (): Promise<PdfJsModule> => {
  if (pdfJsPromise === null) {
    pdfJsPromise = Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ])
      .then(([pdfjs, worker]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default
        return pdfjs
      })
      .catch((error: unknown) => {
        pdfJsPromise = null
        throw error
      })
  }
  return await pdfJsPromise
}

const rememberThumbnail = (key: string, info: PdfThumbnailInfo) => {
  if (thumbnailCache.has(key)) thumbnailCache.delete(key)
  thumbnailCache.set(key, info)
  if (thumbnailCache.size > MAX_THUMBNAIL_CACHE) {
    const oldest = thumbnailCache.keys().next().value
    if (oldest !== undefined) thumbnailCache.delete(oldest)
  }
}

export const isPdfAttachment = (mediaType: string, name?: string): boolean =>
  mediaType.trim().toLowerCase() === "application/pdf" ||
  (name !== undefined && /\.pdf$/i.test(name.trim()))

export const retainedPdfThumbnailCacheKey = (
  sessionId: string,
  contentId: string,
  referenceId: string,
): string => `pdf:${sessionId}:${contentId}:${referenceId}`

export const getCachedPdfThumbnail = (cacheKey: string): PdfThumbnailInfo | null =>
  thumbnailCache.get(cacheKey) ?? null

export type LoadedPdfDocument = {
  readonly doc: PDFDocumentProxy
  readonly destroy: () => Promise<void>
}

export const loadPdfDocument = async (source: Blob | Uint8Array): Promise<LoadedPdfDocument> => {
  const pdfjs = await loadPdfJs()
  const bytes = source instanceof Uint8Array ? source.slice() : new Uint8Array(await source.arrayBuffer())
  const task = pdfjs.getDocument({ data: bytes })
  const doc = await task.promise
  return { doc, destroy: () => task.destroy() }
}

/**
 * Renders page 1 of a PDF to a crisp bounded thumbnail data URL and reports page count.
 * Returns `null` cleanly outside real canvas-capable browsers (e.g. SSR or happy-dom tests).
 */
export const renderPdfThumbnail = async (
  source: Blob | Uint8Array,
  cacheKey?: string,
): Promise<PdfThumbnailInfo | null> => {
  if (cacheKey !== undefined) {
    const cached = thumbnailCache.get(cacheKey)
    if (cached !== undefined) return cached
    const existing = inFlightThumbnails.get(cacheKey)
    if (existing !== undefined) return await existing
  }
  if (!canRenderPdfInBrowser()) return null

  const run = async (): Promise<PdfThumbnailInfo | null> => {
    let loaded: LoadedPdfDocument | null = null
    try {
      loaded = await loadPdfDocument(source)
      const page = await loaded.doc.getPage(1)
      const baseViewport = page.getViewport({ scale: 1 })
      const maxDim = 400
      const scale = Math.min(maxDim / Math.max(baseViewport.width, 1), maxDim / Math.max(baseViewport.height, 1), 2)
      const viewport = page.getViewport({ scale })
      const canvas = document.createElement("canvas")
      const ctx = canvas.getContext("2d")
      if (ctx === null) return null
      canvas.width = Math.max(1, Math.round(viewport.width))
      canvas.height = Math.max(1, Math.round(viewport.height))
      ctx.fillStyle = "#ffffff"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      await page.render({ canvas, viewport }).promise
      const dataUrl = canvas.toDataURL("image/webp", 0.86) || canvas.toDataURL("image/png")
      const info: PdfThumbnailInfo = {
        dataUrl,
        pageCount: loaded.doc.numPages,
        width: canvas.width,
        height: canvas.height,
      }
      if (cacheKey !== undefined) rememberThumbnail(cacheKey, info)
      return info
    } catch {
      return null
    } finally {
      if (loaded !== null) {
        try {
          await loaded.destroy()
        } catch {}
      }
      if (cacheKey !== undefined) inFlightThumbnails.delete(cacheKey)
    }
  }

  const promise = run()
  if (cacheKey !== undefined) inFlightThumbnails.set(cacheKey, promise)
  return await promise
}
