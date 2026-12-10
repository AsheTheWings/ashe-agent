import {
  ErrorCode,
  QUESTIONS_ACTION,
  type QuestionsActionResult,
  type SessionEvent,
  type SessionEventBody,
  estimateText,
  type EstimatorOptions,
} from "@ashe-agent/protocol"
import { context as otelContext, type Context as TraceContext, type Span } from "@opentelemetry/api"
import { AIMessage, HumanMessage } from "@langchain/core/messages"
import { IntegrityFailure, TurnFailure } from "../agent/failure.ts"
import type { ModelPort } from "../agent/model.ts"
import type { Tool, ToolResult, ToolRun } from "../agent/tools.ts"
import { messageText } from "../agent/window.ts"
import {
  auxiliaryCall as runAuxiliaryCall,
  type AuxiliaryOutput,
  COMPACTION_PROMPT,
  compactionInput,
  HANDOFF_PROMPT,
  handoffInput,
  handoffTranscript,
  parseCompactedTranscript,
  renderCompactedDialogue,
  RESEARCH_PROMPT,
  researchInput,
  type DialogueMessage,
  type Prompt,
} from "../context/auxiliary.ts"
import { checkpointComponent, recentTranscript, trimPlan, type ResearchFile, type SecondaryTimeline } from "../context/checkpoint.ts"
import {
  continuationComponent,
  contextManagementComponent,
  timelinesTrimmed,
  validationFailed,
  type Component,
  type ContextTrigger,
} from "../context/components.ts"
import {
  CLEARING_SHARES,
  COMPACTION_PASSTHROUGH_MAX_CHARS,
  HANDOFF_ATTEMPTS,
  HANDOFF_MAX_TEXT_CHARS,
  RESERVE,
  SUMMARY_MAX_OUTPUT_TOKENS,
  TIMELINES_FILES_MAX,
  VALIDATION_ATTEMPTS,
} from "../context/constants.ts"
import {
  codePoints,
  entryRenderer,
  frontmatterDescription,
  openItems,
  renderEntry,
  researchSummary,
  resolvedNumbers,
  validateAppend,
  type AppendInput,
  type Entry,
  type NewEntry,
} from "../context/entries.ts"
import { allowanceMessage, renderSeed, seedTokens, unifiedDiff, type SeedSources } from "../context/seed.ts"
import { clearingPlan, resultTokens, type ItemMediaFor } from "../context/sizes.ts"
import { answerEntries, questionProblems } from "../context/questions.ts"
import { CONTEXT_TOOLS, contextTools, type AskArgs } from "../context/tools.ts"
import { overCount, researchViolations, timelinesViolations, validateFiles, violationCount, type AreaEntry } from "../context/validation.ts"
import type { AuxiliaryModels, AuxiliaryTask } from "../inputs/shapes.ts"
import {
  callSettings,
  effectiveReasoningEffort,
  effectiveTemperature,
  lowestAuxiliaryEffort,
  maxCheckpointWindowSize,
  type CallSettings,
  type ConfiguredModel,
} from "../models/registry.ts"
import { ProtocolError } from "../server/websocket.ts"
import { countOne, endSpan, recordDuration, startSpan, traced, tracedAsync, withSpan, type SpanNotes } from "../telemetry/signals.ts"
import type { Item } from "./conversation.ts"
import { sha256, type SessionFiles, type StoredFile } from "./files.ts"
import type { ContextWorkflowRecord, SessionRecord, SessionStore, TurnRecord } from "./store.ts"
import type { ActionBroker } from "./actions.ts"

type Append = (body: SessionEventBody) => SessionEvent

/** What ContextManagement workflows need of the session hub. */
export interface ContextHost {
  readonly store: SessionStore
  readonly files: SessionFiles
  readonly now: () => number
  /** Runs `write` in one transaction and sends the events it appended once it commits. */
  readonly commit: <A>(sessionId: string, write: (append: Append) => A) => A
  /** Publishes `files`, whose bytes are stored, as the session's next timelines generation. */
  readonly publish: (sessionId: string, files: ReadonlyArray<StoredFile>) => void
  /**
   * The seed sources of a construction after a ContextManagement workflow in the
   * checkpoint window `window`, the session checkpoint aside, and the
   * errors of sources it could not read, which keep what `window` knows.
   */
  readonly seedSources: (
    session: SessionRecord,
    window: number,
  ) => {
    readonly sources: Omit<SeedSources, "tools" | "checkpoint">
    readonly errors: ReadonlyArray<{ readonly code: string; readonly message: string }>
    /** Records the session's shared-memory view baseline inside the window commit transaction. */
    readonly recordMemoryView?: () => void
    /** Publishes the session's updated read-only shared-memory view after commit. */
    readonly publishMemoryView?: () => void
  }
  /** Called after a ContextManagement workflow constructs the next checkpoint window. */
  readonly onContextWindowConstructed?: (sessionId: string, previousWindowPosition: number, modelId: string | null) => void
  /** The trace context of the session's running turn, else the active one. */
  readonly trace: (sessionId: string) => TraceContext
}

export interface ContextOptions {
  /** The model port auxiliary calls go to. */
  readonly port: ModelPort
  readonly models: ReadonlyArray<ConfiguredModel>
  /** The model of each auxiliary task; a task without one uses the model of the session's latest turn. */
  readonly auxiliaryModels: AuxiliaryModels
  readonly actions: ActionBroker
  readonly estimator?: EstimatorOptions
  readonly projectedMedia?: ItemMediaFor
}

interface ResearchCall {
  readonly name: string
  readonly sha256: string
  readonly change: "created" | "changed"
  readonly input: string
  readonly promise: Promise<string | null>
}

type CompactionOutcome =
  | { readonly ok: true; readonly kind: "none" }
  | { readonly ok: true; readonly kind: "entry"; readonly text: string }
  | { readonly ok: false }

const isShortSingleIncomingPassthrough = (dialogue: ReadonlyArray<DialogueMessage>): boolean =>
  dialogue.length === 1 &&
  (dialogue[0]!.kind === "user" || dialogue[0]!.kind === "peer") &&
  codePoints(dialogue[0]!.text) <= COMPACTION_PASSTHROUGH_MAX_CHARS

/** What a running ContextManagement workflow holds in memory; a server stop ends it, which needs none of it then. */
interface ContextManagementWorkflow {
  readonly id: string
  readonly sessionId: string
  readonly startTurnId: string
  currentTurnId: string
  readonly turnIds: Array<string>
  readonly startItem: number
  readonly trigger: ContextTrigger
  clearings: number
  /** The estimated tokens of the clearable results before the first clearing. */
  clearable: number
  freed: number
  validations: number
  compactionWaited: boolean
  /** Whether the workflow constructed the next checkpoint window. */
  constructed: boolean
  /** The dialogue snapshot of the checkpoint window being compacted. */
  readonly compactionDialogue: ReadonlyArray<DialogueMessage>
  /** Running per-window compaction call started with the workflow, if any. */
  compaction: Promise<CompactionOutcome> | null
  /** The research calls since the last idle, by file name. */
  readonly research: Map<string, ResearchCall>
  /** Aborted when the workflow ends, discarding its compaction and research calls. */
  readonly controller: AbortController
  /** The workflow's span, ended when it settles. */
  readonly span: Span
  /** The trace context holding the workflow's span, the parent of the spans of its work. */
  readonly trace: TraceContext
  readonly createdAt: number
}

const wire = (component: Component) => ({ type: component.type, heading: component.heading, text: component.text })

const invalid = (message: string) => new ProtocolError({ code: ErrorCode.invalidInput, message })

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

const failed = (content: string): ToolResult => ({ outcome: "failed", content })

