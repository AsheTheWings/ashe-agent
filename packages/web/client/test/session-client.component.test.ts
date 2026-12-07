import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import type { Model, SessionEvent, SessionEventBody } from "@ashe-agent/protocol"
import { ErrorCode } from "@ashe-agent/protocol"
import { REFRESH_MARGIN_MS, SessionClient, storageKeys } from "../src/session/client.ts"
import type { KeyValueStorage, SessionClientPorts, SocketHandlers } from "../src/session/ports.ts"
import type { SessionProjection } from "../src/session/projection.ts"
import { splitPending } from "../src/chat/pending-permissions.ts"
import { SelectionReadouts } from "../src/app/selection-readout.ts"
import {
  effortControlValue,
  effortRequestValue,
  modelControlValue,
  titleControlValue,
  titleOptions,
} from "../src/session/selection-controls.ts"

type Request = { readonly id: number; readonly method: string; readonly params: Record<string, unknown> }
type Answer = { readonly result: unknown } | { readonly error: { code: number; message: string } }

const SERVER_URL = "ws://server.test/v1/ws"
const SESSION = "s1"
const START = 1_800_000_000_000
const models: Array<Model> = [
  { id: "alpha", name: "Alpha", contextLimit: 200_000, maxCheckpointWindowSize: 200_000, imageInput: false, pdfInput: false, temperatureCapable: false, temperature: null, reasoningEfforts: [], reasoningEffort: null },
  { id: "beta", name: "Beta", contextLimit: 480_000, maxCheckpointWindowSize: 480_000, imageInput: true, pdfInput: true, temperatureCapable: true, temperature: 0.7, reasoningEfforts: ["low", "high"], reasoningEffort: "low" },
]
const selection = { title: "untitled", model: { id: "alpha", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null }
const summary = {
  id: SESSION,
  sessionDir: "/state/sessions/s1",
  title: null,
  titleSource: "auto" as const,
  agent: { sessionId: SESSION, title: "untitled", model: { id: "alpha", temperature: null, reasoningEffort: null } },
  selection,
  activeSelection: null,
  titleSettings: {},
  activity: "idle" as const,
  createdAt: START,
  lastSeq: 0,
}
const principal = { kind: "login", loginId: "l1" } as const

/** One socket the fake server accepted, with the requests it received. */
class FakeSocket {
  readonly requests: Array<Request> = []
  closed = false
  constructor(
    readonly url: string,
    private readonly handlers: SocketHandlers,
    private readonly server: FakeServer,
  ) {}
  send(text: string) {
    const request = JSON.parse(text) as Request
    this.requests.push(request)
    const answer = this.server.answer(request)
    const deliver = () => this.handlers.onMessage(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...answer }))
    if (this.server.held.has(request.method)) this.server.pending.push(deliver)
    else deliver()
  }
  /** Like a browser's, the close event arrives after `close()` returns, so a message already received may come first. */
  close() {
    if (this.closed) return
    this.closed = true
    queueMicrotask(() => this.handlers.onClose(1000, ""))
  }
  /** The server sends one session event. */
  push(seq: number, event: SessionEventBody) {
    const params: SessionEvent = { sessionId: SESSION, seq, timestamp: START + seq, event }
    this.handlers.onMessage(JSON.stringify({ jsonrpc: "2.0", method: "session.event", params }))
  }
  pushAction(actionId: string, sessionId: string, name: string, args: unknown) {
    this.handlers.onMessage(
      JSON.stringify({ jsonrpc: "2.0", method: "action.execute", params: { actionId, sessionId, name, arguments: args } }),
    )
  }
  pushActionCancel(actionId: string, sessionId: string, reason: string) {
    this.handlers.onMessage(
      JSON.stringify({ jsonrpc: "2.0", method: "action.cancel", params: { actionId, sessionId, reason } }),
    )
  }
  /** The server drops the connection. */
  drop() {
    this.closed = true
    this.handlers.onClose(1006, "")
  }
  methods() {
    return this.requests.map((request) => request.method)
  }
}

/** A scripted server behind the socket port, issuing numbered token pairs. */
class FakeServer {
  readonly sockets: Array<FakeSocket> = []
  failInput = false
  /** Methods whose answers wait in `pending` until the test delivers them. */
  readonly held = new Set<string>()
  readonly pending: Array<() => void> = []
  private issued = 0
  now = START
  answer(request: Request): Answer {
    switch (request.method) {
      case "auth.exchange":
      case "auth.refresh":
        this.issued++
        return {
          result: {
            accessToken: `access-${this.issued}`,
            accessTokenExpiresAt: this.now + 15 * 60_000,
            refreshToken: `refresh-${this.issued}`,
            refreshTokenExpiresAt: this.now + 30 * 86_400_000,
            principal,
          },
        }
      case "auth.authenticate":
        return { result: { principal } }
      case "models.list":
        return { result: { models, defaultModel: "alpha" } }
      case "titles.list":
        return { result: { titles: [], defaultTitle: null } }
      case "session.list":
        return { result: { sessions: [summary] } }
      case "session.subscribe":
        return { result: { session: summary } }
      case "actions.list":
        return {
          result: {
            actions: ["questions.answer", "permission.decide"].map((name) => ({
              name,
              description: name,
              input: { type: "object" },
              output: { type: "object" },
            })),
          },
        }
      case "client.setActions":
        return { result: {} }
      case "action.complete":
        return { result: {} }
      case "session.input":
        if (this.failInput) return { error: { code: ErrorCode.conflict, message: "input refused" } }
        {
          const inputId = `input-${this.issued++}`
          return {
            result: {
              inputId,
              submissionId: `sub-${this.issued}`,
              receipt: { submissionId: `sub-${this.issued}`, inputId, disposition: "pending", acceptedAt: START },
            },
          }
        }
      case "session.history.inspect":
        {
          const runId = (request.params.runId as string | undefined) ?? "r1"
          return {
            result: {
              scope: {
                token: "history-scope",
                sessionId: SESSION,
                targetRunId: runId,
                readRevision: "revision",
                activeTurnId: null,
                pendingInputIds: [],
                contextActive: false,
                restorePending: false,
              },
              target: {
                runId,
                position: 1,
                userMessageIds: ["u1"],
                affectedTurnIds: [runId],
                pendingInputIds: [],
                rewindEligible: true,
                forkEligible: true,
              },
            },
          }
        }
      case "session.retry":
      case "session.rewind":
        return { result: {} }
      case "session.input.sendNow":
        return { result: { inputId: request.params.inputId, disposition: "promoted" } }
      case "session.fork":
        return { result: { session: { ...summary, id: "forked" } } }
      case "session.answerQuestion":
        return { result: {} }
      case "session.checkpointWindows.list":
        return { result: { checkpointWindows: [{ position: 1, createdAt: START, snapshotCount: 0, latestSnapshotId: null, latestCommittedAt: null }], latestSnapshotId: null } }
      case "session.checkpointWindows.snapshots":
        return { result: { items: [], nextCursor: null, latestSnapshotId: null } }
      case "session.timelines.get":
        return {
          result: {
            currentCheckpointWindowPosition: 1,
            secondaryTimelines: [],
            primaryTimeline: [],
            trimmedOpenCount: 0,
          },
        }
      case "session.title.get": {
        const title = (request.params.title as string | undefined) ?? "untitled"
        return {
          result: {
            title,
            displayTitle: title === "untitled" ? "Untitled" : title,
            description: null,
            preferredSettings: null,
            builtin: true,
            providerId: null,
            toolsets: [],
            instructions: { source: "none", text: null },
            rules: [{ permission: "shell", pattern: "*", action: "ask", granted: false }],
            grants: [],
            hasGrants: false,
          },
        }
      }
      case "session.grants.revoke":
        return { result: { revoked: true } }
      case "session.grants.clear":
        return { result: { cleared: 1 } }
      default:
        return { error: { code: ErrorCode.methodNotFound, message: `unscripted ${request.method}` } }
    }
  }
  last() {
    return this.sockets.at(-1)!
  }
}

const memoryStorage = (): KeyValueStorage & { readonly entries: Map<string, string> } => {
  const entries = new Map<string, string>()
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, value),
    removeItem: (key) => void entries.delete(key),
  }
}

/** Ports over the fake server, with timers the test fires by hand. */
const fakePorts = (server: FakeServer, serverUrl = SERVER_URL) => {
  const timers = new Map<number, { readonly callback: () => void; readonly delayMs: number }>()
  let nextTimer = 1
  const storage = memoryStorage()
  let fragment = ""
  let destination = ""
  const pending = memoryStorage()
  const ports: SessionClientPorts = {
    serverUrl,
    openSocket: (url, handlers) => {
      const socket = new FakeSocket(url, handlers, server)
      server.sockets.push(socket)
      queueMicrotask(() => handlers.onOpen())
      return socket
    },
    storage,
    signIn: {
      storage: pending, origin: "http://client.test", fragment: () => fragment,
      clearFragment: () => { fragment = "" }, navigate: (url) => { destination = url },
      randomBytes: () => new Uint8Array(32).fill(7),
    },
    withLock: (_name, task) => task(),
    now: () => server.now,
    setTimer: (callback, delayMs) => {
      const id = nextTimer++
      timers.set(id, { callback, delayMs })
      return id
    },
    clearTimer: (timer) => void timers.delete(timer as number),
  }
  /** Fires the pending timer whose delay is `delayMs`. */
  const fire = (delayMs: number) => {
    const entry = [...timers.entries()].find(([, timer]) => timer.delayMs === delayMs)
    if (entry === undefined) throw new Error(`no timer of ${delayMs} ms; pending: ${[...timers.values()].map((t) => t.delayMs)}`)
    timers.delete(entry[0])
    entry[1].callback()
  }
  return { ports, storage, pending, setFragment: (value: string) => { fragment = value }, fragment: () => fragment, destination: () => destination, fire, timers: () => timers.size }
}

