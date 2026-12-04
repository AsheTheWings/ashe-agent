import type { Database } from "bun:sqlite"
import type { RepresentationRef } from "@ashe-agent/protocol"
import type { Item } from "../sessions/conversation.ts"
import { convertDocument, documentFormat } from "../tools/file/documents.ts"
import { boundedPreview } from "./retention.ts"
import { context as otelContext } from "@opentelemetry/api"
import { endSpan, startSpan, withSpan, type ErrorClass } from "../telemetry/signals.ts"
import { defaultImagePolicy, type ConversionPort, type ImagePolicy, type PdfGeometry } from "./conversion.ts"

export interface ModelCapabilities {
  readonly text: boolean
  readonly image: boolean
  readonly pdf: boolean
}

export type ProjectedPart =
  | {
      readonly type: "text"
      readonly text: string
      readonly representation?: RepresentationRef
      readonly metadata?: Readonly<Record<string, unknown>>
    }
  | {
      readonly type: "image"
      readonly mimeType: string
      readonly data: string
      readonly representation: RepresentationRef
      readonly metadata?: Readonly<Record<string, unknown>>
    }
  | {
      readonly type: "pdf"
      readonly mimeType: "application/pdf"
      readonly filename: string
      readonly data: string
      readonly representation: RepresentationRef
      readonly metadata?: Readonly<Record<string, unknown>>
    }

/** One attachment's factual projection status for a developer brief. */
export interface AttachmentBriefEntry {
  readonly attachmentId: string
  readonly name: string
  readonly mediaType: string
  readonly summary: string
  readonly sourcePath?: string
}

export interface ProjectedAttachment {
  readonly parts: ReadonlyArray<ProjectedPart>
  readonly contributions: ReadonlyArray<{
    readonly representation: RepresentationRef
    readonly transformation: string
    readonly reason?: string
  }>
  readonly brief: ReadonlyArray<AttachmentBriefEntry>
}

export class AttachmentProjectionError extends Error {
  constructor(
    readonly kind: "unsupported" | "conversion" | "missing",
    message: string,
  ) {
    super(message)
  }
}

interface AttachmentRow {
  readonly id: string
  readonly content_sha256: string
  readonly format: string
  readonly mime_type: string
  readonly size: number
  readonly name: string
}

export const safePdfName = (name: string) => {
  const base = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "")
  return base.toLowerCase().endsWith(".pdf") && base.length > 4 ? base : "attachment.pdf"
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

const looksPdf = (bytes: Uint8Array) => {
  const prefix = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 1_024)))
  return prefix.includes("%PDF-")
}

const reference = (contentId: string, mediaType: string, transformation: string | null, representationId = contentId): RepresentationRef => ({
  representationId,
  contentId,
  mediaType,
  digest: contentId,
  transformation,
})

const pageCountText = (total: number) => `${total} ${total === 1 ? "page" : "pages"}`

/** Formats a factual, non-imperative note for reading additional PDF pages on demand. */
export const formatPdfAccessNote = (
  firstPage: number,
  lastPage: number,
  total: number,
  pagesPerWindow: number,
  accessHandle: string | null,
): string => {
  if (firstPage === 1 && lastPage === total) return ""
  const access = accessHandle === null
    ? ""
    : ` Additional pages are available via file_read(${accessHandle}, pageOffset=..., pageLimit=...) (at most ${pagesPerWindow} pages per call).`
  if (firstPage === 1) {
    return ` Pages ${lastPage + 1}-${total} are not loaded.${access}`
  }
  return ` Other pages of this ${total}-page PDF are not loaded.${access}`
}

export interface PdfWindowLoadOptions {
  readonly load: () => Promise<Uint8Array>
  readonly shown: string
  readonly filename: string
  readonly capabilities: { readonly image: boolean; readonly pdf: boolean }
  readonly conversion: ConversionPort | null | undefined
  readonly pageOffset?: number
  readonly pageLimit?: number
  readonly pagesPerWindow: number
  readonly geometry: PdfGeometry
  readonly imagePolicy?: ImagePolicy
  readonly signal: AbortSignal
  readonly accessHandle: string | null
  readonly mediaBytesLeft?: number
  readonly maxTotalMediaBytes?: number
  readonly pageOrigin?: { readonly firstPage: number; readonly total: number }
  readonly extraMetadata?: Readonly<Record<string, unknown>>
}

export type PdfWindowLoadResult =
  | {
      readonly ok: true
      readonly parts: ReadonlyArray<ProjectedPart>
      readonly total: number
      readonly firstPage: number
      readonly lastPage: number
    }
  | {
      readonly ok: false
      readonly kind: "unsupported" | "unavailable" | "invalid" | "media_limit" | "failed"
      readonly reason: string
    }

/**
 * Loads one bounded PDF page window for a model's capabilities:
 * - text-only models do not accept PDFs;
 * - native-PDF models receive a PDF sliced to at most `pagesPerWindow` pages;
 * - vision-only models receive bounded page images only (compact PNG or WebP, no extracted PDF text).
 */
