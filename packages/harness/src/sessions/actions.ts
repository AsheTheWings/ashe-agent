import {
  ActionDeclaration,
  ErrorCode,
  builtinActions,
  type ActionOwnership,
  type PendingActionObservation,
  type Sender,
  type SessionEventBody,
} from "@ashe-agent/protocol"
import { Schema } from "effect"
import { IntegrityFailure } from "../agent/failure.ts"
import { draft07, ToolTimedOut, type ToolClock } from "../agent/tools.ts"
import { ProtocolError, type Connection } from "../server/websocket.ts"
import { endSpan, recordDuration, startSpan } from "../telemetry/signals.ts"

export class ActionUnavailable extends Error {
  constructor(readonly action: string) {
    super(`the ${action} action is unavailable: no connected session subscriber supports it`)
  }
}

export class ActionDisconnected extends Error {
  constructor(readonly action: string) {
    super(`the assigned client disconnected before completing ${action}`)
  }
}

export class ActionCanceled extends Error {
  constructor(readonly action: string, readonly reason: string) {
    super(`action ${action} was canceled: ${reason}`)
  }
}

export class ActionTimedOut extends Error {
  constructor(readonly action: string, readonly afterMs: number) {
    super(`action ${action} did not settle within ${afterMs} ms`)
  }
}

export class ActionInvalid extends Error {}

interface Definition {
  readonly name: string
  readonly description: string
  readonly ownership: ActionOwnership
  readonly args: Schema.Top
  readonly result: Schema.Top
  readonly declaration: ActionDeclaration
}

interface Participant {
  readonly id: string
  readonly principal: Sender
  send: (message: unknown) => void
  readonly actions: Set<string>
  /** The server's subscription order for each session, lower being older. */
  readonly sessions: Map<string, number>
  active: boolean
}

interface Pending {
  readonly id: string
  readonly sessionId: string
  /** Assigned executor connection for connection-owned actions; null for session-owned actions. */
  readonly participantId: string | null
  readonly definition: Definition
  readonly args: unknown
  readonly resolve: (outcome: ActionOutcome<unknown>) => void
  readonly reject: (error: Error) => void
  readonly clock: ToolClock
  readonly timer: unknown
  readonly signal: AbortSignal | undefined
  readonly onAbort: (() => void) | null
  readonly span: ReturnType<typeof startSpan>
  readonly startedAt: number
  readonly runId: string | null
  readonly deliveredTo: Set<string>
  attention: boolean
}

type Settlement = "completed" | "canceled" | "timedOut" | "disconnected" | "failed"
type SettlementError = "canceled" | "interrupted" | "invalid_params" | "internal"

const settleSpan = (pending: Pending, outcome: Settlement, error?: SettlementError) => {
  endSpan(pending.span, { "ashe_agent.action.outcome": outcome }, error)
  recordDuration("ashe_agent.action.duration", (performance.now() - pending.startedAt) / 1000, {
    "ashe_agent.action.name": pending.definition.name,
    "ashe_agent.action.outcome": outcome,
  })
}

const observationFailure = (error: unknown) =>
  error instanceof IntegrityFailure
    ? error
    : new IntegrityFailure(`the action settlement could not be recorded: ${error instanceof Error ? error.message : String(error)}`)

export interface ActionRunOptions {
  readonly sessionId: string
  /** The AgentTurn whose execution owns this pending action. */
  readonly runId?: string
  readonly clock: ToolClock
  readonly signal?: AbortSignal
  /** The caller's absolute deadline in milliseconds on `clock`. */
  readonly deadline?: number
  readonly onAssigned?: (actionId: string) => void
}

export interface ActionOutcome<A> {
  readonly actionId: string
  readonly result: A
  readonly principal: Sender
}

const definitions = new Map<string, Definition>(
  Object.entries(builtinActions).map(([name, action]) => [
    name,
    {
      name,
      description: action.description,
      ownership: action.ownership,
      args: action.args,
      result: action.result,
      declaration: { name, description: action.description, input: draft07(action.args), output: draft07(action.result) },
    },
  ]),
)

