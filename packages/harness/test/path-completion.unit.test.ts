import { describe, expect, test } from "bun:test"
import { fuzzyMatch, rankWorkspaceEntries } from "../src/sessions/path-completion.ts"

describe("fuzzyMatch (ported from Codex CLI)", () => {
  test("matches empty needle with empty indices and prefers exact prefix matches", () => {
    expect(fuzzyMatch("anything.ts", "")).toEqual({ indices: [], score: Number.MAX_SAFE_INTEGER })

    const prefix = fuzzyMatch("hello_world", "hello")
    const mid = fuzzyMatch("say_hello_world", "hello")
    expect(prefix).not.toBeNull()
    expect(mid).not.toBeNull()
    expect(prefix!.indices).toEqual([0, 1, 2, 3, 4])
    expect(prefix!.score).toBeLessThan(mid!.score)
  })

  test("prefers tighter contiguous windows over sparse matches", () => {
    const tight = fuzzyMatch("src/abc.ts", "abc")
    const sparse = fuzzyMatch("src/a_long_b_gap_c.ts", "abc")
    expect(tight).not.toBeNull()
    expect(sparse).not.toBeNull()
    expect(tight!.score).toBeLessThan(sparse!.score)
  })

  test("handles case folding and multi-character Unicode lowercasing accurately", () => {
    // Turkish capital dotted I (`İ`, U+0130) lowercases to `i` + combining dot above.
    const unicode = fuzzyMatch("İstanbul/chart.png", "i")
    expect(unicode).not.toBeNull()
    expect(unicode!.indices).toEqual([0])

    const mixed = fuzzyMatch("Packages/Web/InputComposer.tsx", "ic")
    expect(mixed).not.toBeNull()
    expect(mixed!.indices).toEqual([13, 18])

    expect(fuzzyMatch("alpha", "xyz")).toBeNull()
  })
})

describe("rankWorkspaceEntries", () => {
  test("lists directories before files alphabetically on an empty query", () => {
    const ranked = rankWorkspaceEntries(
      [
        { path: "notes.md", name: "notes.md", kind: "file" },
        { path: "scratch", name: "scratch", kind: "directory" },
        { path: "research", name: "research", kind: "directory" },
        { path: "alpha.png", name: "alpha.png", kind: "file" },
      ],
      "",
      10,
    )
    expect(ranked.map((item) => [item.kind, item.path])).toEqual([
      ["directory", "research/"],
      ["directory", "scratch/"],
      ["file", "alpha.png"],
      ["file", "notes.md"],
    ])
  })

  test("prioritizes exact filename and basename matches over deep full-path fuzzy matches", () => {
    const ranked = rankWorkspaceEntries(
      [
        { path: "a/b/c/chart_backup.png", name: "chart_backup.png", kind: "file" },
        { path: "c/h/a/r/t/other.txt", name: "other.txt", kind: "file" },
        { path: "scratch/chart", name: "chart", kind: "file" },
        { path: "docs/chart", name: "chart", kind: "directory" },
      ],
      "chart",
      10,
    )
    expect(ranked[0]?.path).toBe("scratch/chart")
    expect(ranked[1]?.path).toBe("docs/chart/")
    expect(ranked[2]?.path).toBe("a/b/c/chart_backup.png")
    expect(ranked[3]?.path).toBe("c/h/a/r/t/other.txt")
  })

  test("boosts only the single strongest exact-name folder regardless of input order", () => {
    const ranked = rankWorkspaceEntries(
      [
        { path: "a/b/c/chart", name: "chart", kind: "directory" },
        { path: "notes/chart_summary.md", name: "chart_summary.md", kind: "file" },
        { path: "chart", name: "chart", kind: "directory" },
      ],
      "chart",
      10,
    )
    expect(ranked.map((item) => item.path)).toEqual([
      "chart/",
      "notes/chart_summary.md",
      "a/b/c/chart/",
    ])
  })

  test("switches to full-path fuzzy matching when query contains a slash", () => {
    const ranked = rankWorkspaceEntries(
      [
        { path: "scratch/plots/revenue.png", name: "revenue.png", kind: "file" },
        { path: "research/revenue.md", name: "revenue.md", kind: "file" },
      ],
      "scr/rev",
      10,
    )
    expect(ranked).toHaveLength(1)
    expect(ranked[0]?.path).toBe("scratch/plots/revenue.png")
    expect(ranked[0]?.indices.length).toBeGreaterThan(0)
  })
})
