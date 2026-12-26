import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SessionEventBody } from "@ashe-agent/protocol"
import { Schema } from "effect"
import { SessionStore } from "../src/sessions/store.ts"
import { openDatabase, openDatabaseReadonly } from "../src/store/database.ts"
import { dumpDatabase } from "../src/store/dump.ts"
import { migrationFiles } from "../src/store/migration-files.ts"
import { createApiToken } from "../src/auth/credentials.ts"
import {
  applyMigrations,
  discoverMigrations,
  MigrationError,
  readLedger,
  readMigrationStatus,
} from "../src/store/migrations.ts"

const runDir = mkdtempSync(join(tmpdir(), "ashe-agent-store-"))
let counter = 0
const freshPath = (name: string) => join(runDir, `${++counter}-${name}`)

afterAll(() => rmSync(runDir, { recursive: true, force: true }))

const migrations = discoverMigrations(migrationFiles)

const kindOf = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (error instanceof MigrationError) return error.kind
    throw error
  }
  return "none"
}

describe("migrations on a real SQLite file", () => {
  test("apply every migration, then rerun as a no-op", () => {
    const path = freshPath("migrate.db")
    const db = openDatabase(path)
    try {
      expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal")
      expect(applyMigrations(db, migrations).map((m) => m.name)).toEqual(migrations.map((m) => m.name))
      expect(readLedger(db).map((entry) => entry.name)).toEqual(migrations.map((m) => m.name))
      const schemaBefore = db.query("SELECT sql FROM sqlite_master ORDER BY name").all()
      expect(applyMigrations(db, migrations)).toEqual([])
      expect(readLedger(db)).toHaveLength(migrations.length)
      expect(db.query("SELECT sql FROM sqlite_master ORDER BY name").all()).toEqual(schemaBefore)
    } finally {
      db.close()
    }
  })

  test("follow-on migrations preserve representative predecessor auth and history", () => {
    const path = freshPath("follow-on.db")
    const db = openDatabase(path)
    try {
      const predecessor = migrations.filter((migration) => migration.position <= 33)
      applyMigrations(db, predecessor)
      db.transaction(() => {
        db.run("PRAGMA defer_foreign_keys = ON")
        db.run(
          `INSERT INTO sessions (id, current_settings_revision, created_at, next_seq) VALUES ('kept', 'settings:1', 1, 3)`,
        )
        db.run(
          `INSERT INTO session_settings (session_id, revision, agent_title, model_id, reasoning_effort, applied_at)
            VALUES ('kept', 'settings:1', 'untitled', 'test/alpha', NULL, 1)`,
        )
      })()
      db.run("INSERT INTO contents (sha256, data, format) VALUES ('digest', ?, 'text/plain')", [Buffer.from("hello")])
      db.run("INSERT INTO contents (sha256, data, format) VALUES ('peer-user', ?, 'application/json')", [
        Buffer.from(
          JSON.stringify({
            kind: "user",
            inputId: "i-peer",
            text: "from peer",
            sender: { kind: "session", sessionId: "peer-1", agentTitle: "reviewer", modelId: "test/alpha" },
          }),
        ),
      ])
      db.run(
        `INSERT INTO session_entries
          (session_id, entry_id, position, owner_turn_id, kind, content_sha256, agent_title, model_id,
           authorship_session_id, ownership_kind, source_session_id, source_entry_id, created_at)
          VALUES ('kept', 'entry', 1, NULL, 'system', 'digest', 'untitled', NULL, 'kept', 'local', NULL, NULL, 1)`,
      )
      db.run(
        `INSERT INTO events (session_id, seq, timestamp, body)
          VALUES ('kept', 1, 1, '{"type":"SESSION_CREATED","sessionDir":"/tmp/kept","selection":{"agentTitle":"untitled","modelSettings":{"modelId":"test/alpha","reasoningEffort":null}},"forkedFrom":null}')`,
      )
      db.run(
        `INSERT INTO events (session_id, seq, timestamp, body)
          VALUES ('kept', 2, 2, '{"type":"INPUT_RECEIVED","inputId":"i-peer","text":"from peer","mode":"steer","sender":{"kind":"session","sessionId":"peer-1","agentTitle":"reviewer","modelId":"test/alpha"}}')`,
      )
      db.run(
        `INSERT INTO events (session_id, seq, timestamp, body)
          VALUES ('kept', 3, 3, '{"type":"RUN_STARTED","threadId":"kept","runId":"r-1","selection":{"agentTitle":"untitled","modelSettings":{"modelId":"test/alpha","reasoningEffort":null}},"settingsRevision":"settings:1","cause":"user","userMessageIds":["i-peer"],"membership":[{"kind":"user","inputId":"i-peer"}]}')`,
      )
      db.run(
        `INSERT INTO events (session_id, seq, timestamp, body)
          VALUES ('kept', 4, 4, '{"type":"SELECTION_CHANGED","selection":{"agentTitle":"reviewer","modelSettings":{"modelId":"test/alpha","reasoningEffort":"high"}},"settingsRevisionId":"settings:2","sender":{"kind":"login","loginId":"owner"}}')`,
      )
      db.run(
        `INSERT INTO events (session_id, seq, timestamp, body)
          VALUES ('kept', 5, 5, '{"type":"MODEL_CALL_COMMITTED","runId":"r-1","modelCallId":"mc-1","inputBoundaryId":"snap-1"}')`,
      )
      db.run(
        `INSERT INTO waiting_input
          (session_id, position, input_id, kind, body, agent_title_change, model_settings_change, delivery_metadata, provenance, created_at)
          VALUES ('kept', 1, 'w-1', 'user',
            '{"inputId":"w-1","text":"hi","mode":"steer","sender":{"kind":"session","sessionId":"peer-1","agentTitle":"reviewer","modelId":"test/alpha"}}',
            'reviewer', '{"modelId":null,"reasoningEffort":"high"}', '{}', NULL, 2)`,
      )
      db.run(
        `INSERT INTO subscription_publications
          (publication_id, dedupe_key, source_session_id, source_message_id, category, author, text, attachments, root_id, created_at)
          VALUES ('pub-1', 'dedupe-1', 'kept', 'm-1', 'agent_final',
            '{"sessionId":"kept","agentTitle":"reviewer","modelId":"test/alpha"}', 'done', '[]', NULL, 3)`,
      )
      const token = createApiToken(db, "predecessor", 1)
      expect(token.ok).toBe(true)
      const before = {
        tokens: db.query("SELECT * FROM api_tokens ORDER BY id").all(),
        entries: db.query("SELECT * FROM session_entries ORDER BY position").all(),
      }
      expect(applyMigrations(db, migrations).map((migration) => migration.name)).toEqual(
        migrations.slice(33).map((migration) => migration.name),
      )
      expect(db.query("SELECT * FROM api_tokens ORDER BY id").all()).toEqual(before.tokens)
      const migratedEvents = db.query<{ seq: number; body: string }, []>("SELECT seq, body FROM events ORDER BY seq").all()
      expect(JSON.parse(migratedEvents[0]!.body)).toEqual({
        type: "SESSION_CREATED",
        sessionDir: "/tmp/kept",
        selection: {
          title: "untitled",
          model: { id: "test/alpha", temperature: null, reasoningEffort: null },
          maxCheckpointWindowSize: null,
        },
        forkedFrom: null,
      })
      expect(JSON.parse(migratedEvents[1]!.body)).toEqual({
        type: "INPUT_RECEIVED",
        inputId: "i-peer",
        text: "from peer",
        mode: "steer",
        sender: {
          kind: "session",
          sessionId: "peer-1",
          title: "reviewer",
          model: { id: "test/alpha", temperature: null, reasoningEffort: null },
        },
      })
      expect(JSON.parse(migratedEvents[2]!.body)).toEqual({
        type: "RUN_STARTED",
        threadId: "kept",
        runId: "r-1",
        selection: {
          title: "untitled",
          model: { id: "test/alpha", temperature: null, reasoningEffort: null },
          maxCheckpointWindowSize: null,
        },
        selectionRevision: "settings:1",
        cause: "user",
        userMessageIds: ["i-peer"],
        membership: [{ kind: "user", inputId: "i-peer" }],
      })
      expect(JSON.parse(migratedEvents[3]!.body)).toEqual({
        type: "SELECTION_CHANGED",
        selection: {
          title: "reviewer",
          model: { id: "test/alpha", temperature: null, reasoningEffort: "high" },
          maxCheckpointWindowSize: null,
        },
        selectionRevision: "settings:2",
        sender: { kind: "remote", remoteId: "owner", label: "browser" },
      })
      expect(JSON.parse(migratedEvents[4]!.body)).toEqual({
        type: "MODEL_CALL_COMMITTED",
        runId: "r-1",
        modelCallId: "mc-1",
        snapshotId: "snap-1",
      })
      for (const idx of [0, 3, 4]) {
        expect(Schema.decodeUnknownExit(SessionEventBody)(JSON.parse(migratedEvents[idx]!.body))._tag).toBe("Success")
      }
      const store = new SessionStore(db, join(runDir, "sessions-kept"))
      expect(store.eventsAfter("kept", 0).map((entry) => entry.event.type)).toEqual([
        "SESSION_CREATED",
        "SELECTION_CHANGED",
        "MODEL_CALL_COMMITTED",
      ])
      const migratedPeerContent = db
        .query<{ data: Uint8Array }, []>("SELECT data FROM contents WHERE sha256 = 'peer-user'")
        .get()!
      expect(JSON.parse(Buffer.from(migratedPeerContent.data).toString("utf8"))).toEqual({
        kind: "user",
        inputId: "i-peer",
        text: "from peer",
        sender: {
          kind: "session",
          sessionId: "peer-1",
          title: "reviewer",
          model: { id: "test/alpha", temperature: null, reasoningEffort: null },
        },
      })
      const migratedWaiting = db
        .query<{ body: string; title_change: string | null; selection_change: string | null }, []>(
          "SELECT body, title_change, selection_change FROM waiting_input WHERE input_id = 'w-1'",
        )
        .get()!
      expect(JSON.parse(migratedWaiting.body).sender).toEqual({
        kind: "session",
        sessionId: "peer-1",
        title: "reviewer",
        model: { id: "test/alpha", temperature: null, reasoningEffort: null },
      })
      expect(JSON.parse(migratedWaiting.selection_change!)).toEqual({
        title: "reviewer",
        model: { id: null, reasoningEffort: "high" },
      })
      const migratedPublication = db
        .query<{ author: string }, []>("SELECT author FROM subscription_publications WHERE publication_id = 'pub-1'")
        .get()!
      expect(JSON.parse(migratedPublication.author)).toEqual({
        sessionId: "kept",
        title: "reviewer",
        model: { id: "test/alpha", temperature: null, reasoningEffort: null },
      })
      expect(db.query("SELECT * FROM session_entries ORDER BY position").all()).toEqual(
        before.entries.map((entry) => {
          const { agent_title, ...rest } = entry as Record<string, unknown>
          return {
            ...rest,
            title: agent_title,
            model_temperature: null,
            model_reasoning_effort: null,
            kind: "system-message",
          }
        }),
      )
      expect(db.query("SELECT session_id, title_key, model_id, model_temperature, model_reasoning_effort, max_checkpoint_window_size FROM session_title_settings").all()).toEqual([
        {
          session_id: "kept",
          title_key: "untitled",
          model_id: "test/alpha",
          model_temperature: null,
          model_reasoning_effort: null,
          max_checkpoint_window_size: null,
        },
      ])
      expect(db.query<{ data: Uint8Array }, []>("SELECT data FROM contents WHERE sha256 = 'digest'").get()!.data).toEqual(
        new Uint8Array(Buffer.from("hello")),
      )
      expect(db.query("SELECT harness_id FROM harness_identity").all()).toHaveLength(1)
      expect(db.query("SELECT count(*) AS n FROM input_receipts").get()).toEqual({ n: 0 })
      expect(db.query("SELECT count(*) AS n FROM history_operations").get()).toEqual({ n: 0 })
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([])
      expect(applyMigrations(db, migrations)).toEqual([])
    } finally {
      db.close()
    }
  })

  test("0048_client_primitives and 0049_remove_artifacts upgrade cleanly from position 47 and rerun as a no-op", () => {
    const path = freshPath("upgrade-47-to-49.db")
    const db = openDatabase(path)
    try {
      const upTo47 = migrations.filter((migration) => migration.position <= 47)
      expect(applyMigrations(db, upTo47)).toHaveLength(47)
      db.run("INSERT INTO contents (sha256, data, format) VALUES ('keep-sha', ?, 'text/plain')", [Buffer.from("keep")])
      db.transaction(() => {
        db.run("PRAGMA defer_foreign_keys = ON")
        db.run(
          `INSERT INTO sessions (id, current_settings_revision, created_at, next_seq)
           VALUES ('s-keep', 'settings:1', 1, 1)`,
        )
        db.run(
          `INSERT INTO session_settings (session_id, revision, title_key, model_id, model_temperature, reasoning_effort, max_checkpoint_window_size, applied_at)
           VALUES ('s-keep', 'settings:1', 'untitled', 'test/alpha', NULL, NULL, NULL, 1)`,
        )
      })()
      // Populate the legacy artifact tables present at migration 47
      db.run(
        `INSERT INTO artifacts (id, kind, source, builtin_type, title, description, current_revision, state_json, state_version, commands_json, network_allowlist_json, created_at, updated_at)
         VALUES ('art-old', 'app', 'custom', NULL, 'Old', '', 1, '{}', 1, '[]', '[]', 1, 1)`,
      )
      db.run(
        `INSERT INTO session_artifacts (session_id, artifact_id, linked_at) VALUES ('s-keep', 'art-old', 1)`,
      )
      db.run(
        `INSERT INTO session_window_state (session_id, is_open, active_target_json, revision, updated_at)
         VALUES ('s-keep', 1, '{"kind":"app","artifactId":"art-old"}', 1, 1)`,
      )

      const applied = applyMigrations(db, migrations)
      expect(applied.map((m) => m.name)).toEqual([
        "0048_client_primitives.sql",
        "0049_remove_artifacts.sql",
        "0050_remove_chat_boundaries.sql",
        "0051_session_lifetime_usage.sql",
        "0052_shared_memory.sql",
        "0053_remove_browser_logins.sql",
        "0054_sender_kind_remote.sql",
        "0055_session_grant_action.sql",
      ])

      const tables = new Set(
        db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => row.name),
      )
      expect(tables.has("session_title_snapshots")).toBe(true)
      expect(tables.has("session_notifications")).toBe(true)
      expect(tables.has("session_stored_contents")).toBe(true)
      expect(tables.has("artifacts")).toBe(false)
      expect(tables.has("artifact_revisions")).toBe(false)
      expect(tables.has("session_artifacts")).toBe(false)
      expect(tables.has("session_window_state")).toBe(false)

      // Existing non-artifact session and content rows remain intact
      expect(db.query<{ id: string }, []>("SELECT id FROM sessions WHERE id = 's-keep'").get()).toEqual({ id: "s-keep" })
      expect(db.query<{ sha256: string }, []>("SELECT sha256 FROM contents WHERE sha256 = 'keep-sha'").get()).toEqual({
        sha256: "keep-sha",
      })
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([])
      expect(applyMigrations(db, migrations)).toEqual([])
    } finally {
      db.close()
    }
  })

  test("the context migrations remove windowless sessions, record causes and agent settings, and drop the checkpoint tables", () => {
    const path = freshPath("context.db")
    const db = openDatabase(path)
    try {
      const earlier = migrations.filter((migration) => migration.position <= 10)
      applyMigrations(db, earlier)
      db.run("INSERT INTO sessions (id, model, created_at, next_seq) VALUES ('old', 'test/alpha', 1, 3)")
      db.run(
        `INSERT INTO turns (session_id, run_id, position, input_id, input_text, model, status, first_seq, started_at, checkpoint_id)
          VALUES ('old', 'r0', 1, 'i0', 'hello', 'test/alpha', 'finished', 1, 1, 'c1')`,
      )
      const beforeCleanup = migrations.filter((migration) => migration.position <= 15)
      applyMigrations(db, beforeCleanup)
      // Rows of every table referencing a session: the windowless session's go, the windowed one's stay.
      for (const id of ["old", "kept"]) {
        if (id === "kept") db.run("INSERT INTO sessions (id, model, created_at, next_seq) VALUES ('kept', 'test/alpha', 1, 3)")
        db.run(`INSERT INTO events (session_id, seq, timestamp, body) VALUES ('${id}', 1, 1, '{}')`)
        db.run(`INSERT INTO session_grants (session_id, position, permission, pattern) VALUES ('${id}', 1, 'edit', '*')`)
        db.run(`INSERT INTO waiting_input (session_id, position, kind, body, created_at) VALUES ('${id}', 1, 'user', '{}', 1)`)
      }
      db.run(
        `INSERT INTO turns (session_id, run_id, position, model, status, first_seq, started_at)
          VALUES ('kept', 'k1', 1, 'test/alpha', 'finished', 1, 1)`,
      )
      db.run("INSERT INTO checkpoint_windows (session_id, position, run_id, harness_instructions, created_at) VALUES ('kept', 1, NULL, 'H', 1)")
      db.run("INSERT INTO api_tokens VALUES ('synthetic-token', 'test', 'synthetic-hash', 1, NULL, NULL)")
      const tokenBefore = db.query("SELECT * FROM api_tokens").all()
      expect(applyMigrations(db, migrations).map((migration) => migration.name)).toEqual(
        migrations.slice(beforeCleanup.length).map((migration) => migration.name),
      )
      for (const table of ["events", "turns", "session_grants", "waiting_input", "checkpoint_windows"]) {
        const ids = db.query<{ session_id: string }, []>(`SELECT DISTINCT session_id FROM ${table}`).all().map((row) => row.session_id)
        expect([table, ids]).toEqual([table, []])
      }
      expect(db.query<{ id: string }, []>("SELECT id FROM sessions").all()).toEqual([])
      expect(db.query("SELECT * FROM api_tokens").all()).toEqual(tokenBefore)
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([])
      expect(readLedger(db).map((entry) => entry.name)).toEqual(migrations.map((migration) => migration.name))

      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
      expect(tables).not.toContain("checkpoints")
      expect(tables).not.toContain("checkpoint_blobs")
      expect(tables).not.toContain("checkpoint_writes")
      expect(tables).toEqual(
        expect.arrayContaining([
          "checkpoint_windows",
          "session_entries",
          "window_entries",
          "model_calls",
          "request_manifests",
          "turn_inputs",
          "contents",
          "waiting_input",
          "context_workflows",
          "attachments",
          "uploads",
        ]),
      )
      const views = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'view'").all().map((row) => row.name)
      expect(views).toEqual(expect.arrayContaining(["window_items", "developer_components", "tool_result_clearings"]))
      const turnColumns = db.query<{ name: string }, []>("PRAGMA table_info(turns)").all().map((row) => row.name)
      expect(turnColumns).not.toContain("checkpoint_id")
      expect(turnColumns).not.toContain("input_id")
      expect(turnColumns).not.toContain("context_item")
      expect(turnColumns).not.toContain("context_trigger")
      expect(turnColumns).toEqual(expect.arrayContaining(["settings_revision", "context_workflow_id", "context_start_item"]))

      const store = new SessionStore(db, join(runDir, "sessions"))
      store.createSession(
        {
          id: "fresh",
          titleKey: "helper",
          model: "test/alpha",
          temperature: 0.5,
          reasoningEffort: null,
          maxCheckpointWindowSize: null,
          permission: { edit: "deny" },
          createdAt: 1,
        },
        null,
      )
      store.conversation.insertWindow("fresh", null, "HARNESS", 1)
      expect(store.getSession("fresh")).toMatchObject({
        titleKey: "helper",
        permission: { edit: "deny" },
      })
      expect(store.titleSettings("fresh")).toEqual({
        helper: {
          model: { id: "test/alpha", temperature: 0.5, reasoningEffort: null },
          maxCheckpointWindowSize: null,
        },
      })
      const turn = {
        selectionRevision: "settings:1",
        membership: [{ kind: "system" as const, inputId: "system:1" }],
        contextWorkflowId: null,
        contextStartItem: null,
      }
      expect(store.turns("kept")).toEqual([])
      store.insertTurn("fresh", { ...turn, runId: "r1", cause: "notification", userMessageIds: [], firstSeq: 2 }, 2)
      store.insertTurn("fresh", { ...turn, runId: "r2", cause: "user", userMessageIds: ["i1", "i2"], firstSeq: 3 }, 3)
      expect(store.turns("fresh")).toMatchObject([
        { runId: "r1", position: 1, cause: "notification", userMessageIds: [] },
        { runId: "r2", position: 2, cause: "user", userMessageIds: ["i1", "i2"] },
      ])
      expect(() => db.run("UPDATE turns SET cause = 'other' WHERE run_id = 'r1'")).toThrow()

      const schemaBefore = db.query("SELECT sql FROM sqlite_master ORDER BY name").all()
      expect(applyMigrations(db, migrations)).toEqual([])
      expect(db.query("SELECT sql FROM sqlite_master ORDER BY name").all()).toEqual(schemaBefore)
      expect(store.getSession("fresh")).not.toBeNull()
      expect(store.getSession("kept")).toBeNull()
    } finally {
      db.close()
    }
  })

  test("migration 0050 copies latest compaction texts onto timeline_entries, removes TIMELINE_ENTRY_REPLACED events, drops chat boundary tables, and reruns as a no-op", () => {
    const path = freshPath("remove-chat-boundaries.db")
    const db = openDatabase(path)
    try {
      const before = migrations.filter((migration) => migration.position < 50)
      applyMigrations(db, before)
      const store = new SessionStore(db, join(runDir, "sessions"))
      store.createSession(
        {
          id: "s1",
          titleKey: "untitled",
          model: "test/alpha",
          temperature: null,
          reasoningEffort: null,
          maxCheckpointWindowSize: null,
          permission: null,
          createdAt: 1,
        },
        null,
      )
      const session = store.getSession("s1")!
      store.conversation.insertWindow("s1", null, "H", 1)
      store.insertTurn(
        "s1",
        {
          runId: "r1",
          cause: "user",
          selectionRevision: session.selectionRevision,
          membership: [{ kind: "user", inputId: "i1" }],
          userMessageIds: ["i1"],
          firstSeq: 2,
          contextWorkflowId: null,
          contextStartItem: null,
        },
        1,
      )
      const item = store.conversation.appendItem(
        "s1",
        1,
        { runId: "r1", title: "untitled", model: "test/alpha", temperature: null, reasoningEffort: null },
        { kind: "user", inputId: "i1", text: "hi", sender: { kind: "token", tokenId: "u", name: "u" } },
      )
      db.run(`INSERT INTO chat_boundaries (session_id, position, run_id) VALUES ('s1', ?, 'r1')`, [item.position])
      db.run(`INSERT INTO chat_boundary_closings (session_id, boundary, run_id, through_item) VALUES ('s1', ?, 'r1', ?)`, [item.position, item.position])
      db.run(
        `INSERT INTO timeline_entries (session_id, number, run_id, kind, fields, resolves, prompt_revision, window_position, created_at)
          VALUES ('s1', 1, 'r1', 'compaction', '{}', '[]', NULL, 1, 1)`,
      )
      db.run(
        `INSERT INTO compaction_texts (session_id, position, number, boundary, run_id, window_position, text, covers, prompt_revision, created_at)
          VALUES ('s1', 1, 1, ?, 'r1', 1, '<user>old</user>', ?, 'rev-old', 1),
                 ('s1', 2, 1, ?, 'r1', 2, '<user>latest</user>', ?, 'rev-new', 2)`,
        [item.position, JSON.stringify([item.position]), item.position, JSON.stringify([item.position])],
      )
      db.run(
        `INSERT INTO events (session_id, seq, timestamp, body)
          VALUES ('s1', 10, 1, '{"type":"TIMELINE_ENTRY","entry":{"number":1,"kind":"compaction","fields":{"Text":"<user>old</user>"},"resolves":[]}}'),
                 ('s1', 11, 2, '{"type":"TIMELINE_ENTRY_REPLACED","number":1,"text":"<user>latest</user>"}')`,
      )
      expect(applyMigrations(db, migrations).map((migration) => migration.name)).toEqual([
        "0050_remove_chat_boundaries.sql",
        "0051_session_lifetime_usage.sql",
        "0052_shared_memory.sql",
        "0053_remove_browser_logins.sql",
        "0054_sender_kind_remote.sql",
        "0055_session_grant_action.sql",
      ])
      expect(
        db
          .query<{ fields: string; window_position: number; prompt_revision: string | null }, []>(
            "SELECT fields, window_position, prompt_revision FROM timeline_entries WHERE session_id = 's1' AND number = 1",
          )
          .get(),
      ).toEqual({
        fields: JSON.stringify({ Text: "<user>latest</user>" }),
        window_position: 2,
        prompt_revision: "rev-new",
      })
      expect(db.query<{ seq: number; type: string }, []>("SELECT seq, json_extract(body, '$.type') AS type FROM events WHERE session_id = 's1' AND seq >= 10 ORDER BY seq").all()).toEqual([
        { seq: 10, type: "TIMELINE_ENTRY" },
      ])
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
      expect(tables).not.toContain("compaction_texts")
      expect(tables).not.toContain("chat_boundary_closings")
      expect(tables).not.toContain("chat_boundaries")
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([])
      expect(applyMigrations(db, migrations)).toEqual([])
    } finally {
      db.close()
    }
  })

  test("0051_session_lifetime_usage upgrades cleanly from position 50 and reruns as a no-op", () => {
    const path = freshPath("upgrade-50-to-51.db")
    const db = openDatabase(path)
    try {
      const upTo50 = migrations.filter((migration) => migration.position <= 50)
      expect(applyMigrations(db, upTo50)).toHaveLength(50)
      const store = new SessionStore(db, join(runDir, "sessions-50"))
      store.createSession(
        {
          id: "s-50",
          titleKey: "untitled",
          model: "test/alpha",
          temperature: null,
          reasoningEffort: null,
          maxCheckpointWindowSize: null,
          permission: null,
          createdAt: 1,
        },
        null,
      )

      const applied = applyMigrations(db, migrations)
      expect(applied.map((m) => m.name)).toEqual([
        "0051_session_lifetime_usage.sql",
        "0052_shared_memory.sql",
        "0053_remove_browser_logins.sql",
        "0054_sender_kind_remote.sql",
        "0055_session_grant_action.sql",
      ])

      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(session_rewound_usage)")
        .all()
        .map((row) => row.name)
      expect(columns).toEqual([
        "session_id",
        "input_tokens",
        "output_tokens",
        "reasoning_tokens",
        "cached_tokens",
        "cache_measured_input_tokens",
        "model_calls",
        "rewind_count",
      ])
      expect(store.conversation.sessionProviderUsage("s-50")).toEqual({
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        cachedTokens: null,
        cacheMeasuredInputTokens: null,
        modelCalls: 0,
        rewindCount: 0,
      })
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([])
      expect(applyMigrations(db, migrations)).toEqual([])
    } finally {
      db.close()
    }
  })

  test("0052_shared_memory upgrades cleanly from position 51 and reruns as a no-op", () => {
    const path = freshPath("upgrade-51-to-52.db")
    const db = openDatabase(path)
    try {
      const upTo51 = migrations.filter((migration) => migration.position <= 51)
      expect(applyMigrations(db, upTo51)).toHaveLength(51)
      const store = new SessionStore(db, join(runDir, "sessions-51"))
      store.createSession(
        {
          id: "s-51",
          titleKey: "untitled",
          model: "test/alpha",
          temperature: null,
          reasoningEffort: null,
          maxCheckpointWindowSize: null,
          permission: null,
          createdAt: 1,
        },
        null,
      )
      store.conversation.insertWindow("s-51", null, "H", 1)

      const applied = applyMigrations(db, migrations)
      expect(applied.map((m) => m.name)).toEqual([
        "0052_shared_memory.sql",
        "0053_remove_browser_logins.sql",
        "0054_sender_kind_remote.sql",
        "0055_session_grant_action.sql",
      ])

      const tables = new Set(
        db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => row.name),
      )
      expect(tables.has("shared_memory_files")).toBe(true)
      expect(tables.has("shared_memory_revisions")).toBe(true)
      expect(tables.has("shared_memory_state")).toBe(true)
      expect(tables.has("session_memory_views")).toBe(true)
      expect(
        db.query<{ id: number; head_revision: number; last_verified_revision: number; last_verified_at: number | null }, []>(
          "SELECT id, head_revision, last_verified_revision, last_verified_at FROM shared_memory_state",
        ).all(),
      ).toEqual([{ id: 1, head_revision: 0, last_verified_revision: 0, last_verified_at: null }])
      expect(
        db.query<{ memory_dirty: number }, []>("SELECT memory_dirty FROM checkpoint_windows WHERE session_id = 's-51' AND position = 1").get(),
      ).toEqual({ memory_dirty: 0 })
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([])
      expect(applyMigrations(db, migrations)).toEqual([])
    } finally {
      db.close()
    }
  })

  test("status reads without writing and reports pending migrations", () => {
    const absent = freshPath("absent.db")
    expect(readMigrationStatus(openDatabaseReadonly(absent), migrations).pending).toHaveLength(migrations.length)
    expect(existsSync(absent)).toBe(false)

    const path = freshPath("status.db")
    openDatabase(path).close()
    const readonly = openDatabaseReadonly(path)!
    try {
      expect(readMigrationStatus(readonly, migrations).pending).toHaveLength(migrations.length)
    } finally {
      readonly.close()
    }
  })

  test("status reports applied and pending migrations of a migrated database", () => {
    const path = freshPath("applied.db")
    const first = migrations.slice(0, 1)
    const extended = discoverMigrations([
      ...migrationFiles,
      { file: `${String(migrations.length + 1).padStart(4, "0")}_extra.sql`, sql: "CREATE TABLE extra (x INTEGER);" },
    ])
    const db = openDatabase(path)
    try {
      applyMigrations(db, first)
    } finally {
      db.close()
    }
    const before = readFileSync(path)
    const readonly = openDatabaseReadonly(path)!
    try {
      const status = readMigrationStatus(readonly, extended)
      expect(status.applied.map((entry) => entry.name)).toEqual(first.map((m) => m.name))
      expect(status.pending.map((m) => m.name)).toEqual(extended.slice(1).map((m) => m.name))
    } finally {
      readonly.close()
    }
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  const migrated = () => {
    const path = freshPath("ledger.db")
    const db = openDatabase(path)
    applyMigrations(db, migrations)
    return db
  }

  test("refuses a ledger with a changed checksum", () => {
    const db = migrated()
    try {
      db.run("UPDATE schema_migrations SET sha256 = ? WHERE position = 1", ["0".repeat(64)])
      expect(kindOf(() => applyMigrations(db, migrations))).toBe("drift")
      expect(kindOf(() => readMigrationStatus(db, migrations))).toBe("drift")
    } finally {
      db.close()
    }
  })

  test("refuses a ledger with a gap", () => {
    const db = migrated()
    try {
      db.run("UPDATE schema_migrations SET position = 2 WHERE position = 1")
      expect(kindOf(() => applyMigrations(db, migrations))).toBe("gap")
    } finally {
      db.close()
    }
  })

  test("refuses a ledger with a duplicate", () => {
    const db = migrated()
    try {
      db.run(
        "INSERT INTO schema_migrations (position, name, sha256, applied_at) SELECT position, name, sha256, applied_at FROM schema_migrations WHERE position = 1",
      )
      expect(kindOf(() => applyMigrations(db, migrations))).toBe("duplicate")
    } finally {
      db.close()
    }
  })

  test("a failing migration leaves no partial schema or ledger row", () => {
    const db = openDatabase(freshPath("failing.db"))
    try {
      const failing = discoverMigrations([
        { file: "0001_ok.sql", sql: "CREATE TABLE ok (x INTEGER);" },
        { file: "0002_bad.sql", sql: "CREATE TABLE half (x INTEGER); INSERT INTO missing VALUES (1);" },
      ])
      expect(kindOf(() => applyMigrations(db, failing))).toBe("failed")
      expect(readLedger(db).map((entry) => entry.name)).toEqual(["0001_ok.sql"])
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'half'").get()).toBeNull()
    } finally {
      db.close()
    }
  })
})