/**
 * The client action broker.
 *
 * Session-owned owner actions (`permission.decide`, `questions.answer`) survive
 * client disconnects, deliver to every subscribed connection advertising the
 * action, surface in `session.observe`, and settle once when any authenticated
 * owner connection completes them for the matching session.
 *
 * Connection-owned actions select the newest subscribed connection advertising
 * the action, dispatch exclusively to that connection, and fail with
 * `ActionUnavailable` or `ActionDisconnected` when no capable connection is
 * present or the assigned connection drops.
 */
export class ActionBroker {
  private readonly participants = new Map<string, Participant>()
  private readonly pending = new Map<string, Pending>()
  private subscriptionOrder = 0

  constructor(private readonly observe: (sessionId: string, body: SessionEventBody) => void = () => {}) {}

  declarations(): ReadonlyArray<ActionDeclaration> {
    return [...definitions.values()].map((definition) => definition.declaration)
  }

  /** Live human-interaction hints for one session's owner observation. */
  attentionForSession(sessionId: string) {
    return [...this.pending.values()]
      .filter((pending) => pending.sessionId === sessionId && pending.attention)
      .map((pending) => ({
        actionId: pending.id,
        name: pending.definition.name,
        runId: pending.runId,
        needsHumanInput: true as const,
      }))
  }

  /** Pending session-owned actions awaiting settlement, with their declared arguments. */
  pendingForSession(sessionId: string): ReadonlyArray<PendingActionObservation> {
    return [...this.pending.values()]
      .filter((pending) => pending.sessionId === sessionId && pending.definition.ownership === "session")
      .map((pending) => ({
        actionId: pending.id,
        name: pending.definition.name,
        runId: pending.runId,
        arguments: pending.args,
        needsHumanInput: pending.attention,
      }))
  }

  /** Registers or refreshes the connection's directed-message sender. */
  register(connection: Connection, principal: Sender, send: (message: unknown) => void) {
    const existing = this.participants.get(connection.id)
    if (existing !== undefined) {
      existing.send = send
      return
    }
    this.participants.set(connection.id, { id: connection.id, principal, send, actions: new Set(), sessions: new Map(), active: true })
  }

  /**
   * Replaces the connection's advertised action support and returns a callback
   * that delivers any currently pending session-owned actions on its subscribed sessions.
   */
  setCapabilities(
    connection: Connection,
    principal: Sender,
    actions: ReadonlyArray<string>,
    send: (message: unknown) => void,
  ): () => void {
    const unknown = actions.find((name) => !definitions.has(name))
    if (unknown !== undefined) throw new ProtocolError({ code: ErrorCode.invalidInput, message: `no declared action ${unknown}` })
    this.register(connection, principal, send)
    const participant = this.participants.get(connection.id)!
    participant.actions.clear()
    for (const name of actions) participant.actions.add(name)
    return () => {
      if (!participant.active) return
      for (const sessionId of participant.sessions.keys()) this.deliverPendingTo(participant, sessionId)
    }
  }

  /**
   * Records a server-owned subscription order (re-subscribing makes the connection
   * newest again) and returns a callback delivering any pending session-owned
   * actions on `sessionId` that this connection handles.
   */
  subscribed(
    connection: Connection,
    principal: Sender,
    sessionId: string,
    send: (message: unknown) => void,
  ): () => void {
    this.register(connection, principal, send)
    const participant = this.participants.get(connection.id)!
    participant.sessions.set(sessionId, ++this.subscriptionOrder)
    return () => {
      if (!participant.active || !participant.sessions.has(sessionId)) return
      this.deliverPendingTo(participant, sessionId)
    }
  }

  unsubscribed(connection: Connection, sessionId: string) {
    this.participants.get(connection.id)?.sessions.delete(sessionId)
    for (const action of this.pending.values()) {
      if (action.sessionId === sessionId && action.definition.ownership === "session") {
        action.deliveredTo.delete(connection.id)
      }
    }
  }

  /** Removes in-memory subscriptions and pending actions for a deleted session without emitting events. */
  clearSession(sessionId: string) {
    for (const participant of this.participants.values()) {
      participant.sessions.delete(sessionId)
    }
    for (const [id, pending] of [...this.pending.entries()]) {
      if (pending.sessionId !== sessionId) continue
      this.pending.delete(id)
      this.detach(pending)
      this.notifyCanceled(pending, "the session was deleted")
      settleSpan(pending, "canceled", "canceled")
      pending.reject(new ActionCanceled(pending.definition.name, "the session was deleted"))
    }
  }

