import { describe, expect, test } from "bun:test"
import type { SessionEvent } from "@ashe-agent/protocol"
import { untitledTitle } from "../src/titles/registry.ts"
import type { Permission } from "../src/inputs/shapes.ts"
import type { SessionSetup } from "../src/sessions/hub.ts"
import { contextHarness, filler } from "./support/context.ts"
import { callTools, configuredModel, gate, hold, say, toolResults } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"

const ofType = (events: ReadonlyArray<SessionEvent>, type: string) =>
  events.map((event) => event.event).filter((event) => event.type === type) as Array<any>

const titleSetup = (
  modelId: string,
  settings: {
    readonly temperature?: () => number | undefined
    readonly window?: () => number | undefined
    readonly permission: () => Permission | null
    readonly configured: () => boolean
  },
): SessionSetup => {
  const preferred = () => {
    const temperature = settings.temperature?.()
    const maxCheckpointWindowSize = settings.window?.()
    return {
      model: {
        id: modelId,
        ...(temperature === undefined ? {} : { temperature }),
        reasoningEffort: "high",
      },
      ...(maxCheckpointWindowSize === undefined ? {} : { maxCheckpointWindowSize }),
    }
  }
  return {
    resolve: (title) => {
      if (title === null) return untitledTitle
      if (title !== "planner" || !settings.configured()) throw new Error(`no title ${title}`)
      return {
        ...untitledTitle,
        key: "planner",
        preferredSettings: preferred(),
        permission: settings.permission(),
      }
    },
    userInstructions: () => null,
    catalogs: () => ({ skills: null, codeMode: null }),
    titles: () => ({
      titles: settings.configured()
        ? [
            {
              key: "planner",
              title: "Planner",
              description: null,
              preferredSettings: preferred(),
              titleFile: { state: "absent" as const },
              builtin: true,
              providerId: null,
              toolsets: [],
            },
          ]
        : [],
      defaultTitle: null,
    }),
  }
}

