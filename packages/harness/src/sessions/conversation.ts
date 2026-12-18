import type { Database } from "bun:sqlite"
import { AIMessage, mapChatMessagesToStoredMessages, mapStoredMessagesToChatMessages, type StoredMessage } from "@langchain/core/messages"
import type {
  CheckpointWindowSnapshot,
  CheckpointWindowSnapshotItem,
  CheckpointWindowSnapshotSummary,
  CheckpointWindowSummary,
  ContextMediaProjection,
  InputMode,
  MessageSender,
  OfferedToolDefinition,
  RepresentationRef,
  SelectionPatch,
  SessionItem,
  ToolItem,
} from "@ashe-agent/protocol"
import type { RetainedAttachmentRef, RetainedContent } from "@ashe-agent/protocol"
import { UNTITLED_TITLE } from "@ashe-agent/protocol"
import type { ToolContent, ToolOutcome } from "../agent/window.ts"
import { IntegrityFailure } from "../agent/failure.ts"
import type { Component, SourceName, SourceStates } from "../context/components.ts"
import { resolveWindowAnchor, type CommittedCallSample } from "../context/sizes.ts"
import type { Reaction } from "./communication.ts"

const contentDigest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

export type ItemBody =
  | { readonly kind: "component"; readonly component: Component }
  | {
      readonly kind: "user"
      readonly inputId: string
      readonly submissionId?: string
      readonly text: string
      readonly sender: MessageSender
      readonly attachments?: ReadonlyArray<RetainedAttachmentRef>
    }
  | { readonly kind: "assistant"; readonly message: AIMessage }
  | {
      readonly kind: "result"
      readonly callId: string
      readonly name: string
      readonly content: ToolContent
      readonly outcome: ToolOutcome
      readonly cleared?: boolean
    }

export type Item = ItemBody & {
  readonly entryId: string
  readonly position: number
  readonly runId: string | null
  readonly model: string | null
  readonly temperature: number | null
  readonly reasoningEffort: string | null
  readonly title: string
  readonly contentId: string
  readonly modelCallId: string | null
  readonly authorshipSessionId: string
  readonly ownershipKind: "local" | "inherited"
  readonly sourceSessionId: string | null
  readonly contentFormat: string
  readonly representationId: string
}

export interface CheckpointWindow {
  readonly position: number
  readonly runId: string | null
  readonly harnessInstructions: string
  readonly harnessContentId: string | null
  readonly systemEntryId: string | null
}

export type WaitingEntry =
  | {
      readonly position: number
      readonly kind: "user"
      readonly inputId: string
      readonly submissionId?: string
      readonly text: string
      readonly mode: InputMode
      readonly sender: MessageSender
      readonly attachments?: ReadonlyArray<RetainedAttachmentRef>
      readonly selection?: SelectionPatch
    }
  | {
      readonly position: number
      readonly kind: "notification"
      readonly inputId: string
      readonly component: Component
      readonly trigger: "notification" | "continuation" | "fork" | "context"
      readonly workflowId?: string
      /** The publication cause an automatic notification carries through the recipient turn. */
      readonly reaction?: Reaction
    }

export type NewWaitingEntry =
  | Omit<Extract<WaitingEntry, { kind: "user" }>, "position">
  | Omit<Extract<WaitingEntry, { kind: "notification" }>, "position">

interface EntryRow {
  entry_id: string
  position: number
  owner_turn_id: string | null
  kind: string
  content_sha256: string
  content: Uint8Array
  format: string
  title: string
  model_id: string | null
  model_temperature: number | null
  model_reasoning_effort: string | null
  model_call_id: string | null
  cleared: number
  cleared_ref: string | null
  authorship_session_id: string
  ownership_kind: "local" | "inherited"
  source_session_id: string | null
  source_entry_id: string | null
  provider_call_id: string | null
  tool_name: string | null
  result_ref: string | null
  outcome: ToolOutcome | null
}

interface SemanticRow extends EntryRow {
  created_at: number
  parent_invocation_id: string | null
  arguments_ref: string | null
  arguments: Uint8Array | null
  started_at: number | null
  settled_at: number | null
  result_ref: string | null
  result: Uint8Array | null
}

const entryColumns = `e.entry_id, e.position, e.owner_turn_id, e.kind, e.content_sha256,
  c.data AS content, c.format, e.title, e.model_id, e.model_temperature, e.model_reasoning_effort, e.model_call_id,
  e.authorship_session_id, e.ownership_kind, e.source_session_id, e.source_entry_id,
  (SELECT count(*) FROM context_result_replacements r WHERE r.session_id = e.session_id AND r.entry_id = e.entry_id) AS cleared,
  (SELECT r.replacement_ref FROM context_result_replacements r WHERE r.session_id = e.session_id AND r.entry_id = e.entry_id ORDER BY r.attempt DESC LIMIT 1) AS cleared_ref,
  a.provider_call_id, a.name AS tool_name, a.result_ref, a.outcome`
const entryTables = `session_entries e JOIN contents c ON c.sha256 = e.content_sha256
  LEFT JOIN agent_tools a ON a.session_id = e.session_id AND a.entry_id = e.entry_id`

const JSON_FORMAT = "application/json"
const ASSISTANT_FORMAT = "application/vnd.ashe-agent.assistant+json"
const PROVIDER_REPLAY_FORMAT = "application/vnd.langchain.stored-message+json"

export interface EmbeddedAgentImage {
  readonly source: string
  readonly name: string
  readonly content: RepresentationRef
  readonly referenceId?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

interface AssistantContent {
  readonly messageId: string | null
  readonly text: string
  readonly content?: string | Array<Record<string, unknown>>
  readonly additional_kwargs?: Record<string, unknown>
  readonly response_metadata?: Record<string, unknown>
  readonly embeddedImages?: ReadonlyArray<EmbeddedAgentImage>
}

const textContent = (message: AIMessage): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (typeof part === "object" && part.type === "text" ? [part.text] : [])).join("")

const reasoningText = (message: AIMessage): string =>
  typeof message.content === "string"
    ? ""
    : message.content
        .flatMap((part) =>
          typeof part === "object" && part.type === "reasoning" && typeof part.reasoning === "string" ? [part.reasoning] : [],
        )
        .join("")

const decodeContent = (row: EntryRow): unknown => JSON.parse(Buffer.from(row.content).toString("utf8"))

const itemFromRow = (row: EntryRow, cleared: boolean): Item | null => {
  const base = {
    entryId: row.entry_id,
    position: row.position,
    runId: row.owner_turn_id,
    model: row.model_id,
    temperature: row.model_temperature,
    reasoningEffort: row.model_reasoning_effort,
    title: row.title,
    contentId: row.content_sha256,
    modelCallId: row.model_call_id,
    authorshipSessionId: row.authorship_session_id,
    ownershipKind: row.ownership_kind,
    sourceSessionId: row.source_session_id,
    contentFormat: row.format,
    representationId: row.cleared_ref ?? row.content_sha256,
  }
  if (row.kind === "developer-message") return { ...base, ...(decodeContent(row) as Extract<ItemBody, { kind: "component" }>) }
  if (row.kind === "user-message") return { ...base, ...(decodeContent(row) as Extract<ItemBody, { kind: "user" }>) }
  if (row.kind === "agent-message") {
    if (row.format === PROVIDER_REPLAY_FORMAT) {
      const stored = decodeContent(row) as StoredMessage
      return { ...base, kind: "assistant", message: mapStoredMessagesToChatMessages([stored])[0] as AIMessage }
    }
    const content = decodeContent(row) as AssistantContent
    return {
      ...base,
      kind: "assistant",
      message: new AIMessage({
        content: (content.content ?? content.text) as string,
        ...(content.messageId === null ? {} : { id: content.messageId }),
        ...(content.additional_kwargs === undefined ? {} : { additional_kwargs: content.additional_kwargs }),
        ...(content.response_metadata === undefined ? {} : { response_metadata: content.response_metadata }),
      }),
    }
  }
  if (row.kind === "agent-tool" && row.result_ref !== null) {
    const result = JSON.parse(Buffer.from(row.content).toString("utf8")) as {
      readonly content?: ToolContent
      readonly callId?: string
      readonly name?: string
      readonly outcome?: ToolOutcome
    }
    const legacy = row.format !== JSON_FORMAT
    return {
      ...base,
      kind: "result",
      callId: legacy ? (result.callId ?? row.provider_call_id ?? row.entry_id) : (row.provider_call_id ?? row.entry_id),
      name: legacy ? (result.name ?? row.tool_name ?? "unknown") : (row.tool_name ?? "unknown"),
      content: result.content ?? "",
      outcome: legacy ? (result.outcome ?? row.outcome ?? "failed") : (row.outcome ?? "failed"),
      cleared,
    }
  }
  return null
}

const representation = (
  representationId: string,
  contentId: string,
  mediaType: string,
  digest: string,
  transformation: string | null,
): RepresentationRef => ({ representationId, contentId, mediaType, digest, transformation })

const representationKind = (
  mediaType: string,
  transformation: string | null,
): RetainedContent["representations"][number]["kind"] => {
  if (transformation === "pdf-page-image" || transformation === "pdf-page-image-bounded") return "pdf-page"
  if (transformation === "document-markdown") return "converted-text"
  if (mediaType.startsWith("image/")) return "image"
  if (mediaType === "application/pdf") return "original"
  if (mediaType === "text/plain") return "text"
  return "original"
}

const normalizeSnapshotItem = (raw: Record<string, unknown>): CheckpointWindowSnapshotItem => {
  const kind = raw.kind
  if (kind === "system-message") return { ...raw, kind: "system" } as CheckpointWindowSnapshotItem
  if (kind === "developer-message") return { ...raw, kind: "developer" } as CheckpointWindowSnapshotItem
  if (kind === "user-message") return { ...raw, kind: "user" } as CheckpointWindowSnapshotItem
  if (kind === "agent-thought") return { ...raw, kind: "reasoning" } as CheckpointWindowSnapshotItem
  if (kind === "agent-message") return { ...raw, kind: "assistant" } as CheckpointWindowSnapshotItem
  if (kind === "agent-tool") return { ...raw, kind: "tool" } as CheckpointWindowSnapshotItem
  return raw as CheckpointWindowSnapshotItem
}

