import { describe, expect, test } from "bun:test"
import type { SessionSummary } from "@ashe-agent/protocol"
import { sessionDisplayTitle } from "../src/client/types.ts"
import { emptyProjection } from "../src/session/projection.ts"

const makeSession = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: "sess_1",
  sessionDir: "/tmp/sess_1",
  title: null,
  titleSource: "auto",
  agent: { sessionId: "sess_1", title: "untitled", model: { id: "openai/gpt-5", temperature: null, reasoningEffort: null } },
  selection: { title: "untitled", model: { id: "openai/gpt-5", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
  activeSelection: null,
  titleSettings: {},
  activity: "idle",
  createdAt: 1,
  lastSeq: 0,
  ...overrides,
})

const models = [{ id: "openai/gpt-5", name: "GPT-5" }] as const

describe("sessionDisplayTitle", () => {
  test("uses pending message text immediately on a fresh session before projection items arrive", () => {
    const session = makeSession()
    const projection = emptyProjection(session.id)

    expect(sessionDisplayTitle(session, projection, models, session.id, "  Fix header layout\nsecond line")).toBe(
      "Fix header layout",
    )
  })

  test("truncates long pending message text to 72 characters with an ellipsis", () => {
    const session = makeSession()
    const projection = emptyProjection(session.id)
    const longLine = "a".repeat(80)

    expect(sessionDisplayTitle(session, projection, models, session.id, longLine)).toBe(`${"a".repeat(72)}…`)
  })

  test("prefers stored title over pending message text", () => {
    const session = makeSession({ title: "Saved title" })
    const projection = emptyProjection(session.id)

    expect(sessionDisplayTitle(session, projection, models, session.id, "Pending message")).toBe("Saved title")
  })

  test("falls back to model name when no title, user message, or non-empty pending text exists", () => {
    const session = makeSession()
    const projection = emptyProjection(session.id)

    expect(sessionDisplayTitle(session, projection, models, session.id, "   \n  ")).toBe("GPT-5")
  })
})
