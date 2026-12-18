import { isAbsolute } from "node:path"
import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
  type AgentApp,
  type AgentContext,
  type PromptResponse,
  type SessionInfo,
  type SessionUpdate,
  type StopReason,
} from "@agentclientprotocol/sdk"
import {
  ErrorCode,
  PERMISSION_ACTION,
  QUESTIONS_ACTION,
  type PermissionActionArgs,
  type PermissionAnswer,
  type QuestionsActionArgs,
  type QuestionsActionResult,
  type ResultOf,
  type RetainedAttachmentRef,
  type SessionEvent,
  type SessionObservation,
} from "@ashe-agent/protocol"
import {
  buildPermissionOptions,
  createToolStreamTracker,
  formatQuestionsForMessage,
  mapPermissionOutcome,
  mapSessionEventToUpdates,
  promptBlocksToInput,
  type ToolStreamTracker,
} from "./mapping.ts"
import type {
  AcpActionCancelNotice,
  AcpActionRequest,
  AcpHarnessPort,
  AcpPermissionPolicy,
  AcpQuestionPolicy,
  AcpRetryOptions,
  CreateAcpAgentOptions,
} from "./port.ts"

const DEFAULT_INITIAL_RETRY_DELAY_MS = 2_000
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000
const DEFAULT_TOTAL_RETRY_MULTIPLIER = 4
const DEFAULT_TURN_TIMEOUT_SEC = 3_600

interface RetryBudget {
  noteProgress(): void
  planDelayMs(remainingMs: number): number | null
  recordRetry(): void
  total(): number
}

const createRetryBudget = (opts: AcpRetryOptions): RetryBudget => {
  const maxConsecutive = Math.max(0, opts.maxConsecutiveRetries)
  const initialDelayMs = opts.initialDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS
  const maxDelayMs = opts.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS
  const maxTotal = maxConsecutive * Math.max(1, opts.totalMultiplier ?? DEFAULT_TOTAL_RETRY_MULTIPLIER)
  const random = opts.random ?? Math.random
  let consecutive = 0
  let total = 0

  return {
    noteProgress() {
      consecutive = 0
    },
    planDelayMs(remainingMs: number) {
      if (maxConsecutive === 0 || consecutive >= maxConsecutive || total >= maxTotal || remainingMs <= 0) return null
      const base = Math.min(maxDelayMs, initialDelayMs * 2 ** consecutive)
      const unit = Math.min(1, Math.max(0, random()))
      const delay = Math.min(maxDelayMs, Math.max(1, Math.round(base * (0.8 + 0.4 * unit))))
      return delay < remainingMs ? delay : null
    },
    recordRetry() {
      consecutive += 1
      total += 1
    },
    total() {
      return total
    },
  }
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })

const isSessionBusy = (obs: SessionObservation): boolean =>
  obs.execution.activity === "working" ||
  obs.execution.activeWorkflow !== "none" ||
  obs.pending.length > 0 ||
  obs.pendingActions.length > 0

const isNotFoundRpcError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false
  const rec = error as { readonly rpcCode?: unknown; readonly code?: unknown }
  return rec.rpcCode === ErrorCode.notFound || rec.code === ErrorCode.notFound
}

const buildUsageMeta = (obs: SessionObservation): Record<string, unknown> | null => {
  const u = obs.providerUsage
  if (u.inputTokens === null && u.outputTokens === null && u.cachedTokens === null && u.reasoningTokens === null) {
    return null
  }
  const inputTokens = u.inputTokens ?? 0
  const outputTokens = u.outputTokens ?? 0
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(u.cachedTokens === null ? {} : { cachedTokens: u.cachedTokens }),
    ...(u.reasoningTokens === null ? {} : { reasoningTokens: u.reasoningTokens }),
  }
}

type TurnSignal =
  | { readonly kind: "finished"; readonly outcome: "success" | "cancelled" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "interrupted" }
  | { readonly kind: "closed"; readonly reason: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "question_surfaced" }
  | { readonly kind: "question_refused" }

