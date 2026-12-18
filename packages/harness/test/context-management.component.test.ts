import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { estimateText, type SessionEvent } from "@ashe-agent/protocol"
import { AIMessageChunk } from "@langchain/core/messages"
import { ModelCallError } from "../src/agent/model.ts"
import type { Component } from "../src/context/components.ts"
import { waitFor } from "./support/cli.ts"
import { AgentHarness, callTools, configuredModel, developerItems, failWith, gate, hold, messageText, say, sayWithoutUsage, toolResults, userItems, type Reply } from "./support/agent.ts"
import { untitledTitle } from "../src/titles/registry.ts"
import { InstructionsUnreadable } from "../src/titles/setup.ts"
import { timelinesOverhead } from "../src/context/checkpoint.ts"
import { HANDOFF_MAX_TEXT_CHARS } from "../src/context/constants.ts"
import { entryRenderer, openItems } from "../src/context/entries.ts"
import { TITLE_INITIAL_PROMPT } from "../src/sessions/titles.ts"
import { noTitles } from "../src/sessions/setup.ts"
import type { SessionSetup } from "../src/sessions/hub.ts"
import { blobTool, contextHarness, filler, publishTimelines, windowModel, type RoutedModel } from "./support/context.ts"

/** A checkpoint window of 120,000 tokens: ContextManagement starts past 80,000. */
const mid = windowModel("test/mid", 120_000)
/** A checkpoint window of 200,000 tokens: ContextManagement starts past 160,000. */
const large = windowModel("test/large", 200_000)

const bodies = (events: ReadonlyArray<SessionEvent>) => events.map((event) => event.event) as Array<any>
const ofType = (h: AgentHarness, id: string, type: string) => bodies(h.events(id)).filter((event) => event.type === type)
const runIds = (h: AgentHarness, id: string) => ofType(h, id, "TURN_STARTED").map((event) => event.runId as string)
const userRunIds = (h: AgentHarness, id: string) =>
  ofType(h, id, "TURN_STARTED").filter((event) => event.userMessageIds.length > 0).map((event) => event.runId as string)
const callText = (call: { messages: ReadonlyArray<any> }) => call.messages.map(messageText).join("\n")
const eventually = (h: AgentHarness, id: string, type: string, count = 1) =>
  waitFor(`${count} ${type}`, () => (ofType(h, id, type).length >= count ? true : undefined), 10_000)

/** Asserts that `parts` appear in `text` in this order. */
const expectInOrder = (text: string, parts: ReadonlyArray<string>) => {
  let at = -1
  for (const part of parts) {
    const next = text.indexOf(part, at + 1)
    expect({ part, found: next > at }).toEqual({ part, found: true })
    at = next
  }
}

const blob = (tokens: number, letter = "b") => callTools([{ name: "blob", args: { tokens, letter } }])
const append = (...entries: ReadonlyArray<Record<string, unknown>>) => callTools([{ name: "context_append", args: { entries } }])
/** A reply that runs `act` when its call arrives, then streams `then`. */
const doing =
  (act: () => void, then: Reply): Reply =>
  (call, signal) => {
    act()
    return then(call, signal)
  }

const note = (name: string, text: string): Component => ({ type: "notification", name, heading: name, text: `# ${name}\n\n${text}`, sources: {} })

/** Runs one turn of `text` in `id` on `replies`, waiting for it to end. */
const turn = async (h: AgentHarness, id: string, text: string, ...replies: Array<Reply>) => {
  const ended = ofType(h, id, "TURN_FINISHED").length + ofType(h, id, "TURN_ERROR").length
  h.model.next(...replies)
  h.input(id, text)
  await h.turnsEnded(id, ended + 1)
}

/** Fills most of a `mid` checkpoint window. */
const fill = async (h: AgentHarness, id: string, tokens = 73_000) => {
  await turn(h, id, "first", blob(tokens), say("first done"))
}

const NO_DESCRIPTION = "---\ntitle: Notes\n---\n"
const KEEP = "---\ndescription: Kept notes\n---\n"
const timelinesFiles = (h: AgentHarness, id: string) => {
  const dir = join(h.sessionDir(id), "timelines")
  return Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), "utf8")]))
}
const draftPath = (h: AgentHarness, id: string, name: string) => join(h.sessionDir(id), "timelines-draft", name)
const components = (h: AgentHarness, id: string, heading: string) =>
  developerItems(h.events(id)).flatMap((item) => item.components).filter((component) => component.heading === heading)

const windows = (h: AgentHarness, id: string) =>
  h.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM checkpoint_windows WHERE session_id = ?").get(id)!.n

const withContext = async (body: (h: AgentHarness, aux: RoutedModel) => Promise<void>, options: Parameters<typeof contextHarness>[0] = {}) => {
  const { h, aux } = contextHarness({ models: [mid, large], ...options })
  try {
    await body(h, aux)
  } finally {
    await h.cleanup()
  }
}

describe("ContextManagement workflows", () => {
  test("a final model-readiness failure runs no boundary auxiliary work", async () => {
    const { h, aux } = contextHarness({ auxiliaryModels: { compaction: mid.id } })
    try {
      const id = h.create({ model: null })
      h.input(id, filler(61_000))
      await h.turnsEnded(id, 1)
      expect(ofType(h, id, "TURN_ERROR")).toMatchObject([{ code: "model_unavailable" }])
      expect(h.model.calls).toEqual([])
      expect(aux.calls("compaction")).toEqual([])
      expect(h.hub.store.turns(id)).toMatchObject([{ model: null, status: "failed" }])
    } finally {
      await h.cleanup()
    }
  })

  test("a post-admission failure in a ContextManagement workflow turn ends its workflow", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      await turn(h, id, "first", blob(73_000), say("first done"))
      const hub = h.hub as unknown as {
        launchTurn: (sessionId: string, session: unknown, turn: any) => void
      }
      const launchTurn = hub.launchTurn.bind(hub)
      hub.launchTurn = (sessionId, session, turn) => {
        if (turn.contextWorkflowId !== null) throw new Error("context launch hook failed")
        launchTurn(sessionId, session, turn)
      }
      h.model.next(blob(7_000), say("must not run"))
      h.input(id, "second")
      await h.turnsEnded(id, 3)
      expect((h.hub as unknown as { context: { activeWorkflow: (sessionId: string) => unknown } }).context.activeWorkflow(id)).toBeNull()
      expect(h.hub.store.turns(id).at(-1)).toMatchObject({ status: "failed" })
      expect(h.hub.store.conversation.waiting(id)).toEqual([])
      expect(h.hub.isRunning(id)).toBe(false)
      expect(aux.calls("compaction")).toHaveLength(1)
    })
  })

  test("a ContextManagement workflow with less than the reserve left holds input, waits for a slow compaction call, and continues in a checkpoint window", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      // Fill most of the checkpoint window.
      h.model.next(blob(73_000), say("first done"))
      h.input(id, "first")
      await h.turnsEnded(id, 1)
      const slow = gate()
      aux.next("compaction", hold(slow.promise, say("<user>first</user>\n<agent>first done</agent>\n<user>second</user>")))
      h.model.next(
        blob(7_000),
        doing(() => {
          h.input(id, "held message")
          h.hub.store.conversation.addWaiting(
            id,
            { kind: "notification", inputId: "n-held", component: note("held_note", "a held notification"), trigger: "notification" },
            Date.now(),
          )
        }, append({ kind: "open", Text: "Finish the parser" }, { kind: "decision", Decision: "Use a table", Rationale: "simpler" })),
        say("Context in order."),
        say("Continuing."),
      )
      h.input(id, "second")
      await h.calls(5)
      expect(h.hub.isRunning(id)).toBe(true)
      expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(1)
      slow.open()
      await h.turnsEnded(id, 4)

      const [, second] = runIds(h, id)
      expect(ofType(h, id, "WORKFLOW_STARTED")).toEqual([{ type: "WORKFLOW_STARTED", runId: second, workflow: "context_management", trigger: "threshold" }])
      expect(callText(h.model.calls[3]!.call)).toContain("# Context Management")
      expect(ofType(h, id, "TIMELINE_ENTRY").map((event) => [event.entry.number, event.entry.kind])).toEqual([
        [1, "open"],
        [2, "decision"],
        [3, "compaction"],
      ])
      const [compacted] = aux.calls("compaction").map(callText)
      expect(aux.calls("compaction")).toHaveLength(1)
      expect(compacted).toContain("<conversation>\n<user>first</user>\n<agent>first done</agent>\n<user>second</user>\n</conversation>")
      expect(ofType(h, id, "TURN_STARTED").map((event) => event.cause)).toEqual(["user", "user", "notification", "continuation"])
      const seeded = ofType(h, id, "CHECKPOINT_WINDOW_SEEDED").map((event) => event.runId)
      expect(seeded[0]).toBeNull()
      expect(runIds(h, id)).toContain(seeded[1])
      const types = h.types(id)
      expect(types.indexOf("CHECKPOINT_WINDOW_SEEDED", types.indexOf("WORKFLOW_STARTED"))).toBeLessThan(
        bodies(h.events(id)).findIndex(
          (event) =>
            event.type === "ITEM_COMPLETED" &&
            event.item.kind === "user" &&
            event.item.parts.some((part: any) => part.kind === "text" && part.text === "held message"),
        ),
      )

      const continuation = callText(h.model.last())
      expectInOrder(continuation, [
        "# Session Facts",
        "# Session Checkpoint",
        "## Secondary Timelines",
        "## Primary Timeline",
        "[OPEN #1]\nText: Finish the parser",
        "[DECISION #2]",
        "[COMPACTION #3]\n<user>\nfirst\n</user>\n<agent>\nfirst done\n</agent>\n<user>\nsecond\n</user>",
        "## Recent Transcript",
        '<tool_call name="blob"',
        "# Continuation",
        "<user>\nheld message\n</user>",
        "a held notification",
      ])
      // The checkpoint and the continuation component form one developer message: no block closes between them.
      const seedToContinuation = continuation.slice(continuation.indexOf("# Session Checkpoint"), continuation.indexOf("# Continuation"))
      expect(seedToContinuation).not.toContain("</developer>")
      expect(continuation).not.toContain("# Context Management")
      expect(continuation).not.toContain("Context in order.")
      expect(continuation).not.toContain("first done\n</agent>\n\n## Recent")
      expect(existsSync(join(h.sessionDir(id), "timelines-draft"))).toBe(false)
      expect(h.hub.store.conversation.waiting(id)).toEqual([])
    })
  })

  test("a trim delivers a timelines trimmed component with the window's compaction entry unescaped, and filed entries reach the next checkpoint's secondary timelines", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      const summary = `Summary: ${filler(4_000, "t")}`
      aux.next("compaction", say(`<user>${summary}</user>`))
      await turn(h, id, "first", append({ kind: "open", Text: "Finish the parser" }), blob(73_000), say("first done"))
      const spoil = () => writeFileSync(draftPath(h, id, "bad.md"), NO_DESCRIPTION)
      const grow = () => {
        rmSync(draftPath(h, id, "bad.md"))
        const workflowTurn = runIds(h, id).at(-1)!
        const entries = h.hub.store.timeline.entries(id)
        const tokens = 60_000 - timelinesOverhead(id, [{ path: "timelines/work.md", description: "Parser work" }], 1) - 100
        const header = `[HANDOFF #${entries.length + 1}]\n`.length
        h.db.transaction(() => {
          h.hub.store.timeline.append(id, { runId: workflowTurn, windowPosition: 1 }, { kind: "handoff", fields: { Text: filler(tokens).slice(0, tokens * 4 - header - 2) } }, null, Date.now())
        })()
      }
      const file = () => {
        const entries = h.hub.store.timeline.entries(id)
        const render = entryRenderer(entries)
        const draft = join(h.sessionDir(id), "timelines-draft")
        writeFileSync(join(draft, "work.md"), `---\ndescription: Parser work\n---\n\n${entries.filter((entry) => entry.trimmed).map(render).join("\n\n")}\n`)
      }
      // First idle writes [COMPACTION #2] in window 1 and hits a draft validation error; second idle trims #1 and #2 and delivers #2's unescaped XML.
      await turn(
        h,
        id,
        "second",
        blob(7_000),
        doing(spoil, say("in order")),
        doing(grow, append({ kind: "open", Text: "Recorded before the trim" })),
        say("fixed"),
        doing(file, say("filed")),
        say("on"),
      )
      await h.turnsEnded(id, 4)

      const trimmed = developerItems(h.events(id)).flatMap((item) => item.components).find((component) => component.heading === "Timelines Trimmed")!
      expect(trimmed.text).toContain("trimmed entries #1 to #2")
      expect(trimmed.text).toContain(`[COMPACTION #2]\n<user>\n${summary}\n</user>`)
      expect(trimmed.text).not.toContain("&lt;user>")
      expect(ofType(h, id, "VALIDATION_FAILED")).toHaveLength(1)
      expect(readFileSync(join(h.sessionDir(id), "timelines", "work.md"), "utf8")).toContain("[OPEN #1]\nText: Finish the parser")
      expect(readFileSync(join(h.sessionDir(id), "timelines", "work.md"), "utf8")).toContain(`[COMPACTION #2]\n<user>\n${summary}\n</user>`)
      const nextWindow = callText(h.model.last())
      expectInOrder(nextWindow, [
        "# Session Checkpoint",
        "- `timelines/work.md`: Parser work",
        "1 open items are only in secondary timelines",
        "[HANDOFF #3]",
        "Text: Recorded before the trim",
        "# Continuation",
      ])
      expect(nextWindow).not.toContain("[COMPACTION #2]")
      expect(nextWindow).not.toContain("[OPEN #1]")
    })
  }, 60_000)

  test("held input starts a turn in the same checkpoint window after ContextManagement fails on compaction, research, or construction", async () => {
    const catalogs = { skills: null as string | null, codeMode: null as string | null }
    const cases = [
      { code: "compaction_failed", arrange: (aux: RoutedModel) => aux.next("compaction", failWith(new Error("down")), failWith(new Error("down"))), during: () => {} },
      { code: "compaction_failed", arrange: (aux: RoutedModel) => aux.next("compaction", say(""), say("")), during: () => {} },
      { code: "compaction_failed", arrange: (aux: RoutedModel) => aux.next("compaction", say("plain prose"), say("still plain")), during: () => {} },
      { code: "research_failed", arrange: (aux: RoutedModel) => aux.next("research", failWith(new Error("down")), failWith(new Error("down"))), during: () => {} },
      { code: "checkpoint_window_failed", arrange: () => {}, during: () => (catalogs.skills = `- \`a\`: ${"s".repeat(20_000)}`) },
    ]
    for (const failure of cases) {
      catalogs.skills = null
      await withContext(
        async (h, aux) => {
          const id = h.create({ model: mid.id })
          await fill(h, id)
          failure.arrange(aux)
          const writeResearch = () => writeFileSync(join(h.sessionDir(id), "research", "notes.md"), "---\ndescription: Notes\n---\nA finding.\n")
          let heldId = ""
          h.model.next(
            doing(writeResearch, blob(5_000)),
            doing(() => {
              heldId = h.hub.input(id, "held", "steer", h.sender).inputId
              failure.during()
            }, say("in order")),
            // The window is still full, so the held input's turn triggers ContextManagement too.
            doing(() => (catalogs.skills = null), say("in order again")),
            say("continued"),
          )
          h.input(id, "second")
          await waitFor("workflow error", () => ofType(h, id, "TURN_ERROR").length >= 1 && !h.hub.isRunning(id) ? true : undefined)
          expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "failed" })
          h.hub.sendNowWaitingInput(id, heldId)
          await h.turnsEnded(id, 5)
          expect(ofType(h, id, "TURN_ERROR")).toMatchObject([{ code: failure.code }])
          expect(ofType(h, id, "TURN_STARTED").some((event) => event.cause === "user" && event.runId !== runIds(h, id)[0])).toBe(true)
          expect(ofType(h, id, "TURN_STARTED").some((event) => event.cause === "continuation")).toBe(true)
          expect(userItems(h.events(id)).map((item) => item.text)).toEqual(["first", "second", "held"])
          expect(callText(h.model.calls[4]!.call)).toContain("<user>\nheld\n</user>")
          // The failed workflow added no checkpoint window; the held input's workflow added the second.
          expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED").map((event) => event.runId)[0]).toBeNull()
          expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(2)
          expect(windows(h, id)).toBe(2)
          if (failure.code === "compaction_failed") {
            expect(ofType(h, id, "TURN_ERROR")[0].message).toBe("the compaction call for this checkpoint window failed twice")
            const outcomes = h.db
              .query<{ outcome: string }, [string]>(
                `SELECT m.outcome FROM model_calls m
                  JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
                  JOIN contents c ON c.sha256 = r.body_ref
                  WHERE m.session_id = ? AND json_extract(c.data, '$.purpose') = 'compaction'
                  ORDER BY m.started_at`,
              )
              .all(id)
              .map((row) => row.outcome)
            expect(outcomes.filter((outcome) => outcome === "failed")).toHaveLength(2)
            expect(outcomes.filter((outcome) => outcome === "success").length).toBeGreaterThan(0)
          }
          // Two failed calls in the failed workflow, then one in the held input's.
          if (failure.code === "research_failed") expect(aux.calls("research")).toHaveLength(3)
          if (failure.code === "checkpoint_window_failed") {
            expect(ofType(h, id, "CHECKPOINT_WINDOW_FAILED")).toHaveLength(1)
            expect(runIds(h, id)).toContain(ofType(h, id, "CHECKPOINT_WINDOW_FAILED")[0].runId)
            expect(ofType(h, id, "TURN_ERROR")[0].message).toMatch(/^the next checkpoint window cannot be built: the skill catalog component is \d+ estimated tokens, over its allowance of 4000$/)
          }
        },
        { setup: { ...noTitles, catalogs: () => catalogs } },
      )
    }
  })

  test("a restart during ContextManagement settles its draft and starts its held input once recovery ends", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      await fill(h, id)
      const draft = join(h.sessionDir(id), "timelines-draft")
      let heldId = ""
      h.model.next(
        blob(5_000),
        doing(() => {
          heldId = h.hub.input(id, "held", "steer", h.sender).inputId
          writeFileSync(join(draft, "notes.md"), "---\ndescription: Notes\n---\n")
        }, hold(new Promise(() => {}))),
      )
      h.input(id, "second")
      await h.calls(4)
      // The window is still full, so the held input's turn triggers ContextManagement too.
      h.model.next(say("in order"), say("continued"))
      await h.restart()
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "interrupted" })
      h.hub.sendNowWaitingInput(id, heldId)
      // The interrupted turn ends with neither a finished nor an error event.
      await h.turnsEnded(id, 3)
      expect(ofType(h, id, "TURN_INTERRUPTED")).toHaveLength(1)
      expect(ofType(h, id, "TURN_STARTED").map((event) => event.cause)).toEqual([
        "user",
        "user",
        "notification",
        "user",
        "notification",
        "continuation",
      ])
      expect(callText(h.model.calls[4]!.call)).toContain("<user>\nheld\n</user>")
      expect(existsSync(draft)).toBe(false)
      expect(readFileSync(join(h.sessionDir(id), "timelines", "notes.md"), "utf8")).toBe("---\ndescription: Notes\n---\n")
    })
  })

  test("a restart before or after the transaction taking a waiting input neither loses nor repeats it, and keeps arrival order", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      const sender = h.sender
      // Before: the input is stored waiting, and the server stops before a turn takes it.
      h.db.transaction(() => {
        h.hub.store.conversation.addWaiting(id, { kind: "user", inputId: "u1", text: "waiting", mode: "queue", sender }, Date.now())
        h.hub.store.appendEvent(id, { type: "INPUT_WAITING", inputId: "u1", text: "waiting", mode: "queue", sender }, Date.now())
        h.hub.store.conversation.addWaiting(
          id,
          { kind: "notification", inputId: "n-later", component: note("later_note", "a later notification"), trigger: "notification" },
          Date.now(),
        )
      })()
      h.model.next(say("one"))
      await h.restart()
      await h.turnsEnded(id, 2)
      expect(userItems(h.events(id)).map((item) => item.text)).toEqual(["waiting"])
      expectInOrder(h.model.calls.slice(-2).map((entry) => callText(entry.call)).join("\n"), [
        "a later notification",
        "<user>\nwaiting\n</user>",
      ])
      // After: a turn took the input, and the server stops before its model call answers.
      const before = h.model.calls.length
      h.model.next(hold(new Promise(() => {})))
      h.input(id, "taken")
      await h.calls(before + 1)
      await h.restart()
      expect(ofType(h, id, "TURN_INTERRUPTED")).toHaveLength(1)
      expect(h.hub.store.conversation.waiting(id)).toEqual([])
      h.model.next(say("three"))
      h.input(id, "next")
      await h.turnsEnded(id, 2)
      expect(userItems(h.events(id)).map((item) => item.text)).toEqual(["waiting", "taken", "next"])
      expect(ofType(h, id, "TURN_STARTED")).toHaveLength(4)
    })
  })
})

