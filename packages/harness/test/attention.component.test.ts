import { describe, expect, test } from "bun:test"
import { ARTIFACT_INTERACT_ACTION, ErrorCode, PERMISSION_ACTION, type SessionEventBody } from "@ashe-agent/protocol"
import { ActionBroker, ActionCanceled, ActionDisconnected, ActionInvalid, ActionUnavailable } from "../src/sessions/actions.ts"
import type { Connection } from "../src/server/websocket.ts"
import { ManualClock } from "./support/agent.ts"

const principal = { kind: "login" as const, loginId: "owner" }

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

  test("connection-owned artifact.interact requires a capable subscriber, isolates its executor, and settles as disconnected on drop", async () => {
    const observed: Array<SessionEventBody> = []
    const broker = new ActionBroker((_sessionId, body) => observed.push(body))
    const clock = new ManualClock()
    const artifactArgs = { artifactId: "art-1", command: "ping", args: {} }

    expect(broker.available("session-1", ARTIFACT_INTERACT_ACTION)).toBe(false)
    expect(() =>
      broker.run(ARTIFACT_INTERACT_ACTION, artifactArgs, { sessionId: "session-1", runId: "turn-1", clock }),
    ).toThrow(ActionUnavailable)

    const older = connection("older")
    const newer = connection("newer")
    const olderSent: Array<unknown> = []
    const newerSent: Array<unknown> = []
    broker.setCapabilities(older, principal, [ARTIFACT_INTERACT_ACTION], (msg) => olderSent.push(msg))()
    broker.subscribed(older, principal, "session-1", (msg) => olderSent.push(msg))()
    broker.setCapabilities(newer, principal, [ARTIFACT_INTERACT_ACTION], (msg) => newerSent.push(msg))()
    broker.subscribed(newer, principal, "session-1", (msg) => newerSent.push(msg))()
    expect(broker.available("session-1", ARTIFACT_INTERACT_ACTION)).toBe(true)

    let actionId = ""
    const running = broker.run(ARTIFACT_INTERACT_ACTION, artifactArgs, {
      sessionId: "session-1",
      runId: "turn-1",
      clock,
      onAssigned: (id) => (actionId = id),
    })
    expect(olderSent).toEqual([])
    expect(newerSent).toHaveLength(1)
    expect(broker.pendingForSession("session-1")).toEqual([])
    expect(broker.attentionForSession("session-1")).toEqual([])

    // Another connection cannot complete or report interaction for a connection-owned action.
    expect(() => broker.complete(older.id, principal, "session-1", actionId, { ok: true, value: 1 })).toThrow()
    try {
      broker.complete(older.id, principal, "session-1", actionId, { ok: true, value: 1 })
    } catch (error) {
      expect((error as { error?: { code?: number } }).error?.code).toBe(ErrorCode.conflict)
    }
    try {
      broker.reportInteraction(older.id, actionId, true)
    } catch (error) {
      expect((error as { error?: { code?: number } }).error?.code).toBe(ErrorCode.conflict)
    }

    // Disconnecting the assigned connection fails the action with ActionDisconnected.
    broker.disconnect(newer.id)
    await expect(running).rejects.toThrow(ActionDisconnected)
    expect(
      observed.some(
        (body) => body.type === "ACTION_SETTLED" && body.actionId === actionId && body.outcome === "disconnected",
      ),
    ).toBe(true)

    // Unsubscribing does not drop action.cancel delivery for an active assigned connection-owned action.
    let cancelActionId = ""
    const canceledRun = broker.run(ARTIFACT_INTERACT_ACTION, artifactArgs, {
      sessionId: "session-1",
      runId: "turn-2",
      clock,
      onAssigned: (id) => (cancelActionId = id),
    })
    broker.unsubscribed(older, "session-1")
    expect(broker.cancel(cancelActionId, "turn ended")).toBe(true)
    await expect(canceledRun).rejects.toThrow(ActionCanceled)
    expect(olderSent).toContainEqual({
      jsonrpc: "2.0",
      method: "action.cancel",
      params: { actionId: cancelActionId, sessionId: "session-1", reason: "turn ended" },
    })

    // An invalid completion on a connection-owned action rejects with invalidParams and settles as failed.
    broker.subscribed(older, principal, "session-1", (msg) => olderSent.push(msg))()
    let invalidActionId = ""
    const invalidRun = broker.run(ARTIFACT_INTERACT_ACTION, artifactArgs, {
      sessionId: "session-1",
      runId: "turn-3",
      clock,
      onAssigned: (id) => (invalidActionId = id),
    })
    try {
      broker.complete(older.id, principal, "session-1", invalidActionId, { bad: true })
      throw new Error("expected invalidParams error")
    } catch (error) {
      expect((error as { error?: { code?: number } }).error?.code).toBe(ErrorCode.invalidParams)
    }
    await expect(invalidRun).rejects.toThrow(ActionInvalid)
    expect(
      observed.some(
        (body) => body.type === "ACTION_SETTLED" && body.actionId === invalidActionId && body.outcome === "failed",
      ),
    ).toBe(true)
  })
})
