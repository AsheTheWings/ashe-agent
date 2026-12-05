import { describe, expect, test } from "bun:test"
import {
  classifyNonTextBytes,
  looksPdfBytes,
  parseMarkdownLocalImages,
  resolveHostPath,
  sniffImageMediaType,
} from "../src/content/local-files.ts"

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
const webpBytes = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
])
const pdfBytes = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n")

describe("sniffImageMediaType and classifyNonTextBytes", () => {
  test("sniffs PNG, JPEG, GIF, and WebP magic bytes and rejects non-raster bytes", () => {
    expect(sniffImageMediaType(pngBytes)).toBe("image/png")
    expect(sniffImageMediaType(jpegBytes)).toBe("image/jpeg")
    expect(sniffImageMediaType(gifBytes)).toBe("image/gif")
    expect(sniffImageMediaType(webpBytes)).toBe("image/webp")
    expect(sniffImageMediaType(new TextEncoder().encode("<svg></svg>"))).toBeNull()
    expect(sniffImageMediaType(new Uint8Array([0x89, 0x50]))).toBeNull()
    expect(sniffImageMediaType(pdfBytes)).toBeNull()
  })

  test("classifies raster images and PDFs while rejecting plain text and unknown binaries", () => {
    expect(classifyNonTextBytes(pngBytes)).toEqual({ kind: "image", mediaType: "image/png" })
    expect(classifyNonTextBytes(jpegBytes)).toEqual({ kind: "image", mediaType: "image/jpeg" })
    expect(classifyNonTextBytes(gifBytes)).toEqual({ kind: "image", mediaType: "image/gif" })
    expect(classifyNonTextBytes(webpBytes)).toEqual({ kind: "image", mediaType: "image/webp" })
    expect(looksPdfBytes(pdfBytes)).toBe(true)
    expect(classifyNonTextBytes(pdfBytes)).toEqual({ kind: "pdf", mediaType: "application/pdf" })
    expect(classifyNonTextBytes(new TextEncoder().encode("export const x = 1\n"))).toBeNull()
    expect(classifyNonTextBytes(new TextEncoder().encode("a,b,c\n1,2,3\n"))).toBeNull()
    expect(classifyNonTextBytes(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toBeNull()
    // Source/text files mentioning "%PDF-1.7" after byte 0 must NOT be misclassified as PDFs.
    const sourceMentioningPdf = new TextEncoder().encode('const fixture = "%PDF-1.7\\n1 0 obj\\n";\n')
    expect(looksPdfBytes(sourceMentioningPdf)).toBe(false)
    expect(classifyNonTextBytes(sourceMentioningPdf)).toBeNull()
  })

  test("resolveHostPath validates file:// URIs against remote hostnames and decoded NUL bytes", () => {
    expect(resolveHostPath("file://remote.example/tmp/a.png", null, "/home/tester")).toEqual({
      ok: false,
      reason: "refused",
    })
    expect(resolveHostPath("file:///tmp/a%00.png", null, "/home/tester")).toEqual({
      ok: false,
      reason: "refused",
    })
    const localUri = resolveHostPath("file:///tmp/a.png", null, "/home/tester")
    expect(localUri.ok).toBe(true)
    if (localUri.ok) expect(localUri.given).toBe("/tmp/a.png")
    const localhostUri = resolveHostPath("file://localhost/tmp/a.png", null, "/home/tester")
    expect(localhostUri.ok).toBe(true)
    if (localhostUri.ok) expect(localhostUri.given).toBe("/tmp/a.png")
  })
})

describe("parseMarkdownLocalImages", () => {
  test("extracts workspace, absolute, angle-bracketed, titled, and file:// image references in order", () => {
    const markdown = [
      "Here is a chart: ![Revenue](scratch/chart.png)",
      'And a titled screenshot: ![Shot](/tmp/my_shot.webp "Latest capture")',
      "And spaces: ![Diagram](<scratch/my diagram (1).jpeg>)",
      "And file URL: ![Logo](file:///var/tmp/logo.gif)",
      "Duplicate ignored: ![Again](scratch/chart.png)",
    ].join("\n\n")

    expect(parseMarkdownLocalImages(markdown)).toEqual([
      { alt: "Revenue", source: "scratch/chart.png" },
      { alt: "Shot", source: "/tmp/my_shot.webp" },
      { alt: "Diagram", source: "scratch/my diagram (1).jpeg" },
      { alt: "Logo", source: "file:///var/tmp/logo.gif" },
      { alt: "Again", source: "scratch/chart.png" },
    ])
  })

  test("ignores external URLs, dangerous schemes, inline code spans, and fenced code blocks", () => {
    const markdown = [
      "Remote: ![Remote](https://example.com/a.png)",
      "HTTP: ![Http](http://example.com/b.png)",
      "Data: ![Data](data:image/png;base64,AAAA)",
      "Script: ![Bad](javascript:alert(1))",
      "Inline code: `![Inline](scratch/inline.png)` and ``![Double](scratch/double.png)``",
      "```md",
      "![Fenced](scratch/fenced.png)",
      "```",
      "~~~",
      "![TildeFenced](scratch/tilde.png)",
      "~~~",
      "Real: ![Real](./output/real.png)",
    ].join("\n")

    expect(parseMarkdownLocalImages(markdown)).toEqual([
      { alt: "Real", source: "./output/real.png" },
    ])
  })
})
