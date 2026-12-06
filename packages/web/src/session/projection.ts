/**
 * A session's event projection: the conversation items and live state that its
 * events produce, folded one event at a time in sequence order.
 */
import type {
  InputMode,
  MessageSender,
  PermissionAnswer,
  RetainedAttachmentRef,
  SessionEvent,
  SessionEventBody,
  SessionSelection,
  SessionSummary,
} from "@ashe-agent/protocol"

type ToolOutcome = Extract<SessionEventBody, { type: "TOOL_CALL_RESULT" }>["outcome"]
type Body<T extends SessionEventBody["type"]> = Extract<SessionEventBody, { type: T }>

export type TimelineEntry = Body<"TIMELINE_ENTRY">["entry"]
export type DeveloperComponent = Body<"DEVELOPER_MESSAGE">["components"][number]
export type Question = Body<"QUESTIONS_ASKED">["questions"][number]
export type QuestionAnswer = Body<"QUESTIONS_ANSWERED">["answers"][number]

export type EmbeddedImageRef = {
  readonly source: string
  readonly name: string
  readonly content: {
    readonly contentId: string
    readonly representationId: string
    readonly mediaType: string
  }
  readonly referenceId: string
}

export type TextPart = {
  readonly type: "text"
  readonly id: string
  readonly modelCallId: string
  readonly text: string
  readonly embeddedImages?: ReadonlyArray<EmbeddedImageRef>
}

export type ReasoningPart = {
  readonly type: "reasoning"
  readonly id: string
  readonly modelCallId: string
  readonly text: string
}

export type ProgramCall = { readonly tool: string; readonly outcome: ToolOutcome }

export type ToolPart = {
  readonly type: "tool"
  readonly id: string
  readonly modelCallId: string
  readonly name: string
  readonly argsText: string
  /** Whether the server started running the call. */
  readonly started: boolean
  readonly result: { readonly content: string; readonly outcome: ToolOutcome } | null
  readonly programCalls: ReadonlyArray<ProgramCall>
}

export type AgentPart = TextPart | ReasoningPart | ToolPart

export type UserAttachmentRef = {
  readonly attachmentId: string
  readonly contentId: string
  readonly representationId: string
  readonly name: string
  readonly mediaType: string
}

export type UserItem = {
  readonly kind: "user"
  /** The turn's stable identifier, or an input id before its turn starts. */
  readonly id: string
  readonly seq: number
  readonly timestamp?: number
  /** Every UserMessage admitted in this one UserTurn, in order. */
  readonly messages: ReadonlyArray<{
    readonly id: string
    readonly text: string
    readonly mode: InputMode
    readonly sender: MessageSender
    readonly timestamp?: number
    readonly attachmentNames?: ReadonlyArray<string>
    readonly attachments?: ReadonlyArray<UserAttachmentRef>
  }>
  readonly runId: string | null
}

export type RunStatus = "running" | "finished" | "cancelled" | "failed" | "interrupted"

/** The agent's output in one AgentTurn. */
export type AgentTurnItem = {
  readonly kind: "agent"
  readonly id: string
  readonly seq: number
  readonly timestamp?: number
  readonly runId: string
  readonly parts: ReadonlyArray<AgentPart>
  readonly status: RunStatus
  readonly error: string | null
}

export type NoticeItem = { readonly kind: "notice"; readonly id: string; readonly seq: number; readonly text: string }

/** A session error, recorded where it happened among the other items. */
export type ErrorItem = { readonly kind: "error"; readonly id: string; readonly seq: number; readonly code: string; readonly text: string }

/** A timeline entry at the point it was recorded, with the current text of a replaced compaction entry. */
export type EntryItem = {
  readonly kind: "entry"
  readonly id: string
  readonly seq: number
  readonly runId: string
  readonly entry: TimelineEntry
  /** The done entry that resolved this open or problem entry, if one did. */
  readonly resolvedBy: number | null
}

/** A developer message at the point it was delivered. */
export type DeveloperItem = {
  readonly kind: "developer"
  readonly id: string
  readonly seq: number
  readonly runId: string
  readonly components: ReadonlyArray<DeveloperComponent>
}

