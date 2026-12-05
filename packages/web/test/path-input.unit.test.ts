import { describe, expect, test } from "bun:test"
import {
  applyAtCompletion,
  extractAtCompletionToken,
  parsePastedHostPaths,
  truncatePathMiddle,
} from "../src/client/path-input.ts"

describe("extractAtCompletionToken", () => {
  test("extracts bare @ and path tokens at input start or after whitespace", () => {
    expect(extractAtCompletionToken("@", 1)).toEqual({ start: 0, end: 1, query: "" })
    expect(extractAtCompletionToken("@/etc/hos", 9)).toEqual({ start: 0, end: 9, query: "/etc/hos" })
    expect(extractAtCompletionToken("look at @scratch/ch", 19)).toEqual({
      start: 8,
      end: 19,
      query: "scratch/ch",
    })
    expect(extractAtCompletionToken("line1\n@~/Doc", 12)).toEqual({
      start: 6,
      end: 12,
      query: "~/Doc",
    })
    // Cursor in the middle of the token still captures the full token.
    expect(extractAtCompletionToken("check @src/app.ts please", 11)).toEqual({
      start: 6,
      end: 17,
      query: "src/app.ts",
    })
  })

  test("ignores mid-word @ (such as emails), plain text, and already-quoted completed paths", () => {
    expect(extractAtCompletionToken("email alice@example.com", 23)).toBeNull()
    expect(extractAtCompletionToken("plain text", 10)).toBeNull()
    expect(extractAtCompletionToken('see @"/tmp/my file.png"', 23)).toBeNull()
    expect(extractAtCompletionToken("@foo ", 5)).toBeNull()
  })
})

describe("applyAtCompletion", () => {
  test("keeps the leading @, adds trailing space on accept, and omits it on directory drill", () => {
    const token = { start: 4, end: 10 }
    expect(
      applyAtCompletion("see @scrat", token, { path: "scratch/chart.png", kind: "file" }, "accept"),
    ).toEqual({
      text: "see @scratch/chart.png ",
      cursor: 23,
    })

    expect(
      applyAtCompletion("see @scrat next", token, { path: "scratch/chart.png", kind: "file" }, "accept"),
    ).toEqual({
      text: "see @scratch/chart.png next",
      cursor: 22,
    })

    expect(
      applyAtCompletion("see @scrat", token, { path: "scratch/", kind: "directory" }, "drill"),
    ).toEqual({
      text: "see @scratch/",
      cursor: 13,
    })
  })

  test("quotes completed paths that contain whitespace while preserving @", () => {
    expect(
      applyAtCompletion("@/tmp/my", { start: 0, end: 8 }, { path: "/tmp/my report.pdf", kind: "file" }, "accept"),
    ).toEqual({
      text: '@"/tmp/my report.pdf" ',
      cursor: 22,
    })
  })
})

describe("parsePastedHostPaths", () => {
  test("accepts absolute, home, file://, relative, quoted, shell-escaped, and multi-line paths", () => {
    expect(parsePastedHostPaths("/tmp/chart.png")).toEqual(["/tmp/chart.png"])
    expect(parsePastedHostPaths("~/Pictures/photo.webp")).toEqual(["~/Pictures/photo.webp"])
    expect(parsePastedHostPaths("file:///tmp/my%20doc.pdf")).toEqual(["file:///tmp/my%20doc.pdf"])
    expect(parsePastedHostPaths("scratch/report.pdf")).toEqual(["scratch/report.pdf"])
    expect(parsePastedHostPaths("./image.jpg")).toEqual(["./image.jpg"])
    expect(parsePastedHostPaths("diagram.png")).toEqual(["diagram.png"])
    expect(parsePastedHostPaths('"/tmp/with spaces/chart.png"')).toEqual(["/tmp/with spaces/chart.png"])
    expect(parsePastedHostPaths("'/tmp/single quoted.pdf'")).toEqual(["/tmp/single quoted.pdf"])
    expect(parsePastedHostPaths("/tmp/my\\ chart.png")).toEqual(["/tmp/my chart.png"])
    expect(parsePastedHostPaths("/tmp/a.png\nscratch/b.pdf\n")).toEqual(["/tmp/a.png", "scratch/b.pdf"])
  })

  test("rejects @-prefixed references, URLs, prose, directories, and oversized batches", () => {
    expect(parsePastedHostPaths("@/tmp/chart.png")).toBeNull()
    expect(parsePastedHostPaths("@scratch/chart.png")).toBeNull()
    expect(parsePastedHostPaths('"@/tmp/chart.png"')).toBeNull()
    expect(parsePastedHostPaths("https://example.com/chart.png")).toBeNull()
    expect(parsePastedHostPaths("data:image/png;base64,AAAA")).toBeNull()
    expect(parsePastedHostPaths("please inspect /tmp/chart.png")).toBeNull()
    expect(parsePastedHostPaths("/tmp/some-dir/")).toBeNull()
    expect(parsePastedHostPaths("hello")).toBeNull()
    expect(parsePastedHostPaths("/tmp/a.png\n/tmp/b.png\n/tmp/c.png", 2)).toBeNull()
  })
})

describe("truncatePathMiddle", () => {
  test("preserves short paths and middle-truncates long paths while remapping highlight indices", () => {
    expect(truncatePathMiddle("scratch/a.png", 40, [0, 8])).toEqual({
      text: "scratch/a.png",
      indices: [0, 8],
    })

    const longPath = "/very/deep/nested/workspace/directory/structure/report-final.pdf"
    const rIdx = longPath.indexOf("report")
    const truncated = truncatePathMiddle(longPath, 32, [1, rIdx, rIdx + 1])
    expect(Array.from(truncated.text).length).toBeLessThanOrEqual(32)
    expect(truncated.text).toContain("…")
    expect(truncated.text.endsWith("/report-final.pdf")).toBe(true)
    expect(truncated.text[truncated.indices[0]!]).toBe("v")
    expect(truncated.text[truncated.indices[1]!]).toBe("r")
    expect(truncated.text[truncated.indices[2]!]).toBe("e")
  })
})
