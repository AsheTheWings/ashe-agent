import { accessSync, constants, statSync } from "node:fs"
import { Schema } from "effect"
import { PositiveInt, RetainedAttachmentRef, SelectionPatch, Temperature } from "@ashe-agent/protocol"
import { builtinTool, type Tool, type ToolResult, type ToolRun, type ToolExecutionPolicy } from "../../agent/tools.ts"
import { endSpan, startSpan, type ErrorClass } from "../../telemetry/signals.ts"

const Empty = Schema.Record(Schema.String, Schema.Never)
const SessionId = Schema.NonEmptyString

const MessageArgs = Schema.Struct({
  sessionId: Schema.optionalKey(
    SessionId.annotate({ description: "Target session id; omit to create a fresh session." }),
  ),
  text: Schema.NonEmptyString.annotate({ description: "Message text." }),
  attachments: Schema.optionalKey(
    Schema.Array(RetainedAttachmentRef).annotate({ description: "Attachments to forward." }),
  ),
  selection: Schema.optionalKey(
    Schema.Struct({
      title: Schema.optionalKey(Schema.NonEmptyString),
      model: Schema.optionalKey(
        Schema.Struct({
          id: Schema.optionalKey(Schema.NullOr(SessionId)),
          temperature: Schema.optionalKey(Schema.NullOr(Temperature)),
          reasoningEffort: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
      maxCheckpointWindowSize: Schema.optionalKey(Schema.NullOr(PositiveInt)),
    }).annotate({ description: "Optional title, model, and checkpoint window override." }),
  ),
  subscribe: Schema.optionalKey(
    Schema.Struct({
      intermediateMessages: Schema.optionalKey(
        Schema.Boolean.annotate({ description: "Also receive intermediate progress updates in addition to final replies (default false)." }),
      ),
      notificationTimeoutMs: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThan(0)).annotate({
          description: "Optional notification timeout in ms; if the target publishes nothing before it elapses, a timeout notice is injected.",
        }),
      ),
    }).annotate({ description: "Subscribe to replies; {} subscribes to final replies only. Notifications are injected asynchronously." }),
  ),
})

const SubscriptionArgs = Schema.Struct({
  sourceSessionId: Schema.optionalKey(
    SessionId.annotate({ description: "Source session id; required for subscribe and unsubscribe, omitted for list." }),
  ),
  action: Schema.Literals(["subscribe", "unsubscribe", "list"]).annotate({
    description: "Subscribe, unsubscribe, or list current subscriptions and subscribers.",
  }),
  intermediateMessages: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Also receive intermediate updates in addition to final replies (default false)." }),
  ),
  notificationTimeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description: "Optional notification timeout in ms for subscribe; if the source publishes nothing before it elapses, a timeout notice is injected.",
    }),
  ),
})

const SetTitleArgs = Schema.Struct({
  sessionId: Schema.optionalKey(
    SessionId.annotate({ description: "Target session id; omit for current session." }),
  ),
  title: Schema.NonEmptyString.annotate({ description: "New display title; locks automatic title updates." }),
})

const SetTitleOutput = Schema.Struct({
  sessionId: SessionId,
  title: Schema.String,
})

const MessageOutput = Schema.Struct({
  sessionId: SessionId,
  inputId: SessionId,
  created: Schema.Boolean,
})

const ForkOutput = Schema.Struct({
  sourceSessionId: SessionId,
  sessionId: SessionId,
  continued: Schema.Boolean,
})

const SubscriptionEntry = Schema.Struct({
  sourceSessionId: SessionId,
  intermediateMessages: Schema.Boolean,
  notificationTimeoutAt: Schema.NullOr(Schema.Number),
})

const SubscriberEntry = Schema.Struct({
  receiverSessionId: SessionId,
  intermediateMessages: Schema.Boolean,
  notificationTimeoutAt: Schema.NullOr(Schema.Number),
})

