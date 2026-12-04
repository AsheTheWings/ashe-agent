import { describe, expect, test } from "bun:test"
import { computePdfPageLayout, splitFilenameForMiddleTruncate } from "../src/client/ArtifactsPanel.tsx"
import { attachmentExtensionLabel, classifyAttachmentArtwork } from "../src/client/attachment-artwork.tsx"
import {
  OPTIMISTIC_PENDING_INPUT_PREFIX,
  isOptimisticPendingInput,
  mergePendingInputs,
  shouldShowOptimisticPendingQueueEntry,
  shouldShowOptimisticPendingUpload,
} from "../src/client/InputComposer.tsx"
import {
  MAX_PDF_CANVAS_PIXELS,
  PDF_CSS_UNITS,
  computePdfCanvasDimensions,
  createRefcountedDocumentCache,
  getCachedPdfThumbnail,
  isPdfAttachment,
  pdfDocumentAssetUrls,
  renderPdfThumbnail,
  retainedPdfThumbnailCacheKey,
  seedPdfThumbnail,
} from "../src/client/pdf-preview.ts"

describe("pdf preview helpers", () => {
  test("isPdfAttachment matches MIME types and .pdf filename boundaries", () => {
    expect(isPdfAttachment("application/pdf")).toBe(true)
    expect(isPdfAttachment("APPLICATION/PDF")).toBe(true)
    expect(isPdfAttachment("  application/pdf  ")).toBe(true)
    expect(isPdfAttachment("application/octet-stream", "report.pdf")).toBe(true)
    expect(isPdfAttachment("", "REPORT.PDF  ")).toBe(true)
    expect(isPdfAttachment("image/png", "photo.png")).toBe(false)
    expect(isPdfAttachment("text/plain", "notes.pdf.txt")).toBe(false)
    expect(isPdfAttachment("", "pdf")).toBe(false)
    expect(isPdfAttachment("")).toBe(false)
  })

  test("retainedPdfThumbnailCacheKey produces deterministic distinct keys and seedPdfThumbnail caches them", () => {
    const keyA = retainedPdfThumbnailCacheKey("s1", "sha-a", "att-1")
    const keyB = retainedPdfThumbnailCacheKey("s1", "sha-a", "att-2")
    const keyC = retainedPdfThumbnailCacheKey("s2", "sha-a", "att-1")
    expect(keyA).toBe(retainedPdfThumbnailCacheKey("s1", "sha-a", "att-1"))
    expect(keyA).not.toBe(keyB)
    expect(keyA).not.toBe(keyC)
    expect(getCachedPdfThumbnail(keyA)).toBeNull()

    const info = { dataUrl: "data:image/webp;base64,AA==", pageCount: 16, width: 285, height: 400 }
    seedPdfThumbnail(keyA, info)
    expect(getCachedPdfThumbnail(keyA)).toEqual(info)
    expect(getCachedPdfThumbnail(keyB)).toBeNull()
  })

  test("pdfDocumentAssetUrls resolves same-origin PDF.js runtime asset directories", () => {
    expect(pdfDocumentAssetUrls("https://example.test/")).toEqual({
      wasmUrl: "https://example.test/pdfjs/wasm/",
      cMapUrl: "https://example.test/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "https://example.test/pdfjs/standard_fonts/",
      iccUrl: "https://example.test/pdfjs/iccs/",
    })
    expect(pdfDocumentAssetUrls("")).toEqual({
      wasmUrl: "/pdfjs/wasm/",
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
      iccUrl: "/pdfjs/iccs/",
    })
  })

  test("splitFilenameForMiddleTruncate preserves extension tail on long filenames", () => {
    expect(splitFilenameForMiddleTruncate("short.pdf")).toEqual({ prefix: "short.pdf", suffix: "" })
    const longName = "short-stories-for-children-ingles-primaria-continuemos-estudiando.pdf"
    const split = splitFilenameForMiddleTruncate(longName)
    expect(split.prefix + split.suffix).toBe(longName)
    expect(split.suffix).toBe("ando.pdf")
  })

  test("computePdfPageLayout fits mixed cover and double-page spreads without horizontal overflow", () => {
    // Cover (425pt) and spread (850pt) both fit exact container width edge-to-edge in fit mode.
    const coverFit = computePdfPageLayout({
      pageWidth: 425.197,
      pageHeight: 595.276,
      containerWidth: 620,
      zoomMode: "fit",
      edgeToEdge: true,
    })
    const spreadFit = computePdfPageLayout({
      pageWidth: 850.394,
      pageHeight: 595.276,
      containerWidth: 620,
      zoomMode: "fit",
      edgeToEdge: true,
    })
    expect(coverFit.cssWidth).toBe(620)
    expect(spreadFit.cssWidth).toBe(620)
    expect(Math.round(coverFit.displayZoom * 100)).toBe(109)
    expect(Math.round(spreadFit.displayZoom * 100)).toBe(55)

    // Modal fit subtracts horizontal framing padding for both single and double pages.
    const modalSpreadFit = computePdfPageLayout({
      pageWidth: 850.394,
      pageHeight: 595.276,
      containerWidth: 1152,
      zoomMode: "fit",
      edgeToEdge: false,
    })
    expect(modalSpreadFit.cssWidth).toBe(1120)

    // Narrow pane (280px min-width Secondary Window) with a wide spread still fits without clipping.
    const narrowSpread = computePdfPageLayout({
      pageWidth: 850.394,
      pageHeight: 595.276,
      containerWidth: 280,
      zoomMode: "fit",
      edgeToEdge: true,
    })
    expect(narrowSpread.cssWidth).toBe(280)
    expect(narrowSpread.displayZoom).toBeLessThan(0.25)

    // Padded narrow modal viewport also stays within available width (containerWidth - 32).
    const narrowPadded = computePdfPageLayout({
      pageWidth: 1200,
      pageHeight: 800,
      containerWidth: 320,
      zoomMode: "fit",
      edgeToEdge: false,
    })
    expect(narrowPadded.cssWidth).toBe(288)

    // Manual 100% zoom uses 96-DPI CSS units.
    const manual100 = computePdfPageLayout({
      pageWidth: 425.197,
      pageHeight: 595.276,
      containerWidth: 620,
      zoomMode: 1,
      edgeToEdge: true,
    })
    expect(manual100.cssWidth).toBe(Math.round(425.197 * PDF_CSS_UNITS))
    expect(manual100.displayZoom).toBe(1)
  })

  test("computePdfCanvasDimensions caps pixel backing stores to the per-page pixel budget", () => {
    const small = computePdfCanvasDimensions(600, 840, 2)
    expect(small.width).toBe(1200)
    expect(small.height).toBe(1680)

    const huge = computePdfCanvasDimensions(2400, 1680, 2)
    expect(huge.width * huge.height).toBeLessThanOrEqual(MAX_PDF_CANVAS_PIXELS + 10_000)
    expect(huge.width).toBeLessThan(4800)
  })

  test("renderPdfThumbnail returns null cleanly without browser canvas support", async () => {
    const result = await renderPdfThumbnail(new Uint8Array([0x25, 0x50, 0x44, 0x46]))
    expect(result).toBeNull()
  })

  test("classifyAttachmentArtwork and attachmentExtensionLabel map attachment types accurately", () => {
    expect(classifyAttachmentArtwork("book.pdf", "application/pdf")).toBe("pdf")
    expect(classifyAttachmentArtwork("photo.jpeg", "image/jpeg")).toBe("image")
    expect(classifyAttachmentArtwork("app.tsx", "text/plain")).toBe("code")
    expect(classifyAttachmentArtwork("example.ts", "video/mp2t")).toBe("code")
    expect(classifyAttachmentArtwork("module.mts", "video/mp2t")).toBe("code")
    expect(classifyAttachmentArtwork("stream.m2ts", "video/mp2t")).toBe("video")
    expect(classifyAttachmentArtwork("config.json", "application/json")).toBe("data")
    expect(classifyAttachmentArtwork("sales.csv", "text/csv")).toBe("spreadsheet")
    expect(classifyAttachmentArtwork("notes.md", "text/markdown")).toBe("document")
    expect(classifyAttachmentArtwork("deck.pptx", "")).toBe("presentation")
    expect(classifyAttachmentArtwork("bundle.tar.gz", "application/gzip")).toBe("archive")
    expect(classifyAttachmentArtwork("clip.mp3", "audio/mpeg")).toBe("audio")
    expect(classifyAttachmentArtwork("demo.mp4", "video/mp4")).toBe("video")
    expect(classifyAttachmentArtwork("archive.bin", "application/octet-stream")).toBe("file")

    expect(attachmentExtensionLabel("report.pdf", "application/pdf")).toBe("PDF")
    expect(attachmentExtensionLabel("readme", "text/plain")).toBe("TXT")
    expect(attachmentExtensionLabel("noext", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("XLSX")
    expect(attachmentExtensionLabel("blob", "")).toBe("FILE")
  })

  test("shouldShowOptimisticPendingUpload shows in-flight preview only for immediate idle sends", () => {
    expect(
      shouldShowOptimisticPendingUpload({
        hasInFlightUploads: true,
        isRunning: false,
        effectiveMode: "steer",
        pendingCount: 0,
      }),
    ).toBe(true)
    // Queued submissions while running must not appear prematurely in Chat.
    expect(
      shouldShowOptimisticPendingUpload({
        hasInFlightUploads: true,
        isRunning: true,
        effectiveMode: "queue",
        pendingCount: 0,
      }),
    ).toBe(false)
    // Steer submissions while running or when pending queue is non-empty wait in PendingInputQueue.
    expect(
      shouldShowOptimisticPendingUpload({
        hasInFlightUploads: true,
        isRunning: true,
        effectiveMode: "steer",
        pendingCount: 0,
      }),
    ).toBe(false)
    expect(
      shouldShowOptimisticPendingUpload({
        hasInFlightUploads: true,
        isRunning: false,
        effectiveMode: "steer",
        pendingCount: 1,
      }),
    ).toBe(false)
    expect(
      shouldShowOptimisticPendingUpload({
        hasInFlightUploads: false,
        isRunning: false,
        effectiveMode: "steer",
        pendingCount: 0,
      }),
    ).toBe(false)
  })

  test("shouldShowOptimisticPendingQueueEntry and mergePendingInputs render running steer/queue entries immediately without duplicates", () => {
    expect(shouldShowOptimisticPendingQueueEntry({ isRunning: false, effectiveMode: "steer", pendingCount: 0 })).toBe(
      false,
    )
    expect(shouldShowOptimisticPendingQueueEntry({ isRunning: true, effectiveMode: "steer", pendingCount: 0 })).toBe(
      true,
    )
    expect(shouldShowOptimisticPendingQueueEntry({ isRunning: true, effectiveMode: "queue", pendingCount: 0 })).toBe(
      true,
    )
    expect(shouldShowOptimisticPendingQueueEntry({ isRunning: false, effectiveMode: "queue", pendingCount: 0 })).toBe(
      true,
    )
    expect(shouldShowOptimisticPendingQueueEntry({ isRunning: false, effectiveMode: "steer", pendingCount: 1 })).toBe(
      true,
    )

    const sender = { kind: "login" as const, loginId: "owner" }
    const optSteer = {
      inputId: `${OPTIMISTIC_PENDING_INPUT_PREFIX}sub-1`,
      submissionId: "sub-1",
      seq: 100,
      order: 100,
      text: "change course",
      mode: "steer" as const,
      sender,
    }
    expect(isOptimisticPendingInput(optSteer)).toBe(true)

    // Empty server queue shows optimistic steer immediately.
    const immediate = mergePendingInputs([], [optSteer])
    expect(immediate).toHaveLength(1)
    expect(immediate[0]?.text).toBe("change course")

    // Once server INPUT_WAITING arrives with matching submissionId, deduplicates cleanly.
    const serverSteer = {
      inputId: "in-real-1",
      submissionId: "sub-1",
      seq: 5,
      order: 0,
      text: "change course",
      mode: "steer" as const,
      sender,
    }
    const settled = mergePendingInputs([serverSteer], [optSteer])
    expect(settled).toHaveLength(1)
    expect(settled[0]?.inputId).toBe("in-real-1")
    expect(isOptimisticPendingInput(settled[0]!)).toBe(false)

    // A second optimistic steer coalesces into an existing steer entry just like the harness.
    const optSteer2 = {
      inputId: `${OPTIMISTIC_PENDING_INPUT_PREFIX}sub-2`,
      submissionId: "sub-2",
      seq: 101,
      order: 101,
      text: "also check tests",
      mode: "steer" as const,
      sender,
    }
    const coalesced = mergePendingInputs([serverSteer], [optSteer2])
    expect(coalesced).toHaveLength(1)
    expect(coalesced[0]?.text).toBe("change course\n\nalso check tests")
  })

  test("createRefcountedDocumentCache protects concurrent opens above capacity and respects alias LRU touches", async () => {
    const destroyedIds: Array<string> = []
    const makeEntry = (id: string) => ({
      id,
      refCount: 0,
      destroyed: false,
      destroy: async () => {
        destroyedIds.push(id)
      },
    })
    const cache = createRefcountedDocumentCache<ReturnType<typeof makeEntry>>(4)

    // Five concurrent opens while first four remain held: fifth must not be destroyed before return.
    const held = await Promise.all(
      ["d1", "d2", "d3", "d4", "d5"].map((id) => cache.open(id, async () => makeEntry(id))),
    )
    expect(held.every((item) => !item.entry.destroyed && item.entry.refCount === 1)).toBe(true)
    expect(destroyedIds).toEqual([])
    expect(cache.size()).toBe(5)

    // Releasing d1 evicts it to return to capacity 4 while keeping d2..d5 alive.
    await held[0]!.release()
    expect(destroyedIds).toEqual(["d1"])
    expect(cache.size()).toBe(4)

    // Release d2..d5 so all four sit cached (LRU order: d2, d3, d4, d5).
    for (const item of held.slice(1)) await item.release()
    expect(cache.size()).toBe(4)

    // Alias d2 -> d2-retained and touch via alias; LRU order becomes d3, d4, d5, d2.
    cache.alias("d2", "d2-retained")
    const touched = cache.acquireExisting("d2-retained")
    expect(touched?.entry.id).toBe("d2")
    await touched!.release()

    // Opening d6 evicts d3 (true LRU), not d2.
    const d6 = await cache.open("d6", async () => makeEntry("d6"))
    expect(d6.entry.destroyed).toBe(false)
    expect(destroyedIds).toEqual(["d1", "d3"])
    expect(cache.peek("d2")).toBeDefined()
    expect(cache.peek("d2-retained")).toBeDefined()
    await d6.release()
  })
})