/** Yields to pending promise reactions until `condition` holds, within a bounded number of turns. */
const until = async (what: string, condition: () => boolean) => {
  for (let turn = 0; turn < 1_000; turn++) {
    if (condition()) return
    await null
  }
  throw new Error(`timed out waiting for ${what}`)
}

const signedIn = async () => {
  const server = new FakeServer()
  const { ports, storage, fire, timers, pending, setFragment } = fakePorts(server)
  const client = new SessionClient(ports)
  await client.signIn()
  setFragment("#signIn=code")
  client.resume()
  await until("models", () => client.store.getState().models.length > 0)
  await until("client action support", () => server.last().methods().includes("client.setActions"))
  return { server, client, storage, fire, timers }
}

const projection = (client: SessionClient): SessionProjection => client.store.getState().projections[SESSION]!

const created: SessionEventBody = {
  type: "SESSION_CREATED",
  sessionDir: "/state/sessions/s1",
  selection,
  forkedFrom: null,
}
const sender = principal

/** Events 1-6: a turn that streams "Hello" and asks a permission. */
const firstTurn: Array<[number, SessionEventBody]> = [
  [1, created],
  [2, { type: "INPUT_RECEIVED", inputId: "i1", text: "greet me", mode: "steer", sender }],
  [3, { type: "RUN_STARTED", threadId: SESSION, runId: "r1", selection, selectionRevision: "s1", cause: "user", userMessageIds: ["i1"], membership: [{ kind: "system", inputId: "system:1" }, { kind: "user", inputId: "i1" }] }],
  [4, { type: "TEXT_MESSAGE_START", modelCallId: "mc1", messageId: "m1", role: "assistant" }],
  [5, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "Hel" }],
  [6, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "lo" }],
]
const permission: SessionEventBody = {
  type: "PERMISSION_REQUESTED",
  requestId: "p1",
  runId: "r1",
  toolCallId: "t1",
  permission: "shell",
  subjects: ["ls"],
  patterns: ["ls *"],
}

const texts = (current: SessionProjection) =>
  current.items.map((item) => {
    switch (item.kind) {
      case "user":
        return `user:${item.messages.map((message) => message.text).join("|")}`
      case "agent":
        return `agent:${item.parts.map((part) => (part.type === "tool" ? part.name : part.text)).join("|")}:${item.status}`
      case "notice":
      case "error":
        return `${item.kind}:${item.text}`
      case "entry":
        return `entry:#${item.entry.number} ${item.entry.kind}${item.resolvedBy === null ? "" : ` resolved by #${item.resolvedBy}`}`
      case "developer":
        return `developer:${item.components.map((component) => component.heading).join(",")}`
      case "mark":
        return `mark:${item.mark}`
      case "questions":
        return `questions:${item.open ? "open" : item.answers === null ? "ended" : "answered"}`
    }
  })

