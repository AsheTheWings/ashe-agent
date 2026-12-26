import type { Database } from "bun:sqlite"
import { join } from "node:path"
import type {
  Agent,
  ApprovalGrant,
  SessionEvent,
  SessionEventBody,
  SessionSelection,
  SessionSummary,
  SessionTitleSource,
  TitleSettings,
  TurnInput,
} from "@ashe-agent/protocol"
import { SESSION_EVENT_TYPES, UNTITLED_TITLE } from "@ashe-agent/protocol"
import type { Permission } from "../inputs/shapes.ts"
import { effectiveReasoningEffort, effectiveTemperature, type ConfiguredModel } from "../models/registry.ts"
import { ClientPrimitiveStore } from "./client-primitives.ts"
import { Conversation } from "./conversation.ts"
import { FileState } from "./file-state.ts"
import { Timeline } from "./timeline.ts"

export type TurnStatus = "running" | "finished" | "cancelled" | "failed" | "interrupted"

/** One durable accepted submission and its current position in the session's lifecycle. */
export interface InputReceiptRecord {
  readonly submissionId: string
  readonly inputId: string
  readonly fingerprint: string
  readonly acceptedAt: number
  readonly disposition: "pending" | "admitted" | "removed"
}

/** One accepted owner history operation and its persisted result. */
export type HistoryOperationOutcome = { readonly runId: string } | { readonly sessionId: string }

export interface HistoryOperationRecord {
  readonly operationId: string
  readonly action: "rewind" | "fork"
  readonly fingerprint: string
  readonly status: "started" | "succeeded"
  readonly result: HistoryOperationOutcome | null
}

/** The catalogs a developer message lists. */
export interface Catalogs {
  readonly skills: string | null
  readonly codeMode: string | null
}

export interface SessionRecord {
  readonly id: string
  /** The session's own directory under the sessions directory, its starting working directory. */
  readonly sessionDir: string
  /** The session's display title, or null before any title has been derived or set. */
  readonly title: string | null
  /** Who owns the current title: automatic derivation/generation, the user, or an agent. */
  readonly titleSource: SessionTitleSource
  /** Completed turn count at which the automatic title was last evaluated. */
  readonly titleUpdatedTurn: number
  /** The session's applied title key (`"untitled"` for the synthetic untitled title). */
  readonly titleKey: string
  readonly model: string | null
  /** The temperature selected for the model, or null for its default. */
  readonly temperature: number | null
  /** The reasoning effort selected for the model, or null for its default. */
  readonly reasoningEffort: string | null
  /** The maximum checkpoint window size selected for the session, or null for the model default. */
  readonly maxCheckpointWindowSize: number | null
  /** The title's permission rules as recorded at creation or title change, or null without any. */
  readonly permission: Permission | null
  readonly createdAt: number
  readonly nextSeq: number
  /** The immutable applied selection revision the session currently references. */
  readonly selectionRevision: string
}

/** What started a turn: a user message, a post-context continuation, a notification, or a retry of an abnormal stop. */
export type TurnCause = "user" | "continuation" | "notification" | "retry"

export interface TurnRecord {
  readonly runId: string
  readonly position: number
  readonly cause: TurnCause
  /** The ordered content identities admitted with this turn; never changed after admission. */
  readonly membership: ReadonlyArray<TurnInput>
  /** The user messages the turn's starting input holds, in order; a turn holding any is a rewind and fork point. */
  readonly userMessageIds: ReadonlyArray<string>
  readonly title: string
  readonly model: string | null
  /** The session's temperature selection when the turn started. */
  readonly temperature: number | null
  /** The session's reasoning effort selection when the turn started. */
  readonly reasoningEffort: string | null
  /** The session's maximum checkpoint window size selection when the turn started. */
  readonly maxCheckpointWindowSize: number | null
  /** The immutable applied selection revision this turn references. */
  readonly selectionRevision: string
  readonly status: TurnStatus
  readonly startedAt: number
  /** The number of the turn's first event, where a rewind of it starts removing. */
  readonly firstSeq: number
  /** The context workflow this turn participates in, or null for an ordinary turn. */
  readonly contextWorkflowId: string | null
  /** The session item position from which this turn's context work is excluded from chat accounting. */
  readonly contextStartItem: number | null
}

/** One context workflow's durable coordination state across its participating turns. */
export interface ContextWorkflowRecord {
  readonly id: string
  readonly sessionId: string
  readonly trigger: "threshold" | "limit"
  readonly startTurnId: string
  readonly currentTurnId: string
  readonly startItem: number
  readonly clearings: number
  readonly clearable: number
  readonly freed: number
  readonly validations: number
  readonly compactionWaited: boolean
  readonly constructed: boolean
  readonly createdAt: number
  readonly endedAt: number | null
}

interface SessionRow {
  id: string
  title: string | null
  title_source: SessionTitleSource
  title_updated_turn: number
  current_settings_revision: string
  title_key: string
  model_id: string | null
  model_temperature: number | null
  reasoning_effort: string | null
  max_checkpoint_window_size: number | null
  permission: string | null
  created_at: number
  next_seq: number
}

const toSession = (row: SessionRow, sessionsDir: string): SessionRecord => ({
  id: row.id,
  sessionDir: join(sessionsDir, row.id),
  title: row.title,
  titleSource: row.title_source,
  titleUpdatedTurn: row.title_updated_turn,
  titleKey: row.title_key,
  model: row.model_id,
  temperature: row.model_temperature,
  reasoningEffort: row.reasoning_effort,
  maxCheckpointWindowSize: row.max_checkpoint_window_size,
  permission: row.permission === null ? null : JSON.parse(row.permission),
  createdAt: row.created_at,
  nextSeq: row.next_seq,
  selectionRevision: row.current_settings_revision,
})

export const selectionOf = (session: SessionRecord): SessionSelection => ({
  title: session.titleKey,
  model: {
    id: session.model,
    temperature: session.temperature,
    reasoningEffort: session.reasoningEffort,
  },
  maxCheckpointWindowSize: session.maxCheckpointWindowSize,
})

const agentOf = (
  sessionId: string,
  selection: SessionSelection,
  resolveModel?: (id: string) => ConfiguredModel | undefined,
): Agent => {
  const configured = selection.model.id === null ? undefined : resolveModel?.(selection.model.id)
  return {
    sessionId,
    title: selection.title,
    model: {
      id: selection.model.id,
      temperature: configured === undefined ? selection.model.temperature : effectiveTemperature(configured, selection.model.temperature),
      reasoningEffort:
        configured === undefined ? selection.model.reasoningEffort : effectiveReasoningEffort(configured, selection.model.reasoningEffort),
    },
  }
}

