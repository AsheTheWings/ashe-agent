import { describe, expect, test } from "bun:test"
import {
  buildTitleInput,
  deriveBaseSessionTitle,
  normalizeManualTitle,
  parseGeneratedTitle,
  shouldGenerateSessionTitle,
} from "../src/sessions/titles.ts"

describe("session titles", () => {
  test("deriveBaseSessionTitle uses the first non-empty line, strips headings, and truncates at word boundary", () => {
    expect(deriveBaseSessionTitle("   \n  ")).toBeNull()
    expect(deriveBaseSessionTitle("## Fix sidebar flash\nMore details")).toBe("Fix sidebar flash")
    const long = "Investigate why newly created sessions briefly appear in the Inbox section before moving to Working"
    const derived = deriveBaseSessionTitle(long)
    expect(derived).not.toBeNull()
    expect(derived!.endsWith("…")).toBe(true)
    expect(derived!.length).toBeLessThanOrEqual(61)
  })

  test("normalizeManualTitle collapses whitespace and returns null for empty input", () => {
    expect(normalizeManualTitle(null)).toBeNull()
    expect(normalizeManualTitle("   ")).toBeNull()
    expect(normalizeManualTitle("  My   Custom\nTitle  ")).toBe("My Custom Title")
  })

  test("parseGeneratedTitle handles KEEP, strips quotes/punctuation, and rejects blank output", () => {
    expect(parseGeneratedTitle("KEEP")).toEqual({ kind: "keep" })
    expect(parseGeneratedTitle("  keep. ")).toEqual({ kind: "keep" })
    expect(parseGeneratedTitle('Title: "Fix Sidebar Inbox Flash."')).toEqual({
      kind: "title",
      title: "Fix Sidebar Inbox Flash",
    })
    expect(parseGeneratedTitle("   ")).toEqual({ kind: "invalid" })
  })

  test("shouldGenerateSessionTitle fires at turn 1, 4, 10, then every 10 turns only for auto titles", () => {
    expect(shouldGenerateSessionTitle(1, "auto", 0)).toBe(true)
    expect(shouldGenerateSessionTitle(1, "auto", 1)).toBe(false)
    expect(shouldGenerateSessionTitle(2, "auto", 1)).toBe(false)
    expect(shouldGenerateSessionTitle(3, "auto", 1)).toBe(false)
    expect(shouldGenerateSessionTitle(4, "auto", 1)).toBe(true)
    expect(shouldGenerateSessionTitle(4, "auto", 4)).toBe(false)
    expect(shouldGenerateSessionTitle(9, "auto", 4)).toBe(false)
    expect(shouldGenerateSessionTitle(10, "auto", 4)).toBe(true)
    expect(shouldGenerateSessionTitle(19, "auto", 10)).toBe(false)
    expect(shouldGenerateSessionTitle(20, "auto", 10)).toBe(true)
    expect(shouldGenerateSessionTitle(1, "user", 0)).toBe(false)
    expect(shouldGenerateSessionTitle(4, "agent", 1)).toBe(false)
  })

  test("buildTitleInput includes current title only for updates and formats user/assistant turns", () => {
    const initial = buildTitleInput(null, [{ user: "Hello", assistant: "Hi there" }])
    expect(initial).toBe("User: Hello\nAssistant: Hi there")
    const update = buildTitleInput("Old Title", [{ user: "Switch to SQL", assistant: "Sure" }])
    expect(update).toContain("Current title: Old Title")
    expect(update).toContain("User: Switch to SQL")
  })
})