describe("configuration readiness on real persistence", () => {
  test("a null model records a failed turn before boundary auxiliary work", async () => {
    const mid = configuredModel("test/mid", { contextLimit: 400_000, settings: { maxCheckpointWindowSize: 120_000 } })
    const { h, aux } = contextHarness({ auxiliaryModels: { compaction: mid.id } })
    try {
      const id = h.create({ model: null })
      h.input(id, filler(61_000))
      await h.turnsEnded(id, 1)
      expect(ofType(h.events(id), "TURN_ERROR")).toMatchObject([{ code: "model_unavailable" }])
      expect(h.model.calls).toEqual([])
      expect(aux.calls("compaction")).toEqual([])
      expect(h.hub.store.turns(id)).toMatchObject([{ model: null, status: "failed" }])
    } finally {
      await h.cleanup()
    }
  })

  test("restart preserves selected model, temperature, effort, and checkpoint window while explicit updates apply at the next UserTurn", async () => {
    const model = configuredModel("test/planned", {
      contextLimit: 400_000,
      temperatureCapable: true,
      efforts: ["low", "high"],
      settings: { temperature: 0.1, maxCheckpointWindowSize: 320_000 },
    })
    const setup = titleSetup(model.id, {
      temperature: () => 0.2,
      window: () => 320_000,
      permission: () => null,
      configured: () => true,
    })
    const { h } = contextHarness({ models: [model], setup })
    try {
      const id = h.create({ title: "planner" })
      h.model.next(say("first"))
      h.input(id, "first")
      await h.turnsEnded(id, 1)
      expect(h.model.last()).toMatchObject({ model: model.id, temperature: 0.2, reasoning: { effort: "high" } })

      await h.restart()
      expect(h.hub.summary(id).selection).toEqual({
        title: "planner",
        model: { id: model.id, temperature: 0.2, reasoningEffort: "high" },
        maxCheckpointWindowSize: 320_000,
      })
      const before = h.model.calls.length
      h.model.next(
        callTools([{ name: "blob", args: { tokens: 220_000 } }]),
        say("unused"),
      )
      h.hub.input(id, filler(8_000), "steer", h.sender, {
        selection: { model: { temperature: 0.7 }, maxCheckpointWindowSize: 256_000 },
      })
      await waitFor("the updated checkpoint window", () =>
        ofType(h.events(id), "WORKFLOW_STARTED").length > 0 ? true : undefined,
      )
      expect(h.model.calls[before]!.call).toMatchObject({
        model: model.id,
        temperature: 0.7,
        reasoning: { effort: "high" },
      })
    } finally {
      await h.cleanup()
    }
  })

  test("removed or unknown selection fails after admission without a provider call, and startup title policy applies", async () => {
    const model = configuredModel("test/policy", { efforts: ["low", "high"], settings: { reasoningEffort: "low" } })
    let configured = true
    let policy: Permission | null = null
    const setup = titleSetup(model.id, {
      permission: () => policy,
      configured: () => configured,
    })
    const { h } = contextHarness({ models: [model], setup })
    try {
      const id = h.create({ title: "planner" })
      h.model.next(say("first"))
      h.input(id, "first")
      await h.turnsEnded(id, 1)

      policy = { edit: "deny" }
      await h.restart()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("policy"))
      h.input(id, "policy")
      await h.turnsEnded(id, 2)
      const result = toolResults(h.events(id)).at(-1)
      expect(result?.content).toContain("not offered")

      const calls = h.model.calls.length
      h.hub.input(id, "unknown model", "steer", h.sender, {
        selection: { model: { id: "test/unknown" } },
      })
      await h.turnsEnded(id, 3)
      expect(ofType(h.events(id), "TURN_ERROR").at(-1)).toMatchObject({ code: "model_unavailable" })
      expect(h.model.calls).toHaveLength(calls)

      configured = false
      await h.restart()
      h.input(id, "removed title")
      await h.turnsEnded(id, 4)
      expect(ofType(h.events(id), "TURN_ERROR").at(-1)).toMatchObject({ code: "title_unavailable" })
      expect(h.hub.summary(id).selection.title).toBe("planner")
      expect(h.model.calls).toHaveLength(calls)
    } finally {
      await h.cleanup()
    }
  })

  test("session.create rejects invalid temperature and maxCheckpointWindowSize selections, including with null model", async () => {
    const plain = configuredModel("test/plain", {
      contextLimit: 300_000,
      temperatureCapable: false,
      efforts: [],
    })
    const { h } = contextHarness({ models: [plain] })
    try {
      expect(() => h.hub.create({ model: null, temperature: 0.5 })).toThrow("cannot select a temperature")
      expect(() => h.hub.create({ model: null, reasoningEffort: "high" })).toThrow("cannot select a reasoning effort")
      expect(() => h.hub.create({ model: null, maxCheckpointWindowSize: 260_000 })).toThrow(
        "cannot select a maxCheckpointWindowSize",
      )
      expect(() => h.hub.create({ model: plain.id, temperature: 0.5 })).toThrow("does not accept a temperature")
      expect(() => h.hub.create({ model: plain.id, maxCheckpointWindowSize: 300_001 })).toThrow("context limit")
      expect(() => h.hub.create({ model: plain.id, maxCheckpointWindowSize: 253_999 })).toThrow("working margin")
    } finally {
      await h.cleanup()
    }
  })

  test("turns fail with temperature_unavailable and checkpoint_window_unavailable without calling the provider", async () => {
    const plain = configuredModel("test/plain", {
      contextLimit: 300_000,
      temperatureCapable: false,
      efforts: [],
    })
    const { h } = contextHarness({ models: [plain] })
    try {
      const id = h.create({ model: plain.id })
      h.hub.input(id, "unsupported temperature", "steer", h.sender, {
        selection: { model: { temperature: 0.4 } },
      })
      await h.turnsEnded(id, 1)
      expect(ofType(h.events(id), "TURN_ERROR").at(-1)).toMatchObject({ code: "temperature_unavailable" })
      expect(h.model.calls).toHaveLength(0)

      h.hub.input(id, "window over context limit", "steer", h.sender, {
        selection: { model: { temperature: null }, maxCheckpointWindowSize: 300_001 },
      })
      await h.turnsEnded(id, 2)
      expect(ofType(h.events(id), "TURN_ERROR").at(-1)).toMatchObject({ code: "checkpoint_window_unavailable" })
      expect(h.model.calls).toHaveLength(0)

      h.hub.input(id, "window below working margin", "steer", h.sender, {
        selection: { maxCheckpointWindowSize: 253_999 },
      })
      await h.turnsEnded(id, 3)
      expect(ofType(h.events(id), "TURN_ERROR").at(-1)).toMatchObject({ code: "checkpoint_window_unavailable" })
      expect(h.model.calls).toHaveLength(0)
    } finally {
      await h.cleanup()
    }
  })

  test("coalesced steering inputs clear stale model/window overrides when switching model or title", async () => {
    const fancy = configuredModel("test/fancy", {
      contextLimit: 400_000,
      temperatureCapable: true,
      efforts: ["low", "high"],
      settings: { temperature: 0.1, maxCheckpointWindowSize: 320_000 },
    })
    const plain = configuredModel("test/plain", {
      contextLimit: 280_000,
      temperatureCapable: false,
      efforts: [],
    })
    const setup = titleSetup(fancy.id, {
      temperature: () => 0.3,
      window: () => 280_000,
      permission: () => null,
      configured: () => true,
    })
    const { h } = contextHarness({ models: [fancy, plain], setup })
    try {
      const id = h.create({ model: fancy.id })

      // 1. Coalescing a model.id switch onto an earlier steer drops stale temperature, effort, and window size.
      const turn1 = gate()
      h.model.next(hold(turn1.promise, say("first done")), say("switched model ok"))
      h.input(id, "start turn 1")
      await waitFor("turn 1 model call", () => (h.model.calls.length >= 1 ? true : undefined))
      h.hub.input(id, "steer one", "steer", h.sender, {
        selection: {
          model: { id: fancy.id, temperature: 0.7, reasoningEffort: "high" },
          maxCheckpointWindowSize: 300_000,
        },
      })
      h.hub.input(id, "steer two switches to plain", "steer", h.sender, {
        selection: { model: { id: plain.id } },
      })
      turn1.open()
      await h.turnsEnded(id, 2)
      expect(ofType(h.events(id), "TURN_ERROR")).toEqual([])
      expect(h.hub.summary(id).selection).toEqual({
        title: "untitled",
        model: { id: plain.id, temperature: null, reasoningEffort: null },
        maxCheckpointWindowSize: null,
      })

      // 2. Coalescing a title switch onto an earlier steer drops prior model/window so the new title's preferredSettings apply.
      const turn3 = gate()
      const callsBeforeTurn3 = h.model.calls.length
      h.model.next(hold(turn3.promise, say("third done")), say("planner reply"))
      h.input(id, "start turn 3")
      await waitFor("turn 3 model call", () => (h.model.calls.length > callsBeforeTurn3 ? true : undefined))
      h.hub.input(id, "steer sets plain window", "steer", h.sender, {
        selection: { model: { id: plain.id }, maxCheckpointWindowSize: 260_000 },
      })
      h.hub.input(id, "steer switches to planner", "steer", h.sender, {
        selection: { title: "planner" },
      })
      turn3.open()
      await h.turnsEnded(id, 4)
      expect(ofType(h.events(id), "TURN_ERROR")).toEqual([])
      expect(h.hub.summary(id).selection).toEqual({
        title: "planner",
        model: { id: fancy.id, temperature: 0.3, reasoningEffort: "high" },
        maxCheckpointWindowSize: 280_000,
      })
      expect(h.model.last()).toMatchObject({
        model: fancy.id,
        temperature: 0.3,
        reasoning: { effort: "high" },
      })
    } finally {
      await h.cleanup()
    }
  })
})