const sessionItemFromRow = (row: SemanticRow): SessionItem | null => {
  const base = {
    id: row.entry_id,
    contentId: row.content_sha256,
    position: row.position,
    turnId: row.owner_turn_id,
    authorship: {
      sessionId: row.authorship_session_id,
      title: row.title,
      model: {
        id: row.model_id,
        temperature: row.model_temperature,
        reasoningEffort: row.model_reasoning_effort,
      },
    },
    ownership: row.ownership_kind === "local"
      ? { kind: "local" as const }
      : {
          kind: "inherited" as const,
          sourceSessionId: row.source_session_id ?? row.authorship_session_id,
          sourceEntryId: row.source_entry_id ?? row.entry_id,
        },
    createdAt: row.created_at,
  }
  if (row.kind === "developer-message") {
    const component = (decodeContent(row) as { readonly component?: Component }).component
    if (component === undefined) return null
    return {
      ...base,
      kind: "developer",
      components: [{
        id: row.entry_id,
        type: component.type,
        heading: component.heading,
        text: component.text,
        source: component.name,
      }],
    }
  }
  if (row.kind === "user-message") {
    const content = decodeContent(row) as {
      readonly inputId?: string
      readonly text?: string
      readonly sender?: MessageSender
      readonly attachments?: ReadonlyArray<{
        readonly attachmentId: string
        readonly contentId: string
        readonly representationId: string
        readonly name: string
        readonly mediaType: string
        readonly digest: string
      }>
    }
    return {
      ...base,
      kind: "user",
      ...(content.inputId === undefined ? {} : { inputId: content.inputId }),
      ...(content.sender === undefined ? {} : { sender: content.sender }),
      parts: [
        ...(content.text === undefined || content.text === "" ? [] : [{ kind: "text" as const, text: content.text }]),
        ...(content.attachments ?? []).map((attachment) => ({
          kind: "attachment" as const,
          attachmentId: attachment.attachmentId,
          name: attachment.name,
          content: representation(
            attachment.representationId,
            attachment.contentId,
            attachment.mediaType,
            attachment.digest,
            "attachment-original",
          ),
        })),
      ],
    }
  }
  if (row.kind === "agent-message") {
    const content = decodeContent(row) as AssistantContent
    const textParts = typeof content.content === "string" || content.content === undefined
      ? [{ kind: "text" as const, text: content.content ?? content.text }]
      : content.content.flatMap((part) =>
          part.type === "text" && typeof part.text === "string"
            ? [{ kind: "text" as const, text: part.text }]
            : [],
        )
    const mediaParts = (content.embeddedImages ?? []).map((image) => ({
      kind: "media" as const,
      name: image.name,
      source: image.source,
      ...(image.referenceId === undefined ? {} : { referenceId: image.referenceId }),
      ...(image.metadata === undefined ? {} : { metadata: { ...image.metadata } }),
      content: image.content,
    }))
    return { ...base, kind: "assistant", modelCallId: row.model_call_id, parts: [...textParts, ...mediaParts] }
  }
  if (row.kind === "agent-thought") {
    const content = decodeContent(row) as { readonly text?: string }
    return { ...base, kind: "reasoning", modelCallId: row.model_call_id, text: content.text ?? "" }
  }
  if (row.kind === "agent-tool") {
    const argumentsValue = row.arguments === null
      ? null
      : (JSON.parse(Buffer.from(row.arguments).toString("utf8")) as { readonly arguments?: unknown }).arguments ?? null
    const envelope = row.result === null
      ? null
      : JSON.parse(Buffer.from(row.result).toString("utf8")) as {
          readonly name?: string
          readonly content?: ToolContent
          readonly outcome?: ToolOutcome
        }
    type ToolResultPart = NonNullable<ToolItem["result"]>["content"][number]
    const resultParts: Array<ToolResultPart> = []
    if (typeof envelope?.content === "string") {
      resultParts.push({ id: `${row.entry_id}:result:text`, kind: "text", text: envelope.content })
    } else if (Array.isArray(envelope?.content)) {
      envelope.content.forEach((part, index) => {
        if (part.type === "text") {
          resultParts.push({ id: `${row.entry_id}:result:${index}`, kind: "text", text: part.text })
          return
        }
        const encoded = Buffer.from(part.data, "base64")
        const digest = new Bun.CryptoHasher("sha256").update(encoded).digest("hex")
        resultParts.push({
          id: `${row.entry_id}:result:${index}`,
          kind: "media",
          name: part.type === "pdf" ? part.filename : part.path,
          content: part.representation ?? representation(digest, digest, part.mimeType, digest, null),
        })
      })
    }
    const tool: ToolItem = {
      id: row.entry_id,
      modelCallId: row.model_call_id,
      providerCallId: row.provider_call_id,
      parentInvocationId: row.parent_invocation_id,
      name: row.tool_name ?? envelope?.name ?? "unknown",
      arguments: {
        id: row.arguments_ref ?? `${row.entry_id}:arguments`,
        kind: "structured",
        value: argumentsValue,
      },
      startedAt: row.started_at,
      settledAt: row.settled_at,
      outcome: row.outcome,
      result: row.result_ref === null
        ? null
        : {
            content: resultParts,
            structured: null,
          },
      captures: [],
    }
    return { ...base, kind: "tool", tool }
  }
  if (row.kind === "system-message") {
    return {
      ...base,
      kind: "system",
      content: { id: row.entry_id, kind: "text", text: thisText(row.content) },
    }
  }
  return null
}

const thisText = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8")

export class Conversation {
  constructor(readonly db: Database) {}

  private sessionProfile(sessionId: string): {
    readonly title: string
    readonly modelId: string | null
    readonly temperature: number | null
    readonly reasoningEffort: string | null
  } {
    const row = this.db
      .query<
        { title_key: string; model_id: string | null; model_temperature: number | null; reasoning_effort: string | null },
        [string]
      >(
        `SELECT s.title_key, s.model_id, s.model_temperature, s.reasoning_effort FROM sessions x
          JOIN session_settings s ON s.session_id = x.id AND s.revision = x.current_settings_revision
          WHERE x.id = ?`,
      )
      .get(sessionId)
    return row === null
      ? { title: UNTITLED_TITLE, modelId: null, temperature: null, reasoningEffort: null }
      : {
          title: row.title_key,
          modelId: row.model_id,
          temperature: row.model_temperature,
          reasoningEffort: row.reasoning_effort,
        }
  }

  private putJson(value: unknown, format = JSON_FORMAT): string {
    const text = JSON.stringify(value)
    const sha = new Bun.CryptoHasher("sha256").update(text).digest("hex")
    this.db
      .query("INSERT INTO contents (sha256, data, format) VALUES (?, ?, ?) ON CONFLICT (sha256) DO NOTHING")
      .run(sha, Buffer.from(text, "utf8"), format)
    return sha
  }

  putJsonContent(value: unknown): string {
    return this.putJson(value)
  }

  private nextPosition(sessionId: string): number {
    return (
      (this.db.query<{ p: number | null }, [string]>("SELECT max(position) AS p FROM session_entries WHERE session_id = ?").get(sessionId)?.p ?? 0) + 1
    )
  }

  private appendEntry(
    sessionId: string,
    window: number,
    owner: {
      readonly runId: string
      readonly model: string | null
      readonly temperature?: number | null
      readonly reasoningEffort?: string | null
      readonly title?: string
    } | null,
    kind: "developer-message" | "user-message" | "agent-message" | "agent-thought" | "agent-tool",
    content: unknown,
    options: { readonly format?: string; readonly modelCallId?: string | null; readonly entryId?: string } = {},
  ): { readonly entryId: string; readonly position: number; readonly contentId: string } {
    const profile = this.sessionProfile(sessionId)
    const entryId = options.entryId ?? crypto.randomUUID()
    const position = this.nextPosition(sessionId)
    const contentId = this.putJson(content, options.format)
    this.db
      .query(
        `INSERT INTO session_entries
          (session_id, entry_id, position, owner_turn_id, kind, content_sha256, model_call_id,
           title, model_id, model_temperature, model_reasoning_effort, authorship_session_id, ownership_kind, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', ?)`,
      )
      .run(
        sessionId,
        entryId,
        position,
        owner?.runId ?? null,
        kind,
        contentId,
        options.modelCallId ?? null,
        owner?.title ?? profile.title,
        owner === null ? profile.modelId : owner.model,
        owner?.temperature !== undefined ? owner.temperature : profile.temperature,
        owner?.reasoningEffort !== undefined ? owner.reasoningEffort : profile.reasoningEffort,
        sessionId,
        Date.now(),
      )
    this.db
      .query("INSERT INTO window_entries (session_id, window_position, entry_id) VALUES (?, ?, ?)")
      .run(sessionId, window, entryId)
    return { entryId, position, contentId }
  }

  private rows(query: string, params: ReadonlyArray<string | number>): ReadonlyArray<Item> {
    return this.db
      .query<EntryRow, (string | number)[]>(query)
      .all(...params)
      .flatMap((row) => {
        if (row.kind === "agent-thought") return []
        const item = itemFromRow(row, row.cleared === 1)
        return item === null ? [] : [item]
      })
      .map((item) => {
        if (item.kind !== "assistant" || item.modelCallId === null || item.message.tool_calls?.length) return item
        const calls = this.db
          .query<{ provider_call_id: string | null; name: string; arguments: Uint8Array }, [string, string]>(
            `SELECT a.provider_call_id, a.name, c.data AS arguments FROM agent_tools a
              JOIN session_entries e ON e.session_id = a.session_id AND e.entry_id = a.entry_id
              JOIN contents c ON c.sha256 = a.arguments_ref
              WHERE a.session_id = ? AND a.model_call_id = ? ORDER BY e.position`,
          )
          .all(String(params[0]), item.modelCallId)
          .flatMap((call) =>
            call.provider_call_id === null
              ? []
              : [
                  {
                    id: call.provider_call_id,
                    name: call.name,
                    args: JSON.parse(Buffer.from(call.arguments).toString("utf8")).arguments as Record<string, unknown>,
                  },
                ],
          )
        if (calls.length === 0) return item
        return {
          ...item,
          message: new AIMessage({
            content: item.message.content,
            ...(item.message.id === undefined ? {} : { id: item.message.id }),
            additional_kwargs: item.message.additional_kwargs,
            response_metadata: item.message.response_metadata,
            tool_calls: calls,
          }),
        }
      })
  }

  currentWindow(sessionId: string): CheckpointWindow | null {
    const row = this.db
      .query<{ position: number; run_id: string | null; harness_instructions: string; harness_content_sha256: string | null }, [string]>(
        `SELECT position, run_id, harness_instructions, harness_content_sha256 FROM checkpoint_windows
          WHERE session_id = ? ORDER BY position DESC LIMIT 1`,
      )
      .get(sessionId)
    if (row === null) return null
    const harness = row.harness_content_sha256 === null ? null : this.content(row.harness_content_sha256)
    const systemEntryId =
      this.db
        .query<{ entry_id: string }, [string, number]>(
          `SELECT e.entry_id FROM session_entries e
            JOIN window_entries w ON w.session_id = e.session_id AND w.entry_id = e.entry_id
            WHERE e.session_id = ? AND w.window_position = ? AND e.kind = 'system-message'
            ORDER BY e.position LIMIT 1`,
        )
        .get(sessionId, row.position)?.entry_id ?? null
    return {
      position: row.position,
      runId: row.run_id,
      harnessInstructions: harness ?? row.harness_instructions,
      harnessContentId: row.harness_content_sha256,
      systemEntryId,
    }
  }