describe("validation", () => {
  test("failed checks continue ContextManagement, and the third falls back to the earlier timelines with the trimmed entries unsorted", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      publishTimelines(h, id, { "keep.md": KEEP })
      const trimmedBody = filler(4_000, "o")
      const trimmedText = `<user>\n${trimmedBody}\n</user>`
      aux.next("compaction", say(`<user>${trimmedBody}</user>`), say("<none/>"))
      await fill(h, id)
      await turn(h, id, "second", blob(5_000), say("in order"), say("continued"))
      await h.turnsEnded(id, 4)
      const spoilAndGrow = () => {
        rmSync(draftPath(h, id, "keep.md"))
        writeFileSync(draftPath(h, id, "bad.md"), NO_DESCRIPTION)
        const workflowTurn = runIds(h, id).at(-1)!
        const tokens = 60_000 - timelinesOverhead(id, [{ path: "timelines/bad.md", description: "" }], 0) - 500
        const header = "[HANDOFF #2]\n".length
        h.db.transaction(() => {
          h.hub.store.timeline.append(id, { runId: workflowTurn, windowPosition: 2 }, { kind: "handoff", fields: { Text: filler(tokens).slice(0, tokens * 4 - header - 2) } }, null, Date.now())
        })()
      }
      await turn(h, id, "third", blob(62_000), say("third done"))
      h.model.next(blob(8_000), doing(spoilAndGrow, say("in order")), say("checked"), say("again"), say("again"), say("continued"))
      h.input(id, "fourth")
      await waitFor("window 3 settled", () => (windows(h, id) === 3 && !h.hub.isRunning(id) ? true : undefined), 10_000)
      expect(components(h, id, "Timelines Trimmed")).toHaveLength(1)
      expect(components(h, id, "Timelines Trimmed")[0]!.text).toContain("trimmed entries #1 to #1")
      const failures = ofType(h, id, "VALIDATION_FAILED")
      expect(failures.map((event) => event.attempt)).toEqual([1, 2, 3])
      expect(failures[0].violations).toEqual([
        "`timelines-draft/bad.md` has no `description:` frontmatter of 1 to 280 characters.",
        "Entry #1 is in no secondary timeline.",
      ])
      const checks = components(h, id, "Context Check Failed")
      expect(checks.map((component: any) => component.text.match(/failed check (\d) of 3/)[1])).toEqual(["1", "2"])
      expect(checks[0]!.text).toContain("- Entry #1 is in no secondary timeline.")
      const timelines = timelinesFiles(h, id)
      expect(Object.keys(timelines)).toEqual(["keep.md", "unsorted-1-1.md"])
      expect(timelines["keep.md"]).toBe(KEEP)
      expect(timelines["unsorted-1-1.md"]).toStartWith('---\ndescription: "Entries #1 to #1, trimmed during ContextManagement and not yet sorted"\n---\n\n[COMPACTION #1]\n')
      expect(timelines["unsorted-1-1.md"]).toContain(trimmedText)
      const continuation = callText(h.model.last())
      expect(continuation).toContain("with entries #1 to #1 added in `timelines/unsorted-1-1.md`")
      expect(continuation).toContain("- `timelines/unsorted-1-1.md`: Entries #1 to #1")
    })
  })

  test("a third failure with only research violations publishes the draft; without trimmed entries an invalid draft keeps the earlier timelines", async () => {
    for (const broken of ["research", "timelines"] as const) {
      await withContext(async (h) => {
        const id = h.create({ model: mid.id })
        publishTimelines(h, id, { "keep.md": KEEP })
        await fill(h, id)
        const work = () => {
          writeFileSync(draftPath(h, id, "new.md"), broken === "timelines" ? NO_DESCRIPTION : "---\ndescription: New notes\n---\n")
          if (broken === "research") writeFileSync(join(h.sessionDir(id), "research", "nodesc.md"), NO_DESCRIPTION)
        }
        h.model.next(blob(5_000), doing(work, say("checked")), say("again"), say("again"), say("continued"))
        h.input(id, "second")
        await h.turnsEnded(id, 3)
        expect(ofType(h, id, "VALIDATION_FAILED").map((event) => event.violations)).toEqual(
          Array(3).fill([
            broken === "research"
              ? "`research/nodesc.md` has no `description:` frontmatter of 1 to 280 characters."
              : "`timelines-draft/new.md` has no `description:` frontmatter of 1 to 280 characters.",
          ]),
        )
        expect(timelinesFiles(h, id)).toEqual(broken === "research" ? { "keep.md": KEEP, "new.md": "---\ndescription: New notes\n---\n" } : { "keep.md": KEEP })
        expect(callText(h.model.last())).not.toContain("unsorted")
        expect(existsSync(join(h.sessionDir(id), "timelines-draft"))).toBe(false)
      })
    }
  })

  test("a fallback keeping timelines with more secondary timelines than the draft trims further, so the next checkpoint's timelines fit", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      const description = (index: number) => `${"Long notes on one part of the work ".repeat(3)}${index}`
      const files = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`f${String(index).padStart(2, "0")}.md`, `---\ndescription: ${description(index)}\n---\n`]))
      publishTimelines(h, id, files)
      const full = Object.keys(files).map((name, index) => ({ path: `timelines/${name}`, description: description(index) }))
      const small = timelinesOverhead(id, [{ path: "timelines/bad.md", description: "" }], 0)
      expect(timelinesOverhead(id, full, 0) - small).toBeGreaterThan(1_500)
      aux.next("compaction", say(`<user>${filler(4_000, "o")}</user>`), say("<none/>"))
      await fill(h, id)
      await turn(h, id, "second", blob(5_000), say("in order"), say("continued"))
      await h.turnsEnded(id, 4)
      await turn(h, id, "third", blob(60_000), say("third done"))
      const spoilAndGrow = () => {
        for (const name of Object.keys(files)) rmSync(draftPath(h, id, name))
        writeFileSync(draftPath(h, id, "bad.md"), NO_DESCRIPTION)
        const entries = h.hub.store.timeline.entries(id)
        const render = entryRenderer(entries)
        const firstTokens = estimateText(`${render(entries[0]!)}\n\n`)
        const workflowTurn = runIds(h, id).at(-1)!
        const tokens = 60_000 - small - firstTokens - 700
        const header = "[HANDOFF #2]\n".length
        // Both entries fit beside the draft's one file, but not beside the 60 files memory keeps.
        h.db.transaction(() => {
          h.hub.store.timeline.append(id, { runId: workflowTurn, windowPosition: 2 }, { kind: "handoff", fields: { Text: filler(tokens).slice(0, tokens * 4 - header - 2) } }, null, Date.now())
        })()
      }
      h.model.next(blob(15_000), doing(spoilAndGrow, say("in order")), say("again"), say("again"), say("continued"))
      h.input(id, "fourth")
      await waitFor("window 3 settled", () => (windows(h, id) === 3 && !h.hub.isRunning(id) ? true : undefined), 10_000)
      expect(components(h, id, "Timelines Trimmed")).toEqual([])
      expect(ofType(h, id, "VALIDATION_FAILED").map((event) => event.attempt)).toEqual([1, 2, 3])
      expect(Object.keys(timelinesFiles(h, id))).toEqual([...Object.keys(files), "unsorted-1-1.md"])
      const continuation = callText(h.model.last())
      expect(continuation).toContain("- `timelines/unsorted-1-1.md`: Entries #1 to #1")
      expect(continuation).not.toContain("[COMPACTION #1]")
      expect(continuation).toContain("[HANDOFF #2]")
    })
  })

  test("a canceled ContextManagement workflow publishes a valid draft and falls back with an invalid one", async () => {
    for (const valid of [true, false]) {
      await withContext(async (h) => {
        const id = h.create({ model: mid.id })
        publishTimelines(h, id, { "keep.md": KEEP })
        await fill(h, id)
        const work = () => writeFileSync(draftPath(h, id, "new.md"), valid ? "---\ndescription: New notes\n---\n" : NO_DESCRIPTION)
        h.model.next(blob(5_000), doing(work, hold(new Promise(() => {}))))
        h.input(id, "second")
        await h.calls(4)
        const heldInput = h.hub.input(id, "held", "steer", h.sender)
        // After cancel pauses waiting inputs, sendNow starts the held message; the window is still full, so it triggers ContextManagement too.
        h.model.next(say("in order"), say("continued"))
        h.hub.cancel(id)
        await waitFor("context cancel", () =>
          ofType(h, id, "TURN_FINISHED").some((event) => event.outcome.type === "cancelled") && !h.hub.isRunning(id) ? true : undefined,
        )
        expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "cancelled" })
        h.hub.sendNowWaitingInput(id, heldInput.inputId)
        await h.turnsEnded(id, 4)
        expect(ofType(h, id, "TURN_FINISHED").some((event) => event.outcome.type === "cancelled")).toBe(true)
        expect(timelinesFiles(h, id)).toEqual(valid ? { "keep.md": KEEP, "new.md": "---\ndescription: New notes\n---\n" } : { "keep.md": KEEP })
        expect(existsSync(join(h.sessionDir(id), "timelines-draft"))).toBe(false)
        expect(ofType(h, id, "TURN_STARTED").filter((event) => event.cause === "user").length).toBeGreaterThanOrEqual(3)
        expect(ofType(h, id, "TURN_STARTED").some((event) => event.cause === "continuation")).toBe(true)
        expect(h.model.calls.some((call) => callText(call.call).includes("<user>\nheld\n</user>"))).toBe(true)
        expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(2)
      })
    }
  })

  test("a cancel while an idle waits for a slow compaction call ends ContextManagement at once, without a checkpoint window", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      await fill(h, id)
      const slow = gate()
      aux.next("compaction", hold(slow.promise, say("<user>second</user>")))
      aux.otherwise("compaction", say("<user>second and held</user>"))
      h.model.next(blob(5_000), say("in order"))
      h.input(id, "second")
      // The idle after "in order" waits for the held open-boundary call.
      await waitFor("the idle", () =>
        ofType(h, id, "ITEM_COMPLETED").filter((event) => event.item.kind === "assistant").length >= 3 ? true : undefined,
      )
      const heldInput = h.hub.input(id, "held", "steer", h.sender)
      h.model.next(say("in order"), say("continued"))
      await waitFor("the workflow", () => (h.hub.isRunning(id) ? true : undefined))
      h.hub.cancel(id)
      await waitFor("the cancel", () =>
        ofType(h, id, "TURN_FINISHED").some((event) => event.outcome.type === "cancelled") && !h.hub.isRunning(id) ? true : undefined,
      )
      expect(ofType(h, id, "TURN_FINISHED").some((event) => event.outcome.type === "cancelled")).toBe(true)
      slow.open()
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "cancelled" })
      h.hub.sendNowWaitingInput(id, heldInput.inputId)
      await h.turnsEnded(id, 4)
      const canceledRun = ofType(h, id, "TURN_FINISHED").find((event) => event.outcome.type === "cancelled").runId
      expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED").map((event) => event.runId)).not.toContain(canceledRun)
      expect(ofType(h, id, "TURN_STARTED").map((event) => event.cause)).toEqual([
        "user",
        "user",
        "notification",
        "user",
        "notification",
        "continuation",
      ])
      expect(callText(h.model.calls[4]!.call)).toContain("<user>\nheld\n</user>")
    })
  })
})