  /**
   * Drops the connection's subscriptions, failing any connection-owned actions
   * exclusively assigned to it while keeping session-owned pending actions open.
   */
  disconnect(connectionId: string) {
    const participant = this.participants.get(connectionId)
    if (participant !== undefined) participant.active = false
    this.participants.delete(connectionId)
    for (const action of [...this.pending.values()]) {
      action.deliveredTo.delete(connectionId)
      if (action.participantId !== connectionId) continue
      this.pending.delete(action.id)
      const attentionFailure = this.clearAttention(action)
      this.detach(action)
      const settlementFailure = this.recordSettlement(action, "disconnected", "interrupted")
      action.reject(attentionFailure ?? settlementFailure ?? new ActionDisconnected(action.definition.name))
    }
  }

  private eligible(sessionId: string, name: string): Participant | null {
    let selected: Participant | null = null
    let order = -1
    for (const participant of this.participants.values()) {
      if (!participant.active || !participant.actions.has(name)) continue
      const subscribed = participant.sessions.get(sessionId)
      if (subscribed === undefined || subscribed <= order) continue
      selected = participant
      order = subscribed
    }
    return selected
  }

  /** Whether `name` can run now: always true for session-owned actions, subscriber-dependent for connection-owned ones. */
  available(sessionId: string, name: string): boolean {
    const definition = definitions.get(name)
    if (definition === undefined) return false
    return definition.ownership === "session" ? true : this.eligible(sessionId, name) !== null
  }

  private deliverAction(participant: Participant, pending: Pending) {
    if (!participant.active || !participant.actions.has(pending.definition.name)) return
    if (pending.deliveredTo.has(participant.id)) return
    pending.deliveredTo.add(participant.id)
    try {
      participant.send({
        jsonrpc: "2.0",
        method: "action.execute",
        params: { actionId: pending.id, sessionId: pending.sessionId, name: pending.definition.name, arguments: pending.args },
      })
    } catch {
      pending.deliveredTo.delete(participant.id)
    }
  }

  private deliverPendingTo(participant: Participant, sessionId: string) {
    for (const pending of this.pending.values()) {
      if (pending.sessionId === sessionId && pending.definition.ownership === "session") {
        this.deliverAction(participant, pending)
      }
    }
  }

  private notifyCanceled(pending: Pending, reason: string, skipConnectionId?: string) {
    for (const participantId of [...pending.deliveredTo]) {
      pending.deliveredTo.delete(participantId)
      if (participantId === skipConnectionId) continue
      const current = this.participants.get(participantId)
      if (current?.active !== true) continue
      try {
        current.send({ jsonrpc: "2.0", method: "action.cancel", params: { actionId: pending.id, sessionId: pending.sessionId, reason } })
      } catch {
        // The observed settlement still closes the action and its caller.
      }
    }
  }