interface ActivePromptState {
  readonly client: AgentContext
  readonly abortController: AbortController
  readonly signalQueue: Array<TurnSignal>
  waiter: ((sig: TurnSignal) => void) | null
  cancelled: boolean
  questionRefused: boolean
  onModelCallCommitted: (() => void) | null
  actionChain: Promise<void>
  readonly actionControllers: Map<string, AbortController>
  readonly canceledActionIds: Set<string>
  readonly settled: Promise<void>
  readonly resolveSettled: () => void
}

interface ActiveSessionState {
  readonly sessionId: string
  readonly cwd: string
  readonly startedAt: number
  lastSeq: number
  retries: number
  lastError: string | null
  closed: boolean
  readonly events: Array<SessionEvent>
  readonly tracker: ToolStreamTracker
  readonly permissionToolCalls: Map<string, string>
  notifyChain: Promise<void>
  activePrompt: ActivePromptState | null
  pendingQuestion: AcpActionRequest | null
}

export interface AcpAgentRuntime {
  readonly app: AgentApp
  readonly activeSessionIds: () => ReadonlyArray<string>
  readonly flushAll: () => Promise<void>
  readonly dispose: () => Promise<void>
}

const requireAbsoluteCwd = (cwd: string): string => {
  if (!cwd || !isAbsolute(cwd)) {
    throw RequestError.invalidParams({ cwd }, "cwd must be an absolute path")
  }
  return cwd
}

/**
 * Creates a stable ACP v1 (`protocolVersion: 1`) agent wired to an `AcpHarnessPort`.
 */