/** A mark of context work or of what started a turn. */
export type Mark =
  | { readonly mark: "workflow"; readonly workflow: "context_management"; readonly trigger: "threshold" | "limit" }
  | { readonly mark: "clearing"; readonly attempt: number; readonly tokensFreed: number }
  | { readonly mark: "checkpoint_window"; readonly checkpointWindow: number }
  | { readonly mark: "continuation" }
  | { readonly mark: "developer_turn" }
  | { readonly mark: "validation_failed"; readonly attempt: number; readonly violations: ReadonlyArray<string> }

export type MarkItem = { readonly kind: "mark"; readonly id: string; readonly seq: number; readonly runId: string } & Mark

/** A question set the agent asked: open until answered or until its call ends. */
export type QuestionsItem = {
  readonly kind: "questions"
  readonly id: string
  readonly seq: number
  readonly runId: string
  readonly toolCallId: string
  readonly feedback: string | null
  readonly questions: ReadonlyArray<Question>
  readonly answers: ReadonlyArray<QuestionAnswer> | null
  /** Whether the set still takes an answer: no answer yet, and its call and turn still wait. */
  readonly open: boolean
}

export type Item = UserItem | AgentTurnItem | NoticeItem | ErrorItem | EntryItem | DeveloperItem | MarkItem | QuestionsItem

/** A user input waiting for turn admission, from `INPUT_WAITING` until `INPUT_RECEIVED` or `INPUT_WAITING_REMOVED`. */
export type PendingInput = {
  readonly inputId: string
  readonly submissionId?: string
  readonly seq: number
  readonly order?: number
  readonly text: string
  readonly mode: InputMode
  readonly sender: MessageSender
  readonly attachments?: ReadonlyArray<RetainedAttachmentRef>
}

export type PendingPermission = {
  readonly requestId: string
  readonly runId: string
  readonly toolCallId: string
  readonly permission: string
  readonly subjects: ReadonlyArray<string>
  readonly patterns: ReadonlyArray<string>
}

export type SessionProjection = {
  readonly sessionId: string
  /** The number of the last event applied; 0 before any. */
  readonly lastSeq: number
  /** The applied events, kept so a rewind can fold the ones it keeps again. */
  readonly events: ReadonlyArray<SessionEvent>
  readonly sessionDir: string | null
  /** The applied title key (`"untitled"` or a configured title key). */
  readonly title: string
  /** The selected model, which the next turn uses. */
  readonly model: string | null
  /** The selected model temperature, or null to inherit the model default. */
  readonly temperature: number | null
  /** The selected reasoning effort, or null to inherit the title/model default. */
  readonly reasoningEffort: string | null
  /** The selected max checkpoint window size, or null to inherit the model default. */
  readonly maxCheckpointWindowSize: number | null
  readonly forkedFrom: { readonly sessionId: string; readonly runId: string | null } | null
  /** The running turn, or null when the session is idle. */
  readonly runId: string | null
  /** The effective selection of the running AgentTurn, or null while idle. */
  readonly activeSelection: SessionSelection | null
  readonly items: ReadonlyArray<Item>
  readonly pending: ReadonlyArray<PendingInput>
  readonly permissions: ReadonlyArray<PendingPermission>
  /** How many agent segments each turn has, for segment ids. */
  readonly segments: Readonly<Record<string, number>>
  /** Provisional part ids generated by each active model call. */
  readonly streams: Readonly<Record<string, ReadonlyArray<string>>>
  /** Turns whose AgentTurn has settled; those with a user message are fork points. */
  readonly settled: ReadonlyArray<string>
}

export const emptyProjection = (sessionId: string): SessionProjection => ({
  sessionId,
  lastSeq: 0,
  events: [],
  sessionDir: null,
  title: "untitled",
  model: null,
  temperature: null,
  reasoningEffort: null,
  maxCheckpointWindowSize: null,
  forkedFrom: null,
  runId: null,
  activeSelection: null,
  items: [],
  pending: [],
  permissions: [],
  segments: {},
  streams: {},
  settled: [],
})