interface TurnRow {
  run_id: string
  position: number
  cause: TurnCause
  input_membership: string
  user_message_ids: string
  title_key: string
  model_id: string | null
  model_temperature: number | null
  reasoning_effort: string | null
  max_checkpoint_window_size: number | null
  settings_revision: string
  status: TurnStatus
  first_seq: number
  context_workflow_id: string | null
  context_start_item: number | null
  started_at: number
}

interface ContextWorkflowRow {
  id: string
  session_id: string
  trigger: "threshold" | "limit"
  start_turn_id: string
  current_turn_id: string
  start_item: number
  clearings: number
  clearable: number
  freed: number
  validations: number
  compaction_waited: number
  constructed: number
  created_at: number
  ended_at: number | null
}

const toTurn = (row: TurnRow): TurnRecord => ({
  runId: row.run_id,
  position: row.position,
  cause: row.cause,
  membership: JSON.parse(row.input_membership),
  userMessageIds: JSON.parse(row.user_message_ids),
  title: row.title_key,
  model: row.model_id,
  temperature: row.model_temperature,
  reasoningEffort: row.reasoning_effort,
  maxCheckpointWindowSize: row.max_checkpoint_window_size,
  selectionRevision: row.settings_revision,
  status: row.status,
  startedAt: row.started_at,
  firstSeq: row.first_seq,
  contextWorkflowId: row.context_workflow_id,
  contextStartItem: row.context_start_item,
})

const toContextWorkflow = (row: ContextWorkflowRow): ContextWorkflowRecord => ({
  id: row.id,
  sessionId: row.session_id,
  trigger: row.trigger,
  startTurnId: row.start_turn_id,
  currentTurnId: row.current_turn_id,
  startItem: row.start_item,
  clearings: row.clearings,
  clearable: row.clearable,
  freed: row.freed,
  validations: row.validations,
  compactionWaited: row.compaction_waited === 1,
  constructed: row.constructed === 1,
  createdAt: row.created_at,
  endedAt: row.ended_at,
})

const turnColumns =
  "t.run_id, t.position, t.cause, t.user_message_ids, t.status, t.started_at, t.first_seq, t.context_workflow_id, t.context_start_item, " +
  "t.settings_revision, s.title_key, s.model_id, s.model_temperature, s.reasoning_effort, s.max_checkpoint_window_size, " +
  "(SELECT coalesce(json_group_array(json_object('kind', substr(i.entry_ref, 1, instr(i.entry_ref, ':') - 1), " +
  "'inputId', i.input_id)), '[]') FROM turn_inputs i WHERE i.session_id = t.session_id AND i.run_id = t.run_id) AS input_membership"
const turnTables = "turns t JOIN session_settings s ON s.session_id = t.session_id AND s.revision = t.settings_revision"

const sessionColumns =
  "s.id, s.title, s.title_source, s.title_updated_turn, s.current_settings_revision, s.permission, s.forked_from_session, s.forked_from_run, " +
  "s.created_at, s.next_seq, s.memory_generation, s.scratch_generation, s.memory_restore_generation, s.fork_skipped, " +
  "ss.title_key, ss.model_id, ss.model_temperature, ss.reasoning_effort, ss.max_checkpoint_window_size"
const sessionTables = "sessions s JOIN session_settings ss ON ss.session_id = s.id AND ss.revision = s.current_settings_revision"

/** Session, event, and turn persistence. Every write that numbers an event takes the session's counter. */
export class SessionStore {
  readonly conversation: Conversation
  readonly files: FileState
  readonly timeline: Timeline
  readonly clientPrimitives: ClientPrimitiveStore

  /** `sessionsDir` holds each session's directory, named by its id. */
  constructor(
    readonly db: Database,
    readonly sessionsDir: string,
  ) {
    this.conversation = new Conversation(db)
    this.files = new FileState(db, this.conversation)
    this.timeline = new Timeline(db)
    this.clientPrimitives = new ClientPrimitiveStore(db)
  }

  /** Every session, oldest first. */
  sessions(): ReadonlyArray<SessionRecord> {
    return this.db
      .query<SessionRow, []>(`SELECT ${sessionColumns} FROM ${sessionTables} ORDER BY s.created_at, s.id`)
      .all()
      .map((row) => toSession(row, this.sessionsDir))
  }

  /** The directory of the session `id`. */
  sessionDir(id: string) {
    return join(this.sessionsDir, id)
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.query<SessionRow, [string]>(`SELECT ${sessionColumns} FROM ${sessionTables} WHERE s.id = ?`).get(id)
    return row === null ? null : toSession(row, this.sessionsDir)
  }

  listSessions(
    activeTurn: (id: string) => TurnRecord | null,
    resolveModel?: (id: string) => ConfiguredModel | undefined,
  ): ReadonlyArray<SessionSummary> {
    return this.db
      .query<SessionRow, []>(`SELECT ${sessionColumns} FROM ${sessionTables} ORDER BY s.created_at DESC, s.id`)
      .all()
      .map((row) => this.summary(toSession(row, this.sessionsDir), activeTurn(row.id), resolveModel))
  }

  titleSettings(sessionId: string): Record<string, TitleSettings> {
    const rows = this.db
      .query<{
        title_key: string
        model_id: string | null
        model_temperature: number | null
        model_reasoning_effort: string | null
        max_checkpoint_window_size: number | null
      }, [string]>(
        `SELECT title_key, model_id, model_temperature, model_reasoning_effort, max_checkpoint_window_size
          FROM session_title_settings WHERE session_id = ? ORDER BY title_key`,
      )
      .all(sessionId)
    const out: Record<string, TitleSettings> = {}
    for (const row of rows) {
      out[row.title_key] = {
        model: {
          id: row.model_id,
          temperature: row.model_temperature,
          reasoningEffort: row.model_reasoning_effort,
        },
        maxCheckpointWindowSize: row.max_checkpoint_window_size,
      }
    }
    return out
  }