const SubscriptionOutput = Schema.Union([
  Schema.Struct({
    sourceSessionId: SessionId,
    subscribed: Schema.Boolean,
    intermediateMessages: Schema.Boolean,
    notificationTimeoutAt: Schema.NullOr(Schema.Number),
    note: Schema.String,
  }),
  Schema.Struct({
    subscribedTo: Schema.Array(SubscriptionEntry),
    subscribers: Schema.Array(SubscriberEntry),
  }),
])

const ListOutput = Schema.Struct({
  sessions: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  database: Schema.Struct({
    available: Schema.Boolean,
    database: Schema.String,
    queries: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  }),
})

/** What the session tools need from the coordinator. */
export interface SessionToolHost {
  readonly databasePath: string
  readonly sqlite3Path: string
  readonly toolPolicy: ToolExecutionPolicy
  message(run: ToolRun, args: typeof MessageArgs.Type): Promise<ToolResult>
  forkSession(run: ToolRun): Promise<ToolResult>
  subscription(run: ToolRun, args: typeof SubscriptionArgs.Type): Promise<ToolResult>
  listSessions(run: ToolRun): ToolResult
  setTitleTool(run: ToolRun, args: typeof SetTitleArgs.Type): ToolResult
}

const selectionSubjects = (selection: SelectionPatch | undefined) =>
  selection?.title === undefined ? [] : [selection.title]

const observed = async (
  action: "message" | "subscribe" | "unsubscribe" | "fork" | "list" | "set_title",
  call: () => Promise<ToolResult>,
): Promise<ToolResult> => {
  const span = startSpan("ashe_agent.communication", { "ashe_agent.communication.action": action })
  let failure: ErrorClass | undefined
  try {
    const result = await call()
    if (result.outcome === "failed") failure = "internal"
    return result
  } catch (error) {
    failure = "internal"
    throw error
  } finally {
    endSpan(span, {}, failure)
  }
}

/** The five direct-only session tools. */
export const sessionTools = (host: SessionToolHost): ReadonlyArray<Tool> => [
  builtinTool({
    namespace: "session",
    name: "message",
    permission: "session",
    description: "Message a session by sessionId, or omit sessionId to create a fresh session. Pass subscribe (e.g. {}) to receive replies.",
    args: MessageArgs,
    output: MessageOutput,
    prepare: (args) => {
      const subjects = [args.sessionId ?? "new", ...selectionSubjects(args.selection)]
      return { check: { permission: "session", subjects, patterns: subjects }, plan: undefined }
    },
    run: (args, run) => observed("message", () => host.message(run, args)),
  }),
  builtinTool({
    namespace: "session",
    name: "fork",
    permission: "session",
    defer: "fork",
    description: "Fork this session at the current turn; first call wins.",
    args: Empty,
    output: ForkOutput,
    prepare: (_args, run) => {
      const subjects = [run.sessionId]
      return { check: { permission: "session", subjects, patterns: subjects }, plan: undefined }
    },
    run: (_args, run) => observed("fork", () => host.forkSession(run)),
  }),
  builtinTool({
    namespace: "session",
    name: "subscription",
    permission: "session",
    description:
      "Subscribe to, unsubscribe from, or list session subscriptions. Returns immediately; notifications are injected asynchronously as they arrive.",
    args: SubscriptionArgs,
    output: SubscriptionOutput,
    prepare: (args, run) => {
      const subjects = args.action === "list" || args.sourceSessionId === undefined ? [run.sessionId] : [args.sourceSessionId]
      return { check: { permission: "session", subjects, patterns: subjects }, plan: undefined }
    },
    run: (args, run) =>
      observed(
        args.action === "subscribe" ? "subscribe" : args.action === "unsubscribe" ? "unsubscribe" : "list",
        () => host.subscription(run, args),
      ),
  }),
  builtinTool({
    namespace: "session",
    name: "list",
    permission: "session",
    description: "List sessions and read-only SQLite query guidance.",
    args: Empty,
    output: ListOutput,
    prepare: (_args, run) => {
      const subjects = [run.sessionId]
      return { check: { permission: "session", subjects, patterns: subjects }, plan: undefined }
    },
    run: (_args, run) => observed("list", () => Promise.resolve(host.listSessions(run))),
  }),
  builtinTool({
    namespace: "session",
    name: "set_title",
    permission: "session",
    description: "Set a session's display title and lock it against automatic title updates.",
    args: SetTitleArgs,
    output: SetTitleOutput,
    prepare: (args, run) => {
      const subjects = [args.sessionId ?? run.sessionId]
      return { check: { permission: "session", subjects, patterns: subjects }, plan: undefined }
    },
    run: (args, run) => observed("set_title", () => Promise.resolve(host.setTitleTool(run, args))),
  }),
]

