import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFWorker } from "pdfjs-dist"

/** Standard PDF points (72 DPI) to CSS pixels (96 DPI) conversion factor. */
export const PDF_CSS_UNITS = 96 / 72

/** Caps each rasterized PDF page backing store (~16 MB RGBA) so fullscreen zoom stays smooth. */
export const MAX_PDF_CANVAS_PIXELS = 4_000_000

export type PdfPageSize = {
  readonly width: number
  readonly height: number
}

export type PdfThumbnailInfo = {
  readonly dataUrl: string
  readonly pageCount: number
  readonly width: number
  readonly height: number
}

const MAX_THUMBNAIL_CACHE = 80
const MAX_CACHED_DOCUMENTS = 4
const thumbnailCache = new Map<string, PdfThumbnailInfo>()
const inFlightThumbnails = new Map<string, Promise<PdfThumbnailInfo | null>>()

type CachedPdfEntry = {
  readonly key: string
  readonly doc: PDFDocumentProxy
  readonly task: PDFDocumentLoadingTask
  readonly destroy: () => Promise<void>
  pageSizes: ReadonlyArray<PdfPageSize> | null
  pageSizesPromise: Promise<ReadonlyArray<PdfPageSize>> | null
  refCount: number
  destroyed: boolean
}

export type RefcountedCacheEntry = {
  refCount: number
  destroyed: boolean
  readonly destroy: () => Promise<void>
}

/**
 * Refcounted entry-level LRU cache supporting multiple key aliases per entry.
 * Newly opened entries claim the caller's reference before eviction runs so concurrent
 * opens above `maxEntries` never destroy an entry before return, and touching refreshes
 * entry LRU position regardless of which alias key was used.
 */
export const createRefcountedDocumentCache = <E extends RefcountedCacheEntry>(maxEntries: number) => {
  const byKey = new Map<string, E>()
  const lru = new Set<E>()
  const inFlight = new Map<string, Promise<E>>()

  const touch = (entry: E) => {
    if (!lru.has(entry)) return
    lru.delete(entry)
    lru.add(entry)
  }

  const evictUnused = () => {
    if (lru.size <= maxEntries) return
    for (const entry of Array.from(lru)) {
      if (lru.size <= maxEntries) break
      if (entry.refCount > 0) continue
      for (const [aliasKey, candidate] of byKey) {
        if (candidate === entry) byKey.delete(aliasKey)
      }
      lru.delete(entry)
      entry.destroyed = true
      void entry.destroy().catch(() => {})
    }
  }

  const makeRelease = (entry: E): (() => Promise<void>) => {
    let released = false
    return async () => {
      if (released) return
      released = true
      entry.refCount = Math.max(0, entry.refCount - 1)
      evictUnused()
    }
  }

  const acquireExisting = (key: string): { readonly entry: E; readonly release: () => Promise<void> } | null => {
    const entry = byKey.get(key)
    if (entry === undefined || entry.destroyed) return null
    entry.refCount += 1
    touch(entry)
    return { entry, release: makeRelease(entry) }
  }

  const open = async (
    key: string,
    factory: () => Promise<E>,
  ): Promise<{ readonly entry: E; readonly release: () => Promise<void> }> => {
    const existing = acquireExisting(key)
    if (existing !== null) return existing
    const pending = inFlight.get(key)
    if (pending !== undefined) {
      const entry = await pending
      if (!entry.destroyed) {
        entry.refCount += 1
        touch(entry)
        return { entry, release: makeRelease(entry) }
      }
    }
    const promise = factory()
      .then((entry) => {
        entry.refCount += 1
        byKey.set(key, entry)
        lru.add(entry)
        touch(entry)
        evictUnused()
        return entry
      })
      .finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key)
      })
    inFlight.set(key, promise)
    const entry = await promise
    return { entry, release: makeRelease(entry) }
  }

  const alias = (fromKey: string, toKey: string): void => {
    if (fromKey === toKey || byKey.has(toKey)) return
    const entry = byKey.get(fromKey)
    if (entry === undefined || entry.destroyed) return
    byKey.set(toKey, entry)
    touch(entry)
    evictUnused()
  }

  const peek = (key: string): E | undefined => {
    const entry = byKey.get(key)
    return entry === undefined || entry.destroyed ? undefined : entry
  }

  return {
    open,
    acquireExisting,
    alias,
    peek,
    size: () => lru.size,
  }
}

const documentCache = createRefcountedDocumentCache<CachedPdfEntry>(MAX_CACHED_DOCUMENTS)
const blobKeyMap = new WeakMap<Blob, string>()
let nextBlobKeySeq = 0

type PdfJsModule = typeof import("pdfjs-dist")
let pdfJsPromise: Promise<PdfJsModule> | null = null
let sharedWorker: PDFWorker | null = null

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

