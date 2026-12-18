import { describe, expect, test } from "bun:test"
import {
  ErrorCode,
  PERMISSION_ACTION,
  QUESTIONS_ACTION,
  type MethodName,
  type ParamsOf,
  type ResultOf,
  type RetainedAttachmentRef,
  type SessionEvent,
  type SessionObservation,
  type SessionSummary,
} from "@ashe-agent/protocol"
import {
  PERMISSION_OPTION_IDS,
  PROTOCOL_VERSION,
  RequestError,
  createAcpAgent,
  createAcpClient,
  methods,
  ndJsonStream,
  type AcpActionRequest,
  type AcpBinaryAttachment,
  type AcpHarnessListeners,
  type AcpHarnessPort,
  type AcpSessionArtifactMeta,
  type SessionUpdate,
} from "../src/index.ts"

interface FakeSessionRecord {
  readonly summary: SessionSummary
  readonly events: Array<SessionEvent>
  busy: boolean
  canRetry: boolean
  activeTurnId: string | null
  windowUsed: number
  windowMax: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
}

const makeSummary = (id: string, sessionDir = "/workspace", title: string | null = null): SessionSummary => ({
  id,
  sessionDir,
  title,
  titleSource: "auto",
  agent: {
    sessionId: id,
    title: "untitled",
    model: { id: "openai/test-model", temperature: null, reasoningEffort: null },
  },
  selection: {
    title: "untitled",
    model: { id: "openai/test-model", temperature: null, reasoningEffort: null },
    maxCheckpointWindowSize: 256_000,
  },
  activeSelection: null,
  titleSettings: {},
  activity: "idle",
  createdAt: 1_700_000_000_000,
  lastSeq: 0,
})

const makeNotFoundError = (sessionId: string): Error =>
  Object.assign(new Error(`no session ${sessionId}`), { rpcCode: ErrorCode.notFound })

class FakeHarnessPort implements AcpHarnessPort {
  connected = true
  private seq = 1
  private nextSession = 1
  private listeners: AcpHarnessListeners | null = null
  readonly sessions = new Map<string, FakeSessionRecord>()
  readonly inputs: Array<ParamsOf<"session.input">> = []
  readonly completedActions: Array<ParamsOf<"action.complete">> = []
  readonly cancelledTurns: Array<ParamsOf<"session.cancel">> = []
  readonly retries: Array<string> = []
  readonly uploads: Array<AcpBinaryAttachment> = []
  readonly exported: Array<{ sessionId: string; eventCount: number; meta: AcpSessionArtifactMeta }> = []
  onInput: ((params: ParamsOf<"session.input">, port: FakeHarnessPort) => void) | null = null
  onRetry: ((sessionId: string, port: FakeHarnessPort) => void) | null = null
  onActionComplete: ((params: ParamsOf<"action.complete">, port: FakeHarnessPort) => void) | null = null
  onObserve: ((sessionId: string, obs: SessionObservation, port: FakeHarnessPort) => Promise<SessionObservation> | SessionObservation) | null = null
  onUploadAttachment: ((draftId: string, attachment: AcpBinaryAttachment) => Promise<void>) | null = null

  seedSession(id: string, sessionDir = "/workspace", events: ReadonlyArray<SessionEvent> = []): FakeSessionRecord {
    for (const ev of events) {
      if (ev.seq >= this.seq) this.seq = ev.seq + 1
    }
    const rec: FakeSessionRecord = {
      summary: makeSummary(id, sessionDir, `Title ${id}`),
      events: [...events],
      busy: false,
      canRetry: false,
      activeTurnId: null,
      windowUsed: 12_000,
      windowMax: 256_000,
      inputTokens: 1_000,
      outputTokens: 200,
      cachedTokens: 600,
    }
    this.sessions.set(id, rec)
    return rec
  }

  emitEvent(sessionId: string, event: SessionEvent["event"]): SessionEvent {
    const envelope: SessionEvent = {
      sessionId,
      seq: this.seq++,
      timestamp: 1_700_000_000_000 + this.seq * 5,
      event,
    }
    const rec = this.sessions.get(sessionId)
    if (rec !== undefined) rec.events.push(envelope)
    this.listeners?.onEvent(envelope)
    return envelope
  }

  emitAction(action: AcpActionRequest) {
    this.listeners?.onAction(action)
  }