  private saveTitleSettings(sessionId: string, titleKey: string, settings: TitleSettings, updatedAt: number) {
    this.db
      .query(
        `INSERT INTO session_title_settings
          (session_id, title_key, model_id, model_temperature, model_reasoning_effort, max_checkpoint_window_size, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (session_id, title_key) DO UPDATE SET
            model_id = excluded.model_id,
            model_temperature = excluded.model_temperature,
            model_reasoning_effort = excluded.model_reasoning_effort,
            max_checkpoint_window_size = excluded.max_checkpoint_window_size,
            updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        titleKey,
        settings.model.id,
        settings.model.temperature,
        settings.model.reasoningEffort,
        settings.maxCheckpointWindowSize,
        updatedAt,
      )
  }

  summary(
    session: SessionRecord,
    activeTurn: TurnRecord | null,
    resolveModel?: (id: string) => ConfiguredModel | undefined,
  ): SessionSummary {
    const last = this.db
      .query<{ seq: number | null }, [string]>("SELECT max(seq) AS seq FROM events WHERE session_id = ?")
      .get(session.id)
    const selection = selectionOf(session)
    const activeSelection =
      activeTurn === null
        ? null
        : (this.startedSelection(session.id, activeTurn.runId) ?? {
            title: activeTurn.title,
            model: {
              id: activeTurn.model,
              temperature: activeTurn.temperature,
              reasoningEffort: activeTurn.reasoningEffort,
            },
            maxCheckpointWindowSize: activeTurn.maxCheckpointWindowSize,
          })
    return {
      id: session.id,
      sessionDir: session.sessionDir,
      title: session.title,
      titleSource: session.titleSource,
      agent: agentOf(session.id, activeSelection ?? selection, resolveModel),
      selection,
      activeSelection,
      titleSettings: this.titleSettings(session.id),
      activity: activeTurn === null ? "idle" : "working",
      createdAt: session.createdAt,
      lastSeq: last?.seq ?? 0,
      ...(this.forkedFrom(session.id) === null ? {} : { forkedFrom: this.forkedFrom(session.id) }),
    }
  }

  /** Fork provenance recorded on the session's initial `SESSION_CREATED` event, if any. */
  private forkedFrom(sessionId: string): { readonly sessionId: string; readonly runId: string | null } | null {
    const row = this.db
      .query<{ body: string }, [string]>("SELECT body FROM events WHERE session_id = ? AND seq = 1")
      .get(sessionId)
    if (row === null) return null
    const parsed = JSON.parse(row.body) as {
      readonly type?: string
      readonly forkedFrom?: { readonly sessionId: string; readonly runId: string | null } | null
    }
    return parsed.type === "SESSION_CREATED" && parsed.forkedFrom != null ? parsed.forkedFrom : null
  }

  /** The immutable selection a turn's `TURN_STARTED` event recorded. */
  private startedSelection(sessionId: string, runId: string): SessionSelection | null {
    const row = this.db
      .query<{ body: string }, [string, string]>(
        `SELECT body FROM events WHERE session_id = ? AND json_extract(body, '$.type') IN ('TURN_STARTED', 'RUN_STARTED')
          AND json_extract(body, '$.runId') = ? ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId, runId)
    return row === null ? null : (JSON.parse(row.body).selection as SessionSelection)
  }