  /** Runs one declared action according to its ownership mode (`session` or `connection`). */
  run<A>(name: string, args: unknown, options: ActionRunOptions): Promise<ActionOutcome<A>> {
    const definition = definitions.get(name)
    if (definition === undefined) throw new Error(`no declared action ${name}`)
    const selected = definition.ownership === "connection" ? this.eligible(options.sessionId, name) : null
    if (definition.ownership === "connection" && selected === null) throw new ActionUnavailable(name)
    const decoded = Schema.decodeUnknownExit(definition.args as Schema.Codec<unknown, unknown>)(args, { onExcessProperty: "error" })
    if (decoded._tag === "Failure") throw new ActionInvalid(String(decoded.cause))
    const id = crypto.randomUUID()
    const remaining =
      options.deadline === undefined || !Number.isFinite(options.deadline)
        ? null
        : Math.max(0, options.deadline - options.clock.now())
    if (remaining !== null && remaining <= 0) throw new ActionTimedOut(name, 0)
    return new Promise<ActionOutcome<A>>((resolve, reject) => {
      const span = startSpan("ashe_agent.action", { "ashe_agent.action.name": name })
      const startedAt = performance.now()
      let onAbort: (() => void) | null = null
      const finish = (error?: Error, outcome: Settlement = "failed", errorClass: SettlementError = "internal") => {
        const pending = this.pending.get(id)
        if (pending === undefined) return
        this.pending.delete(id)
        const attentionFailure = this.clearAttention(pending)
        this.detach(pending)
        if (outcome === "failed") this.notifyCanceled(pending, "failed")
        const settlementFailure = this.recordSettlement(pending, outcome, errorClass)
        pending.reject(attentionFailure ?? settlementFailure ?? error ?? new Error(`action ${name} ended without a result`))
      }
      const cancel = (reason: string, error: Error, outcome: "canceled" | "timedOut" = "canceled") => {
        const pending = this.pending.get(id)
        if (pending === undefined) return
        this.pending.delete(id)
        const attentionFailure = this.clearAttention(pending)
        this.detach(pending)
        this.notifyCanceled(pending, reason)
        const settlementFailure = this.recordSettlement(pending, outcome, "canceled")
        pending.reject(attentionFailure ?? settlementFailure ?? error)
      }
      const signal = options.signal
      if (signal?.aborted === true) {
        endSpan(span, { "ashe_agent.action.outcome": "canceled" }, "canceled")
        recordDuration("ashe_agent.action.duration", (performance.now() - startedAt) / 1000, {
          "ashe_agent.action.name": name,
          "ashe_agent.action.outcome": "canceled",
        })
        reject(signal.reason)
        return
      }
      if (signal !== undefined) {
        onAbort = () =>
          cancel(
            "canceled",
            signal.reason instanceof Error ? signal.reason : new ActionCanceled(name, "canceled"),
            signal.reason instanceof ToolTimedOut ? "timedOut" : "canceled",
          )
        signal.addEventListener("abort", onAbort, { once: true })
      }
      const timer =
        remaining === null
          ? null
          : options.clock.setTimeout(() => cancel("timed out", new ActionTimedOut(name, remaining), "timedOut"), remaining)
      const pending: Pending = {
        id,
        sessionId: options.sessionId,
        participantId: selected?.id ?? null,
        definition,
        args,
        resolve: (outcome) => resolve(outcome as ActionOutcome<A>),
        reject,
        clock: options.clock,
        timer,
        signal,
        onAbort,
        span,
        startedAt,
        runId: options.runId ?? null,
        deliveredTo: new Set(),
        attention: false,
      }
      this.pending.set(id, pending)
      try {
        options.onAssigned?.(id)
        this.observe(options.sessionId, { type: "ACTION_ASSIGNED", actionId: id, name })
        if (definition.ownership === "session") {
          this.observe(options.sessionId, {
            type: "ACTION_ATTENTION",
            actionId: id,
            name,
            runId: pending.runId,
            needsHumanInput: true,
          })
          pending.attention = true
          for (const participant of this.participants.values()) {
            if (participant.sessions.has(options.sessionId)) this.deliverAction(participant, pending)
          }
        } else {
          pending.deliveredTo.add(selected!.id)
          try {
            selected!.send({
              jsonrpc: "2.0",
              method: "action.execute",
              params: { actionId: id, sessionId: options.sessionId, name, arguments: args },
            })
          } catch {
            pending.deliveredTo.delete(selected!.id)
            finish(new ActionDisconnected(name), "disconnected", "interrupted")
            return
          }
        }
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /**
   * Completes a pending action, validating its session scope, connection ownership
   * (for connection-owned actions), and declared result schema.
   * For session-owned actions, malformed results fail the RPC without closing the
   * pending action; for connection-owned actions, malformed results settle as failed.
   */
  complete(connectionId: string, principal: Sender, sessionId: string, actionId: string, result: unknown) {
    const pending = this.pending.get(actionId)
    if (pending === undefined) throw new ProtocolError({ code: ErrorCode.alreadyResolved, message: `action ${actionId} is already settled` })
    if (pending.sessionId !== sessionId) {
      throw new ProtocolError({ code: ErrorCode.conflict, message: `action ${actionId} belongs to another session` })
    }
    if (pending.participantId !== null && pending.participantId !== connectionId) {
      throw new ProtocolError({ code: ErrorCode.conflict, message: `action ${actionId} is assigned to another connection` })
    }
    const decoded = Schema.decodeUnknownExit(pending.definition.result as Schema.Codec<unknown, unknown>)(result, {
      onExcessProperty: "error",
    })
    if (decoded._tag === "Failure") {
      const message = `action ${actionId} returned an invalid result: ${String(decoded.cause)}`
      if (pending.definition.ownership === "connection") {
        this.pending.delete(actionId)
        const attentionFailure = this.clearAttention(pending)
        this.detach(pending)
        const settlementFailure = this.recordSettlement(pending, "failed", "invalid_params")
        const failure = attentionFailure ?? settlementFailure
        if (failure !== null) {
          pending.reject(failure)
          throw failure
        }
        pending.reject(new ActionInvalid(message))
      }
      throw new ProtocolError({ code: ErrorCode.invalidParams, message })
    }
    this.pending.delete(actionId)
    const attentionFailure = this.clearAttention(pending)
    this.detach(pending)
    this.notifyCanceled(pending, "settled", connectionId)
    const settlementFailure = this.recordSettlement(pending, "completed")
    const failure = attentionFailure ?? settlementFailure
    if (failure !== null) {
      pending.reject(failure)
      throw failure
    }
    pending.resolve({ actionId, result: decoded.value, principal })
  }

  /** Cancels a live pending action, notifying every subscriber that received it. */
  cancel(actionId: string, reason: string, outcome: "canceled" | "timedOut" = "canceled") {
    const pending = this.pending.get(actionId)
    if (pending === undefined) return false
    this.pending.delete(actionId)
    const attentionFailure = this.clearAttention(pending)
    this.detach(pending)
    this.notifyCanceled(pending, reason)
    const settlementFailure = this.recordSettlement(pending, outcome, "canceled")
    pending.reject(attentionFailure ?? settlementFailure ?? new ActionCanceled(pending.definition.name, reason))
    return true
  }

  private recordSettlement(pending: Pending, outcome: Settlement, errorClass?: SettlementError): IntegrityFailure | null {
    try {
      this.observe(pending.sessionId, {
        type: "ACTION_SETTLED",
        actionId: pending.id,
        name: pending.definition.name,
        outcome,
      })
      settleSpan(pending, outcome, errorClass)
      return null
    } catch (error) {
      settleSpan(pending, "failed", "internal")
      return observationFailure(error)
    }
  }

  /** Updates a live action's human-interaction attention hint. */
  reportInteraction(connectionId: string, actionId: string, needsHumanInput: boolean) {
    const pending = this.pending.get(actionId)
    if (pending === undefined) {
      throw new ProtocolError({ code: ErrorCode.alreadyResolved, message: `action ${actionId} is already settled` })
    }
    if (pending.participantId !== null && pending.participantId !== connectionId) {
      throw new ProtocolError({ code: ErrorCode.conflict, message: `action ${actionId} is assigned to another connection` })
    }
    if (pending.attention === needsHumanInput) return
    this.observe(pending.sessionId, {
      type: "ACTION_ATTENTION",
      actionId: pending.id,
      name: pending.definition.name,
      runId: pending.runId,
      needsHumanInput,
    })
    pending.attention = needsHumanInput
  }

  /** Withdraws a live attention hint before its action settles without escaping cleanup. */
  private clearAttention(pending: Pending): IntegrityFailure | null {
    if (!pending.attention) return null
    pending.attention = false
    try {
      this.observe(pending.sessionId, {
        type: "ACTION_ATTENTION",
        actionId: pending.id,
        name: pending.definition.name,
        runId: pending.runId,
        needsHumanInput: false,
      })
      return null
    } catch (error) {
      return observationFailure(error)
    }
  }

  private detach(pending: Pending) {
    if (pending.timer !== null) pending.clock.clearTimeout(pending.timer)
    if (pending.signal !== undefined && pending.onAbort !== null) pending.signal.removeEventListener("abort", pending.onAbort)
  }
}