describe("the context limit", () => {
  const overflow = () => failWith(new ModelCallError("context_length_exceeded", true))
  const toolNames = (call: { tools: ReadonlyArray<{ name: string }> }) => call.tools.map((tool) => tool.name)

  test("a title's preferred maxCheckpointWindowSize applies on selection and updates at the next UserTurn", async () => {
    const wide = windowModel("test/wide", 320_000)
    const setup: SessionSetup = {
      resolve: (title) =>
        title === "small"
          ? {
              ...untitledTitle,
              key: "small",
              preferredSettings: { model: { id: wide.id }, maxCheckpointWindowSize: 256_000 },
            }
          : untitledTitle,
      userInstructions: () => null,
      catalogs: () => ({ skills: null, codeMode: null }),
      titles: () => ({
        titles: [
          {
            key: "small",
            title: "Small",
            description: null,
            preferredSettings: { model: { id: wide.id }, maxCheckpointWindowSize: 256_000 },
            titleFile: { state: "absent" },
            builtin: true,
            providerId: null,
            toolsets: [],
          },
        ],
        defaultTitle: null,
      }),
    }
    const { h } = contextHarness({ models: [wide, large], setup })
    try {
      const id = h.create({ model: wide.id })
      h.model.next(blob(215_000), say("large window"))
      h.input(id, "stay below the model window")
      await h.turnsEnded(id, 1)
      expect(ofType(h, id, "WORKFLOW_STARTED")).toEqual([])

      h.model.next(blob(10_000), say("not reached"))
      h.hub.input(id, "use the configured title window", "steer", h.sender, { selection: { title: "small" } })
      await eventually(h, id, "WORKFLOW_STARTED")
      expect(ofType(h, id, "WORKFLOW_STARTED")[0]).toMatchObject({ workflow: "context_management", trigger: "threshold" })
    } finally {
      await h.cleanup()
    }
  })

  test("ContextManagement offers and invokes only its six tools before any clearing", async () => {
    const invoked: Array<string> = []
    const dummy = (name: string) => ({
      namespace: null,
      name,
      permission: null,
      spec: { name, description: `Dummy ${name}.`, parameters: { type: "object" } },
      run: async () => {
        invoked.push(name)
        return { outcome: "success" as const, content: name }
      },
    })
    const tools = [
      blobTool,
      dummy("shell_command"),
      dummy("shell_write_stdin"),
      dummy("file_read"),
      dummy("file_patch"),
      dummy("execute"),
      dummy("session_message"),
      dummy("echo"),
    ]
    await withContext(
      async (h) => {
        const id = h.create({ model: mid.id })
        await fill(h, id)
        const before = h.model.calls.length
        const resultsBefore = toolResults(h.events(id)).length
        h.model.next(
          blob(5_000),
          callTools([
            { name: "session_message", args: {} },
            { name: "execute", args: {} },
            { name: "context_ask_question", args: {} },
            { name: "echo", args: { text: "not offered" } },
          ]),
          say("continued"),
        )
        h.input(id, "organize this context")
        await waitFor(
          "four withheld results",
          () => (toolResults(h.events(id)).length >= resultsBefore + 4 ? true : undefined),
        )
        const contextCall = h.model.calls[before + 1]!.call
        expect(contextCall.tools.map((tool) => tool.name).sort()).toEqual([
          "context_append",
          "context_get_open_items",
          "file_patch",
          "file_read",
          "shell_command",
          "shell_write_stdin",
        ])
        expect(ofType(h, id, "TOOL_RESULTS_CLEARED")).toEqual([])
        expect(invoked).toEqual([])
        expect(
          toolResults(h.events(id))
            .slice(-4)
            .every((event) => event.outcome === "failed" && event.content.includes("not offered")),
        ).toBe(true)
      },
      { tools },
    )
  })

  test("a turn at the estimated limit is cleared three times on its cleared tool set, refuses a withheld tool, and hands off", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      aux.next("handoff", say("Task:\n- the handed-off task"))
      h.model.next(
        blob(50_000),
        blob(70_000),
        callTools([{ name: "blob", args: { tokens: 1 }, id: "withheld" }]),
        overflow(),
        overflow(),
        overflow(),
        say("continued"),
      )
      h.input(id, "go")
      await h.turnsEnded(id, 2)
      const [first] = runIds(h, id)
      expect(ofType(h, id, "WORKFLOW_STARTED")).toEqual([{ type: "WORKFLOW_STARTED", runId: first, workflow: "context_management", trigger: "limit" }])
      const clearings = ofType(h, id, "TOOL_RESULTS_CLEARED")
      expect(clearings.map((event) => event.attempt)).toEqual([1, 2, 3])
      expect(clearings[0].tokensFreed).toBeGreaterThanOrEqual(50_000)
      expect(clearings[0].tokensFreed + clearings[1].tokensFreed).toBeGreaterThanOrEqual(120_000)
      expect(clearings[2].tokensFreed).toBe(0)
      const calls = h.model.calls.map(({ call }) => call)
      expect(toolNames(calls[1]!)).toContain("blob")
      for (const call of calls.slice(2, 6)) expect(toolNames(call)).toEqual(["context_append", "context_get_open_items"])
      expect(callText(calls[2]!)).toContain("This checkpoint window reached its limit")
      expect(callText(calls[2]!)).toContain("[Result cleared to free context. Run the call again if you need it.]")
      const refused = toolResults(h.events(id)).find((event) => event.toolCallId === "withheld")!
      expect(refused.content).toBe("`blob` is not offered in this request, so the call did not run.\nOffered tools: context_append, context_get_open_items.")
      const handoffs = ofType(h, id, "TIMELINE_ENTRY").filter((event) => event.entry.kind === "handoff")
      expect(handoffs).toMatchObject([{ entry: { fields: { Text: "Task:\n- the handed-off task" } } }])
      const [handoff] = aux.calls("handoff")
      expect(handoff!.maxOutputTokens).toBe(32_000)
      expect(callText(handoff!)).toContain("<transcript>\n<user>\ngo\n</user>")
      expect(callText(handoff!)).toContain("[Result cleared to free context.")
      expect(callText(handoff!)).not.toContain("# Session Facts")
      expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED").map((event) => event.runId)[0]).toBeNull()
      expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(2)
      const continuation = callText(h.model.last())
      expect(continuation).toContain(`The previous checkpoint window filled up before ContextManagement finished; \`[HANDOFF #${handoffs[0].entry.number}]\` summarizes it.`)
      expect(continuation).toContain("Task:\n- the handed-off task")
      expect(ofType(h, id, "TURN_STARTED").map((event) => event.cause)).toEqual(["user", "notification", "continuation"])
      const committed = ofType(h, id, "MODEL_CALL_COMMITTED").map((event) => event.snapshotId)
      const manifests = h.db
        .query<{ manifest_id: string }, [string]>("SELECT manifest_id FROM request_manifests WHERE session_id = ?")
        .all(id)
        .map((row) => row.manifest_id)
      expect(committed.every((boundary) => manifests.includes(boundary))).toBe(true)
      expect(manifests.length).toBeGreaterThan(committed.length)
    })
  })

  test("a provider context error starts ContextManagement on a normal turn", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      h.model.next(say("small"))
      h.input(id, "hi")
      await h.turnsEnded(id, 1)
      h.model.next(overflow(), say("in order"), say("continued"))
      h.input(id, "go")
      await h.turnsEnded(id, 3)
      expect(ofType(h, id, "WORKFLOW_STARTED")).toMatchObject([{ workflow: "context_management", trigger: "limit" }])
      expect(ofType(h, id, "TOOL_RESULTS_CLEARED")).toMatchObject([{ attempt: 1, tokensFreed: 0 }])
      expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(2)
    })
  })

  test("a failed, truncated, or oversized handoff ends the turn with an error, and the session takes input in its checkpoint window", async () => {
    const truncated: Reply = async function* () {
      yield new AIMessageChunk({ content: [{ type: "text", text: "Task:\n- cut", index: 0 }], response_metadata: { model_provider: "openai", status: "incomplete" } })
    }
    const oversized = say(`Task:\n- ${"x".repeat(HANDOFF_MAX_TEXT_CHARS)}`)
    const cases: ReadonlyArray<{ readonly handoff: Reply; readonly message: string }> = [
      { handoff: failWith(new Error("handoff model down")), message: "the handoff call failed: handoff model down" },
      { handoff: truncated, message: "the handoff call stopped at its output limit" },
      { handoff: oversized, message: "the handoff call exceeded its visible length limit" },
    ]
    for (const { handoff, message } of cases) {
      await withContext(async (h, aux) => {
        const id = h.create({ model: mid.id })
        aux.next("handoff", handoff, handoff)
        let heldId = ""
        h.model.next(
          blob(50_000),
          blob(70_000),
          doing(() => {
            heldId = h.hub.input(id, "held", "steer", h.sender).inputId
          }, overflow()),
          overflow(),
          overflow(),
          say("after the failure"),
        )
        h.input(id, "go")
        await waitFor("handoff failure", () => ofType(h, id, "TURN_ERROR").length >= 1 && !h.hub.isRunning(id) ? true : undefined)
        expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "failed" })
        h.hub.sendNowWaitingInput(id, heldId)
        await h.turnsEnded(id, 2)
        expect(ofType(h, id, "TURN_ERROR")).toMatchObject([{ code: "handoff_failed" }])
        expect(ofType(h, id, "TURN_ERROR")[0].message).toBe(message)
        expect(ofType(h, id, "TIMELINE_ENTRY").filter((event) => event.entry.kind === "handoff")).toEqual([])
        expect(ofType(h, id, "TURN_STARTED").map((event) => event.cause)).toEqual(["user", "notification", "user"])
        expect(callText(h.model.last())).toContain("<user>\nheld\n</user>")
        expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(1)
        expect(
          h.hub.store.conversation.successfulManifests(id).some((entry) => (entry.manifest as any).purpose === "handoff"),
        ).toBe(false)
      })
    }
  })

  test("a failed, truncated, or oversized handoff call retries once and builds the next checkpoint window when the retry succeeds", async () => {
    const truncated: Reply = async function* () {
      yield new AIMessageChunk({ content: [{ type: "text", text: "Task:\n- cut", index: 0 }], response_metadata: { model_provider: "openai", status: "incomplete" } })
    }
    const oversized = say(`Task:\n- ${"x".repeat(HANDOFF_MAX_TEXT_CHARS)}`)
    for (const firstAttempt of [failWith(new Error("transient")), truncated, oversized]) {
      await withContext(async (h, aux) => {
        const id = h.create({ model: mid.id })
        aux.next("handoff", firstAttempt, say("Task:\n- recovered handoff"))
        h.model.next(blob(50_000), blob(70_000), overflow(), overflow(), overflow(), say("continued"))
        h.input(id, "go")
        await h.turnsEnded(id, 3)
        expect(aux.calls("handoff")).toHaveLength(2)
        expect(ofType(h, id, "TURN_ERROR")).toEqual([])
        expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(2)
        expect(callText(h.model.last())).toContain("Task:\n- recovered handoff")
      })
    }
  })
})