/** Keeps one shared PDF.js worker alive so compiled WASM decoders (OpenJPEG, JBIG2, QCMS) stay warm. */
const getSharedWorker = (pdfjs: PdfJsModule): PDFWorker | undefined => {
  if (typeof Worker === "undefined") return undefined
  if (sharedWorker === null || sharedWorker.destroyed) {
    sharedWorker = new pdfjs.PDFWorker()
  }
  return sharedWorker
}

/** Warms PDF.js and its shared worker in the background (e.g. on attach hover or file drag-over). */
export const preloadPdfJs = (): void => {
  if (!canRenderPdfInBrowser()) return
  void loadPdfJs()
    .then((pdfjs) => {
      getSharedWorker(pdfjs)
    })
    .catch(() => {})
}

const rememberThumbnail = (key: string, info: PdfThumbnailInfo) => {
  if (thumbnailCache.has(key)) thumbnailCache.delete(key)
  thumbnailCache.set(key, info)
  if (thumbnailCache.size > MAX_THUMBNAIL_CACHE) {
    const oldest = thumbnailCache.keys().next().value
    if (oldest !== undefined) thumbnailCache.delete(oldest)
  }
}

const resolveBlobCacheKey = (source: Blob | Uint8Array, cacheKey?: string): string | null => {
  if (cacheKey !== undefined && cacheKey !== "") return cacheKey
  if (source instanceof Blob) {
    let existing = blobKeyMap.get(source)
    if (existing === undefined) {
      existing = `blob-pdf:${++nextBlobKeySeq}`
      blobKeyMap.set(source, existing)
    }
    return existing
  }
  return null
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

export const seedPdfThumbnail = (cacheKey: string, info: PdfThumbnailInfo): void => {
  rememberThumbnail(cacheKey, info)
}

/** Shares an already-parsed warm PDF document entry under another cache key (e.g. draft -> retained). */
export const aliasCachedPdfDocument = (fromKey: string, toKey: string): void => {
  documentCache.alias(fromKey, toKey)
}

export const pdfDocumentAssetUrls = (
  origin?: string,
): {
  readonly wasmUrl: string
  readonly cMapUrl: string
  readonly cMapPacked: true
  readonly standardFontDataUrl: string
  readonly iccUrl: string
} => {
  const resolvedOrigin =
    origin ??
    (typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin) ? window.location.origin : "")
  const prefix = resolvedOrigin === "" ? "" : resolvedOrigin.replace(/\/+$/, "")
  return {
    wasmUrl: `${prefix}/pdfjs/wasm/`,
    cMapUrl: `${prefix}/pdfjs/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${prefix}/pdfjs/standard_fonts/`,
    iccUrl: `${prefix}/pdfjs/iccs/`,
  }
}

/** Computes crisp DPR-scaled canvas pixel dimensions bounded by a per-page pixel budget. */
export const computePdfCanvasDimensions = (
  cssWidth: number,
  cssHeight: number,
  dpr: number,
  maxPixels = MAX_PDF_CANVAS_PIXELS,
): { readonly width: number; readonly height: number; readonly pixelScale: number } => {
  const safeW = Math.max(1, cssWidth)
  const safeH = Math.max(1, cssHeight)
  const clampedDpr = Math.max(1, Math.min(dpr || 1, 2))
  const desiredPixels = safeW * clampedDpr * (safeH * clampedDpr)
  const budgetScale = desiredPixels > maxPixels ? Math.sqrt(maxPixels / desiredPixels) : 1
  const pixelScale = clampedDpr * budgetScale
  return {
    width: Math.max(1, Math.round(safeW * pixelScale)),
    height: Math.max(1, Math.round(safeH * pixelScale)),
    pixelScale,
  }
}

export type LoadedPdfDocument = {
  readonly doc: PDFDocumentProxy
  readonly pageSizes: ReadonlyArray<PdfPageSize>
  readonly destroy: () => Promise<void>
}

const readAllPageSizes = async (doc: PDFDocumentProxy): Promise<ReadonlyArray<PdfPageSize>> => {
  const count = doc.numPages
  const sizes = await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const page = await doc.getPage(index + 1)
      const viewport = page.getViewport({ scale: 1 })
      return { width: viewport.width, height: viewport.height }
    }),
  )
  return sizes
}

const ensurePageSizes = async (entry: CachedPdfEntry): Promise<ReadonlyArray<PdfPageSize>> => {
  if (entry.pageSizes !== null) return entry.pageSizes
  if (entry.pageSizesPromise === null) {
    const promise = readAllPageSizes(entry.doc)
      .then((sizes) => {
        entry.pageSizes = sizes
        return sizes
      })
      .finally(() => {
        if (entry.pageSizesPromise === promise) entry.pageSizesPromise = null
      })
    entry.pageSizesPromise = promise
  }
  return await entry.pageSizesPromise
}

