import { describe, expect, test } from "bun:test"
import {
  getCachedPdfThumbnail,
  isPdfAttachment,
  renderPdfThumbnail,
  retainedPdfThumbnailCacheKey,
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

  test("retainedPdfThumbnailCacheKey produces deterministic distinct keys", () => {
    const keyA = retainedPdfThumbnailCacheKey("s1", "sha-a", "att-1")
    const keyB = retainedPdfThumbnailCacheKey("s1", "sha-a", "att-2")
    const keyC = retainedPdfThumbnailCacheKey("s2", "sha-a", "att-1")
    expect(keyA).toBe(retainedPdfThumbnailCacheKey("s1", "sha-a", "att-1"))
    expect(keyA).not.toBe(keyB)
    expect(keyA).not.toBe(keyC)
    expect(getCachedPdfThumbnail(keyA)).toBeNull()
  })

  test("renderPdfThumbnail returns null cleanly without browser canvas support", async () => {
    const result = await renderPdfThumbnail(new Uint8Array([0x25, 0x50, 0x44, 0x46]))
    expect(result).toBeNull()
  })
})
