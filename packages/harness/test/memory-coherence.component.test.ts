import { describe, expect, test } from "bun:test"
import { toolPolicy } from "../src/agent/tools.ts"
import { MEMORY_COHERENCE_MAX_STEPS, MEMORY_COHERENCE_PROMPT } from "../src/memory/index.ts"
import { fileTools } from "../src/tools/file/index.ts"
import { callTools, configuredModel, gate, hold, ManualClock, messageText, say } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"
import { blobTool, contextHarness, windowModel } from "./support/context.ts"

const USER_DESC = " description: Durable facts, preferences, and standing context about the user"

const patchTool = (patch: string) => callTools([{ name: "file_patch", args: { patch } }])
const readTool = (path: string) => callTools([{ name: "file_read", args: { path } }])

describe("background memory coherence agent", () => {
  test("triggers after dirty compaction, skips clean compaction, receives diffs, and creates no visible session", async () => {
    const mid = windowModel("test/mid", 120_000, ["low", "high"])
    const { h, aux } = contextHarness({ models: [mid], tools: [...fileTools(), blobTool] })
    try {
      const cleanSession = h.create()
      const dirtySession = h.create()
      const initialSessions = h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM sessions").get()!.n

      // 1. Clean compaction (no memory patches in window) -> 0 coherence LLM calls.
      h.model.next(callTools([{ name: "blob", args: { tokens: 72_000 } }]), say("filled"))
      h.input(cleanSession, "fill clean")
      await h.turnsEnded(cleanSession, 1)
      h.model.next(callTools([{ name: "blob", args: { tokens: 9_000 } }]), say("compacted"), say("continued"))
      h.input(cleanSession, "rollover clean")
      await h.turnsEnded(cleanSession, 3)
      await h.hub.memoryCoherence.whenIdle()
      expect(aux.calls("memory_coherence")).toHaveLength(0)

      // 2. Dirty compaction (window patched user.md) -> coherence runs once, resolves contradiction, advances cursor.
      aux.next(
        "memory_coherence",
        patchTool(
          [
            "*** Begin Patch",
            "*** Update File: memory/user.md",
            "@@",
            "-Prefers tabs.",
            " Prefers spaces.",
            "*** End Patch",
          ].join("\n"),
        ),
        say("Resolved indentation preference contradiction."),
      )
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+Prefers tabs.\n+Prefers spaces.\n*** End Patch`),
        callTools([{ name: "blob", args: { tokens: 72_000 } }]),
        say("filled dirty"),
      )
      h.input(dirtySession, "patch and fill")
      await h.turnsEnded(dirtySession, 1)

      h.model.next(callTools([{ name: "blob", args: { tokens: 9_000 } }]), say("compacted"), say("continued"))
      h.input(dirtySession, "rollover dirty")
      await h.turnsEnded(dirtySession, 3)

      await waitFor("coherence run completes", () => (aux.calls("memory_coherence").length >= 2 ? true : undefined))
      await h.hub.memoryCoherence.whenIdle()

      const calls = aux.calls("memory_coherence")
      expect(calls).toHaveLength(2)
      expect(calls[0]!.instructions).toBe(MEMORY_COHERENCE_PROMPT.text)
      expect(calls[0]!.tools.map((t) => t.name).sort()).toEqual(["file_patch", "file_read"])
      expect(calls[0]!.reasoning?.effort).toBe("low")
      const promptInput = messageText(calls[0]!.messages[0]!)
      expect(promptInput).toContain("<current_files>")
      expect(promptInput).toContain("<revisions>")
      expect(promptInput).toContain("+Prefers tabs.")
      expect(promptInput).toContain("+Prefers spaces.")

      // Coherence edit recorded under actor_kind = 'coherence' and cursor advanced cleanly.
      expect(h.hub.sharedMemory.getFile("user.md")!.content).not.toContain("Prefers tabs.")
      expect(h.hub.sharedMemory.getFile("user.md")!.content).toContain("Prefers spaces.")
      const state = h.hub.sharedMemory.state()
      expect(state.lastVerifiedRevision).toBe(state.headRevision)
      expect(state.lastVerifiedAt).not.toBeNull()
      const revs = h.hub.sharedMemory.revisionsSince(2)
      expect(revs.at(-1)).toMatchObject({ actorKind: "coherence", op: "update", name: "user.md", sessionId: null })
      // Must NOT create any visible user session.
      expect(h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM sessions").get()!.n).toBe(initialSessions)

      // Clean no-op trigger -> 0 additional LLM calls.
      await h.hub.memoryCoherence.trigger("idle", mid.id)
      expect(aux.calls("memory_coherence")).toHaveLength(2)
    } finally {
      await h.cleanup()
    }
  })

  test("idle timer fires after delay on dirty window, resets on new input, and respects configured coherenceModel", async () => {
    const primary = configuredModel("test/primary", { contextLimit: 200_000, efforts: ["low", "high"] })
    const verifier = configuredModel("test/verifier", { contextLimit: 200_000, efforts: ["low", "medium"] })
    const clock = new ManualClock()
    const { h, aux } = contextHarness({
      models: [primary, verifier],
      tools: fileTools(),
      toolPolicy: toolPolicy(300_000, {}, clock),
      memoryOptions: { coherenceIdleMs: 1_000, coherenceModel: verifier.id },
    })
    try {
      const id = h.create({ model: primary.id })
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+Uses Linux.\n*** End Patch`),
        say("noted"),
      )
      h.input(id, "remember os")
      await h.turnsEnded(id, 1)

      // Advance 600ms (< 1000ms) -> timer has not fired yet.
      await clock.advance(600)
      expect(aux.calls("memory_coherence")).toHaveLength(0)

      // New user input cancels and resets the idle timer.
      h.model.next(say("still chatting"))
      h.input(id, "another turn")
      await h.turnsEnded(id, 2)

      // Advance 600ms again (1200ms since turn 1, only 600ms since turn 2) -> still not fired!
      await clock.advance(600)
      expect(aux.calls("memory_coherence")).toHaveLength(0)

      // Advance remaining 400ms -> fires now on configured verifier model!
      aux.next("memory_coherence", say("Verified coherent."))
      await clock.advance(400)
      await waitFor("idle coherence call", () => (aux.calls("memory_coherence").length === 1 ? true : undefined))
      await h.hub.memoryCoherence.whenIdle()

      expect(aux.calls("memory_coherence")[0]!.model).toBe(verifier.id)
      const state = h.hub.sharedMemory.state()
      expect(state.lastVerifiedRevision).toBe(state.headRevision)
    } finally {
      await h.cleanup()
    }
  })

  test("serializes concurrent triggers, refuses host paths, recovers from CAS conflicts, and preserves concurrent edits on other files", async () => {
    const { h, aux } = contextHarness({ tools: fileTools() })
    try {
      const s1 = h.create()

      // Session 1 patches user.md to make memory dirty.
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+Initial fact.\n*** End Patch`),
        say("saved"),
      )
      h.input(s1, "save")
      await h.turnsEnded(s1, 1)

      // Create Session 2 after s1 finishes so s2 starts with the updated baseline.
      const s2 = h.create()

      const started = gate()
      const release = gate()
      let activeRuns = 0
      let maxConcurrent = 0
      const gated = (then: ReturnType<typeof say>) =>
        async function* (call: any, signal: AbortSignal) {
          activeRuns += 1
          maxConcurrent = Math.max(maxConcurrent, activeRuns)
          started.open()
          try {
            yield* hold(release.promise, then)(call, signal)
          } finally {
            activeRuns -= 1
          }
        }

      // Coherence run 1:
      // Step 1 (held): tries a forbidden host path (refused) + patches user.md (will hit CAS conflict because s2 edits user.md while held!)
      // Step 2: reads memory/user.md to refresh CAS baseline
      // Step 3: reapplies patch cleanly
      // Step 4: finishes.
      aux.next(
        "memory_coherence",
        gated(
          callTools([
            { name: "file_read", args: { path: "/etc/passwd" } },
            {
              name: "file_patch",
              args: {
                patch: "*** Begin Patch\n*** Update File: memory/user.md\n@@\n Initial fact.\n+Coherence note.\n*** End Patch",
              },
            },
          ]),
        ),
        readTool("memory/user.md"),
        patchTool(
          [
            "*** Begin Patch",
            "*** Update File: memory/user.md",
            "@@",
            " Concurrent live edit.",
            "+Coherence note.",
            "*** End Patch",
          ].join("\n"),
        ),
        say("Merged safely."),
        // Run 2 (coalesced from concurrent edit to memory/ops.md!): finishes cleanly.
        say("Verified ops.md too."),
      )

      // Fire two concurrent triggers: must serialize!
      const p1 = h.hub.memoryCoherence.trigger("compaction", null)
      await started.promise
      const p2 = h.hub.memoryCoherence.trigger("idle", null)

      // While coherence run 1 is paused mid-flight, Session 2 edits user.md AND creates ops.md!
      h.model.next(
        patchTool(
          [
            "*** Begin Patch",
            "*** Update File: memory/user.md",
            "@@",
            " Initial fact.",
            "+Concurrent live edit.",
            "*** Add File: memory/ops.md",
            "+---",
            "+description: Ops runbook",
            "+---",
            "+Concurrent ops edit.",
            "*** End Patch",
          ].join("\n"),
        ),
        say("s2 updated"),
      )
      h.input(s2, "concurrent edit")
      await h.turnsEnded(s2, 1)

      // Release coherence run 1.
      release.open()
      await Promise.all([p1, p2])

      expect(maxConcurrent).toBe(1)
      // Verify step 2 saw the refused host read and the CAS conflict tool results.
      const step2Messages = aux.calls("memory_coherence")[1]!.messages.map(messageText).join("\n")
      expect(step2Messages).toContain("only reads paths inside `memory/`")
      expect(step2Messages).toContain("Conflict patching `memory/user.md`")

      // Both live edit and coherence note survived in user.md, ops.md survived, and Run 2 verified through HEAD.
      const userContent = h.hub.sharedMemory.getFile("user.md")!.content
      expect(userContent).toContain("Concurrent live edit.")
      expect(userContent).toContain("Coherence note.")
      expect(h.hub.sharedMemory.getFile("ops.md")!.content).toContain("Concurrent ops edit.")
      expect(aux.calls("memory_coherence")).toHaveLength(5)
      const finalState = h.hub.sharedMemory.state()
      expect(finalState.lastVerifiedRevision).toBe(finalState.headRevision)
    } finally {
      await h.cleanup()
    }
  })

  test("enforces the 8-step cap without advancing last_verified_revision and aborts cleanly on hub.stop()", async () => {
    const { h, aux } = contextHarness({ tools: fileTools() })
    try {
      const id = h.create()
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+Dirty.\n*** End Patch`),
        say("ok"),
      )
      h.input(id, "dirty")
      await h.turnsEnded(id, 1)
      const verifiedBefore = h.hub.sharedMemory.state().lastVerifiedRevision

      // Queue 10 consecutive tool calls: runner must stop after MEMORY_COHERENCE_MAX_STEPS (8) and leave cursor unadvanced.
      for (let i = 0; i < MEMORY_COHERENCE_MAX_STEPS + 2; i += 1) {
        aux.next("memory_coherence", readTool("memory/user.md"))
      }
      await h.hub.memoryCoherence.trigger("idle", null)
      expect(aux.calls("memory_coherence")).toHaveLength(MEMORY_COHERENCE_MAX_STEPS)
      expect(h.hub.sharedMemory.state().lastVerifiedRevision).toBe(verifiedBefore)

      // Start an in-flight held run, then stop the hub -> must abort cleanly and promptly.
      const entered = gate()
      const forever = gate()
      aux.next(
        "memory_coherence",
        async function* (call, signal) {
          entered.open()
          yield* hold(forever.promise, say("never"))(call, signal)
        },
      )
      const running = h.hub.memoryCoherence.trigger("compaction", null)
      await entered.promise
      await h.hub.stop()
      await running
      expect(h.hub.sharedMemory.state().lastVerifiedRevision).toBe(verifiedBefore)
    } finally {
      await h.cleanup()
    }
  })

  test("schedules idle coherence after dirty failed and cancelled turns", async () => {
    const clock = new ManualClock()
    const { h, aux } = contextHarness({
      tools: fileTools(),
      toolPolicy: toolPolicy(300_000, {}, clock),
      memoryOptions: { coherenceIdleMs: 1_000 },
    })
    try {
      // 1. Turn patches memory in step 1, then fails on model error in step 2 -> idle coherence still runs.
      const failedSession = h.create()
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+From failed turn.\n*** End Patch`),
        async function* () {
          throw new Error("synthetic upstream failure")
        },
      )
      h.input(failedSession, "patch then fail")
      await h.turnsEnded(failedSession, 1)

      aux.next("memory_coherence", say("Verified after failed turn."))
      await clock.advance(1_000)
      await waitFor("coherence after failed turn", () => (aux.calls("memory_coherence").length === 1 ? true : undefined))
      await h.hub.memoryCoherence.whenIdle()
      let state = h.hub.sharedMemory.state()
      expect(state.lastVerifiedRevision).toBe(state.headRevision)

      // 2. Turn patches memory in step 1, then is cancelled during step 2 -> idle coherence still runs.
      const cancelledSession = h.create()
      const step2Entered = gate()
      const step2Release = gate()
      h.model.next(
        patchTool("*** Begin Patch\n*** Update File: memory/user.md\n@@\n From failed turn.\n+From cancelled turn.\n*** End Patch"),
        async function* (call, signal) {
          step2Entered.open()
          yield* hold(step2Release.promise, say("never"))(call, signal)
        },
      )
      h.input(cancelledSession, "patch then cancel")
      await step2Entered.promise
      h.hub.cancel(cancelledSession)
      await h.turnsEnded(cancelledSession, 1)

      aux.next("memory_coherence", say("Verified after cancelled turn."))
      await clock.advance(1_000)
      await waitFor("coherence after cancelled turn", () => (aux.calls("memory_coherence").length === 2 ? true : undefined))
      await h.hub.memoryCoherence.whenIdle()
      state = h.hub.sharedMemory.state()
      expect(state.lastVerifiedRevision).toBe(state.headRevision)
    } finally {
      await h.cleanup()
    }
  })
})