const makeUncachedRelease = (entry: CachedPdfEntry): (() => Promise<void>) => {
  let released = false
  return async () => {
    if (released) return
    released = true
    entry.destroyed = true
    await entry.destroy()
  }
}

const openPdfDocument = async (
  source: Blob | Uint8Array,
  cacheKey?: string,
): Promise<{ readonly entry: CachedPdfEntry; readonly release: () => Promise<void> }> => {
  const resolvedKey = resolveBlobCacheKey(source, cacheKey)

  const openFresh = async (): Promise<CachedPdfEntry> => {
    const pdfjs = await loadPdfJs()
    const bytes = source instanceof Uint8Array ? source.slice() : new Uint8Array(await source.arrayBuffer())
    const worker = getSharedWorker(pdfjs)
    const task = pdfjs.getDocument({
      data: bytes,
      ...(worker === undefined ? {} : { worker }),
      ...pdfDocumentAssetUrls(),
    })
    const doc = await task.promise
    return {
      key: resolvedKey ?? "",
      doc,
      task,
      destroy: () => task.destroy(),
      pageSizes: null,
      pageSizesPromise: null,
      refCount: 0,
      destroyed: false,
    }
  }

  if (resolvedKey === null) {
    const entry = await openFresh()
    return { entry, release: makeUncachedRelease(entry) }
  }

  return await documentCache.open(resolvedKey, openFresh)
}

/**
 * Synchronously peeks a warm cached PDF document handle (incrementing its refcount) so
 * reopening or expanding a PDF paints on Frame 0 without showing a loading spinner.
 */
export const acquireCachedPdfDocument = (cacheKey: string): LoadedPdfDocument | null => {
  const existing = documentCache.peek(cacheKey)
  if (existing === undefined || existing.pageSizes === null) return null
  const acquired = documentCache.acquireExisting(cacheKey)
  if (acquired === null || acquired.entry.pageSizes === null) {
    if (acquired !== null) void acquired.release()
    return null
  }
  return {
    doc: acquired.entry.doc,
    pageSizes: acquired.entry.pageSizes,
    destroy: acquired.release,
  }
}

/**
 * Loads a PDF document using the shared warm worker and a refcounted LRU cache, pre-measuring
 * every page's natural size so mixed-width spreads fit cleanly without horizontal overflow.
 */
export const loadPdfDocument = async (
  source: Blob | Uint8Array,
  cacheKey?: string,
): Promise<LoadedPdfDocument> => {
  const { entry, release } = await openPdfDocument(source, cacheKey)
  try {
    const pageSizes = await ensurePageSizes(entry)
    return {
      doc: entry.doc,
      pageSizes,
      destroy: release,
    }
  } catch (error) {
    await release().catch(() => {})
    throw error
  }
}

/**
 * Renders page 1 of a PDF to a crisp bounded thumbnail data URL and reports page count.
 * Renders page 1 immediately without waiting on pages 2..N, then warms remaining page sizes
 * in the background so opening the artifact side-by-side is instant.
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
    let opened: { readonly entry: CachedPdfEntry; readonly release: () => Promise<void> } | null = null
    try {
      opened = await openPdfDocument(source, cacheKey)
      const { entry } = opened
      const page = await entry.doc.getPage(1)
      const baseViewport = page.getViewport({ scale: 1 })
      const maxDim = 256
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
      const dataUrl = canvas.toDataURL("image/webp", 0.84) || canvas.toDataURL("image/png")
      const info: PdfThumbnailInfo = {
        dataUrl,
        pageCount: entry.doc.numPages,
        width: canvas.width,
        height: canvas.height,
      }
      if (cacheKey !== undefined) rememberThumbnail(cacheKey, info)
      // Warm remaining page sizes after page 1 paints so opening the full viewer hits Frame 0.
      if (entry.key !== "" && !entry.destroyed && entry.pageSizes === null) {
        if (entry.doc.numPages === 1) {
          entry.pageSizes = [{ width: baseViewport.width, height: baseViewport.height }]
        } else {
          const held = documentCache.acquireExisting(entry.key)
          if (held !== null) {
            setTimeout(() => {
              if (!held.entry.destroyed && held.entry.pageSizes === null) {
                void ensurePageSizes(held.entry)
                  .catch(() => {})
                  .finally(() => {
                    void held.release()
                  })
              } else {
                void held.release()
              }
            }, 0)
          }
        }
      }
      return info
    } catch {
      return null
    } finally {
      if (opened !== null) {
        try {
          await opened.release()
        } catch {}
      }
      if (cacheKey !== undefined) inFlightThumbnails.delete(cacheKey)
    }
  }

  const promise = run()
  if (cacheKey !== undefined) inFlightThumbnails.set(cacheKey, promise)
  return await promise
}
