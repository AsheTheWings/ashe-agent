import { describe, expect, test } from "bun:test"
import { isValidElement, type ReactNode } from "react"
import { HIGHLIGHT_MAX_CHARS, highlightCode } from "../src/client/code-highlight.tsx"
import { shouldTriggerGlobalComposerSubmit } from "../src/client/InputComposer.tsx"
import { prepareSessionMarkdown } from "../src/client/markdown.tsx"
import {
  DEFAULT_SESSION_DISPLAY_PREFERENCES,
  countActiveSessionDisplayRules,
  normalizeDeveloperComponentKind,
  resolveDeveloperSummaryDisplayMode,
  resolveSessionBlockDisplayMode,
  type SessionDisplayPreferences,
} from "../src/client/types.ts"

const flattenText = (node: ReactNode): string => {
  if (node === null || node === undefined || typeof node === "boolean") return ""
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join("")
  if (isValidElement<{ readonly children?: ReactNode }>(node)) return flattenText(node.props.children)
  return ""
}

const collectSpans = (node: ReactNode): Array<{ readonly className: string; readonly text: string }> => {
  if (node === null || node === undefined || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
    return []
  }
  if (Array.isArray(node)) return node.flatMap(collectSpans)
  if (isValidElement<{ readonly className?: string; readonly children?: ReactNode }>(node)) {
    const own =
      node.type === "span" && typeof node.props.className === "string"
        ? [{ className: node.props.className, text: flattenText(node.props.children) }]
        : []
    return [...own, ...collectSpans(node.props.children)]
  }
  return []
}

describe("session markdown preparation", () => {
  test("fences Code Mode namespace tool signatures as TypeScript and preserves already-fenced search blocks", () => {
    const raw = [
      "# Code Mode Catalog",
      "",
      "Tools a program passed to `execute` can call.",
      "",
      "```ts",
      "search(query: string | {",
      "  query?: string,",
      "  /** @integer @exclusiveMinimum 0 */",
      "  limit?: number,",
      "}): {",
      "  items: Array<{ path: string }>,",
      "}",
      "```",
      "",
      "## Code Mode tools (call only inside `execute`)",
      "",
      "- browserctl (10 tools, 2 shown)",
      "  - tools.browserctl.status(): Promise<{",
      "  bound: boolean,",
      "}> // Check session status",
      "  - tools.browserctl.close(): Promise<void> // Close session",
      "- github (5 tools, none shown)",
      "",
      "# Session Facts",
      "",
      "- Session id: `s1`",
    ].join("\n")

    const prepared = prepareSessionMarkdown(raw)
    expect(prepared).toContain("```ts\nsearch(query: string | {")
    expect(prepared).toContain("  /** @integer @exclusiveMinimum 0 */")
    expect(prepared).toContain("#### browserctl (10 tools, 2 shown)\n\n```ts\ntools.browserctl.status(): Promise<{")
    expect(prepared).toContain("tools.browserctl.close(): Promise<void> // Close session\n```")
    expect(prepared).toContain("- **github** (5 tools, none shown)")
    expect(prepared).toContain("# Session Facts\n\n- Session id: `s1`")
  })

  test("chooses longer fences when Code Mode tool signatures contain backticks", () => {
    const raw = [
      "## Code Mode tools (call only inside `execute`)",
      "",
      "- demo (1 tool)",
      "  - tools.demo.run(): Promise<string> // Returns ```raw```",
    ].join("\n")

    const prepared = prepareSessionMarkdown(raw)
    expect(prepared).toContain("````ts\ntools.demo.run(): Promise<string> // Returns ```raw```\n````")
  })

  test("escapes literal harness XML block tags outside code while preserving inline code spans", () => {
    const raw = [
      "Inline `<user>` stays inline.",
      "Unmatched `` before <user> still preserves `<agent>` inline.",
      "Multi-backtick ``a ` <user> `` keeps inner backticks and tags untouched.",
      "Single backtick `a ``` <user> ` does not close early on triple backticks.",
      "",
      "<user>",
      "hello",
      "</user>",
      '<agent session_id="s2" title="reviewer">',
      "reply <script>alert(1)</script>",
      "</agent>",
      "```xml",
      "<user>inside fence</user>",
      "```",
    ].join("\n")

    const prepared = prepareSessionMarkdown(raw)
    expect(prepared).toContain("Inline `<user>` stays inline.")
    expect(prepared).toContain("Unmatched `` before \\<user> still preserves `<agent>` inline.")
    expect(prepared).toContain("Multi-backtick ``a ` <user> `` keeps inner backticks and tags untouched.")
    expect(prepared).toContain("Single backtick `a ``` <user> ` does not close early on triple backticks.")
    expect(prepared).toContain("\\<user>\nhello\n\\</user>")
    expect(prepared).toContain('\\<agent session_id="s2" title="reviewer">')
    expect(prepared).toContain("reply <script>alert(1)</script>")
    expect(prepared).toContain("\\</agent>")
    expect(prepared).toContain("```xml\n<user>inside fence</user>\n```")
  })
})

