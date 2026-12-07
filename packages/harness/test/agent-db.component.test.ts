import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AgentDbError } from "../src/agent-dbs/sql.ts"
import { AgentDbStore } from "../src/agent-dbs/store.ts"
import { dumpDatabase } from "@ashe-agent/platform/store/dump"
import { AgentHarness, callTools, say } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"
import { memoryTelemetry, offCatalog } from "./support/telemetry.ts"

const callTool = (name: string, args: unknown) => callTools([{ name, args }])

const toolResultsOf = (h: AgentHarness, sessionId: string) =>
  h
    .events(sessionId)
    .map((entry) => entry.event)
    .filter(
      (event): event is Extract<typeof event, { type: "TOOL_CALL_RESULT" }> => event.type === "TOOL_CALL_RESULT",
    )

const lastToolOutput = (h: AgentHarness, sessionId: string) => {
  const results = toolResultsOf(h, sessionId)
  return results[results.length - 1]
}

describe("agent SQLite databases and db_* tools", () => {
  test("read-only operations never create missing directories or files, and db_execute/db_schema/db_query/db_list/db_delete work end-to-end", async () => {
    const h = new AgentHarness()
    try {
      const id = h.create()
      const agentDbsDir = join(h.dir, "agent-dbs")

      // db_list on absent dir returns empty without creating directory.
      h.model.next(callTool("db_list", {}), say("Listed"))
      h.input(id, "list dbs")
      await h.turnsEnded(id, 1)
      expect(existsSync(agentDbsDir)).toBe(false)
      expect(JSON.parse(lastToolOutput(h, id)!.content)).toEqual({ databases: [] })

      // db_schema and db_query fail with agent_db_not_found without creating any file.
      h.model.next(callTool("db_schema", { name: "chess" }), say("No schema"))
      h.input(id, "schema missing")
      await h.turnsEnded(id, 2)
      expect(lastToolOutput(h, id)!.outcome).toBe("failed")
      expect(lastToolOutput(h, id)!.content).toContain("agent_db_not_found")
      expect(existsSync(agentDbsDir)).toBe(false)

      h.model.next(callTool("db_query", { name: "chess", sql: "SELECT 1" }), say("No query"))
      h.input(id, "query missing")
      await h.turnsEnded(id, 3)
      expect(lastToolOutput(h, id)!.outcome).toBe("failed")
      expect(lastToolOutput(h, id)!.content).toContain("agent_db_not_found")
      expect(existsSync(agentDbsDir)).toBe(false)

      // db_execute creates DB with 0700 dir and 0600 file and runs atomic batch with positional + named params.
      h.model.next(
        callTool("db_execute", {
          name: "chess",
          statements: [
            {
              sql: "CREATE TABLE players (id INTEGER PRIMARY KEY, handle TEXT NOT NULL UNIQUE)",
            },
            {
              sql: "CREATE TABLE games (id INTEGER PRIMARY KEY, player_id INTEGER NOT NULL REFERENCES players(id), result TEXT NOT NULL)",
            },
            {
              sql: "CREATE INDEX idx_games_player ON games(player_id)",
            },
            {
              sql: "CREATE VIEW recent_games AS SELECT g.id, p.handle, g.result FROM games g JOIN players p ON p.id = g.player_id",
            },
            {
              sql: "INSERT INTO players (handle) VALUES (?)",
              params: ["ashe"],
            },
            {
              sql: "INSERT INTO games (player_id, result) VALUES (:pid, :res)",
              params: { pid: 1, res: "win" },
            },
          ],
        }),
        say("Created chess db"),
      )
      h.input(id, "create chess db")
      await h.turnsEnded(id, 4)
      expect(lastToolOutput(h, id)!.outcome).toBe("success")
      const execResult = JSON.parse(lastToolOutput(h, id)!.content)
      expect(execResult.created).toBe(true)
      expect(execResult.results).toHaveLength(6)
      expect(statSync(agentDbsDir).mode & 0o777).toBe(0o700)
      expect(statSync(join(agentDbsDir, "chess.db")).mode & 0o777).toBe(0o600)

      // db_list reports size, user table count, and updatedAt.
      h.model.next(callTool("db_list", {}), say("Listed"))
      h.input(id, "list again")
      await h.turnsEnded(id, 5)
      const listed = JSON.parse(lastToolOutput(h, id)!.content)
      expect(listed.databases).toHaveLength(1)
      expect(listed.databases[0]).toMatchObject({ name: "chess", tableCount: 2 })
      expect(listed.databases[0].bytes).toBeGreaterThan(0)
      expect(listed.databases[0].updatedAt).toBeGreaterThan(0)

      // db_schema returns tables, columns, indexes, views, and foreign keys.
      h.model.next(callTool("db_schema", { name: "chess" }), say("Schema"))
      h.input(id, "schema")
      await h.turnsEnded(id, 6)
      const schema = JSON.parse(lastToolOutput(h, id)!.content)
      expect(schema.tables.map((t: { name: string }) => t.name)).toEqual(["games", "players"])
      const gamesTable = schema.tables.find((t: { name: string }) => t.name === "games")
      expect(gamesTable.columns.map((c: { name: string }) => c.name)).toEqual(["id", "player_id", "result"])
      expect(gamesTable.indexes.some((i: { name: string }) => i.name === "idx_games_player")).toBe(true)
      expect(gamesTable.foreignKeys).toEqual([
        expect.objectContaining({ table: "players", from: "player_id", to: "id" }),
      ])
      expect(schema.views.map((v: { name: string }) => v.name)).toEqual(["recent_games"])

      // db_query executes parameterized read query.
      h.model.next(
        callTool("db_query", {
          name: "chess",
          sql: "SELECT handle, result FROM recent_games WHERE handle = :handle",
          params: { handle: "ashe" },
        }),
        say("Queried"),
      )
      h.input(id, "query")
      await h.turnsEnded(id, 7)
      expect(JSON.parse(lastToolOutput(h, id)!.content)).toEqual({
        name: "chess",
        columns: ["handle", "result"],
        rows: [{ handle: "ashe", result: "win" }],
        truncated: false,
      })

      // Internal AgentDbStore on SessionHub shares the exact same boundary.
      const internal = h.hub.agentDbs.query("chess", "SELECT COUNT(*) AS n FROM games")
      expect(internal.rows).toEqual([{ n: 1 }])

      // db_delete removes database and its -wal/-shm sidecars cleanly.
      h.model.next(callTool("db_delete", { name: "chess" }), say("Deleted"))
      h.input(id, "delete chess")
      await h.turnsEnded(id, 8)
      expect(JSON.parse(lastToolOutput(h, id)!.content)).toEqual({ name: "chess", deleted: true })
      expect(existsSync(join(agentDbsDir, "chess.db"))).toBe(false)
      expect(existsSync(join(agentDbsDir, "chess.db-wal"))).toBe(false)
      expect(existsSync(join(agentDbsDir, "chess.db-shm"))).toBe(false)

      // Deleting an already-absent database fails with agent_db_not_found.
      h.model.next(callTool("db_delete", { name: "chess" }), say("Missing"))
      h.input(id, "delete missing")
      await h.turnsEnded(id, 9)
      expect(lastToolOutput(h, id)!.outcome).toBe("failed")
      expect(lastToolOutput(h, id)!.content).toContain("agent_db_not_found")
    } finally {
      await h.cleanup()
    }
  })

  test("enforces atomic rollback on batch error, SQLITE_FULL cap rollback, cleanup of failed initial creation, DB count ceiling, and query row/byte truncation", async () => {
    const h = new AgentHarness({
      agentDbOptions: {
        maxDatabases: 1,
        maxBytesPerDb: 16 * 1024, // 4 pages (16 KiB)
        maxQueryRows: 2,
        maxResultBytes: 180,
      },
    })
    try {
      const store = h.hub.agentDbs

      // Failed initial creating db_execute cleans up newly created file and does not consume maxDatabases.
      expect(() =>
        store.execute("broken", [
          { sql: "CREATE TABLE t (id INTEGER PRIMARY KEY)" },
          { sql: "INSERT INTO nonexistent VALUES (1)" },
        ]),
      ).toThrow(AgentDbError)
      expect(existsSync(join(h.dir, "agent-dbs", "broken.db"))).toBe(false)
      expect(store.list()).toEqual([])

      // Create valid database (uses the 1 allowed slot).
      store.execute("notes", [
        { sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)" },
        { sql: "INSERT INTO items (body) VALUES (?)", params: ["first"] },
      ])

      // Second database refused by maxDatabases.
      try {
        store.execute("second", [{ sql: "CREATE TABLE x (id INTEGER PRIMARY KEY)" }])
        throw new Error("expected agent_db_limit_exceeded")
      } catch (error) {
        expect(error).toBeInstanceOf(AgentDbError)
        expect((error as AgentDbError).code).toBe("agent_db_limit_exceeded")
      }
      expect(existsSync(join(h.dir, "agent-dbs", "second.db"))).toBe(false)

      // Batch error rolls back prior statements atomically.
      expect(() =>
        store.execute("notes", [
          { sql: "INSERT INTO items (body) VALUES (?)", params: ["second-should-rollback"] },
          { sql: "INSERT INTO items (id, body) VALUES (1, 'duplicate-pk')" },
        ]),
      ).toThrow(AgentDbError)
      expect(store.query("notes", "SELECT body FROM items ORDER BY id").rows).toEqual([{ body: "first" }])

      // Exceeding maxBytesPerDb triggers SQLITE_FULL -> mapped to agent_db_limit_exceeded cleanly without rollback crash.
      const hugePayload = "x".repeat(32 * 1024)
      try {
        store.execute("notes", [
          { sql: "INSERT INTO items (body) VALUES (?)", params: ["pre-full"] },
          { sql: "INSERT INTO items (body) VALUES (?)", params: [hugePayload] },
        ])
        throw new Error("expected agent_db_limit_exceeded")
      } catch (error) {
        expect(error).toBeInstanceOf(AgentDbError)
        expect((error as AgentDbError).code).toBe("agent_db_limit_exceeded")
      }
      // Prior row in that failed batch must also be rolled back.
      expect(store.query("notes", "SELECT body FROM items ORDER BY id").rows).toEqual([{ body: "first" }])

      // Row truncation (maxQueryRows = 2).
      store.execute("notes", [
        { sql: "INSERT INTO items (body) VALUES (?)", params: ["a"] },
        { sql: "INSERT INTO items (body) VALUES (?)", params: ["b"] },
      ])
      const rowCapped = store.query("notes", "SELECT id, body FROM items ORDER BY id")
      expect(rowCapped.rows).toHaveLength(2)
      expect(rowCapped.truncated).toBe(true)

      // Result byte truncation (maxResultBytes = 180) enforced on both store and db_query tool output.
      store.execute("notes", [{ sql: "INSERT INTO items (body) VALUES (?)", params: ["z".repeat(150)] }])
      const byteCapped = store.query("notes", "SELECT id, body FROM items ORDER BY id DESC")
      expect(byteCapped.truncated).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(byteCapped), "utf8")).toBeLessThanOrEqual(180)

      const sessionId = h.create()
      h.model.next(
        callTool("db_query", { name: "notes", sql: "SELECT id, body FROM items ORDER BY id DESC" }),
        say("Capped"),
      )
      h.input(sessionId, "query capped")
      await h.turnsEnded(sessionId, 1)
      const toolOut = lastToolOutput(h, sessionId)!
      expect(toolOut.outcome).toBe("success")
      expect(Buffer.byteLength(toolOut.content, "utf8")).toBeLessThanOrEqual(180)
      expect(JSON.parse(toolOut.content).truncated).toBe(true)

      // Exact byte ceiling boundary accounts for `"truncated":false` (5 bytes vs 4 for `true`).
      const exactRow = { x: "1234567890" }
      const exactUntruncatedBytes = Buffer.byteLength(
        JSON.stringify({ name: "notes", columns: ["x"], rows: [exactRow], truncated: false }),
        "utf8",
      )
      const tightStore = new AgentDbStore({
        dir: store.dir,
        maxResultBytes: exactUntruncatedBytes - 1,
      })
      const oneShort = tightStore.query("notes", "SELECT '1234567890' AS x")
      expect(oneShort.truncated).toBe(true)
      expect(oneShort.rows).toEqual([])
      expect(Buffer.byteLength(JSON.stringify(oneShort), "utf8")).toBeLessThanOrEqual(exactUntruncatedBytes - 1)

      const exactStore = new AgentDbStore({
        dir: store.dir,
        maxResultBytes: exactUntruncatedBytes,
      })
      const exactFit = exactStore.query("notes", "SELECT '1234567890' AS x")
      expect(exactFit.truncated).toBe(false)
      expect(exactFit.rows).toEqual([exactRow])
      expect(Buffer.byteLength(JSON.stringify(exactFit), "utf8")).toBe(exactUntruncatedBytes)
    } finally {
      await h.cleanup()
    }
  })

  test("read-only operations open restored delete-mode VACUUM INTO dumps cleanly and refuse symlinks", async () => {
    const h = new AgentHarness()
    try {
      const store = h.hub.agentDbs
      store.execute("live", [
        { sql: "CREATE TABLE scores (id INTEGER PRIMARY KEY, score INTEGER NOT NULL)" },
        { sql: "INSERT INTO scores (score) VALUES (42)" },
      ])

      // Produce a VACUUM INTO copy (journal_mode = delete) and place it as restored.db.
      const restoredPath = join(h.dir, "agent-dbs", "restored.db")
      dumpDatabase(join(h.dir, "agent-dbs", "live.db"), restoredPath)
      const checkDb = new Database(restoredPath, { readonly: true })
      expect(checkDb.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("delete")
      checkDb.close()

      // list, schema, and query must all succeed read-only on delete-mode dump without throwing readonly write error.
      expect(store.list().map((d) => d.name)).toEqual(["live", "restored"])
      expect(store.schema("restored").tables.map((t) => t.name)).toEqual(["scores"])
      expect(store.query("restored", "SELECT score FROM scores").rows).toEqual([{ score: 42 }])

      // Symlinked DB file is refused.
      const outside = join(h.dir, "outside.db")
      writeFileSync(outside, "")
      symlinkSync(outside, join(h.dir, "agent-dbs", "evil.db"))
      expect(() => store.query("evil", "SELECT 1")).toThrow(AgentDbError)
      expect(() => store.list()).toThrow(AgentDbError)
      expect(() => store.delete("evil")).toThrow(AgentDbError)
    } finally {
      await h.cleanup()
    }
  })

  test("enforces db permissions before TOOL_EXECUTION_STARTED and leaves agent-dbs untouched across session fork and rewind", async () => {
    const h = new AgentHarness({
      permission: {
        db: {
          list: "allow",
          "read:chess": "allow",
          "write:chess": "allow",
          "write:locked": "deny",
          "delete:chess": "ask",
        },
      },
    })
    try {
      const id = h.create()

      // Denied write:locked must never emit TOOL_EXECUTION_STARTED.
      h.model.next(
        callTool("db_execute", { name: "locked", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY)" }),
        say("Denied"),
      )
      h.input(id, "write locked")
      await h.turnsEnded(id, 1)
      expect(lastToolOutput(h, id)!.outcome).toBe("failed")
      expect(lastToolOutput(h, id)!.content).toContain("denied")
      expect(h.types(id).filter((t) => t === "TOOL_EXECUTION_STARTED")).toHaveLength(0)
      expect(existsSync(join(h.dir, "agent-dbs", "locked.db"))).toBe(false)

      // Allowed write:chess creates data, then fork & rewind preserve it completely.
      h.model.next(
        callTool("db_execute", {
          name: "chess",
          statements: [
            { sql: "CREATE TABLE moves (id INTEGER PRIMARY KEY, uci TEXT NOT NULL)" },
            { sql: "INSERT INTO moves (uci) VALUES ('e2e4')" },
          ],
        }),
        say("Played e2e4"),
      )
      h.input(id, "play move")
      await h.turnsEnded(id, 2)
      expect(h.types(id).filter((t) => t === "TOOL_EXECUTION_STARTED")).toHaveLength(1)

      const turn2 = h.hub.store.turns(id)[1]!
      const forked = h.hub.fork(id, turn2.runId)
      expect(forked.id).not.toBe(id)
      expect(h.hub.agentDbs.query("chess", "SELECT uci FROM moves").rows).toEqual([{ uci: "e2e4" }])

      h.model.next(say("Rewound turn"))
      await h.hub.rewind(id, turn2.runId, undefined, h.sender)
      await h.turnsEnded(id, 2)
      expect(h.hub.agentDbs.query("chess", "SELECT uci FROM moves").rows).toEqual([{ uci: "e2e4" }])

      // Asked delete:chess prompts permission before TOOL_EXECUTION_STARTED and executes only after allow.
      const startedBeforeAsk = h.types(id).filter((t) => t === "TOOL_EXECUTION_STARTED").length
      const endedBeforeAsk = h.types(id).filter((t) => t === "RUN_FINISHED" || t === "RUN_ERROR").length
      h.model.next(callTool("db_delete", { name: "chess" }), say("Deleted after approval"))
      h.input(id, "delete chess")
      const ask = await waitFor("db delete permission ask", () =>
        h
          .events(id)
          .map((e) => e.event)
          .find(
            (e): e is Extract<typeof e, { type: "PERMISSION_REQUESTED" }> =>
              e.type === "PERMISSION_REQUESTED" && e.permission === "db",
          ),
      )
      expect(ask.subjects).toEqual(["delete:chess"])
      // Still no new TOOL_EXECUTION_STARTED for this call while ask is pending.
      expect(h.types(id).filter((t) => t === "TOOL_EXECUTION_STARTED")).toHaveLength(startedBeforeAsk)
      h.answer(id, ask.requestId, "once")
      await h.turnsEnded(id, endedBeforeAsk + 1)
      expect(existsSync(join(h.dir, "agent-dbs", "chess.db"))).toBe(false)
    } finally {
      await h.cleanup()
    }
  })

  test("rejects statically forbidden SQL in prepare() before prompting under ask rules or emitting TOOL_EXECUTION_STARTED", async () => {
    const h = new AgentHarness({
      permission: {
        db: "ask",
      },
    })
    try {
      const id = h.create()

      h.model.next(
        callTool("db_query", { name: "chess", sql: "DELETE FROM moves" }),
        say("Query rejected"),
      )
      h.input(id, "bad query")
      await h.turnsEnded(id, 1)
      expect(lastToolOutput(h, id)!.outcome).toBe("failed")
      expect(lastToolOutput(h, id)!.content).toContain("agent_db_forbidden_sql")
      expect(h.types(id).filter((t) => t === "PERMISSION_REQUESTED")).toHaveLength(0)
      expect(h.types(id).filter((t) => t === "TOOL_EXECUTION_STARTED")).toHaveLength(0)

      h.model.next(
        callTool("db_execute", { name: "chess", sql: "ATTACH DATABASE '/tmp/x.db' AS x" }),
        say("Execute rejected"),
      )
      h.input(id, "bad execute")
      await h.turnsEnded(id, 2)
      expect(lastToolOutput(h, id)!.outcome).toBe("failed")
      expect(lastToolOutput(h, id)!.content).toContain("agent_db_forbidden_sql")
      expect(h.types(id).filter((t) => t === "PERMISSION_REQUESTED")).toHaveLength(0)
      expect(h.types(id).filter((t) => t === "TOOL_EXECUTION_STARTED")).toHaveLength(0)
    } finally {
      await h.cleanup()
    }
  })

  test("emits bounded low-cardinality telemetry spans and metrics matching the catalog without dynamic database names or SQL text", async () => {
    const telemetry = memoryTelemetry()
    const h = new AgentHarness()
    try {
      h.hub.agentDbs.execute("secret-chess-name", [
        { sql: "CREATE TABLE notes (secret TEXT)" },
        { sql: "INSERT INTO notes VALUES ('top-secret-value')" },
      ])
      h.hub.agentDbs.query("secret-chess-name", "SELECT secret FROM notes")
      expect(() => h.hub.agentDbs.query("secret-chess-name", "PRAGMA user_version")).toThrow(AgentDbError)

      const dbSpans = telemetry.spans().filter((s) => s.name === "ashe_agent.agent_db.operation")
      expect(dbSpans).toHaveLength(3)
      expect(dbSpans.map((s) => s.attributes["ashe_agent.agent_db.operation"])).toEqual(["execute", "query", "query"])
      expect(dbSpans[2]!.attributes["error.type"]).toBe("agent_db_forbidden_sql")
      for (const span of dbSpans) {
        const serialized = JSON.stringify(span.attributes)
        expect(serialized).not.toContain("secret-chess-name")
        expect(serialized).not.toContain("top-secret-value")
        expect(serialized).not.toContain("PRAGMA")
      }
      const resourceMetrics = await telemetry.metrics()
      const metricNames = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.map((m) => m.descriptor.name))
      expect(metricNames).toContain("ashe_agent.agent_db.duration")
      expect(await offCatalog(telemetry)).toEqual([])
    } finally {
      await h.cleanup()
      await telemetry.stop()
    }
  })
})