describe("database dump", () => {
  let source: string
  let writer: ReturnType<typeof Bun.spawn> | undefined

  beforeAll(() => {
    source = freshPath("live.db")
    const db = openDatabase(source)
    db.run("CREATE TABLE rows (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
    db.close()
  })

  afterAll(() => writer?.kill())

  /** Waits under a deadline for the writer to commit at least `count` rows. */
  const committedAtLeast = async (count: number) => {
    const deadline = Date.now() + 10_000
    const reader = new Database(source, { readonly: true })
    try {
      while (Date.now() < deadline) {
        const row = reader.query<{ n: number }, []>("SELECT count(*) AS n FROM rows").get()
        if ((row?.n ?? 0) >= count) return row!.n
        await Bun.sleep(10)
      }
    } finally {
      reader.close()
    }
    throw new Error(`the writer did not commit ${count} rows within 10 seconds`)
  }

  test("copies a live WAL database being written, leaving no temporary file", async () => {
    const script = `
      import { Database } from "bun:sqlite"
      const db = new Database(${JSON.stringify(source)})
      db.run("PRAGMA journal_mode = WAL")
      db.run("PRAGMA busy_timeout = 5000")
      const insert = db.query("INSERT INTO rows (body) VALUES (?)")
      for (;;) { insert.run("x".repeat(512)); await Bun.sleep(1) }
    `
    writer = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "inherit" })
    const before = await committedAtLeast(200)

    const destination = freshPath("copy.db")
    dumpDatabase(source, destination)
    expect(statSync(destination).mode & 0o777).toBe(0o600)
    writer.kill()
    await writer.exited

    const copy = new Database(destination, { readonly: true })
    try {
      expect(copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check).toBe("ok")
      const copied = copy.query<{ n: number }, []>("SELECT count(*) AS n FROM rows").get()!.n
      expect(copied).toBeGreaterThanOrEqual(before)
      const ids = copy.query<{ id: number }, []>("SELECT id FROM rows ORDER BY id").all().map((row) => row.id)
      expect(ids).toEqual(Array.from({ length: copied }, (_, index) => index + 1))
    } finally {
      copy.close()
    }
    expect(readdirSync(runDir).filter((name) => name.includes(".tmp-"))).toEqual([])
  })

  test("a failed dump leaves an existing destination unchanged and no temporary file", () => {
    const notDatabase = freshPath("not-a-database")
    writeFileSync(notDatabase, "this is not an SQLite database, only text long enough to read".repeat(10))
    const destination = freshPath("existing.db")
    writeFileSync(destination, "previous dump")
    expect(() => dumpDatabase(notDatabase, destination)).toThrow()
    expect(readFileSync(destination, "utf8")).toBe("previous dump")
    expect(readdirSync(runDir).filter((name) => name.includes(".tmp-"))).toEqual([])
  })

  test("a dump that fails after copying leaves an existing destination unchanged", () => {
    const locked = freshPath("locked")
    mkdirSync(locked)
    const destination = join(locked, "existing.db")
    writeFileSync(destination, "previous dump")
    chmodSync(locked, 0o300)
    try {
      expect(() => dumpDatabase(source, destination)).toThrow()
    } finally {
      chmodSync(locked, 0o700)
    }
    expect(readFileSync(destination, "utf8")).toBe("previous dump")
    expect(readdirSync(locked)).toEqual(["existing.db"])
  })

  test("a dump whose rename fails removes its temporary copy and leaves the destination", () => {
    const parent = freshPath("parent")
    mkdirSync(parent)
    const destination = join(parent, "occupied")
    mkdirSync(destination)
    writeFileSync(join(destination, "kept"), "kept")
    expect(() => dumpDatabase(source, destination)).toThrow()
      expect(readdirSync(parent)).toEqual(["occupied"])
    expect(readFileSync(join(destination, "kept"), "utf8")).toBe("kept")
  })
})