describe("code syntax highlighting", () => {
  test("highlights TypeScript/JavaScript tokens including JSDoc tags, comments, strings, numbers, and calls", () => {
    const source = [
      "/** @integer @exclusiveMinimum 0 */",
      "// line comment",
      'export async function run(limit: number): Promise<string> {',
      '  const msg = "ok\\n";',
      "  return format(msg, 42, 0xff);",
      "}",
    ].join("\n")

    const nodes = highlightCode("ts", source)
    expect(nodes).not.toBeNull()
    expect(flattenText(nodes)).toBe(source)
    const spans = collectSpans(nodes)
    expect(spans.some((s) => s.text === "@integer" && s.className.includes("text-chart-4/85"))).toBe(true)
    expect(spans.some((s) => s.text === "// line comment" && s.className.includes("italic"))).toBe(true)
    expect(spans.some((s) => s.text === "async" && s.className.includes("text-chart-4"))).toBe(true)
    expect(spans.some((s) => s.text === "Promise" && s.className.includes("text-chart-2"))).toBe(true)
    expect(spans.some((s) => s.text === '"ok\\n"' && s.className.includes("text-positive"))).toBe(true)
    expect(spans.some((s) => s.text === "42" && s.className.includes("text-warning"))).toBe(true)
    expect(spans.some((s) => s.text === "format" && s.className.includes("text-brand"))).toBe(true)

    expect(flattenText(highlightCode("JavaScript", source))).toBe(source)
  })

  test("highlights JSON and JSONC with comments without misclassifying commented tokens", () => {
    const json = '{"ok": true, "count": 3, "name": "demo", "empty": null}'
    const jsonNodes = highlightCode("json", json)
    expect(jsonNodes).not.toBeNull()
    expect(flattenText(jsonNodes)).toBe(json)
    const jsonSpans = collectSpans(jsonNodes)
    expect(jsonSpans.some((s) => s.text === '"ok"' && s.className.includes("text-chart-2"))).toBe(true)
    expect(jsonSpans.some((s) => s.text === "true" && s.className.includes("text-chart-4"))).toBe(true)
    expect(jsonSpans.some((s) => s.text === "3" && s.className.includes("text-warning"))).toBe(true)
    expect(jsonSpans.some((s) => s.text === '"demo"' && s.className.includes("text-positive"))).toBe(true)

    const jsonc = '{\n  // true "not-a-key": 99\n  /* block false */\n  "active": true\n}'
    const jsoncNodes = highlightCode("jsonc", jsonc)
    expect(jsoncNodes).not.toBeNull()
    expect(flattenText(jsoncNodes)).toBe(jsonc)
    const jsoncSpans = collectSpans(jsoncNodes)
    expect(jsoncSpans.some((s) => s.text === '// true "not-a-key": 99' && s.className.includes("italic"))).toBe(true)
    expect(jsoncSpans.some((s) => s.text === "/* block false */" && s.className.includes("italic"))).toBe(true)
    expect(jsoncSpans.filter((s) => s.text === "true")).toHaveLength(1)
  })

  test("highlights diff and patch headers, hunks, additions, and deletions", () => {
    const diff = ["--- a/file.ts", "+++ b/file.ts", "@@ -1,2 +1,2 @@", "-old line", "+new line", " context"].join("\n")
    const nodes = highlightCode("diff", diff)
    expect(nodes).not.toBeNull()
    expect(flattenText(nodes)).toBe(diff)
    const spans = collectSpans(nodes)
    expect(spans.some((s) => s.text.startsWith("--- a/file.ts") && s.className.includes("font-medium"))).toBe(true)
    expect(spans.some((s) => s.text.startsWith("@@ -1,2 +1,2 @@") && s.className.includes("text-chart-2"))).toBe(true)
    expect(spans.some((s) => s.text.startsWith("-old line") && s.className.includes("text-destructive"))).toBe(true)
    expect(spans.some((s) => s.text.startsWith("+new line") && s.className.includes("text-positive"))).toBe(true)
    expect(flattenText(highlightCode("patch", diff))).toBe(diff)
  })

  test("enforces HIGHLIGHT_MAX_CHARS boundary, returns null for unknown languages, and preserves malformed input verbatim", () => {
    const atLimit = "a".repeat(HIGHLIGHT_MAX_CHARS)
    const overLimit = "a".repeat(HIGHLIGHT_MAX_CHARS + 1)
    expect(highlightCode("ts", atLimit)).not.toBeNull()
    expect(flattenText(highlightCode("ts", atLimit))).toBe(atLimit)
    expect(highlightCode("ts", overLimit)).toBeNull()

    expect(highlightCode(null, "const x = 1")).toBeNull()
    expect(highlightCode("python", "x = 1")).toBeNull()
    expect(highlightCode("", "const x = 1")).toBeNull()

    const malformedTs = 'const s = "unterminated string\n/* unclosed comment with `backtick'
    const malformedTsNodes = highlightCode("ts", malformedTs)
    expect(malformedTsNodes).not.toBeNull()
    expect(flattenText(malformedTsNodes)).toBe(malformedTs)

    const malformedJsonc = '{"broken": "unclosed\n/* unclosed comment'
    const malformedJsoncNodes = highlightCode("jsonc", malformedJsonc)
    expect(malformedJsoncNodes).not.toBeNull()
    expect(flattenText(malformedJsoncNodes)).toBe(malformedJsonc)
  })
})