/** Seeds a projection from a `SessionSummary` before applying tail-replayed events. */
export const seedProjectionFromSummary = (
  base: SessionProjection | undefined,
  session: SessionSummary,
  options: { readonly advanceLastSeq: boolean },
): SessionProjection => {
  const current = base ?? emptyProjection(session.id)
  return {
    ...current,
    sessionDir: current.sessionDir ?? session.sessionDir,
    title: session.selection.title,
    model: session.selection.model.id,
    temperature: session.selection.model.temperature,
    reasoningEffort: session.selection.model.reasoningEffort,
    maxCheckpointWindowSize: session.selection.maxCheckpointWindowSize,
    activeSelection: session.activeSelection ?? current.activeSelection,
    forkedFrom: current.forkedFrom ?? session.forkedFrom ?? null,
    lastSeq: options.advanceLastSeq ? Math.max(current.lastSeq, session.lastSeq) : current.lastSeq,
  }
}

const answerText: Record<PermissionAnswer, string> = { once: "allowed once", always: "always allowed", reject: "rejected" }

const sortPendingInputs = (entries: ReadonlyArray<PendingInput>): ReadonlyArray<PendingInput> =>
  [...entries].sort((a, b) => {
    if (a.mode !== b.mode) return a.mode === "steer" ? -1 : 1
    const orderDiff = (a.order ?? a.seq) - (b.order ?? b.seq)
    return orderDiff !== 0 ? orderDiff : a.seq - b.seq
  })

/**
 * Applies one event; an event at or before `lastSeq` was already applied
 * and changes nothing. A rewind drops the events it removes and, as the
 * server does, the `INPUT_WAITING` events of the inputs whose
 * `INPUT_RECEIVED` it removes, then folds the kept events again.
 */
export const applyEvent = (projection: SessionProjection, event: SessionEvent): SessionProjection => {
  if (event.seq <= projection.lastSeq) return projection
  const body = event.event
  if (body.type === "SESSION_REWOUND") {
    const removed = new Set(
      projection.events.flatMap(({ seq, event }) => (seq >= body.firstRemovedSeq && event.type === "INPUT_RECEIVED" ? [event.inputId] : [])),
    )
    const kept = projection.events.filter(
      (applied) =>
        applied.seq < body.firstRemovedSeq &&
        !(
          (applied.event.type === "INPUT_WAITING" ||
            applied.event.type === "INPUT_WAITING_UPDATED" ||
            applied.event.type === "INPUT_WAITING_REMOVED") &&
          (removed.has(applied.event.inputId) || body.clearedInputIds.includes(applied.event.inputId))
        ),
    )
    const seed: SessionProjection = {
      ...emptyProjection(projection.sessionId),
      sessionDir: projection.sessionDir,
      title: projection.title,
      model: projection.model,
      temperature: projection.temperature,
      reasoningEffort: projection.reasoningEffort,
      maxCheckpointWindowSize: projection.maxCheckpointWindowSize,
      forkedFrom: projection.forkedFrom,
    }
    return { ...kept.reduce(fold, seed), lastSeq: event.seq }
  }
  return fold(projection, event)
}

export const applyEvents = (projection: SessionProjection, events: Iterable<SessionEvent>): SessionProjection => {
  let next = projection
  for (const event of events) next = applyEvent(next, event)
  return next
}

const fold = (projection: SessionProjection, event: SessionEvent): SessionProjection => {
  ;(projection.events as Array<SessionEvent>).push(event)
  return { ...reduce(projection, event), lastSeq: event.seq }
}

const notice = (projection: SessionProjection, seq: number, text: string): SessionProjection => ({
  ...projection,
  items: [...projection.items, { kind: "notice", id: `notice:${seq}`, seq, text }],
})

const append = (projection: SessionProjection, item: Item): SessionProjection => ({ ...projection, items: [...projection.items, item] })

const mark = (projection: SessionProjection, seq: number, runId: string, value: Mark): SessionProjection =>
  append(projection, { kind: "mark", id: `mark:${seq}`, seq, runId, ...value } as MarkItem)

/** Applies `change` to the items that `matches`. */
const withItems = (projection: SessionProjection, matches: (item: Item) => boolean, change: (item: Item) => Item): SessionProjection => ({
  ...projection,
  items: projection.items.map((item) => (matches(item) ? change(item) : item)),
})

/** Closes the question sets of a turn that ended or of a call that has its result. */
const closeQuestions = (projection: SessionProjection, matches: (item: QuestionsItem) => boolean): SessionProjection =>
  withItems(
    projection,
    (item) => item.kind === "questions" && item.open && matches(item),
    (item) => ({ ...item, open: false }),
  )