export const loadPdfWindow = async (options: PdfWindowLoadOptions): Promise<PdfWindowLoadResult> => {
  if (!options.capabilities.pdf && !options.capabilities.image) {
    return { ok: false, kind: "unsupported", reason: "the model does not accept PDF input" }
  }
  if (options.conversion === null || options.conversion === undefined) {
    return { ok: false, kind: "unavailable", reason: "local PDF conversion is unavailable" }
  }
  const offset = options.pageOffset ?? 1
  if (!Number.isInteger(offset) || offset < 1) {
    return { ok: false, kind: "invalid", reason: "pageOffset must be an integer of at least 1" }
  }
  if (options.pageLimit !== undefined && (!Number.isInteger(options.pageLimit) || options.pageLimit < 1)) {
    return { ok: false, kind: "invalid", reason: "pageLimit must be an integer of at least 1" }
  }
  const limit = Math.min(options.pageLimit ?? options.pagesPerWindow, options.pagesPerWindow)
  const mode = options.capabilities.pdf ? "pdf" : "images"
  try {
    const converted = await options.conversion.convert({
      load: options.load,
      mode,
      window: { offset, limit },
      ...(mode === "images" ? { geometry: options.geometry, ...(options.imagePolicy === undefined ? {} : { imagePolicy: options.imagePolicy }) } : {}),
      signal: options.signal,
    })
    const originOffset = (options.pageOrigin?.firstPage ?? 1) - 1
    const firstPage = originOffset + converted.firstPage
    const lastPage = originOffset + converted.lastPage
    const total = options.pageOrigin?.total ?? converted.total
    const accessNote = formatPdfAccessNote(firstPage, lastPage, total, options.pagesPerWindow, options.accessHandle)
    const windowMetadata = {
      ...(options.extraMetadata ?? {}),
      renderer: "pdfium-wasm",
      rendererVersion: "3.0.0",
      windowOffset: offset,
      windowLimit: limit,
      firstPage,
      lastPage,
      total,
    }
    if (mode === "pdf") {
      const pdfBytes = converted.pdf
      if (pdfBytes === undefined) {
        return { ok: false, kind: "failed", reason: "PDF conversion returned no PDF payload" }
      }
      const mediaBytes = Math.ceil(pdfBytes.byteLength / 3) * 4
      if (mediaBytes > (options.mediaBytesLeft ?? Number.POSITIVE_INFINITY)) {
        return {
          ok: false,
          kind: "media_limit",
          reason: `it would exceed the ${options.maxTotalMediaBytes ?? options.mediaBytesLeft} base64-byte media limit of this result`,
        }
      }
      const pdfDigest = sha256(pdfBytes)
      const sliced = firstPage !== 1 || lastPage !== total
      const transformation = sliced ? "pdf-window" : "file-native-pdf"
      const representationId = sliced
        ? `pdf-window:${firstPage}-${lastPage}:${pdfDigest}`
        : `file-native-pdf:${pdfDigest}`
      const heading = `${options.shown}: PDF pages ${firstPage}-${lastPage} of ${total} loaded as a PDF.${accessNote}`
      return {
        ok: true,
        total,
        firstPage,
        lastPage,
        parts: [
          { type: "text", text: heading },
          {
            type: "pdf",
            mimeType: "application/pdf",
            filename: options.filename,
            data: Buffer.from(pdfBytes).toString("base64"),
            representation: reference(pdfDigest, "application/pdf", transformation, representationId),
            metadata: { ...windowMetadata, sliced },
          },
        ],
      }
    }
    let mediaBytes = 0
    const imageParts: Array<ProjectedPart> = []
    for (const page of converted.pages) {
      mediaBytes += Math.ceil(page.bytes.byteLength / 3) * 4
      if (mediaBytes > (options.mediaBytesLeft ?? Number.POSITIVE_INFINITY)) {
        return {
          ok: false,
          kind: "media_limit",
          reason: `its rendered pages would exceed the ${options.maxTotalMediaBytes ?? options.mediaBytesLeft} base64-byte media limit of this result`,
        }
      }
      const pageNumber = originOffset + page.page
      const pageId = sha256(page.bytes)
      imageParts.push({
        type: "image",
        mimeType: page.mediaType,
        data: Buffer.from(page.bytes).toString("base64"),
        representation: reference(pageId, page.mediaType, "pdf-page-image", `pdf-page-image:${pageNumber}:${pageId}`),
        metadata: {
          ...windowMetadata,
          page: pageNumber,
          width: page.width,
          height: page.height,
          dpi: options.geometry.dpi,
          maxLongEdge: options.geometry.maxLongEdge,
          maxPixelsPerPage: options.geometry.maxPixelsPerPage,
        },
      })
    }
    const heading = `${options.shown}: PDF pages ${firstPage}-${lastPage} of ${total} loaded as page images.${accessNote}`
    return {
      ok: true,
      total,
      firstPage,
      lastPage,
      parts: [{ type: "text", text: heading }, ...imageParts],
    }
  } catch (error) {
    return { ok: false, kind: "failed", reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Prepares retained attachment bytes for one model's explicit capabilities.
 * Derived PDF page windows and page images are immutable representations of
 * the shared original. Current input fails closed; earlier media is reported
 * through the projection's attachment brief.
 */
export class AttachmentMedia {
  private readonly imagePolicy: ImagePolicy
  private readonly toolImageCache = new Map<
    string,
    {
      readonly bytes: Uint8Array
      readonly mediaType: string
      readonly representation: RepresentationRef
      readonly metadata: Readonly<Record<string, unknown>>
    }
  >()

  constructor(
    private readonly db: Database,
    private readonly conversion: ConversionPort | null,
    private readonly options: {
      readonly dpi: number
      readonly maxLongEdge: number
      readonly maxPixelsPerPage: number
      readonly pagesPerWindow: number
      readonly previewLines: number
      readonly previewBytes: number
      readonly imagePolicy?: ImagePolicy
      readonly now: () => number
    },
  ) {
    this.imagePolicy = options.imagePolicy ?? defaultImagePolicy()
  }

  /** Configured default model-facing image policy. */
  defaultImagePolicy(): ImagePolicy {
    return this.imagePolicy
  }

  private attachment(id: string): AttachmentRow {
    const row = this.db.query<AttachmentRow, [string]>(
      `SELECT a.id, a.content_sha256, a.format, a.mime_type, a.size, u.name
        FROM attachments a JOIN uploads u ON u.attachment_id = a.id
        WHERE a.id = ? ORDER BY u.created_at LIMIT 1`,
    ).get(id)
    if (row === null) throw new AttachmentProjectionError("missing", `attachment ${id} is unavailable`)
    return row
  }

  private content(contentId: string): Uint8Array {
    const row = this.db.query<{ data: Uint8Array }, [string]>("SELECT data FROM contents WHERE sha256 = ?").get(contentId)
    if (row === null) throw new AttachmentProjectionError("missing", `retained content ${contentId} is unavailable`)
    return new Uint8Array(row.data)
  }

  private prefix(contentId: string): Uint8Array {
    const row = this.db.query<{ prefix: Uint8Array }, [string]>(
      "SELECT substr(data, 1, 1024) AS prefix FROM contents WHERE sha256 = ?",
    ).get(contentId)
    if (row === null) throw new AttachmentProjectionError("missing", `retained content ${contentId} is unavailable`)
    return new Uint8Array(row.prefix)
  }

  /** Metadata of a retained attachment, without loading its original. */
  info(attachmentId: string) {
    const row = this.attachment(attachmentId)
    return { name: row.name, mediaType: row.mime_type, format: row.format }
  }

  /** The retained original of an attachment. */
  original(attachmentId: string) {
    const row = this.attachment(attachmentId)
    return { name: row.name, mediaType: row.mime_type, format: row.format, bytes: this.content(row.content_sha256) }
  }

  private put(attachmentId: string, bytes: Uint8Array, mediaType: string, transformation: string, metadata: Record<string, unknown>) {
    const digest = sha256(bytes)
    const representationId = transformation === "pdf-page-image"
      ? `${transformation}:${String(metadata.page ?? 1)}:${digest}`
      : transformation === "pdf-window"
        ? `${transformation}:${String(metadata.firstPage ?? 1)}-${String(metadata.lastPage ?? 1)}:${digest}`
        : transformation === "pdf-page-image-bounded"
          ? `${transformation}:page-${String(metadata.page ?? 1)}:${String(metadata.maxLongEdge ?? 0)}x${String(metadata.maxPixels ?? 0)}:${String(metadata.maxBytes ?? 0)}:${digest}`
          : transformation === "image-bounded"
            ? `${transformation}:${String(metadata.maxLongEdge ?? 0)}x${String(metadata.maxPixels ?? 0)}:${String(metadata.maxBytes ?? 0)}:${digest}`
            : `${transformation}:${digest}`
    const recorded = transformation === "pdf-page-image" || transformation === "pdf-window"
      ? { ...metadata, digest, renderer: "pdfium-wasm", rendererVersion: "3.0.0" }
      : { ...metadata, digest }
    this.db.query("INSERT INTO contents (sha256, data, format) VALUES (?, ?, ?) ON CONFLICT (sha256) DO NOTHING")
      .run(digest, bytes, mediaType)
    this.db.query(
      `INSERT INTO attachment_representations
        (attachment_id, representation_id, content_sha256, media_type, transformation, metadata, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (attachment_id, representation_id) DO NOTHING`,
    ).run(attachmentId, representationId, digest, mediaType, transformation, JSON.stringify(recorded), this.options.now())
    return reference(digest, mediaType, transformation, representationId)
  }

  private representations(attachmentId: string) {
    return this.db.query<{
      representation_id: string
      content_sha256: string
      media_type: string
      transformation: string
      metadata: string
    }, [string]>(
      `SELECT representation_id, content_sha256, media_type, transformation, metadata
        FROM attachment_representations WHERE attachment_id = ? ORDER BY created_at, representation_id`,
    ).all(attachmentId).map((row) => ({ ...row, metadata: JSON.parse(row.metadata) as Record<string, unknown> }))
  }

  private cachedBoundedImage(attachmentId: string, policy: ImagePolicy) {
    return this.representations(attachmentId).find((row) => {
      if (row.transformation !== "image-bounded") return false
      if (
        Number(row.metadata.maxLongEdge) === policy.maxLongEdge &&
        Number(row.metadata.maxPixels) === policy.maxPixels &&
        Number(row.metadata.maxBytes) === policy.maxBytes
      ) {
        return true
      }
      if (row.metadata.unchanged === true) {
        const width = Number(row.metadata.width)
        const height = Number(row.metadata.height)
        const byteLength = Number(row.metadata.byteLength)
        return (
          Number.isFinite(width) &&
          Number.isFinite(height) &&
          Number.isFinite(byteLength) &&
          width <= policy.maxLongEdge &&
          height <= policy.maxLongEdge &&
          width * height <= policy.maxPixels &&
          byteLength <= policy.maxBytes
        )
      }
      return false
    })
  }

  private rememberToolImage(
    key: string,
    entry: {
      readonly bytes: Uint8Array
      readonly mediaType: string
      readonly representation: RepresentationRef
      readonly metadata: Readonly<Record<string, unknown>>
    },
  ) {
    if (this.toolImageCache.has(key)) this.toolImageCache.delete(key)
    this.toolImageCache.set(key, entry)
    if (this.toolImageCache.size > 64) {
      const oldest = this.toolImageCache.keys().next().value
      if (oldest !== undefined) this.toolImageCache.delete(oldest)
    }
  }

  private cachedBoundedPdfPage(attachmentId: string, pageNumber: number, policy: ImagePolicy) {
    return this.representations(attachmentId).find((row) =>
      row.transformation === "pdf-page-image-bounded" &&
      Number(row.metadata.page) === pageNumber &&
      Number(row.metadata.maxLongEdge) === policy.maxLongEdge &&
      Number(row.metadata.maxPixels) === policy.maxPixels &&
      Number(row.metadata.maxBytes) === policy.maxBytes)
  }

  private cachedPdfWindow(attachmentId: string) {
    return this.representations(attachmentId).find((row) =>
      row.transformation === "pdf-window" &&
      Number(row.metadata.firstPage) === 1 &&
      typeof row.metadata.total === "number" &&
      Number(row.metadata.lastPage) === Math.min(row.metadata.total, this.options.pagesPerWindow))
  }

  private cachedPdfPageImages(attachmentId: string) {
    const rows = this.representations(attachmentId)
      .filter((row) => row.transformation === "pdf-page-image")
      .sort((a, b) => Number(a.metadata.page) - Number(b.metadata.page))
    if (rows.length === 0) return []
    const total = Number(rows[0]!.metadata.total)
    if (!Number.isInteger(total) || total < 1) return []
    const expectedLast = Math.min(total, this.options.pagesPerWindow)
    const byPage = new Map<number, (typeof rows)[number]>()
    for (const row of rows) {
      const page = Number(row.metadata.page)
      if (Number.isInteger(page) && page >= 1 && page <= expectedLast && !byPage.has(page)) {
        byPage.set(page, row)
      }
    }
    if (byPage.size < expectedLast) return []
    const result: Array<(typeof rows)[number]> = []
    for (let page = 1; page <= expectedLast; page += 1) {
      const row = byPage.get(page)
      if (row === undefined) return []
      result.push(row)
    }
    return result
  }

  async project(
    item: Extract<Item, { kind: "user" }>,
    capabilities: ModelCapabilities,
    current: boolean,
    signal: AbortSignal,
    imagePolicyOverride?: ImagePolicy,
  ): Promise<ProjectedAttachment> {
    const span = startSpan("ashe_agent.media_projection", {})
    try {
      const result = await otelContext.with(withSpan(span), () =>
        this.projectInternal(item, capabilities, current, signal, imagePolicyOverride ?? this.imagePolicy),
      )
      const routes = new Set(result.contributions.map((entry) => entry.transformation))
      const route = routes.has("attachment-native-pdf") || routes.has("pdf-window")
        ? "native-pdf"
        : routes.has("pdf-page-image") || routes.has("pdf-page-image-bounded")
          ? "pdf-pages"
          : routes.has("document-markdown")
            ? "document"
            : routes.has("attachment-placeholder")
              ? "placeholder"
              : (routes.has("attachment-original") || routes.has("image-bounded")) && result.parts.some((part) => part.type === "image")
                ? "image"
                : "text"
      endSpan(span, { "ashe_agent.media.route": route, "ashe_agent.content.outcome": "success" })
      return result
    } catch (error) {
      const failure: ErrorClass = error instanceof AttachmentProjectionError
        ? error.kind === "unsupported"
          ? "attachment_unsupported"
          : error.kind === "conversion"
            ? "conversion_failed"
            : "not_found"
        : "internal"
      endSpan(span, { "ashe_agent.content.outcome": "failed" }, failure)
      throw error
    }
  }

  /** Projects a retained tool-result image into a bounded model-facing representation. */
  async projectImage(
    source: {
      readonly path: string
      readonly mimeType: string
      readonly data: string
      readonly representation?: RepresentationRef
      readonly metadata?: Readonly<Record<string, unknown>>
    },
    capabilities: ModelCapabilities,
    signal: AbortSignal,
    policyOverride?: ImagePolicy,
  ): Promise<ProjectedPart> {
    if (!capabilities.image) {
      const text = `[Image ${source.path} is retained but unavailable: the model does not accept image input.]`
      const digest = sha256(Buffer.from(text))
      return {
        type: "text",
        text,
        representation: reference(digest, "text/plain", "image-unavailable", `image-unavailable:${digest}`),
        metadata: { ...(source.metadata ?? {}), path: source.path },
      }
    }
    const policy = policyOverride ?? this.imagePolicy
    const rawBytes = new Uint8Array(Buffer.from(source.data, "base64"))
    const sourceDigest = source.representation?.digest ?? sha256(rawBytes)
    if (this.conversion === null) {
      if (rawBytes.byteLength > policy.maxBytes) {
        const text = `[Image ${source.path} is retained but unavailable: image conversion is unavailable.]`
        const digest = sha256(Buffer.from(text))
        return {
          type: "text",
          text,
          representation: reference(digest, "text/plain", "image-unavailable", `image-unavailable:${digest}`),
          metadata: { ...(source.metadata ?? {}), path: source.path },
        }
      }
      const rep = source.representation ?? reference(sourceDigest, source.mimeType, null)
      return {
        type: "image",
        mimeType: source.mimeType,
        data: source.data,
        representation: rep,
        ...(source.metadata === undefined ? {} : { metadata: source.metadata }),
      }
    }
    const cacheKey = `${sourceDigest}:${policy.maxLongEdge}:${policy.maxPixels}:${policy.maxBytes}`
    const cached = this.toolImageCache.get(cacheKey)
    if (cached !== undefined) {
      return {
        type: "image",
        mimeType: cached.mediaType,
        data: Buffer.from(cached.bytes).toString("base64"),
        representation: cached.representation,
        metadata: cached.metadata,
      }
    }
    let optimized
    try {
      optimized = await this.conversion.optimizeImage({
        load: async () => rawBytes,
        mediaType: source.mimeType,
        policy,
        signal,
      })
    } catch (error) {
      const text = `[Image ${source.path} is retained but unavailable: ${error instanceof Error ? error.message : String(error)}.]`
      const digest = sha256(Buffer.from(text))
      return {
        type: "text",
        text,
        representation: reference(digest, "text/plain", "image-unavailable", `image-unavailable:${digest}`),
        metadata: { ...(source.metadata ?? {}), path: source.path },
      }
    }
    const outDigest = optimized.transformed ? sha256(optimized.bytes) : sourceDigest
    const transformation = optimized.transformed ? "image-bounded" : (source.representation?.transformation ?? "image-original")
    const representation = optimized.transformed
      ? reference(outDigest, optimized.mediaType, "image-bounded", `image-bounded:${outDigest}`)
      : (source.representation ?? reference(outDigest, optimized.mediaType, transformation))
    const metadata: Record<string, unknown> = {
      ...(source.metadata ?? {}),
      path: source.path,
      width: optimized.width,
      height: optimized.height,
      originalWidth: optimized.originalWidth,
      originalHeight: optimized.originalHeight,
      maxLongEdge: policy.maxLongEdge,
      maxPixels: policy.maxPixels,
      maxBytes: policy.maxBytes,
      ...(optimized.quality === null ? {} : { quality: optimized.quality }),
      renderer: "bun-image",
      unchanged: !optimized.transformed,
    }
    if (optimized.transformed) {
      this.db.query("INSERT INTO contents (sha256, data, format) VALUES (?, ?, ?) ON CONFLICT (sha256) DO NOTHING")
        .run(outDigest, optimized.bytes, optimized.mediaType)
    }
    this.rememberToolImage(cacheKey, {
      bytes: optimized.bytes,
      mediaType: optimized.mediaType,
      representation,
      metadata,
    })
    return {
      type: "image",
      mimeType: optimized.mediaType,
      data: Buffer.from(optimized.bytes).toString("base64"),
      representation,
      metadata,
    }
  }

  /** Projects a retained PDF tool result for a later model's capabilities. */
  async projectPdf(
    source: {
      readonly filename: string
      readonly data: string
      readonly path?: string
      readonly attachmentId?: string
      readonly pageOffset?: number
      readonly pageLimit?: number
      readonly representation?: RepresentationRef
      readonly metadata?: Readonly<Record<string, unknown>>
    },
    capabilities: ModelCapabilities,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<ProjectedPart>> {
    const bytes = new Uint8Array(Buffer.from(source.data, "base64"))
    const contentId = sha256(bytes)
    const original = source.representation ?? reference(contentId, "application/pdf", "attachment-native-pdf")
    if (!capabilities.pdf && !capabilities.image) {
      const text = `[PDF ${source.filename} is retained but unavailable: the model does not accept PDF input.]`
      const digest = sha256(Buffer.from(text))
      return [{
        type: "text",
        text,
        representation: reference(digest, "text/plain", "pdf-unavailable", `pdf-unavailable:${digest}`),
        metadata: { filename: source.filename },
      }]
    }
    const alreadyWindowed =
      typeof source.metadata?.firstPage === "number" &&
      typeof source.metadata?.lastPage === "number" &&
      typeof source.metadata?.total === "number" &&
      source.metadata.lastPage - source.metadata.firstPage + 1 <= this.options.pagesPerWindow
    if (capabilities.pdf && alreadyWindowed && source.pageOffset === undefined && source.pageLimit === undefined) {
      return [{
        type: "pdf",
        mimeType: "application/pdf",
        filename: safePdfName(source.filename),
        data: source.data,
        representation: original,
        metadata: source.metadata,
      }]
    }
    const accessHandle = source.attachmentId !== undefined
      ? `attachmentId="${source.attachmentId}"`
      : source.path === undefined
        ? null
        : `path="${source.path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    const pageOrigin =
      source.pageOffset === undefined &&
      source.pageLimit === undefined &&
      typeof source.metadata?.firstPage === "number" &&
      typeof source.metadata?.total === "number"
        ? { firstPage: source.metadata.firstPage, total: source.metadata.total }
        : undefined
    const maxMediaBytes = 8 * 1024 * 1024
    const loaded = await loadPdfWindow({
      load: async () => bytes,
      shown: source.filename,
      filename: safePdfName(source.filename),
      capabilities,
      conversion: this.conversion,
      ...(source.pageOffset === undefined ? {} : { pageOffset: source.pageOffset }),
      ...(source.pageLimit === undefined ? {} : { pageLimit: source.pageLimit }),
      pagesPerWindow: this.options.pagesPerWindow,
      geometry: {
        dpi: this.options.dpi,
        maxLongEdge: this.options.maxLongEdge,
        maxPixelsPerPage: this.options.maxPixelsPerPage,
      },
      imagePolicy: this.imagePolicy,
      signal,
      accessHandle,
      mediaBytesLeft: maxMediaBytes,
      maxTotalMediaBytes: maxMediaBytes,
      ...(pageOrigin === undefined ? {} : { pageOrigin }),
      ...(source.attachmentId === undefined ? {} : { extraMetadata: { attachmentId: source.attachmentId } }),
    })
    if (!loaded.ok) {
      const text = `[PDF ${source.filename} is retained but unavailable: ${loaded.reason}.]`
      const digest = sha256(Buffer.from(text))
      return [{
        type: "text",
        text,
        representation: reference(digest, "text/plain", "pdf-unavailable", `pdf-unavailable:${digest}`),
        metadata: { filename: source.filename },
      }]
    }
    return loaded.parts
  }

  private async projectInternal(
    item: Extract<Item, { kind: "user" }>,
    capabilities: ModelCapabilities,
    current: boolean,
    signal: AbortSignal,
    imagePolicy: ImagePolicy,
  ): Promise<ProjectedAttachment> {
    const parts: Array<ProjectedPart> = []
    const contributions: Array<{ representation: RepresentationRef; transformation: string; reason?: string }> = []
    const brief: Array<AttachmentBriefEntry> = []
    for (const ref of item.attachments ?? []) {
      const pushBrief = (entry: Omit<AttachmentBriefEntry, "sourcePath">) => {
        brief.push(ref.sourcePath === undefined ? entry : { ...entry, sourcePath: ref.sourcePath })
      }
      let attachment: AttachmentRow
      try {
        attachment = this.attachment(ref.attachmentId)
      } catch (error) {
        if (!current && error instanceof AttachmentProjectionError && error.kind === "missing") {
          contributions.push({
            representation: {
              representationId: ref.representationId,
              contentId: ref.contentId,
              mediaType: ref.mediaType,
              digest: ref.digest,
              transformation: null,
            },
            transformation: "attachment-placeholder",
            reason: "its retained original is missing",
          })
          pushBrief({
            attachmentId: ref.attachmentId,
            name: ref.name,
            mediaType: ref.mediaType,
            summary: "not loaded; its retained original is missing.",
          })
          continue
        }
        throw error
      }
      const hasContent = this.db.query("SELECT 1 FROM contents WHERE sha256 = ?").get(attachment.content_sha256) !== null
      if (!hasContent) {
        if (current) throw new AttachmentProjectionError("missing", `retained content ${attachment.content_sha256} is unavailable`)
        contributions.push({
          representation: {
            representationId: ref.representationId,
            contentId: ref.contentId,
            mediaType: ref.mediaType,
            digest: ref.digest,
            transformation: null,
          },
          transformation: "attachment-placeholder",
          reason: "its retained original is missing",
        })
        pushBrief({
          attachmentId: ref.attachmentId,
          name: ref.name,
          mediaType: ref.mediaType,
          summary: "not loaded; its retained original is missing.",
        })
        continue
      }
      const load = () => this.content(attachment.content_sha256)
      const original = reference(attachment.content_sha256, attachment.mime_type, null)
      const unsupported = (reason: string) => {
        if (current) throw new AttachmentProjectionError("unsupported", reason)
        contributions.push({ representation: original, transformation: "attachment-placeholder", reason })
        pushBrief({
          attachmentId: attachment.id,
          name: attachment.name,
          mediaType: attachment.mime_type,
          summary: `not loaded; ${reason}.`,
        })
      }
      if (attachment.mime_type.startsWith("image/")) {
        if (!capabilities.image) {
          unsupported("the model does not accept image input")
          continue
        }
        if (this.conversion === null) {
          if (attachment.size > imagePolicy.maxBytes) {
            unsupported("image conversion is unavailable")
            continue
          }
          parts.push({ type: "image", mimeType: attachment.mime_type, data: Buffer.from(load()).toString("base64"), representation: original })
          contributions.push({ representation: original, transformation: "attachment-original" })
          pushBrief({
            attachmentId: attachment.id,
            name: attachment.name,
            mediaType: attachment.mime_type,
            summary: "loaded as an image.",
          })
          continue
        }
        let cached = this.cachedBoundedImage(attachment.id, imagePolicy)
        if (cached === undefined) {
          let optimized
          try {
            optimized = await this.conversion.optimizeImage({
              load: async () => load(),
              mediaType: attachment.mime_type,
              policy: imagePolicy,
              signal,
            })
          } catch (error) {
            if (current) {
              throw new AttachmentProjectionError(
                "conversion",
                `image conversion failed for ${attachment.name}: ${error instanceof Error ? error.message : String(error)}`,
              )
            }
            unsupported("image conversion failed")
            continue
          }
          this.put(attachment.id, optimized.bytes, optimized.mediaType, "image-bounded", {
            width: optimized.width,
            height: optimized.height,
            originalWidth: optimized.originalWidth,
            originalHeight: optimized.originalHeight,
            byteLength: optimized.bytes.byteLength,
            maxLongEdge: imagePolicy.maxLongEdge,
            maxPixels: imagePolicy.maxPixels,
            maxBytes: imagePolicy.maxBytes,
            ...(optimized.quality === null ? {} : { quality: optimized.quality }),
            renderer: "bun-image",
            unchanged: !optimized.transformed,
          })
          cached = this.cachedBoundedImage(attachment.id, imagePolicy)
        }
        if (cached === undefined) {
          unsupported("image conversion failed")
          continue
        }
        const unchanged = cached.metadata.unchanged === true
        const transformation = unchanged ? "attachment-original" : "image-bounded"
        const representation = unchanged
          ? reference(attachment.content_sha256, cached.media_type, null)
          : reference(cached.content_sha256, cached.media_type, "image-bounded", cached.representation_id)
        const bytes = this.content(cached.content_sha256)
        parts.push({
          type: "image",
          mimeType: cached.media_type,
          data: Buffer.from(bytes).toString("base64"),
          representation,
          metadata: cached.metadata,
        })
        contributions.push({ representation, transformation })
        const width = typeof cached.metadata.width === "number" ? cached.metadata.width : null
        const height = typeof cached.metadata.height === "number" ? cached.metadata.height : null
        const origW = typeof cached.metadata.originalWidth === "number" ? cached.metadata.originalWidth : null
        const origH = typeof cached.metadata.originalHeight === "number" ? cached.metadata.originalHeight : null
        pushBrief({
          attachmentId: attachment.id,
          name: attachment.name,
          mediaType: attachment.mime_type,
          summary: !unchanged && width !== null && height !== null && origW !== null && origH !== null
            ? `loaded as a bounded image (${width}x${height} ${cached.media_type} derived from ${origW}x${origH} original).`
            : "loaded as an image.",
        })
        continue
      }
      if (attachment.mime_type === "application/pdf" || attachment.format === "application/pdf" || looksPdf(this.prefix(attachment.content_sha256))) {
        if (!capabilities.pdf && !capabilities.image) {
          unsupported("the model does not accept PDF input")
          continue
        }
        const accessHandle = `attachmentId="${attachment.id}"`
        if (capabilities.pdf) {
          let cached = this.cachedPdfWindow(attachment.id)
          if (cached === undefined) {
            if (this.conversion === null) {
              unsupported("PDF conversion is unavailable")
              continue
            }
            let converted
            try {
              converted = await this.conversion.convert({
                load: async () => load(),
                mode: "pdf",
                window: { offset: 1, limit: this.options.pagesPerWindow },
                signal,
              })
            } catch (error) {
              if (current) {
                throw new AttachmentProjectionError(
                  "conversion",
                  `PDF conversion failed for ${attachment.name}: ${error instanceof Error ? error.message : String(error)}`,
                )
              }
              unsupported("PDF conversion failed")
              continue
            }
            if (converted.pdf === undefined) {
              if (current) throw new AttachmentProjectionError("conversion", `PDF conversion returned no PDF payload for ${attachment.name}`)
              unsupported("PDF conversion failed")
              continue
            }
            const sliced = converted.firstPage !== 1 || converted.lastPage !== converted.total
            this.put(attachment.id, converted.pdf, "application/pdf", "pdf-window", {
              firstPage: converted.firstPage,
              lastPage: converted.lastPage,
              total: converted.total,
              windowOffset: 1,
              windowLimit: this.options.pagesPerWindow,
              sliced,
            })
            cached = this.cachedPdfWindow(attachment.id)
          }
          if (cached === undefined) {
            unsupported("PDF conversion failed")
            continue
          }
          const firstPage = Number(cached.metadata.firstPage ?? 1)
          const lastPage = Number(cached.metadata.lastPage ?? firstPage)
          const total = Number(cached.metadata.total ?? lastPage)
          const sliced = cached.metadata.sliced === true || firstPage !== 1 || lastPage !== total
          const transformation = sliced ? "pdf-window" : "attachment-native-pdf"
          const representation = sliced
            ? reference(cached.content_sha256, "application/pdf", "pdf-window", cached.representation_id)
            : reference(attachment.content_sha256, "application/pdf", "attachment-native-pdf")
          parts.push({
            type: "pdf",
            mimeType: "application/pdf",
            filename: safePdfName(attachment.name),
            data: Buffer.from(this.content(cached.content_sha256)).toString("base64"),
            representation,
            metadata: {
              renderer: "pdfium-wasm",
              rendererVersion: "3.0.0",
              firstPage,
              lastPage,
              total,
              windowOffset: 1,
              windowLimit: this.options.pagesPerWindow,
              sliced,
            },
          })
          contributions.push({ representation, transformation })
          const accessNote = formatPdfAccessNote(firstPage, lastPage, total, this.options.pagesPerWindow, accessHandle)
          pushBrief({
            attachmentId: attachment.id,
            name: attachment.name,
            mediaType: "application/pdf",
            summary: lastPage < total
              ? `pages ${firstPage}-${lastPage} of ${total} loaded as a PDF.${accessNote}`
              : `all ${pageCountText(total)} loaded as a PDF.`,
          })
          continue
        }
        let imageRows = this.cachedPdfPageImages(attachment.id)
        if (imageRows.length === 0) {
          if (this.conversion === null) {
            unsupported("PDF conversion is unavailable")
            continue
          }
          let converted
          try {
            converted = await this.conversion.convert({
              load: async () => load(),
              mode: "images",
              window: { offset: 1, limit: this.options.pagesPerWindow },
              geometry: {
                dpi: this.options.dpi,
                maxLongEdge: this.options.maxLongEdge,
                maxPixelsPerPage: this.options.maxPixelsPerPage,
              },
              imagePolicy,
              signal,
            })
          } catch (error) {
            if (current) {
              throw new AttachmentProjectionError(
                "conversion",
                `PDF conversion failed for ${attachment.name}: ${error instanceof Error ? error.message : String(error)}`,
              )
            }
            unsupported("PDF conversion failed")
            continue
          }
          this.db.transaction(() => {
            for (const page of converted.pages) {
              this.put(attachment.id, page.bytes, page.mediaType, "pdf-page-image", {
                page: page.page,
                total: page.total,
                windowOffset: 1,
                windowLimit: this.options.pagesPerWindow,
                width: page.width,
                height: page.height,
                dpi: this.options.dpi,
                maxLongEdge: this.options.maxLongEdge,
                maxPixelsPerPage: this.options.maxPixelsPerPage,
              })
            }
          })()
          imageRows = this.cachedPdfPageImages(attachment.id)
        }
        if (imageRows.length === 0) {
          unsupported("PDF conversion produced no page images")
          continue
        }
        const total = Number(imageRows[0]!.metadata.total ?? imageRows.length)
        const firstPage = Math.min(...imageRows.map((row) => Number(row.metadata.page)))
        const lastPage = Math.max(...imageRows.map((row) => Number(row.metadata.page)))
        for (const row of imageRows) {
          const rowBytes = this.content(row.content_sha256)
          const pageNumber = Number(row.metadata.page)
          if (rowBytes.byteLength > imagePolicy.maxBytes && this.conversion !== null) {
            let tightened = this.cachedBoundedPdfPage(attachment.id, pageNumber, imagePolicy)
            if (tightened === undefined) {
              try {
                const optimized = await this.conversion.optimizeImage({
                  load: async () => rowBytes,
                  mediaType: row.media_type,
                  policy: imagePolicy,
                  signal,
                })
                const { renderer: _baseRenderer, rendererVersion: _baseRendererVersion, ...pageMetadata } = row.metadata
                this.put(attachment.id, optimized.bytes, optimized.mediaType, "pdf-page-image-bounded", {
                  ...pageMetadata,
                  width: optimized.width,
                  height: optimized.height,
                  originalWidth: optimized.originalWidth,
                  originalHeight: optimized.originalHeight,
                  byteLength: optimized.bytes.byteLength,
                  maxLongEdge: imagePolicy.maxLongEdge,
                  maxPixels: imagePolicy.maxPixels,
                  maxBytes: imagePolicy.maxBytes,
                  ...(optimized.quality === null ? {} : { quality: optimized.quality }),
                  renderer: "bun-image",
                  unchanged: !optimized.transformed,
                })
                tightened = this.cachedBoundedPdfPage(attachment.id, pageNumber, imagePolicy)
              } catch (error) {
                if (signal.aborted) throw error
                // Keep the cached page image if tightening cannot satisfy the narrower policy.
              }
            }
            if (tightened !== undefined) {
              const representation = reference(tightened.content_sha256, tightened.media_type, "pdf-page-image-bounded", tightened.representation_id)
              parts.push({
                type: "image",
                mimeType: tightened.media_type,
                data: Buffer.from(this.content(tightened.content_sha256)).toString("base64"),
                representation,
                metadata: tightened.metadata,
              })
              contributions.push({ representation, transformation: "pdf-page-image-bounded" })
              continue
            }
          }
          const representation = reference(row.content_sha256, row.media_type, "pdf-page-image", row.representation_id)
          parts.push({
            type: "image",
            mimeType: row.media_type,
            data: Buffer.from(rowBytes).toString("base64"),
            representation,
            metadata: row.metadata,
          })
          contributions.push({ representation, transformation: "pdf-page-image" })
        }
        const accessNote = formatPdfAccessNote(firstPage, lastPage, total, this.options.pagesPerWindow, accessHandle)
        pushBrief({
          attachmentId: attachment.id,
          name: attachment.name,
          mediaType: "application/pdf",
          summary: lastPage < total
            ? `pages ${firstPage}-${lastPage} of ${total} loaded as page images.${accessNote}`
            : `all ${pageCountText(total)} loaded as page images.`,
        })
        continue
      }
      const bytes = load()
      const format = documentFormat(attachment.name, bytes)
      if (format !== null) {
        const converted = await convertDocument(bytes, format)
        if (!converted.ok) {
          unsupported(`document conversion is unavailable (${converted.reason})`)
          continue
        }
        const preview = boundedPreview(converted.markdown, { previewLines: this.options.previewLines, previewBytes: this.options.previewBytes })
        const representation = this.put(attachment.id, Buffer.from(preview.text, "utf8"), "text/plain", "document-markdown", {
          sourceFormat: String(format),
          includedLines: preview.includedLines,
          totalLines: preview.totalLines,
          includedBytes: preview.includedBytes,
          totalBytes: preview.totalBytes,
        })
        parts.push({
          type: "text",
          text: `# ${attachment.name}\n\n${preview.text}`,
          representation,
        })
        contributions.push({ representation, transformation: "document-markdown" })
        pushBrief({
          attachmentId: attachment.id,
          name: attachment.name,
          mediaType: attachment.mime_type,
          summary: preview.includedBytes < preview.totalBytes
            ? `loaded as a Markdown preview (${preview.includedLines} of ${preview.totalLines} lines, ${preview.includedBytes} of ${preview.totalBytes} bytes). The full document is available via file_read(attachmentId="${attachment.id}").`
            : `loaded as Markdown (${preview.totalLines} ${preview.totalLines === 1 ? "line" : "lines"}, ${preview.totalBytes} bytes).`,
        })
        continue
      }
      if (attachment.mime_type.startsWith("text/") || attachment.format === "text/plain") {
        const value = new TextDecoder("utf-8").decode(bytes)
        const preview = boundedPreview(value, { previewLines: this.options.previewLines, previewBytes: this.options.previewBytes })
        const representation = this.put(attachment.id, Buffer.from(preview.text, "utf8"), "text/plain", "text-preview", {
          includedLines: preview.includedLines,
          totalLines: preview.totalLines,
          includedBytes: preview.includedBytes,
          totalBytes: preview.totalBytes,
        })
        parts.push({
          type: "text",
          text: `# ${attachment.name}\n\n${preview.text}`,
          representation,
        })
        contributions.push({ representation, transformation: "text-preview" })
        pushBrief({
          attachmentId: attachment.id,
          name: attachment.name,
          mediaType: attachment.mime_type,
          summary: preview.includedBytes < preview.totalBytes
            ? `loaded as a text preview (${preview.includedLines} of ${preview.totalLines} lines, ${preview.includedBytes} of ${preview.totalBytes} bytes). The full file is available via file_read(attachmentId="${attachment.id}").`
            : `loaded as text (${preview.totalLines} ${preview.totalLines === 1 ? "line" : "lines"}, ${preview.totalBytes} bytes).`,
        })
        continue
      }
      unsupported("the model has no supported representation for this file")
    }
    return { parts, contributions, brief }
  }
}