describe("compaction entries", () => {
  test("a checkpoint window's dialogue is summarized once on the compaction model in order", async () => {
    await withContext(
      async (h, aux) => {
        const id = h.create({ model: mid.id })
        await turn(h, id, "one", callTools([{ name: "echo", args: { text: "step" } }]), say("reply one"))
        await turn(h, id, "two", callTools([{ name: "refuse", args: {} }]))
        h.model.next(hold(new Promise(() => {})))
        h.input(id, "three")
        await h.calls(4)
        h.hub.cancel(id)
        await h.turnsEnded(id, 3)
        await turn(h, id, "four", failWith(new Error("down")))
        h.model.next(hold(new Promise(() => {})))
        h.input(id, "five")
        await h.calls(6)
        await h.restart()
        await turn(h, id, "six", blob(73_000), say("six done"))
        await turn(h, id, "seven", blob(7_000), say("in order"), say("continued"))
        await h.turnsEnded(id, 8)
        const calls = aux.calls("compaction")
        expect(calls).toHaveLength(1)
        expect(calls[0]!.model).toBe(large.id)
        expect(calls[0]!.maxOutputTokens).toBe(32_000)
        expect(callText(calls[0]!)).toBe(
          [
            "<primary_timeline>",
            "",
            "</primary_timeline>",
            "<conversation>",
            "<user>one</user>",
            "<agent>reply one</agent>",
            "<user>two</user>",
            "<user>three</user>",
            "<user>four</user>",
            "<user>five</user>",
            "<user>six</user>",
            "<agent>six done</agent>",
            "<user>seven</user>",
            "</conversation>",
          ].join("\n"),
        )
        expect(ofType(h, id, "TIMELINE_ENTRY")).toMatchObject([
          { entry: { number: 1, kind: "compaction", fields: { Text: "<user>\nthe user's request\n</user>" } } },
        ])
        const compactionManifest = h.hub.store.conversation
          .successfulManifests(id)
          .find((entry) => (entry.manifest as any).purpose === "compaction")!.manifest as any
        const renderedAuxiliary = JSON.parse(
          Buffer.from(h.hub.store.conversation.contentBytes(compactionManifest.providerInput.contentId)!).toString("utf8"),
        )
        expect(renderedAuxiliary).toMatchObject({
          instructions: calls[0]!.instructions,
          messages: JSON.parse(JSON.stringify(calls[0]!.messages)),
          tools: [],
        })
        for (const part of compactionManifest.contributions) {
          expect(h.hub.store.conversation.contentBytes(part.rendered.contentId)).not.toBeNull()
        }
      },
      { auxiliaryModels: { compaction: large.id } },
    )
  })

  test("per-window compaction passes short single-user prompts through verbatim, skips empty continuation windows, invokes the model for long single-user prompts, and skips entries on <none/>", async () => {
    // 1. Short single unanswered user prompt (<= 6,000 chars) -> verbatim passthrough with 0 LLM calls;
    //    then continuation window with no dialogue -> 0 LLM calls and 0 new entries.
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      h.model.next(
        blob(85_000),
        say("window 1 organized"),
        // Continuation turn in window 2 has no user message and hits reserve directly.
        blob(85_000),
        say("window 2 organized"),
        say("done in window 3"),
      )
      h.input(id, "Implement the exact spec verbatim.")
      await h.turnsEnded(id, 5)
      expect(aux.calls("compaction")).toEqual([])
      expect(h.hub.store.timeline.entries(id).map((entry) => [entry.number, entry.kind, entry.fields.Text])).toEqual([
        [1, "compaction", "<user>\nImplement the exact spec verbatim.\n</user>"],
      ])
      const revision = h.db
        .query<{ prompt_revision: string | null }, [string]>("SELECT prompt_revision FROM timeline_entries WHERE session_id = ? AND number = 1")
        .get(id)!.prompt_revision
      expect(revision).toBeNull()
      expect(windows(h, id)).toBe(3)
    })

    // 2. Single unanswered user prompt over 6,000 code points invokes the compaction model,
    //    and <none/> skips creating any timeline entry.
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      aux.next("compaction", say("<none/>"))
      h.model.next(blob(85_000), say("organized"), say("continued"))
      h.input(id, "x".repeat(6_001))
      await h.turnsEnded(id, 3)
      expect(aux.calls("compaction")).toHaveLength(1)
      expect(h.hub.store.timeline.entries(id)).toEqual([])
      expect(windows(h, id)).toBe(2)
    })
  })

  test("peer direct and subscribed-final messages use session-id tags in compaction I/O and normalize to <agent session_id>", async () => {
    // 1. Short single direct peer message passes through verbatim as <agent session_id="..."> with 0 LLM calls.
    await withContext(async (h, aux) => {
      const worker = h.create({ model: mid.id })
      const coordinator = h.create({ model: mid.id })
      await turn(h, coordinator, "init", say("ready"))
      const peerRun = {
        sessionId: coordinator,
        runId: h.hub.store.turns(coordinator)[0]!.runId,
        title: "coordinator",
        modelId: mid.id,
        temperature: null,
        reasoningEffort: null,
        maxCheckpointWindowSize: null,
      } as any
      h.model.next(blob(85_000), say("organized"), say("continued"))
      h.hub.message(peerRun, { sessionId: worker, text: "Run the exact migration check." })
      await h.turnsEnded(worker, 3)
      expect(aux.calls("compaction")).toEqual([])
      expect(h.hub.store.timeline.entries(worker).map((entry) => [entry.number, entry.kind, entry.fields.Text])).toEqual([
        [1, "compaction", `<agent session_id="${coordinator}">\nRun the exact migration check.\n</agent>`],
      ])
    })

    // 2. Multi-message window with direct peer and subscribed final messages tags peers by <session-id> in I/O,
    //    skips subscribed intermediate messages, and renders surviving peer blocks as <agent session_id="...">.
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      const directPeer = h.create({ model: mid.id })
      const subPeer = h.create({ model: mid.id })
      await turn(h, directPeer, "init direct", say("direct ready"))
      await turn(h, id, "start", say("started"))
      h.hub.communication.subscribe(
        id,
        subPeer,
        true,
        id,
        h.hub.store.turns(id)[0]!.runId,
        Date.now(),
      )
      const directRun = {
        sessionId: directPeer,
        runId: h.hub.store.turns(directPeer)[0]!.runId,
        title: "reviewer",
        modelId: mid.id,
        temperature: null,
        reasoningEffort: null,
        maxCheckpointWindowSize: null,
      } as any
      h.model.next(say("noted direct"))
      h.hub.message(directRun, { sessionId: id, text: "direct finding" })
      await h.turnsEnded(id, 2)

      // Hold a turn on `id` while `subPeer` runs so subscribed intermediate + final notifications queue deterministically.
      const release = gate()
      h.model.next(hold(release.promise, say("held done")))
      h.input(id, "wait for peer")
      await waitFor("id turn running", () => (h.hub.isRunning(id) ? true : undefined))

      const intermediateWithTool: Reply = async function* () {
        yield new AIMessageChunk({
          content: [{ type: "text", text: "intermediate chatter", index: 0 }],
          tool_call_chunks: [{ type: "tool_call_chunk", index: 0, id: "call_sub_echo_1", name: "echo", args: '{"text":"ping"}' }],
          response_metadata: { model_provider: "openai" },
        })
        yield new AIMessageChunk({
          content: [],
          response_metadata: { model_provider: "openai" },
          usage_metadata: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        } as any)
      }
      h.model.next(intermediateWithTool, say("subscribed final report"))
      h.input(subPeer, "inspect")
      await h.turnsEnded(subPeer, 1)
      await waitFor("both subscribed notifications queued", () =>
        h.hub.store.conversation.waiting(id).filter((entry) => entry.kind === "notification").length >= 2 ? true : undefined,
      )

      // Release `id`, let it react to both queued notifications, then trigger ContextManagement.
      h.model.next(say("ack notifications"), blob(85_000), say("organized"), say("continued"))
      aux.next(
        "compaction",
        say(`<user>start</user>\n<${directPeer}>direct finding</${directPeer}>\n<${subPeer}>subscribed final report</${subPeer}>\n<agent>ack notifications</agent>`),
      )
      release.open()
      await waitFor("id settled after notifications", () =>
        !h.hub.isRunning(id) && h.hub.store.conversation.waiting(id).length === 0 ? true : undefined,
      )
      h.input(id, "wrap up")
      await waitFor("window 2 built", () => (windows(h, id) >= 2 ? true : undefined))
      await waitFor("id idle", () => (!h.hub.isRunning(id) ? true : undefined))
      const calls = aux.calls("compaction")
      expect(calls).toHaveLength(1)
      const payload = callText(calls[0]!)
      expect(payload).toContain(`<${directPeer}>direct finding</${directPeer}>`)
      expect(payload).toContain(`<${subPeer}>subscribed final report</${subPeer}>`)
      expect(payload).not.toContain("intermediate chatter")
      const compactionEntry = h.hub.store.timeline.entries(id).find((entry) => entry.kind === "compaction")!
      expect(compactionEntry.fields.Text).toBe(
        [
          "<user>\nstart\n</user>",
          `<agent session_id="${directPeer}">\ndirect finding\n</agent>`,
          `<agent session_id="${subPeer}">\nsubscribed final report\n</agent>`,
          "<agent>\nack notifications\n</agent>",
        ].join("\n"),
      )
    })
  }, 15_000)

  test("invalid compaction output retries once and a rewind discards a running compaction call", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      await fill(h, id)
      aux.next("compaction", say("not valid xml"), say("<user>recovered summary</user>"))
      await turn(h, id, "second", blob(5_000), say("in order"), say("continued"))
      await h.turnsEnded(id, 4)
      expect(aux.calls("compaction")).toHaveLength(2)
      expect(h.hub.store.timeline.entries(id).map((entry) => entry.fields.Text)).toEqual(["<user>\nrecovered summary\n</user>"])

      // Start another workflow with a slow compaction call, cancel, rewind past it, and release the call: its output is discarded.
      const slow = gate()
      aux.next("compaction", hold(slow.promise, say("<user>discarded</user>")))
      await turn(h, id, "third", blob(65_000), say("third done"))
      h.model.next(blob(12_000), hold(new Promise(() => {})))
      h.input(id, "fourth")
      await waitFor("workflow started", () => (ofType(h, id, "WORKFLOW_STARTED").length >= 2 ? true : undefined))
      h.hub.cancel(id)
      await waitFor("workflow canceled", () => (!h.hub.isRunning(id) ? true : undefined))
      const fourth = userRunIds(h, id).at(-1)!
      h.model.next(say("fourth again"))
      h.hub.rewind(id, fourth, "edited", h.sender)
      await waitFor("rewound turn idle", () => (!h.hub.isRunning(id) && userItems(h.events(id)).at(-1)?.text === "edited" ? true : undefined))
      slow.open()
      await turn(h, id, "fifth", say("fifth done"))
      expect(JSON.stringify(h.hub.store.timeline.entries(id))).not.toContain("discarded")
    })
  })
})