  insertWindow(
    sessionId: string,
    runId: string | null,
    harnessInstructions: string,
    createdAt: number,
    owner: {
      readonly model: string | null
      readonly temperature?: number | null
      readonly reasoningEffort?: string | null
      readonly title?: string
    } | null = null,
  ): CheckpointWindow {
    const position =
      (this.db.query<{ p: number | null }, [string]>("SELECT max(position) AS p FROM checkpoint_windows WHERE session_id = ?").get(sessionId)?.p ?? 0) + 1
    const contentId = new Bun.CryptoHasher("sha256").update(harnessInstructions).digest("hex")
    this.putContent(contentId, harnessInstructions)
    this.db
      .query(
        `INSERT INTO checkpoint_windows
          (session_id, position, run_id, harness_instructions, harness_content_sha256, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, position, runId, harnessInstructions, contentId, createdAt)
    const profile = this.sessionProfile(sessionId)
    const entryId = crypto.randomUUID()
    const entryPosition = this.nextPosition(sessionId)
    this.db
      .query(
        `INSERT INTO session_entries
          (session_id, entry_id, position, owner_turn_id, kind, content_sha256, model_call_id,
           title, model_id, model_temperature, model_reasoning_effort, authorship_session_id, ownership_kind, created_at)
          VALUES (?, ?, ?, ?, 'system-message', ?, NULL, ?, ?, ?, ?, ?, 'local', ?)`,
      )
      .run(
        sessionId,
        entryId,
        entryPosition,
        runId,
        contentId,
        owner?.title ?? profile.title,
        owner === null ? profile.modelId : owner.model,
        owner?.temperature !== undefined ? owner.temperature : profile.temperature,
        owner?.reasoningEffort !== undefined ? owner.reasoningEffort : profile.reasoningEffort,
        sessionId,
        createdAt,
      )
    this.db
      .query("INSERT INTO window_entries (session_id, window_position, entry_id) VALUES (?, ?, ?)")
      .run(sessionId, position, entryId)
    return { position, runId, harnessInstructions, harnessContentId: contentId, systemEntryId: entryId }
  }

  /** Maps producing `model_call_id` to its `agent-thought` entry id within a window. */
  windowThoughtEntries(sessionId: string, window: number): ReadonlyMap<string, string> {
    const rows = this.db
      .query<{ model_call_id: string; entry_id: string }, [string, number]>(
        `SELECT e.model_call_id, e.entry_id FROM session_entries e
          JOIN window_entries w ON w.session_id = e.session_id AND w.entry_id = e.entry_id
          WHERE e.session_id = ? AND w.window_position = ? AND e.kind = 'agent-thought' AND e.model_call_id IS NOT NULL
          ORDER BY e.position`,
      )
      .all(sessionId, window)
    return new Map(rows.map((row) => [row.model_call_id, row.entry_id]))
  }

  items(sessionId: string, window: number): ReadonlyArray<Item> {
    return this.rows(
      `SELECT ${entryColumns} FROM ${entryTables}
        JOIN window_entries w ON w.session_id = e.session_id AND w.entry_id = e.entry_id
        WHERE e.session_id = ? AND w.window_position = ? ORDER BY e.position`,
      [sessionId, window],
    )
  }

  turnItems(sessionId: string, runId: string): ReadonlyArray<Item> {
    return this.rows(`SELECT ${entryColumns} FROM ${entryTables} WHERE e.session_id = ? AND e.owner_turn_id = ? ORDER BY e.position`, [
      sessionId,
      runId,
    ])
  }

  itemsFrom(sessionId: string, from: number): ReadonlyArray<Item> {
    return this.rows(`SELECT ${entryColumns} FROM ${entryTables} WHERE e.session_id = ? AND e.position >= ? ORDER BY e.position`, [
      sessionId,
      from,
    ])
  }

  lastItemPosition(sessionId: string): number {
    return this.db.query<{ p: number | null }, [string]>("SELECT max(position) AS p FROM session_entries WHERE session_id = ?").get(sessionId)?.p ?? 0
  }

  beginModelCall(
    sessionId: string,
    runId: string,
    call: {
      readonly modelCallId: string
      readonly snapshotId: string
      readonly ordinal: number
      readonly windowPosition: number
      readonly request: unknown
      readonly offeredTools: unknown
    },
    startedAt: number,
  ) {
    if (typeof call.request === "object" && call.request !== null && "instructions" in call.request && typeof call.request.instructions === "string") {
      const digest = new Bun.CryptoHasher("sha256").update(call.request.instructions).digest("hex")
      this.putContent(digest, call.request.instructions)
    }
    const manifestRef = this.putJson(call.request)
    const toolsRef = this.putJson(call.offeredTools)
    this.db
      .query(
        `INSERT INTO model_calls
          (session_id, model_call_id, turn_id, ordinal, window_position, input_manifest_ref,
           offered_tools_ref, started_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, call.modelCallId, runId, call.ordinal, call.windowPosition, manifestRef, toolsRef, startedAt)
    this.db
      .query(
        `INSERT INTO request_manifests (session_id, manifest_id, model_call_id, body_ref, created_at)
          VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sessionId, call.snapshotId, call.modelCallId, manifestRef, startedAt)
    const rendered = new Set<string>()
    const request = call.request as {
      readonly providerInput?: { readonly contentId?: string }
      readonly contributions?: ReadonlyArray<{ readonly rendered?: { readonly contentId?: string } }>
      readonly items?: ReadonlyArray<CheckpointWindowSnapshotItem>
    }
    if (request.providerInput?.contentId !== undefined) rendered.add(request.providerInput.contentId)
    for (const contribution of request.contributions ?? []) {
      if (contribution.rendered?.contentId !== undefined) rendered.add(contribution.rendered.contentId)
    }
    for (const rawItem of request.items ?? []) {
      const item = normalizeSnapshotItem(rawItem as unknown as Record<string, unknown>)
      if (item.kind === "system") rendered.add(item.contentId)
      else if (item.kind === "user") {
        for (const attachment of item.attachments) {
          if (attachment.kind === "representation") rendered.add(attachment.content.contentId)
        }
      } else if (item.kind === "tool") {
        for (const media of item.resultMedia) {
          if (media.kind === "representation") rendered.add(media.content.contentId)
        }
      }
    }
    const retain = this.db.query(
      `INSERT OR IGNORE INTO request_manifest_rendered (session_id, manifest_id, content_ref)
        SELECT ?, ?, sha256 FROM contents WHERE sha256 = ?`,
    )
    for (const contentRef of rendered) retain.run(sessionId, call.snapshotId, contentRef)
  }

  /** The next ordinal for a model call of `runId`, including calls copied by an agent fork. */
  nextTurnModelCallOrdinal(sessionId: string, runId: string): number {
    return (
      this.db
        .query<{ ordinal: number | null }, [string, string]>(
          "SELECT max(ordinal) AS ordinal FROM model_calls WHERE session_id = ? AND turn_id = ?",
        )
        .get(sessionId, runId)?.ordinal ?? 0
    ) + 1
  }

  nextModelCallOrdinal(sessionId: string, windowPosition: number): number {
    return (
      this.db
        .query<{ ordinal: number | null }, [string, number]>(
          "SELECT max(ordinal) AS ordinal FROM model_calls WHERE session_id = ? AND window_position = ?",
        )
        .get(sessionId, windowPosition)?.ordinal ?? -1
    ) + 1
  }

  /**
   * The canonical retained-history revision: turn and entry identities with
   * their positions plus every successful request boundary. Provisional
   * stream chunks do not change it.
   */
  historyRevision(sessionId: string): string {
    const turns = this.db
      .query<{ run_id: string; position: number; status: string; user_message_ids: string }, [string]>(
        "SELECT run_id, position, status, user_message_ids FROM turns WHERE session_id = ? ORDER BY position",
      )
      .all(sessionId)
    const entries = this.db
      .query<{ entry_id: string; position: number }, [string]>(
        "SELECT entry_id, position FROM session_entries WHERE session_id = ? ORDER BY position",
      )
      .all(sessionId)
    const boundaries = this.db
      .query<{ manifest_id: string }, [string]>(
        "SELECT manifest_id FROM request_manifests WHERE session_id = ? ORDER BY manifest_id",
      )
      .all(sessionId)
    return contentDigest(JSON.stringify({ turns, entries, boundaries }))
  }

  commitModelCall(sessionId: string, modelCallId: string, message: AIMessage, endedAt: number) {
    const replay = JSON.stringify(mapChatMessagesToStoredMessages([message])[0])
    const replayRef = contentDigest(replay)
    this.putContent(replayRef, replay, PROVIDER_REPLAY_FORMAT)
    const usage = (message as unknown as {
      readonly usage_metadata?: {
        readonly input_tokens?: number
        readonly output_tokens?: number
        readonly total_tokens?: number
        readonly input_token_details?: { readonly cache_read?: number }
        readonly output_token_details?: { readonly reasoning?: number }
      }
    }).usage_metadata
    this.db
      .query(
        `UPDATE model_calls SET ended_at = ?, outcome = 'success', provider_replay_ref = ?,
           provider_input_tokens = ?, provider_output_tokens = ?, provider_total_tokens = ?,
           provider_reasoning_tokens = ?, provider_cached_tokens = ?
          WHERE session_id = ? AND model_call_id = ?`,
      )
      .run(
        endedAt,
        replayRef,
        usage?.input_tokens ?? null,
        usage?.output_tokens ?? null,
        usage?.total_tokens ?? null,
        usage?.output_token_details?.reasoning ?? null,
        usage?.input_token_details?.cache_read ?? null,
        sessionId,
        modelCallId,
      )
  }

  endModelCall(
    sessionId: string,
    modelCallId: string,
    outcome: "failed" | "cancelled" | "interrupted",
    endedAt: number,
    usage?: {
      readonly input_tokens?: number
      readonly output_tokens?: number
      readonly total_tokens?: number
      readonly input_token_details?: { readonly cache_read?: number }
      readonly output_token_details?: { readonly reasoning?: number }
    },
  ) {
    this.db
      .query(
        `UPDATE model_calls SET ended_at = ?, outcome = ?,
           provider_input_tokens = coalesce(?, provider_input_tokens),
           provider_output_tokens = coalesce(?, provider_output_tokens),
           provider_total_tokens = coalesce(?, provider_total_tokens),
           provider_reasoning_tokens = coalesce(?, provider_reasoning_tokens),
           provider_cached_tokens = coalesce(?, provider_cached_tokens)
          WHERE session_id = ? AND model_call_id = ?`,
      )
      .run(
        endedAt,
        outcome,
        usage?.input_tokens ?? null,
        usage?.output_tokens ?? null,
        usage?.total_tokens ?? null,
        usage?.output_token_details?.reasoning ?? null,
        usage?.input_token_details?.cache_read ?? null,
        sessionId,
        modelCallId,
      )
  }

  successfulManifests(sessionId: string): ReadonlyArray<{ readonly modelCallId: string; readonly manifest: unknown }> {
    return this.db
      .query<{ model_call_id: string; body: Uint8Array }, [string]>(
        `SELECT m.model_call_id, c.data AS body FROM model_calls m
          JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
          JOIN contents c ON c.sha256 = r.body_ref
          WHERE m.session_id = ? AND m.outcome = 'success'
          ORDER BY m.started_at, m.rowid`,
      )
      .all(sessionId)
      .map((row) => ({ modelCallId: row.model_call_id, manifest: JSON.parse(Buffer.from(row.body).toString("utf8")) }))
  }

  latestSuccessfulManifest(sessionId: string): { readonly modelCallId: string; readonly manifest: unknown } | null {
    return this.successfulManifests(sessionId).at(-1) ?? null
  }

  /** The latest successful checkpoint window snapshot's identity. */
  latestSnapshotId(sessionId: string): string | null {
    return (
      this.db
        .query<{ manifest_id: string }, [string]>(
          `SELECT r.manifest_id FROM model_calls m
            JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
            WHERE m.session_id = ? AND m.outcome = 'success'
            ORDER BY m.started_at DESC, m.rowid DESC LIMIT 1`,
        )
        .get(sessionId)?.manifest_id ?? null
    )
  }

  private hydrateSessionItems(
    sessionId: string,
    rows: ReadonlyArray<SemanticRow>,
    capturesOverride?: ReadonlyArray<{
      readonly contentId: string
      readonly name: string
      readonly mediaType: string
      readonly byteLength: number
      readonly captureLossBytes: number
    }>,
  ): ReadonlyArray<SessionItem> {
    return rows.flatMap((row): Array<SessionItem> => {
      const item = sessionItemFromRow(row)
      if (item === null) return []
      if (item.kind !== "tool") return [item]
      if (capturesOverride !== undefined) return [{ ...item, tool: { ...item.tool, captures: capturesOverride } }]
      if (item.tool.outcome === null) return [item]
      return [{ ...item, tool: { ...item.tool, captures: this.captureReferences(sessionId, item.id) } }]
    })
  }

  /** Canonical items in retained order; omits system and developer items unless `includeContext` is true. */
  sessionItems(sessionId: string, options: { readonly includeContext?: boolean } = {}): ReadonlyArray<SessionItem> {
    const filter = options.includeContext ? "" : " AND e.kind NOT IN ('system-message', 'developer-message')"
    const rows = this.db
      .query<SemanticRow, [string]>(
        `SELECT e.entry_id, e.position, e.owner_turn_id, e.kind, e.content_sha256,
           c.data AS content, c.format, e.title, e.model_id, e.model_temperature, e.model_reasoning_effort, e.model_call_id,
           e.authorship_session_id, e.ownership_kind, e.source_session_id, e.source_entry_id,
           e.created_at, 0 AS cleared, NULL AS cleared_ref,
           a.provider_call_id, a.parent_invocation_id, a.name AS tool_name, a.arguments_ref,
           a.started_at, a.settled_at, a.outcome, a.result_ref, ac.data AS arguments, rc.data AS result
         FROM session_entries e
         JOIN contents c ON c.sha256 = e.content_sha256
         LEFT JOIN agent_tools a ON a.session_id = e.session_id AND a.entry_id = e.entry_id
         LEFT JOIN contents ac ON ac.sha256 = a.arguments_ref
         LEFT JOIN contents rc ON rc.sha256 = a.result_ref
         WHERE e.session_id = ?${filter} ORDER BY e.position`,
      )
      .all(sessionId)
    return this.hydrateSessionItems(sessionId, rows)
  }

  /** One bounded SQL page of canonical items in ascending position order. */
  sessionItemsPage(
    sessionId: string,
    options: {
      readonly direction: "forward" | "backward"
      readonly cursorPosition: number | null
      readonly limit: number
      readonly includeContext?: boolean
    },
  ): {
    readonly items: ReadonlyArray<SessionItem>
    readonly hasMore: boolean
  } {
    const filter = options.includeContext ? "" : " AND e.kind NOT IN ('system-message', 'developer-message')"
    const select = `SELECT e.entry_id, e.position, e.owner_turn_id, e.kind, e.content_sha256,
           c.data AS content, c.format, e.title, e.model_id, e.model_temperature, e.model_reasoning_effort, e.model_call_id,
           e.authorship_session_id, e.ownership_kind, e.source_session_id, e.source_entry_id,
           e.created_at, 0 AS cleared, NULL AS cleared_ref,
           a.provider_call_id, a.parent_invocation_id, a.name AS tool_name, a.arguments_ref,
           a.started_at, a.settled_at, a.outcome, a.result_ref, ac.data AS arguments, rc.data AS result
         FROM session_entries e
         JOIN contents c ON c.sha256 = e.content_sha256
         LEFT JOIN agent_tools a ON a.session_id = e.session_id AND a.entry_id = e.entry_id
         LEFT JOIN contents ac ON ac.sha256 = a.arguments_ref
         LEFT JOIN contents rc ON rc.sha256 = a.result_ref`
    const fetchLimit = options.limit + 1
    let rows: Array<SemanticRow>
    if (options.direction === "forward") {
      const after = options.cursorPosition ?? 0
      rows = this.db
        .query<SemanticRow, [string, number, number]>(
          `${select} WHERE e.session_id = ?${filter} AND e.position > ? ORDER BY e.position ASC LIMIT ?`,
        )
        .all(sessionId, after, fetchLimit)
    } else if (options.cursorPosition === null) {
      rows = this.db
        .query<SemanticRow, [string, number]>(
          `${select} WHERE e.session_id = ?${filter} ORDER BY e.position DESC LIMIT ?`,
        )
        .all(sessionId, fetchLimit)
    } else {
      rows = this.db
        .query<SemanticRow, [string, number, number]>(
          `${select} WHERE e.session_id = ?${filter} AND e.position < ? ORDER BY e.position DESC LIMIT ?`,
        )
        .all(sessionId, options.cursorPosition, fetchLimit)
    }
    const hasMore = rows.length > options.limit
    const pageRows = options.direction === "backward" ? rows.slice(0, options.limit).reverse() : rows.slice(0, options.limit)
    return { items: this.hydrateSessionItems(sessionId, pageRows), hasMore }
  }

  /** One canonical item by identity, or null when this session does not own it. */
  sessionItem(
    sessionId: string,
    itemId: string,
    options?: {
      readonly captures?: ReadonlyArray<{
        readonly contentId: string
        readonly name: string
        readonly mediaType: string
        readonly byteLength: number
        readonly captureLossBytes: number
      }>
    },
  ): SessionItem | null {
    const row = this.db
      .query<SemanticRow, [string, string]>(
        `SELECT e.entry_id, e.position, e.owner_turn_id, e.kind, e.content_sha256,
           c.data AS content, c.format, e.title, e.model_id, e.model_temperature, e.model_reasoning_effort, e.model_call_id,
           e.authorship_session_id, e.ownership_kind, e.source_session_id, e.source_entry_id,
           e.created_at, 0 AS cleared, NULL AS cleared_ref,
           a.provider_call_id, a.parent_invocation_id, a.name AS tool_name, a.arguments_ref,
           a.started_at, a.settled_at, a.outcome, a.result_ref, ac.data AS arguments, rc.data AS result
         FROM session_entries e
         JOIN contents c ON c.sha256 = e.content_sha256
         LEFT JOIN agent_tools a ON a.session_id = e.session_id AND a.entry_id = e.entry_id
         LEFT JOIN contents ac ON ac.sha256 = a.arguments_ref
         LEFT JOIN contents rc ON rc.sha256 = a.result_ref
         WHERE e.session_id = ? AND e.entry_id = ? LIMIT 1`,
      )
      .get(sessionId, itemId)
    if (row === null) return null
    return this.hydrateSessionItems(sessionId, [row], options?.captures)[0] ?? null
  }

  private parseSnapshotRow(row: {
    readonly manifest_id: string
    readonly model_call_id: string
    readonly turn_id: string
    readonly window_position: number
    readonly committed_at: number
    readonly body: Uint8Array
  }): CheckpointWindowSnapshot | null {
    const request = JSON.parse(Buffer.from(row.body).toString("utf8")) as {
      readonly measurement?: CheckpointWindowSnapshot["measurement"]
      readonly tools?: ReadonlyArray<OfferedToolDefinition>
      readonly items?: ReadonlyArray<Record<string, unknown>>
    }
    if (request.measurement === undefined || request.items === undefined) return null
    return {
      id: row.manifest_id,
      modelCallId: row.model_call_id,
      turnId: row.turn_id,
      checkpointWindowPosition: row.window_position,
      committedAt: row.committed_at,
      tools: [...(request.tools ?? [])],
      items: request.items.map(normalizeSnapshotItem),
      measurement: request.measurement,
    }
  }

  /** Lists all checkpoint windows of a session with snapshot counts and latest snapshot ids. */
  checkpointWindowsList(sessionId: string): ReadonlyArray<CheckpointWindowSummary> {
    const windows = this.db
      .query<{ position: number; created_at: number }, [string]>(
        `SELECT position, created_at FROM checkpoint_windows
          WHERE session_id = ? ORDER BY position ASC`,
      )
      .all(sessionId)
    return windows.map((win) => {
      const counts = this.db
        .query<{ n: number }, [string, number]>(
          `SELECT count(*) AS n FROM model_calls m
            JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
            WHERE m.session_id = ? AND m.window_position = ? AND m.outcome = 'success'`,
        )
        .get(sessionId, win.position)
      const latest = this.db
        .query<{ manifest_id: string; committed_at: number }, [string, number]>(
          `SELECT r.manifest_id, coalesce(m.ended_at, m.started_at, r.created_at) AS committed_at
            FROM model_calls m
            JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
            WHERE m.session_id = ? AND m.window_position = ? AND m.outcome = 'success'
            ORDER BY m.started_at DESC, m.rowid DESC LIMIT 1`,
        )
        .get(sessionId, win.position)
      return {
        position: win.position,
        snapshotCount: counts?.n ?? 0,
        latestSnapshotId: latest?.manifest_id ?? null,
        createdAt: win.created_at,
        latestCommittedAt: latest?.committed_at ?? null,
      }
    })
  }

  /**
   * Latest trusted committed model call anchor in `checkpointWindowPosition`
   * for spike-resistant, calibrated checkpoint window size calculation.
   */
  latestCommittedCallAnchor(
    sessionId: string,
    checkpointWindowPosition: number,
  ): {
    readonly modelCallId: string
    readonly modelId: string | null
    readonly providerInputTokens: number
    readonly providerOutputTokens: number
    readonly maxEntryPosition: number
    readonly clearedCount: number
    readonly calibrationRatio: number
  } | null {
    const rows = this.db
      .query<{
        model_call_id: string
        model_id: string | null
        provider_input_tokens: number
        provider_output_tokens: number
        body: Uint8Array
      }, [string, number]>(
        `SELECT m.model_call_id, s.model_id, m.provider_input_tokens, m.provider_output_tokens, c.data AS body
          FROM model_calls m
          JOIN turns t ON t.session_id = m.session_id AND t.run_id = m.turn_id
          JOIN session_settings s ON s.session_id = t.session_id AND s.revision = t.settings_revision
          JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
          JOIN contents c ON c.sha256 = r.body_ref
          WHERE m.session_id = ? AND m.window_position = ? AND m.outcome = 'success'
            AND m.provider_input_tokens IS NOT NULL AND m.provider_output_tokens IS NOT NULL
          ORDER BY m.started_at ASC, m.rowid ASC`,
      )
      .all(sessionId, checkpointWindowPosition)
    if (rows.length === 0) return null
    const parsedById = new Map<
      string,
      { readonly items?: ReadonlyArray<CheckpointWindowSnapshotItem>; readonly clearedCount: number }
    >()
    const samples: Array<CommittedCallSample> = []
    for (const row of rows) {
      const request = JSON.parse(Buffer.from(row.body).toString("utf8")) as {
        readonly items?: ReadonlyArray<Record<string, unknown>>
        readonly measurement?: {
          readonly knownSubtotal?: number
          readonly unavailable?: ReadonlyArray<unknown>
        }
      }
      if (request.measurement === undefined || request.items === undefined) continue
      const normalizedItems = request.items.map(normalizeSnapshotItem)
      let clearedCount = 0
      for (const item of normalizedItems) {
        if (item.kind === "tool" && item.resultCleared) clearedCount += 1
      }
      parsedById.set(row.model_call_id, {
        items: normalizedItems,
        clearedCount,
      })
      samples.push({
        modelCallId: row.model_call_id,
        modelId: row.model_id,
        providerInputTokens: row.provider_input_tokens,
        providerOutputTokens: row.provider_output_tokens,
        estimatedInputTokens:
          typeof request.measurement?.knownSubtotal === "number" ? request.measurement.knownSubtotal : 0,
        hasUnavailableCoverage:
          Array.isArray(request.measurement?.unavailable) && request.measurement.unavailable.length > 0,
        clearedCount,
      })
    }
    const resolved = resolveWindowAnchor(samples)
    if (resolved === null) return null
    const { sample, calibrationRatio } = resolved
    const parsed = parsedById.get(sample.modelCallId)
    const entryIds = new Set<string>()
    for (const item of parsed?.items ?? []) {
      if (item.kind === "tool") {
        entryIds.add(item.sourceEntryId)
      } else if (item.kind === "developer") {
        for (const id of item.sourceEntryIds) entryIds.add(id)
      } else if (item.sourceEntryId !== null) {
        entryIds.add(item.sourceEntryId)
      }
    }
    const outputMax =
      this.db
        .query<{ p: number | null }, [string, string]>(
          `SELECT max(position) AS p FROM session_entries
            WHERE session_id = ? AND model_call_id = ? AND kind IN ('agent-message', 'agent-thought')`,
        )
        .get(sessionId, sample.modelCallId)?.p ?? 0
    let inputMax = 0
    if (entryIds.size > 0) {
      inputMax =
        this.db
          .query<{ p: number | null }, [string, string]>(
            `SELECT max(position) AS p FROM session_entries
              WHERE session_id = ? AND entry_id IN (SELECT value FROM json_each(?))`,
          )
          .get(sessionId, JSON.stringify([...entryIds]))?.p ?? 0
    }
    return {
      modelCallId: sample.modelCallId,
      modelId: sample.modelId,
      providerInputTokens: sample.providerInputTokens,
      providerOutputTokens: sample.providerOutputTokens,
      maxEntryPosition: Math.max(outputMax, inputMax),
      clearedCount: sample.clearedCount,
      calibrationRatio,
    }
  }

  /** One successful checkpoint window snapshot by identity, or null when this session does not own it. */
  checkpointWindowSnapshot(sessionId: string, snapshotId: string): CheckpointWindowSnapshot | null {
    const row = this.db
      .query<{
        manifest_id: string
        model_call_id: string
        turn_id: string
        window_position: number
        committed_at: number
        body: Uint8Array
      }, [string, string]>(
        `SELECT r.manifest_id, m.model_call_id, m.turn_id, m.window_position,
           coalesce(m.ended_at, m.started_at, r.created_at) AS committed_at, c.data AS body
         FROM model_calls m
         JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
         JOIN contents c ON c.sha256 = r.body_ref
         WHERE m.session_id = ? AND m.outcome = 'success' AND r.manifest_id = ?
         LIMIT 1`,
      )
      .get(sessionId, snapshotId)
    return row === null ? null : this.parseSnapshotRow(row)
  }

  /** One successful checkpoint window snapshot by generating model call identity, or null when this session does not own it. */
  checkpointWindowSnapshotForCall(sessionId: string, modelCallId: string): CheckpointWindowSnapshot | null {
    const row = this.db
      .query<{
        manifest_id: string
        model_call_id: string
        turn_id: string
        window_position: number
        committed_at: number
        body: Uint8Array
      }, [string, string]>(
        `SELECT r.manifest_id, m.model_call_id, m.turn_id, m.window_position,
           coalesce(m.ended_at, m.started_at, r.created_at) AS committed_at, c.data AS body
         FROM model_calls m
         JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
         JOIN contents c ON c.sha256 = r.body_ref
         WHERE m.session_id = ? AND m.outcome = 'success' AND m.model_call_id = ?
         LIMIT 1`,
      )
      .get(sessionId, modelCallId)
    return row === null ? null : this.parseSnapshotRow(row)
  }

  /** One bounded SQL page of successful checkpoint window snapshot summaries in ascending order. */
  checkpointWindowSnapshotsPage(
    sessionId: string,
    options: {
      readonly checkpointWindowPosition?: number | undefined
      readonly direction: "forward" | "backward"
      readonly cursorOffset: number | null
      readonly limit: number
    },
  ): {
    readonly items: ReadonlyArray<CheckpointWindowSnapshotSummary>
    readonly nextOffset: number | null
  } {
    type SnapshotSummaryRow = {
      manifest_id: string
      model_call_id: string
      turn_id: string
      window_position: number
      committed_at: number
      body_ref: string
      byte_length: number
      body: Uint8Array
    }
    const hasWindow = options.checkpointWindowPosition !== undefined
    const whereClause = hasWindow
      ? "WHERE m.session_id = ? AND m.outcome = 'success' AND m.window_position = ?"
      : "WHERE m.session_id = ? AND m.outcome = 'success'"
    const filterParams: ReadonlyArray<string | number> = hasWindow
      ? [sessionId, options.checkpointWindowPosition!]
      : [sessionId]
    const baseQuery = `SELECT r.manifest_id, m.model_call_id, m.turn_id, m.window_position,
           coalesce(m.ended_at, m.started_at, r.created_at) AS committed_at,
           r.body_ref, length(c.data) AS byte_length, c.data AS body
         FROM model_calls m
         JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
         JOIN contents c ON c.sha256 = r.body_ref
         ${whereClause}`

    let startOffset: number
    let fetchLimit: number
    let nextOffset: number | null = null

    if (options.direction === "forward") {
      startOffset = options.cursorOffset ?? 0
      fetchLimit = options.limit + 1
    } else {
      const total =
        this.db
          .query<{ n: number }, Array<string | number>>(
            `SELECT count(*) AS n FROM model_calls m
               JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
               ${whereClause}`,
          )
          .get(...filterParams)?.n ?? 0
      const endOffset = options.cursorOffset === null ? total : Math.min(total, options.cursorOffset)
      startOffset = Math.max(0, endOffset - options.limit)
      fetchLimit = Math.max(0, endOffset - startOffset)
      nextOffset = startOffset > 0 ? startOffset : null
    }

    if (fetchLimit === 0) return { items: [], nextOffset: null }

    const rows = this.db
      .query<SnapshotSummaryRow, Array<string | number>>(
        `${baseQuery} ORDER BY m.started_at ASC, m.rowid ASC LIMIT ? OFFSET ?`,
      )
      .all(...filterParams, fetchLimit, startOffset)

    const hasMoreForward = options.direction === "forward" && rows.length > options.limit
    const sliced = options.direction === "forward" ? rows.slice(0, options.limit) : rows
    const items = sliced.flatMap((row) => {
      const parsed = this.parseSnapshotRow(row)
      if (parsed === null) return []
      return [
        {
          id: parsed.id,
          modelCallId: parsed.modelCallId,
          turnId: parsed.turnId,
          checkpointWindowPosition: parsed.checkpointWindowPosition,
          committedAt: parsed.committedAt,
          itemCount: parsed.items.length,
          toolCount: parsed.tools.length,
          byteLength: row.byte_length,
        },
      ]
    })
    if (options.direction === "forward") {
      nextOffset = hasMoreForward ? startOffset + sliced.length : null
    }
    return { items, nextOffset }
  }

  /** Retained producer captures owned by one tool entry. */
  captureReferences(sessionId: string, entryId: string): ReadonlyArray<{
    readonly contentId: string
    readonly name: string
    readonly mediaType: string
    readonly byteLength: number
    readonly captureLossBytes: number
  }> {
    return this.db
      .query<{
        content_sha256: string
        name: string
        media_type: string
        byte_length: number
        capture_loss_bytes: number
      }, [string, string]>(
        `SELECT r.content_sha256, r.name, r.media_type, length(c.data) AS byte_length, r.capture_loss_bytes
          FROM content_references r JOIN contents c ON c.sha256 = r.content_sha256
          WHERE r.session_id = ? AND r.entry_id = ? ORDER BY r.created_at, r.name`,
      )
      .all(sessionId, entryId)
      .map((row) => ({
        contentId: row.content_sha256,
        name: row.name,
        mediaType: row.media_type,
        byteLength: row.byte_length,
        captureLossBytes: row.capture_loss_bytes,
      }))
  }

  /** Summed lifetime provider-reported token usage across retained and rewound model calls owned by this session. */
  sessionProviderUsage(sessionId: string): {
    readonly inputTokens: number | null
    readonly outputTokens: number | null
    readonly reasoningTokens: number | null
    readonly cachedTokens: number | null
    readonly cacheMeasuredInputTokens: number | null
    readonly modelCalls: number
    readonly rewindCount: number
  } {
    const retained = this.db
      .query<{
        input_tokens: number | null
        output_tokens: number | null
        reasoning_tokens: number | null
        cached_tokens: number | null
        cache_measured_input_tokens: number | null
        model_calls: number
      }, [string]>(
        `SELECT SUM(provider_input_tokens) AS input_tokens,
                SUM(provider_output_tokens) AS output_tokens,
                SUM(provider_reasoning_tokens) AS reasoning_tokens,
                SUM(provider_cached_tokens) AS cached_tokens,
                SUM(CASE WHEN provider_cached_tokens IS NOT NULL AND provider_input_tokens IS NOT NULL THEN provider_input_tokens ELSE NULL END) AS cache_measured_input_tokens,
                COUNT(CASE WHEN provider_input_tokens IS NOT NULL OR provider_output_tokens IS NOT NULL THEN 1 ELSE NULL END) AS model_calls
          FROM model_calls WHERE session_id = ?`,
      )
      .get(sessionId)
    const rewound = this.db
      .query<{
        input_tokens: number | null
        output_tokens: number | null
        reasoning_tokens: number | null
        cached_tokens: number | null
        cache_measured_input_tokens: number | null
        model_calls: number
        rewind_count: number
      }, [string]>(
        `SELECT input_tokens, output_tokens, reasoning_tokens, cached_tokens,
                cache_measured_input_tokens, model_calls, rewind_count
          FROM session_rewound_usage WHERE session_id = ?`,
      )
      .get(sessionId)
    return {
      inputTokens: sumNullable(retained?.input_tokens, rewound?.input_tokens),
      outputTokens: sumNullable(retained?.output_tokens, rewound?.output_tokens),
      reasoningTokens: sumNullable(retained?.reasoning_tokens, rewound?.reasoning_tokens),
      cachedTokens: sumNullable(retained?.cached_tokens, rewound?.cached_tokens),
      cacheMeasuredInputTokens: sumNullable(retained?.cache_measured_input_tokens, rewound?.cache_measured_input_tokens),
      modelCalls: (retained?.model_calls ?? 0) + (rewound?.model_calls ?? 0),
      rewindCount: rewound?.rewind_count ?? 0,
    }
  }

  /** Stored nullable provider usage for the requested model calls owned by this session. */
  providerUsage(sessionId: string, modelCallIds: ReadonlyArray<string>): ReadonlyArray<{
    readonly modelCallId: string
    readonly providerUsage: {
      readonly inputTokens: number | null
      readonly outputTokens: number | null
      readonly totalTokens: number | null
      readonly reasoningTokens: number | null
      readonly cachedTokens: number | null
    }
  }> {
    const ids = JSON.stringify(modelCallIds)
    return this.db
      .query<{
        model_call_id: string
        provider_input_tokens: number | null
        provider_output_tokens: number | null
        provider_total_tokens: number | null
        provider_reasoning_tokens: number | null
        provider_cached_tokens: number | null
      }, [string, string]>(
        `SELECT model_call_id, provider_input_tokens, provider_output_tokens, provider_total_tokens,
           provider_reasoning_tokens, provider_cached_tokens
          FROM model_calls WHERE session_id = ? AND model_call_id IN (SELECT value FROM json_each(?))
          ORDER BY started_at, rowid`,
      )
      .all(sessionId, ids)
      .map((row) => ({
        modelCallId: row.model_call_id,
        providerUsage: {
          inputTokens: row.provider_input_tokens,
          outputTokens: row.provider_output_tokens,
          totalTokens: row.provider_total_tokens,
          reasoningTokens: row.provider_reasoning_tokens,
          cachedTokens: row.provider_cached_tokens,
        },
      }))
  }

  /** Successful checkpoint window snapshots with their ordered semantic items and offered tools. */
  checkpointWindowSnapshots(sessionId: string): ReadonlyArray<CheckpointWindowSnapshot> {
    return this.db
      .query<{
        manifest_id: string
        model_call_id: string
        turn_id: string
        window_position: number
        committed_at: number
        body: Uint8Array
      }, [string]>(
        `SELECT r.manifest_id, m.model_call_id, m.turn_id, m.window_position,
           coalesce(m.ended_at, m.started_at, r.created_at) AS committed_at, c.data AS body
         FROM model_calls m
         JOIN request_manifests r ON r.session_id = m.session_id AND r.model_call_id = m.model_call_id
         JOIN contents c ON c.sha256 = r.body_ref
         WHERE m.session_id = ? AND m.outcome = 'success'
         ORDER BY m.started_at, m.rowid`,
      )
      .all(sessionId)
      .flatMap((row): Array<CheckpointWindowSnapshot> => {
        const parsed = this.parseSnapshotRow(row)
        return parsed === null ? [] : [parsed]
      })
  }

  clear(sessionId: string, runId: string, attempt: number, positions: ReadonlyArray<number>) {
    const replacement = this.putContent(
      "cleared-result",
      "[Result cleared to free context. Run the call again if you need it.]",
    )
    const insert = this.db.query(
      `INSERT OR REPLACE INTO context_result_replacements (session_id, entry_id, run_id, attempt, replacement_ref)
        SELECT ?, entry_id, ?, ?, ? FROM session_entries WHERE session_id = ? AND position = ?`,
    )
    for (const position of positions) insert.run(sessionId, runId, attempt, replacement, sessionId, position)
  }

  baseline(sessionId: string, window: number): ReadonlyArray<{ readonly name: string; readonly sha256: string }> {
    const row = this.db
      .query<{ files: string }, [string, number]>(
        "SELECT files FROM research_baselines WHERE session_id = ? AND window_position = ? ORDER BY position DESC LIMIT 1",
      )
      .get(sessionId, window)
    return row === null ? [] : JSON.parse(row.files)
  }

  recordBaseline(sessionId: string, window: number, runId: string | null, files: ReadonlyArray<{ readonly name: string; readonly sha256: string }>) {
    const position =
      (this.db.query<{ p: number | null }, [string]>("SELECT max(position) AS p FROM research_baselines WHERE session_id = ?").get(sessionId)?.p ?? 0) + 1
    this.db
      .query("INSERT INTO research_baselines (session_id, position, window_position, run_id, files) VALUES (?, ?, ?, ?, ?)")
      .run(sessionId, position, window, runId, JSON.stringify(files))
  }

  appendItem(
    sessionId: string,
    window: number,
    owner: {
      readonly runId: string
      readonly model: string | null
      readonly temperature?: number | null
      readonly reasoningEffort?: string | null
      readonly title?: string
    } | null,
    body: ItemBody,
  ): Item {
    if (body.kind === "assistant") return this.appendAssistant(sessionId, window, owner!, body.message, null).item
    if (body.kind === "result") return this.appendToolResult(sessionId, window, owner!, body, null)
    const content = body.kind === "component" ? { kind: "component", component: body.component } : body
    const entry = this.appendEntry(sessionId, window, owner, body.kind === "component" ? "developer-message" : "user-message", content)
    const profile = this.sessionProfile(sessionId)
    return {
      ...body,
      entryId: entry.entryId,
      position: entry.position,
      runId: owner?.runId ?? null,
      model: owner === null ? profile.modelId : owner.model,
      temperature: owner?.temperature !== undefined ? owner.temperature : profile.temperature,
      reasoningEffort: owner?.reasoningEffort !== undefined ? owner.reasoningEffort : profile.reasoningEffort,
      title: owner?.title ?? profile.title,
      contentId: entry.contentId,
      modelCallId: null,
      authorshipSessionId: sessionId,
      ownershipKind: "local",
      sourceSessionId: null,
      contentFormat: JSON_FORMAT,
      representationId: entry.contentId,
    }
  }

  appendAssistant(
    sessionId: string,
    window: number,
    owner: {
      readonly runId: string
      readonly model: string | null
      readonly temperature?: number | null
      readonly reasoningEffort?: string | null
      readonly title?: string
    },
    message: AIMessage,
    modelCallId: string | null,
    embeddedImages: ReadonlyArray<EmbeddedAgentImage> = [],
    ids: {
      readonly reasoningId?: string | null
      readonly assistantId?: string | null
      readonly toolIds?: ReadonlyArray<string | undefined>
    } = {},
  ): { readonly item: Item; readonly thoughtEntryId: string | null; readonly toolInvocationIds: ReadonlyArray<string> } {
    const content: AssistantContent = {
      messageId: message.id ?? null,
      text: textContent(message),
      content: typeof message.content === "string" ? message.content : message.content,
      additional_kwargs: message.additional_kwargs,
      response_metadata: message.response_metadata,
      ...(embeddedImages.length === 0 ? {} : { embeddedImages }),
    }
    const thought = reasoningText(message)
    const thoughtEntryId =
      thought !== ""
        ? this.appendEntry(
            sessionId,
            window,
            owner,
            "agent-thought",
            { kind: "thought", text: thought },
            { modelCallId, ...(ids.reasoningId ? { entryId: ids.reasoningId } : {}) },
          ).entryId
        : null
    const entry = this.appendEntry(sessionId, window, owner, "agent-message", content, {
      format: ASSISTANT_FORMAT,
      modelCallId,
      ...(ids.assistantId ? { entryId: ids.assistantId } : {}),
    })
    const toolInvocationIds: Array<string> = []
    for (const [index, call] of (message.tool_calls ?? []).entries()) {
      const preferredToolId = ids.toolIds?.[index]
      const tool = this.appendEntry(
        sessionId,
        window,
        owner,
        "agent-tool",
        { kind: "tool", arguments: call.args },
        { modelCallId, ...(preferredToolId ? { entryId: preferredToolId } : {}) },
      )
      toolInvocationIds.push(tool.entryId)
      this.db
        .query(
          `INSERT INTO agent_tools
            (session_id, entry_id, model_call_id, model_call_unavailable, provider_call_id, parent_invocation_id, name, arguments_ref)
            VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          sessionId,
          tool.entryId,
          modelCallId,
          modelCallId === null ? "model call unavailable" : null,
          call.id ?? null,
          call.name,
          tool.contentId,
        )
    }
    const profile = this.sessionProfile(sessionId)
    return {
      thoughtEntryId,
      toolInvocationIds,
      item: {
      kind: "assistant",
      message,
      entryId: entry.entryId,
      position: entry.position,
      runId: owner.runId,
      model: owner.model,
      temperature: owner.temperature !== undefined ? owner.temperature : profile.temperature,
      reasoningEffort: owner.reasoningEffort !== undefined ? owner.reasoningEffort : profile.reasoningEffort,
      title: owner.title ?? profile.title,
      contentId: entry.contentId,
      modelCallId,
      authorshipSessionId: sessionId,
      ownershipKind: "local",
      sourceSessionId: null,
      contentFormat: ASSISTANT_FORMAT,
      representationId: entry.contentId,
      },
    }
  }