const seedComponent = (item: Item) => item.kind === "component" && item.component.type === "seed"

const toEvent = (entry: Entry) => ({ number: entry.number, kind: entry.kind, fields: { ...entry.fields }, resolves: [...entry.resolves] })

/** Settles as `promise` does, or rejects with the signal's reason once it aborts. */
const untilAborted = <A>(promise: Promise<A>, signal: AbortSignal): Promise<A> => {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

/**
 * The context management of every session: the `context` tools, the
 * multi-turn ContextManagement workflow with its clearings, per-window
 * compaction calls, research calls, trims, validations, handoffs, and
 * construction of the next checkpoint window, and questions waiting for
 * their answers.
 */
export class ContextManagement {
  private readonly turns = new Map<string, ContextManagementWorkflow>()
  /** The active context workflow of each participating turn. */
  private readonly byTurn = new Map<string, string>()
  /** The `context` namespace's tools. */
  readonly tools: ReadonlyArray<Tool>

  constructor(
    private readonly host: ContextHost,
    private readonly options: ContextOptions,
  ) {
    this.tools = contextTools({
      append: (run, entries) => this.append(run, entries),
      openItems: (run) => this.openItems(run),
      refuseAsk: (run, args) => this.refuseAsk(run, args),
      ask: (run, args) => this.ask(run, args),
    })
  }

  private get store() {
    return this.host.store
  }

  private get timeline() {
    return this.host.store.timeline
  }

  private get conversation() {
    return this.host.store.conversation
  }

  /** Whether the turn `runId` belongs to an active ContextManagement workflow. */
  isContextManagement(runId: string) {
    return this.byTurn.has(runId)
  }

  /** How many clearings the ContextManagement workflow for `runId` made. */
  clearings(runId: string) {
    const workflow = this.byTurn.get(runId)
    return workflow === undefined ? 0 : (this.turns.get(workflow)?.clearings ?? 0)
  }

  /** The session's active context workflow, if any. */
  activeWorkflow(sessionId: string) {
    return [...this.turns.values()].find((state) => state.sessionId === sessionId) ?? null
  }

  /** The exact secondary timelines and untrimmed primary timeline currently visible to the agent. */
  timelines(sessionId: string) {
    const currentCheckpointWindow = this.conversation.currentWindow(sessionId)
    const currentCheckpointWindowPosition = currentCheckpointWindow?.position ?? 1
    const entries = this.timeline.entries(sessionId)
    const render = this.render(entries)
    const resolvedByMap = new Map<number, number>()
    for (const entry of entries) {
      if (entry.kind === "done") {
        for (const target of entry.resolves) {
          if (!resolvedByMap.has(target)) resolvedByMap.set(target, entry.number)
        }
      }
    }
    const open = new Set(openItems(entries).map((entry) => entry.number))
    const trimmedOpenCount = entries.filter((entry) => entry.trimmed && open.has(entry.number)).length
    const fileState = this.store.files
    const generation = fileState.generationFiles(sessionId, fileState.generations(sessionId).timelines)
    const secondaryTimelines = generation.map((file) => ({
      path: `timelines/${file.name}`,
      description: frontmatterDescription(this.conversation.content(file.sha256) ?? "")?.description ?? "",
    }))
    const primaryTimeline = entries
      .filter((entry) => !entry.trimmed)
      .map((entry) => ({
        number: entry.number,
        kind: entry.kind,
        rendered: render(entry),
        checkpointWindowPosition: entry.windowPosition,
        createdInCurrentCheckpointWindow: entry.windowPosition === currentCheckpointWindowPosition,
        resolvedBy: resolvedByMap.get(entry.number) ?? null,
      }))
    return {
      currentCheckpointWindowPosition,
      secondaryTimelines,
      primaryTimeline,
      trimmedOpenCount,
    }
  }

  /** The workflow association a queued context input carries. */
  association(workflowId: string | undefined) {
    if (workflowId === undefined) return null
    const state = this.turns.get(workflowId)
    return state === undefined ? null : { workflowId: state.id, startItem: state.startItem }
  }

  /**
   * Aborts running auxiliary calls and ends the span of each
   * ContextManagement workflow the stop interrupts; a server start settles
   * their drafts.
   */
  stop() {
    for (const state of this.turns.values()) {
      state.controller.abort()
      endSpan(state.span, { "ashe_agent.workflow.constructed": state.constructed }, "interrupted")
    }
  }

  /** Cancels any active workflow invalidated by a rewind or fork. */
  historyChanged(sessionId: string) {
    for (const state of [...this.turns.values()]) {
      if (state.sessionId !== sessionId || this.store.contextWorkflow(state.id) !== null) continue
      this.turns.delete(state.id)
      for (const turnId of state.turnIds) this.byTurn.delete(turnId)
      state.controller.abort()
      endSpan(state.span, { "ashe_agent.workflow.constructed": state.constructed }, "canceled")
    }
  }

  private render(entries: ReadonlyArray<Entry>) {
    return entryRenderer(entries)
  }

  // The timeline tools.

  private owner(sessionId: string, runId: string) {
    return { runId, windowPosition: this.conversation.currentWindow(sessionId)!.position }
  }

  /** Records entries owned by `runId` with their events, in a transaction the caller holds. */
  private record(sessionId: string, runId: string, entries: ReadonlyArray<NewEntry>, revision: string | null, append: Append) {
    const owner = this.owner(sessionId, runId)
    return entries.map((entry) => {
      const recorded = this.timeline.append(sessionId, owner, entry, revision, this.host.now())
      append({ type: "TIMELINE_ENTRY", runId, entry: toEvent(recorded) })
      return recorded
    })
  }

  private append(run: ToolRun, inputs: ReadonlyArray<AppendInput>): ToolResult {
    const existing = this.timeline.entries(run.sessionId)
    const byNumber = new Map(existing.map((entry) => [entry.number, entry]))
    const resolved = resolvedNumbers(existing)
    const checked = validateAppend(inputs, (number) => byNumber.get(number), (number) => resolved.has(number))
    if (!checked.ok) return failed(`No entry was appended: ${checked.problems.join("; ")}.`)
    const recorded = this.host.commit(run.sessionId, (append) => this.record(run.sessionId, run.runId, checked.entries, null, append))
    const render = this.render([...existing, ...recorded])
    return { outcome: "success", content: recorded.map(render).join("\n\n") }
  }

  private openItems(run: ToolRun): ToolResult {
    const entries = this.timeline.entries(run.sessionId)
    const open = openItems(entries)
    if (open.length === 0) return { outcome: "success", content: "No open items." }
    const render = this.render(entries)
    return {
      outcome: "success",
      content: open.map((entry) => `${render(entry)}\n(${entry.trimmed ? "trimmed" : "in the primary timeline"})`).join("\n\n"),
    }
  }

  // Questions.

  private refuseAsk(run: ToolRun, args: AskArgs): ToolResult | null {
    if (this.byTurn.has(run.runId)) return failed("`context_ask_question` is not available during ContextManagement. Finish ContextManagement first.")
    const problems = questionProblems(args)
    if (problems.length > 0) return failed(`The questions were not asked: ${problems.join("; ")}.`)
    if (args.feedback !== undefined && !this.store.hasEvent(run.sessionId, "QUESTIONS_ASKED")) {
      return failed("`feedback` responds to earlier questions, and this session has asked none. Call again without it.")
    }
    return null
  }

  private ask(run: ToolRun, args: AskArgs): Promise<ToolResult> {
    run.signal.throwIfAborted()
    const questionSetId = crypto.randomUUID()
    const span = startSpan("ashe_agent.question_wait", {}, otelContext.active())
    let actionId: string | null = null
    const action = this.options.actions.run<QuestionsActionResult>(
      QUESTIONS_ACTION,
      {
        questionSetId,
        ...(args.feedback === undefined ? {} : { feedback: args.feedback }),
        questions: args.questions,
      },
      {
        sessionId: run.sessionId,
        runId: run.runId,
        clock: run.clock,
        signal: run.signal,
        deadline: run.deadline,
        onAssigned: (id) => (actionId = id),
      },
    )
    try {
      this.host.commit(run.sessionId, (append) =>
        append({
          type: "QUESTIONS_ASKED",
          runId: run.runId,
          toolCallId: run.toolCallId,
          questionSetId,
          ...(args.feedback === undefined ? {} : { feedback: args.feedback }),
          questions: args.questions.map((question) => ({ ...question, options: question.options.map((option) => ({ ...option })) })),
        }),
      )
    } catch (error) {
      if (actionId !== null) this.options.actions.cancel(actionId, "question recording failed")
      throw error
    }
    return action.then(
      (outcome) => {
        endSpan(span, { "ashe_agent.question.outcome": outcome.result.kind === "repliedByMessage" ? "message" : "answered" })
        const result = outcome.result
        if (result.kind === "repliedByMessage") {
          return { outcome: "success", content: "The user replied with a message instead of answering; it follows." }
        }
        const checked = answerEntries(args.questions, result.answers)
        if (!checked.ok) return failed(`No answer was recorded: ${checked.problem}.`)
        const recorded = this.host.commit(run.sessionId, (append) => {
          append({
            type: "QUESTIONS_ANSWERED",
            questionSetId,
            answers: result.answers.map((answer) => ({ ...answer })),
            sender: outcome.principal,
          })
          return this.record(run.sessionId, run.runId, checked.entries, null, append)
        })
        const render = this.render(this.timeline.entries(run.sessionId))
        const lines = [
          ...(recorded.length === 0 ? [] : [recorded.map(render).join("\n\n")]),
          ...(checked.skipped.length === 0 ? [] : [`Skipped: ${checked.skipped.join(", ")}`]),
        ]
        return { outcome: "success", content: lines.join("\n") }
      },
      (error: unknown) => {
        endSpan(span, { "ashe_agent.question.outcome": "canceled" }, run.signal.aborted ? "canceled" : "internal")
        if (run.signal.aborted || error instanceof IntegrityFailure) throw error
        return failed(`The question set was not answered: ${errorText(error)}.`)
      },
    )
  }

  // Per-window compaction and auxiliary models.

  private turnMap(sessionId: string) {
    return new Map(this.store.turns(sessionId).map((turn) => [turn.runId, turn]))
  }

  private mediaFor(model: string | null): ItemMediaFor | undefined {
    const projected = this.options.projectedMedia
    return projected === undefined ? undefined : (item) => projected(item, model)
  }

  /**
   * The dialogue messages of checkpoint window `windowPosition` before
   * `beforeItem`, in chronological order: human user messages, direct and
   * subscribed-final external agent messages, and this session's agent
   * messages, excluding seed components and ContextManagement workflow items.
   */
  private windowDialogue(sessionId: string, windowPosition: number, beforeItem: number): ReadonlyArray<DialogueMessage> {
    const turns = this.turnMap(sessionId)
    const items = this.conversation.items(sessionId, windowPosition).filter((item) => {
      if (item.position >= beforeItem || seedComponent(item)) return false
      const contextStart = item.runId === null ? null : (turns.get(item.runId)?.contextStartItem ?? null)
      return contextStart === null || item.position < contextStart
    })
    const lastOf = new Map<string, Item>()
    for (const item of items) if (item.runId !== null) lastOf.set(item.runId, item)
    const messages: Array<DialogueMessage> = []
    for (const item of items) {
      if (item.kind === "user") {
        if (item.text.trim() !== "") {
          if (item.sender.kind === "session") {
            messages.push({ kind: "peer", sessionId: item.sender.sessionId, text: item.text })
          } else {
            messages.push({ kind: "user", text: item.text })
          }
        }
        continue
      }
      if (item.kind === "component") {
        const publication = item.component.publication
        if (
          item.component.name === "session_message" &&
          publication !== undefined &&
          publication.category === "agent_final" &&
          publication.text.trim() !== ""
        ) {
          messages.push({ kind: "peer", sessionId: publication.sessionId, text: publication.text })
        }
        continue
      }
      const turn = item.runId === null ? undefined : turns.get(item.runId)
      if (turn === undefined || lastOf.get(turn.runId) !== item || turn.status === "running" || turn.contextStartItem !== null) continue
      if (turn.status === "finished" && item.kind === "assistant" && (item.message.tool_calls ?? []).length === 0) {
        const text = messageText(item.message)
        if (text.trim() !== "") messages.push({ kind: "agent", text })
      }
    }
    return messages
  }

  /**
   * The model and settings of an auxiliary task: its configured model, else
   * the model of the session's latest turn. Always uses the model's lowest
   * supported auxiliary reasoning effort rather than inheriting the model
   * entry's or main turn's effort.
   */
  private auxiliary(task: AuxiliaryTask, session: SessionRecord): { readonly model: ConfiguredModel; readonly settings: CallSettings } {
    const latest = this.store.turns(session.id).at(-1)
    const configuredId = this.options.auxiliaryModels[task]
    const id = configuredId ?? latest?.model ?? session.model
    const model = this.options.models.find((candidate) => candidate.id === id)
    if (model === undefined) throw new Error(`the ${task} model ${id} is not configured`)
    const effort = lowestAuxiliaryEffort(model.efforts) ?? null
    const temperature = configuredId === undefined && latest !== undefined && latest.model === model.id ? latest.temperature : null
    return { model, settings: callSettings(model, { temperature, reasoningEffort: effort }) }
  }

  private async requestAuxiliary(
    sessionId: string,
    runId: string,
    task: AuxiliaryTask,
    call: {
      readonly model: string
      readonly settings: CallSettings
      readonly prompt: Prompt
      readonly input: string
      readonly maxOutputTokens?: number
    },
    signal: AbortSignal,
    accept: (output: AuxiliaryOutput) => boolean = () => true,
  ): Promise<AuxiliaryOutput> {
    const conversation = this.host.store.conversation
    const window = conversation.currentWindow(sessionId)
    if (window === null) throw new IntegrityFailure("an auxiliary request has no checkpoint window")
    const modelCallId = crypto.randomUUID()
    const snapshotId = crypto.randomUUID()
    const promptDigest = sha256(Buffer.from(call.prompt.text, "utf8"))
    const inputDigest = sha256(Buffer.from(call.input, "utf8"))
    conversation.putContent(promptDigest, call.prompt.text)
    conversation.putContent(inputDigest, call.input)
    const retain = (text: string, renderer: string) => {
      const digest = sha256(Buffer.from(text, "utf8"))
      conversation.putContent(digest, text)
      return {
        representationId: digest,
        contentId: digest,
        mediaType: "text/plain",
        digest,
        byteLength: Buffer.byteLength(text),
        renderer,
      }
    }
    const providerText = JSON.stringify({ instructions: call.prompt.text, messages: [new HumanMessage(call.input)], tools: [] })
    const providerRendered = retain(providerText, "ashe-agent/auxiliary@1")
    this.host.commit(sessionId, () =>
      conversation.beginModelCall(
        sessionId,
        runId,
        {
          modelCallId,
          snapshotId,
          ordinal: 1_000_000 + conversation.nextModelCallOrdinal(sessionId, window.position),
          windowPosition: window.position,
          request: {
            version: 1,
            purpose: task,
            instructions: call.prompt.text,
            providerInput: {
              renderer: "ashe-agent/auxiliary@1",
              digest: providerRendered.digest,
              representationId: providerRendered.representationId,
              contentId: providerRendered.contentId,
              byteLength: providerRendered.byteLength,
              messageCount: 1,
            },
            contributions: [
              {
                position: 0,
                kind: "instruction",
                sourceEntryId: null,
                representation: {
                  representationId: promptDigest,
                  contentId: promptDigest,
                  mediaType: "text/plain",
                  digest: promptDigest,
                  transformation: null,
                },
                transformation: null,
                rendered: retain(call.prompt.text, "ashe-agent/instruction@1"),
              },
              {
                position: 1_000,
                kind: "message",
                sourceEntryId: null,
                representation: {
                  representationId: inputDigest,
                  contentId: inputDigest,
                  mediaType: "text/plain",
                  digest: inputDigest,
                  transformation: `${task}-input`,
                },
                transformation: `${task}-input`,
                rendered: retain(call.input, "ashe-agent/auxiliary-input@1"),
              },
            ],
          },
          offeredTools: [],
        },
        this.host.now(),
      ),
    )
    let output: AuxiliaryOutput
    try {
      output = await runAuxiliaryCall(this.options.port, call, signal)
    } catch (error) {
      this.host.commit(sessionId, () =>
        conversation.endModelCall(sessionId, modelCallId, signal.aborted ? "cancelled" : "failed", this.host.now()),
      )
      throw error
    }
    if (!accept(output)) {
      this.host.commit(sessionId, () =>
        conversation.endModelCall(sessionId, modelCallId, "failed", this.host.now(), output.usageMetadata),
      )
      return output
    }
    this.host.commit(sessionId, () =>
      conversation.commitModelCall(
        sessionId,
        modelCallId,
        new AIMessage({
          content: output.text,
          ...(output.usageMetadata === undefined ? {} : { usage_metadata: output.usageMetadata }),
        }),
        this.host.now(),
      ),
    )
    return output
  }

  /**
   * Runs one compaction call for the active checkpoint window's dialogue,
   * parsing and normalizing its output into harness-owned `<user>`/`<agent>`
   * blocks or `<none/>`.
   */
  private async runCompaction(
    session: SessionRecord,
    state: ContextManagementWorkflow,
    dialogue: ReadonlyArray<DialogueMessage>,
  ): Promise<CompactionOutcome> {
    try {
      const { model, settings } = this.auxiliary("compaction", session)
      const entries = this.timeline.entries(session.id)
      const render = this.render(entries)
      const timeline = entries.filter((entry) => !entry.trimmed).map(render)
      const peerSessionIds = new Set(dialogue.flatMap((message) => (message.kind === "peer" ? [message.sessionId] : [])))
      const signal = state.controller.signal
      return await tracedAsync(
        "ashe_agent.compaction_call",
        { "ashe_agent.model": model.id },
        state.trace,
        "compaction_failed",
        async (notes): Promise<CompactionOutcome> => {
          const output = await this.requestAuxiliary(
            session.id,
            state.currentTurnId,
            "compaction",
            {
              model: model.id,
              settings,
              prompt: COMPACTION_PROMPT,
              input: compactionInput(timeline, dialogue),
              maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS,
            },
            signal,
            (reply) => !reply.truncated && parseCompactedTranscript(reply.text, { peerSessionIds }).ok,
          )
          if (output.truncated) {
            notes.fail("compaction_failed")
            return { ok: false }
          }
          const parsed = parseCompactedTranscript(output.text, { peerSessionIds })
          if (!parsed.ok) {
            notes.fail("compaction_failed")
            return { ok: false }
          }
          if (parsed.kind === "none") return { ok: true, kind: "none" }
          return { ok: true, kind: "entry", text: parsed.rendered }
        },
        signal,
      )
    } catch {
      return { ok: false }
    }
  }

  /**
   * Before a workflow's first trim or validation: settles the checkpoint
   * window's dialogue once — skipping empty windows, passing short
   * single-user prompts through verbatim without an LLM call, or awaiting
   * and retrying once the window's compaction call.
   */
  private async compactionStep(
    session: SessionRecord,
    turn: TurnRecord,
    state: ContextManagementWorkflow,
    turnSignal: AbortSignal,
  ) {
    if (state.compactionWaited) return
    state.compactionWaited = true
    const dialogue = state.compactionDialogue
    if (dialogue.length === 0) return
    if (isShortSingleIncomingPassthrough(dialogue)) {
      const first = dialogue[0]!
      const text = first.text.trim()
      if (text === "") return
      const rendered = renderCompactedDialogue([
        first.kind === "peer" ? { kind: "peer", sessionId: first.sessionId, text } : { kind: "user", text },
      ])
      this.host.commit(session.id, (append) => {
        this.record(session.id, turn.runId, [{ kind: "compaction", fields: { Text: rendered } }], null, append)
      })
      return
    }
    const signal = AbortSignal.any([state.controller.signal, turnSignal])
    let result = await untilAborted(state.compaction ?? this.runCompaction(session, state, dialogue), signal)
    if (!result.ok) {
      signal.throwIfAborted()
      result = await untilAborted(this.runCompaction(session, state, dialogue), signal)
    }
    signal.throwIfAborted()
    if (!result.ok) {
      throw new TurnFailure("the compaction call for this checkpoint window failed twice", "compaction_failed")
    }
    if (result.kind === "none") return
    this.host.commit(session.id, (append) => {
      this.record(session.id, turn.runId, [{ kind: "compaction", fields: { Text: result.text } }], COMPACTION_PROMPT.revision, append)
    })
  }

  // ContextManagement workflows.

  /** The entries directly inside an area as validation reads them. */
  private area(sessionId: string, area: "research" | "timelines-draft"): ReadonlyArray<AreaEntry> {
    return this.host.files
      .listArea(sessionId, area)
      .map((entry) => ({ name: entry.name, text: entry.file === null ? null : Buffer.from(entry.file.data).toString("utf8") }))
  }

  private draftFiles(sessionId: string): ReadonlyArray<StoredFile> {
    return this.host.files.listArea(sessionId, "timelines-draft").flatMap((entry) => (entry.file === null ? [] : [entry.file]))
  }

  private validate(sessionId: string) {
    const entries = this.timeline.entries(sessionId)
    return validateFiles(this.area(sessionId, "research"), this.area(sessionId, "timelines-draft"), entries, this.render(entries))
  }

  /** The workflow's validation `attempt`, traced, counting a failure. */
  private validation(sessionId: string, state: ContextManagementWorkflow, attempt: number) {
    const attributes = { "ashe_agent.validation.attempt": attempt }
    return traced("ashe_agent.validation", attributes, state.trace, "internal", (notes) => {
      const violations = this.validate(sessionId)
      const passed = violationCount(violations) === 0
      notes.set({ "ashe_agent.validation.result": passed ? "passed" : "failed" })
      if (!passed) countOne("ashe_agent.validation.failures", attributes)
      return violations
    })
  }

  /** Queues one of the workflow's own developer inputs for its next turn. */
  private queueOwn(state: ContextManagementWorkflow, component: Component) {
    this.conversation.addWaiting(
      state.sessionId,
      {
        kind: "notification",
        inputId: crypto.randomUUID(),
        component,
        trigger: "context",
        workflowId: state.id,
      },
      this.host.now(),
    )
  }

  private workflow(runId: string) {
    const id = this.byTurn.get(runId)
    const state = id === undefined ? undefined : this.turns.get(id)
    if (state === undefined) throw new Error(`the turn ${runId} is not in a ContextManagement workflow`)
    return state
  }

  private recordOf(state: ContextManagementWorkflow): ContextWorkflowRecord {
    return {
      id: state.id,
      sessionId: state.sessionId,
      trigger: state.trigger,
      startTurnId: state.startTurnId,
      currentTurnId: state.currentTurnId,
      startItem: state.startItem,
      clearings: state.clearings,
      clearable: state.clearable,
      freed: state.freed,
      validations: state.validations,
      compactionWaited: state.compactionWaited,
      constructed: state.constructed,
      createdAt: state.createdAt,
      endedAt: null,
    }
  }

  /** Persists the workflow's mutable state; the caller's transaction holds the write. */
  private save(state: ContextManagementWorkflow) {
    this.store.saveContextWorkflow(this.recordOf(state))
  }

  /** Binds a newly admitted workflow turn to its workflow. */
  turnStarted(turn: TurnRecord) {
    if (turn.contextWorkflowId === null) return
    const state = this.turns.get(turn.contextWorkflowId)
    if (state === undefined) return
    state.currentTurnId = turn.runId
    state.turnIds.push(turn.runId)
    this.byTurn.set(turn.runId, state.id)
    this.save(state)
  }

  /**
   * Starts a context workflow from a complete step of `turn`: writes the
   * timelines draft, records the turn's association, queues the ContextManagement
   * component for the next turn, and starts research and compaction work.
   * A turn at the context limit is cleared first.
   */
  start(session: SessionRecord, turn: TurnRecord, trigger: ContextTrigger, signal: AbortSignal) {
    const sessionId = session.id
    const id = crypto.randomUUID()
    const startItem = this.conversation.lastItemPosition(sessionId) + 1
    const controller = new AbortController()
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true })
    const parent = this.host.trace(sessionId)
    const span = startSpan(
      "ashe_agent.workflow",
      { "ashe_agent.workflow.kind": "context_management", "ashe_agent.workflow.trigger": trigger },
      parent,
    )
    const windowPosition = this.conversation.currentWindow(sessionId)!.position
    const compactionDialogue = this.windowDialogue(sessionId, windowPosition, startItem)
    const state: ContextManagementWorkflow = {
      id,
      sessionId,
      startTurnId: turn.runId,
      currentTurnId: turn.runId,
      turnIds: [turn.runId],
      startItem,
      trigger,
      clearings: 0,
      clearable: 0,
      freed: 0,
      validations: 0,
      compactionWaited: false,
      constructed: false,
      compactionDialogue,
      compaction: null,
      research: new Map(),
      controller,
      span,
      trace: withSpan(span, parent),
      createdAt: this.host.now(),
    }
    this.turns.set(id, state)
    this.byTurn.set(turn.runId, id)
    if (trigger === "limit") this.clear(turn)
    const fileState = this.store.files
    this.host.files.writeDraft(sessionId, fileState.files(fileState.generationFiles(sessionId, fileState.generations(sessionId).timelines)))
    const violations = this.validate(sessionId)
    const unresolved = openItems(this.timeline.entries(sessionId)).map((entry) => ({
      number: entry.number,
      kind: entry.kind as "open" | "problem",
      text: entry.fields.Text ?? "",
      trimmed: entry.trimmed,
    }))
    const component = contextManagementComponent({
      trigger,
      reserve: RESERVE,
      openItems: unresolved,
      violations: [...violations.research, ...violations.timelines.filter((line) => line !== overCount(violations.count))],
      count: violations.count,
      maxFiles: TIMELINES_FILES_MAX,
    })
    this.host.commit(sessionId, (append) => {
      this.store.markContextWorkflow(sessionId, turn.runId, id, startItem)
      this.store.createContextWorkflow(this.recordOf(state))
      this.queueOwn(state, component)
      append({ type: "WORKFLOW_STARTED", runId: turn.runId, workflow: "context_management", trigger })
    })
    this.startResearch(session, state)
    if (compactionDialogue.length > 0 && !isShortSingleIncomingPassthrough(compactionDialogue)) {
      state.compaction = this.runCompaction(session, state, compactionDialogue)
    }
  }

  /**
   * The workflow's next clearing: replaces the oldest tool results of
   * the current checkpoint window other than `context` results with a
   * placeholder until 25%, 50%, or all of the clearable results' tokens
   * before the first clearing are freed.
   */
  private clear(turn: TurnRecord) {
    const state = this.workflow(turn.runId)
    const sessionId = state.sessionId
    const attempt = (state.clearings + 1) as 1 | 2 | 3
    const attributes = { "ashe_agent.clearing.attempt": attempt }
    traced("ashe_agent.clearing", attributes, state.trace, "internal", () => {
      const window = this.conversation.currentWindow(sessionId)!
      const clearable = this.conversation
        .items(sessionId, window.position)
        .flatMap((item) => (item.kind === "result" && item.cleared !== true && !CONTEXT_TOOLS.has(item.name) ? [item] : []))
      const projected = this.mediaFor(turn.model)
      if (attempt === 1) {
        state.clearable = clearable.reduce(
          (sum, item) => sum + resultTokens(item, this.options.estimator, projected),
          0,
        )
      }
      const { positions, freed } = clearingPlan(clearable, attempt, state.clearable, state.freed, this.options.estimator, projected)
      state.freed += freed
      this.host.commit(sessionId, (append) => {
        this.conversation.clear(sessionId, turn.runId, attempt, positions)
        this.save(state)
        append({ type: "TOOL_RESULTS_CLEARED", runId: turn.runId, attempt, tokensFreed: freed })
      })
      state.clearings = attempt
      recordDuration("ashe_agent.clearing.freed", freed, attributes)
    })
  }

  /**
   * A model call of the turn reached the context limit: an ordinary turn
   * starts a ContextManagement workflow, a workflow turn is
   * cleared again, and after its third clearing it hands off and ends.
   */
  async limitReached(session: SessionRecord, turn: TurnRecord, signal: AbortSignal): Promise<"retry" | "handoff" | "ended"> {
    const workflow = this.byTurn.get(turn.runId)
    const state = workflow === undefined ? undefined : this.turns.get(workflow)
    if (state === undefined) {
      this.start(session, turn, "limit", signal)
      return "handoff"
    }
    if (state.clearings < CLEARING_SHARES.length) {
      this.clear(turn)
      return "retry"
    }
    await this.handoff(session, turn, state)
    return "ended"
  }

  /** The valid regular Markdown research files whose frontmatter passes validation. */
  private validResearchFiles(files: ReadonlyArray<StoredFile>): ReadonlyArray<StoredFile> {
    return files.filter((file) => {
      const text = Buffer.from(file.data).toString("utf8")
      return researchViolations([{ name: file.name, text }]).length === 0
    })
  }

  /**
   * Computes the next research baseline: every valid research file at its
   * current digest, plus any still-present invalid file kept at its prior
   * valid baseline digest so temporary frontmatter errors neither masquerade
   * as deletions nor baseline un-summarized content.
   */
  private researchBaseline(
    prior: ReadonlyArray<{ readonly name: string; readonly sha256: string }>,
    allFiles: ReadonlyArray<StoredFile>,
    validFiles: ReadonlyArray<StoredFile>,
  ): ReadonlyArray<{ readonly name: string; readonly sha256: string }> {
    const validNames = new Set(validFiles.map((file) => file.name))
    const existingNames = new Set(allFiles.map((file) => file.name))
    return [
      ...validFiles.map((file) => ({ name: file.name, sha256: file.sha256 })),
      ...prior.filter((entry) => existingNames.has(entry.name) && !validNames.has(entry.name)),
    ]
  }

  /**
   * Starts a research call for each valid research file in `files` created or
   * changed against the baseline whose current digest no call covers.
   */
  private startResearch(session: SessionRecord, state: ContextManagementWorkflow, files: ReadonlyArray<StoredFile> = this.host.files.readResearch(session.id)) {
    const valid = this.validResearchFiles(files)
    const sessionId = session.id
    const baseline = new Map(this.conversation.baseline(sessionId, this.conversation.currentWindow(sessionId)!.position).map((file) => [file.name, file.sha256]))
    const existingNames = new Set(files.map((file) => file.name))
    const created = valid.filter((file) => !baseline.has(file.name)).map((file) => file.name)
    const deleted = [...baseline.keys()].filter((name) => !existingNames.has(name))
    for (const file of valid) {
      const before = baseline.get(file.name)
      if (before === file.sha256 || state.research.get(file.name)?.sha256 === file.sha256) continue
      const text = Buffer.from(file.data).toString("utf8")
      const previous = before === undefined ? null : (this.conversation.content(before) ?? "")
      const input = researchInput({
        name: file.name,
        change: previous === null ? "created" : "changed",
        description: frontmatterDescription(text)?.description ?? "",
        body: previous === null ? text : unifiedDiff(file.name, previous, text),
        created: created.filter((name) => name !== file.name),
        deleted,
      })
      const change = previous === null ? "created" : "changed"
      state.research.set(file.name, { name: file.name, sha256: file.sha256, change, input, promise: this.research(session, input, state) })
    }
  }

  /** Runs one research call, resolving to its summary, or to null when it failed. */
  private async research(session: SessionRecord, input: string, state: ContextManagementWorkflow): Promise<string | null> {
    try {
      const { model, settings } = this.auxiliary("research", session)
      const signal = state.controller.signal
      return await tracedAsync(
        "ashe_agent.research_call",
        { "ashe_agent.model": model.id },
        state.trace,
        "research_failed",
        async (notes) => {
          const output = await this.requestAuxiliary(
            session.id,
            state.currentTurnId,
            "research",
            { model: model.id, settings, prompt: RESEARCH_PROMPT, input },
            signal,
            (output) => researchSummary(output.text) !== null,
          )
          const summary = researchSummary(output.text)
          if (summary === null) notes.fail("research_failed")
          return summary
        },
        signal,
      )
    } catch {
      return null
    }
  }

  /**
   * Appends a research entry for each research file the calls since the
   * last idle cover, in file name order, after starting the calls still
   * needed and retrying each failed one once, and sets the checkpoint
   * window's baseline to the research files the calls saw.
   */
  private async researchStep(session: SessionRecord, turn: TurnRecord, state: ContextManagementWorkflow) {
    const sessionId = session.id
    const allFiles = this.host.files.readResearch(sessionId)
    const files = this.validResearchFiles(allFiles)
    this.startResearch(session, state, allFiles)
    const window = this.conversation.currentWindow(sessionId)!.position
    const baseline = this.conversation.baseline(sessionId, window)
    const nextBaseline = this.researchBaseline(baseline, allFiles, files)
    const same =
      baseline.length === nextBaseline.length &&
      nextBaseline.every((file) => baseline.some((known) => known.name === file.name && known.sha256 === file.sha256))
    // A call for a file deleted or changed back since it started covers nothing now.
    const calls = [...state.research.values()]
      .filter((call) => files.some((file) => file.name === call.name && file.sha256 === call.sha256))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    if (same) {
      state.research.clear()
      return
    }
    const summaries: Array<{ readonly call: ResearchCall; readonly summary: string }> = []
    for (const call of calls) {
      let summary = await call.promise
      if (summary === null) {
        state.controller.signal.throwIfAborted()
        summary = await this.research(session, call.input, state)
      }
      state.controller.signal.throwIfAborted()
      if (summary === null) throw new TurnFailure(`the research call for research/${call.name} failed twice`, "research_failed")
      summaries.push({ call, summary })
    }
    this.host.commit(sessionId, (append) => {
      const entries = summaries.map(({ call, summary }): NewEntry => ({ kind: "research", fields: { FileName: call.name, Change: call.change, Summary: summary } }))
      this.record(sessionId, turn.runId, entries, RESEARCH_PROMPT.revision, append)
      this.store.files.putFiles(files)
      this.conversation.recordBaseline(sessionId, window, turn.runId, nextBaseline)
    })
    state.research.clear()
  }

  /** The valid research files as the session checkpoint lists them, sorted by name. */
  private researchCatalog(files: ReadonlyArray<StoredFile>): ReadonlyArray<ResearchFile> {
    return [...files]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((file) => ({
        path: `research/${file.name}`,
        description: frontmatterDescription(Buffer.from(file.data).toString("utf8"))?.description ?? "",
      }))
  }

  /** The secondary timelines the timelines draft holds, as the checkpoint lists them. */
  private draftTimelines(sessionId: string): ReadonlyArray<SecondaryTimeline> {
    return this.area(sessionId, "timelines-draft").flatMap((entry) =>
      entry.text === null ? [] : [{ path: `timelines/${entry.name}`, description: frontmatterDescription(entry.text)?.description ?? "" }],
    )
  }

  /**
   * Trims the oldest primary timeline entries until it fits the timelines
   * allowance beside the secondary timelines `timelines` (the timelines
   * draft's by default) and the current valid research files catalog.
   * Returns the trimmed entries, or null when none had to go.
   */
  private trim(
    sessionId: string,
    runId: string,
    timelines = this.draftTimelines(sessionId),
    researchFiles = this.researchCatalog(this.validResearchFiles(this.host.files.readResearch(sessionId))),
  ): ReadonlyArray<Entry> | null {
    const entries = this.timeline.entries(sessionId)
    const numbers = trimPlan(sessionId, entries, timelines, this.render(entries), researchFiles)
    if (numbers.length === 0) return null
    this.host.commit(sessionId, () => {
      this.timeline.trim(sessionId, runId, numbers)
    })
    const trimmed = new Set(numbers)
    return entries.filter((entry) => trimmed.has(entry.number))
  }

  /**
   * The idle of a ContextManagement workflow turn: research entries first, then, once, the
   * compaction step; a trim delivers a timelines trimmed component and
   * the workflow goes on; otherwise validation passing publishes the
   * draft and constructs the next checkpoint window, and failing delivers
   * a failed validation component, or after the third failure falls back.
   */
  async idle(session: SessionRecord, turn: TurnRecord, turnSignal: AbortSignal): Promise<"handoff" | "ended"> {
    const state = this.workflow(turn.runId)
    const sessionId = session.id
    const researchProblems = researchViolations(this.area(sessionId, "research"))
    if (researchProblems.length === 0 || state.validations + 1 >= VALIDATION_ATTEMPTS) {
      await this.researchStep(session, turn, state)
    }
    await this.compactionStep(session, turn, state, turnSignal)
    // Trimming, validation, publishing, and construction run without a
    // further wait, so no cancel can land between them.
    state.controller.signal.throwIfAborted()
    const trimmed = this.trim(sessionId, turn.runId)
    if (trimmed !== null) {
      const window = this.conversation.currentWindow(sessionId)!.position
      const render = this.render(this.timeline.entries(sessionId))
      const unseen = trimmed.filter((entry) => (entry.kind === "compaction" || entry.kind === "research") && entry.windowPosition === window)
      this.host.commit(sessionId, () => {
        this.queueOwn(
          state,
          timelinesTrimmed(
            trimmed[0]!.number,
            trimmed.at(-1)!.number,
            unseen.map((entry) => ({ kind: entry.kind, text: render(entry) })),
          ),
        )
        this.save(state)
      })
      return "handoff"
    }
    const violations = this.validation(sessionId, state, state.validations + 1)
    if (violationCount(violations) === 0) {
      this.publishDraft(sessionId)
      this.construct(session, turn, state, {})
      return "ended"
    }
    state.validations += 1
    const lines = [...violations.research, ...violations.timelines]
    if (state.validations < VALIDATION_ATTEMPTS) {
      this.host.commit(sessionId, (append) => {
        this.queueOwn(state, validationFailed(state.validations, VALIDATION_ATTEMPTS, lines))
        this.save(state)
        append({ type: "VALIDATION_FAILED", runId: turn.runId, attempt: state.validations, violations: lines })
      })
      return "handoff"
    }
    this.host.commit(sessionId, (append) => append({ type: "VALIDATION_FAILED", runId: turn.runId, attempt: state.validations, violations: lines }))
    const unsorted = this.settleDraft(sessionId, state.turnIds, true)
    this.construct(session, turn, state, unsorted === undefined ? {} : { unsorted })
    return "ended"
  }

  /**
   * The handoff after a third clearing: a handoff call over the checkpoint
   * window's transcript stores a handoff entry, then the workflow ends
   * as an idle does, without a timelines trimmed component, validates once,
   * and falls back when that fails.
   */
  private async handoff(session: SessionRecord, turn: TurnRecord, state: ContextManagementWorkflow) {
    const sessionId = session.id
    const { model, settings } = this.auxiliary("handoff", session)
    const entries = this.timeline.entries(sessionId)
    const render = this.render(entries)
    const timeline = entries.filter((entry) => !entry.trimmed).map(render)
    const budget =
      maxCheckpointWindowSize(model, model.id === session.model ? session.maxCheckpointWindowSize : null) -
      estimateText(HANDOFF_PROMPT.text) -
      estimateText(timeline.join("\n\n")) -
      SUMMARY_MAX_OUTPUT_TOKENS
    const window = this.conversation.currentWindow(sessionId)!.position
    const transcript = handoffTranscript(this.conversation.items(sessionId, window).filter((item) => !seedComponent(item)), budget)
    if (transcript === null) throw new TurnFailure("the handoff transcript does not fit the handoff model even with user text only", "handoff_failed")
    const signal = state.controller.signal
    let output: { readonly text: string; readonly truncated: boolean } | null = null
    let failure: TurnFailure | null = null
    for (let attempt = 1; attempt <= HANDOFF_ATTEMPTS; attempt += 1) {
      try {
        output = await tracedAsync(
          "ashe_agent.handoff_call",
          { "ashe_agent.model": model.id },
          state.trace,
          "handoff_failed",
          async () => {
            let reply: { readonly text: string; readonly truncated: boolean }
            try {
              reply = await this.requestAuxiliary(
                sessionId,
                turn.runId,
                "handoff",
                { model: model.id, settings, prompt: HANDOFF_PROMPT, input: handoffInput(timeline, transcript), maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS },
                signal,
                (candidate) => !candidate.truncated && candidate.text !== "" && candidate.text.length <= HANDOFF_MAX_TEXT_CHARS,
              )
            } catch (error) {
              signal.throwIfAborted()
              throw new TurnFailure(`the handoff call failed: ${errorText(error)}`, "handoff_failed")
            }
            if (reply.truncated) throw new TurnFailure("the handoff call stopped at its output limit", "handoff_failed")
            if (reply.text === "") throw new TurnFailure("the handoff call returned no text", "handoff_failed")
            if (reply.text.length > HANDOFF_MAX_TEXT_CHARS) throw new TurnFailure("the handoff call exceeded its visible length limit", "handoff_failed")
            return reply
          },
          signal,
        )
        break
      } catch (error) {
        signal.throwIfAborted()
        failure = error instanceof TurnFailure ? error : new TurnFailure(`the handoff call failed: ${errorText(error)}`, "handoff_failed")
      }
    }
    if (output === null) throw failure!
    const [handoff] = this.host.commit(sessionId, (append) =>
      this.record(sessionId, turn.runId, [{ kind: "handoff", fields: { Text: output.text } }], HANDOFF_PROMPT.revision, append),
    )
    await this.researchStep(session, turn, state)
    await this.compactionStep(session, turn, state, signal)
    state.controller.signal.throwIfAborted()
    this.trim(sessionId, turn.runId)
    const violations = this.validation(sessionId, state, 1)
    if (violationCount(violations) === 0) {
      this.publishDraft(sessionId)
      this.construct(session, turn, state, { handoff: handoff!.number })
      return
    }
    const lines = [...violations.research, ...violations.timelines]
    this.host.commit(sessionId, (append) => append({ type: "VALIDATION_FAILED", runId: turn.runId, attempt: 1, violations: lines }))
    const unsorted = this.settleDraft(sessionId, state.turnIds, true)
    this.construct(session, turn, state, { handoff: handoff!.number, ...(unsorted === undefined ? {} : { unsorted }) })
  }

  /** Publishes the timelines draft as the session's next timelines generation and removes it. */
  private publishDraft(sessionId: string) {
    const files = this.draftFiles(sessionId)
    this.store.files.putFiles(files)
    this.host.publish(sessionId, files)
    this.host.files.removeDraft(sessionId)
  }

  /**
   * Settles the timelines draft of a ContextManagement workflow that did not pass
   * validation: a draft passing the secondary timeline checks is
   * published; otherwise, when the workflow trimmed entries, the
   * current timelines generation is published with them added as
   * `unsorted-<first>-<last>.md`; otherwise the draft is discarded.
   * With `fit`, for a checkpoint window built next, the workflow
   * first trims further until the primary timeline fits its allowance
   * beside the secondary timelines that `timelines/` will hold. Returns the
   * unsorted file when there is one.
   */
  private settleDraft(
    sessionId: string,
    runIds: ReadonlyArray<string>,
    fit = false,
  ): { readonly first: number; readonly last: number; readonly path: string } | undefined {
    const files = this.host.files
    if (!files.hasDraft(sessionId)) return undefined
    const stored = this.timeline.entries(sessionId)
    if (timelinesViolations(this.area(sessionId, "timelines-draft"), stored, this.render(stored)).length === 0) {
      this.publishDraft(sessionId)
      return undefined
    }
    const fileState = this.store.files
    const current = fileState.files(fileState.generationFiles(sessionId, fileState.generations(sessionId).timelines))
    const unsortedFile = () => {
      const entries = this.timeline.entries(sessionId)
      const trimmed = new Set(runIds.flatMap((runId) => this.timeline.trimmedBy(sessionId, runId)))
      const moved = entries.filter((entry) => trimmed.has(entry.number))
      if (moved.length === 0) return null
      const first = moved[0]!.number
      const last = moved.at(-1)!.number
      const description = `Entries #${first} to #${last}, trimmed during ContextManagement and not yet sorted`
      // A double-quoted YAML string, since ` #` would start a comment.
      const data = Buffer.from(`---\ndescription: ${JSON.stringify(description)}\n---\n\n${moved.map(this.render(entries)).join("\n\n")}\n`, "utf8")
      return { first, last, description, file: { name: `unsorted-${first}-${last}.md`, data, sha256: sha256(data) } satisfies StoredFile }
    }
    const listing = (unsorted: { readonly file: StoredFile; readonly description: string } | null): ReadonlyArray<SecondaryTimeline> =>
      [...current.filter((other) => other.name !== unsorted?.file.name), ...(unsorted === null ? [] : [unsorted.file])]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((other) => ({
          path: `timelines/${other.name}`,
          description:
            other === unsorted?.file ? unsorted.description : (frontmatterDescription(Buffer.from(other.data).toString("utf8"))?.description ?? ""),
        }))
    while (fit && this.trim(sessionId, runIds.at(-1)!, listing(unsortedFile())) !== null) continue
    const unsorted = unsortedFile()
    if (unsorted === null) {
      files.removeDraft(sessionId)
      return undefined
    }
    const { first, last, file } = unsorted
    const published = [...current.filter((other) => other.name !== file.name), file].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    fileState.putFiles(published)
    this.host.publish(sessionId, published)
    files.removeDraft(sessionId)
    return { first, last, path: `timelines/${file.name}` }
  }

  /**
   * Constructs the next checkpoint window after the ContextManagement workflow: a fresh
   * seed ending with the session checkpoint, owned by the workflow turn,
   * with its research baseline, and the continuation component waiting to
   * start the continuation turn. A component over its allowance fails the
   * construction, which leaves the current checkpoint window and ends the
   * turn.
   */
  private construct(
    session: SessionRecord,
    turn: TurnRecord,
    state: ContextManagementWorkflow,
    extras: { readonly handoff?: number; readonly unsorted?: { readonly first: number; readonly last: number; readonly path: string } },
  ) {
    const cause = { "ashe_agent.checkpoint_window.cause": "context_management" } as const
    traced("ashe_agent.checkpoint_window_construction", cause, state.trace, "checkpoint_window_failed", (notes) =>
      this.constructCheckpointWindow(session, turn, state, extras, notes),
    )
  }

  private constructCheckpointWindow(
    session: SessionRecord,
    turn: TurnRecord,
    state: ContextManagementWorkflow,
    extras: { readonly handoff?: number; readonly unsorted?: { readonly first: number; readonly last: number; readonly path: string } },
    notes: SpanNotes,
  ) {
    const sessionId = session.id
    const old = this.conversation.currentWindow(sessionId)!
    const before = this.conversation
      .items(sessionId, old.position)
      .filter((item) => item.position < state.startItem && !seedComponent(item))
    const entries = this.timeline.entries(sessionId)
    const fileState = this.store.files
    const generation = fileState.generationFiles(sessionId, fileState.generations(sessionId).timelines)
    const allResearch = this.host.files.readResearch(sessionId)
    const research = this.validResearchFiles(allResearch)
    const checkpoint = checkpointComponent({
      sessionId,
      timelines: generation.map((file) => ({
        path: `timelines/${file.name}`,
        description: frontmatterDescription(this.conversation.content(file.sha256) ?? "")?.description ?? "",
      })),
      researchFiles: this.researchCatalog(research),
      entries,
      render: this.render(entries),
      transcript: recentTranscript(before),
    })
    const { sources, errors, recordMemoryView, publishMemoryView } = this.host.seedSources(session, old.position)
    if (errors.length > 0) {
      if (errors.some((error) => error.code === "user_instructions_unreadable")) notes.fail("user_instructions_unreadable")
      this.host.commit(sessionId, (append) => {
        for (const error of errors) append({ type: "SESSION_ERROR", code: error.code, message: error.message, runId: turn.runId })
      })
    }
    const seed = renderSeed({ ...sources, checkpoint, tools: null })
    if (!seed.ok) {
      const message = `the next checkpoint window cannot be built: ${allowanceMessage(seed.issue)}`
      this.host.commit(sessionId, (append) => append({ type: "CHECKPOINT_WINDOW_FAILED", runId: turn.runId, message }))
      throw new TurnFailure(message, "checkpoint_window_failed")
    }
    const nextBaseline = this.researchBaseline(this.conversation.baseline(sessionId, old.position), allResearch, research)
    state.constructed = true
    try {
      this.host.commit(sessionId, (append) => {
        const now = this.host.now()
        if (sources.instructions !== null) this.conversation.putContent(sources.instructions.sha256, sources.instructions.text)
        const configured = turn.model === null ? undefined : this.options.models.find((m) => m.id === turn.model)
        const resolvedTemperature =
          configured === undefined ? turn.temperature : effectiveTemperature(configured, turn.temperature)
        const resolvedEffort =
          configured === undefined ? turn.reasoningEffort : effectiveReasoningEffort(configured, turn.reasoningEffort)
        const window = this.conversation.insertWindow(sessionId, turn.runId, sources.harness, now, {
          model: turn.model,
          temperature: resolvedTemperature,
          reasoningEffort: resolvedEffort,
          title: turn.title,
        })
        for (const component of seed.components) {
          this.conversation.appendItem(
            sessionId,
            window.position,
            {
              runId: turn.runId,
              model: turn.model,
              temperature: resolvedTemperature,
              reasoningEffort: resolvedEffort,
              title: turn.title,
            },
            { kind: "component", component },
          )
        }
        recordMemoryView?.()
        this.store.files.putFiles(research)
        this.conversation.recordBaseline(sessionId, window.position, turn.runId, nextBaseline)
        this.conversation.addWaiting(
          sessionId,
          { kind: "notification", inputId: crypto.randomUUID(), component: continuationComponent(extras), trigger: "continuation" },
          now,
        )
        this.save(state)
        append({ type: "CHECKPOINT_WINDOW_SEEDED", runId: turn.runId, checkpointWindow: window.position, components: seed.components.map(wire) })
      })
    } catch (error) {
      state.constructed = false
      throw error
    }
    publishMemoryView?.()
    this.host.onContextWindowConstructed?.(sessionId, old.position, turn.model)
    recordDuration("ashe_agent.checkpoint_window.size", seedTokens(sources.harness, seed.components), { "ashe_agent.checkpoint_window.cause": "context_management" })
  }

  /** Ends a workflow exactly once, settling its draft only when it did not complete construction. */
  private finish(state: ContextManagementWorkflow, settle: boolean) {
    this.turns.delete(state.id)
    for (const turnId of state.turnIds) this.byTurn.delete(turnId)
    state.controller.abort()
    endSpan(state.span, { "ashe_agent.workflow.constructed": state.constructed })
    if (settle) this.settleDraft(state.sessionId, state.turnIds)
    else this.host.files.removeDraft(state.sessionId)
    this.host.commit(state.sessionId, () => {
      this.conversation.removeWaitingWorkflow(state.sessionId, state.id)
      this.store.saveContextWorkflow({ ...this.recordOf(state), endedAt: this.host.now() })
    })
  }

  /**
   * Records the end of one participating turn. An ordinary successful
   * handoff keeps the workflow; construction or any terminal outcome ends it.
   */
  turnEnded(sessionId: string, runId: string, status: "finished" | "cancelled" | "failed" | "interrupted") {
    const id = this.byTurn.get(runId)
    const state = id === undefined ? undefined : this.turns.get(id)
    if (state === undefined || state.currentTurnId !== runId) return
    if (status !== "finished") {
      this.finish(state, !state.constructed)
      return
    }
    if (state.constructed) this.finish(state, false)
  }

  /**
   * At server start: settles each interrupted workflow's draft unless it
   * completed construction, removes its queued context inputs, and clears
   * every other timelines draft.
   */
  settleAtStart() {
    for (const workflow of this.store.contextWorkflows()) {
      if (workflow.constructed) this.host.files.removeDraft(workflow.sessionId)
      else this.settleDraft(workflow.sessionId, this.store.contextWorkflowTurnIds(workflow.id))
      this.host.commit(workflow.sessionId, () => {
        this.conversation.removeWaitingWorkflow(workflow.sessionId, workflow.id)
        this.store.saveContextWorkflow({ ...workflow, endedAt: this.host.now() })
      })
    }
    for (const session of this.store.sessions()) if (this.host.files.hasDraft(session.id)) this.host.files.removeDraft(session.id)
  }
}
