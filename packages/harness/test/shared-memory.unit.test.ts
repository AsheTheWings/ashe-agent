import { describe, expect, test } from "bun:test"
import { memorySeed } from "../src/context/components.ts"
import { ENTRY_FIELD_MAX_LENGTH } from "../src/context/constants.ts"
import {
  buildMemorySeedSnapshot,
  classifyMemoryPath,
  defaultBuiltinContent,
  isBuiltinMemoryFile,
  memoryFileBody,
  validateMemoryFileContent,
  validateMemoryFileName,
  type SharedMemoryFile,
} from "../src/memory/index.ts"

const makeFile = (name: string, content: string, description = "Desc"): SharedMemoryFile => ({
  name,
  description,
  content,
  contentSha256: `sha-${name}`,
  revision: 1,
  updatedAt: 1,
  updatedBySessionId: null,
  updatedByKind: "agent",
})

describe("shared memory contract", () => {
  test("validates flat lowercase slug filenames and built-in recognition", () => {
    expect(isBuiltinMemoryFile("user.md")).toBe(true)
    expect(isBuiltinMemoryFile("memory.md")).toBe(true)
    expect(isBuiltinMemoryFile("project.md")).toBe(false)

    for (const valid of ["user.md", "memory.md", "ops.md", "project-notes.md", "v2-runbook-1.md"]) {
      expect(validateMemoryFileName(valid)).toBeNull()
    }
    for (const invalid of [
      "",
      "USER.md",
      "Memory.md",
      "sub/notes.md",
      "sub\\notes.md",
      "-leading.md",
      "trailing-.md",
      "double--dash.md",
      "no-extension",
      "notes.txt",
      "with space.md",
      "under_score.md",
      `${"a".repeat(ENTRY_FIELD_MAX_LENGTH)}.md`,
    ]) {
      expect(validateMemoryFileName(invalid)).not.toBeNull()
    }
  })

  test("validates frontmatter description and Unicode code-point character limits", () => {
    const valid = "---\ndescription: Short description\n---\nBody line.\n"
    expect(validateMemoryFileContent("notes.md", valid, 100)).toEqual({
      ok: true,
      description: "Short description",
      body: "Body line.\n",
    })

    // Built-in default templates always pass validation.
    for (const name of ["user.md", "memory.md"] as const) {
      const checked = validateMemoryFileContent(name, defaultBuiltinContent(name), 4_000)
      expect(checked.ok).toBe(true)
    }

    // Missing frontmatter or invalid YAML fails closed.
    expect(validateMemoryFileContent("notes.md", "Plain body without frontmatter\n", 4_000).ok).toBe(false)
    expect(validateMemoryFileContent("notes.md", "---\ndescription: bad: unquoted: colon\n---\n", 4_000)).toMatchObject({
      ok: false,
      error: expect.stringContaining("wrap values containing `: ` or `#` in double quotes"),
    })

    // Missing, empty, multiline, or over-limit description fails.
    expect(validateMemoryFileContent("notes.md", "---\ntitle: Only title\n---\n", 4_000).ok).toBe(false)
    expect(validateMemoryFileContent("notes.md", "---\ndescription: \"\"\n---\n", 4_000).ok).toBe(false)
    expect(validateMemoryFileContent("notes.md", "---\ndescription: |\n  line1\n  line2\n---\n", 4_000).ok).toBe(false)
    const longDesc = `---\ndescription: ${"x".repeat(ENTRY_FIELD_MAX_LENGTH + 1)}\n---\n`
    expect(validateMemoryFileContent("notes.md", longDesc, 4_000).ok).toBe(false)

    // Exact boundary passes; +1 code point fails (emoji counts as 1 code point, not 2 UTF-16 units).
    const prefix = "---\ndescription: ok\n---\n"
    const exactEmoji = `${prefix}${"🚀".repeat(10)}`
    const exactCodePoints = [...exactEmoji].length
    expect(validateMemoryFileContent("notes.md", exactEmoji, exactCodePoints).ok).toBe(true)
    expect(validateMemoryFileContent("notes.md", `${exactEmoji}!`, exactCodePoints)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`over the ${exactCodePoints}-character limit`),
    })
  })

  test("classifies memory paths, directory path, direct view paths, and host paths", () => {
    const cwd = "/work/sessions/abc123def456"
    const views = "/work/shared-memory-views"

    expect(classifyMemoryPath("memory/user.md", cwd, views)).toEqual({ kind: "memory_file", rel: "user.md" })
    expect(classifyMemoryPath("./memory/sub/x.md", cwd, views)).toEqual({ kind: "memory_file", rel: "sub/x.md" })
    expect(classifyMemoryPath("/work/sessions/abc123def456/memory/ops.md", cwd, views)).toEqual({
      kind: "memory_file",
      rel: "ops.md",
    })
    expect(classifyMemoryPath("memory", cwd, views)).toEqual({ kind: "memory_dir" })
    expect(classifyMemoryPath("memory/../notes.md", cwd, views)).toEqual({ kind: "host" })
    expect(classifyMemoryPath("notes.md", cwd, views)).toEqual({ kind: "host" })
    expect(classifyMemoryPath("/work/shared-memory-views/abc123def456/1/user.md", cwd, views)).toEqual({
      kind: "memory_view_direct",
      resolved: "/work/shared-memory-views/abc123def456/1/user.md",
    })
    expect(classifyMemoryPath("/work/shared-memory-views", cwd, views)).toEqual({
      kind: "memory_view_direct",
      resolved: "/work/shared-memory-views",
    })
  })

  test("renders # Memory seed only when populated, with full built-in bodies and 1-line custom catalog", () => {
    const emptySnapshot = buildMemorySeedSnapshot(
      [
        makeFile("user.md", defaultBuiltinContent("user.md")),
        makeFile("memory.md", defaultBuiltinContent("memory.md")),
      ],
      2,
    )
    expect(emptySnapshot).toEqual({ headRevision: 2, userBody: "", memoryBody: "", customFiles: [] })
    expect(memorySeed(emptySnapshot)).toBeNull()
    expect(memorySeed(null)).toBeNull()

    const populated = buildMemorySeedSnapshot(
      [
        makeFile("memory.md", "---\ndescription: General\n---\nAlways use Bun.\n"),
        makeFile("ops.md", "---\ndescription: Host deploy runbook\n---\nSecret body not inlined.\n", "Host deploy runbook"),
        makeFile("user.md", "---\ndescription: User\n---\nPrefers concise diffs.\n"),
      ],
      5,
    )
    expect(memoryFileBody(populated.userBody)).toBe("Prefers concise diffs.")
    const rendered = memorySeed(populated)
    expect(rendered).not.toBeNull()
    expect(rendered!.heading).toBe("Memory")
    expect(rendered!.text).toContain("## memory/user.md\n\nPrefers concise diffs.")
    expect(rendered!.text).toContain("## memory/memory.md\n\nAlways use Bun.")
    expect(rendered!.text).toContain("## Domain Memory Files")
    expect(rendered!.text).toContain("- `memory/ops.md`: Host deploy runbook")
    expect(rendered!.text).not.toContain("Secret body not inlined.")
    expect(rendered!.text).not.toContain("\n\n\n")
  })
})