describe("session client", () => {
  test("sign-in keeps the endpoint-bound refresh token and takes model choices and defaults from list RPCs", async () => {
    const { server, client, storage } = await signedIn()
    const state = client.store.getState()
    expect(state.status).toBe("connected")
    expect(state.models.map((model) => model.id)).toEqual(["alpha", "beta"])
    expect(state.defaultModel).toBe("alpha")
    expect(state.defaultTitle).toBeNull()
    expect(state.serverUrl).toBe(SERVER_URL)
    expect(storage.entries.get(storageKeys.refreshToken(SERVER_URL))).toBe("refresh-1")
    expect([...storage.entries.values()]).not.toContain("access-1")
    expect(server.last().methods()).toEqual([
      "auth.exchange",
      "models.list",
      "titles.list",
      "session.list",
      "actions.list",
      "client.setActions",
    ])
  })

  test("sign-in waits for initial title, model, and session lists before publishing connected state and signOut clears catalogs", async () => {
    const server = new FakeServer()
    const baseAnswer = server.answer.bind(server)
    server.answer = (request) => {
      if (request.method === "titles.list") {
        return {
          result: {
            titles: [
              {
                key: "software-developer",
                title: "Software Developer",
                description: null,
                preferredSettings: null,
                titleFile: { state: "absent" },
                builtin: true,
                providerId: null,
                toolsets: [],
              },
            ],
            defaultTitle: "software-developer",
          },
        }
      }
      return baseAnswer(request)
    }
    server.held.add("titles.list")
    const h = fakePorts(server)
    const client = new SessionClient(h.ports)
    await client.signIn()
    h.setFragment("#signIn=code")
    client.resume()
    await until("titles.list held", () => server.pending.length === 1)
    expect(client.store.getState().status).toBe("connecting")
    expect(client.store.getState().principal).toBeNull()
    expect(client.store.getState().restoring).toBe(true)
    expect(client.store.getState().sessionsLoaded).toBe(false)

    server.pending.shift()!()
    await until("connected", () => client.store.getState().status === "connected")
    const connected = client.store.getState()
    expect(connected.principal).toEqual(principal)
    expect(connected.restoring).toBe(false)
    expect(connected.sessionsLoaded).toBe(true)
    expect(connected.defaultTitle).toBe("software-developer")
    expect(connected.titles.map((title) => title.key)).toEqual(["software-developer"])
    expect(connected.defaultModel).toBe("alpha")
    expect(connected.models.map((model) => model.id)).toEqual(["alpha", "beta"])

    client.signOut()
    const signedOut = client.store.getState()
    expect(signedOut.models).toEqual([])
    expect(signedOut.defaultModel).toBeNull()
    expect(signedOut.titles).toEqual([])
    expect(signedOut.defaultTitle).toBeNull()
    expect(signedOut.sessions).toEqual([])
    expect(signedOut.sessionsLoaded).toBe(false)
  })

  test("initial catalog load failure resets restoring, records error, and stays connecting without publishing principal", async () => {
    const server = new FakeServer()
    const baseAnswer = server.answer.bind(server)
    server.answer = (request) => {
      if (request.method === "models.list") {
        return { error: { code: -32000, message: "catalog unavailable" } }
      }
      return baseAnswer(request)
    }
    const h = fakePorts(server)
    const client = new SessionClient(h.ports)
    await client.signIn()
    h.setFragment("#signIn=code")
    client.resume()
    await until("catalog error recorded", () => client.store.getState().error === "catalog unavailable")
    const failed = client.store.getState()
    expect(failed.principal).toBeNull()
    expect(failed.restoring).toBe(false)
    expect(failed.status).toBe("connecting")
    expect(failed.sessionsLoaded).toBe(false)
  })

  test("streamed deltas and a replayed range build the conversation, and a permission request stays until resolved", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    expect(socket.requests.at(-1)).toMatchObject({ method: "session.subscribe", params: { sessionId: SESSION } })
    for (const [seq, event] of firstTurn) socket.push(seq, event)
    expect(texts(projection(client))).toEqual(["user:greet me", "agent:Hello:running"])
    expect(projection(client).runId).toBe("r1")

    // A replayed range overlapping what was applied changes nothing.
    for (const [seq, event] of firstTurn.slice(3)) socket.push(seq, event)
    expect(texts(projection(client))).toEqual(["user:greet me", "agent:Hello:running"])
    expect(projection(client).lastSeq).toBe(6)

    socket.push(7, permission)
    expect(projection(client).permissions.map((request) => request.requestId)).toEqual(["p1"])
    socket.push(8, { type: "PERMISSION_RESOLVED", requestId: "p1", answer: "once", sender })
    expect(projection(client).permissions).toEqual([])
    socket.push(9, { type: "RUN_FINISHED", threadId: SESSION, runId: "r1", outcome: { type: "success" } })
    expect(texts(projection(client)).at(1)).toBe("agent:Hello:finished")
    expect(projection(client).runId).toBeNull()
  })

  test("two concurrent asks of one tool call both show until each is answered", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    for (const [seq, event] of firstTurn) socket.push(seq, event)
    socket.push(7, permission)
    socket.push(8, { ...permission, requestId: "p2", subjects: ["pwd"], patterns: ["pwd *"] })
    const shown = (current: SessionProjection) => {
      const { byToolCall, queued } = splitPending(current.permissions)
      return { approvals: [...byToolCall.values()].map((request) => request.requestId), queued: queued.map((request) => request.requestId) }
    }
    expect(shown(projection(client))).toEqual({ approvals: ["p1"], queued: ["p2"] })
    socket.push(9, { type: "PERMISSION_RESOLVED", requestId: "p1", answer: "once", sender })
    expect(shown(projection(client))).toEqual({ approvals: ["p2"], queued: [] })
    socket.push(10, { type: "PERMISSION_WITHDRAWN", requestId: "p2", reason: "canceled" })
    expect(shown(projection(client))).toEqual({ approvals: [], queued: [] })
  })

  test("directed actions are owned only by this connection and explicit controls use their protocol methods", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    socket.pushAction("a-p", SESSION, "permission.decide", {
      requestId: "p1",
      permission: "shell",
      subjects: ["ls"],
      patterns: ["ls"],
    })
    expect(client.store.getState().owned.permissions).toEqual(["p1"])
    socket.pushActionCancel("a-p", SESSION, "the turn ended")
    expect(client.store.getState().owned.permissions).toEqual([])

    socket.pushAction("a-q", SESSION, "questions.answer", {
      questionSetId: "q1",
      questions: [
        {
          id: "one",
          header: "One",
          question: "Pick?",
          options: [
            { label: "A", description: "a" },
            { label: "B", description: "b" },
          ],
        },
      ],
    })
    expect(client.store.getState().owned.questions).toEqual(["q1"])
    await client.answerQuestion("q1", [{ id: "one", selection: "A" }])
    expect(socket.requests.at(-1)).toMatchObject({ method: "action.complete", params: { actionId: "a-q" } })
    expect(client.store.getState().owned.questions).toEqual([])

    await client.setModel("beta", "high")
    await client.retrySession()
    expect(socket.requests.some((request) =>
      request.method === "session.retry" &&
      request.params.sessionId === SESSION &&
      JSON.stringify(request.params.selection) === JSON.stringify({ model: { id: "beta", temperature: null, reasoningEffort: "high" }, maxCheckpointWindowSize: null }),
    )).toBe(true)
    expect(client.store.getState().requestedSelections[SESSION]).toBeUndefined()

    await client.retrySession("other-session")
    expect(socket.requests.some((request) =>
      request.method === "session.retry" &&
      request.params.sessionId === "other-session" &&
      request.params.selection === undefined,
    )).toBe(true)

    const sendNowResult = await client.sendNowPendingInput(SESSION, "q1")
    expect(sendNowResult).toEqual({ inputId: "q1", disposition: "promoted" })
    expect(socket.requests.some((request) =>
      request.method === "session.input.sendNow" &&
      request.params.sessionId === SESSION &&
      request.params.inputId === "q1",
    )).toBe(true)

    await client.rewind("r1")
    expect(socket.requests.at(-1)).toMatchObject({ method: "session.rewind", params: { sessionId: SESSION, runId: "r1" } })
  })

  test("action.complete retains ownership on invalidParams for retry and clears on success or other errors", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    const baseAnswer = server.answer.bind(server)
    let completeAnswer: Answer | null = { error: { code: ErrorCode.invalidParams, message: "missing answer" } }
    server.answer = (request) =>
      request.method === "action.complete" && completeAnswer !== null ? completeAnswer : baseAnswer(request)

    socket.pushAction("a-q-retry", SESSION, "questions.answer", {
      questionSetId: "q-retry",
      questions: [
        {
          id: "one",
          header: "One",
          question: "Pick?",
          options: [
            { label: "A", description: "a" },
            { label: "B", description: "b" },
          ],
        },
      ],
    })
    expect(client.store.getState().owned.questions).toEqual(["q-retry"])
    await expect(client.answerQuestion("q-retry", [])).rejects.toThrow("missing answer")
    expect(client.store.getState().owned.questions).toEqual(["q-retry"])

    completeAnswer = null
    await client.answerQuestion("q-retry", [{ id: "one", selection: "A" }])
    expect(socket.requests.at(-1)).toMatchObject({ method: "action.complete", params: { actionId: "a-q-retry" } })
    expect(client.store.getState().owned.questions).toEqual([])

    socket.pushAction("a-p-conflict", SESSION, "permission.decide", {
      requestId: "p-conflict",
      permission: "shell",
      subjects: ["ls"],
      patterns: ["ls"],
    })
    expect(client.store.getState().owned.permissions).toEqual(["p-conflict"])
    completeAnswer = { error: { code: ErrorCode.conflict, message: "already settled" } }
    await expect(client.answerPermission("p-conflict", "once")).rejects.toThrow("already settled")
    expect(client.store.getState().owned.permissions).toEqual([])
  })

  test("selection changes stay local until input or rewind submission", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    const before = socket.requests.length

    await client.setModel("beta", "high")
    expect(socket.requests).toHaveLength(before)
    expect(client.store.getState().requestedSelections[SESSION]).toEqual({
      model: { id: "beta", temperature: null, reasoningEffort: "high" },
      maxCheckpointWindowSize: null,
    })

    await client.send("use the new model")
    expect(socket.requests.at(-1)).toMatchObject({
      method: "session.input",
      params: {
        sessionId: SESSION,
        text: "use the new model",
        selection: { model: { id: "beta", temperature: null, reasoningEffort: "high" }, maxCheckpointWindowSize: null },
      },
    })
    expect(client.store.getState().requestedSelections[SESSION]).toBeUndefined()

    const applied = { title: "untitled", model: { id: "beta", temperature: null, reasoningEffort: "high" }, maxCheckpointWindowSize: null }
    socket.push(1, { type: "SELECTION_CHANGED", selection: applied, selectionRevision: "s2", sender })
    socket.push(2, {
      type: "RUN_STARTED",
      threadId: SESSION,
      runId: "r2",
      selection: applied,
      selectionRevision: "s2",
      cause: "user",
      userMessageIds: [],
      membership: [],
    })
    expect(projection(client).model).toBe("beta")
    expect(projection(client).activeSelection).toEqual(applied)

    await client.setModel("alpha")
    await client.rewind("r1")
    expect(socket.requests.at(-1)).toMatchObject({
      method: "session.rewind",
      params: {
        sessionId: SESSION,
        runId: "r1",
        selection: { model: { id: "alpha", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
      },
    })
  })

  test("requested title, model, and effort changes accumulate with explicit nulls", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()

    await client.setTitleKey("writer")
    expect(client.store.getState().requestedSelections[SESSION]).toEqual({ title: "writer" })
    await client.setSelection({ model: { id: "beta" } })
    await client.setReasoningEffort("high")
    expect(client.store.getState().requestedSelections[SESSION]).toEqual({
      title: "writer",
      model: { id: "beta", reasoningEffort: "high" },
    })
    await client.setReasoningEffort(null)
    expect(client.store.getState().requestedSelections[SESSION]?.model).toEqual({
      id: "beta",
      reasoningEffort: null,
    })
    await client.send("use these settings")
    expect(socket.requests.at(-1)?.params.selection).toEqual({
      title: "writer",
      model: { id: "beta", reasoningEffort: null },
    })
    expect(client.store.getState().requestedSelections[SESSION]).toBeUndefined()

    await client.clearModel()
    expect(client.store.getState().requestedSelections[SESSION]).toEqual({
      model: { id: null, temperature: null, reasoningEffort: null },
      maxCheckpointWindowSize: null,
    })
  })

  test("selection controls follow requested values, preserve default effort, and represent no model", () => {
    expect(modelControlValue({ model: { id: "beta" } }, "alpha")).toBe("beta")
    expect(modelControlValue({ model: { id: null } }, "alpha")).toBeNull()
    expect(effortControlValue({ model: { reasoningEffort: null } }, "high", "low")).toBe("low")
    expect(effortControlValue({ model: { id: "beta" } }, "high", "low")).toBe("high")
    expect(effortRequestValue("low", "low")).toBeNull()
    expect(effortRequestValue("high", "low")).toBe("high")
    const titles = [
      {
        key: "code-reviewer",
        title: "Code Reviewer",
        description: null,
        preferredSettings: null,
        titleFile: { state: "absent" as const },
        builtin: true,
        providerId: null,
        toolsets: [],
      },
    ]
    expect(titleOptions(titles)).toEqual([
      { value: "code-reviewer", label: "Code Reviewer" },
      { value: "untitled", label: "Untitled" },
    ])
    expect(titleControlValue(undefined, "code-reviewer")).toBe("code-reviewer")
    const active = { title: "untitled", model: { id: "alpha", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null }
    const requested = { title: "code-reviewer", model: { id: "beta", reasoningEffort: "high" } }
    expect(titleControlValue(requested, "untitled")).toBe("code-reviewer")
    expect(modelControlValue(requested, active.model.id)).toBe("beta")
    const applied = { title: "untitled", model: { id: null, temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null }
    const readout = renderToStaticMarkup(SelectionReadouts({ applied, requested, active }))
    expect(readout).toContain("applied: untitled · no model · default effort")
    expect(readout).toContain("requested: code-reviewer · beta · high")
    expect(readout).toContain("active: untitled · alpha · default effort")
  })

  test("a submission clears only the requested patch it submitted", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    server.held.add("session.input")
    await client.setModel("alpha")
    const sending = client.send("first")
    for (let turn = 0; turn < 20 && server.pending.length === 0; turn++) await Promise.resolve()
    await client.setModel("beta")
    server.pending.shift()!()
    await sending
    expect(client.store.getState().requestedSelections[SESSION]).toEqual({
      model: { id: "beta", temperature: null, reasoningEffort: null },
      maxCheckpointWindowSize: null,
    })
    server.held.delete("session.input")
    await client.send("second")
    expect(socket.requests.at(-1)?.params.selection).toEqual({
      model: { id: "beta", temperature: null, reasoningEffort: null },
      maxCheckpointWindowSize: null,
    })
    expect(client.store.getState().requestedSelections[SESSION]).toBeUndefined()
  })

  test("discarded model output is removed while earlier committed output remains", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    socket.push(1, created)
    socket.push(2, {
      type: "RUN_STARTED",
      threadId: SESSION,
      runId: "r1",
      selection,
      selectionRevision: "s1",
      cause: "user",
      userMessageIds: [],
      membership: [],
    })
    socket.push(3, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc1", ordinal: 1 })
    socket.push(4, { type: "TEXT_MESSAGE_START", modelCallId: "mc1", messageId: "kept", role: "assistant" })
    socket.push(5, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "kept", delta: "kept" })
    socket.push(6, { type: "MODEL_CALL_COMMITTED", runId: "r1", modelCallId: "mc1", snapshotId: "b1" })
    socket.push(7, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc2", ordinal: 2 })
    socket.push(8, { type: "TEXT_MESSAGE_START", modelCallId: "mc2", messageId: "discard", role: "assistant" })
    socket.push(9, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc2", messageId: "discard", delta: "discard" })
    socket.push(10, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "mc2", reason: "failed" })
    expect(texts(projection(client))).toEqual(["agent:kept:running"])
  })

  test("a repeated provider tool id is scoped to its model call when discarded", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    socket.push(1, created)
    socket.push(2, {
      type: "RUN_STARTED",
      threadId: SESSION,
      runId: "r1",
      selection,
      selectionRevision: "s1",
      cause: "user",
      userMessageIds: [],
      membership: [],
    })
    socket.push(3, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc1", ordinal: 1 })
    socket.push(4, { type: "TOOL_CALL_START", modelCallId: "mc1", toolCallId: "call_1", toolCallName: "echo" })
    socket.push(5, { type: "TOOL_CALL_ARGS", modelCallId: "mc1", toolCallId: "call_1", delta: '{"text":"kept"}' })
    socket.push(6, { type: "TOOL_CALL_END", modelCallId: "mc1", toolCallId: "call_1" })
    socket.push(7, { type: "MODEL_CALL_COMMITTED", runId: "r1", modelCallId: "mc1", snapshotId: "b1" })
    socket.push(8, {
      type: "TOOL_CALL_RESULT",
      modelCallId: "mc1",
      messageId: "tool-result-1",
      toolCallId: "call_1",
      role: "tool",
      content: "kept result",
      outcome: "success",
    })
    socket.push(9, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc2", ordinal: 2 })
    socket.push(10, { type: "TOOL_CALL_START", modelCallId: "mc2", toolCallId: "call_1", toolCallName: "echo" })
    socket.push(11, { type: "TOOL_CALL_ARGS", modelCallId: "mc2", toolCallId: "call_1", delta: '{"text":"discard"}' })
    socket.push(12, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "mc2", reason: "failed" })
    const tools = projection(client).items.flatMap((item) =>
      item.kind === "agent" ? item.parts.filter((part) => part.type === "tool") : [],
    )
    expect(tools).toEqual([
      expect.objectContaining({ id: "call_1", modelCallId: "mc1", result: { content: "kept result", outcome: "success" } }),
    ])
  })

  test("an interrupted run discards provisional parts even without a discard event", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    socket.push(1, created)
    socket.push(2, {
      type: "RUN_STARTED",
      threadId: SESSION,
      runId: "r1",
      selection,
      selectionRevision: "s1",
      cause: "user",
      userMessageIds: [],
      membership: [],
    })
    socket.push(3, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc1", ordinal: 1 })
    socket.push(4, { type: "TEXT_MESSAGE_START", modelCallId: "mc1", messageId: "kept", role: "assistant" })
    socket.push(5, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "kept", delta: "kept" })
    socket.push(6, { type: "MODEL_CALL_COMMITTED", runId: "r1", modelCallId: "mc1", snapshotId: "b1" })
    socket.push(7, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc2", ordinal: 2 })
    socket.push(8, { type: "TEXT_MESSAGE_START", modelCallId: "mc2", messageId: "partial", role: "assistant" })
    socket.push(9, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc2", messageId: "partial", delta: "discard" })
    socket.push(10, { type: "RUN_INTERRUPTED", threadId: SESSION, runId: "r1" })
    expect(texts(projection(client))).toEqual(["agent:kept:interrupted"])
  })

  test("a failed run discards provisional parts while retaining an earlier committed response", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    socket.push(1, created)
    socket.push(2, {
      type: "RUN_STARTED",
      threadId: SESSION,
      runId: "r1",
      selection,
      selectionRevision: "s1",
      cause: "user",
      userMessageIds: [],
      membership: [],
    })
    socket.push(3, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc1", ordinal: 1 })
    socket.push(4, { type: "TEXT_MESSAGE_START", modelCallId: "mc1", messageId: "kept", role: "assistant" })
    socket.push(5, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "kept", delta: "kept" })
    socket.push(6, { type: "MODEL_CALL_COMMITTED", runId: "r1", modelCallId: "mc1", snapshotId: "b1" })
    socket.push(7, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc2", ordinal: 2 })
    socket.push(8, { type: "TEXT_MESSAGE_START", modelCallId: "mc2", messageId: "partial", role: "assistant" })
    socket.push(9, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc2", messageId: "partial", delta: "discard" })
    socket.push(10, { type: "RUN_ERROR", runId: "r1", code: "state_integrity_failed", message: "commit failed" })
    expect(texts(projection(client))).toEqual(["agent:kept:failed"])
    expect(projection(client).activeSelection).toBeNull()
  })

  test("a cancelled run discards provisional parts while retaining committed output", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    socket.push(1, created)
    socket.push(2, { type: "RUN_STARTED", threadId: SESSION, runId: "r1", selection, selectionRevision: "s1", cause: "user", userMessageIds: [], membership: [] })
    socket.push(3, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc1", ordinal: 1 })
    socket.push(4, { type: "TEXT_MESSAGE_START", modelCallId: "mc1", messageId: "kept", role: "assistant" })
    socket.push(5, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "kept", delta: "kept" })
    socket.push(6, { type: "MODEL_CALL_COMMITTED", runId: "r1", modelCallId: "mc1", snapshotId: "b1" })
    socket.push(7, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc2", ordinal: 2 })
    socket.push(8, { type: "TEXT_MESSAGE_START", modelCallId: "mc2", messageId: "partial", role: "assistant" })
    socket.push(9, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc2", messageId: "partial", delta: "discard" })
    socket.push(10, { type: "RUN_FINISHED", threadId: SESSION, runId: "r1", outcome: { type: "cancelled" } })
    expect(texts(projection(client))).toEqual(["agent:kept:cancelled"])
  })

  test("queued and failed sends leave questions open, reconnect clears ownership, and fork uses its adapter", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    const question = {
      questionSetId: "q1",
      questions: [
        {
          id: "one",
          header: "One",
          question: "Pick?",
          options: [
            { label: "A", description: "a" },
            { label: "B", description: "b" },
          ],
        },
      ],
    }
    socket.pushAction("a-q1", SESSION, "questions.answer", question)
    await client.send("queued", "queue")
    expect(socket.requests.at(-1)?.method).toBe("session.input")
    expect(client.store.getState().owned.questions).toEqual(["q1"])

    await client.send("steer")
    expect(socket.requests.slice(-2).map((request) => request.method)).toEqual(["session.input", "action.complete"])
    expect(client.store.getState().owned.questions).toEqual([])

    socket.pushAction("a-q3", SESSION, "questions.answer", { ...question, questionSetId: "q3" })
    await client.submit(SESSION, { text: "detached steer", mode: "steer", submissionId: "sub-q3" })
    expect(socket.requests.at(-1)?.method).toBe("action.complete")
    expect(client.store.getState().owned.questions).toEqual([])

    socket.pushAction("a-q4", SESSION, "questions.answer", { ...question, questionSetId: "q4" })
    await client.submit(SESSION, { text: "detached queue", mode: "queue", submissionId: "sub-q4" })
    expect(client.store.getState().owned.questions).toEqual(["q4"])

    socket.pushAction("a-q2", SESSION, "questions.answer", { ...question, questionSetId: "q2" })
    server.failInput = true
    await expect(client.send("refused")).rejects.toThrow()
    expect(client.store.getState().owned.questions).toEqual(["q4", "q2"])
    expect(
      socket.requests.some(
        (request) => request.method === "action.complete" && request.params.actionId === "a-q2",
      ),
    ).toBe(false)
    server.failInput = false

    const forked = await client.fork("r1")
    expect(forked.id).toBe("forked")
    expect(socket.requests.some((request) => request.method === "session.fork" && request.params.runId === "r1")).toBe(true)

    socket.pushAction("a-p1", SESSION, "permission.decide", {
      requestId: "p1",
      permission: "shell",
      subjects: ["ls"],
      patterns: ["ls"],
    })
    socket.drop()
    expect(client.store.getState().owned).toEqual({ questions: [], permissions: [] })
  })

  test("a rewound event applied live removes its range before later events apply", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    for (const [seq, event] of firstTurn) socket.push(seq, event)
    socket.push(7, permission)
    socket.push(8, { type: "SESSION_REWOUND", runId: "r1", firstRemovedSeq: 2, clearedInputIds: [] })
    expect(texts(projection(client))).toEqual([])
    expect(projection(client).permissions).toEqual([])
    expect(projection(client).runId).toBeNull()
    expect(projection(client).lastSeq).toBe(8)
    socket.push(9, { type: "INPUT_RECEIVED", inputId: "i2", text: "greet me again", mode: "steer", sender })
    socket.push(10, { type: "RUN_STARTED", threadId: SESSION, runId: "r2", selection, selectionRevision: "s2", cause: "user", userMessageIds: ["i2"], membership: [{ kind: "system", inputId: "system:1" }, { kind: "user", inputId: "i2" }] })
    expect(texts(projection(client))).toEqual(["user:greet me again"])
    expect(projection(client).items[0]).toMatchObject({ kind: "user", runId: "r2" })
  })

  test("a replay that crosses a rewind ends where the live session does", async () => {
    const { server, client, fire } = await signedIn()
    await client.open(SESSION)
    const first = server.last()
    for (const [seq, event] of firstTurn.slice(0, 4)) first.push(seq, event)
    first.drop()
    expect(client.store.getState().status).toBe("reconnecting")
    fire(1_000)
    await until("the resubscription", () => server.last() !== first && server.last().methods().includes("session.subscribe"))
    const second = server.last()
    expect(second.methods()).toEqual([
      "auth.authenticate",
      "models.list",
      "titles.list",
      "session.list",
      "actions.list",
      "client.setActions",
      "session.subscribe",
    ])
    expect(second.requests.at(-1)!.params).toEqual({ sessionId: SESSION, afterSeq: 4, replay: "compact" })
    // The replay after 4: the rest of the first turn, the rewind of 2 on at 7, then a new input.
    for (const [seq, event] of firstTurn.slice(4)) second.push(seq, event)
    second.push(7, { type: "SESSION_REWOUND", runId: "r1", firstRemovedSeq: 2, clearedInputIds: [] })
    second.push(8, { type: "INPUT_RECEIVED", inputId: "i2", text: "greet me again", mode: "steer", sender })
    expect(texts(projection(client))).toEqual(["user:greet me again"])
    expect(projection(client).lastSeq).toBe(8)
    expect(client.store.getState().status).toBe("connected")
  })

  test("a refresh before expiry exchanges the stored refresh token on a connection of its own", async () => {
    const { server, client, storage, fire } = await signedIn()
    const main = server.last()
    server.now += 15 * 60_000 - REFRESH_MARGIN_MS
    fire(15 * 60_000 - REFRESH_MARGIN_MS)
    await until("the new refresh token", () => storage.entries.get(storageKeys.refreshToken(SERVER_URL)) === "refresh-2")
    const side = server.last()
    expect(side).not.toBe(main)
    expect(side.requests).toMatchObject([{ method: "auth.refresh", params: { refreshToken: "refresh-1" } }])
    await until("the side connection to close", () => side.closed)
    expect(main.closed).toBe(false)
    expect(client.store.getState().status).toBe("connected")
  })

  test("tokens a refresh receives after sign-out are dropped, and no refresh stays scheduled", async () => {
    const { server, client, storage, fire, timers } = await signedIn()
    server.held.add("auth.refresh")
    server.now += 15 * 60_000 - REFRESH_MARGIN_MS
    fire(15 * 60_000 - REFRESH_MARGIN_MS)
    await until("the refresh request", () => server.pending.length === 1)
    const side = server.last()
    client.signOut()
    // The answer was already received when sign-out closed the side connection.
    server.pending.shift()!()
    await until("the side connection to close", () => side.closed)
    for (let turn = 0; turn < 20; turn++) await null
    expect(storage.entries.has(storageKeys.refreshToken(SERVER_URL))).toBe(false)
    expect(timers()).toBe(0)
    expect(client.store.getState().status).toBe("signedOut")
  })

  test("context events build entries, marks, windows, questions, errors, and pending messages that rewinds keep exact", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    const developer = (runId: string, heading: string) => ({
      type: "DEVELOPER_MESSAGE" as const,
      runId,
      components: [{ type: "notification" as const, heading, text: `# ${heading}\n\nText.` }],
    })
    const entry = (number: number, kind: "open" | "done" | "compaction" | "answer", fields: Record<string, string>, resolves: Array<number> = []) => ({
      type: "TIMELINE_ENTRY" as const,
      runId: "r1",
      entry: { number, kind, fields, resolves },
    })
    const question = { id: "q1", header: "Store", question: "Where?", options: [{ label: "SQLite", description: "a file" }, { label: "Files", description: "plain" }] }
    const pending = () => projection(client).pending.map((input) => input.text)
    const events: Array<SessionEventBody> = [
      created,
      { type: "CHECKPOINT_WINDOW_SEEDED", runId: null, checkpointWindow: 1, components: [] },
      { type: "INPUT_RECEIVED", inputId: "i1", text: "start", mode: "steer", sender },
      { type: "RUN_STARTED", threadId: SESSION, runId: "r1", selection, selectionRevision: "s1", cause: "user", userMessageIds: ["i1"], membership: [{ kind: "system", inputId: "system:1" }, { kind: "user", inputId: "i1" }] },
      entry(1, "open", { Text: "Write the parser" }),
      entry(2, "compaction", { Text: "Requests:\n- old" }),
      { type: "TIMELINE_ENTRY_REPLACED", runId: "r1", number: 2, text: "Requests:\n- new" },
      { type: "TOOL_CALL_START", modelCallId: "mc1", toolCallId: "tq", toolCallName: "context_ask_question" },
      { type: "QUESTIONS_ASKED", runId: "r1", toolCallId: "tq", questionSetId: "qs1", feedback: "Noted.", questions: [question] },
    ]
    events.forEach((event, index) => socket.push(index + 1, event))
    socket.pushAction("a-q", SESSION, "questions.answer", { questionSetId: "qs1", feedback: "Noted.", questions: [question] })
    expect(texts(projection(client))).toEqual(["user:start", "entry:#1 open", "entry:#2 compaction", "agent:context_ask_question:running", "questions:open"])
    expect(projection(client).items.find((item) => item.kind === "entry" && item.entry.number === 2)).toMatchObject({ entry: { fields: { Text: "Requests:\n- new" } } })
    expect(projection(client).items.at(-1)).toMatchObject({ kind: "questions", feedback: "Noted.", questions: [question] })

    await client.answerQuestion("qs1", [{ id: "q1", selection: "SQLite", note: "Keep it local." }])
    expect(socket.requests.at(-1)).toMatchObject({
      method: "action.complete",
      params: {
        sessionId: SESSION,
        actionId: "a-q",
        result: { kind: "answered", answers: [{ id: "q1", selection: "SQLite", note: "Keep it local." }] },
      },
    })
    const later: Array<SessionEventBody> = [
      { type: "QUESTIONS_ANSWERED", questionSetId: "qs1", answers: [{ id: "q1", selection: "SQLite", note: "Keep it local." }], sender },
      entry(3, "answer", { Question: "Where?", Selection: "SQLite: a file", UserNote: "Keep it local." }),
      { type: "TOOL_CALL_RESULT", modelCallId: "mc1", messageId: "rq", toolCallId: "tq", content: "[ANSWER #3]", role: "tool", outcome: "success" },
      entry(4, "done", { Text: "Parser written" }, [1]),
      { type: "SESSION_ERROR", code: "user_instructions_unreadable", message: "AGENTS.md cannot be read; the known user instructions stay", runId: "r1" },
      { type: "INPUT_WAITING", inputId: "i2", text: "held one", mode: "steer", sender },
      { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" },
      developer("r1", "Context Management"),
      { type: "TOOL_RESULTS_CLEARED", runId: "r1", attempt: 1, tokensFreed: 5_000 },
      { type: "INPUT_WAITING", inputId: "i3", text: "held two", mode: "steer", sender },
    ]
    later.forEach((event, index) => socket.push(events.length + index + 1, event))
    expect(projection(client).items.find((item) => item.kind === "questions")).toMatchObject({ open: false, answers: [{ id: "q1", selection: "SQLite" }] })
    expect(pending()).toEqual(["held one", "held two"])
    expect(texts(projection(client))).toEqual([
      "user:start",
      "entry:#1 open resolved by #4",
      "entry:#2 compaction",
      "agent:context_ask_question:running",
      "questions:answered",
      "entry:#3 answer",
      "entry:#4 done",
      "error:AGENTS.md cannot be read; the known user instructions stay",
      "mark:workflow",
      "developer:Context Management",
      "mark:clearing",
    ])

    // The context management workflow builds the next checkpoint window; its continuation turn takes both held messages.
    let seq = events.length + later.length
    const push = (...bodies: Array<SessionEventBody>) => {
      for (const body of bodies) socket.push(++seq, body)
    }
    push(
      { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] },
      { type: "RUN_FINISHED", threadId: SESSION, runId: "r1", outcome: { type: "success" } },
    )
    const continuationStart = seq + 1
    push(
      developer("r2", "Continuation"),
      { type: "INPUT_RECEIVED", inputId: "i2", text: "held one", mode: "steer", sender },
      { type: "INPUT_RECEIVED", inputId: "i3", text: "held two", mode: "steer", sender },
      { type: "RUN_STARTED", threadId: SESSION, runId: "r2", selection, selectionRevision: "s2", cause: "continuation", userMessageIds: ["i2", "i3"], membership: [{ kind: "system", inputId: "system:1" }, { kind: "developer", inputId: "d1" }, { kind: "user", inputId: "i2" }, { kind: "user", inputId: "i3" }] },
      { type: "RUN_FINISHED", threadId: SESSION, runId: "r2", outcome: { type: "success" } },
    )
    expect(pending()).toEqual([])
    expect(texts(projection(client)).slice(11)).toEqual(["mark:checkpoint_window", "developer:Continuation", "user:held one|held two", "mark:continuation"])

    // A rerun without an edit holds both messages again, under new ids, until both are received.
    push({ type: "SESSION_REWOUND", runId: "r2", firstRemovedSeq: continuationStart, clearedInputIds: [] })
    push({ type: "INPUT_WAITING", inputId: "i4", text: "held one", mode: "steer", sender }, { type: "INPUT_WAITING", inputId: "i5", text: "held two", mode: "steer", sender })
    expect(projection(client).pending.map((input) => input.inputId)).toEqual(["i4", "i5"])
    expect(texts(projection(client)).slice(11)).toEqual(["mark:checkpoint_window"])
    const rerunStart = seq + 1
    push({ type: "INPUT_RECEIVED", inputId: "i4", text: "held one", mode: "steer", sender })
    expect(projection(client).pending.map((input) => input.inputId)).toEqual(["i5"])
    push(
      { type: "INPUT_RECEIVED", inputId: "i5", text: "held two", mode: "steer", sender },
      { type: "RUN_STARTED", threadId: SESSION, runId: "r3", selection, selectionRevision: "s3", cause: "continuation", userMessageIds: ["i4", "i5"], membership: [{ kind: "system", inputId: "system:1" }, { kind: "user", inputId: "i4" }, { kind: "user", inputId: "i5" }] },
      { type: "RUN_FINISHED", threadId: SESSION, runId: "r3", outcome: { type: "success" } },
    )
    expect(pending()).toEqual([])

    // An edit at the continuation turn leaves only the edit pending, and no message an earlier rewind removed returns.
    push({ type: "SESSION_REWOUND", runId: "r3", firstRemovedSeq: rerunStart, clearedInputIds: [] })
    push({ type: "INPUT_WAITING", inputId: "i6", text: "edited", mode: "steer", sender })
    expect(projection(client).pending.map((input) => input.inputId)).toEqual(["i6"])
    expect(texts(projection(client)).slice(0, 11).at(-1)).toBe("mark:clearing")
  })

  test("INPUT_WAITING_UPDATED promoting a queue entry to steer moves it ahead of remaining queue entries", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    socket.push(1, created)
    socket.push(2, { type: "INPUT_WAITING", inputId: "q1", text: "first queued", mode: "queue", sender })
    socket.push(3, { type: "INPUT_WAITING", inputId: "q2", text: "second queued", mode: "queue", sender })
    expect(projection(client).pending.map((entry) => [entry.inputId, entry.mode])).toEqual([
      ["q1", "queue"],
      ["q2", "queue"],
    ])
    socket.push(4, { type: "INPUT_WAITING_UPDATED", inputId: "q2", text: "second queued", mode: "steer" })
    expect(projection(client).pending.map((entry) => [entry.inputId, entry.mode])).toEqual([
      ["q2", "steer"],
      ["q1", "queue"],
    ])
  })

  test("coalesced sendNow events append queued text into the existing steer and remove the promoted row", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    const socket = server.last()
    socket.push(1, created)
    socket.push(2, { type: "INPUT_WAITING", inputId: "s1", text: "steer first", mode: "steer", sender })
    socket.push(3, { type: "INPUT_WAITING", inputId: "q1", text: "queued one", mode: "queue", sender })
    socket.push(4, { type: "INPUT_WAITING", inputId: "q2", text: "queued two", mode: "queue", sender })
    socket.push(5, {
      type: "INPUT_WAITING_UPDATED",
      inputId: "s1",
      text: "steer first\n\nqueued one",
      mode: "steer",
    })
    socket.push(6, { type: "INPUT_WAITING_REMOVED", inputId: "q1" })
    expect(projection(client).pending.map((entry) => [entry.inputId, entry.mode, entry.text])).toEqual([
      ["s1", "steer", "steer first\n\nqueued one"],
      ["q2", "queue", "queued two"],
    ])
  })

  test("reloadSemantic restarts from the current revision on stale-revision conflict without setting client error", async () => {
    const { server, client } = await signedIn()
    await client.open(SESSION)
    let pageCalls = 0
    const prevAnswer = server.answer
    server.answer = (request) => {
      if (request.method === "session.semantics.page") {
        pageCalls += 1
        const object = request.params.object as "entries" | "turns"
        if (object === "entries" && pageCalls === 1) {
          return { result: { object: "entries", revision: "rev-1", items: [], nextCursor: null, latestCheckpointWindowSnapshotId: null } }
        }
        if (object === "turns" && request.params.revision === "rev-1") {
          return { error: { code: ErrorCode.conflict, message: "the semantic page revision is stale; restart from the current revision" } }
        }
        return { result: { object, revision: "rev-2", items: [], nextCursor: null, latestCheckpointWindowSnapshotId: "snap-2" } }
      }
      if (request.method === "session.checkpointWindows.list") {
        return {
          result: {
            checkpointWindows: [{ position: 1, createdAt: START, snapshotCount: 1, latestSnapshotId: "snap-2", latestCommittedAt: START }],
            latestSnapshotId: "snap-2",
          },
        }
      }
      return prevAnswer?.(request)
    }

    await client.reloadSemantic(SESSION)
    expect(client.store.getState().error).toBeNull()
    expect(client.store.getState().semantic[SESSION]?.revision).toBe("rev-2")
    expect(client.store.getState().semantic[SESSION]?.latestCheckpointWindowSnapshotId).toBe("snap-2")
  })

  test("subscribe with inline tail replay folds events in one update and loadOlderSemanticEntries prepends across revision conflicts", async () => {
    const { server, client } = await signedIn()
    const prevAnswer = server.answer
    const entry = (id: string, position: number, text: string) => ({
      body: null,
      entry: {
        id,
        contentId: `c-${id}`,
        position,
        turnId: `r-${position}`,
        kind: "user-message" as const,
        authorship: { sessionId: SESSION, title: "untitled", model: { id: "alpha", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" as const },
        createdAt: START + position,
        parts: [{ kind: "text" as const, text }],
      },
    })
    let olderConflictSent = false
    server.answer = (request) => {
      if (request.method === "session.subscribe") {
        return {
          result: {
            session: { ...summary, lastSeq: 12 },
            events: [
              { sessionId: SESSION, seq: 11, timestamp: START + 11, event: { type: "INPUT_RECEIVED", inputId: "i11", text: "live", mode: "steer", sender } },
              {
                sessionId: SESSION,
                seq: 12,
                timestamp: START + 12,
                event: {
                  type: "RUN_STARTED",
                  threadId: SESSION,
                  runId: "r11",
                  selection,
                  selectionRevision: "s1",
                  cause: "user",
                  userMessageIds: ["i11"],
                  membership: [{ kind: "user", inputId: "i11" }],
                },
              },
            ],
          },
        }
      }
      if (request.method === "session.semantics.page") {
        const object = request.params.object as "entries" | "turns"
        if (object === "entries") {
          if (request.params.cursor === undefined) {
            return {
              result: {
                object: "entries",
                revision: olderConflictSent ? "rev-2" : "rev-1",
                items: [entry("e3", 3, "newer")],
                nextCursor: "entries:3",
                latestCheckpointWindowSnapshotId: null,
              },
            }
          }
          if (request.params.revision === "rev-1" && !olderConflictSent) {
            olderConflictSent = true
            return { error: { code: ErrorCode.conflict, message: "stale revision" } }
          }
          return {
            result: {
              object: "entries",
              revision: "rev-2",
              items: [entry("e1", 1, "oldest"), entry("e2", 2, "middle")],
              nextCursor: null,
              latestCheckpointWindowSnapshotId: null,
            },
          }
        }
        return { result: { object, revision: "rev-1", items: [], nextCursor: null, latestCheckpointWindowSnapshotId: null } }
      }
      return prevAnswer(request)
    }

    await client.open(SESSION)
    expect(projection(client).lastSeq).toBe(12)
    expect(projection(client).runId).toBe("r11")

    await client.reloadSemantic(SESSION)
    expect(client.store.getState().semantic[SESSION]?.entries.map((item) => item.entry.id)).toEqual(["e3"])
    expect(client.store.getState().semantic[SESSION]?.olderEntriesCursor).toBe("entries:3")

    const loaded = await client.loadOlderSemanticEntries(SESSION)
    expect(loaded).toBe(true)
    expect(client.store.getState().semantic[SESSION]?.entries.map((item) => item.entry.id)).toEqual(["e1", "e2", "e3"])
    expect(client.store.getState().semantic[SESSION]?.olderEntriesCursor).toBeNull()
  })
})