describe("session display preferences helpers", () => {
  test("defaults system and developer seed blocks to collapsed and counts non-default rules", () => {
    expect(DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks["system-message"]).toBe("collapse")
    expect(DEFAULT_SESSION_DISPLAY_PREFERENCES.developerComponents).toEqual({
      seed: "collapse",
      notification: "show",
      state: "show",
    })
    expect(resolveDeveloperSummaryDisplayMode(DEFAULT_SESSION_DISPLAY_PREFERENCES)).toBeNull()
    expect(countActiveSessionDisplayRules(DEFAULT_SESSION_DISPLAY_PREFERENCES)).toBe(0)
    const custom: SessionDisplayPreferences = {
      blocks: {
        ...DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks,
        "system-message": "show",
        "agent-thought": "hide",
      },
      developerComponents: {
        seed: "collapse",
        notification: "show",
        state: "hide",
      },
    }
    expect(resolveDeveloperSummaryDisplayMode(custom)).toBeNull()
    expect(countActiveSessionDisplayRules(custom)).toBe(3)

    const allCollapsedDev: SessionDisplayPreferences = {
      ...DEFAULT_SESSION_DISPLAY_PREFERENCES,
      developerComponents: { seed: "collapse", notification: "collapse", state: "collapse" },
    }
    expect(resolveDeveloperSummaryDisplayMode(allCollapsedDev)).toBe("collapse")
    expect(countActiveSessionDisplayRules(allCollapsedDev)).toBe(2)

    const allShownDev: SessionDisplayPreferences = {
      ...DEFAULT_SESSION_DISPLAY_PREFERENCES,
      developerComponents: { seed: "show", notification: "show", state: "show" },
    }
    expect(resolveDeveloperSummaryDisplayMode(allShownDev)).toBe("show")
    expect(countActiveSessionDisplayRules(allShownDev)).toBe(1)

    expect(normalizeDeveloperComponentKind("seed")).toBe("seed")
    expect(normalizeDeveloperComponentKind("notification")).toBe("notification")
    expect(normalizeDeveloperComponentKind("state")).toBe("state")
    expect(normalizeDeveloperComponentKind("transcript")).toBe("state")
    expect(normalizeDeveloperComponentKind(undefined)).toBe("state")

    const baseEntry = {
      id: "e1",
      contentId: "c1",
      position: 1,
      turnId: "r1",
      authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
      ownership: { kind: "local" as const },
      createdAt: 1,
    }
    expect(
      resolveSessionBlockDisplayMode(
        { ...baseEntry, kind: "developer-message", components: [{ id: "dc1", type: "seed", heading: "Seed", text: "a" }] },
        custom,
      ),
    ).toBe("collapse")
    expect(
      resolveSessionBlockDisplayMode(
        { ...baseEntry, kind: "developer-message", components: [{ id: "dc2", type: "notification", heading: "Note", text: "b" }] },
        custom,
      ),
    ).toBe("show")
    expect(
      resolveSessionBlockDisplayMode(
        { ...baseEntry, kind: "developer-message", components: [{ id: "dc3", type: "state", heading: "State", text: "c" }] },
        custom,
      ),
    ).toBe("hide")
  })
})

