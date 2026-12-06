import { describe, expect, test } from "bun:test"
import type { SessionEvent } from "@ashe-agent/protocol"
import { AgentHarness, callTools, say } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"

const ofType = <T extends SessionEvent["event"]["type"]>(h: AgentHarness, id: string, type: T) =>
  h.events(id).flatMap((event) =>
    event.event.type === type ? [event.event as Extract<SessionEvent["event"], { type: T }>] : [],
  )

const questions = [
  {
    id: "store",
    header: "Storage",
    question: "Where?",
    options: [
      { label: "SQLite (Recommended)", description: "One file." },
      { label: "Files", description: "Plain files." },
    ],
  },
]

describe("session-owned client action availability", () => {
  test("questions stay pending without a subscriber, surface in observe, and deliver when a client attaches", async () => {
    const h = new AgentHarness({ clientActions: false })
    try {
      const id = h.create()
      h.model.next(callTools([{ name: "context_ask_question", args: { questions } }]), say("continued"))
      h.input(id, "go")
      const pending = await waitFor("pending question action", () => {
        const list = h.hub.observe(id).pendingActions
        return list.length === 1 ? list[0] : undefined
      })
      expect(pending.name).toBe("questions.answer")
      expect(h.hub.observe(id).attention).toHaveLength(1)

      // Attaching a subscriber later receives the pending action and can answer it.
      h.attachClient(id)
      const [asked] = ofType(h, id, "QUESTIONS_ASKED")
      h.answerQuestion(id, asked!.questionSetId, [{ id: "store", selection: "SQLite (Recommended)" }])
      await h.turnsEnded(id, 1)
      expect(h.hub.observe(id).pendingActions).toEqual([])
      expect(h.hub.observe(id).attention).toEqual([])
      expect(ofType(h, id, "QUESTIONS_ANSWERED")).toHaveLength(1)

      const calls = h.model.calls.length
      h.attachClient(id)
      expect(h.model.calls).toHaveLength(calls)
      expect(h.hub.isRunning(id)).toBe(false)
    } finally {
      await h.cleanup()
    }
  })

  test("a permission request stays pending without a subscriber and settles from any owner connection", async () => {
    const h = new AgentHarness({ clientActions: false, permission: { edit: "ask" } })
    try {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("continued"))
      h.input(id, "go")
      const pending = await waitFor("pending permission action", () => {
        const list = h.hub.observe(id).pendingActions
        return list.length === 1 ? list[0] : undefined
      })
      expect(pending.name).toBe("permission.decide")
      expect(ofType(h, id, "TOOL_EXECUTION_STARTED")).toEqual([])

      // Complete statelessly via another owner connection without subscribing first.
      h.hub.actions.complete("stateless-cli", { kind: "token", tokenId: "tok-1", name: "aa" }, id, pending.actionId, { answer: "once" })
      await h.turnsEnded(id, 1)
      expect(ofType(h, id, "PERMISSION_RESOLVED")).toHaveLength(1)
      expect(ofType(h, id, "TOOL_EXECUTION_STARTED")).toHaveLength(1)
    } finally {
      await h.cleanup()
    }
  })
})