  /** Creates a session with its `SESSION_CREATED` event as event 1. */
  createSession(
    session: Omit<SessionRecord, "sessionDir" | "nextSeq" | "selectionRevision" | "title" | "titleSource" | "titleUpdatedTurn">,
    forkedFrom: { sessionId: string; runId: string | null } | null,
  ) {
    this.db.transaction(() => {
      this.db.run("PRAGMA defer_foreign_keys = ON")
      this.db
        .query(
          `INSERT INTO sessions
            (id, current_settings_revision, permission, forked_from_session, forked_from_run,
             created_at, next_seq)
            VALUES (?, 'settings:1', ?, ?, ?, ?, 1)`,
        )
        .run(
          session.id,
          session.permission === null ? null : JSON.stringify(session.permission),
          forkedFrom?.sessionId ?? null,
          forkedFrom?.runId ?? null,
          session.createdAt,
        )
      this.db
        .query(
          `INSERT INTO session_settings
            (session_id, revision, title_key, model_id, model_temperature, reasoning_effort, max_checkpoint_window_size, applied_at)
            VALUES (?, 'settings:1', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.id,
          session.titleKey,
          session.model,
          session.temperature,
          session.reasoningEffort,
          session.maxCheckpointWindowSize,
          session.createdAt,
        )
      const initialSelection = selectionOf({
        ...session,
        sessionDir: this.sessionDir(session.id),
        title: null,
        titleSource: "auto",
        titleUpdatedTurn: 0,
        nextSeq: 1,
        selectionRevision: "settings:1",
      })
      this.saveTitleSettings(
        session.id,
        session.titleKey,
        { model: initialSelection.model, maxCheckpointWindowSize: initialSelection.maxCheckpointWindowSize },
        session.createdAt,
      )
      this.appendEvent(
        session.id,
        {
          type: "SESSION_CREATED",
          sessionDir: this.sessionDir(session.id),
          selection: initialSelection,
          forkedFrom,
        },
        session.createdAt,
      )
    })()
  }

  /** Updates a session's stored title, ownership source, and optional last evaluated turn count. */
  setSessionTitle(sessionId: string, title: string | null, source: SessionTitleSource, updatedTurn?: number): void {
    if (updatedTurn === undefined) {
      this.db
        .query("UPDATE sessions SET title = ?, title_source = ? WHERE id = ?")
        .run(title, source, sessionId)
    } else {
      this.db
        .query("UPDATE sessions SET title = ?, title_source = ?, title_updated_turn = ? WHERE id = ?")
        .run(title, source, updatedTurn, sessionId)
    }
  }

  /** Applies a changed title/model/window selection as one immutable revision and remembers it for the title. */
  setSettings(sessionId: string, selection: SessionSelection, permission?: Permission | null): string {
    const session = this.getSession(sessionId)
    if (session === null) throw new Error(`no session ${sessionId}`)
    const now = Date.now()
    this.saveTitleSettings(
      sessionId,
      selection.title,
      { model: selection.model, maxCheckpointWindowSize: selection.maxCheckpointWindowSize },
      now,
    )
    const current = this.selection(session.id)
    if (
      current !== null &&
      current.title === selection.title &&
      current.model.id === selection.model.id &&
      current.model.temperature === selection.model.temperature &&
      current.model.reasoningEffort === selection.model.reasoningEffort &&
      current.maxCheckpointWindowSize === selection.maxCheckpointWindowSize
    ) {
      if (permission !== undefined) {
        this.db
          .query("UPDATE sessions SET permission = ? WHERE id = ?")
          .run(permission === null ? null : JSON.stringify(permission), sessionId)
      }
      return session.selectionRevision
    }
    const revision = crypto.randomUUID()
    this.db
      .query(
        `INSERT INTO session_settings
          (session_id, revision, title_key, model_id, model_temperature, reasoning_effort, max_checkpoint_window_size, applied_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        revision,
        selection.title,
        selection.model.id,
        selection.model.temperature,
        selection.model.reasoningEffort,
        selection.maxCheckpointWindowSize,
        now,
      )
    if (permission !== undefined) {
      this.db
        .query("UPDATE sessions SET current_settings_revision = ?, permission = ? WHERE id = ?")
        .run(revision, permission === null ? null : JSON.stringify(permission), sessionId)
    } else {
      this.db.query("UPDATE sessions SET current_settings_revision = ? WHERE id = ?").run(revision, sessionId)
    }
    return revision
  }

  /** The selection of the session's current applied settings revision. */
  selection(sessionId: string): SessionSelection | null {
    const session = this.getSession(sessionId)
    return session === null ? null : selectionOf(session)
  }

  setInputSettingsRevision(sessionId: string, runId: string, inputId: string, revision: string) {
    this.db
      .query("UPDATE turn_inputs SET applied_settings_revision = ? WHERE session_id = ? AND run_id = ? AND input_id = ?")
      .run(revision, sessionId, runId, inputId)
  }

  /** The session's grants/overrides, as rules in the order they were added. */
  grants(
    sessionId: string,
    titleKey?: string,
  ): ReadonlyArray<{ readonly permission: string; readonly pattern: string; readonly action: "allow" | "ask" | "deny" }> {
    const title = titleKey ?? this.selection(sessionId)?.title ?? UNTITLED_TITLE
    return this.db
      .query<{ permission: string; pattern: string; action: "allow" | "ask" | "deny" }, [string, string]>(
        "SELECT permission, pattern, action FROM session_grants WHERE session_id = ? AND title_key = ? ORDER BY position",
      )
      .all(sessionId, title)
  }

  grantsForSession(sessionId: string): ReadonlyArray<ApprovalGrant> {
    return this.db
      .query<ApprovalGrant, [string]>(
        `SELECT session_id AS sessionId, title_key AS title, position, permission, pattern, action
          FROM session_grants WHERE session_id = ? ORDER BY title_key, position`,
      )
      .all(sessionId)
  }

  grantsForTitle(sessionId: string, title: string): ReadonlyArray<ApprovalGrant> {
    return this.db
      .query<ApprovalGrant, [string, string]>(
        `SELECT session_id AS sessionId, title_key AS title, position, permission, pattern, action
          FROM session_grants WHERE session_id = ? AND title_key = ? ORDER BY position`,
      )
      .all(sessionId, title)
  }

  revokeGrant(sessionId: string, title: string, position: number): boolean {
    return (
      this.db
        .query("DELETE FROM session_grants WHERE session_id = ? AND title_key = ? AND position = ?")
        .run(sessionId, title, position).changes > 0
    )
  }

  clearGrants(sessionId: string, title: string): number {
    return this.db
      .query("DELETE FROM session_grants WHERE session_id = ? AND title_key = ?")
      .run(sessionId, title).changes
  }

  addGrants(
    sessionId: string,
    title: string,
    permission: string,
    patterns: ReadonlyArray<string>,
    action: "allow" | "ask" | "deny" = "allow",
  ) {
    const remove = this.db.query(
      "DELETE FROM session_grants WHERE session_id = ? AND title_key = ? AND permission = ? AND pattern = ?",
    )
    const insert = this.db.query(
      `INSERT INTO session_grants (session_id, title_key, position, permission, pattern, action)
        VALUES (?, ?, (SELECT coalesce(max(position), 0) + 1 FROM session_grants WHERE session_id = ? AND title_key = ?), ?, ?, ?)`,
    )
    this.db.transaction(() => {
      for (const pattern of patterns) {
        remove.run(sessionId, title, permission, pattern)
        insert.run(sessionId, title, sessionId, title, permission, pattern, action)
      }
    })()
  }

  /** Upserts session-scoped permission overrides for one `(sessionId, title)`. */
  setPermissionRules(
    sessionId: string,
    title: string,
    rules: ReadonlyArray<{ readonly permission: string; readonly pattern: string; readonly action: "allow" | "ask" | "deny" }>,
  ) {
    const remove = this.db.query(
      "DELETE FROM session_grants WHERE session_id = ? AND title_key = ? AND permission = ? AND pattern = ?",
    )
    const insert = this.db.query(
      `INSERT INTO session_grants (session_id, title_key, position, permission, pattern, action)
        VALUES (?, ?, (SELECT coalesce(max(position), 0) + 1 FROM session_grants WHERE session_id = ? AND title_key = ?), ?, ?, ?)`,
    )
    this.db.transaction(() => {
      for (const rule of rules) {
        remove.run(sessionId, title, rule.permission, rule.pattern)
        insert.run(sessionId, title, sessionId, title, rule.permission, rule.pattern, rule.action)
      }
    })()
  }

  /** Deletes session-scoped overrides for the given permissions, or all overrides for the title when omitted. */
  resetPermissionRules(sessionId: string, title: string, permissions?: ReadonlyArray<string>): number {
    if (permissions === undefined) return this.clearGrants(sessionId, title)
    if (permissions.length === 0) return 0
    const placeholders = permissions.map(() => "?").join(", ")
    return this.db
      .query(`DELETE FROM session_grants WHERE session_id = ? AND title_key = ? AND permission IN (${placeholders})`)
      .run(sessionId, title, ...permissions).changes
  }

  /** The accepted receipt for one submission, or null when no input accepted it. */
  inputReceipt(sessionId: string, submissionId: string): InputReceiptRecord | null {
    const row = this.db
      .query<{
        submission_id: string
        input_id: string
        fingerprint: string
        accepted_at: number
        disposition: "pending" | "admitted" | "removed"
      }, [string, string]>(
        `SELECT r.submission_id, r.input_id, r.fingerprint, r.accepted_at,
           CASE
             WHEN EXISTS (SELECT 1 FROM waiting_input w WHERE w.session_id = r.session_id AND w.input_id = r.input_id) THEN 'pending'
             WHEN EXISTS (SELECT 1 FROM turn_inputs i WHERE i.session_id = r.session_id AND i.input_id = r.input_id) THEN 'admitted'
             ELSE 'removed'
           END AS disposition
         FROM input_receipts r WHERE r.session_id = ? AND r.submission_id = ?`,
      )
      .get(sessionId, submissionId)
    return row === null
      ? null
      : {
          submissionId: row.submission_id,
          inputId: row.input_id,
          fingerprint: row.fingerprint,
          acceptedAt: row.accepted_at,
          disposition: row.disposition,
        }
  }

  /** Records one accepted submission; the caller's transaction also stores its input and attachments. */
  acceptInput(sessionId: string, submissionId: string, inputId: string, fingerprint: string, acceptedAt: number) {
    this.db
      .query(
        `INSERT INTO input_receipts (session_id, submission_id, input_id, fingerprint, accepted_at)
          VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sessionId, submissionId, inputId, fingerprint, acceptedAt)
  }

  /** Moves accepted submission receipts from a coalesced waiting input to its surviving target. */
  repointInputReceipts(sessionId: string, fromInputId: string, toInputId: string) {
    this.db
      .query("UPDATE input_receipts SET input_id = ? WHERE session_id = ? AND input_id = ?")
      .run(toInputId, sessionId, fromInputId)
  }

  /** The accepted operation for one owner control identity, or null when none was admitted. */
  historyOperation(sessionId: string, operationId: string): HistoryOperationRecord | null {
    const row = this.db
      .query<{
        operation_id: string
        action: "rewind" | "fork"
        fingerprint: string
        status: "started" | "succeeded"
        result: string | null
      }, [string, string]>(
        "SELECT operation_id, action, fingerprint, status, result FROM history_operations WHERE session_id = ? AND operation_id = ?",
      )
      .get(sessionId, operationId)
    return row === null
      ? null
      : {
          operationId: row.operation_id,
          action: row.action,
          fingerprint: row.fingerprint,
          status: row.status,
          result: row.result === null ? null : (JSON.parse(row.result) as HistoryOperationOutcome),
        }
  }

  /** Persists the admission of one history operation before its mutation. */
  beginHistoryOperation(
    sessionId: string,
    operationId: string,
    action: "rewind" | "fork",
    fingerprint: string,
    at: number,
  ) {
    this.db
      .query(
        `INSERT INTO history_operations (session_id, operation_id, action, fingerprint, status, created_at)
          VALUES (?, ?, ?, ?, 'started', ?)`,
      )
      .run(sessionId, operationId, action, fingerprint, at)
  }

  /** Records the durable result of an admitted history operation. */
  completeHistoryOperation(sessionId: string, operationId: string, result: HistoryOperationOutcome, at: number) {
    this.db
      .query(
        `UPDATE history_operations SET status = 'succeeded', result = ?, finished_at = ?
          WHERE session_id = ? AND operation_id = ?`,
      )
      .run(JSON.stringify(result), at, sessionId, operationId)
  }

  /** Persists an event under the session's next sequence number, advancing the counter first, and returns it. */
  appendEvent(sessionId: string, body: SessionEventBody, timestamp: number): SessionEvent {
    return this.db.transaction(() => {
      const row = this.db.query<{ next_seq: number }, [string]>("SELECT next_seq FROM sessions WHERE id = ?").get(sessionId)
      if (row === null) throw new Error(`no session ${sessionId}`)
      const seq = row.next_seq
      this.db.query("UPDATE sessions SET next_seq = ? WHERE id = ?").run(seq + 1, sessionId)
      this.db
        .query("INSERT INTO events (session_id, seq, timestamp, body) VALUES (?, ?, ?, ?)")
        .run(sessionId, seq, timestamp, JSON.stringify(body))
      return { sessionId, seq, timestamp, event: body }
    })()
  }

  /** The session's persisted events matching Protocol v3 `SessionEventBody` after `afterSeq`, in order; unrecognized rows are skipped. */
  eventsAfter(sessionId: string, afterSeq: number): ReadonlyArray<SessionEvent> {
    return this.db
      .query<{ seq: number; timestamp: number; body: string }, [string, number]>(
        "SELECT seq, timestamp, body FROM events WHERE session_id = ? AND seq > ? ORDER BY seq",
      )
      .all(sessionId, afterSeq)
      .flatMap((row): Array<SessionEvent> => {
        const parsed = JSON.parse(row.body) as { readonly type?: unknown }
        if (typeof parsed?.type !== "string" || !SESSION_EVENT_TYPES.has(parsed.type)) return []
        return [{ sessionId, seq: row.seq, timestamp: row.timestamp, event: parsed as SessionEventBody }]
      })
  }

  /** The session's last persisted event number, 0 before any event. */
  lastEventSeq(sessionId: string): number {
    return this.db.query<{ seq: number | null }, [string]>("SELECT max(seq) AS seq FROM events WHERE session_id = ?").get(sessionId)?.seq ?? 0
  }

  /** Persisted `INPUT_WAITING` / `INPUT_WAITING_UPDATED` / `INPUT_WAITING_REORDERED` events up to `maxSeq` for still-waiting inputs. */
  waitingEventsUpTo(sessionId: string, maxSeq: number, inputIds: ReadonlySet<string>): ReadonlyArray<SessionEvent> {
    if (inputIds.size === 0 || maxSeq < 1) return []
    return this.db
      .query<{ seq: number; timestamp: number; body: string }, [string, number]>(
        `SELECT seq, timestamp, body FROM events
          WHERE session_id = ? AND seq <= ?
            AND json_extract(body, '$.type') IN ('INPUT_WAITING', 'INPUT_WAITING_UPDATED', 'INPUT_WAITING_REORDERED')
          ORDER BY seq`,
      )
      .all(sessionId, maxSeq)
      .map((row) => ({ sessionId, seq: row.seq, timestamp: row.timestamp, event: JSON.parse(row.body) }))
      .filter((entry) => {
        const event = entry.event as { readonly inputId?: string; readonly inputIds?: ReadonlyArray<string> }
        if (typeof event.inputId === "string") return inputIds.has(event.inputId)
        if (Array.isArray(event.inputIds)) return event.inputIds.some((id) => inputIds.has(id))
        return false
      })
  }

  turns(sessionId: string): ReadonlyArray<TurnRecord> {
    return this.db
      .query<TurnRow, [string]>(`SELECT ${turnColumns} FROM ${turnTables} WHERE t.session_id = ? ORDER BY t.position`)
      .all(sessionId)
      .map(toTurn)
  }

  /** One bounded page of turns in ascending position order, paging forward or backward. */
  turnsPage(
    sessionId: string,
    options: { readonly direction: "forward" | "backward"; readonly cursorPosition: number | null; readonly limit: number },
  ): { readonly items: ReadonlyArray<TurnRecord>; readonly hasMore: boolean } {
    const fetchLimit = options.limit + 1
    if (options.direction === "forward") {
      const after = options.cursorPosition ?? 0
      const rows = this.db
        .query<TurnRow, [string, number, number]>(
          `SELECT ${turnColumns} FROM ${turnTables} WHERE t.session_id = ? AND t.position > ? ORDER BY t.position ASC LIMIT ?`,
        )
        .all(sessionId, after, fetchLimit)
      const hasMore = rows.length > options.limit
      return { items: rows.slice(0, options.limit).map(toTurn), hasMore }
    }
    const rows =
      options.cursorPosition === null
        ? this.db
            .query<TurnRow, [string, number]>(
              `SELECT ${turnColumns} FROM ${turnTables} WHERE t.session_id = ? ORDER BY t.position DESC LIMIT ?`,
            )
            .all(sessionId, fetchLimit)
        : this.db
            .query<TurnRow, [string, number, number]>(
              `SELECT ${turnColumns} FROM ${turnTables} WHERE t.session_id = ? AND t.position < ? ORDER BY t.position DESC LIMIT ?`,
            )
            .all(sessionId, options.cursorPosition, fetchLimit)
    const hasMore = rows.length > options.limit
    return { items: rows.slice(0, options.limit).reverse().map(toTurn), hasMore }
  }

  /** The session's latest turn by position, or null before any turn. */
  latestTurn(sessionId: string): TurnRecord | null {
    const row = this.db
      .query<TurnRow, [string]>(`SELECT ${turnColumns} FROM ${turnTables} WHERE t.session_id = ? ORDER BY t.position DESC LIMIT 1`)
      .get(sessionId)
    return row === null ? null : toTurn(row)
  }

  getTurn(sessionId: string, runId: string): TurnRecord | null {
    const row = this.db
      .query<TurnRow, [string, string]>(`SELECT ${turnColumns} FROM ${turnTables} WHERE t.session_id = ? AND t.run_id = ?`)
      .get(sessionId, runId)
    return row === null ? null : toTurn(row)
  }

  insertTurn(
    sessionId: string,
    turn: {
      readonly runId: string
      readonly cause: TurnCause
      readonly membership: ReadonlyArray<TurnInput>
      readonly userMessageIds: ReadonlyArray<string>
      readonly selectionRevision: string
      readonly firstSeq: number
      readonly contextWorkflowId: string | null
      readonly contextStartItem: number | null
    },
    startedAt: number,
  ): TurnRecord {
    const position =
      (this.db.query<{ p: number | null }, [string]>("SELECT max(position) AS p FROM turns WHERE session_id = ?").get(sessionId)
        ?.p ?? 0) + 1
    this.db
      .query(
        `INSERT INTO turns
          (session_id, run_id, position, settings_revision, cause, user_message_ids, status, first_seq,
           context_workflow_id, context_start_item, started_at)
          VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        turn.runId,
        position,
        turn.selectionRevision,
        turn.cause,
        JSON.stringify(turn.userMessageIds),
        turn.firstSeq,
        turn.contextWorkflowId,
        turn.contextStartItem,
        startedAt,
      )
    const insertInput = this.db.query(
      `INSERT INTO turn_inputs (session_id, run_id, ordinal, input_id, entry_ref, applied_settings_revision)
        VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    for (const [index, input] of turn.membership.entries()) {
      insertInput.run(sessionId, turn.runId, index + 1, input.inputId, `${input.kind}:${input.inputId}`)
    }
    return this.getTurn(sessionId, turn.runId)!
  }

  /** Records that the turn `runId` participates in a context workflow from the session item `startItem`. */
  markContextWorkflow(sessionId: string, runId: string, workflowId: string, startItem: number) {
    this.db
      .query("UPDATE turns SET context_workflow_id = ?, context_start_item = ? WHERE session_id = ? AND run_id = ?")
      .run(workflowId, startItem, sessionId, runId)
  }

  /** The session's unfinished context workflow, if any. */
  contextWorkflow(sessionId: string): ContextWorkflowRecord | null {
    const row = this.db
      .query<ContextWorkflowRow, [string]>("SELECT * FROM context_workflows WHERE session_id = ? AND ended_at IS NULL")
      .get(sessionId)
    return row === null ? null : toContextWorkflow(row)
  }

  /** Every unfinished context workflow, oldest first. */
  contextWorkflows(): ReadonlyArray<ContextWorkflowRecord> {
    return this.db
      .query<ContextWorkflowRow, []>("SELECT * FROM context_workflows WHERE ended_at IS NULL ORDER BY created_at, id")
      .all()
      .map(toContextWorkflow)
  }

  /** The turns that participated in `workflowId`, in session order. */
  contextWorkflowTurnIds(workflowId: string): ReadonlyArray<string> {
    return this.db
      .query<{ run_id: string }, [string]>("SELECT run_id FROM turns WHERE context_workflow_id = ? ORDER BY position")
      .all(workflowId)
      .map((row) => row.run_id)
  }

  /** Inserts a context workflow, which the caller's transaction may also record the turn's participation in. */
  createContextWorkflow(workflow: ContextWorkflowRecord) {
    this.writeContextWorkflow(workflow, "INSERT")
  }

  /** Saves a workflow's turn association and mutable coordination state. */
  saveContextWorkflow(workflow: ContextWorkflowRecord) {
    this.writeContextWorkflow(workflow, "UPDATE")
  }

  private writeContextWorkflow(workflow: ContextWorkflowRecord, kind: "INSERT" | "UPDATE") {
    if (kind === "INSERT") {
      this.db
        .query(
          `INSERT INTO context_workflows
            (id, session_id, trigger, start_turn_id, current_turn_id, start_item, clearings, clearable, freed, validations,
             compaction_waited, constructed, created_at, ended_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          workflow.id,
          workflow.sessionId,
          workflow.trigger,
          workflow.startTurnId,
          workflow.currentTurnId,
          workflow.startItem,
          workflow.clearings,
          workflow.clearable,
          workflow.freed,
          workflow.validations,
          workflow.compactionWaited ? 1 : 0,
          workflow.constructed ? 1 : 0,
          workflow.createdAt,
          workflow.endedAt,
        )
      return
    }
    this.db
      .query(
        `UPDATE context_workflows SET current_turn_id = ?, clearings = ?, clearable = ?, freed = ?, validations = ?,
          compaction_waited = ?, constructed = ?, ended_at = ? WHERE id = ?`,
      )
      .run(
        workflow.currentTurnId,
        workflow.clearings,
        workflow.clearable,
        workflow.freed,
        workflow.validations,
        workflow.compactionWaited ? 1 : 0,
        workflow.constructed ? 1 : 0,
        workflow.endedAt,
        workflow.id,
      )
  }

  /** Whether the session's kept events hold one of `type`. */
  hasEvent(sessionId: string, type: SessionEventBody["type"]): boolean {
    return (
      this.db
        .query("SELECT 1 FROM events WHERE session_id = ? AND json_extract(body, '$.type') = ? LIMIT 1")
        .get(sessionId, type) !== null
    )
  }

  endTurn(sessionId: string, runId: string, status: Exclude<TurnStatus, "running">, endedAt: number) {
    this.db.query("UPDATE turns SET status = ?, ended_at = ? WHERE session_id = ? AND run_id = ?").run(status, endedAt, sessionId, runId)
  }

  /** Turns left running by a stopped server, with their sessions. */
  runningTurns(): ReadonlyArray<{ readonly sessionId: string; readonly runId: string }> {
    return this.db
      .query<{ session_id: string; run_id: string }, []>("SELECT session_id, run_id FROM turns WHERE status = 'running'")
      .all()
      .map((row) => ({ sessionId: row.session_id, runId: row.run_id }))
  }

  /**
   * Folds removed turns' model-call usage into `session_rewound_usage` and
   * removes `turn` and every later turn, with their events, the
   * `INPUT_WAITING` events of the user messages they took, and every row of
   * conversation state they own, which their foreign keys delete with them.
   * The counter keeps its value, so no removed number is used again; the
   * caller appends the rewound event in the same transaction.
   */
  removeFrom(sessionId: string, turn: TurnRecord) {
    this.db
      .query(
        `INSERT INTO session_rewound_usage (
          session_id,
          input_tokens,
          output_tokens,
          reasoning_tokens,
          cached_tokens,
          cache_measured_input_tokens,
          model_calls,
          rewind_count
        )
        SELECT
          ?,
          SUM(m.provider_input_tokens),
          SUM(m.provider_output_tokens),
          SUM(m.provider_reasoning_tokens),
          SUM(m.provider_cached_tokens),
          SUM(CASE WHEN m.provider_cached_tokens IS NOT NULL AND m.provider_input_tokens IS NOT NULL THEN m.provider_input_tokens ELSE NULL END),
          COUNT(CASE WHEN m.provider_input_tokens IS NOT NULL OR m.provider_output_tokens IS NOT NULL THEN 1 ELSE NULL END),
          1
        FROM model_calls m
        JOIN turns t ON t.session_id = m.session_id AND t.run_id = m.turn_id
        WHERE t.session_id = ? AND t.position >= ?
        ON CONFLICT (session_id) DO UPDATE SET
          input_tokens = CASE
            WHEN session_rewound_usage.input_tokens IS NULL AND excluded.input_tokens IS NULL THEN NULL
            ELSE coalesce(session_rewound_usage.input_tokens, 0) + coalesce(excluded.input_tokens, 0)
          END,
          output_tokens = CASE
            WHEN session_rewound_usage.output_tokens IS NULL AND excluded.output_tokens IS NULL THEN NULL
            ELSE coalesce(session_rewound_usage.output_tokens, 0) + coalesce(excluded.output_tokens, 0)
          END,
          reasoning_tokens = CASE
            WHEN session_rewound_usage.reasoning_tokens IS NULL AND excluded.reasoning_tokens IS NULL THEN NULL
            ELSE coalesce(session_rewound_usage.reasoning_tokens, 0) + coalesce(excluded.reasoning_tokens, 0)
          END,
          cached_tokens = CASE
            WHEN session_rewound_usage.cached_tokens IS NULL AND excluded.cached_tokens IS NULL THEN NULL
            ELSE coalesce(session_rewound_usage.cached_tokens, 0) + coalesce(excluded.cached_tokens, 0)
          END,
          cache_measured_input_tokens = CASE
            WHEN session_rewound_usage.cache_measured_input_tokens IS NULL AND excluded.cache_measured_input_tokens IS NULL THEN NULL
            ELSE coalesce(session_rewound_usage.cache_measured_input_tokens, 0) + coalesce(excluded.cache_measured_input_tokens, 0)
          END,
          model_calls = session_rewound_usage.model_calls + excluded.model_calls,
          rewind_count = session_rewound_usage.rewind_count + 1`,
      )
      .run(sessionId, sessionId, turn.position)
    const removed = this.turns(sessionId).filter((candidate) => candidate.position >= turn.position)
    const taken = JSON.stringify(removed.flatMap((candidate) => candidate.userMessageIds))
    this.db
      .query(
        `DELETE FROM events WHERE session_id = ? AND (seq >= ? OR (json_extract(body, '$.type') = 'INPUT_WAITING'
          AND json_extract(body, '$.inputId') IN (SELECT value FROM json_each(?))))`,
      )
      .run(sessionId, turn.firstSeq, taken)
    const removedIds = JSON.stringify(removed.map((candidate) => candidate.runId))
    this.db
      .query(
        `DELETE FROM context_workflows WHERE session_id = ?
          AND (start_turn_id IN (SELECT value FROM json_each(?)) OR current_turn_id IN (SELECT value FROM json_each(?)))`,
      )
      .run(sessionId, removedIds, removedIds)
    this.db.query("DELETE FROM turns WHERE session_id = ? AND position >= ?").run(sessionId, turn.position)
    this.db
      .query(
        `DELETE FROM attachment_references
          WHERE session_id = ? AND reference_id IN (SELECT value FROM json_each(?))
            AND NOT EXISTS (SELECT 1 FROM turn_inputs i WHERE i.session_id = ? AND i.input_id = attachment_references.reference_id)`,
      )
      .run(sessionId, taken, sessionId)
  }

  /**
   * Creates `target` as a copy of `source` through the turn `throughRunId`,
   * or all of it: its turns and their events keep their numbers, it holds
   * the conversation state owned by no turn or by a copied turn and the
   * source's grants, and the copy's first event names its source and gives
   * its settings. Events about the source session itself, its rewinds and
   * model changes, and inputs no copied turn took, are not copied.
   */
  fork(source: SessionRecord, target: { id: string; createdAt: number }, throughRunId: string | null): SessionRecord {
    return this.db.transaction(() => {
      this.db.run("PRAGMA defer_foreign_keys = ON")
      const turns = this.turns(source.id)
      const through = throughRunId === null ? null : turns.find((turn) => turn.runId === throughRunId)
      if (through === undefined) throw new Error(`no turn ${throughRunId}`)
      const next = through === null ? undefined : turns.find((turn) => turn.position > through.position)
      const cutoff = next === undefined ? source.nextSeq : next.firstSeq
      const keptTurns = turns.filter((turn) => turn.firstSeq < cutoff)
      const appliedRevisions = this.db
        .query<{ revision: string | null }, [string, number]>(
          `SELECT DISTINCT i.applied_settings_revision AS revision FROM turn_inputs i
            JOIN turns t ON t.session_id = i.session_id AND t.run_id = i.run_id
            WHERE i.session_id = ? AND t.first_seq < ? AND i.applied_settings_revision IS NOT NULL`,
        )
        .all(source.id, cutoff)
        .map((row) => row.revision!)
      const keptRevisions = JSON.stringify([
        ...new Set([...keptTurns.map((turn) => turn.selectionRevision), ...appliedRevisions, source.selectionRevision]),
      ])
      this.db
        .query(
          `INSERT INTO session_settings
            (session_id, revision, title_key, model_id, model_temperature, reasoning_effort, max_checkpoint_window_size, applied_at)
            SELECT ?, revision, title_key, model_id, model_temperature, reasoning_effort, max_checkpoint_window_size, applied_at
            FROM session_settings WHERE session_id = ? AND revision IN (SELECT value FROM json_each(?))`,
        )
        .run(target.id, source.id, keptRevisions)
      this.db
        .query(
          `INSERT INTO sessions
            (id, current_settings_revision, permission, forked_from_session, forked_from_run,
             created_at, next_seq)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          target.id,
          source.selectionRevision,
          source.permission === null ? null : JSON.stringify(source.permission),
          source.id,
          throughRunId,
          target.createdAt,
          cutoff,
        )
      this.db
        .query(
          `INSERT INTO session_title_settings
            (session_id, title_key, model_id, model_temperature, model_reasoning_effort, max_checkpoint_window_size, updated_at)
            SELECT ?, title_key, model_id, model_temperature, model_reasoning_effort, max_checkpoint_window_size, updated_at
            FROM session_title_settings WHERE session_id = ?`,
        )
        .run(target.id, source.id)
      const created: SessionEventBody = {
        type: "SESSION_CREATED",
        sessionDir: this.sessionDir(target.id),
        selection: selectionOf(source),
        forkedFrom: { sessionId: source.id, runId: throughRunId },
      }
      const insert = this.db.query("INSERT INTO events (session_id, seq, timestamp, body) VALUES (?, ?, ?, ?)")
      const copied = this.eventsAfter(source.id, 0).filter((event) => event.seq < cutoff)
      // A waiting input's event is copied only with the copied turn that admitted it.
      const admittedRows = this.db
        .query<{ input_id: string }, [string, number]>(
          `SELECT i.input_id FROM turn_inputs i
            JOIN turns t ON t.session_id = i.session_id AND t.run_id = i.run_id
            WHERE i.session_id = ? AND t.first_seq < ?`,
        )
        .all(source.id, cutoff)
      const taken = new Set<string>(admittedRows.map((row) => row.input_id))
      for (const { event } of copied) {
        if (event.type === "ITEM_COMPLETED" && event.item.kind === "user" && event.item.inputId !== undefined) {
          taken.add(event.item.inputId)
        }
      }
      for (const event of copied) {
        const type = event.event.type
        if (type === "SESSION_REWOUND" || type === "SELECTION_CHANGED") continue
        if (event.event.type === "INPUT_WAITING" && !taken.has(event.event.inputId)) continue
        const body = type === "SESSION_CREATED" ? created : withSession(event.event, target.id)
        insert.run(target.id, event.seq, type === "SESSION_CREATED" ? target.createdAt : event.timestamp, JSON.stringify(body))
      }
      this.db
        .query(
          `INSERT INTO turns
            (session_id, run_id, position, cause, settings_revision, user_message_ids, status, first_seq, started_at, ended_at,
             context_workflow_id, context_start_item)
            SELECT ?, run_id, position, cause, settings_revision, user_message_ids, status, first_seq, started_at, ended_at,
              NULL, context_start_item
            FROM turns WHERE session_id = ? AND first_seq < ?`,
        )
        .run(target.id, source.id, cutoff)
      this.db
        .query(
          `INSERT INTO turn_inputs (session_id, run_id, ordinal, input_id, entry_ref, applied_settings_revision)
            SELECT ?, i.run_id, i.ordinal, i.input_id, i.entry_ref, i.applied_settings_revision
            FROM turn_inputs i JOIN turns t ON t.session_id = i.session_id AND t.run_id = i.run_id
            WHERE i.session_id = ? AND t.first_seq < ?`,
        )
        .run(target.id, source.id, cutoff)
      this.db
        .query(
          `INSERT INTO turn_reactions (session_id, run_id, root_id, visited, automatic)
            SELECT ?, run_id, root_id, visited, automatic FROM turn_reactions
            WHERE session_id = ? AND run_id IN (SELECT value FROM json_each(?))`,
        )
        .run(target.id, source.id, JSON.stringify(keptTurns.map((turn) => turn.runId)))
      const kept = keptTurns.map((turn) => turn.runId)
      this.conversation.copy(source.id, target.id, kept)
      this.timeline.copy(source.id, target.id, kept)
      this.clientPrimitives.copyForFork(source.id, target.id)
      this.db
        .query(
          `INSERT INTO session_grants (session_id, title_key, position, permission, pattern, action)
            SELECT ?, title_key, position, permission, pattern, action FROM session_grants WHERE session_id = ?`,
        )
        .run(target.id, source.id)
      const violations = this.db.query<{ table: string; rowid: number; parent: string }, []>("PRAGMA foreign_key_check").all()
      if (violations.length > 0) throw new Error(`fork integrity failed: ${JSON.stringify(violations)}`)
      return this.getSession(target.id)!
    })()
  }

  /**
   * Deletes a session and all session-owned rows inside one transaction.
   * Shared content-addressed blobs (`contents`, `attachments`) and other
   * sessions remain intact. Returns false when the session does not exist.
   */
  deleteSession(sessionId: string): boolean {
    return this.db.transaction(() => {
      const existing = this.db.query<{ id: string }, [string]>("SELECT id FROM sessions WHERE id = ?").get(sessionId)
      if (existing === null) return false
      this.db.run("PRAGMA defer_foreign_keys = ON")
      const tables = [
        "context_workflows",
        "session_entries",
        "model_calls",
        "checkpoint_windows",
        "turns",
        "events",
        "waiting_input",
        "input_receipts",
        "history_operations",
        "attachment_references",
        "memory_generations",
        "pending_restores",
        "session_grants",
        "session_title_settings",
        "session_settings",
      ]
      for (const table of tables) {
        this.db.query(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
      }
      this.db.query("DELETE FROM agent_fork_intents WHERE branch_session_id = ?").run(sessionId)
      this.db.query("DELETE FROM sessions WHERE id = ?").run(sessionId)
      return true
    })()
  }
}

/** An event as it reads in another session: turn lifecycle events name their owning session. */
const withSession = (body: SessionEventBody, sessionId: string): SessionEventBody =>
  body.type === "TURN_STARTED" || body.type === "TURN_FINISHED" || body.type === "TURN_INTERRUPTED"
    ? { ...body, sessionId }
    : body