describe("history changes", () => {
  test("a rewind into an older checkpoint window reconciles every source against that window", async () => {
    const sources = { instructions: "V1", skills: "- `a`: one" }
    const setup = {
      ...noTitles,
      userInstructions: () => {
        const text = sources.instructions
        return { source: "global" as const, path: "/config/AGENTS.md", text, sha256: String(Bun.hash(text)), metadata: { dev: 0, ino: 0, size: text.length, mtimeMs: 0, ctimeMs: 0 } }
      },
      catalogs: () => ({ skills: sources.skills, codeMode: null }),
    }
    await withContext(
      async (h) => {
        const id = h.create({ model: mid.id })
        await turn(h, id, "first", blob(70_000), say("first done"))
        const change = () => {
          sources.instructions = "V2"
          sources.skills = "- `a`: two"
        }
        await turn(h, id, "second", blob(12_000), doing(change, say("in order")), say("continuing"))
        await h.turnsEnded(id, 3)
        expect(windows(h, id)).toBe(2)
        expect(callText(h.model.last())).toContain("V2")
        const second = runIds(h, id)[1]!
        h.model.next(say("rerun"))
        h.hub.rewind(id, second, undefined, h.sender)
        await h.turnsEnded(id, 2)
        expect(windows(h, id)).toBe(1)
        const rerun = callText(h.model.last())
        expectInOrder(rerun, ["V1", "first done", "# Rewind", "# User Instructions Changed", "+V2", "# Skill Catalog Changed", "- `a`: two", "<user>\nsecond\n</user>"])
        expect(rerun).not.toContain("# Session Checkpoint")
      },
      { setup },
    )
  })

  test("a rewind to a continuation turn holding user messages reruns them in its checkpoint window, and an edit replaces them", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      await fill(h, id)
      const hold2 = () => {
        h.input(id, "held one")
        h.input(id, "held two")
      }
      await turn(h, id, "second", blob(5_000), doing(hold2, say("in order")), say("continuation reply"))
      await h.turnsEnded(id, 3)
      const continuation = ofType(h, id, "TURN_STARTED").find((event) => event.cause === "continuation")!
      expect(continuation).toMatchObject({ cause: "continuation" })
      expect(continuation.userMessageIds).toHaveLength(1)
      h.model.next(say("rerun reply"))
      h.hub.rewind(id, continuation.runId, undefined, h.sender)
      await h.turnsEnded(id, 3)
      expect(windows(h, id)).toBe(2)
      const rerunStart = ofType(h, id, "TURN_STARTED").at(-1)
      expect(rerunStart).toMatchObject({ cause: "continuation" })
      const types = h.types(id)
      const rewound = types.lastIndexOf("SESSION_REWOUND")
      const waiting = bodies(h.events(id)).slice(rewound).filter((event) => event.type === "INPUT_WAITING")
      expect(waiting.map((event) => event.text)).toEqual(["held one\n\nheld two"])
      expect(rerunStart.userMessageIds).toEqual(waiting.map((event) => event.inputId))
      expectInOrder(callText(h.model.last()), ["# Session Checkpoint", "# Continuation", "# Rewind", "<user>\nheld one\n\nheld two\n</user>"])

      h.model.next(say("edited reply"))
      h.hub.rewind(id, rerunStart.runId, "edited", h.sender)
      await h.turnsEnded(id, 3)
      const edited = callText(h.model.last())
      expectInOrder(edited, ["# Continuation", "# Rewind", "<user>\nedited\n</user>"])
      expect(edited).not.toContain("held one")
      expect(ofType(h, id, "TURN_STARTED").at(-1)).toMatchObject({ cause: "continuation" })
    })
  })
})

describe("developer messages", () => {
  const sources = { instructions: "V1", mtimeMs: 0 }
  const setup = {
    ...noTitles,
    userInstructions: () => {
      const text = sources.instructions
      return {
        source: "global" as const,
        path: "/config/AGENTS.md",
        text,
        sha256: String(Bun.hash(text)),
        metadata: { dev: 0, ino: 0, size: text.length, mtimeMs: sources.mtimeMs, ctimeMs: 0 },
      }
    },
  }
  const echo = (text: string) => callTools([{ name: "echo", args: { text } }])
  const headingsOf = (h: AgentHarness, id: string, runId?: string) =>
    developerItems(h.events(id))
      .filter((item) => runId === undefined || item.turnId === runId)
      .flatMap((item) => item.components.map((component) => component.heading))

  test("state components join a steered message or a notification at a step boundary, before the user message, in arrival order", async () => {
    sources.instructions = "V1"
    sources.mtimeMs = 0
    await withContext(
      async (h) => {
        const id = h.create({ model: mid.id })
        h.model.next(
          doing(() => (sources.instructions = "V2"), echo("a")),
          doing(() => h.input(id, "steered"), echo("b")),
          doing(() => {
            sources.instructions = "V3"
            h.hub.store.conversation.addWaiting(
              id,
              { kind: "notification", inputId: "n-first", component: note("first_note", "the first notification"), trigger: "notification" },
              Date.now(),
            )
          }, echo("c")),
          doing(() => {
            sources.instructions = "V4"
            h.input(id, "late steered")
            h.hub.store.conversation.addWaiting(
              id,
              { kind: "notification", inputId: "n-second", component: note("second_note", "the second notification"), trigger: "notification" },
              Date.now(),
            )
          }, echo("d")),
          doing(() => {
            sources.mtimeMs = 1
            h.input(id, "after a touch")
          }, echo("e")),
          say("done"),
        )
        h.input(id, "go")
        await h.turnsEnded(id, 1)
        await h.turnsEnded(id, 5)
        expect(headingsOf(h, id)).toEqual(["User Instructions Changed", "first_note", "User Instructions Changed", "User Instructions Changed", "second_note"])
        const last = h.model.calls.map((call) => callText(call.call)).join("\n")
        expectInOrder(last, [
          "echoed a",
          "echoed b",
          "+V2",
          "<user>\nsteered\n</user>",
          "the first notification",
          "+V3",
          "+V4",
          "<user>\nlate steered\n</user>",
          "the second notification",
          "<user>\nafter a touch\n</user>",
        ])
        expect(headingsOf(h, id).filter((heading) => heading === "User Instructions Changed")).toHaveLength(3)
      },
      { setup },
    )
  })

  test("ContextManagement's own notifications carry no state components, and a held notification starts a turn after a cancel", async () => {
    sources.instructions = "V1"
    sources.mtimeMs = 0
    await withContext(
      async (h) => {
        const id = h.create({ model: mid.id })
        await fill(h, id)
        const during = () => {
          sources.instructions = "V2"
          writeFileSync(draftPath(h, id, "bad.md"), NO_DESCRIPTION)
          h.hub.store.conversation.addWaiting(
            id,
            { kind: "notification", inputId: "n-held-2", component: note("held_note", "a held notification"), trigger: "notification" },
            Date.now(),
          )
        }
        h.model.next(blob(5_000), doing(during, say("in order")), hold(new Promise(() => {})))
        h.input(id, "second")
        await eventually(h, id, "VALIDATION_FAILED")
        await h.calls(5)
        expect(headingsOf(h, id)).toEqual(["Context Management", "Context Check Failed", "User Instructions Changed"])
        h.model.next(say("retried"), say("in order again"), say("continued"))
        h.hub.cancel(id)
        await waitFor("context cancel", () =>
          ofType(h, id, "TURN_FINISHED").some((event) => event.outcome.type === "cancelled") && !h.hub.isRunning(id) ? true : undefined,
        )
        expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "cancelled" })
        h.hub.retry(id)
        await waitFor("held notification admitted", () =>
          ofType(h, id, "TURN_STARTED").some((event) => headingsOf(h, id, event.runId).includes("held_note")) ? true : undefined,
        )
        await waitFor("session idle", () => !h.hub.isRunning(id) ? true : undefined)
        const held = ofType(h, id, "TURN_STARTED").find((event) => headingsOf(h, id, event.runId).includes("held_note"))!
        expect(held).toMatchObject({ cause: "continuation", userMessageIds: [] })
        expect(headingsOf(h, id, held.runId)).toEqual(["Continuation", "held_note"])
      },
      { setup },
    )
  })
})