export const createAcpAgent = (options: CreateAcpAgentOptions): AcpAgentRuntime => {
  const { port } = options
  const permissionPolicy: AcpPermissionPolicy = options.permissionPolicy ?? "ask"
  const questionPolicy: AcpQuestionPolicy = options.questionPolicy ?? "surface"
  const turnTimeoutSec = options.turnTimeoutSec ?? DEFAULT_TURN_TIMEOUT_SEC
  const retryOptions: AcpRetryOptions = options.retry ?? { maxConsecutiveRetries: 4 }
  const sleep = retryOptions.sleep ?? defaultSleep
  const diag = options.onDiagnostic ?? (() => {})

  const sessions = new Map<string, ActiveSessionState>()
  const app = agent({ name: "ashe-agent" })

  const enqueueSignal = (prompt: ActivePromptState, signal: TurnSignal) => {
    if (prompt.waiter !== null) {
      const resolve = prompt.waiter
      prompt.waiter = null
      resolve(signal)
      return
    }
    prompt.signalQueue.push(signal)
  }

  const nextSignal = (prompt: ActivePromptState, deadlineMs: number): Promise<TurnSignal | "timeout"> => {
    if (prompt.signalQueue.length > 0) return Promise.resolve(prompt.signalQueue.shift()!)
    const remaining = deadlineMs - Date.now()
    if (remaining <= 0) return Promise.resolve("timeout")
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (prompt.waiter === onSignal) prompt.waiter = null
        resolve("timeout")
      }, remaining)
      const onSignal = (sig: TurnSignal) => {
        clearTimeout(timer)
        resolve(sig)
      }
      prompt.waiter = onSignal
    })
  }

  const queueNotification = (state: ActiveSessionState, client: AgentContext, update: SessionUpdate) => {
    if (state.closed) return
    state.notifyChain = state.notifyChain
      .then(async () => {
        if (state.closed) return
        await client.notify(methods.client.session.update, {
          sessionId: state.sessionId,
          update,
        })
      })
      .catch((error) => {
        diag(`session/update failed for ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      })
  }

  const cancelHarnessTurn = async (sessionId: string) => {
    if (!port.connected) return
    const obs = await port.rpc("session.observe", { sessionId }).catch(() => null)
    const activeTurnId = obs?.execution.activeTurnId ?? null
    if (activeTurnId !== null) {
      await port.rpc("session.cancel", { sessionId, expectedTurnId: activeTurnId }).catch(() => {})
    }
  }

  const handlePermissionAction = async (
    state: ActiveSessionState,
    prompt: ActivePromptState,
    action: AcpActionRequest,
    signal: AbortSignal,
  ) => {
    if (signal.aborted) return
    let answer: PermissionAnswer
    if (permissionPolicy !== "ask") {
      answer = permissionPolicy
    } else {
      const args = (action.arguments ?? {}) as Partial<PermissionActionArgs>
      const correlatedToolCallId =
        args.requestId !== undefined
          ? (state.permissionToolCalls.get(args.requestId) ?? args.requestId)
          : action.actionId
      const title =
        args.permission && args.subjects && args.subjects.length > 0
          ? `${args.permission}: ${args.subjects.join(", ")}`
          : args.permission ?? "Permission required"
      try {
        const response = await prompt.client.request(
          methods.client.session.requestPermission,
          {
            sessionId: state.sessionId,
            toolCall: {
              toolCallId: correlatedToolCallId,
              title,
              status: "pending",
              rawInput: action.arguments,
            },
            options: buildPermissionOptions(args),
          },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        )
        answer = mapPermissionOutcome(response)
      } catch (error) {
        if (signal.aborted) return
        diag(
          `session/request_permission fallback to reject for ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        )
        answer = "reject"
      }
    }
    if (signal.aborted || !port.connected) return
    await port
      .rpc("action.complete", {
        sessionId: state.sessionId,
        actionId: action.actionId,
        result: { answer },
      })
      .catch((error) => {
        diag(`action.complete(permission) failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  }

  const handleQuestionAction = async (
    state: ActiveSessionState,
    prompt: ActivePromptState,
    action: AcpActionRequest,
    signal: AbortSignal,
  ) => {
    if (signal.aborted) return
    const args = (action.arguments ?? {}) as Partial<QuestionsActionArgs>
    const questions = args.questions ?? []

    if (questionPolicy === "skip") {
      const result: QuestionsActionResult = { kind: "answered", answers: questions.map((q) => ({ id: q.id })) }
      if (!port.connected) return
      await port
        .rpc("action.complete", {
          sessionId: state.sessionId,
          actionId: action.actionId,
          result,
        })
        .catch((error) => {
          diag(`action.complete(question skip) failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      return
    }

    if (questionPolicy === "fail") {
      prompt.questionRefused = true
      enqueueSignal(prompt, { kind: "question_refused" })
      await cancelHarnessTurn(state.sessionId)
      return
    }

    // Surface mode: emit the formatted questions as an assistant message and end this
    // ACP prompt turn so the client (or simulated user) replies on the next session/prompt.
    state.pendingQuestion = action
    queueNotification(state, prompt.client, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: formatQuestionsForMessage(args) },
      messageId: `question-${action.actionId}`,
    })
    enqueueSignal(prompt, { kind: "question_surfaced" })
  }

  const flushSessionArtifacts = async (state: ActiveSessionState) => {
    if (port.exportSessionArtifacts === undefined) return
    const elapsedSec = Number(((Date.now() - state.startedAt) / 1000).toFixed(1))
    await port
      .exportSessionArtifacts(state.sessionId, state.events, {
        sessionId: state.sessionId,
        retries: state.retries,
        elapsedSec,
        error: state.lastError,
      })
      .catch((error) => {
        diag(`artifact export failed for ${state.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      })
  }

  const unsubscribeListeners = port.subscribeListeners({
    onEvent(envelope) {
      const state = sessions.get(envelope.sessionId)
      if (state === undefined) return
      if (envelope.seq > 0 && envelope.seq <= state.lastSeq) return
      if (envelope.seq > state.lastSeq) state.lastSeq = envelope.seq
      state.events.push(envelope)

      const ev = envelope.event
      if (ev.type === "PERMISSION_REQUESTED") {
        state.permissionToolCalls.set(ev.requestId, ev.toolCallId)
      } else if (ev.type === "PERMISSION_RESOLVED" || ev.type === "PERMISSION_WITHDRAWN") {
        state.permissionToolCalls.delete(ev.requestId)
      }

      const prompt = state.activePrompt
      if (prompt === null) return

      const updates = mapSessionEventToUpdates(envelope, state.tracker)
      for (const update of updates) {
        queueNotification(state, prompt.client, update)
      }

      if (ev.type === "MODEL_CALL_COMMITTED") {
        prompt.onModelCallCommitted?.()
      } else if (ev.type === "TURN_FINISHED") {
        enqueueSignal(prompt, { kind: "finished", outcome: ev.outcome.type })
      } else if (ev.type === "TURN_ERROR") {
        enqueueSignal(prompt, { kind: "error", message: ev.message })
      } else if (ev.type === "TURN_INTERRUPTED") {
        enqueueSignal(prompt, { kind: "interrupted" })
      }
    },
    onAction(action) {
      const state = sessions.get(action.sessionId)
      if (state === undefined) return
      const prompt = state.activePrompt
      if (prompt === null || prompt.canceledActionIds.has(action.actionId)) return
      const controller = new AbortController()
      prompt.actionControllers.set(action.actionId, controller)
      const onPromptAbort = () => controller.abort()
      prompt.abortController.signal.addEventListener("abort", onPromptAbort, { once: true })

      prompt.actionChain = prompt.actionChain
        .then(async () => {
          if (prompt.canceledActionIds.has(action.actionId) || controller.signal.aborted) return
          if (action.name === PERMISSION_ACTION) {
            await handlePermissionAction(state, prompt, action, controller.signal)
          } else if (action.name === QUESTIONS_ACTION) {
            await handleQuestionAction(state, prompt, action, controller.signal)
          }
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            diag(`action ${action.name} failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        })
        .finally(() => {
          prompt.abortController.signal.removeEventListener("abort", onPromptAbort)
          prompt.actionControllers.delete(action.actionId)
        })
    },
    onActionCancel(notice: AcpActionCancelNotice) {
      const state = sessions.get(notice.sessionId)
      if (state === undefined) return
      if (state.pendingQuestion?.actionId === notice.actionId) {
        state.pendingQuestion = null
      }
      const prompt = state.activePrompt
      if (prompt === null) return
      prompt.canceledActionIds.add(notice.actionId)
      prompt.actionControllers.get(notice.actionId)?.abort()
    },
    onClose(_code, reason) {
      for (const state of sessions.values()) {
        if (state.activePrompt !== null) {
          state.activePrompt.abortController.abort()
          enqueueSignal(state.activePrompt, { kind: "closed", reason: reason || "harness connection closed" })
        }
      }
    },
  })

  app.onRequest(methods.agent.initialize, ({ params }) => {
    if (!Number.isInteger(params.protocolVersion) || params.protocolVersion < 1) {
      throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [PROTOCOL_VERSION])
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: "ashe-agent",
        title: "AsheAgent",
        version: options.version,
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: port.uploadAttachment !== undefined,
          embeddedContext: true,
        },
        sessionCapabilities: {
          list: {},
          resume: {},
          close: {},
        },
      },
      authMethods: [],
    }
  })

  const ensureSessionState = (sessionId: string, cwd: string): { readonly state: ActiveSessionState; readonly created: boolean } => {
    const existing = sessions.get(sessionId)
    if (existing !== undefined) return { state: existing, created: false }
    const state: ActiveSessionState = {
      sessionId,
      cwd,
      startedAt: Date.now(),
      lastSeq: 0,
      retries: 0,
      lastError: null,
      closed: false,
      events: [],
      tracker: createToolStreamTracker(),
      permissionToolCalls: new Map(),
      notifyChain: Promise.resolve(),
      activePrompt: null,
      pendingQuestion: null,
    }
    sessions.set(sessionId, state)
    return { state, created: true }
  }

  app.onRequest(methods.agent.session.new, async ({ params }) => {
    const cwd = requireAbsoluteCwd(params.cwd)
    if (params.mcpServers.length > 0) {
      diag(`session/new received ${params.mcpServers.length} client mcpServers; AsheAgent configures MCP servers via config.json`)
    }
    const created = await port.rpc(
      "session.create",
      options.defaultSelection === undefined ? {} : { selection: options.defaultSelection },
    )
    const sessionId = created.session.id
    const { state, created: isNew } = ensureSessionState(sessionId, cwd)
    let sub: ResultOf<"session.subscribe">
    try {
      sub = await port.rpc("session.subscribe", { sessionId, replay: "compact" })
    } catch (error) {
      if (isNew) sessions.delete(sessionId)
      throw error
    }
    for (const ev of sub.events ?? []) {
      if (ev.seq > state.lastSeq) {
        state.lastSeq = ev.seq
        state.events.push(ev)
      }
    }
    return { sessionId }
  })

  app.onRequest(methods.agent.session.load, async ({ params, client }) => {
    const cwd = requireAbsoluteCwd(params.cwd)
    const sessionId = params.sessionId
    try {
      await port.rpc("session.observe", { sessionId })
    } catch (error) {
      if (isNotFoundRpcError(error)) throw RequestError.sessionNotFound(sessionId)
      throw error
    }
    const { state, created: isNew } = ensureSessionState(sessionId, cwd)
    let sub: ResultOf<"session.subscribe">
    try {
      sub = await port.rpc("session.subscribe", { sessionId, replay: "compact" })
    } catch (error) {
      if (isNew) sessions.delete(sessionId)
      throw error
    }
    const replayTracker = createToolStreamTracker()
    for (const ev of sub.events ?? []) {
      if (ev.seq > state.lastSeq) {
        state.lastSeq = ev.seq
        state.events.push(ev)
      }
      const updates = mapSessionEventToUpdates(ev, replayTracker, { includeUserMessages: true })
      for (const update of updates) {
        queueNotification(state, client, update)
      }
    }
    await state.notifyChain
    return {}
  })

  app.onRequest(methods.agent.session.resume, async ({ params }) => {
    const cwd = requireAbsoluteCwd(params.cwd)
    const sessionId = params.sessionId
    try {
      await port.rpc("session.observe", { sessionId })
    } catch (error) {
      if (isNotFoundRpcError(error)) throw RequestError.sessionNotFound(sessionId)
      throw error
    }
    const { state, created: isNew } = ensureSessionState(sessionId, cwd)
    let sub: ResultOf<"session.subscribe">
    try {
      sub = await port.rpc("session.subscribe", { sessionId, replay: "tail" })
    } catch (error) {
      if (isNew) sessions.delete(sessionId)
      throw error
    }
    for (const ev of sub.events ?? []) {
      if (ev.seq > state.lastSeq) {
        state.lastSeq = ev.seq
        state.events.push(ev)
      }
    }
    return {}
  })

  app.onRequest(methods.agent.session.list, async ({ params }) => {
    const filterCwd = params.cwd ?? null
    if (filterCwd !== null) requireAbsoluteCwd(filterCwd)
    const res = await port.rpc("session.list", {})
    const list: Array<SessionInfo> = []
    for (const item of res.sessions) {
      const tracked = sessions.get(item.id)
      const sessionCwd = tracked?.cwd ?? item.sessionDir
      if (filterCwd !== null && sessionCwd !== filterCwd && item.sessionDir !== filterCwd) continue
      list.push({
        sessionId: item.id,
        cwd: sessionCwd,
        title: item.title,
        updatedAt: new Date(item.createdAt).toISOString(),
      })
    }
    return { sessions: list }
  })

  app.onRequest(methods.agent.session.close, async ({ params }) => {
    const state = sessions.get(params.sessionId)
    if (state === undefined || state.closed) throw RequestError.sessionNotFound(params.sessionId)
    state.closed = true
    const active = state.activePrompt
    if (active !== null) {
      active.cancelled = true
      active.abortController.abort()
      enqueueSignal(active, { kind: "cancelled" })
      await cancelHarnessTurn(state.sessionId)
      await active.settled
    } else if (state.pendingQuestion !== null) {
      await cancelHarnessTurn(state.sessionId)
      state.pendingQuestion = null
    }
    if (port.connected) {
      await port.rpc("session.unsubscribe", { sessionId: state.sessionId }).catch(() => {})
    }
    await state.notifyChain
    await flushSessionArtifacts(state)
    sessions.delete(state.sessionId)
    return {}
  })

  app.onNotification(methods.agent.session.cancel, async ({ params }) => {
    const state = sessions.get(params.sessionId)
    if (state === undefined) return
    if (state.activePrompt !== null) {
      state.activePrompt.cancelled = true
      state.activePrompt.abortController.abort()
      enqueueSignal(state.activePrompt, { kind: "cancelled" })
    }
    if (state.pendingQuestion !== null) {
      state.pendingQuestion = null
    }
    await cancelHarnessTurn(state.sessionId)
  })

  app.onRequest(methods.agent.session.prompt, async ({ params, client, signal }): Promise<PromptResponse> => {
    const state = sessions.get(params.sessionId)
    if (state === undefined || state.closed) {
      throw RequestError.sessionNotFound(params.sessionId)
    }
    if (state.activePrompt !== null) {
      throw RequestError.invalidRequest(
        { sessionId: params.sessionId },
        "A prompt turn is already active for this session",
      )
    }

    const converted = promptBlocksToInput(params.prompt)
    if (converted.attachments.length > 0 && port.uploadAttachment === undefined) {
      throw RequestError.invalidParams(
        { attachments: converted.attachments.length },
        "Binary and image attachments are unavailable on this connection",
      )
    }

    let resolveSettled = () => {}
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve
    })
    const promptAbort = new AbortController()
    const promptState: ActivePromptState = {
      client,
      abortController: promptAbort,
      signalQueue: [],
      waiter: null,
      cancelled: false,
      questionRefused: false,
      onModelCallCommitted: null,
      actionChain: Promise.resolve(),
      actionControllers: new Map(),
      canceledActionIds: new Set(),
      settled,
      resolveSettled,
    }
    const onRequestAbort = () => {
      promptState.cancelled = true
      promptAbort.abort()
      enqueueSignal(promptState, { kind: "cancelled" })
      void cancelHarnessTurn(state.sessionId)
    }

    const retryBudget = createRetryBudget(retryOptions)
    promptState.onModelCallCommitted = () => retryBudget.noteProgress()
    // Reserve activePrompt and wire abort handling synchronously before any await.
    state.activePrompt = promptState
    state.lastError = null
    if (signal.aborted) {
      onRequestAbort()
    } else {
      signal.addEventListener("abort", onRequestAbort, { once: true })
    }

    const deadlineMs = Date.now() + turnTimeoutSec * 1_000
    let stopReason: StopReason = "end_turn"
    let fatalError: string | null = null

    try {
      const attachments: Array<RetainedAttachmentRef> = []
      if (converted.attachments.length > 0 && !promptState.cancelled && !state.closed) {
        const draftId = crypto.randomUUID()
        for (const item of converted.attachments) {
          if (promptState.cancelled || state.closed) break
          attachments.push(await port.uploadAttachment!(draftId, item))
        }
      }

      if (promptState.cancelled || state.closed) {
        stopReason = "cancelled"
      } else {
        const pendingQuestion = state.pendingQuestion

        await port.rpc("session.input", {
          sessionId: state.sessionId,
          text: converted.text,
          submissionId: crypto.randomUUID(),
          ...(pendingQuestion === null ? {} : { mode: "steer" }),
          ...(attachments.length === 0 ? {} : { attachments }),
        })
        if (pendingQuestion !== null && state.pendingQuestion?.actionId === pendingQuestion.actionId) {
          state.pendingQuestion = null
        }

        if (pendingQuestion !== null) {
          await port
            .rpc("action.complete", {
              sessionId: state.sessionId,
              actionId: pendingQuestion.actionId,
              result: { kind: "repliedByMessage" } satisfies QuestionsActionResult,
            })
            .catch((error) => {
              diag(`action.complete(repliedByMessage) failed: ${error instanceof Error ? error.message : String(error)}`)
            })
        }

        const initialObs = await port.rpc("session.observe", { sessionId: state.sessionId })
        if (isSessionBusy(initialObs) || promptState.signalQueue.length > 0) {
          for (;;) {
            const sig = await nextSignal(promptState, deadlineMs)
            if (sig === "timeout") {
              await cancelHarnessTurn(state.sessionId)
              fatalError = `timed out after ${turnTimeoutSec}s`
              break
            }
            if (sig.kind === "closed") {
              fatalError = sig.reason
              break
            }
            if (sig.kind === "cancelled") {
              await cancelHarnessTurn(state.sessionId)
              stopReason = "cancelled"
              break
            }
            if (sig.kind === "question_surfaced") {
              stopReason = "end_turn"
              break
            }
            if (sig.kind === "question_refused") {
              stopReason = "refusal"
              break
            }
            if (sig.kind === "finished") {
              if (promptState.signalQueue.length > 0) continue
              if (!port.connected) {
                fatalError = "harness connection closed before session settled"
                break
              }
              const obs = await port.rpc("session.observe", { sessionId: state.sessionId })
              if (promptState.signalQueue.length > 0) continue
              if (!isSessionBusy(obs)) {
                stopReason = promptState.questionRefused
                  ? "refusal"
                  : sig.outcome === "cancelled" || promptState.cancelled
                    ? "cancelled"
                    : "end_turn"
                break
              }
              continue
            }
            if (sig.kind === "error") {
              if (promptState.cancelled) {
                stopReason = "cancelled"
                break
              }
              const obs = await port.rpc("session.observe", { sessionId: state.sessionId }).catch(() => null)
              if (obs?.execution.canRetry) {
                const delayMs = retryBudget.planDelayMs(deadlineMs - Date.now())
                if (delayMs !== null) {
                  retryBudget.recordRetry()
                  state.retries += 1
                  diag(`retrying session ${state.sessionId} in ${delayMs}ms (${sig.message})`)
                  await sleep(delayMs, promptAbort.signal)
                  if (promptState.cancelled) {
                    stopReason = "cancelled"
                    break
                  }
                  if (!port.connected) {
                    fatalError = "harness connection closed during retry backoff"
                    break
                  }
                  const retryOk = await port
                    .rpc("session.retry", { sessionId: state.sessionId })
                    .then(() => true)
                    .catch(() => false)
                  if (retryOk) continue
                }
              }
              fatalError = sig.message
              break
            }
            if (sig.kind === "interrupted") {
              fatalError = "turn interrupted"
              break
            }
          }
        }
      }

      await promptState.actionChain
      await state.notifyChain

      let usageMeta: Record<string, unknown> | null = null
      if (!state.closed && port.connected) {
        const finalObs = await port.rpc("session.observe", { sessionId: state.sessionId }).catch(() => null)
        if (finalObs !== null) {
          usageMeta = buildUsageMeta(finalObs)
          if (!state.closed && finalObs.checkpointWindow.maxCheckpointWindowSize !== null) {
            queueNotification(state, client, {
              sessionUpdate: "usage_update",
              used: finalObs.checkpointWindow.checkpointWindowSize,
              size: finalObs.checkpointWindow.maxCheckpointWindowSize,
              ...(usageMeta === null ? {} : { _meta: usageMeta }),
            })
            await state.notifyChain
          }
        }
      }

      state.lastError = fatalError
      if (!state.closed) {
        await flushSessionArtifacts(state)
      }

      if (fatalError !== null) {
        throw RequestError.internalError({ sessionId: state.sessionId }, fatalError)
      }
      return usageMeta === null ? { stopReason } : { stopReason, _meta: { usage: usageMeta } }
    } finally {
      signal.removeEventListener("abort", onRequestAbort)
      promptState.onModelCallCommitted = null
      state.activePrompt = null
      promptState.resolveSettled()
    }
  })

  const flushAll = async () => {
    for (const state of sessions.values()) {
      state.closed = true
      const active = state.activePrompt
      if (active !== null) {
        active.cancelled = true
        active.abortController.abort()
        enqueueSignal(active, { kind: "cancelled" })
        await cancelHarnessTurn(state.sessionId)
        await active.settled
      }
      if (state.pendingQuestion !== null) {
        await cancelHarnessTurn(state.sessionId)
        state.pendingQuestion = null
      }
      await state.notifyChain
      await flushSessionArtifacts(state)
    }
  }

  const dispose = async () => {
    await flushAll()
    unsubscribeListeners()
    sessions.clear()
  }

  return {
    app,
    activeSessionIds: () => [...sessions.keys()],
    flushAll,
    dispose,
  }
}