describe("GitHub browser sign-in", () => {
  test("a later visit refreshes only the configured endpoint's token", async () => {
    const server = new FakeServer()
    const h = fakePorts(server)
    h.storage.setItem(storageKeys.refreshToken(SERVER_URL), "matching-server-token")
    h.storage.setItem(storageKeys.refreshToken("wss://another.example/v1/ws"), "another-server-token")
    const client = new SessionClient(h.ports)
    client.resume()
    await until("resumed", () => client.store.getState().status === "connected")
    expect(server.last().url).toBe(SERVER_URL)
    expect(server.last().requests[0]).toMatchObject({ method: "auth.refresh", params: { refreshToken: "matching-server-token" } })
    client.signOut()
    expect(h.storage.getItem(storageKeys.refreshToken("wss://another.example/v1/ws"))).toBe("another-server-token")
  })

  test("a refresh token for another endpoint is never sent to the configured server", () => {
    const server = new FakeServer()
    const h = fakePorts(server)
    h.storage.setItem(storageKeys.refreshToken("wss://another.example/v1/ws"), "another-server-token")
    const client = new SessionClient(h.ports)
    client.resume()
    expect(client.store.getState().serverUrl).toBe(h.ports.serverUrl)
    expect(client.store.getState().status).toBe("signedOut")
    expect(server.sockets).toHaveLength(0)
  })

  test("a callback for another configured endpoint is discarded without exchanging", () => {
    const server = new FakeServer()
    const h = fakePorts(server)
    h.pending.setItem(storageKeys.verifier, "verifier")
    h.pending.setItem(storageKeys.signInServer, "wss://another.example/v1/ws")
    h.setFragment("#signIn=once")
    const client = new SessionClient(h.ports)
    client.resume()
    expect(h.fragment()).toBe("")
    expect(h.pending.entries.size).toBe(0)
    expect(server.sockets).toHaveLength(0)
    expect(client.store.getState().error).toContain("no pending sign-in")
  })

  test("start keeps a tab verifier and callback removes its fragment before connecting and exchanging", async () => {
    const server = new FakeServer()
    const h = fakePorts(server, "wss://server.test/v1/ws")
    const client = new SessionClient(h.ports)
    await client.signIn()
    const verifier = h.pending.getItem(storageKeys.verifier)!
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(h.pending.getItem(storageKeys.signInServer)).toBe("wss://server.test/v1/ws")
    const start = new URL(h.destination())
    expect(start.origin).toBe("https://server.test")
    expect(start.pathname).toBe("/v1/auth/github/start")
    expect(start.searchParams.get("origin")).toBe("http://client.test")
    expect(start.searchParams.get("challenge")).toBe(Buffer.from(new Bun.CryptoHasher("sha256").update(verifier).digest()).toString("base64url"))
    expect(server.sockets).toHaveLength(0)
    h.setFragment("#signIn=once")
    const returned = new SessionClient({ ...h.ports, openSocket: (url, handlers) => {
      expect(h.fragment()).toBe("")
      expect(h.pending.getItem(storageKeys.verifier)).toBeNull()
      return h.ports.openSocket(url, handlers)
    } })
    returned.resume()
    await until("signed in", () => returned.store.getState().status === "connected")
    expect(server.last().requests[0]).toMatchObject({ method: "auth.exchange", params: { code: "once", verifier, protocolVersion: 1 } })
    expect(h.storage.getItem(storageKeys.refreshToken("wss://server.test/v1/ws"))).toBe("refresh-1")
    expect(h.pending.getItem(storageKeys.signInServer)).toBeNull()
    returned.signOut()
  })

  test("a return missing either tab value sends no exchange and removes its fragment", () => {
    for (const missing of [storageKeys.verifier, storageKeys.signInServer]) {
      const server = new FakeServer()
      const h = fakePorts(server)
      h.pending.setItem(storageKeys.verifier, "verifier")
      h.pending.setItem(storageKeys.signInServer, "ws://server.test/v1/ws")
      h.pending.removeItem(missing)
      h.setFragment("#signIn=once")
      const client = new SessionClient(h.ports)
      client.resume()
      expect(h.fragment()).toBe("")
      expect(server.sockets).toHaveLength(0)
      expect(client.store.getState().error).toContain("no pending sign-in")
    }
  })

  test("denied, non-owner, and GitHub failures show messages and discard tab secrets", () => {
    for (const error of ["denied", "not_owner", "github_failed"]) {
      const server = new FakeServer()
      const h = fakePorts(server)
      h.pending.setItem(storageKeys.verifier, "verifier")
      h.pending.setItem(storageKeys.signInServer, "ws://server.test/v1/ws")
      h.setFragment(`#signInError=${error}`)
      const client = new SessionClient(h.ports)
      client.resume()
      expect(client.store.getState().error).toBeTruthy()
      expect(client.store.getState().status).toBe("signedOut")
      expect(server.sockets).toHaveLength(0)
      expect(h.fragment()).toBe("")
      expect(h.pending.entries.size).toBe(0)
    }
  })

  test("a failed exchange shows its error and forgets the verifier", async () => {
    const server = new FakeServer()
    const h = fakePorts(server)
    server.answer = () => ({ error: { code: ErrorCode.authenticationFailed, message: "invalid sign-in code" } })
    h.pending.setItem(storageKeys.verifier, "verifier")
    h.pending.setItem(storageKeys.signInServer, "ws://server.test/v1/ws")
    h.setFragment("#signIn=once")
    const client = new SessionClient(h.ports)
    client.resume()
    await until("failed exchange", () => client.store.getState().error !== null)
    expect(client.store.getState().error).toBe("invalid sign-in code")
    expect(h.pending.entries.size).toBe(0)
    expect(h.storage.getItem(storageKeys.refreshToken(SERVER_URL))).toBeNull()
  })

  test("RUN_ERROR and RUN_INTERRUPTED refresh session observation so active state clears", async () => {
    const server = new FakeServer()
    const h = fakePorts(server)
    h.storage.setItem(storageKeys.refreshToken(SERVER_URL), "refresh-0")
    const client = new SessionClient(h.ports)
    client.resume()
    await until("connected", () => client.store.getState().status === "connected")
    await client.open(SESSION)
    const socket = server.last()
    const beforeError = socket.methods().filter((method) => method === "session.observe").length
    socket.push(1, { type: "RUN_ERROR", runId: "r1", message: "insufficient credits", code: "model_failed" })
    await until("observe after RUN_ERROR", () =>
      socket.methods().filter((method) => method === "session.observe").length > beforeError,
    )
    const beforeInterrupted = socket.methods().filter((method) => method === "session.observe").length
    socket.push(2, { type: "RUN_INTERRUPTED", threadId: SESSION, runId: "r2" })
    await until("observe after RUN_INTERRUPTED", () =>
      socket.methods().filter((method) => method === "session.observe").length > beforeInterrupted,
    )
    client.signOut()
  })

  test("live streaming deltas coalesce into one store update per frame and flush before structural events", async () => {
    const server = new FakeServer()
    const h = fakePorts(server)
    let pendingFrame: (() => void) | null = null
    const client = new SessionClient({
      ...h.ports,
      scheduleFrame: (callback) => {
        pendingFrame = callback
        return () => {
          if (pendingFrame === callback) pendingFrame = null
        }
      },
    })
    h.storage.setItem(storageKeys.refreshToken(SERVER_URL), "refresh-0")
    client.resume()
    await until("connected", () => client.store.getState().status === "connected")
    await client.open(SESSION)
    const socket = server.last()
    for (const [seq, event] of firstTurn.slice(0, 4)) socket.push(seq, event)
    let notifications = 0
    const unsub = client.store.subscribe(() => {
      notifications++
    })
    for (let i = 0; i < 60; i++) {
      socket.push(5 + i, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "a" })
    }
    expect(notifications).toBe(0)
    expect(pendingFrame).not.toBeNull()
    pendingFrame!()
    expect(notifications).toBe(1)
    expect(texts(projection(client))).toEqual(["user:greet me", `agent:${"a".repeat(60)}:running`])
    // A structural event flushes buffered deltas before applying itself.
    socket.push(65, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "!" })
    socket.push(66, { type: "TEXT_MESSAGE_END", modelCallId: "mc1", messageId: "m1" })
    expect(pendingFrame).toBeNull()
    expect(texts(projection(client))).toEqual(["user:greet me", `agent:${"a".repeat(60)}!:running`])
    expect(projection(client).lastSeq).toBe(66)
    unsub()
    client.signOut()
  })

  test("opening a session preloads and caches timelines and title view and refreshes them on updates", async () => {
    const waitFor = async (what: string, condition: () => boolean) => {
      const deadline = Date.now() + 2_000
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
    const { server, client } = await signedIn()
    await client.open(SESSION)
    await waitFor("preloaded timelines and title view", () => {
      const state = client.store.getState()
      return state.timelines[SESSION] !== undefined && state.titleViews[SESSION] !== undefined
    })
    expect(client.store.getState().timelines[SESSION]).toEqual({
      currentCheckpointWindowPosition: 1,
      secondaryTimelines: [],
      primaryTimeline: [],
      trimmedOpenCount: 0,
    })
    expect(client.store.getState().titleViews[SESSION]).toEqual({
      title: "untitled",
      displayTitle: "Untitled",
      description: null,
      preferredSettings: null,
      builtin: true,
      providerId: null,
      toolsets: [],
      instructions: { source: "none", text: null },
      rules: [{ permission: "shell", pattern: "*", action: "ask", granted: false }],
      grants: [],
      hasGrants: false,
    })
    const socket = server.last()
    const beforeTimelines = socket.methods().filter((m) => m === "session.timelines.get").length
    socket.push(1, {
      type: "TIMELINE_ENTRY",
      runId: "r1",
      entry: { number: 1, kind: "open", fields: { Text: "track task" }, resolves: [] },
    })
    await waitFor("refreshed timelines after TIMELINE_ENTRY", () =>
      socket.methods().filter((m) => m === "session.timelines.get").length > beforeTimelines,
    )
    const beforeRevoke = socket.methods().filter((m) => m === "session.title.get").length
    expect(await client.revokeGrant(SESSION, "untitled", 1)).toBe(true)
    await waitFor("refreshed title view after revokeGrant", () =>
      socket.methods().filter((m) => m === "session.title.get").length > beforeRevoke,
    )
    const beforeClear = socket.methods().filter((m) => m === "session.title.get").length
    await client.clearGrants(SESSION, "untitled")
    await waitFor("refreshed title view after clearGrants", () =>
      socket.methods().filter((m) => m === "session.title.get").length > beforeClear,
    )
    client.signOut()
  })

  test("SESSION_REWOUND followed immediately by RUN_STARTED prunes rewound semantic entries and replaces them without stale duplicates", async () => {
    const waitFor = async (what: string, condition: () => boolean) => {
      const deadline = Date.now() + 2_000
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
      }
    }
    const turn = (id: string, position: number) => ({
      id,
      position,
      admittedAt: START + position * 10,
      inputEntryIds: [`u-${id}`],
      userMessageIds: [`in-${id}`],
      selection,
      selectionRevision: "s1",
      outcome: "completed" as const,
      workflow: null,
    })
    const userEntry = (id: string, position: number, turnId: string, text: string) => ({
      body: null,
      entry: {
        id,
        contentId: `c-${id}`,
        position,
        turnId,
        kind: "user-message" as const,
        authorship: { sessionId: SESSION, title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" as const },
        createdAt: START + position,
        inputId: `in-${turnId}`,
        sender,
        parts: [{ kind: "text" as const, text }],
      },
    })
    const agentEntry = (id: string, position: number, turnId: string, text: string) => ({
      body: null,
      entry: {
        id,
        contentId: `c-${id}`,
        position,
        turnId,
        kind: "agent-message" as const,
        authorship: { sessionId: SESSION, title: "untitled", model: { id: "alpha", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" as const },
        createdAt: START + position,
        modelCallId: `mc-${turnId}`,
        parts: [{ kind: "text" as const, text }],
      },
    })
    const snap = (id: string, turnId: string) => ({
      id,
      modelCallId: `mc-${turnId}`,
      turnId,
      checkpointWindowPosition: 1,
      committedAt: START + 5,
      itemCount: 2,
      toolCount: 0,
      body: { contentId: `c-${id}`, referenceId: id, byteLength: 64 },
    })

    let phase: "before" | "after" = "before"
    const { server, client } = await signedIn()
    const prevAnswer = server.answer.bind(server)
    server.answer = (request) => {
      if (request.method === "session.semantics.page") {
        if (request.params.object === "entries") {
          return {
            result: {
              object: "entries",
              revision: phase === "before" ? "rev-1" : "rev-2",
              latestCheckpointWindowSnapshotId: phase === "before" ? "snap-r2" : "snap-r2-new",
              nextCursor: null,
              items:
                phase === "before"
                  ? [
                      userEntry("u1", 1, "r1", "turn 1"),
                      agentEntry("a1", 2, "r1", "reply 1"),
                      userEntry("u2-old", 3, "r2", "turn 2 old"),
                      agentEntry("a2-old", 4, "r2", "reply 2 old"),
                    ]
                  : [
                      userEntry("u1", 1, "r1", "turn 1"),
                      agentEntry("a1", 2, "r1", "reply 1"),
                      userEntry("u2-new", 3, "r2-new", "turn 2 edited"),
                      agentEntry("a2-new", 4, "r2-new", "reply 2 edited"),
                    ],
            },
          }
        }
        return {
          result: {
            object: "turns",
            revision: phase === "before" ? "rev-1" : "rev-2",
            latestCheckpointWindowSnapshotId: phase === "before" ? "snap-r2" : "snap-r2-new",
            nextCursor: null,
            items:
              phase === "before"
                ? [turn("r1", 1), turn("r2", 2)]
                : [turn("r1", 1), turn("r2-new", 2)],
          },
        }
      }
      if (request.method === "session.checkpointWindows.snapshots") {
        return {
          result: {
            items:
              phase === "before"
                ? [snap("snap-r1", "r1"), snap("snap-r2", "r2")]
                : [snap("snap-r1", "r1"), snap("snap-r2-new", "r2-new")],
            nextCursor: null,
            latestSnapshotId: phase === "before" ? "snap-r2" : "snap-r2-new",
          },
        }
      }
      return prevAnswer(request)
    }

    await client.open(SESSION)
    await waitFor("initial semantic load", () => client.store.getState().semantic[SESSION]?.revision === "rev-1")
    expect(client.store.getState().semantic[SESSION]!.entries.map((item) => item.entry.id)).toEqual([
      "u1",
      "a1",
      "u2-old",
      "a2-old",
    ])

    // Hold semantic page responses so RUN_STARTED arrives while reloadSemantic is still in flight.
    phase = "after"
    server.held.add("session.semantics.page")
    const socket = server.last()
    socket.push(10, { type: "SESSION_REWOUND", runId: "r2", firstRemovedSeq: 5, clearedInputIds: [] })

    // Synchronous pruning removes rewound turn 2 entries/turns/snapshots immediately.
    const pruned = client.store.getState().semantic[SESSION]!
    expect(pruned.entries.map((item) => item.entry.id)).toEqual(["u1", "a1"])
    expect(pruned.turns.map((item) => item.id)).toEqual(["r1"])
    expect(pruned.checkpointWindowSnapshots.map((item) => item.id)).toEqual(["snap-r1"])

    // Immediate RUN_STARTED for the rerun turn must NOT cancel the full reload or union-merge stale turn 2 back in.
    socket.push(11, { type: "INPUT_RECEIVED", inputId: "in-r2-new", text: "turn 2 edited", mode: "steer", sender })
    socket.push(12, {
      type: "RUN_STARTED",
      threadId: SESSION,
      runId: "r2-new",
      selection,
      selectionRevision: "s1",
      cause: "user",
      userMessageIds: ["in-r2-new"],
      membership: [{ kind: "user", inputId: "in-r2-new" }],
    })

    server.held.delete("session.semantics.page")
    while (server.pending.length > 0) server.pending.shift()!()
    await waitFor("post-rewind full semantic reload", () => client.store.getState().semantic[SESSION]?.revision === "rev-2")

    const reloaded = client.store.getState().semantic[SESSION]!
    expect(reloaded.entries.map((item) => item.entry.id)).toEqual(["u1", "a1", "u2-new", "a2-new"])
    expect(reloaded.turns.map((item) => item.id)).toEqual(["r1", "r2-new"])
    expect(reloaded.checkpointWindowSnapshots.map((item) => item.id)).toEqual(["snap-r1", "snap-r2-new"])
    client.signOut()
  })

  test("media cache seeds, deduplicates concurrent loads, and revokes object URLs on signOut", async () => {
    const { client } = await signedIn()
    const created: Array<string> = []
    const revoked: Array<string> = []
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    let seq = 0
    URL.createObjectURL = () => {
      const next = `blob:test-media-${++seq}`
      created.push(next)
      return next
    }
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }

    try {
      let downloads = 0
      let resolveDownload: ((blob: Blob) => void) | null = null
      client.downloadContent = async () => {
        downloads += 1
        return new Promise<Blob>((resolve) => {
          resolveDownload = resolve
        })
      }

      // Seeding returns a synchronous cached URL and content blob without triggering downloadContent.
      const seededBlob = new Blob(["img"], { type: "image/png" })
      const seededUrl = client.seedMediaBlob(SESSION, "sha-1", "att-1", seededBlob)
      expect(seededUrl).toBe("blob:test-media-1")
      expect(client.cachedMediaUrl(SESSION, "sha-1", "att-1")).toBe("blob:test-media-1")
      expect(client.cachedContentBlob(SESSION, "sha-1", "att-1")).toBe(seededBlob)
      expect(await client.loadMediaUrl(SESSION, "sha-1", "att-1")).toBe("blob:test-media-1")
      expect(downloads).toBe(0)

      // Concurrent loads for the same key deduplicate into one downloadContent call.
      const p1 = client.loadMediaUrl(SESSION, "sha-2", "att-2")
      const p2 = client.loadMediaUrl(SESSION, "sha-2", "att-2")
      expect(downloads).toBe(1)
      resolveDownload!(new Blob(["img-2"], { type: "image/png" }))
      const [u1, u2] = await Promise.all([p1, p2])
      expect(u1).toBe("blob:test-media-2")
      expect(u2).toBe("blob:test-media-2")
      expect(client.cachedMediaUrl(SESSION, "sha-2", "att-2")).toBe("blob:test-media-2")

      // Signing out clears both object URL and content blob caches.
      client.signOut()
      expect(client.cachedMediaUrl(SESSION, "sha-1", "att-1")).toBeNull()
      expect(client.cachedMediaUrl(SESSION, "sha-2", "att-2")).toBeNull()
      expect(client.cachedContentBlob(SESSION, "sha-1", "att-1")).toBeNull()
      expect(revoked).toEqual(["blob:test-media-1", "blob:test-media-2"])
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })
})