describe("questions", () => {
  const option = (label: string) => ({ label, description: `${label} described` })
  const questions = [
    { id: "store", header: "Storage", question: "Where should state live?", options: [option("SQLite (Recommended)"), option("Files")] },
    { id: "name", header: "Name", question: "What is it called?", options: [option("Ashe (Recommended)"), option("Other")] },
  ]
  const ask = (id: string, extra: Record<string, unknown> = {}) => callTools([{ name: "context_ask_question", args: { questions, ...extra }, id }])
  const result = (h: AgentHarness, id: string, toolCallId: string) => toolResults(h.events(id)).find((event) => event.toolCallId === toolCallId)
  const asked = (h: AgentHarness, id: string, count: number) =>
    waitFor(`${count} QUESTIONS_ASKED`, () => ofType(h, id, "QUESTIONS_ASKED")[count - 1], 10_000)

  test("answers become answer entries the call returns, skips are named, a message ends the wait, and only the first answer counts", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      h.model.next(ask("early", { feedback: "Noted." }), ask("first"), ask("second", { feedback: "SQLite it is." }), say("after the message"), ask("third"))
      h.input(id, "go")
      const first = await asked(h, id, 1)
      expect(result(h, id, "early")).toMatchObject({ outcome: "failed" })
      expect(result(h, id, "early")!.content).toBe("`feedback` responds to earlier questions, and this session has asked none. Call again without it.")
      expect(first).toMatchObject({ toolCallId: "first", questions })
      h.answerQuestion(id, first.questionSetId, [{ id: "store", selection: "SQLite (Recommended)", note: "Keep it local." }, { id: "name" }])
      expect(() => h.answerQuestion(id, first.questionSetId, [{ id: "store", selection: "Files" }])).toThrow("no assigned question action")
      await eventually(h, id, "QUESTIONS_ANSWERED")
      expect(ofType(h, id, "QUESTIONS_ANSWERED")).toHaveLength(1)
      const second = await asked(h, id, 2)
      expect(second.feedback).toBe("SQLite it is.")
      expect(result(h, id, "first")!.content).toBe(
        "[ANSWER #1]\nQuestion: Where should state live?\nSelection: SQLite (Recommended): SQLite (Recommended) described\nUserNote: Keep it local.\nSkipped: name",
      )
      expect(ofType(h, id, "TIMELINE_ENTRY")).toMatchObject([{ entry: { number: 1, kind: "answer" } }])
      // A queued message leaves the call waiting; a steered one ends it and joins at the next step boundary.
      h.input(id, "queued", "queue")
      expect(result(h, id, "second")).toBeUndefined()
      h.input(id, "steered")
      h.replyQuestionByMessage(id, second.questionSetId)
      await h.calls(4)
      expect(result(h, id, "second")!.content).toBe("The user replied with a message instead of answering; it follows.")
      expect(() => h.answerQuestion(id, second.questionSetId, [{ id: "store", selection: "Files" }])).toThrow("no assigned question action")
      expectInOrder(callText(h.model.calls[3]!.call), ["The user replied with a message instead of answering", "<user>\nsteered\n</user>"])
      expect(callText(h.model.calls[3]!.call)).not.toContain("queued")
      // The queued message starts the next turn once this one ends, and a cancel ends its question without entries.
      await asked(h, id, 3)
      expect(ofType(h, id, "TURN_FINISHED")).toHaveLength(2)
      h.hub.cancel(id)
      await h.turnsEnded(id, 3)
      expect(ofType(h, id, "TIMELINE_ENTRY")).toHaveLength(1)
      expect(userItems(h.events(id)).map((item) => item.text)).toEqual(["go", "steered", "queued"])
    })
  })

  test("ContextManagement refuses questions, and an answer entry outlives the clearing of tool results", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      h.model.next(ask("answered"))
      h.input(id, "go")
      const set = await asked(h, id, 1)
      h.model.next(blob(50_000), blob(70_000), say("in order"), say("continued"))
      h.answerQuestion(id, set.questionSetId, [{ id: "name", note: "Call it Ashe." }])
      await h.turnsEnded(id, 2)
      expect(ofType(h, id, "TOOL_RESULTS_CLEARED")).toHaveLength(1)
      const [first] = runIds(h, id)
      const results = h.hub.store.conversation.turnItems(id, first!).filter((item) => item.kind === "result")
      expect(results.map((item) => [item.name, item.kind === "result" && item.cleared === true])).toEqual([
        ["context_ask_question", false],
        ["blob", true],
        ["blob", false],
      ])
      expect(callText(h.model.last())).toContain("[ANSWER #1]\nQuestion: What is it called?\nUserNote: Call it Ashe.")

      // A threshold ContextManagement workflow withholds the tool from its first model call.
      await fill(h, id)
      h.model.next(blob(5_000), ask("refused"), say("in order"), say("continued"))
      h.input(id, "again")
      await h.turnsEnded(id, 5)
      expect(result(h, id, "refused")).toMatchObject({ outcome: "failed" })
      expect(result(h, id, "refused")!.content).toContain("`context_ask_question` is not offered in this request")
      const contextCall = h.model.calls.find(({ call }) =>
        call.tools.some((tool) => tool.name === "context_append") && !call.tools.some((tool) => tool.name === "echo"),
      )
      expect(contextCall?.call.tools.map((tool) => tool.name).sort()).toEqual(["context_append", "context_get_open_items"])
      expect(ofType(h, id, "QUESTIONS_ASKED")).toHaveLength(1)
    })
  })

  test("an assignment observation failure stops the turn instead of becoming a question result", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create()
      h.model.next(ask("assigned"), say("must not run"))
      const append = h.hub.store.appendEvent.bind(h.hub.store)
      h.hub.store.appendEvent = (sessionId, body, timestamp) => {
        if (body.type === "ACTION_ASSIGNED") throw new Error("injected assignment failure")
        return append(sessionId, body, timestamp)
      }
      h.input(id, "go")
      await h.turnsEnded(id, 1)
      expect(ofType(h, id, "TURN_ERROR")).toMatchObject([{ code: "state_integrity_failed" }])
      expect(result(h, id, "assigned")).toMatchObject({ outcome: "failed" })
      expect(h.model.calls).toHaveLength(1)
      expect(h.hub.isRunning(id)).toBe(false)
    } finally {
      await h.cleanup()
    }
  })

  test("a settlement observation failure rejects the question wait and stops the turn", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create()
      h.model.next(ask("settled"), say("must not run"))
      h.input(id, "go")
      const set = await asked(h, id, 1)
      const append = h.hub.store.appendEvent.bind(h.hub.store)
      h.hub.store.appendEvent = (sessionId, body, timestamp) => {
        if (body.type === "ACTION_SETTLED") throw new Error("injected question settlement failure")
        return append(sessionId, body, timestamp)
      }
      expect(() => h.replyQuestionByMessage(id, set.questionSetId)).toThrow("injected question settlement failure")
      await h.turnsEnded(id, 1)
      expect(ofType(h, id, "TURN_ERROR")).toMatchObject([{ code: "state_integrity_failed" }])
      expect(result(h, id, "settled")).toMatchObject({ outcome: "failed" })
      expect(h.model.calls).toHaveLength(1)
      expect(h.hub.isRunning(id)).toBe(false)
    } finally {
      await h.cleanup()
    }
  })
})

describe("open items", () => {
  // Long texts, so trimming them frees more than the line counting trimmed open items takes.
  const PARSER = `Write the parser for the configuration format, covering every section the schema names ${"and more".repeat(3)}`
  const BUILD = `The build fails on the generated schema step because the generator reads a stale cache ${"again".repeat(4)}`
  const DONE = `[DONE #7]\nText: Docs and build done\nResolves: #4 [OPEN] Publish the docs\nResolves: #2 [PROBLEM] ${BUILD}`
  const getOpen = (id = "open") => callTools([{ name: "context_get_open_items", args: {}, id }])
  const resultOf = (h: AgentHarness, id: string, toolCallId: string) => toolResults(h.events(id)).find((event) => event.toolCallId === toolCallId)!.content

  test("an invalid entry appends none, a done entry restates an open and a trimmed problem entry, and open items carry their marks", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      aux.next("compaction", say("<user>second</user>"))
      await turn(
        h,
        id,
        "one",
        callTools([{ name: "context_append", args: { entries: [{ kind: "open", Text: "O1" }, { kind: "open", Text: "" }] }, id: "invalid" }]),
        append(
          { kind: "open", Text: PARSER },
          { kind: "problem", Text: BUILD },
          { kind: "decision", Decision: PARSER.replace("Write", "Use"), Rationale: BUILD.replace("fails", "passes") },
          { kind: "open", Text: "Publish the docs" },
        ),
        say("one done"),
      )
      expect(resultOf(h, id, "invalid")).toBe("No entry was appended: entry 2: Text holds 0 characters, not 1 to 280.")
      expect(ofType(h, id, "TIMELINE_ENTRY").map((event) => event.entry.number)).toEqual([1, 2, 3, 4])
      await fill(h, id, 71_000)
      const held = gate()
      const file = () => {
        const entries = h.hub.store.timeline.entries(id)
        const render = entryRenderer(entries)
        writeFileSync(draftPath(h, id, "early.md"), `---\ndescription: Early work\n---\n\n${entries.filter((entry) => entry.trimmed).map(render).join("\n\n")}\n`)
      }
      h.model.next(
        blob(5_000),
        hold(held.promise, say("in order")),
        doing(file, callTools([{ name: "context_append", args: { entries: [{ kind: "done", Text: "Docs and build done", resolves: [4, 2] }] }, id: "done" }])),
        getOpen(),
        say("filed"),
        say("continued"),
      )
      h.input(id, "second")
      await waitFor("workflow started", () => (ofType(h, id, "WORKFLOW_STARTED").length >= 1 ? true : undefined))
      const second = runIds(h, id)[2]!
      const entries = h.hub.store.timeline.entries(id)
      const render = entryRenderer(entries)
      const part = (entry: (typeof entries)[number]) => estimateText(`${render(entry)}\n\n`)
      const kept = entries.slice(3).reduce((sum, entry) => sum + part(entry), 0)
      const compaction = estimateText("[COMPACTION #6]\n<user>\nsecond\n</user>\n\n")
      const done = estimateText(`${DONE}\n\n`)
      const tokens = 60_000 - timelinesOverhead(id, [{ path: "timelines/early.md", description: "Early work" }], 1) - kept - compaction - done
      const header = `[HANDOFF #${entries.length + 1}]\n`.length
      h.db.transaction(() => {
        h.hub.store.timeline.append(id, { runId: second, windowPosition: 1 }, { kind: "handoff", fields: { Text: filler(tokens).slice(0, tokens * 4 - header - 2) } }, null, Date.now())
      })()
      held.open()
      await h.turnsEnded(id, 5)
      expect(components(h, id, "Timelines Trimmed").map((component: any) => component.text.match(/entries #\d+ to #\d+/)[0])).toEqual(["entries #1 to #3"])
      expect(resultOf(h, id, "done")).toBe(DONE)
      expect(resultOf(h, id, "open")).toBe(`[OPEN #1]\nText: ${PARSER}\n(trimmed)`)
      expect(callText(h.model.last())).toContain("1 open items are only in secondary timelines; `context_get_open_items` lists them.")
    })
  })

  test("a rewind removing a done entry reopens what it resolved", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      await turn(h, id, "one", append({ kind: "open", Text: "Write the parser" }), say("noted"))
      await turn(h, id, "two", callTools([{ name: "context_append", args: { entries: [{ kind: "done", Text: "Parser written", resolves: [1] }] } }]), getOpen("none"), say("done"))
      expect(resultOf(h, id, "none")).toBe("No open items.")
      h.model.next(getOpen("again"), say("rerun"))
      h.hub.rewind(id, runIds(h, id)[1]!, undefined, h.sender)
      await h.turnsEnded(id, 2)
      expect(openItems(h.hub.store.timeline.entries(id)).map((entry) => entry.number)).toEqual([1])
      expect(resultOf(h, id, "again")).toBe("[OPEN #1]\nText: Write the parser\n(in the primary timeline)")
    })
  })
})

