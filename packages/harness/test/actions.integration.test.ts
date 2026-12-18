import { describe, expect, test } from "bun:test"
import { ErrorCode, PROTOCOL_VERSION } from "@ashe-agent/protocol"
import { cancelSession, Client, waitFor } from "./support/cli.ts"
import { agentRunner } from "../src/agent/runner.ts"
import { callTools, FakeModel, say } from "./support/agent.ts"
import { models, SessionView, TestServer } from "./support/server.ts"

interface ActionNotice {
  readonly actionId: string
  readonly sessionId: string
  readonly name: string
  readonly arguments: Record<string, any>
}

const withServer = async (body: (server: TestServer, token: string) => Promise<void>) => {
  const server = new TestServer()
  try {
    const token = server.token("actions")
    await server.start()
    await body(server, token)
  } finally {
    await server.cleanup()
  }
}

const connect = async (url: string, token: string) => {
  const client = await Client.connect(url)
  const auth = await client.request("auth.authenticate", { token, protocolVersion: PROTOCOL_VERSION })
  if (auth.error !== undefined) throw new Error(auth.error.message)
  return client
}

const createSession = async (client: Client) => {
  const created = await client.request("session.create", {})
  if (created.error !== undefined) throw new Error(created.error.message)
  return created.result.session.id as string
}

const actionClient = async (url: string, token: string, sessionId: string, names = ["permission.decide"]) => {
  const client = await connect(url, token)
  const actions: Array<ActionNotice> = []
  const cancelled: Array<{ actionId: string; reason: string }> = []
  client.onActionExecute = (notice) => actions.push(notice)
  client.onActionCancel = (notice) => cancelled.push(notice)
  expect((await client.request("client.setActions", { actions: names })).error).toBeUndefined()
  expect((await client.request("session.subscribe", { sessionId })).error).toBeUndefined()
  return { client, actions, cancelled }
}

const nextAction = (actions: Array<ActionNotice>, count: number) =>
  waitFor(`action ${count}`, () => (actions.length >= count ? actions[count - 1] : undefined))

