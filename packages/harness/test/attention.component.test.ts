import { describe, expect, test } from "bun:test"
import { PERMISSION_ACTION, type SessionEventBody } from "@ashe-agent/protocol"
import { ActionBroker } from "../src/sessions/actions.ts"
import type { Connection } from "../src/server/websocket.ts"
import { ManualClock } from "./support/agent.ts"

const principal = { kind: "token" as const, tokenId: "owner", name: "owner" }

const connection = (id: string): Connection => ({ id, principal, authenticating: false, deadline: null })

const permissionArgs = {
  requestId: "request-1",
  permission: "shell",
  subjects: ["ls"],
  patterns: ["ls"],
}

describe("session-owned action attention", () => {
  test("actions signal attention immediately, survive disconnect, and clear on settlement or cancel", async () => {
    const observed: Array<SessionEventBody> = []
    const broker = new ActionBroker((_sessionId, body) => observed.push(body))
    const clock = new ManualClock()
    const first = connection("first")
    const second = connection("second")
    broker.register(first, principal, () => {})
    broker.register(second, principal, () => {})
    broker.setCapabilities(first, principal, [PERMISSION_ACTION], () => {})()
    broker.setCapabilities(second, principal, [PERMISSION_ACTION], () => {})()
    broker.subscribed(first, principal, "session-1", () => {})()
    broker.subscribed(second, principal, "session-1", () => {})()

    let actionId = ""
    const running = broker.run(PERMISSION_ACTION, permissionArgs, {
      sessionId: "session-1",
      runId: "turn-1",
      clock,
      onAssigned: (id) => (actionId = id),
    })
    expect(actionId).not.toBe("")
    expect(observed).toContainEqual({
      type: "ACTION_ATTENTION",
      actionId,
      name: PERMISSION_ACTION,
      runId: "turn-1",
      needsHumanInput: true,
    })
    expect(broker.pendingForSession("session-1")).toEqual([
      { actionId, name: PERMISSION_ACTION, runId: "turn-1", arguments: permissionArgs, needsHumanInput: true },
    ])

    broker.reportInteraction(first.id, actionId, false)
    broker.reportInteraction(second.id, actionId, true)
    expect(observed.filter((body) => body.type === "ACTION_ATTENTION")).toEqual([
      { type: "ACTION_ATTENTION", actionId, name: PERMISSION_ACTION, runId: "turn-1", needsHumanInput: true },
      { type: "ACTION_ATTENTION", actionId, name: PERMISSION_ACTION, runId: "turn-1", needsHumanInput: false },
      { type: "ACTION_ATTENTION", actionId, name: PERMISSION_ACTION, runId: "turn-1", needsHumanInput: true },
    ])

    // Disconnecting a subscriber does not clear attention or cancel the pending action.
    broker.disconnect(first.id)
    expect(broker.attentionForSession("session-1")).toHaveLength(1)
    expect(broker.pendingForSession("session-1")).toHaveLength(1)

    // Any authenticated owner connection can complete it.
    broker.complete(second.id, principal, "session-1", actionId, { answer: "once" })
    await running
    const attention = observed.filter((body) => body.type === "ACTION_ATTENTION")
    expect(attention.at(-1)).toMatchObject({ actionId, needsHumanInput: false })
    expect(observed.some((body) => body.type === "ACTION_SETTLED" && body.actionId === actionId && body.outcome === "completed")).toBe(true)
    expect(broker.pendingForSession("session-1")).toEqual([])

    const secondId = await new Promise<string>((resolve) => {
      void broker.run(PERMISSION_ACTION, permissionArgs, {
        sessionId: "session-1",
        runId: "turn-2",
        clock,
        onAssigned: resolve,
      }).catch(() => {})
    })
    broker.cancel(secondId, "canceled")
    expect(observed.filter((body) => body.type === "ACTION_ATTENTION" && body.actionId === secondId).at(-1))
      .toMatchObject({ needsHumanInput: false })
    expect(observed.some((body) => body.type === "ACTION_SETTLED" && body.actionId === secondId && body.outcome === "canceled"))
      .toBe(true)
  })
})