describe("research entries", () => {
  const notes = (description: string, body: string) => `---\ndescription: ${description}\n---\n${body}\n`
  const LONG = `${"The file now explains the parser's table layout in detail ".repeat(6)}end`

  test("research calls start with ContextManagement, and idles append one entry per created or changed file in name order", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      const research = (name: string) => join(h.sessionDir(id), "research", name)
      aux.otherwise("research", (call, signal) => {
        const text = callText(call)
        const name = /<file name="([^"]+)"/.exec(text)![1]!
        const summary = name === "old.md" && text.includes('change="changed"') ? LONG : name === "new.md" ? (text.includes("second version") ? "Second new." : "First new.") : `Created ${name}.`
        return say(summary)(call, signal)
      })
      const write = () => {
        writeFileSync(research("old.md"), notes("Old notes", "first version"))
        writeFileSync(research("gone.md"), notes("Gone notes", "soon gone"))
      }
      await turn(h, id, "one", doing(write, say("one done")))
      await fill(h, id)
      let started = 0
      h.model.next(blob(5_000), doing(() => (started = aux.calls("research").length), say("in order")), say("continued"))
      h.input(id, "second")
      await h.turnsEnded(id, 4)
      expect(started).toBe(2)
      const firstEntries = ofType(h, id, "TIMELINE_ENTRY").filter((event) => event.entry.kind === "research")
      expect(firstEntries.map((event) => event.entry.fields)).toEqual([
        { FileName: "gone.md", Change: "created", Summary: "Created gone.md." },
        { FileName: "old.md", Change: "created", Summary: "Created old.md." },
      ])
      const baseline = h.hub.store.conversation.baseline(id, 2)
      expect(baseline.map((file) => file.name)).toEqual(["gone.md", "old.md"])
      const window2Checkpoint = ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")
        .flatMap((event) => event.components)
        .filter((component: any) => component.heading === "Session Checkpoint")[0].text as string
      expect(window2Checkpoint).toContain("## Research Files")
      expect(window2Checkpoint).toContain("- `research/gone.md`: Gone notes")
      expect(window2Checkpoint).toContain("- `research/old.md`: Old notes")

      // In the next window: a change, a deletion, and a creation, then a file changed after its call.
      const change = () => {
        writeFileSync(research("old.md"), notes("Old notes", "changed version"))
        rmSync(research("gone.md"))
        writeFileSync(research("new.md"), notes("New notes", "first version"))
      }
      await turn(h, id, "third", doing(change, blob(65_000)), say("third done"))
      const before = aux.calls("research").length
      const during = () => {
        writeFileSync(research("new.md"), notes("New notes", "second version"))
        writeFileSync(draftPath(h, id, "bad.md"), NO_DESCRIPTION)
      }
      const long = () => {
        rmSync(draftPath(h, id, "bad.md"))
        const entries = h.hub.store.timeline.entries(id)
        // The long entry fits exactly beside the secondary timeline and research catalog, so every other entry is trimmed.
        const tokens =
          60_000 -
          timelinesOverhead(
            id,
            [{ path: "timelines/all.md", description: "Everything so far" }],
            0,
            [
              { path: "research/new.md", description: "New notes" },
              { path: "research/old.md", description: "Old notes" },
            ],
          )
        const header = `[HANDOFF #${entries.length + 1}]\n`.length
        const fourth = runIds(h, id).at(-1)!
        h.db.transaction(() => {
          h.hub.store.timeline.append(id, { runId: fourth, windowPosition: 2 }, { kind: "handoff", fields: { Text: filler(tokens).slice(0, tokens * 4 - header - 2) } }, null, Date.now())
        })()
      }
      const file = () => {
        const entries = h.hub.store.timeline.entries(id)
        const render = entryRenderer(entries)
        writeFileSync(draftPath(h, id, "all.md"), `---\ndescription: Everything so far\n---\n\n${entries.filter((entry) => entry.trimmed).map(render).join("\n\n")}\n`)
      }
      h.model.next(blob(10_000), doing(during, say("in order")), doing(long, say("fixed")), doing(file, say("filed")), say("continued"))
      h.input(id, "fourth")
      await h.turnsEnded(id, 7)
      const calls = aux.calls("research").slice(before).map(callText)
      expect(calls.map((text) => /<file name="([^"]+)" change="(\w+)"/.exec(text)!.slice(1))).toEqual([
        ["new.md", "created"],
        ["old.md", "changed"],
        ["new.md", "created"],
      ])
      expect(calls[0]).toContain("<deleted>gone.md</deleted>")
      expect(calls[1]).toContain("<created>new.md</created>")
      expect(calls[1]).toContain("<deleted>gone.md</deleted>")
      expect(calls[1]).toContain("-first version\n+changed version")
      const entries = ofType(h, id, "TIMELINE_ENTRY").filter((event) => event.entry.kind === "research").slice(2)
      expect(entries.map((event) => [event.entry.fields.FileName, event.entry.fields.Change])).toEqual([
        ["new.md", "created"],
        ["old.md", "changed"],
      ])
      expect(entries[0].entry.fields.Summary).toBe("Second new.")
      const cut = entries[1].entry.fields.Summary as string
      expect([...cut].length).toBeLessThanOrEqual(240)
      expect(cut).toEndWith("…")
      expect(LONG.startsWith(cut.slice(0, -1))).toBe(true)
      const trimmed = components(h, id, "Timelines Trimmed")[0]!.text as string
      expect(trimmed).toContain(`[RESEARCH #${entries[0].entry.number}]\nFileName: new.md`)
      expect(trimmed).toContain(`[RESEARCH #${entries[1].entry.number}]\nFileName: old.md`)
      expect(trimmed).not.toContain("FileName: gone.md")
      expect(h.hub.store.conversation.baseline(id, 3).map((file) => file.name)).toEqual(["new.md", "old.md"])
      const window3Checkpoint = ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")
        .flatMap((event) => event.components)
        .filter((component: any) => component.heading === "Session Checkpoint")
        .at(-1)!.text as string
      expect(window3Checkpoint).toContain("## Research Files")
      expect(window3Checkpoint).toContain("- `research/new.md`: New notes")
      expect(window3Checkpoint).toContain("- `research/old.md`: Old notes")
      expect(window3Checkpoint).not.toContain("research/gone.md")

      // A rewind removing the fourth turn keeps the second window with its baseline as its construction recorded it.
      const fourth = runIds(h, id)[5]!
      h.model.next(say("rerun"))
      h.hub.rewind(id, fourth, undefined, h.sender)
      await h.turnsEnded(id, 6)
      expect(windows(h, id)).toBe(2)
      expect(h.hub.store.conversation.baseline(id, 2)).toEqual(baseline)
    })
  })

  test("invalid research files defer research calls until fixed and ContextManagement inlines unresolved open items", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      const researchPath = join(h.sessionDir(id), "research", "audit.md")
      const writeBroken = () => writeFileSync(researchPath, "---\ndescription: QuickJS: unquoted colon\n---\nFinding.\n")
      const fixResearch = () => writeFileSync(researchPath, '---\ndescription: "QuickJS: quoted colon"\n---\nFinding.\n')
      await turn(
        h,
        id,
        "first",
        doing(writeBroken, append({ kind: "open", Text: "Finish audit" }, { kind: "problem", Text: "Parser crash" })),
        blob(73_000),
        say("first done"),
      )
      let callsAtStart = -1
      let callsAfterFirstFail = -1
      h.model.next(
        blob(7_000),
        doing(() => (callsAtStart = aux.calls("research").length), say("checked")),
        doing(() => {
          callsAfterFirstFail = aux.calls("research").length
          fixResearch()
        }, say("fixed")),
        say("continued"),
      )
      h.input(id, "second")
      await waitFor("window 2 idle", () => (windows(h, id) === 2 && !h.hub.isRunning(id) ? true : undefined), 10_000)

      const cmComponent = components(h, id, "Context Management")[0]!.text as string
      expect(cmComponent).toContain("`[OPEN #1]` Finish audit")
      expect(cmComponent).toContain("`[PROBLEM #2]` Parser crash")
      expect(cmComponent).toContain("Stop working on the user's task until the next checkpoint window begins")
      expect(cmComponent).toContain("wrap values containing `: ` or `#` in double quotes")
      expect(callsAtStart).toBe(0)
      expect(callsAfterFirstFail).toBe(0)
      expect(aux.calls("research")).toHaveLength(1)
      expect(ofType(h, id, "VALIDATION_FAILED")).toHaveLength(1)
      expect(ofType(h, id, "VALIDATION_FAILED")[0].violations[0]).toContain("its frontmatter is not valid YAML:")
      const researchEntries = ofType(h, id, "TIMELINE_ENTRY").filter((event) => event.entry.kind === "research")
      expect(researchEntries).toHaveLength(1)
      expect(researchEntries[0].entry.fields.FileName).toBe("audit.md")
    })
  })

  test("invalid research files are excluded from new window baselines and do not appear deleted to sibling research calls", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      const research = (name: string) => join(h.sessionDir(id), "research", name)
      aux.otherwise("research", (call, signal) => {
        const name = /<file name="([^"]+)"/.exec(callText(call))![1]!
        return say(`Summary for ${name}.`)(call, signal)
      })

      // Window 1: create one valid research file so it enters window 2's baseline.
      await turn(h, id, "seed valid", doing(() => writeFileSync(research("existing.md"), notes("Existing", "original body")), blob(73_000)), say("seeded"))
      h.model.next(blob(7_000), say("organized"), say("continued"))
      h.input(id, "roll over to window 2")
      await waitFor("window 2 idle", () => (windows(h, id) === 2 && !h.hub.isRunning(id) ? true : undefined), 10_000)
      expect(h.hub.store.conversation.baseline(id, 2).map((file) => file.name)).toEqual(["existing.md"])

      // Window 2: corrupt existing.md's frontmatter, add an invalid new file broken.md, and add valid sibling.md.
      // Fail validation three times so fallback constructs window 3 while broken.md and existing.md remain invalid.
      const beforeW2 = aux.calls("research").length
      const mutateResearch = () => {
        writeFileSync(research("existing.md"), "---\ndescription: Broken: unquoted\n---\nupdated body\n")
        writeFileSync(research("broken.md"), "---\ndescription: New: unquoted\n---\nFull brand-new research body.\n")
        writeFileSync(research("sibling.md"), notes("Sibling", "sibling body"))
      }
      await turn(h, id, "mutate", doing(mutateResearch, blob(65_000)), say("mutated"))
      h.model.next(blob(15_000), say("try 1"), say("try 2"), say("try 3"), say("continued in window 3"))
      h.input(id, "trigger fallback")
      await waitFor("window 3 idle", () => (windows(h, id) === 3 && !h.hub.isRunning(id) ? true : undefined), 10_000)

      // sibling.md's research call must not list temporarily-invalid existing.md as deleted.
      const siblingCalls = aux.calls("research").slice(beforeW2).map(callText)
      expect(siblingCalls).toHaveLength(1)
      expect(siblingCalls[0]).toContain('<file name="sibling.md" change="created">')
      expect(siblingCalls[0]).not.toContain("<deleted>existing.md</deleted>")
      // Window 3's baseline excludes un-summarized broken.md and keeps existing.md at its prior valid digest.
      const w2Existing = h.hub.store.conversation.baseline(id, 2).find((file) => file.name === "existing.md")!
      const w3Baseline = h.hub.store.conversation.baseline(id, 3)
      expect(w3Baseline.map((file) => file.name).sort()).toEqual(["existing.md", "sibling.md"])
      expect(w3Baseline.find((file) => file.name === "existing.md")!.sha256).toBe(w2Existing.sha256)

      // Window 3: fix both broken.md and existing.md; broken.md must arrive as change="created" with full body,
      // and existing.md as change="changed" diffed against its original valid body.
      const beforeW3 = aux.calls("research").length
      const fixAll = () => {
        writeFileSync(research("broken.md"), '---\ndescription: "New: quoted"\n---\nFull brand-new research body.\n')
        writeFileSync(research("existing.md"), '---\ndescription: "Existing: fixed"\n---\nupdated body\n')
      }
      await turn(h, id, "fix", doing(fixAll, blob(65_000)), say("fixed"))
      h.model.next(blob(15_000), say("organized w3"), say("continued in window 4"))
      h.input(id, "roll over to window 4")
      await waitFor("window 4 idle", () => (windows(h, id) === 4 && !h.hub.isRunning(id) ? true : undefined), 10_000)

      const w3Calls = aux.calls("research").slice(beforeW3).map(callText)
      const brokenCall = w3Calls.find((text) => text.includes('<file name="broken.md"'))!
      const existingCall = w3Calls.find((text) => text.includes('<file name="existing.md"'))!
      expect(brokenCall).toContain('<file name="broken.md" change="created">')
      expect(brokenCall).toContain("Full brand-new research body.")
      expect(existingCall).toContain('<file name="existing.md" change="changed">')
      expect(existingCall).toContain("-original body\n+updated body")
    })
  })
})

describe("auxiliary models", () => {
  test("session title generation uses the model's lowest auxiliary effort", async () => {
    const thinker = configuredModel("test/thinker", {
      contextLimit: 400_000,
      efforts: ["none", "minimal", "low", "high"],
      settings: { maxCheckpointWindowSize: 120_000, reasoningEffort: "high" },
    })
    const seenTitleCalls: Array<any> = []
    let h: AgentHarness | undefined
    h = new AgentHarness({
      models: [thinker],
      autoTitle: true,
      port: {
        stream: (call, signal) => {
          if (call.instructions === TITLE_INITIAL_PROMPT.text) {
            seenTitleCalls.push(call)
            return say("Refactor Auth")(call, signal)
          }
          return h!.model.stream(call, signal)
        },
      },
    })
    try {
      const id = h.create({ model: thinker.id, reasoningEffort: "high" })
      h.model.next(say("Done."))
      h.input(id, "Refactor auth middleware")
      await h.turnsEnded(id, 1)
      await waitFor("auto title call", () => (seenTitleCalls.length >= 1 ? true : undefined), 5_000)
      expect(seenTitleCalls[0]).toMatchObject({ model: thinker.id, reasoning: { effort: "low", summary: "auto" } })
    } finally {
      await h.cleanup()
    }
  })
  test("auxiliary calls always use the model's lowest auxiliary effort rather than the main turn's or model entry's effort", async () => {
    const thinker = configuredModel("test/thinker", {
      contextLimit: 400_000,
      efforts: ["low", "high", "max"],
      settings: { maxCheckpointWindowSize: 120_000, reasoningEffort: "max" },
    })
    const helper = configuredModel("test/helper", { contextLimit: 400_000, efforts: ["minimal", "medium"], settings: { reasoningEffort: "medium" } })
    const helperDefault = configuredModel("test/helper-default", { contextLimit: 400_000, efforts: ["none", "minimal", "high"] })
    const cases = [
      { auxiliaryModels: { compaction: thinker.id }, expected: { model: thinker.id, reasoning: { effort: "low", summary: "auto" } } },
      { auxiliaryModels: { compaction: helper.id }, expected: { model: helper.id, reasoning: { effort: "minimal", summary: "auto" } } },
      { auxiliaryModels: { compaction: helperDefault.id }, expected: { model: helperDefault.id, reasoning: { effort: "minimal", summary: "auto" } } },
      { auxiliaryModels: {}, expected: { model: thinker.id, reasoning: { effort: "low", summary: "auto" } } },
    ]
    for (const scenario of cases) {
      await withContext(
        async (h, aux) => {
          const id = h.create({ model: thinker.id, reasoningEffort: "high" })
          await turn(h, id, "first", blob(73_000), say("first done"))
          await turn(h, id, "second", blob(7_000), say("in order"), say("continued"))
          await h.turnsEnded(id, 4)
          expect(h.model.last().reasoning).toEqual({ effort: "high", summary: "auto" })
          const [compaction] = aux.calls("compaction")
          expect(compaction).toMatchObject(scenario.expected)
        },
        { models: [thinker, helper, helperDefault], auxiliaryModels: scenario.auxiliaryModels },
      )
    }
  })
})