  closeConnection(reason = "socket dropped") {
    this.connected = false
    this.listeners?.onClose(1006, reason)
  }

  subscribeListeners(listeners: AcpHarnessListeners): () => void {
    this.listeners = listeners
    return () => {
      if (this.listeners === listeners) this.listeners = null
    }
  }

  async uploadAttachment(draftId: string, attachment: AcpBinaryAttachment): Promise<RetainedAttachmentRef> {
    if (this.onUploadAttachment !== null) await this.onUploadAttachment(draftId, attachment)
    this.uploads.push(attachment)
    return {
      attachmentId: `att-${this.uploads.length}`,
      contentId: `cnt-${this.uploads.length}`,
      representationId: `cnt-${this.uploads.length}`,
      name: attachment.fileName,
      mediaType: attachment.mediaType,
      digest: "0".repeat(64),
    }
  }

  async exportSessionArtifacts(
    sessionId: string,
    events: ReadonlyArray<SessionEvent>,
    meta: AcpSessionArtifactMeta,
  ): Promise<void> {
    this.exported.push({ sessionId, eventCount: events.length, meta })
  }

  async rpc<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    switch (method) {
      case "session.create": {
        const id = `sess-${this.nextSession++}`
        const rec = this.seedSession(id)
        return { session: rec.summary } as ResultOf<M>
      }
      case "session.list": {
        return { sessions: [...this.sessions.values()].map((s) => s.summary) } as ResultOf<M>
      }
      case "session.observe": {
        const p = params as ParamsOf<"session.observe">
        const rec = this.sessions.get(p.sessionId)
        if (rec === undefined) throw makeNotFoundError(p.sessionId)
        const obs: SessionObservation = {
          sessionId: p.sessionId,
          revision: "rev-1",
          cursor: rec.events.at(-1)?.seq ?? 0,
          selection: rec.summary.selection,
          activeSelection: rec.busy ? rec.summary.selection : null,
          titleSettings: {},
          pending: [],
          execution: {
            activity: rec.busy ? "working" : "idle",
            activeTurnId: rec.activeTurnId,
            activeWorkflow: "none",
            retryReason: rec.canRetry ? "failed" : null,
            canRetry: rec.canRetry,
            canFork: true,
            canRewind: true,
            restorePending: false,
          },
          userTurnIds: [],
          checkpointWindow: {
            position: 1,
            checkpointWindowSize: rec.windowUsed,
            maxCheckpointWindowSize: rec.windowMax,
            reserve: 40_000,
            latestSnapshotId: null,
          },
          providerUsage: {
            inputTokens: rec.inputTokens,
            outputTokens: rec.outputTokens,
            reasoningTokens: 50,
            cachedTokens: rec.cachedTokens,
            cacheMeasuredInputTokens: rec.inputTokens,
            modelCalls: 1,
            rewindCount: 0,
          },
          attention: [],
          pendingActions: [],
        }
        const resolved = this.onObserve !== null ? await this.onObserve(p.sessionId, obs, this) : obs
        return resolved as ResultOf<M>
      }
      case "session.subscribe": {
        const p = params as ParamsOf<"session.subscribe">
        const rec = this.sessions.get(p.sessionId)
        if (rec === undefined) throw makeNotFoundError(p.sessionId)
        return {
          session: rec.summary,
          events: p.replay === "compact" ? [...rec.events] : [],
        } as ResultOf<M>
      }
      case "session.unsubscribe": {
        return {} as ResultOf<M>
      }
      case "session.input": {
        const p = params as ParamsOf<"session.input">
        const rec = this.sessions.get(p.sessionId)
        if (rec === undefined) throw makeNotFoundError(p.sessionId)
        this.inputs.push(p)
        rec.busy = true
        rec.activeTurnId = `turn-${this.inputs.length}`
        rec.canRetry = false
        queueMicrotask(() => this.onInput?.(p, this))
        return {
          inputId: `in-${this.inputs.length}`,
          submissionId: p.submissionId ?? `sub-${this.inputs.length}`,
          receipt: {
            submissionId: p.submissionId ?? `sub-${this.inputs.length}`,
            inputId: `in-${this.inputs.length}`,
            disposition: "started",
            runId: rec.activeTurnId,
          },
        } as ResultOf<M>
      }
      case "session.cancel": {
        const p = params as ParamsOf<"session.cancel">
        this.cancelledTurns.push(p)
        const rec = this.sessions.get(p.sessionId)
        if (rec !== undefined) {
          const prevTurn = rec.activeTurnId
          const wasBusy = rec.busy
          rec.busy = false
          rec.activeTurnId = null
          if (wasBusy && prevTurn !== null) {
            this.emitEvent(p.sessionId, {
              type: "TURN_FINISHED",
              sessionId: p.sessionId,
              runId: prevTurn,
              outcome: { type: "cancelled" },
            })
          }
        }
        return { outcome: "cancelled", currentTurnId: null } as ResultOf<M>
      }
      case "session.retry": {
        const p = params as ParamsOf<"session.retry">
        const rec = this.sessions.get(p.sessionId)
        if (rec === undefined) throw makeNotFoundError(p.sessionId)
        this.retries.push(p.sessionId)
        rec.busy = true
        rec.canRetry = false
        queueMicrotask(() => this.onRetry?.(p.sessionId, this))
        return {} as ResultOf<M>
      }
      case "action.complete": {
        const p = params as ParamsOf<"action.complete">
        this.completedActions.push(p)
        queueMicrotask(() => this.onActionComplete?.(p, this))
        return {} as ResultOf<M>
      }
      default:
        throw new Error(`Unexpected fake RPC method: ${method}`)
    }
  }
}