describe("session-owned client actions over WebSocket", () => {
  test("every capable subscriber receives execution, and settling cancels the prompt on other subscribers", async () => {
    await withServer(async (server, token) => {
      const control = await connect(server.url, token)
      const id = await createSession(control)
      const first = await actionClient(server.url, token, id)
      const second = await actionClient(server.url, token, id)
      const incapable = await actionClient(server.url, token, id, ["questions.answer"])
      await control.request("session.input", { sessionId: id, text: "ask ls broadcast" })
      const a1 = await nextAction(first.actions, 1)
      const a2 = await nextAction(second.actions, 1)
      expect(a1.actionId).toBe(a2.actionId)
      expect(a1).toMatchObject({ sessionId: id, name: "permission.decide", arguments: { permission: "shell", subjects: ["ls broadcast"] } })
      expect(incapable.actions).toEqual([])
      expect(
        await second.client.request("action.complete", { sessionId: id, actionId: a1.actionId, result: { answer: "once" } }),
      ).toMatchObject({ result: {} })
      await waitFor("cancel notice on first subscriber", () =>
        first.cancelled.find((item) => item.actionId === a1.actionId),
      )
      expect(
        (await first.client.request("action.complete", { sessionId: id, actionId: a1.actionId, result: { answer: "once" } }))
          .error.code,
      ).toBe(ErrorCode.alreadyResolved)
      server.script.release("ask ls broadcast")
    })
  })

  test("pending actions survive client disconnect, deliver to late subscribers, and settle statelessly via observe", async () => {
    await withServer(async (server, token) => {
      const control = await connect(server.url, token)
      const id = await createSession(control)
      const observerView = await SessionView.open(server.url, token, id)
      const initial = await actionClient(server.url, token, id)
      await control.request("session.input", { sessionId: id, text: "ask ls survive" })
      const pending = await nextAction(initial.actions, 1)

      // Closing the only subscribed client leaves the pending action alive.
      initial.client.close()
      await initial.client.waitClosed()
      const obs = (await control.request("session.observe", { sessionId: id })).result
      expect(obs.pendingActions).toMatchObject([
        {
          actionId: pending.actionId,
          name: "permission.decide",
          arguments: { permission: "shell", subjects: ["ls survive"] },
          needsHumanInput: true,
        },
      ])

      // A late-joining capable subscriber receives the live pending action after subscribing.
      const late = await actionClient(server.url, token, id)
      const replayed = await nextAction(late.actions, 1)
      expect(replayed.actionId).toBe(pending.actionId)

      // A stateless owner connection (never subscribed) can settle it using actionId from observe.
      const stateless = await connect(server.url, token)
      expect(
        await stateless.request("action.complete", { sessionId: id, actionId: pending.actionId, result: { answer: "once" } }),
      ).toMatchObject({ result: {} })
      await waitFor("cancel notice on late subscriber", () =>
        late.cancelled.find((item) => item.actionId === pending.actionId),
      )
      server.script.release("ask ls survive")
      await observerView.waitFor("the resolved permission", (view) =>
        view.events.some((event) => event.event.type === "PERMISSION_RESOLVED"),
      )
    })
  })

  test("cross-session and malformed completions are rejected without closing the pending action", async () => {
    await withServer(async (server, token) => {
      const control = await connect(server.url, token)
      const id = await createSession(control)
      const view = await SessionView.open(server.url, token, id)
      const subscriber = await actionClient(server.url, token, id)
      await control.request("session.input", { sessionId: id, text: "ask ls guarded" })
      const action = await nextAction(subscriber.actions, 1)
      expect(
        (
          await subscriber.client.request("action.complete", {
            sessionId: "other-session",
            actionId: action.actionId,
            result: { answer: "always" },
          })
        ).error.code,
      ).toBe(ErrorCode.conflict)
      expect(
        (await subscriber.client.request("action.complete", { sessionId: id, actionId: action.actionId, result: { answer: "maybe" } }))
          .error.code,
      ).toBe(ErrorCode.invalidParams)
      expect(view.events.some((event) => event.event.type === "PERMISSION_RESOLVED")).toBe(false)
      expect(view.events.some((event) => event.event.type === "PERMISSION_WITHDRAWN")).toBe(false)
      // Action remains open and succeeds on a valid completion.
      expect(
        await subscriber.client.request("action.complete", { sessionId: id, actionId: action.actionId, result: { answer: "once" } }),
      ).toMatchObject({ result: {} })
      expect(
        (await subscriber.client.request("action.complete", { sessionId: id, actionId: action.actionId, result: { answer: "once" } }))
          .error.code,
      ).toBe(ErrorCode.alreadyResolved)
      server.script.release("ask ls guarded")
      await view.waitFor("resolved permission", (current) =>
        current.events.some((event) => event.event.type === "PERMISSION_RESOLVED"),
      )
    })
  })

  test("cancel settles first and a racing completion cannot authorize or mutate history", async () => {
    await withServer(async (server, token) => {
      const control = await connect(server.url, token)
      const id = await createSession(control)
      const observerView = await SessionView.open(server.url, token, id)
      const executor = await actionClient(server.url, token, id)
      await control.request("session.input", { sessionId: id, text: "ask ls race" })
      const action = await nextAction(executor.actions, 1)
      await cancelSession(control, id)
      await observerView.waitFor("the canceled action", (view) =>
        view.events.some(
          (event) =>
            event.event.type === "ACTION_SETTLED" &&
            event.event.actionId === action.actionId &&
            event.event.outcome === "canceled",
        ),
      )
      expect(
        (
          await executor.client.request("action.complete", {
            sessionId: id,
            actionId: action.actionId,
            result: { answer: "always" },
          })
        ).error.code,
      ).toBe(ErrorCode.alreadyResolved)
      expect(observerView.events.some((event) => event.event.type === "PERMISSION_RESOLVED")).toBe(false)
      expect(
        (await control.request("session.list")).result.sessions.find((session: any) => session.id === id).activity,
      ).toBe("idle")
      server.script.release("ask ls race")
    })
  })

  test("attention starts active on pending questions, survives disconnect, and clears on settlement", async () => {
    const model = new FakeModel()
    const server = new TestServer({ shell: "deny" }, {
      models,
      runner: agentRunner({ port: model, models }),
      modelPort: model,
    })
    const token = server.token("attention")
    try {
      await server.start()
      const control = await connect(server.url, token)
      const id = await createSession(control)
      const view = await SessionView.open(server.url, token, id)
      const question = {
        questions: [
          {
            id: "choice",
            header: "Choice",
            question: "Which way?",
            options: [
              { label: "Left", description: "go left" },
              { label: "Right", description: "go right" },
            ],
          },
        ],
      }
      model.next(callTools([{ name: "context_ask_question", args: question }]), say("after answer"))
      await control.request("session.input", { sessionId: id, text: "ask now" })
      await view.waitFor("the attention hint", (value) =>
        value.events.some((event) => event.event.type === "ACTION_ATTENTION" && event.event.needsHumanInput),
      )
      const obs = (await control.request("session.observe", { sessionId: id })).result
      expect(obs.pendingActions).toHaveLength(1)
      const actionId = obs.pendingActions[0].actionId as string
      expect(obs.attention).toEqual([
        { actionId, name: "questions.answer", runId: expect.any(String), needsHumanInput: true },
      ])

      // Owner can toggle attention and complete statelessly; settling changes observation revision even when attention is false.
      expect((await control.request("action.reportInteraction", { actionId, needsHumanInput: false })).error).toBeUndefined()
      const obsUnflagged = (await control.request("session.observe", { sessionId: id })).result
      expect(obsUnflagged.attention).toEqual([])
      expect(obsUnflagged.pendingActions).toMatchObject([{ actionId, needsHumanInput: false }])
      expect((await control.request("action.complete", {
        sessionId: id,
        actionId,
        result: { kind: "answered", answers: [{ id: "choice", selection: "Left" }] },
      })).error).toBeUndefined()
      await view.waitFor("the settled action", (value) =>
        value.events.some((event) => event.event.type === "ACTION_SETTLED" && event.event.actionId === actionId),
      )
      const obsSettled = (await control.request("session.observe", { sessionId: id })).result
      expect(obsSettled.pendingActions).toEqual([])
      expect(obsSettled.revision).not.toBe(obsUnflagged.revision)
      expect((await control.request("action.reportInteraction", { actionId, needsHumanInput: true })).error.code)
        .toBe(ErrorCode.alreadyResolved)
      expect((await control.request("action.reportInteraction", { actionId: "unknown-action", needsHumanInput: true })).error.code)
        .toBe(ErrorCode.alreadyResolved)
    } finally {
      await server.cleanup()
    }
  }, 30_000)
})