describe("later checkpoint windows", () => {
  test("a later seed renders changed instructions, catalogs, and facts in full, and keeps the known instructions over an unreadable file", async () => {
    let clock = Date.UTC(2026, 9, 1, 12)
    const sources = { instructions: "V1 instructions", readable: true, skills: "- `a`: one" }
    const setup = {
      ...noTitles,
      userInstructions: () => {
        if (!sources.readable) throw new InstructionsUnreadable("/config/AGENTS.md", "permission denied")
        const text = sources.instructions
        return { source: "global" as const, path: "/config/AGENTS.md", text, sha256: String(Bun.hash(text)), metadata: { dev: 0, ino: 0, size: text.length, mtimeMs: 0, ctimeMs: 0 } }
      },
      catalogs: () => ({ skills: sources.skills, codeMode: null }),
    }
    await withContext(
      async (h) => {
        const id = h.create({ model: mid.id })
        await fill(h, id)
        const change = () => {
          sources.instructions = "V2 instructions"
          sources.skills = "- `a`: two"
          clock += 3 * 86_400_000
        }
        await turn(h, id, "second", blob(5_000), doing(change, say("in order")), say("continued"))
        await h.turnsEnded(id, 3)
        const second = callText(h.model.last())
        expectInOrder(second, ["V2 instructions", "- `a`: two", "# Session Facts", "2026-10-04", "# Session Checkpoint", "# Continuation"])
        expect(second).not.toContain("V1 instructions")
        expect(second).not.toContain("Changed")

        // The second window starts with the recent transcript, so less fills it.
        await turn(h, id, "third", blob(65_000), say("third done"))
        await turn(h, id, "fourth", blob(12_000), doing(() => (sources.readable = false), say("in order")), say("continued"))
        await h.turnsEnded(id, 6)
        // The construction reports the unreadable file, and so does the continuation turn's reconciliation.
        const errors = ofType(h, id, "SESSION_ERROR")
        expect(errors.map((event) => event.code)).toEqual(["user_instructions_unreadable", "user_instructions_unreadable"])
        expect(errors.every((event) => runIds(h, id).includes(event.runId))).toBe(true)
        expect(errors[0].message).toBe("the user instructions file /config/AGENTS.md is refused: permission denied; the known user instructions stay")
        expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(3)
        expect(callText(h.model.last())).toContain("V2 instructions")
      },
      { setup, now: () => clock },
    )
  })
})

describe("provider token usage and ContextManagement trigger", () => {
  test("a model call without provider token stats is discarded and fails the turn with missing_usage", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      h.model.next(sayWithoutUsage("no usage here"))
      h.input(id, "hello")
      await h.turnsEnded(id, 1)
      expect(ofType(h, id, "MODEL_CALL_DISCARDED")).toHaveLength(1)
      expect(ofType(h, id, "TURN_ERROR")).toMatchObject([{ code: "missing_usage" }])
    })
  })

  test("provider-reported usage drives the ContextManagement threshold even when local text is small", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      // mid has maxCheckpointWindowSize = 120_000, reserve = 40_000 => triggers past 80_000.
      h.model.next(say("first", { inputTokens: 82_000, outputTokens: 500 }))
      h.input(id, "small text")
      await h.turnsEnded(id, 1)
      expect(ofType(h, id, "WORKFLOW_STARTED")).toEqual([])
      expect(h.hub.observe(id).checkpointWindow.checkpointWindowSize).toBeGreaterThanOrEqual(82_500)

      // Next turn's pre-call check uses provider anchor (82_500 + delta) > 80_000 => starts ContextManagement.
      h.model.next(say("organized"), say("continued"))
      h.input(id, "next message")
      await h.turnsEnded(id, 3)
      expect(ofType(h, id, "WORKFLOW_STARTED")).toMatchObject([{ workflow: "context_management", trigger: "threshold" }])
      expect(ofType(h, id, "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(2)
    })
  })

  test("developer-only continuation turn emits exactly one Continuation component", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      await fill(h, id)
      await turn(h, id, "second", blob(5_000), say("in order"), say("continued"))
      await h.turnsEnded(id, 3)
      const continuationRun = ofType(h, id, "TURN_STARTED").find((event) => event.cause === "continuation")!
      expect(continuationRun.userMessageIds).toEqual([])
      const devComponents = developerItems(h.events(id))
        .filter((item) => item.turnId === continuationRun.runId)
        .flatMap((item) => item.components)
      expect(devComponents.filter((component: any) => component.heading === "Continuation")).toHaveLength(1)
      const continuationText = callText(h.model.last())
      expect(continuationText.match(/# Continuation/g)).toHaveLength(1)
    })
  })

  test("single-call provider input spike does not prematurely trigger ContextManagement, while a sustained jump does", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      // Call 1 establishes baseline (~10k). Call 2 spikes to 95k (> 80k threshold) with tiny delta -> ignored.
      await turn(h, id, "one", say("r1", { inputTokens: 10_000, outputTokens: 200 }))
      await turn(h, id, "two", say("r2", { inputTokens: 95_000, outputTokens: 200 }))
      // Call 3 must run normally (no ContextManagement) and return to normal usage.
      await turn(h, id, "three", say("r3", { inputTokens: 12_000, outputTokens: 200 }))
      expect(ofType(h, id, "WORKFLOW_STARTED")).toEqual([])

      // Two consecutive elevated calls confirm the jump and trigger ContextManagement on the following call.
      await turn(h, id, "four", say("r4", { inputTokens: 90_000, outputTokens: 200 }))
      await turn(h, id, "five", say("r5", { inputTokens: 91_000, outputTokens: 200 }))
      h.model.next(say("in order"), say("continued"))
      h.input(id, "six")
      await h.turnsEnded(id, 7)
      expect(ofType(h, id, "WORKFLOW_STARTED")).toMatchObject([{ workflow: "context_management", trigger: "threshold" }])
    })
  })

  test("post-clearing checkpointWindowSize preserves observed tokenizer calibration ratio and prevents overflow", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      // Establish a ~1.5x provider/local ratio across committed calls before clearing.
      // mid maxCheckpointWindowSize = 120_000.
      // Total clearable = 30k + 14k + 65k = 109k. Clearing #1 targets ceil(0.25 * 109k) = 27.25k,
      // clearing only the first 30k blob and leaving ~85.5k local (< 120k raw, but ~85.5k * 1.5 = ~128k >= 120k).
      // Calibrated post-clearing accounting therefore triggers clearing #2 automatically before sending the call!
      h.model.next(
        callTools([{ name: "blob", args: { tokens: 30_000, letter: "a" } }], { inputTokens: 9_800, outputTokens: 200 }),
        callTools([{ name: "blob", args: { tokens: 14_000, letter: "b" } }], { inputTokens: 54_500, outputTokens: 200 }),
        callTools([{ name: "blob", args: { tokens: 65_000, letter: "c" } }], { inputTokens: 75_500, outputTokens: 200 }),
        say("in order", { inputTokens: 4_500, outputTokens: 100 }),
        say("continued"),
      )
      h.input(id, "go")
      await h.turnsEnded(id, 2)
      expect(ofType(h, id, "WORKFLOW_STARTED")).toMatchObject([{ workflow: "context_management", trigger: "limit" }])
      expect(ofType(h, id, "TOOL_RESULTS_CLEARED").map((event) => event.attempt)).toEqual([1, 2])
      const anchor = h.hub.store.conversation.latestCommittedCallAnchor(id, 1)!
      expect(anchor.calibrationRatio).toBeGreaterThan(1.4)
      expect(anchor.calibrationRatio).toBeLessThanOrEqual(2)
    })
  })

  test("observe().checkpointWindowSize drops after tool results are cleared instead of counting cleared results whole", async () => {
    await withContext(async (h) => {
      const id = h.create({ model: mid.id })
      let sizeAfterClearing = -1
      // Establish a ~1.5x ratio while staying below the 80k threshold, then cross 120k with a 65k blob so
      // clearings #1 and #2 clear the 30k + 14k + 65k blobs. Before the cleared-context call commits,
      // observe().checkpointWindowSize must count only cleared placeholders (well under 30k), not ~115k * 1.5.
      h.model.next(
        callTools([{ name: "blob", args: { tokens: 30_000, letter: "a" } }], { inputTokens: 9_800, outputTokens: 200 }),
        callTools([{ name: "blob", args: { tokens: 14_000, letter: "b" } }], { inputTokens: 54_500, outputTokens: 200 }),
        callTools([{ name: "blob", args: { tokens: 65_000, letter: "c" } }], { inputTokens: 75_500, outputTokens: 200 }),
        doing(() => {
          sizeAfterClearing = h.hub.observe(id).checkpointWindow.checkpointWindowSize
        }, say("in order", { inputTokens: 4_500, outputTokens: 100 })),
        say("continued"),
      )
      h.input(id, "go")
      await h.turnsEnded(id, 2)
      expect(ofType(h, id, "TOOL_RESULTS_CLEARED").map((event) => event.attempt)).toEqual([1, 2])
      expect(sizeAfterClearing).toBeGreaterThan(0)
      expect(sizeAfterClearing).toBeLessThan(30_000)
    })
  })

  test("auxiliary model calls persist provider token usage without perturbing the checkpoint window anchor", async () => {
    await withContext(async (h, aux) => {
      const id = h.create({ model: mid.id })
      writeFileSync(join(h.sessionDir(id), "research", "notes.md"), "---\ndescription: Architecture findings\n---\n\nDetails.\n")
      aux.next(
        "research",
        say("Captured architecture findings.", { inputTokens: 900, outputTokens: 30, cachedTokens: 200, reasoningTokens: 5 }),
      )
      aux.next(
        "compaction",
        say("stray invalid text", { inputTokens: 1_100, outputTokens: 20, cachedTokens: 300, reasoningTokens: 10 }),
        say("<user>first</user>\n<agent>done</agent>", { inputTokens: 1_200, outputTokens: 40, cachedTokens: 600, reasoningTokens: 15 }),
      )
      // Trigger ContextManagement via provider-reported usage (82,500 > 80,000 threshold).
      h.model.next(
        say("done", { inputTokens: 82_000, outputTokens: 500, cachedTokens: 40_000, reasoningTokens: 50 }),
        say("in order", { inputTokens: 83_000, outputTokens: 100, cachedTokens: 50_000, reasoningTokens: 25 }),
        say("continued", { inputTokens: 5_000, outputTokens: 80, cachedTokens: 1_000, reasoningTokens: 10 }),
      )
      h.input(id, "first")
      await h.turnsEnded(id, 1)
      h.input(id, "second")
      await h.turnsEnded(id, 3)

      // Auxiliary rows (including rejected retry attempt) persisted their provider usage.
      const rows = h.db
        .query<{
          outcome: string
          provider_input_tokens: number | null
          provider_output_tokens: number | null
          provider_total_tokens: number | null
          provider_cached_tokens: number | null
          provider_reasoning_tokens: number | null
          body: Uint8Array
        }, [string]>(
          `SELECT m.outcome, m.provider_input_tokens, m.provider_output_tokens, m.provider_total_tokens,
                  m.provider_cached_tokens, m.provider_reasoning_tokens, c.data AS body
            FROM model_calls m
            JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
            JOIN contents c ON c.sha256 = r.body_ref
            WHERE m.session_id = ?
            ORDER BY m.started_at ASC, m.rowid ASC`,
        )
        .all(id)
      const auxRows = rows
        .map((row) => ({ ...row, parsed: JSON.parse(Buffer.from(row.body).toString("utf8")) as { purpose?: string } }))
        .filter((row) => row.parsed.purpose !== undefined)
      expect(auxRows.map((row) => [
        row.parsed.purpose,
        row.outcome,
        row.provider_input_tokens,
        row.provider_output_tokens,
        row.provider_total_tokens,
        row.provider_cached_tokens,
        row.provider_reasoning_tokens,
      ])).toEqual([
        ["research", "success", 900, 30, 930, 200, 5],
        ["compaction", "failed", 1_100, 20, 1_120, 300, 10],
        ["compaction", "success", 1_200, 40, 1_240, 600, 15],
      ])

      // Session providerUsage totals include main + ContextManagement + all auxiliary attempts.
      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 82_000 + 83_000 + 5_000 + 900 + 1_100 + 1_200,
        outputTokens: 500 + 100 + 80 + 30 + 20 + 40,
        cachedTokens: 40_000 + 50_000 + 1_000 + 200 + 300 + 600,
        reasoningTokens: 50 + 25 + 10 + 5 + 10 + 15,
        cacheMeasuredInputTokens: 82_000 + 83_000 + 5_000 + 900 + 1_100 + 1_200,
        modelCalls: 6,
        rewindCount: 0,
      })

      // Window 1's checkpoint anchor ignores auxiliary manifests (900/1200) and stays anchored on window 1's checkpoint call.
      const anchor = h.hub.store.conversation.latestCommittedCallAnchor(id, 1)!
      expect(anchor.providerInputTokens).toBe(83_000)
      expect(anchor.providerOutputTokens).toBe(100)
    })
  })
})