describe("global composer keyboard submit decision", () => {
  const fakeTarget = (matchingSelectors: ReadonlyArray<string>) =>
    ({
      closest: (selector: string) =>
        matchingSelectors.some((entry) => selector.includes(entry)) ? ({} as Element) : null,
    }) as unknown as EventTarget

  const fakeDoc = (hasOverlay: boolean) =>
    ({
      querySelector: () => (hasOverlay ? ({} as Element) : null),
    }) as unknown as Document

  const baseEvent = {
    key: "Enter",
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    defaultPrevented: false,
    isComposing: false,
    target: fakeTarget([]),
  }

  test("triggers on Enter and Ctrl/Cmd+Enter from non-interactive targets outside the composer", () => {
    expect(shouldTriggerGlobalComposerSubmit(baseEvent, null, fakeDoc(false), false)).toEqual({
      trigger: true,
      secondaryPressed: false,
    })
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, ctrlKey: true }, null, fakeDoc(false), false)).toEqual({
      trigger: true,
      secondaryPressed: true,
    })
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, metaKey: true }, null, fakeDoc(false), true)).toEqual({
      trigger: true,
      secondaryPressed: true,
    })
    expect(shouldTriggerGlobalComposerSubmit(baseEvent, null, null, false)).toEqual({
      trigger: true,
      secondaryPressed: false,
    })
  })

  test("blocks buttons on plain Enter while allowing Ctrl+Enter from non-link buttons", () => {
    const buttonTarget = fakeTarget(["button"])
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, target: buttonTarget }, null, fakeDoc(false), false)).toEqual({
      trigger: false,
    })
    expect(
      shouldTriggerGlobalComposerSubmit({ ...baseEvent, ctrlKey: true, target: buttonTarget }, null, fakeDoc(false), false),
    ).toEqual({
      trigger: true,
      secondaryPressed: true,
    })

    const linkTarget = fakeTarget(["a, [role='link']"])
    expect(
      shouldTriggerGlobalComposerSubmit({ ...baseEvent, ctrlKey: true, target: linkTarget }, null, fakeDoc(false), false),
    ).toEqual({
      trigger: false,
    })
  })

  test("ignores editable targets, overlays, the composer itself, and non-submit key combinations", () => {
    const composer = {} as HTMLTextAreaElement
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, target: composer }, composer, fakeDoc(false), false)).toEqual({
      trigger: false,
    })
    expect(shouldTriggerGlobalComposerSubmit(baseEvent, null, fakeDoc(true), false)).toEqual({ trigger: false })
    expect(
      shouldTriggerGlobalComposerSubmit(
        { ...baseEvent, ctrlKey: true, target: fakeTarget(["textarea"]) },
        null,
        fakeDoc(false),
        false,
      ),
    ).toEqual({ trigger: false })
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, shiftKey: true }, null, fakeDoc(false), false)).toEqual({
      trigger: false,
    })
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, altKey: true }, null, fakeDoc(false), false)).toEqual({
      trigger: false,
    })
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, metaKey: true }, null, fakeDoc(false), false)).toEqual({
      trigger: false,
    })
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, isComposing: true }, null, fakeDoc(false), false)).toEqual({
      trigger: false,
    })
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, defaultPrevented: true }, null, fakeDoc(false), false)).toEqual({
      trigger: false,
    })
    expect(shouldTriggerGlobalComposerSubmit({ ...baseEvent, key: "a" }, null, fakeDoc(false), false)).toEqual({
      trigger: false,
    })
  })
})