  appendToolResult(
    sessionId: string,
    window: number,
    owner: {
      readonly runId: string
      readonly model: string | null
      readonly temperature?: number | null
      readonly reasoningEffort?: string | null
      readonly title?: string
    },
    result: { readonly callId: string; readonly name: string; readonly content: ToolContent; readonly outcome: ToolOutcome },
    modelCallId: string | null,
    invocationId?: string,
  ): Item {
    const existing = invocationId === undefined
      ? this.db
          .query<
            { entry_id: string; content_sha256: string; position: number; title: string; model_temperature: number | null; model_reasoning_effort: string | null },
            [string, string, string]
          >(
            `SELECT a.entry_id, e.content_sha256, e.position, e.title, e.model_temperature, e.model_reasoning_effort FROM agent_tools a
              JOIN session_entries e ON e.session_id = a.session_id AND e.entry_id = a.entry_id
              WHERE a.session_id = ? AND a.model_call_id = ? AND a.provider_call_id = ? AND a.settled_at IS NULL
              ORDER BY e.position LIMIT 1`,
          )
          .get(sessionId, modelCallId ?? "", result.callId)
      : this.db
          .query<
            { entry_id: string; content_sha256: string; position: number; title: string; model_temperature: number | null; model_reasoning_effort: string | null },
            [string, string, string]
          >(
            `SELECT a.entry_id, e.content_sha256, e.position, e.title, e.model_temperature, e.model_reasoning_effort FROM agent_tools a
              JOIN session_entries e ON e.session_id = a.session_id AND e.entry_id = a.entry_id
              WHERE a.session_id = ? AND a.entry_id = ? AND a.model_call_id = ?`,
          )
          .get(sessionId, invocationId, modelCallId ?? "")
    let entry = existing
    if (entry === null) {
      const created = this.appendEntry(
        sessionId,
        window,
        owner,
        "agent-tool",
        { kind: "result", callId: result.callId, name: result.name, content: result.content, outcome: result.outcome },
        { modelCallId },
      )
      this.db
        .query(
          `INSERT INTO agent_tools
            (session_id, entry_id, model_call_id, model_call_unavailable, provider_call_id, parent_invocation_id, name, arguments_ref)
            VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          sessionId,
          created.entryId,
          modelCallId,
          modelCallId === null ? "model call unavailable" : null,
          result.callId,
          result.name,
          created.contentId,
        )
      entry = {
        entry_id: created.entryId,
        content_sha256: created.contentId,
        position: created.position,
        title: owner.title ?? "",
        model_temperature: owner.temperature ?? null,
        model_reasoning_effort: owner.reasoningEffort ?? null,
      }
    }
    const now = Date.now()
    const resultRef = this.putJson({
      kind: "result",
      callId: result.callId,
      name: result.name,
      content: result.content,
      outcome: result.outcome,
    })
    this.db
      .query(
        `UPDATE agent_tools SET started_at = coalesce(started_at, ?), settled_at = ?, outcome = ?, result_ref = ?
          WHERE session_id = ? AND entry_id = ?`,
      )
      .run(now, now, result.outcome, resultRef, sessionId, entry.entry_id)
    this.db
      .query("UPDATE session_entries SET content_sha256 = ? WHERE session_id = ? AND entry_id = ?")
      .run(resultRef, sessionId, entry.entry_id)
    const profile = this.sessionProfile(sessionId)
    return {
      kind: "result",
      callId: result.callId,
      name: result.name,
      content: result.content,
      outcome: result.outcome,
      cleared: false,
      entryId: entry.entry_id,
      position: entry.position,
      runId: owner.runId,
      model: owner.model,
      temperature: entry.model_temperature ?? (owner.temperature !== undefined ? owner.temperature : profile.temperature),
      reasoningEffort:
        entry.model_reasoning_effort ?? (owner.reasoningEffort !== undefined ? owner.reasoningEffort : profile.reasoningEffort),
      title: entry.title || profile.title,
      contentId: resultRef,
      modelCallId,
      authorshipSessionId: sessionId,
      ownershipKind: "local",
      sourceSessionId: null,
      contentFormat: JSON_FORMAT,
      representationId: resultRef,
    }
  }

  /** Replaces a committed tool result's content while the result transaction is still open. */
  replaceToolResultContent(
    sessionId: string,
    entryId: string,
    result: { readonly callId: string; readonly name: string; readonly content: ToolContent; readonly outcome: ToolOutcome },
  ) {
    const contentId = this.putJson({
      kind: "result",
      callId: result.callId,
      name: result.name,
      content: result.content,
      outcome: result.outcome,
    })
    this.db
      .query("UPDATE session_entries SET content_sha256 = ? WHERE session_id = ? AND entry_id = ?")
      .run(contentId, sessionId, entryId)
    this.db
      .query("UPDATE agent_tools SET result_ref = ? WHERE session_id = ? AND entry_id = ?")
      .run(contentId, sessionId, entryId)
  }

  markToolStarted(sessionId: string, invocationId: string, startedAt: number) {
    this.db
      .query("UPDATE agent_tools SET started_at = coalesce(started_at, ?) WHERE session_id = ? AND entry_id = ?")
      .run(startedAt, sessionId, invocationId)
  }

  knownStates(sessionId: string, window: number): SourceStates {
    const known: Partial<Record<SourceName, unknown>> = {}
    for (const item of this.items(sessionId, window)) {
      if (item.kind === "component") Object.assign(known, item.component.sources)
    }
    return known as SourceStates
  }

  putContent(sha256: string, data: string | Uint8Array, format = "text/plain"): string {
    this.db
      .query("INSERT INTO contents (sha256, data, format) VALUES (?, ?, ?) ON CONFLICT (sha256) DO NOTHING")
      .run(sha256, typeof data === "string" ? Buffer.from(data, "utf8") : data, format)
    return sha256
  }

  contentBytes(sha256: string): Uint8Array | null {
    return this.db.query<{ data: Uint8Array }, [string]>("SELECT data FROM contents WHERE sha256 = ?").get(sha256)?.data ?? null
  }

  content(sha256: string): string | null {
    const data = this.contentBytes(sha256)
    return data === null ? null : Buffer.from(data).toString("utf8")
  }

  retainedContent(sessionId: string, contentId: string, referenceId: string): RetainedContent | null {
    const attachments = this.db
      .query<{ id: string; name: string; format: string; mime_type: string; size: number; content_sha256: string }, [string, string, string]>(
        `SELECT a.id, u.name, a.format, a.mime_type, a.size, a.content_sha256
          FROM attachment_references r
          JOIN attachments a ON a.id = r.attachment_id
          JOIN uploads u ON u.attachment_id = a.id
          WHERE r.session_id = ? AND (r.reference_id = ? OR a.id = ?)
          ORDER BY r.created_at, a.id`,
      )
      .all(sessionId, referenceId, referenceId)
    const entry = this.db
      .query<{ format: string }, [string, string, string]>(
        `SELECT c.format FROM session_entries e JOIN contents c ON c.sha256 = e.content_sha256
          WHERE e.session_id = ? AND e.entry_id = ? AND e.content_sha256 = ?`,
      )
      .get(sessionId, referenceId, contentId)
    const manifest = this.db
      .query<{ manifest_id: string }, [string, string]>(
        `SELECT manifest_id FROM request_manifests WHERE session_id = ? AND manifest_id = ?`,
      )
      .get(sessionId, referenceId)
    let proof: {
      readonly representationId: string
      readonly mediaType: string
      readonly transformation: string | null
      readonly metadata: unknown
    } | null = null
    let attachment: (typeof attachments)[number] | null = null
    for (const candidate of attachments) {
      if (candidate.content_sha256 === contentId) {
        attachment = candidate
        proof = {
          representationId: contentId,
          mediaType: candidate.mime_type,
          transformation: null,
          metadata: {},
        }
        break
      }
      const derived = this.db.query<{
        representation_id: string
        media_type: string
        transformation: string
        metadata: string
      }, [string, string]>(
        `SELECT representation_id, media_type, transformation, metadata
          FROM attachment_representations
          WHERE attachment_id = ? AND content_sha256 = ?`,
      ).get(candidate.id, contentId)
      if (derived !== undefined && derived !== null) {
        attachment = candidate
        proof = {
          representationId: derived.representation_id,
          mediaType: derived.media_type,
          transformation: derived.transformation,
          metadata: derived.metadata,
        }
        break
      }
    }
    const toolMedia = this.retainedToolMedia(sessionId, contentId, referenceId)
    const agentMedia = toolMedia === null ? this.retainedAgentMedia(sessionId, contentId, referenceId) : null
    const storedMedia =
      toolMedia === null && agentMedia === null ? this.retainedStoredContent(sessionId, contentId, referenceId) : null
    if (attachments.length > 0 && proof === null) return null
    const manifestContainsContent = manifest !== null && this.manifestContainsContent(sessionId, referenceId, contentId)
    if (
      attachments.length === 0 &&
      entry === null &&
      !manifestContainsContent &&
      toolMedia === null &&
      agentMedia === null &&
      storedMedia === null
    ) {
      return null
    }
    const content = this.db
      .query<{ format: string; size: number }, [string]>(
        "SELECT format, length(data) AS size FROM contents WHERE sha256 = ?",
      )
      .get(contentId)
    if (content === null && toolMedia === null) {
      return { contentId, referenceId, sessionId, available: false, representations: [] }
    }
    const renderedRepresentation = manifest === null ? null : this.renderedRepresentation(
      sessionId,
      referenceId,
      contentId,
      content?.format ?? toolMedia!.representation.mediaType,
      content?.size ?? toolMedia!.bytes?.byteLength ?? 0,
    )
    const format =
      proof?.mediaType ??
      toolMedia?.representation.mediaType ??
      agentMedia?.representation.mediaType ??
      storedMedia?.representation.mediaType ??
      entry?.format ??
      content!.format
    const transformation = proof?.transformation
      ?? toolMedia?.representation.transformation
      ?? agentMedia?.representation.transformation
      ?? storedMedia?.representation.transformation
      ?? renderedRepresentation?.transformation
      ?? null
    const metadata =
      proof?.metadata ??
      toolMedia?.metadata ??
      agentMedia?.metadata ??
      storedMedia?.metadata ??
      renderedRepresentation?.metadata ??
      {}
    const parsedMetadata = (typeof metadata === "string"
      ? JSON.parse(metadata) as Record<string, unknown>
      : metadata) as Record<string, unknown>
    const page = typeof parsedMetadata.page === "number" && parsedMetadata.page >= 1 ? parsedMetadata.page : null
    const kind = representationKind(format, transformation)
    return {
      contentId,
      referenceId,
      sessionId,
      available: true,
      representations: [
        {
          representationId: proof?.representationId
            ?? toolMedia?.representation.representationId
            ?? agentMedia?.representation.representationId
            ?? storedMedia?.representation.representationId
            ?? renderedRepresentation?.representationId
            ?? contentId,
          kind,
          mediaType: format,
          digest:
            toolMedia?.representation.digest ??
            agentMedia?.representation.digest ??
            storedMedia?.representation.digest ??
            contentId,
          byteLength: content?.size ?? toolMedia!.bytes!.byteLength,
          filename: attachment?.name ?? toolMedia?.filename ?? agentMedia?.filename ?? storedMedia?.filename ?? null,
          page,
          transformation,
          metadata: parsedMetadata,
        },
      ],
    }
  }

  /** Bytes retained by a semantic reference, including a tool media part's stored base64 data. */
  retainedContentBytes(sessionId: string, contentId: string, referenceId: string): Uint8Array | null {
    return this.contentBytes(contentId) ?? this.retainedToolMedia(sessionId, contentId, referenceId)?.bytes ?? null
  }

  private retainedStoredContent(sessionId: string, contentId: string, referenceId: string) {
    const row = this.db
      .query<{ media_type: string; name: string; metadata_json: string | null }, [string, string, string]>(
        `SELECT media_type, name, metadata_json
          FROM session_stored_contents
          WHERE session_id = ? AND stored_content_id = ? AND content_sha256 = ?`,
      )
      .get(sessionId, referenceId, contentId)
    if (row === null) return null
    let metadata: Record<string, unknown> = {}
    if (row.metadata_json !== null) {
      try {
        metadata = JSON.parse(row.metadata_json) as Record<string, unknown>
      } catch {
        metadata = {}
      }
    }
    return {
      representation: representation(`stored-content:${referenceId}`, contentId, row.media_type, contentId, "stored-content"),
      filename: row.name,
      metadata,
    }
  }

  private retainedAgentMedia(sessionId: string, contentId: string, referenceId: string) {
    const row = this.db.query<{ data: Uint8Array }, [string, string]>(
      `SELECT c.data AS data
        FROM session_entries e
        JOIN contents c ON c.sha256 = e.content_sha256
        WHERE e.session_id = ? AND e.entry_id = ? AND e.kind = 'agent-message'`,
    ).get(sessionId, referenceId)
    if (row === null) return null
    let decoded: AssistantContent
    try {
      decoded = JSON.parse(Buffer.from(row.data).toString("utf8")) as AssistantContent
    } catch {
      return null
    }
    const image = (decoded.embeddedImages ?? []).find((candidate) => candidate.content.contentId === contentId)
    if (image === undefined) return null
    return {
      representation: image.content,
      filename: image.name,
      metadata: { source: image.source, ...(image.metadata ?? {}) },
    }
  }

  private retainedToolMedia(sessionId: string, contentId: string, referenceId: string) {
    const row = this.db.query<{ data: Uint8Array }, [string, string]>(
      `SELECT coalesce(rc.data, c.data) AS data
        FROM session_entries e
        JOIN contents c ON c.sha256 = e.content_sha256
        LEFT JOIN agent_tools a ON a.session_id = e.session_id AND a.entry_id = e.entry_id
        LEFT JOIN contents rc ON rc.sha256 = a.result_ref
        WHERE e.session_id = ? AND e.entry_id = ? AND e.kind = 'agent-tool'`,
    ).get(sessionId, referenceId)
    if (row === null) return null
    const envelope = JSON.parse(Buffer.from(row.data).toString("utf8")) as { readonly content?: ToolContent }
    if (typeof envelope.content === "string" || envelope.content === undefined) return null
    for (const part of envelope.content) {
      if (part.type === "text") continue
      const bytes = new Uint8Array(Buffer.from(part.data, "base64"))
      const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
      const synthesized = representation(digest, digest, part.mimeType, digest, null)
      const retained = part.representation ?? synthesized
      if (retained.contentId !== contentId) continue
      const retainedDigest = retained.digest.toLowerCase().replace(/^sha256:/, "")
      if (this.contentBytes(contentId) === null && retainedDigest !== digest) return null
      return {
        representation: retained,
        bytes,
        filename: part.type === "pdf" ? part.filename : null,
        metadata: part.metadata ?? {},
      }
    }
    return null
  }

  private manifestContainsContent(sessionId: string, manifestId: string, contentId: string): boolean {
    const body = this.db
      .query<{ body: Uint8Array }, [string, string]>(
        `SELECT c.data AS body FROM request_manifests r
          JOIN contents c ON c.sha256 = r.body_ref
          WHERE r.session_id = ? AND r.manifest_id = ?`,
      )
      .get(sessionId, manifestId)
    if (body === null) return false
    try {
      const request = JSON.parse(Buffer.from(body.body).toString("utf8")) as {
        readonly providerInput?: { readonly contentId?: string }
        readonly contributions?: ReadonlyArray<{
          readonly representation?: { readonly contentId?: string }
          readonly rendered?: { readonly contentId?: string }
        }>
        readonly items?: ReadonlyArray<CheckpointWindowSnapshotItem>
      }
      if (request.providerInput?.contentId === contentId) return true
      if (
        (request.contributions ?? []).some(
          (contribution) =>
            contribution.representation?.contentId === contentId ||
            contribution.rendered?.contentId === contentId,
        )
      ) {
        return true
      }
      return (request.items ?? []).some((rawItem) => {
        const item = normalizeSnapshotItem(rawItem as unknown as Record<string, unknown>)
        if (item.kind === "system") return item.contentId === contentId
        if (item.kind === "user") {
          return item.attachments.some((att) => att.kind === "representation" && att.content.contentId === contentId)
        }
        if (item.kind === "tool") {
          return item.resultMedia.some((media) => media.kind === "representation" && media.content.contentId === contentId)
        }
        return false
      })
    } catch {
      return false
    }
  }

  private renderedRepresentation(
    sessionId: string,
    manifestId: string,
    contentId: string,
    format: string,
    byteLength: number,
  ) {
    const body = this.db
      .query<{ body: Uint8Array }, [string, string]>(
        `SELECT c.data AS body FROM request_manifests r
          JOIN contents c ON c.sha256 = r.body_ref
          WHERE r.session_id = ? AND r.manifest_id = ?`,
      )
      .get(sessionId, manifestId)
    if (body === null) return null
    let request: {
      readonly providerInput?: {
        readonly contentId?: string
        readonly representationId?: string
        readonly renderer?: string
        readonly messageCount?: number
      }
      readonly contributions?: ReadonlyArray<{
        readonly transformation?: string | null
        readonly representation?: RepresentationRef
        readonly rendered?: {
          readonly contentId?: string
          readonly representationId?: string
          readonly renderer?: string
          readonly byteLength?: number
        }
      }>
      readonly items?: ReadonlyArray<CheckpointWindowSnapshotItem>
    }
    try {
      request = JSON.parse(Buffer.from(body.body).toString("utf8")) as typeof request
    } catch {
      return null
    }
    if (request.providerInput?.contentId === contentId) {
      return {
        representationId: request.providerInput.representationId ?? contentId,
        transformation: "provider-message",
        metadata: {
          renderer: request.providerInput.renderer ?? null,
          messageCount: request.providerInput.messageCount ?? null,
          byteLength,
          format,
        },
      }
    }
    for (const contribution of request.contributions ?? []) {
      if (contribution.rendered?.contentId === contentId) {
        return {
          representationId: contribution.rendered.representationId ?? contentId,
          transformation: contribution.transformation ?? null,
          metadata: { renderer: contribution.rendered.renderer ?? null, byteLength, format },
        }
      }
      if (contribution.representation?.contentId === contentId) {
        return {
          representationId: contribution.representation.representationId,
          transformation: contribution.representation.transformation,
          metadata: { byteLength, format },
        }
      }
    }
    for (const rawItem of request.items ?? []) {
      const item = normalizeSnapshotItem(rawItem as unknown as Record<string, unknown>)
      if (item.kind === "system" && item.contentId === contentId) {
        return { representationId: contentId, transformation: null, metadata: { byteLength, format } }
      }
      const mediaList: ReadonlyArray<ContextMediaProjection> =
        item.kind === "user" ? item.attachments : item.kind === "tool" ? item.resultMedia : []
      for (const media of mediaList) {
        if (media.kind === "representation" && media.content.contentId === contentId) {
          return {
            representationId: media.content.representationId,
            transformation: media.content.transformation,
            metadata: { byteLength, format },
          }
        }
      }
    }
    return null
  }

  addWaiting(sessionId: string, entry: NewWaitingEntry, createdAt: number): WaitingEntry {
    const position =
      (this.db.query<{ p: number | null }, [string]>("SELECT max(position) AS p FROM waiting_input WHERE session_id = ?").get(sessionId)?.p ?? 0) + 1
    const { kind, ...body } = entry
    const selection = entry.kind === "user" ? entry.selection : undefined
    this.db
      .query(
        `INSERT INTO waiting_input
          (session_id, position, input_id, kind, body, title_change, selection_change,
           delivery_metadata, provenance, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        position,
        entry.inputId,
        kind,
        JSON.stringify(body),
        selection?.title ?? null,
        selection === undefined ? null : JSON.stringify(selection),
        JSON.stringify(
          entry.kind === "user"
            ? { mode: entry.mode }
            : { trigger: entry.trigger, ...(entry.workflowId === undefined ? {} : { workflowId: entry.workflowId }) },
        ),
        entry.kind === "user" ? JSON.stringify(entry.sender) : null,
        createdAt,
      )
    return { ...entry, position } as WaitingEntry
  }

  waiting(sessionId: string): ReadonlyArray<WaitingEntry> {
    return this.db
      .query<{
        position: number
        kind: WaitingEntry["kind"]
        body: string
        title_change: string | null
        selection_change: string | null
      }, [string]>(
        `SELECT position, kind, body, title_change, selection_change FROM waiting_input
          WHERE session_id = ? ORDER BY position`,
      )
      .all(sessionId)
      .map((row) => {
        const body = JSON.parse(row.body)
        if (row.kind === "user") {
          const selection =
            row.selection_change !== null
              ? (JSON.parse(row.selection_change) as SelectionPatch)
              : row.title_change === null
                ? undefined
                : { title: row.title_change }
          return { position: row.position, kind: row.kind, ...body, ...(selection === undefined ? {} : { selection }) }
        }
        return { position: row.position, kind: row.kind, ...body }
      })
  }

  sessionsWaiting(): ReadonlyArray<string> {
    return this.db
      .query<{ session_id: string }, []>("SELECT session_id FROM waiting_input GROUP BY session_id ORDER BY min(created_at), session_id")
      .all()
      .map((row) => row.session_id)
  }

  removeWaiting(sessionId: string, position: number) {
    this.db.query("DELETE FROM waiting_input WHERE session_id = ? AND position = ?").run(sessionId, position)
  }

  /** Updates a waiting user entry in place, preserving its position and input id. */
  updateWaiting(sessionId: string, entry: Extract<WaitingEntry, { kind: "user" }>) {
    const { position, kind: _, selection, ...body } = entry
    this.db
      .query(
        `UPDATE waiting_input
          SET body = ?, title_change = ?, selection_change = ?, delivery_metadata = ?
          WHERE session_id = ? AND position = ? AND input_id = ?`,
      )
      .run(
        JSON.stringify(body),
        selection?.title ?? null,
        selection === undefined ? null : JSON.stringify(selection),
        JSON.stringify({ mode: entry.mode }),
        sessionId,
        position,
        entry.inputId,
      )
  }

  /** Removes a waiting entry by input id along with its input-scoped attachment references. */
  removeWaitingByInputId(sessionId: string, inputId: string): boolean {
    const result = this.db
      .query("DELETE FROM waiting_input WHERE session_id = ? AND input_id = ?")
      .run(sessionId, inputId)
    if (result.changes === 0) return false
    this.db
      .query("DELETE FROM attachment_references WHERE session_id = ? AND reference_id = ?")
      .run(sessionId, inputId)
    return true
  }

  /**
   * Reorders the named still-waiting human entries by reassigning their existing
   * `position` slots in the requested order without disturbing other waiting rows.
   */
  reorderWaiting(sessionId: string, orderedInputIds: ReadonlyArray<string>): ReadonlyArray<string> {
    const current = this.waiting(sessionId).filter(
      (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
        candidate.kind === "user" && candidate.sender.kind !== "session",
    )
    const byId = new Map(current.map((entry) => [entry.inputId, entry]))
    const targetEntries = orderedInputIds.map((inputId) => byId.get(inputId)).filter((entry) => entry !== undefined)
    if (targetEntries.length !== orderedInputIds.length || targetEntries.length < 2) {
      return current.map((entry) => entry.inputId)
    }
    const targetPositions = targetEntries.map((entry) => entry.position).sort((a, b) => a - b)
    const shiftToTemp = this.db.query(
      "UPDATE waiting_input SET position = ? WHERE session_id = ? AND input_id = ?",
    )
    for (let i = 0; i < targetEntries.length; i++) {
      shiftToTemp.run(-(i + 1), sessionId, targetEntries[i]!.inputId)
    }
    for (let i = 0; i < targetEntries.length; i++) {
      shiftToTemp.run(targetPositions[i]!, sessionId, targetEntries[i]!.inputId)
    }
    return this.waiting(sessionId)
      .filter(
        (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
          candidate.kind === "user" && candidate.sender.kind !== "session",
      )
      .map((entry) => entry.inputId)
  }

  clearWaiting(sessionId: string): ReadonlyArray<string> {
    const ids = this.waiting(sessionId).map((entry) => entry.inputId)
    this.db.query("DELETE FROM waiting_input WHERE session_id = ?").run(sessionId)
    if (ids.length > 0) {
      this.db
        .query(
          `DELETE FROM attachment_references WHERE session_id = ?
            AND reference_id IN (SELECT value FROM json_each(?))`,
        )
        .run(sessionId, JSON.stringify(ids))
    }
    return ids
  }

  removeWaitingWorkflow(sessionId: string, workflowId: string) {
    this.db
      .query(
        `DELETE FROM waiting_input WHERE session_id = ? AND kind = 'notification'
          AND json_extract(delivery_metadata, '$.workflowId') = ?`,
      )
      .run(sessionId, workflowId)
  }

  copy(source: string, target: string, runIds: ReadonlyArray<string>) {
    const kept = JSON.stringify(runIds)
    this.db
      .query(
        `INSERT INTO checkpoint_windows
          (session_id, position, run_id, harness_instructions, harness_content_sha256, created_at)
          SELECT ?, position, run_id, harness_instructions, harness_content_sha256, created_at
          FROM checkpoint_windows WHERE session_id = ? AND (run_id IS NULL OR run_id IN (SELECT value FROM json_each(?)))`,
      )
      .run(target, source, kept)
    this.db
      .query(
        `INSERT INTO model_calls
          (session_id, model_call_id, turn_id, ordinal, window_position, input_manifest_ref,
           offered_tools_ref, started_at, ended_at, outcome, provider_replay_ref,
           provider_input_tokens, provider_output_tokens, provider_total_tokens,
           provider_reasoning_tokens, provider_cached_tokens)
          SELECT ?, model_call_id, turn_id, ordinal, window_position, input_manifest_ref,
            offered_tools_ref, started_at, ended_at, outcome, provider_replay_ref,
            provider_input_tokens, provider_output_tokens, provider_total_tokens,
            provider_reasoning_tokens, provider_cached_tokens
          FROM model_calls WHERE session_id = ? AND turn_id IN (SELECT value FROM json_each(?))`,
      )
      .run(target, source, kept)
    this.db
      .query(
        `INSERT INTO request_manifests (session_id, manifest_id, model_call_id, body_ref, created_at)
          SELECT ?, manifest_id, model_call_id, body_ref, created_at FROM request_manifests
          WHERE session_id = ? AND model_call_id IN (SELECT model_call_id FROM model_calls WHERE session_id = ?)`,
      )
      .run(target, source, target)
    this.db
      .query(
        `INSERT INTO request_manifest_rendered (session_id, manifest_id, content_ref)
          SELECT ?, manifest_id, content_ref FROM request_manifest_rendered
          WHERE session_id = ? AND manifest_id IN (SELECT manifest_id FROM request_manifests WHERE session_id = ?)`,
      )
      .run(target, source, target)
    this.db
      .query(
        `INSERT INTO session_entries
          (session_id, entry_id, position, owner_turn_id, kind, content_sha256, model_call_id,
           title, model_id, model_temperature, model_reasoning_effort, authorship_session_id, ownership_kind, source_session_id,
           source_entry_id, created_at)
          SELECT ?, entry_id, position, owner_turn_id, kind, content_sha256, model_call_id,
            title, model_id, model_temperature, model_reasoning_effort, authorship_session_id,
            CASE ownership_kind WHEN 'local' THEN 'inherited' ELSE ownership_kind END,
            CASE ownership_kind WHEN 'local' THEN ? ELSE source_session_id END,
            CASE ownership_kind WHEN 'local' THEN entry_id ELSE source_entry_id END,
            created_at
          FROM session_entries WHERE session_id = ? AND (owner_turn_id IS NULL OR owner_turn_id IN (SELECT value FROM json_each(?)))`,
      )
      .run(target, source, source, kept)
    this.db
      .query(
        `INSERT INTO window_entries (session_id, window_position, entry_id)
          SELECT ?, w.window_position, w.entry_id FROM window_entries w
          WHERE w.session_id = ? AND w.entry_id IN (SELECT entry_id FROM session_entries WHERE session_id = ?)`,
      )
      .run(target, source, target)
    this.db
      .query(
        `INSERT INTO agent_tools
          (session_id, entry_id, model_call_id, model_call_unavailable, provider_call_id, parent_invocation_id, name,
           arguments_ref, started_at, settled_at, outcome, result_ref)
          SELECT ?, entry_id, model_call_id, model_call_unavailable, provider_call_id, parent_invocation_id, name,
            arguments_ref, started_at, settled_at, outcome, result_ref
          FROM agent_tools WHERE session_id = ? AND entry_id IN (SELECT entry_id FROM session_entries WHERE session_id = ?)`,
      )
      .run(target, source, target)
    this.db
      .query(
        `INSERT INTO context_result_replacements (session_id, entry_id, run_id, attempt, replacement_ref)
          SELECT ?, entry_id, run_id, attempt, replacement_ref FROM context_result_replacements
          WHERE session_id = ? AND entry_id IN (SELECT entry_id FROM session_entries WHERE session_id = ?)
            AND run_id IN (SELECT value FROM json_each(?))`,
      )
      .run(target, source, target, kept)
    this.db
      .query(
        `INSERT INTO research_baselines (session_id, position, window_position, run_id, files)
          SELECT ?, position, window_position, run_id, files FROM research_baselines
          WHERE session_id = ? AND window_position IN (SELECT position FROM checkpoint_windows WHERE session_id = ?)
            AND (run_id IS NULL OR run_id IN (SELECT value FROM json_each(?)))`,
      )
      .run(target, source, target, kept)
    this.db
      .query(
        `INSERT INTO snapshot_files (session_id, run_id, area, name, sha256)
          SELECT ?, run_id, area, name, sha256 FROM snapshot_files WHERE session_id = ? AND run_id IN (SELECT value FROM json_each(?))`,
      )
      .run(target, source, kept)
    this.db
      .query(
        `INSERT INTO attachment_references (attachment_id, session_id, kind, reference_id, created_at)
          SELECT r.attachment_id, ?, r.kind, r.reference_id, r.created_at FROM attachment_references r
          WHERE r.session_id = ? AND r.reference_id IN (
            SELECT input_id FROM turn_inputs WHERE session_id = ? UNION SELECT entry_ref FROM turn_inputs WHERE session_id = ?
          )`,
      )
      .run(target, source, target, target)
    this.db
      .query(
        `INSERT INTO content_references
          (session_id, entry_id, content_sha256, name, media_type, capture_loss_bytes, created_at)
          SELECT ?, entry_id, content_sha256, name, media_type, capture_loss_bytes, created_at
          FROM content_references
          WHERE session_id = ? AND entry_id IN (SELECT entry_id FROM session_entries WHERE session_id = ?)`,
      )
      .run(target, source, target)
  }
}

const sumNullable = (a: number | null | undefined, b: number | null | undefined): number | null =>
  a == null && b == null ? null : (a ?? 0) + (b ?? 0)