/** The open agent segment of the running turn, if the last item is one. */
const openSegment = (projection: SessionProjection): AgentTurnItem | null => {
  const last = projection.items.at(-1)
  return last?.kind === "agent" && last.status === "running" && last.runId === projection.runId ? last : null
}

/** Applies `change` to the open segment, opening one for the running turn when needed. */
const withSegment = (
  projection: SessionProjection,
  seq: number,
  timestamp: number,
  change: (segment: AgentTurnItem) => AgentTurnItem,
): SessionProjection => {
  const open = openSegment(projection)
  if (open !== null) return { ...projection, items: [...projection.items.slice(0, -1), change(open)] }
  const runId = projection.runId
  if (runId === null) return projection
  const count = (projection.segments[runId] ?? 0) + 1
  const segment: AgentTurnItem = {
    kind: "agent",
    id: `${runId}:${count}`,
    seq,
    timestamp,
    runId,
    parts: [],
    status: "running",
    error: null,
  }
  return { ...projection, segments: { ...projection.segments, [runId]: count }, items: [...projection.items, change(segment)] }
}

/** Applies `change` to the part `id` in the latest segment holding it. */
const withPart = (
  projection: SessionProjection,
  modelCallId: string,
  id: string,
  change: (part: AgentPart) => AgentPart,
): SessionProjection => {
  for (let index = projection.items.length - 1; index >= 0; index--) {
    const item = projection.items[index]!
    if (item.kind !== "agent") continue
    const at = item.parts.findIndex((part) => part.id === id && part.modelCallId === modelCallId)
    if (at < 0) continue
    const parts = item.parts.with(at, change(item.parts[at]!))
    return { ...projection, items: projection.items.with(index, { ...item, parts }) }
  }
  return projection
}

const trackPart = (projection: SessionProjection, modelCallId: string, partId: string): SessionProjection => {
  const current = projection.streams[modelCallId] ?? []
  return current.includes(partId) ? projection : { ...projection, streams: { ...projection.streams, [modelCallId]: [...current, partId] } }
}

const discardCall = (projection: SessionProjection, modelCallId: string): SessionProjection => {
  const streams = { ...projection.streams }
  delete streams[modelCallId]
  return {
    ...projection,
    streams,
    items: projection.items.map((item) =>
      item.kind === "agent"
        ? { ...item, parts: item.parts.filter((part) => part.modelCallId !== modelCallId) }
        : item,
    ),
  }
}

/** Ends the running turn's segments with `status`. */
const endRun = (projection: SessionProjection, seq: number, runId: string, status: RunStatus, error: string | null): SessionProjection => {
  let items = closeQuestions(projection, (item) => item.runId === runId).items.map((item) =>
    item.kind === "agent" && item.runId === runId && item.status === "running" ? { ...item, status } : item,
  )
  if (error !== null) {
    const last = items.at(-1)
    if (last?.kind === "agent" && last.runId === runId) items = [...items.slice(0, -1), { ...last, error }]
    else {
      const count = (projection.segments[runId] ?? 0) + 1
      items = [...items, { kind: "agent", id: `${runId}:${count}`, seq, runId, parts: [], status, error }]
      return {
        ...projection,
        items,
        runId: projection.runId === runId ? null : projection.runId,
        activeSelection: projection.runId === runId ? null : projection.activeSelection,
        segments: { ...projection.segments, [runId]: count },
      }
    }
  }
  return {
    ...projection,
    items,
    runId: projection.runId === runId ? null : projection.runId,
    activeSelection: projection.runId === runId ? null : projection.activeSelection,
  }
}

const settled = (projection: SessionProjection, runId: string): SessionProjection =>
  projection.settled.includes(runId) ? projection : { ...projection, settled: [...projection.settled, runId] }

/** Defensively discards every still-open model call of a run that settles without its commitment. */
const discardRunCalls = (projection: SessionProjection, runId: string): SessionProjection => {
  const calls = new Set(
    projection.items.flatMap((item) =>
      item.kind === "agent" && item.runId === runId ? item.parts.map((part) => part.modelCallId) : [],
    ),
  )
  let next = projection
  for (const modelCallId of calls) {
    if (next.streams[modelCallId] !== undefined) next = discardCall(next, modelCallId)
  }
  return next
}