describe("0053_remove_browser_logins migration", () => {
  test("normalizes persisted login senders across events, contents, and waiting_input, drops browser login tables, and reruns as a no-op", () => {
    const db = openDatabase(freshPath("0053-logins.db"))
    try {
      const before53 = migrations.filter((m) => m.position < 53)
      applyMigrations(db, before53)

      // Seed active API token, session, browser login rows, and persisted login senders across all three tables.
      const token = createApiToken(db, "keep-me", 100)
      expect(token.ok).toBe(true)
      db.run("INSERT INTO logins (id, github_user_id, created_at) VALUES ('login-1', 42, 100)")
      db.run("INSERT INTO access_tokens (token_hash, login_id, expires_at) VALUES ('ahash', 'login-1', 200)")
      db.run("INSERT INTO refresh_tokens (token_hash, login_id, issued_at, expires_at) VALUES ('rhash', 'login-1', 100, 300)")

      const store = new SessionStore(db, freshPath("0053-sessions"))
      store.createSession(
        {
          id: "s1",
          titleKey: "untitled",
          model: "test/alpha",
          temperature: null,
          reasoningEffort: null,
          maxCheckpointWindowSize: null,
          permission: null,
          createdAt: 100,
        },
        null,
      )

      db.run(
        `INSERT INTO events (session_id, seq, timestamp, body) VALUES (?, ?, ?, ?)`,
        [
          "s1",
          10,
          101,
          JSON.stringify({
            type: "INPUT_WAITING",
            inputId: "in-1",
            text: "hello",
            mode: "steer",
            sender: { kind: "login", loginId: "login-1" },
          }),
        ],
      )
      const contentJson = JSON.stringify({
        kind: "user",
        inputId: "in-1",
        text: "hello",
        sender: { kind: "login", loginId: "login-1" },
      })
      db.run(
        `INSERT INTO contents (sha256, data, format) VALUES (?, ?, ?)`,
        ["c-1", Buffer.from(contentJson, "utf8"), "application/json"],
      )
      db.run(
        `INSERT INTO waiting_input (session_id, position, input_id, kind, body, delivery_metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          "s1",
          1,
          "in-2",
          "user",
          JSON.stringify({
            kind: "user",
            inputId: "in-2",
            text: "queued",
            mode: "queue",
            sender: { kind: "login", loginId: "login-1" },
          }),
          "{}",
          103,
        ],
      )

      const applied53 = applyMigrations(db, migrations.filter((m) => m.position <= 53))
      expect(applied53.map((m) => m.name)).toEqual(["0053_remove_browser_logins.sql"])
      // Clean no-op rerun at position 53.
      expect(applyMigrations(db, migrations.filter((m) => m.position <= 53))).toEqual([])

      // Legacy login tables dropped; api_tokens and harness_identity preserved.
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name)
      expect(tables).not.toContain("access_tokens")
      expect(tables).not.toContain("refresh_tokens")
      expect(tables).not.toContain("logins")
      expect(tables).toContain("api_tokens")
      expect(tables).toContain("harness_identity")
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM api_tokens WHERE name = 'keep-me'").get()?.n).toBe(1)

      // 0053 normalized browser-login senders to relay; 0054 upgrades relay senders to protocol v3 remote senders.
      const evRow53 = db.query<{ body: string }, []>("SELECT body FROM events WHERE session_id = 's1' AND seq = 10").get()!
      expect(JSON.parse(evRow53.body).sender).toEqual({ kind: "relay", relayId: "login-1", label: "browser" })

      // Also seed a relay sender carrying connectionName to verify 0054 preserves it.
      db.run(
        `INSERT INTO events (session_id, seq, timestamp, body) VALUES ('s1', 11, 104, ?)`,
        [
          JSON.stringify({
            type: "INPUT_WAITING",
            inputId: "in-3",
            text: "via relay",
            mode: "steer",
            sender: { kind: "relay", relayId: "r-1", connectionName: "run-an-agent", label: "Ashe" },
          }),
        ],
      )

      const applied54 = applyMigrations(db, migrations)
      expect(applied54.map((m) => m.name)).toEqual([
        "0054_sender_kind_remote.sql",
        "0055_session_grant_action.sql",
      ])
      // Clean no-op rerun.
      expect(applyMigrations(db, migrations)).toEqual([])

      const evRow = db.query<{ body: string }, []>("SELECT body FROM events WHERE session_id = 's1' AND seq = 10").get()!
      const evBody = JSON.parse(evRow.body)
      expect(evBody.sender).toEqual({ kind: "remote", remoteId: "login-1", label: "browser" })
      expect(Schema.decodeUnknownExit(SessionEventBody)(evBody)._tag).toBe("Success")

      const evRowWithConn = db.query<{ body: string }, []>("SELECT body FROM events WHERE session_id = 's1' AND seq = 11").get()!
      const evBodyWithConn = JSON.parse(evRowWithConn.body)
      expect(evBodyWithConn.sender).toEqual({ kind: "remote", remoteId: "r-1", connectionName: "run-an-agent", label: "Ashe" })
      expect(Schema.decodeUnknownExit(SessionEventBody)(evBodyWithConn)._tag).toBe("Success")

      const contentRow = db.query<{ data: Uint8Array }, []>("SELECT data FROM contents WHERE sha256 = 'c-1'").get()!
      const parsedContent = JSON.parse(Buffer.from(contentRow.data).toString("utf8"))
      expect(parsedContent.sender).toEqual({ kind: "remote", remoteId: "login-1", label: "browser" })

      const waitRow = db.query<{ body: string }, []>("SELECT body FROM waiting_input WHERE session_id = 's1' AND position = 1").get()!
      const parsedWait = JSON.parse(waitRow.body)
      expect(parsedWait.sender).toEqual({ kind: "remote", remoteId: "login-1", label: "browser" })
    } finally {
      db.close()
    }
  })
})