/** The bounded read-only discovery command included with every session list result. */
export const databaseGuide = (sqlite3Path: string, databasePath: string) => {
  let available = false
  try {
    available = statSync(sqlite3Path).isFile()
    if (available) accessSync(sqlite3Path, constants.X_OK)
  } catch {
    available = false
  }
  const query = (name: string, columns: ReadonlyArray<string>, sql: string) => ({
    name,
    columns,
    sql,
    limit: 100,
    command: `${JSON.stringify(sqlite3Path)} -readonly ${JSON.stringify(databasePath)} ${JSON.stringify(sql)}`,
  })
  const queries = [
    query(
      "current settings",
      ["id", "title_key", "model_id", "model_temperature", "reasoning_effort", "max_checkpoint_window_size", "next_seq"],
      "SELECT s.id, ss.title_key, ss.model_id, ss.model_temperature, ss.reasoning_effort, ss.max_checkpoint_window_size, s.next_seq FROM sessions s JOIN session_settings ss ON ss.session_id = s.id AND ss.revision = s.current_settings_revision ORDER BY s.created_at, s.id LIMIT 100",
    ),
    query(
      "conversation history",
      ["session_id", "position", "kind", "entry_id", "content_sha256", "preview", "created_at"],
      "SELECT e.session_id, e.position, e.kind, e.entry_id, e.content_sha256, substr(cast(c.data AS TEXT), 1, 400) AS preview, e.created_at FROM session_entries e JOIN contents c ON c.sha256 = e.content_sha256 ORDER BY e.session_id, e.position DESC LIMIT 100",
    ),
    query(
      "historical turns",
      ["session_id", "run_id", "status", "started_at", "ended_at"],
      "SELECT session_id, run_id, status, started_at, ended_at FROM turns ORDER BY session_id, position DESC LIMIT 100",
    ),
    query(
      "waiting input",
      ["session_id", "position", "input_id", "kind", "mode", "trigger", "body_preview", "created_at"],
      "SELECT session_id, position, input_id, kind, json_extract(delivery_metadata, '$.mode') AS mode, json_extract(delivery_metadata, '$.trigger') AS trigger, substr(body, 1, 2000) AS body_preview, created_at FROM waiting_input ORDER BY session_id, position LIMIT 100",
    ),
    query(
      "context workflows",
      ["id", "session_id", "trigger", "current_turn_id", "created_at", "ended_at"],
      "SELECT id, session_id, trigger, current_turn_id, created_at, ended_at FROM context_workflows ORDER BY created_at DESC LIMIT 100",
    ),
    query(
      "pending restores",
      ["session_id", "created_at", "area", "name", "content_sha256"],
      "SELECT r.session_id, r.created_at, f.area, f.name, f.sha256 AS content_sha256 FROM pending_restores r LEFT JOIN pending_restore_files f ON f.session_id = r.session_id ORDER BY r.created_at DESC, f.area, f.name LIMIT 100",
    ),
  ]
  return {
    sqlite3: sqlite3Path,
    database: databasePath,
    available,
    readOnly: true,
    command: queries[0]!.command,
    activityQuery: queries[2]!.command,
    queries,
    guidance:
      `${available ? "" : `The official sqlite3 executable is unavailable at ${sqlite3Path}. `}The queries cover sessions and session_settings, session_entries and contents, turns, waiting_input, context_workflows, and pending_restores with pending_restore_files. Preview columns are bounded; turns.status describes historical settlement and stored running rows do not prove process liveness after a crash. Current activity is the coordinator's live loop plus eligible waiting input. Each query is bounded to 100 rows. Query only with sqlite3 -readonly; all mutations belong to harness operations.`,
  }
}