const reduce = (projection: SessionProjection, { seq, timestamp, event }: SessionEvent): SessionProjection => {
  switch (event.type) {
    case "SESSION_CREATED": {
      const created: SessionProjection = {
        ...projection,
        sessionDir: event.sessionDir,
        title: event.selection.title,
        model: event.selection.model.id,
        temperature: event.selection.model.temperature,
        reasoningEffort: event.selection.model.reasoningEffort,
        maxCheckpointWindowSize: event.selection.maxCheckpointWindowSize,
        forkedFrom: event.forkedFrom,
      }
      return event.forkedFrom === null ? created : notice(created, seq, `Forked from session ${event.forkedFrom.sessionId}`)
    }
    case "INPUT_WAITING": {
      const { type: _, ...input } = event
      const maxOrder = projection.pending.reduce(
        (max, candidate) => (candidate.order !== undefined ? Math.max(max, candidate.order) : max),
        -1,
      )
      const entry: PendingInput = maxOrder >= 0 ? { ...input, seq, order: maxOrder + 1 } : { ...input, seq }
      const next = sortPendingInputs([...projection.pending.filter((candidate) => candidate.inputId !== input.inputId), entry])
      return { ...projection, pending: next }
    }
    case "INPUT_WAITING_UPDATED": {
      const next = sortPendingInputs(
        projection.pending.map((candidate): PendingInput => {
          if (candidate.inputId !== event.inputId) return candidate
          const { attachments: _prevAttachments, ...base } = candidate
          return {
            ...base,
            text: event.text,
            mode: event.mode,
            ...(event.submissionId === undefined ? {} : { submissionId: event.submissionId }),
            ...(event.attachments === undefined ? {} : { attachments: event.attachments }),
          }
        }),
      )
      return { ...projection, pending: next }
    }
    case "INPUT_WAITING_REMOVED": {
      return { ...projection, pending: projection.pending.filter((candidate) => candidate.inputId !== event.inputId) }
    }
    case "INPUT_WAITING_REORDERED": {
      const indexById = new Map(event.inputIds.map((id, index) => [id, index]))
      let overflow = event.inputIds.length
      const next = sortPendingInputs(
        projection.pending.map((candidate): PendingInput => {
          const idx = indexById.get(candidate.inputId)
          if (idx !== undefined) return { ...candidate, order: idx }
          const fallback = overflow
          overflow += 1
          return { ...candidate, order: fallback }
        }),
      )
      return { ...projection, pending: next }
    }
    case "INPUT_RECEIVED": {
      const pending = projection.pending.find((input) => input.inputId === event.inputId)
      const attachmentNames = pending?.attachments?.map((attachment) => attachment.name)
      const attachments: ReadonlyArray<UserAttachmentRef> | undefined = pending?.attachments?.map((attachment) => ({
        attachmentId: attachment.attachmentId,
        contentId: attachment.contentId,
        representationId: attachment.representationId,
        name: attachment.name,
        mediaType: attachment.mediaType,
      }))
      const user: UserItem = {
        kind: "user",
        id: event.inputId,
        seq,
        timestamp,
        messages: [
          {
            id: event.inputId,
            text: event.text,
            mode: event.mode,
            sender: event.sender,
            timestamp,
            ...(attachmentNames !== undefined && attachmentNames.length > 0 ? { attachmentNames } : {}),
            ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
          },
        ],
        runId: null,
      }
      return { ...projection, items: [...projection.items, user], pending: projection.pending.filter((input) => input.inputId !== event.inputId) }
    }
    case "RUN_STARTED": {
      const ids = new Set(event.userMessageIds)
      const grouped = projection.items.flatMap((item) =>
        item.kind === "user" ? item.messages.filter((message) => ids.has(message.id)) : [],
      )
      const first = projection.items.findIndex((item) =>
        item.kind === "user" && item.messages.some((message) => ids.has(message.id)),
      )
      const items = projection.items.filter(
        (item) => !(item.kind === "user" && item.messages.some((message) => ids.has(message.id))),
      )
      if (first >= 0) {
        const groupedTimestamp = grouped[0]?.timestamp ?? timestamp
        items.splice(first, 0, {
          kind: "user",
          id: event.runId,
          seq,
          timestamp: groupedTimestamp,
          messages: grouped,
          runId: event.runId,
        })
      }
      const started: SessionProjection = {
        ...projection,
        items,
        runId: event.runId,
        title: event.selection.title,
        model: event.selection.model.id,
        temperature: event.selection.model.temperature,
        reasoningEffort: event.selection.model.reasoningEffort,
        maxCheckpointWindowSize: event.selection.maxCheckpointWindowSize,
        activeSelection: event.selection,
        settled: projection.settled.filter((id) => id !== event.runId),
      }
      if (event.cause === "continuation") return mark(started, seq, event.runId, { mark: "continuation" })
      if (event.cause === "notification") return mark(started, seq, event.runId, { mark: "developer_turn" })
      return started
    }
    case "RUN_FINISHED": {
      const finished = event.outcome.type === "success" ? projection : discardRunCalls(projection, event.runId)
      return settled(endRun(finished, seq, event.runId, event.outcome.type === "success" ? "finished" : "cancelled", null), event.runId)
    }
    case "RUN_ERROR":
      return settled(endRun(discardRunCalls(projection, event.runId), seq, event.runId, "failed", event.message), event.runId)
    case "RUN_INTERRUPTED":
      return settled(endRun(discardRunCalls(projection, event.runId), seq, event.runId, "interrupted", null), event.runId)
    case "MODEL_CALL_STARTED":
      return { ...projection, streams: { ...projection.streams, [event.modelCallId]: [] } }
    case "MODEL_CALL_COMMITTED": {
      const streams = { ...projection.streams }
      delete streams[event.modelCallId]
      return { ...projection, streams }
    }
    case "MODEL_CALL_DISCARDED":
      return discardCall(projection, event.modelCallId)
    case "TEXT_MESSAGE_START":
      return trackPart(
        withSegment(projection, seq, timestamp, (segment) => ({
          ...segment,
          parts: [...segment.parts, { type: "text", id: event.messageId, modelCallId: event.modelCallId, text: "" }],
        })),
        event.modelCallId,
        event.messageId,
      )
    case "TEXT_MESSAGE_CONTENT":
    case "REASONING_MESSAGE_CONTENT":
      return withPart(projection, event.modelCallId, event.messageId, (part) =>
        part.type === "tool" ? part : { ...part, text: part.text + event.delta },
      )
    case "REASONING_MESSAGE_START":
      return trackPart(
        withSegment(projection, seq, timestamp, (segment) => ({
          ...segment,
          parts: [...segment.parts, { type: "reasoning", id: event.messageId, modelCallId: event.modelCallId, text: "" }],
        })),
        event.modelCallId,
        event.messageId,
      )
    case "TOOL_CALL_START":
      return trackPart(
        withSegment(projection, seq, timestamp, (segment) => ({
          ...segment,
          parts: [
            ...segment.parts,
            {
              type: "tool",
              id: event.toolCallId,
              modelCallId: event.modelCallId,
              name: event.toolCallName,
              argsText: "",
              started: false,
              result: null,
              programCalls: [],
            },
          ],
        })),
        event.modelCallId,
        event.toolCallId,
      )
    case "TOOL_CALL_ARGS":
      return withPart(projection, event.modelCallId, event.toolCallId, (part) =>
        part.type === "tool" ? { ...part, argsText: part.argsText + event.delta } : part,
      )
    case "TOOL_EXECUTION_STARTED":
      return withPart(projection, event.modelCallId, event.toolCallId, (part) => (part.type === "tool" ? { ...part, started: true } : part))
    case "TOOL_CALL_RESULT":
      return withPart(
        closeQuestions(projection, (item) => item.toolCallId === event.toolCallId),
        event.modelCallId,
        event.toolCallId,
        (part) => (part.type === "tool" ? { ...part, result: { content: event.content, outcome: event.outcome } } : part),
      )
    case "PROGRAM_CALL_FINISHED":
      return withPart(projection, event.modelCallId, event.toolCallId, (part) =>
        part.type === "tool"
          ? { ...part, programCalls: [...part.programCalls, { tool: event.tool, outcome: event.outcome }] }
          : part,
      )
    case "SELECTION_CHANGED":
      return notice(
        {
          ...projection,
          title: event.selection.title,
          model: event.selection.model.id,
          temperature: event.selection.model.temperature,
          reasoningEffort: event.selection.model.reasoningEffort,
          maxCheckpointWindowSize: event.selection.maxCheckpointWindowSize,
        },
        seq,
        `Selection changed to ${event.selection.title}${event.selection.model.id === null ? "" : ` · ${event.selection.model.id}`}`,
      )
    case "SESSION_ERROR":
      return append(projection, { kind: "error", id: `error:${seq}`, seq, code: event.code, text: event.message })
    case "DEVELOPER_MESSAGE":
      return append(projection, { kind: "developer", id: `developer:${seq}`, seq, runId: event.runId, components: event.components })
    case "CHECKPOINT_WINDOW_SEEDED":
      return event.runId === null ? projection : mark(projection, seq, event.runId, { mark: "checkpoint_window", checkpointWindow: event.checkpointWindow })
    case "CHECKPOINT_WINDOW_FAILED":
      return append(projection, { kind: "error", id: `error:${seq}`, seq, code: "checkpoint_window_failed", text: event.message })
    case "TIMELINE_ENTRY": {
      const entry = event.entry
      const resolved = new Set(entry.resolves)
      const marked = withItems(
        projection,
        (item) => item.kind === "entry" && resolved.has(item.entry.number),
        (item) => ({ ...item, resolvedBy: entry.number }),
      )
      return append(marked, { kind: "entry", id: `entry:${entry.number}`, seq, runId: event.runId, entry, resolvedBy: null })
    }
    case "TIMELINE_ENTRY_REPLACED":
      return withItems(
        projection,
        (item) => item.kind === "entry" && item.entry.number === event.number,
        (item) => (item.kind === "entry" ? { ...item, entry: { ...item.entry, fields: { ...item.entry.fields, Text: event.text } } } : item),
      )
    case "WORKFLOW_STARTED":
      return mark(projection, seq, event.runId, { mark: "workflow", workflow: event.workflow, trigger: event.trigger })
    case "TOOL_RESULTS_CLEARED":
      return mark(projection, seq, event.runId, { mark: "clearing", attempt: event.attempt, tokensFreed: event.tokensFreed })
    case "VALIDATION_FAILED":
      return mark(projection, seq, event.runId, { mark: "validation_failed", attempt: event.attempt, violations: event.violations })
    case "QUESTIONS_ASKED":
      return append(projection, {
        kind: "questions",
        id: event.questionSetId,
        seq,
        runId: event.runId,
        toolCallId: event.toolCallId,
        feedback: event.feedback ?? null,
        questions: event.questions,
        answers: null,
        open: true,
      })
    case "QUESTIONS_ANSWERED":
      return withItems(
        projection,
        (item) => item.kind === "questions" && item.id === event.questionSetId,
        (item) => ({ ...item, answers: event.answers, open: false }) as QuestionsItem,
      )
    case "PERMISSION_REQUESTED": {
      const { type: _, ...request } = event
      return { ...projection, permissions: [...projection.permissions, request] }
    }
    case "PERMISSION_RESOLVED": {
      const request = projection.permissions.find((pending) => pending.requestId === event.requestId)
      const remaining = projection.permissions.filter((pending) => pending.requestId !== event.requestId)
      const resolved = { ...projection, permissions: remaining }
      if (request === undefined) return resolved
      const message = event.message === undefined ? "" : `: ${event.message}`
      return notice(resolved, seq, `Permission ${request.permission} ${answerText[event.answer]}${message}`)
    }
    case "PERMISSION_WITHDRAWN":
      return { ...projection, permissions: projection.permissions.filter((pending) => pending.requestId !== event.requestId) }
    case "TEXT_MESSAGE_END":
    case "REASONING_START":
    case "REASONING_MESSAGE_END":
    case "REASONING_END":
    case "TOOL_CALL_END":
    case "SESSION_REWOUND":
    case "ACTION_ASSIGNED":
    case "ACTION_SETTLED":
    case "ACTION_ATTENTION":
    case "OBSERVATION_CHANGED":
    case "SESSION_TITLE_UPDATED":
    case "ARTIFACT_LINKED":
    case "ARTIFACT_UNLINKED":
    case "ARTIFACT_UPDATED":
    case "ARTIFACT_STATE_UPDATED":
    case "SESSION_WINDOW_UPDATED":
      return projection
  }
}
