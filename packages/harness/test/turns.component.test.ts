import { describe, expect, test } from "bun:test"
import type { SessionEvent } from "@ashe-agent/protocol"
import { implicitAgent } from "../src/agents/agents.ts"
import type { SessionSetup } from "../src/sessions/hub.ts"
import { AgentHarness, agentModels, callTools, configuredModel, failWith, gate, hold, messageText, say } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"

const ofType = <T extends SessionEvent["event"]["type"]>(h: AgentHarness, id: string, type: T) =>
  h.events(id).flatMap((event) =>
    event.event.type === type ? [event.event as Extract<SessionEvent["event"], { type: T }>] : [],
  )

describe("turn admission ownership", () => {
  test("a session can be created without a model, survives restart, and fails input admission without a provider call", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create({ model: null })
      expect(h.hub.summary(id).identity.modelId).toBeNull()
      h.input(id, "not runnable yet")
      await h.turnsEnded(id, 1)
      expect(h.hub.store.turns(id)).toMatchObject([{ model: null, status: "failed" }])
      expect(ofType(h, id, "RUN_ERROR")).toMatchObject([{ code: "model_unavailable" }])
      expect(h.model.calls).toHaveLength(0)
      expect(h.hub.store.conversation.waiting(id)).toEqual([])

      await h.restart()
      expect(h.hub.summary(id)).toMatchObject({ identity: { modelId: null }, activity: "idle" })
      h.input(id, "still not runnable")
      await h.turnsEnded(id, 2)
      expect(h.hub.store.turns(id).at(-1)).toMatchObject({ model: null, status: "failed" })
      expect(h.model.calls).toHaveLength(0)
    } finally {
      await h.cleanup()
    }
  })

  test("a removed title keeps its session selection and fails the admitted turn explicitly", async () => {
    let configured = true
    const setup: SessionSetup = {
      resolve: (agent) => {
        if (agent === "reviewer" && configured) return { ...implicitAgent, key: "reviewer" }
        if (agent === null) return implicitAgent
        throw new Error(`no agent ${agent}`)
      },
      userInstructions: () => null,
      catalogs: () => ({ skills: null, codeMode: null }),
      agents: () => ({
        agents: configured
          ? [
              {
                key: "reviewer",
                title: "Reviewer",
                description: null,
                model: null,
                reasoningEfforts: {},
                titleFile: { state: "absent" },
              },
            ]
          : [],
        defaultAgent: null,
      }),
    }
    const h = new AgentHarness({ setup })
    try {
      const id = h.create({ agent: "reviewer" })
      h.model.next(say("ok"))
      h.input(id, "before removal")
      await h.turnsEnded(id, 1)
      configured = false
      await h.restart()
      const calls = h.model.calls.length
      h.input(id, "after removal")
      await h.turnsEnded(id, 2)
      expect(h.hub.store.turns(id).at(-1)).toMatchObject({
        agentTitle: "reviewer",
        model: agentModels[0]!.id,
        status: "failed",
      })
      expect(ofType(h, id, "RUN_ERROR").at(-1)).toMatchObject({ code: "title_unavailable" })
      expect(h.model.calls).toHaveLength(calls)
      expect(h.hub.summary(id).selection).toMatchObject({ agentTitle: "reviewer", modelSettings: { modelId: agentModels[0]!.id } })
    } finally {
      await h.cleanup()
    }
  })

  test("restart preserves the selected model and effort for the next UserTurn", async () => {
    const thoughtful = configuredModel("test/thoughtful", {
      efforts: ["low", "high"],
      settings: { reasoningEffort: "low" },
    })
    const h = new AgentHarness({ models: [thoughtful] })
    try {
      const id = h.create({ model: thoughtful.id, reasoningEffort: "high" })
      await h.restart()
      expect(h.hub.summary(id).selection.modelSettings).toEqual({
        modelId: thoughtful.id,
        reasoningEffort: "high",
      })
      h.model.next(say("after restart"))
      h.input(id, "continue")
      await h.turnsEnded(id, 1)
      expect(h.model.last()).toMatchObject({ model: thoughtful.id, reasoning: { effort: "high" } })
    } finally {
      await h.cleanup()
    }
  })

  test("steering coalesces human input ahead of FIFO one-per-turn queued input", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create()
      const first = gate()
      const steered = gate()
      const queuedOne = gate()
      const queuedTwo = gate()
      h.model.next(hold(first.promise), hold(steered.promise), hold(queuedOne.promise), hold(queuedTwo.promise))
      h.input(id, "first")
      await h.calls(1)
      h.input(id, "queued one", "queue")
      h.input(id, "queued two", "queue")
      const steerOne = h.hub.input(id, "steer one", "steer", h.sender)
      const steerTwo = h.hub.input(id, "steer two", "steer", h.sender)
      expect(steerTwo.inputId).toBe(steerOne.inputId)
      expect(ofType(h, id, "INPUT_WAITING_UPDATED")).toMatchObject([
        { inputId: steerOne.inputId, text: "steer one\n\nsteer two", mode: "steer" },
      ])
      first.open()
      await h.calls(2)
      expect(ofType(h, id, "RUN_STARTED").at(-1)!.userMessageIds).toEqual([steerOne.inputId])
      steered.open()
      await h.calls(3)
      expect(ofType(h, id, "RUN_STARTED").at(-1)!.userMessageIds).toHaveLength(1)
      queuedOne.open()
      await h.calls(4)
      expect(ofType(h, id, "RUN_STARTED").at(-1)!.userMessageIds).toHaveLength(1)
      queuedTwo.open()
      await h.turnsEnded(id, 4)
      expect(h.hub.store.turns(id).map((turn) => turn.userMessageIds.length)).toEqual([1, 1, 1, 1])
      expect(ofType(h, id, "INPUT_RECEIVED").map((event) => event.text)).toEqual([
        "first",
        "steer one\n\nsteer two",
        "queued one",
        "queued two",
      ])
      expect(h.hub.store.turns(id).map((turn) => turn.membership.map((input) => input.kind))).toEqual([
        ["system", "user"],
        ["system", "user"],
        ["system", "user"],
        ["system", "user"],
      ])
    } finally {
      await h.cleanup()
    }
  })

  test("waiting inputs can be updated and deleted in place while peer steers stay separate", async () => {
    const h = new AgentHarness()
    const first = gate()
    try {
      const id = h.create()
      const peer = h.create()
      h.model.next(hold(first.promise), say("steered"), say("queued edited"))
      h.input(id, "first")
      await h.calls(1)
      const q1 = h.hub.input(id, "queue drop", "queue", h.sender)
      const q2 = h.hub.input(id, "queue edit", "queue", h.sender)
      const humanSteer = h.hub.input(id, "human steer", "steer", h.sender)
      h.hub.input(id, "peer steer", "steer", {
        kind: "session",
        sessionId: peer,
        agentTitle: "untitled",
        modelId: "test/alpha",
      })
      h.hub.updateWaitingInput(id, q2.inputId, h.sender, { text: "queue updated" })
      h.hub.deleteWaitingInput(id, q1.inputId)
      expect(h.hub.store.conversation.waiting(id).map((entry) => (entry.kind === "user" ? entry.text : ""))).toEqual([
        "queue updated",
        "human steer",
        "peer steer",
      ])
      expect(ofType(h, id, "INPUT_WAITING_REMOVED")).toMatchObject([{ inputId: q1.inputId }])
      expect(ofType(h, id, "INPUT_WAITING_UPDATED")).toMatchObject([
        { inputId: q2.inputId, text: "queue updated", mode: "queue" },
      ])
      first.open()
      await h.turnsEnded(id, 3)
      expect(ofType(h, id, "INPUT_RECEIVED").map((event) => event.text)).toEqual([
        "first",
        "human steer",
        "peer steer",
        "queue updated",
      ])
      expect(() => h.hub.updateWaitingInput(id, humanSteer.inputId, h.sender, { text: "too late" })).toThrow("no longer pending")
      expect(() => h.hub.deleteWaitingInput(id, q2.inputId)).toThrow("no longer pending")
    } finally {
      first.open()
      await h.cleanup()
    }
  })

  test("settings are captured per AgentTurn: a running turn keeps its model and the steering turn uses the new one", async () => {
    const [alpha, beta] = agentModels
    const h = new AgentHarness()
    try {
      const id = h.create({ model: alpha!.id })
      const first = gate()
      const second = gate()
      h.model.next(hold(first.promise), hold(second.promise), say("done"))
      h.input(id, "first")
      await h.calls(1)
      h.hub.store.setSettings(id, { agentTitle: "writer", modelSettings: { modelId: beta!.id, reasoningEffort: null } })
      expect(h.hub.summary(id)).toMatchObject({
        selection: { agentTitle: "writer", modelSettings: { modelId: beta!.id } },
        activeSelection: { agentTitle: "untitled", modelSettings: { modelId: alpha!.id } },
      })
      h.hub.store.setSettings(id, { agentTitle: "untitled", modelSettings: { modelId: beta!.id, reasoningEffort: null } })
      h.input(id, "steer")
      first.open()
      await h.calls(2)
      expect(h.model.calls[0]!.call.model).toBe(alpha!.id)
      expect(h.model.calls[1]!.call.model).toBe(beta!.id)
      second.open()
      await h.turnsEnded(id, 2)
      expect(h.hub.summary(id)).toMatchObject({ selection: { modelSettings: { modelId: beta!.id } }, activeSelection: null })
    } finally {
      await h.cleanup()
    }
  })

  test("admission applies requested settings with the input, keeps immutable revisions, and attributes a failed turn", async () => {
    const [alpha, beta] = agentModels
    const h = new AgentHarness()
    try {
      const id = h.create({ model: alpha!.id })
      h.model.next(say("first"), say("second"))
      h.input(id, "first")
      await h.turnsEnded(id, 1)
      h.hub.input(id, "second", "steer", h.sender, {
        selection: { agentTitle: "untitled", modelSettings: { modelId: beta!.id, reasoningEffort: null } },
      })
      await h.turnsEnded(id, 2)
      const turns = h.hub.store.turns(id)
      expect(turns[1]).toMatchObject({ model: beta!.id, agentTitle: "untitled" })
      expect(turns[1]!.settingsRevision).not.toBe(turns[0]!.settingsRevision)
      const revisions = h.hub.store.db
        .query<{ revision: string; model_id: string | null }, [string]>("SELECT revision, model_id FROM session_settings WHERE session_id = ? ORDER BY applied_at")
        .all(id)
      expect(revisions.map((row) => row.model_id)).toEqual([alpha!.id, beta!.id])
      const admissionInputs = h.hub.store.db
        .query<{ input_id: string; applied_settings_revision: string | null }, [string, string]>(
          "SELECT input_id, applied_settings_revision FROM turn_inputs WHERE session_id = ? AND run_id = ? ORDER BY ordinal",
        )
        .all(id, turns[1]!.runId)
      expect(admissionInputs.filter((row) => row.input_id !== "system:1").map((row) => row.applied_settings_revision)).toEqual([
        turns[1]!.settingsRevision,
      ])

      h.hub.input(id, "third", "steer", h.sender, { selection: { modelSettings: { modelId: "test/missing" } } })
      await h.turnsEnded(id, 3)
      const failed = h.hub.store.turns(id)[2]!
      expect(failed).toMatchObject({ model: "test/missing", status: "failed" })
      expect(failed.settingsRevision).not.toBe(turns[1]!.settingsRevision)
      expect(ofType(h, id, "RUN_ERROR").at(-1)).toMatchObject({ code: "model_unavailable" })
    } finally {
      await h.cleanup()
    }
  })

  test("an invalid steering turn freezes queued input until retry with a valid selection finishes", async () => {
    const [alpha] = agentModels
    const h = new AgentHarness()
    const first = gate()
    try {
      const id = h.create({ model: alpha!.id })
      h.model.next(hold(first.promise), say("retried invalid"), say("queued"))
      h.input(id, "first")
      await h.calls(1)
      h.hub.input(id, "queued", "queue", h.sender, {
        selection: { modelSettings: { modelId: alpha!.id } },
      })
      h.hub.input(id, "invalid", "steer", h.sender, {
        selection: { modelSettings: { modelId: "test/missing" } },
      })
      first.open()
      await h.turnsEnded(id, 2)
      expect(ofType(h, id, "RUN_ERROR")).toMatchObject([{ code: "model_unavailable" }])
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "failed" })
      expect(h.hub.store.conversation.waiting(id)).toHaveLength(1)
      expect(h.hub.summary(id).activity).toBe("idle")

      h.hub.retry(id, { modelSettings: { modelId: alpha!.id } })
      await h.turnsEnded(id, 4)
      expect(h.model.calls).toHaveLength(3)
      expect(messageText(h.model.calls[2]!.call.messages.at(-1)!)).toContain("queued")
      expect(h.hub.store.conversation.waiting(id)).toEqual([])
      expect(h.hub.summary(id).activity).toBe("idle")
    } finally {
      first.open()
      await h.cleanup()
    }
  })

  test("a context settlement failure during early readiness keeps queued input frozen until retry finishes", async () => {
    const [alpha] = agentModels
    const h = new AgentHarness()
    const first = gate()
    const context = (h.hub as any).context
    const turnEnded = context.turnEnded
    let failOnce = true
    context.turnEnded = (sessionId: string, runId: string, status: string) => {
      if (status === "failed" && failOnce) {
        failOnce = false
        throw new Error("injected settlement failure")
      }
      return turnEnded.call(context, sessionId, runId, status)
    }
    try {
      const id = h.create({ model: alpha!.id })
      h.model.next(hold(first.promise), say("retried"), say("queued"))
      h.input(id, "first")
      await h.calls(1)
      h.hub.input(id, "queued", "queue", h.sender, {
        selection: { modelSettings: { modelId: alpha!.id } },
      })
      h.hub.input(id, "invalid", "steer", h.sender, {
        selection: { modelSettings: { modelId: "test/missing" } },
      })
      first.open()
      await h.turnsEnded(id, 2)
      expect(ofType(h, id, "RUN_ERROR")).toMatchObject([{ code: "model_unavailable" }])
      expect(ofType(h, id, "SESSION_ERROR")).toMatchObject([{ code: "context_workflow_failed" }])
      expect(h.hub.store.conversation.waiting(id)).toHaveLength(1)
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "failed" })

      h.hub.retry(id, { modelSettings: { modelId: alpha!.id } })
      await h.turnsEnded(id, 4)
      expect(h.model.calls).toHaveLength(3)
      expect(messageText(h.model.calls[2]!.call.messages.at(-1)!)).toContain("queued")
      expect(h.hub.store.conversation.waiting(id)).toEqual([])
      expect(h.hub.summary(id).activity).toBe("idle")
    } finally {
      context.turnEnded = turnEnded
      first.open()
      await h.cleanup()
    }
  })

  test("coalesced steer inputs merge requested settings with latest winning, and queued inputs run one per turn", async () => {
    const [alpha, beta] = agentModels
    const h = new AgentHarness()
    const first = gate()
    try {
      const id = h.create({ model: alpha!.id })
      h.model.next(hold(first.promise), say("batch"))
      h.input(id, "first")
      await h.calls(1)
      h.hub.input(id, "one", "steer", h.sender, {
        selection: { modelSettings: { modelId: beta!.id, reasoningEffort: "unsupported" } },
      })
      h.hub.input(id, "two", "steer", h.sender, {
        selection: { modelSettings: { modelId: alpha!.id, reasoningEffort: null } },
      })
      first.open()
      await h.turnsEnded(id, 2)
      const turns = h.hub.store.turns(id)
      expect(turns).toHaveLength(2)
      expect(turns[1]).toMatchObject({ model: alpha!.id })
      expect(turns[1]!.userMessageIds).toHaveLength(1)
      expect(ofType(h, id, "RUN_STARTED").at(-1)!.selection).toMatchObject({ modelSettings: { modelId: alpha!.id } })

      h.hub.input(id, "three", "steer", h.sender, {
        selection: { modelSettings: { modelId: alpha!.id, reasoningEffort: "unsupported" } },
      })
      await h.turnsEnded(id, 3)
      expect(h.hub.store.turns(id).at(-1)).toMatchObject({ model: alpha!.id, status: "failed" })
      expect(ofType(h, id, "RUN_ERROR").at(-1)).toMatchObject({ code: "reasoning_effort_unavailable" })

      h.hub.input(id, "four", "steer", h.sender, {
        selection: { agentTitle: "missing-title", modelSettings: { modelId: beta!.id } },
      })
      await h.turnsEnded(id, 4)
      expect(h.hub.store.turns(id).at(-1)).toMatchObject({
        agentTitle: "missing-title",
        model: beta!.id,
        status: "failed",
      })
      expect(ofType(h, id, "RUN_ERROR").at(-1)).toMatchObject({ code: "title_unavailable" })
      expect(h.hub.summary(id)).toMatchObject({
        selection: { agentTitle: "missing-title", modelSettings: { modelId: beta!.id } },
      })
    } finally {
      first.open()
      await h.cleanup()
    }
  })

  test("a failed admission consumes nothing and a later input retries the same pending batch", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create()
      h.model.next(say("first reply"))
      h.input(id, "before")
      await h.turnsEnded(id, 1)
      const store = h.hub.store as any
      const insert = store.insertTurn
      store.insertTurn = () => {
        throw new Error("injected admission failure")
      }
      h.input(id, "after")
      await waitFor("the admission failure", () =>
        ofType(h, id, "SESSION_ERROR").some((event) => event.code === "turn_start_failed") ? true : undefined,
      )
      expect(ofType(h, id, "RUN_STARTED")).toHaveLength(1)
      expect(h.hub.store.conversation.waiting(id).filter((entry) => entry.kind === "user")).toHaveLength(1)
      expect(h.hub.isRunning(id)).toBe(false)
      store.insertTurn = insert
      h.model.next(say("retried reply"))
      h.input(id, "retry")
      await h.turnsEnded(id, 2)
      expect(ofType(h, id, "RUN_STARTED")).toHaveLength(2)
      expect(ofType(h, id, "RUN_FINISHED")).toHaveLength(2)
      expect(h.hub.store.turns(id)[1]!.userMessageIds).toHaveLength(1)
      expect(ofType(h, id, "INPUT_RECEIVED").map((event) => event.text)).toEqual(["before", "after\n\nretry"])
    } finally {
      await h.cleanup()
    }
  })

  test("retry rejects active or healthy sessions and retries abnormal stops without injecting continuation components", async () => {
    const [alpha, beta] = agentModels
    const h = new AgentHarness()
    try {
      const id = h.create({ model: alpha!.id })
      expect(() => h.hub.retry(id)).toThrow("no failed, cancelled, or interrupted turn")

      const running = gate()
      h.model.next(hold(running.promise, say("running reply")), failWith(new Error("boom")), say("retried reply"))
      h.input(id, "running")
      await h.calls(1)
      expect(() => h.hub.retry(id)).toThrow("already running")
      running.open()
      await h.turnsEnded(id, 1)
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: false, retryReason: null })
      expect(() => h.hub.retry(id)).toThrow("no failed, cancelled, or interrupted turn")

      h.input(id, "fail this turn")
      await h.turnsEnded(id, 2)
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "failed" })

      const devBefore = ofType(h, id, "DEVELOPER_MESSAGE").length
      h.hub.retry(id, { modelSettings: { modelId: beta!.id } })
      await h.turnsEnded(id, 3)
      expect(ofType(h, id, "RUN_STARTED").at(-1)).toMatchObject({
        cause: "retry",
        userMessageIds: [],
        selection: { modelSettings: { modelId: beta!.id } },
      })
      // No continuation developer component is injected on retry.
      expect(ofType(h, id, "DEVELOPER_MESSAGE")).toHaveLength(devBefore)
      expect(h.model.calls.at(-1)!.call.messages.map(messageText).join("\n")).not.toContain("continues the session after ContextManagement")
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: false, retryReason: null })
    } finally {
      await h.cleanup()
    }
  })

  test("queued input stays frozen after cancel and failure, drains after retry finishes, and supports sendNow", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create()
      h.model.next(
        hold(new Promise(() => {})),
        say("resumed cancelled"),
        say("after cancel drained"),
        failWith(new Error("boom")),
        say("sent now skipping failed"),
        say("second queued drained"),
      )
      h.input(id, "cancel me")
      await h.calls(1)
      h.input(id, "after cancel", "queue")
      h.hub.cancel(id)
      await h.turnsEnded(id, 1)
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "cancelled" })
      expect(h.hub.store.conversation.waiting(id)).toHaveLength(1)

      h.hub.retry(id)
      await h.turnsEnded(id, 3)
      expect(ofType(h, id, "INPUT_RECEIVED").map((event) => event.text)).toEqual(["cancel me", "after cancel"])

      h.input(id, "fail me")
      await h.turnsEnded(id, 4)
      expect(ofType(h, id, "RUN_ERROR")).toHaveLength(1)
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "failed" })

      const firstQueued = h.hub.input(id, "skip retry first", "queue", h.sender, { deferStart: true })
      h.hub.input(id, "skip retry second", "queue", h.sender, { deferStart: true })
      expect(h.hub.store.conversation.waiting(id)).toHaveLength(2)

      const sent = h.hub.sendNowWaitingInput(id, firstQueued.inputId)
      expect(sent).toEqual({ inputId: firstQueued.inputId, disposition: "started" })
      await h.turnsEnded(id, 6)
      expect(ofType(h, id, "INPUT_RECEIVED").map((event) => event.text)).toEqual([
        "cancel me",
        "after cancel",
        "fail me",
        "skip retry first",
        "skip retry second",
      ])
    } finally {
      await h.cleanup()
    }
  })

  test("sendNow promotes a queued input to steer while running and refuses already-steering input", async () => {
    const h = new AgentHarness()
    const first = gate()
    try {
      const id = h.create()
      h.model.next(
        hold(first.promise, callTools([{ name: "noop", args: {} }])),
        say("promoted steered"),
        say("still queued"),
      )
      h.input(id, "start")
      await h.calls(1)
      const q1 = h.input(id, "promote me", "queue")
      h.input(id, "stay queued", "queue")
      const promoted = h.hub.sendNowWaitingInput(id, q1.inputId)
      expect(promoted).toEqual({ inputId: q1.inputId, disposition: "promoted" })
      expect(() => h.hub.sendNowWaitingInput(id, q1.inputId)).toThrow("already scheduled to steer")
      expect(ofType(h, id, "INPUT_WAITING_UPDATED").at(-1)).toMatchObject({ inputId: q1.inputId, mode: "steer" })
      first.open()
      await h.turnsEnded(id, 3)
      expect(ofType(h, id, "INPUT_RECEIVED").map((event) => event.text)).toEqual(["start", "promote me", "stay queued"])
    } finally {
      first.open()
      await h.cleanup()
    }
  })

  test("fork refuses an unsettled point and an omitted point with no settled pair", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create()
      const running = gate()
      h.model.next(hold(running.promise, say("done")))
      h.input(id, "first")
      await h.calls(1)
      const active = ofType(h, id, "RUN_STARTED")[0]!.runId
      expect(() => h.hub.fork(id, active)).toThrow("has not settled")
      expect(() => h.hub.fork(id, undefined)).toThrow("no settled turn")
      running.open()
      await h.turnsEnded(id, 1)
    } finally {
      await h.cleanup()
    }
  })

  test("a post-admission context failure settles the turn instead of leaving it running", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create()
      const context = (h.hub as unknown as { context: { afterItems: () => void } }).context
      context.afterItems = () => {
        throw new Error("context hook failed")
      }
      h.model.next(say("must not run"))
      h.input(id, "admit then fail")
      await h.turnsEnded(id, 1)
      expect(h.hub.store.turns(id)).toMatchObject([{ status: "failed" }])
      expect(h.hub.store.conversation.waiting(id)).toEqual([])
      expect(h.model.calls).toHaveLength(0)
      expect(h.hub.summary(id)).toMatchObject({ activity: "idle", activeSelection: null })
      expect(ofType(h, id, "RUN_ERROR")).toMatchObject([{ code: "turn_start_failed" }])
    } finally {
      await h.cleanup()
    }
  })
})