const expectRpcError = async (promise: Promise<unknown>, expectedCode?: number): Promise<RequestError> => {
  try {
    await promise
  } catch (err) {
    expect(err).toBeInstanceOf(RequestError)
    if (expectedCode !== undefined) {
      expect((err as RequestError).code).toBe(expectedCode)
    }
    return err as RequestError
  }
  throw new Error(`Expected RequestError${expectedCode === undefined ? "" : ` (${expectedCode})`}, but resolved`)
}

describe("@ashe-agent/acp component tests", () => {
  test("handshakes initialize, runs multi-turn prompts with streaming updates, attachments, usage, and session lifecycle", async () => {
    const port = new FakeHarnessPort()
    let turn = 0
    port.onInput = (params) => {
      turn += 1
      const rec = port.sessions.get(params.sessionId)!
      const auth = { sessionId: params.sessionId, title: "untitled", model: { id: "m", temperature: null, reasoningEffort: null } } as const
      const own = { kind: "local" } as const
      port.emitEvent(params.sessionId, { type: "ITEM_DELTA", modelCallId: `m${turn}`, itemId: `r${turn}`, field: "reasoning", delta: "checking" })
      port.emitEvent(params.sessionId, {
        type: "ITEM_STARTED",
        item: {
          id: `it-tc-${turn}`,
          contentId: null,
          position: null,
          turnId: `turn-${turn}`,
          authorship: auth,
          ownership: own,
          createdAt: 1,
          kind: "tool",
          tool: {
            id: `tc-${turn}`,
            modelCallId: `m${turn}`,
            providerCallId: `tc-${turn}`,
            parentInvocationId: null,
            name: "shell_command",
            arguments: { id: `arg-${turn}`, kind: "structured", value: "" },
            startedAt: null,
            settledAt: null,
            outcome: null,
            result: null,
            captures: [],
          },
        },
      })
      port.emitEvent(params.sessionId, { type: "ITEM_DELTA", modelCallId: `m${turn}`, itemId: `it-tc-${turn}`, field: "tool_args", delta: '{"cmd":"pwd"}' })
      port.emitEvent(params.sessionId, {
        type: "ITEM_COMPLETED",
        item: {
          id: `it-tc-${turn}`,
          contentId: `c-tc-${turn}`,
          position: 1,
          turnId: `turn-${turn}`,
          authorship: auth,
          ownership: own,
          createdAt: 2,
          kind: "tool",
          tool: {
            id: `tc-${turn}`,
            modelCallId: `m${turn}`,
            providerCallId: `tc-${turn}`,
            parentInvocationId: null,
            name: "shell_command",
            arguments: { id: `arg-${turn}`, kind: "structured", value: { cmd: "pwd" } },
            startedAt: 1,
            settledAt: 2,
            outcome: "success",
            result: { content: [{ id: `rt-${turn}`, kind: "text", text: "/workspace\n" }], structured: null },
            captures: [],
          },
        },
      })
      port.emitEvent(params.sessionId, { type: "ITEM_DELTA", modelCallId: `m${turn}`, itemId: `a${turn}`, field: "text", delta: `Reply ${turn}: ${params.text}` })
      port.emitEvent(params.sessionId, { type: "MODEL_CALL_COMMITTED", runId: `turn-${turn}`, modelCallId: `m${turn}`, snapshotId: `snap-${turn}` })
      rec.busy = false
      rec.activeTurnId = null
      rec.inputTokens = 1_500 * turn
      rec.outputTokens = 250 * turn
      port.emitEvent(params.sessionId, { type: "TURN_FINISHED", sessionId: params.sessionId, runId: `turn-${turn}`, outcome: { type: "success" } })
    }

    const runtime = createAcpAgent({ port, version: "rev-test", permissionPolicy: "always" })
    const updates: Array<SessionUpdate> = []
    const clientApp = createAcpClient({ name: "test-client" })
    clientApp.onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params.update)
    })

    await clientApp.connectWith(runtime.app, async (ctx) => {
      // Pre-initialize calls are rejected with -32600
      await expectRpcError(ctx.request(methods.agent.session.new, { cwd: "/workspace", mcpServers: [] }), -32600)

      // Invalid version rejected with -32022
      await expectRpcError(ctx.request(methods.agent.initialize, { protocolVersion: 0 }), -32022)

      const init = await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION })
      expect(init.protocolVersion).toBe(1)
      expect(init.agentInfo?.name).toBe("ashe-agent")
      expect(init.agentInfo?.version).toBe("rev-test")
      expect(init.agentCapabilities?.loadSession).toBe(true)
      expect(init.agentCapabilities?.promptCapabilities?.image).toBe(true)
      expect(init.agentCapabilities?.sessionCapabilities?.list).toEqual({})
      expect(init.agentCapabilities?.sessionCapabilities?.resume).toEqual({})
      expect(init.agentCapabilities?.sessionCapabilities?.close).toEqual({})

      // Relative cwd rejected with -32602
      await expectRpcError(ctx.request(methods.agent.session.new, { cwd: "relative/dir", mcpServers: [] }), -32602)

      // Unknown sessionId returns -32002
      await expectRpcError(
        ctx.request(methods.agent.session.prompt, { sessionId: "missing", prompt: [{ type: "text", text: "hi" }] }),
        -32002,
      )

      const created = await ctx.request(methods.agent.session.new, { cwd: "/workspace", mcpServers: [] })
      expect(created.sessionId).toBe("sess-1")

      const r1 = await ctx.request(methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [
          { type: "text", text: "First turn" },
          { type: "image", data: Buffer.from("img").toString("base64"), mimeType: "image/png" },
        ],
      })
      expect(r1.stopReason).toBe("end_turn")
      expect((r1._meta as { usage?: { inputTokens?: number; totalTokens?: number } })?.usage?.inputTokens).toBe(1500)
      expect(port.uploads).toHaveLength(1)
      expect(port.inputs[0]!.attachments).toHaveLength(1)

      const r2 = await ctx.request(methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Second turn" }],
      })
      expect(r2.stopReason).toBe("end_turn")
      expect((r2._meta as { usage?: { inputTokens?: number } })?.usage?.inputTokens).toBe(3000)

      const listed = await ctx.request(methods.agent.session.list, { cwd: "/workspace" })
      expect(listed.sessions.map((s) => s.sessionId)).toEqual(["sess-1"])

      await ctx.request(methods.agent.session.close, { sessionId: created.sessionId })
      await expectRpcError(
        ctx.request(methods.agent.session.prompt, { sessionId: created.sessionId, prompt: [{ type: "text", text: "after close" }] }),
        -32002,
      )

      // session/resume reattaches without replaying old events
      const updatesBeforeResume = updates.length
      await ctx.request(methods.agent.session.resume, { sessionId: created.sessionId, cwd: "/workspace", mcpServers: [] })
      expect(updates.length).toBe(updatesBeforeResume)
      await expectRpcError(
        ctx.request(methods.agent.session.resume, { sessionId: "does-not-exist", cwd: "/workspace", mcpServers: [] }),
        -32002,
      )
    })

    expect(updates.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(true)
    expect(updates.some((u) => u.sessionUpdate === "tool_call" && u.name === "shell_command")).toBe(true)
    expect(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed")).toBe(true)
    expect(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("Reply 2"))).toBe(true)
    expect(updates.some((u) => u.sessionUpdate === "usage_update" && u.size === 256_000)).toBe(true)
    expect(port.exported.length).toBeGreaterThanOrEqual(2)
    await runtime.dispose()
  })

  test("forwards permission requests, surfaces questions for next-turn repliedByMessage, and supports session/load replay", async () => {
    const port = new FakeHarnessPort()
    const preAuth = { sessionId: "pre-existing", title: "untitled", model: { id: "m", temperature: null, reasoningEffort: null } } as const
    const localOwn = { kind: "local" } as const
    port.seedSession("pre-existing", "/repo", [
      {
        sessionId: "pre-existing",
        seq: 1,
        timestamp: 1_700_000_000_001,
        event: {
          type: "ITEM_COMPLETED",
          item: {
            id: "in-old",
            contentId: "c-in-old",
            position: 1,
            turnId: "t0",
            authorship: preAuth,
            ownership: localOwn,
            createdAt: 1_700_000_000_001,
            kind: "user",
            inputId: "in-old",
            sender: { kind: "token", tokenId: "t", name: "acp" },
            parts: [{ kind: "text", text: "Old question" }],
          },
        },
      },
      {
        sessionId: "pre-existing",
        seq: 2,
        timestamp: 1_700_000_000_002,
        event: { type: "ITEM_DELTA", modelCallId: "m0", itemId: "a0", field: "text", delta: "Old answer" },
      },
    ])

    let stage = 0
    port.onInput = (params) => {
      stage += 1
      if (stage === 1) {
        port.emitEvent(params.sessionId, {
          type: "ITEM_STARTED",
          item: {
            id: "it-tc-perm-1",
            contentId: null,
            position: null,
            turnId: "turn-1",
            authorship: preAuth,
            ownership: localOwn,
            createdAt: 1,
            kind: "tool",
            tool: {
              id: "tc-perm-1",
              modelCallId: "m1",
              providerCallId: "tc-perm-1",
              parentInvocationId: null,
              name: "shell_command",
              arguments: { id: "a-perm-1", kind: "structured", value: "" },
              startedAt: null,
              settledAt: null,
              outcome: null,
              result: null,
              captures: [],
            },
          },
        })
        port.emitEvent(params.sessionId, {
          type: "PERMISSION_REQUESTED",
          requestId: "req-1",
          runId: "turn-1",
          toolCallId: "tc-perm-1",
          permission: "shell_command",
          subjects: ["pytest"],
          patterns: ["pytest"],
        })
        port.emitAction({
          actionId: "act-perm",
          sessionId: params.sessionId,
          name: PERMISSION_ACTION,
          arguments: { requestId: "req-1", permission: "shell_command", subjects: ["pytest"], patterns: ["pytest"] },
        })
      }
    }
    port.onActionComplete = (params) => {
      const rec = port.sessions.get(params.sessionId)!
      if (params.actionId === "act-perm") {
        port.emitAction({
          actionId: "act-q",
          sessionId: params.sessionId,
          name: QUESTIONS_ACTION,
          arguments: {
            questionSetId: "qs-1",
            questions: [
              {
                id: "q1",
                header: "Format",
                question: "JSON or YAML?",
                options: [
                  { label: "JSON", description: "Machine readable" },
                  { label: "YAML", description: "Human readable" },
                ],
              },
            ],
          },
        })
      } else if (params.actionId === "act-q") {
        port.emitEvent(params.sessionId, { type: "ITEM_DELTA", modelCallId: "m2", itemId: "a2", field: "text", delta: "Using YAML." })
        rec.busy = false
        rec.activeTurnId = null
        port.emitEvent(params.sessionId, { type: "TURN_FINISHED", sessionId: params.sessionId, runId: "turn-2", outcome: { type: "success" } })
      }
    }

    const runtime = createAcpAgent({ port, version: "rev-test", permissionPolicy: "ask", questionPolicy: "surface" })
    const updates: Array<SessionUpdate> = []
    let permissionAsked = 0
    const permissionToolCallIds: Array<string> = []

    const clientApp = createAcpClient({ name: "test-client" })
    clientApp.onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params.update)
    })
    clientApp.onRequest(methods.client.session.requestPermission, ({ params }) => {
      permissionAsked += 1
      permissionToolCallIds.push(params.toolCall.toolCallId)
      return { outcome: { outcome: "selected", optionId: PERMISSION_OPTION_IDS.once } }
    })

    await clientApp.connectWith(runtime.app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 })
      await ctx.request(methods.agent.session.load, { sessionId: "pre-existing", cwd: "/repo", mcpServers: [] })

      const turn1 = await ctx.request(methods.agent.session.prompt, {
        sessionId: "pre-existing",
        prompt: [{ type: "text", text: "Export config" }],
      })
      expect(turn1.stopReason).toBe("end_turn")
      expect(permissionAsked).toBe(1)
      expect(permissionToolCallIds).toEqual(["tc-perm-1"])
      expect(port.completedActions[0]).toEqual({
        sessionId: "pre-existing",
        actionId: "act-perm",
        result: { answer: "once" },
      })

      // Turn 2 answers the surfaced clarifying question; adapter submits steer input then completes repliedByMessage
      const turn2 = await ctx.request(methods.agent.session.prompt, {
        sessionId: "pre-existing",
        prompt: [{ type: "text", text: "Use YAML please." }],
      })
      expect(turn2.stopReason).toBe("end_turn")
      expect(port.inputs[1]!.mode).toBe("steer")
      expect(port.completedActions[1]).toEqual({
        sessionId: "pre-existing",
        actionId: "act-q",
        result: { kind: "repliedByMessage" },
      })
    })

    expect(updates.some((u) => u.sessionUpdate === "user_message_chunk" && u.content.type === "text" && u.content.text === "Old question")).toBe(true)
    expect(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("JSON or YAML?"))).toBe(true)
    expect(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text === "Using YAML.")).toBe(true)
    await runtime.dispose()
  })

  test("handles session/cancel, transient retry backoff, and wire-level ndJsonStream framing", async () => {
    const port = new FakeHarnessPort()
    let mode: "retry" | "cancel" = "retry"
    let cancelTurnStartedResolve: (() => void) | null = null
    const cancelTurnStarted = new Promise<void>((resolve) => {
      cancelTurnStartedResolve = resolve
    })
    port.onInput = (params) => {
      const rec = port.sessions.get(params.sessionId)!
      if (mode === "retry") {
        rec.busy = false
        rec.canRetry = true
        port.emitEvent(params.sessionId, { type: "TURN_ERROR", runId: "turn-1", message: "transient upstream reset" })
      } else {
        cancelTurnStartedResolve?.()
      }
    }
    port.onRetry = (sessionId) => {
      const rec = port.sessions.get(sessionId)!
      port.emitEvent(sessionId, { type: "ITEM_DELTA", modelCallId: "m-retry", itemId: "a-retry", field: "text", delta: "Recovered" })
      port.emitEvent(sessionId, { type: "MODEL_CALL_COMMITTED", runId: "turn-1", modelCallId: "m-retry", snapshotId: "s-retry" })
      rec.busy = false
      rec.activeTurnId = null
      port.emitEvent(sessionId, { type: "TURN_FINISHED", sessionId, runId: "turn-1", outcome: { type: "success" } })
    }

    const runtime = createAcpAgent({
      port,
      version: "rev-ndjson",
      permissionPolicy: "always",
      retry: { maxConsecutiveRetries: 2, initialDelayMs: 1, maxDelayMs: 5, sleep: async () => {} },
    })

    const c2a = new TransformStream<Uint8Array, Uint8Array>()
    const a2c = new TransformStream<Uint8Array, Uint8Array>()
    const agentConn = runtime.app.connect(ndJsonStream(a2c.writable, c2a.readable))
    const clientStream = ndJsonStream(c2a.writable, a2c.readable)

    const clientApp = createAcpClient({ name: "wire-client" })
    const chunks: Array<string> = []
    clientApp.onNotification(methods.client.session.update, ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
        chunks.push(params.update.content.text)
      }
    })

    await clientApp.connectWith(clientStream, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 })
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/app", mcpServers: [] })

      // Transient TURN_ERROR recovers via retry
      const res1 = await ctx.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "Retry test" }],
      })
      expect(res1.stopReason).toBe("end_turn")
      expect(port.retries).toEqual([sessionId])
      expect(chunks).toContain("Recovered")

      // session/cancel cancels active prompt cleanly
      mode = "cancel"
      const promptPromise = ctx.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "Cancel me" }],
      })
      await cancelTurnStarted
      await ctx.notify(methods.agent.session.cancel, { sessionId })
      const res2 = await promptPromise
      expect(res2.stopReason).toBe("cancelled")
      expect(port.cancelledTurns.length).toBeGreaterThanOrEqual(1)
    })

    agentConn.close()
    await runtime.dispose()
  })

  test("rejects concurrent prompts on same session and refuses questions under questionPolicy=fail", async () => {
    const port = new FakeHarnessPort()
    let failQuestionMode = false
    let longTurnStartedResolve: (() => void) | null = null
    const longTurnStarted = new Promise<void>((resolve) => {
      longTurnStartedResolve = resolve
    })
    port.onInput = (params) => {
      if (failQuestionMode) {
        port.emitAction({
          actionId: "act-q-fail",
          sessionId: params.sessionId,
          name: QUESTIONS_ACTION,
          arguments: { questionSetId: "qs-f", questions: [] },
        })
      } else {
        longTurnStartedResolve?.()
      }
    }

    const runtime = createAcpAgent({ port, version: "rev-edge", questionPolicy: "fail" })
    const clientApp = createAcpClient({ name: "edge-client" })

    await clientApp.connectWith(runtime.app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 })
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/app", mcpServers: [] })
      const first = ctx.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "long prompt" }],
      })
      await longTurnStarted
      await expectRpcError(
        ctx.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "overlapping prompt" }],
        }),
        -32600,
      )
      await ctx.notify(methods.agent.session.cancel, { sessionId })
      expect((await first).stopReason).toBe("cancelled")
      failQuestionMode = true
      const refused = await ctx.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "ask me" }],
      })
      expect(refused.stopReason).toBe("refusal")
    })

    await runtime.dispose()
  })

  test("cancels harness turn and rejects on timeout expiry when deadline has elapsed on loop entry", async () => {
    const port = new FakeHarnessPort()
    const runtime = createAcpAgent({ port, version: "rev-timeout", turnTimeoutSec: 0 })
    const clientApp = createAcpClient({ name: "timeout-client" })

    await clientApp.connectWith(runtime.app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 })
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/app", mcpServers: [] })
      const err = await expectRpcError(
        ctx.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "hang" }],
        }),
        -32603,
      )
      expect(err.message).toContain("timed out")
      expect(port.cancelledTurns.length).toBeGreaterThanOrEqual(1)
    })

    await runtime.dispose()
  })

  test("processes queued TURN_ERROR arriving while post-TURN_FINISHED session.observe is in flight", async () => {
    const port = new FakeHarnessPort()
    let observeCalls = 0
    port.onInput = (params) => {
      const rec = port.sessions.get(params.sessionId)!
      rec.busy = false
      rec.activeTurnId = null
      port.emitEvent(params.sessionId, {
        type: "TURN_FINISHED",
        sessionId: params.sessionId,
        runId: "turn-1",
        outcome: { type: "success" },
      })
    }
    port.onObserve = async (sessionId, obs) => {
      observeCalls += 1
      if (observeCalls === 1) {
        // First observe after session.input sees the session busy so the wait loop enters.
        return { ...obs, execution: { ...obs.execution, activity: "working", activeTurnId: "turn-1" } }
      }
      if (observeCalls === 2) {
        // While post-TURN_FINISHED observe is in flight, a follow-up turn fails with TURN_ERROR.
        port.emitEvent(sessionId, { type: "TURN_ERROR", runId: "turn-2", message: "turn-2 fatal error" })
      }
      return obs
    }

    const runtime = createAcpAgent({
      port,
      version: "rev-error-race",
      retry: { maxConsecutiveRetries: 0 },
    })
    const clientApp = createAcpClient({ name: "error-race-client" })

    await clientApp.connectWith(runtime.app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 })
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/app", mcpServers: [] })
      const err = await expectRpcError(
        ctx.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "trigger follow-up error" }],
        }),
        -32603,
      )
      expect(err.message).toContain("turn-2 fatal error")
    })

    await runtime.dispose()
  })

  test("session/close cancels active prompt, waits for settlement, emits no post-close updates, and exports once", async () => {
    const port = new FakeHarnessPort()
    let turnStartedResolve: (() => void) | null = null
    const turnStarted = new Promise<void>((resolve) => {
      turnStartedResolve = resolve
    })
    port.onInput = () => {
      turnStartedResolve?.()
    }

    const runtime = createAcpAgent({ port, version: "rev-close" })
    const postCloseUpdates: Array<SessionUpdate> = []
    let closedReturned = false
    const clientApp = createAcpClient({ name: "close-client" })
    clientApp.onNotification(methods.client.session.update, ({ params }) => {
      if (closedReturned) postCloseUpdates.push(params.update)
    })

    await clientApp.connectWith(runtime.app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 })
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/app", mcpServers: [] })

      const promptPromise = ctx.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "still running" }],
      })
      await turnStarted

      await ctx.request(methods.agent.session.close, { sessionId })
      closedReturned = true
      const promptRes = await promptPromise
      expect(promptRes.stopReason).toBe("cancelled")
      expect(port.cancelledTurns.length).toBeGreaterThanOrEqual(1)
      expect(port.exported).toHaveLength(1)
      expect(postCloseUpdates).toEqual([])
    })

    await runtime.dispose()
  })

  test("blocks concurrent session/prompt and honors session/cancel while attachment uploads are in flight", async () => {
    const port = new FakeHarnessPort()
    let releaseUpload: (() => void) | null = null
    let uploadStartedResolve: (() => void) | null = null
    const resetUploadGate = () => {
      const started = new Promise<void>((resolve) => {
        uploadStartedResolve = resolve
      })
      const gate = new Promise<void>((resolve) => {
        releaseUpload = resolve
      })
      port.onUploadAttachment = async () => {
        uploadStartedResolve?.()
        await gate
      }
      return started
    }

    port.onInput = (params) => {
      const rec = port.sessions.get(params.sessionId)!
      rec.busy = false
      rec.activeTurnId = null
      port.emitEvent(params.sessionId, {
        type: "TURN_FINISHED",
        sessionId: params.sessionId,
        runId: "turn-1",
        outcome: { type: "success" },
      })
    }

    const runtime = createAcpAgent({ port, version: "rev-upload" })
    const clientApp = createAcpClient({ name: "upload-client" })
    const imgData = Buffer.from("img").toString("base64")

    await clientApp.connectWith(runtime.app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 })
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/app", mcpServers: [] })

      const upload1Started = resetUploadGate()
      const p1 = ctx.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [
          { type: "text", text: "first with image" },
          { type: "image", data: imgData, mimeType: "image/png" },
        ],
      })
      await upload1Started
      await expectRpcError(
        ctx.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "second concurrent" }],
        }),
        -32600,
      )
      releaseUpload?.()
      expect((await p1).stopReason).toBe("end_turn")
      expect(port.inputs).toHaveLength(1)

      // Cancel while upload is in flight skips session.input completely
      const upload2Started = resetUploadGate()
      const p2 = ctx.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [
          { type: "text", text: "cancelled during upload" },
          { type: "image", data: imgData, mimeType: "image/png" },
        ],
      })
      await upload2Started
      await ctx.notify(methods.agent.session.cancel, { sessionId })
      releaseUpload?.()
      expect((await p2).stopReason).toBe("cancelled")
      expect(port.inputs).toHaveLength(1)
    })

    await runtime.dispose()
  })

  test("aborts retry backoff promptly when harness connection closes", async () => {
    const port = new FakeHarnessPort()
    let sleepStartedResolve: (() => void) | null = null
    const sleepStarted = new Promise<void>((resolve) => {
      sleepStartedResolve = resolve
    })
    let sleepAborted = false

    port.onInput = (params) => {
      const rec = port.sessions.get(params.sessionId)!
      rec.busy = false
      rec.canRetry = true
      port.emitEvent(params.sessionId, { type: "TURN_ERROR", runId: "turn-1", message: "transient" })
    }

    const runtime = createAcpAgent({
      port,
      version: "rev-close-backoff",
      retry: {
        maxConsecutiveRetries: 2,
        initialDelayMs: 30_000,
        maxDelayMs: 30_000,
        sleep: (_ms, signal) =>
          new Promise<void>((resolve) => {
            sleepStartedResolve?.()
            signal?.addEventListener(
              "abort",
              () => {
                sleepAborted = true
                resolve()
              },
              { once: true },
            )
          }),
      },
    })

    const clientApp = createAcpClient({ name: "close-backoff-client" })
    await clientApp.connectWith(runtime.app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 })
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/app", mcpServers: [] })
      const promptPromise = ctx.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "disconnect during backoff" }],
      })
      await sleepStarted
      port.closeConnection("upstream socket lost")
      await expectRpcError(promptPromise, -32603)
      expect(sleepAborted).toBe(true)
    })

    await runtime.dispose()
  })
})
