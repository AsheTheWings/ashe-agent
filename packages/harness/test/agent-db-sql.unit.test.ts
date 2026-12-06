import { describe, expect, test } from "bun:test"
import {
  AgentDbError,
  agentDbPermissionSubject,
  isValidAgentDbName,
  validateAgentDbName,
  validateAgentSql,
} from "../src/agent-dbs/sql.ts"

describe("agent database name validation and permission subjects", () => {
  test("accepts valid 1 to 64 char lowercase alphanumeric and internal hyphen names", () => {
    const valid = [
      "a",
      "0",
      "chess",
      "chess-2026",
      "my-long-horizon-state-1",
      "a".repeat(64),
      `a${"b-".repeat(31)}c`,
    ]
    for (const name of valid) {
      expect(isValidAgentDbName(name)).toBe(true)
      expect(validateAgentDbName(name)).toBe(name)
    }
  })

  test("refuses invalid, uppercase, traversal, leading/trailing hyphen, or overlong names", () => {
    const invalid = [
      "",
      "-chess",
      "chess-",
      "Chess",
      "chess_db",
      "chess.db",
      "../chess",
      "a/b",
      "a\\b",
      "chess db",
      "a".repeat(65),
      ".",
      "..",
      "\0chess",
    ]
    for (const name of invalid) {
      expect(isValidAgentDbName(name)).toBe(false)
      expect(() => validateAgentDbName(name)).toThrow(AgentDbError)
      try {
        validateAgentDbName(name)
      } catch (error) {
        expect(error).toBeInstanceOf(AgentDbError)
        expect((error as AgentDbError).code).toBe("agent_db_invalid_name")
      }
    }
  })

  test("formats permission subjects for list, read, write, and delete", () => {
    expect(agentDbPermissionSubject("list")).toBe("list")
    expect(agentDbPermissionSubject("read", "chess")).toBe("read:chess")
    expect(agentDbPermissionSubject("write", "chess")).toBe("write:chess")
    expect(agentDbPermissionSubject("delete", "chess")).toBe("delete:chess")
    expect(() => agentDbPermissionSubject("read", "../bad")).toThrow(AgentDbError)
  })
})

describe("agent SQL containment validator", () => {
  test("allows single valid SELECT, WITH, and VALUES queries with comments and optional trailing semicolon", () => {
    const allowed = [
      "SELECT 1",
      "SELECT 1;",
      "  -- leading comment\nSELECT * FROM games WHERE status = 'END' /* block */ ; -- trailing",
      "WITH ranked AS (SELECT id, CASE WHEN score > 10 THEN 'high' ELSE 'low' END AS tier FROM games) SELECT * FROM ranked",
      "SELECT release, commit_sha FROM release_notes WHERE note = 'PRAGMA; ATTACH; load_extension'",
      "VALUES (1, 'a'), (2, 'b');",
    ]
    for (const sql of allowed) {
      expect(validateAgentSql(sql, "query")).toBe(sql)
      expect(validateAgentSql(sql, "execute")).toBe(sql)
    }
  })

  test("allows single DML and DDL statements in execute mode while refusing them in query mode", () => {
    const writes = [
      "CREATE TABLE games (id INTEGER PRIMARY KEY, release TEXT, result TEXT)",
      "INSERT INTO games (release, result) VALUES (?, ?)",
      "UPDATE games SET result = CASE WHEN id = 1 THEN 'win' ELSE 'draw' END WHERE id = :id",
      "DELETE FROM games WHERE id = ?;",
      "DROP TABLE IF EXISTS old_games",
    ]
    for (const sql of writes) {
      expect(validateAgentSql(sql, "execute")).toBe(sql)
      expect(() => validateAgentSql(sql, "query")).toThrow(AgentDbError)
    }
  })

  test("refuses forbidden leading keywords including END, PRAGMA, ATTACH, EXPLAIN, and transaction control even after comments", () => {
    const forbidden = [
      "ATTACH DATABASE '/tmp/other.db' AS other",
      "/* sneak */ attach database ':memory:' as x",
      "-- line\nDETACH DATABASE x",
      "VACUUM",
      "VACUUM INTO '/tmp/escape.db'",
      "PRAGMA journal_mode = DELETE",
      "PRAGMA max_page_count = 999999",
      "PRAGMA table_info(games)",
      "BEGIN",
      "BEGIN IMMEDIATE",
      "COMMIT",
      "END",
      "END TRANSACTION",
      "ROLLBACK",
      "SAVEPOINT s1",
      "RELEASE s1",
      "RELEASE SAVEPOINT s1",
      "EXPLAIN SELECT 1",
      "EXPLAIN QUERY PLAN SELECT 1",
    ]
    for (const sql of forbidden) {
      for (const mode of ["query", "execute"] as const) {
        try {
          validateAgentSql(sql, mode)
          throw new Error(`expected refusal for ${sql} (${mode})`)
        } catch (error) {
          expect(error).toBeInstanceOf(AgentDbError)
          expect((error as AgentDbError).code).toBe("agent_db_forbidden_sql")
        }
      }
    }
  })

  test("refuses load_extension anywhere outside comments and string literals, including quoted identifiers", () => {
    const forbidden = [
      "SELECT load_extension('/tmp/ext.so')",
      "SELECT LOAD_EXTENSION('/tmp/ext.so')",
      'SELECT "load_extension"(\'/tmp/ext.so\')',
      "SELECT `load_extension`('/tmp/ext.so')",
      "SELECT [load_extension]('/tmp/ext.so')",
      "INSERT INTO log VALUES (load_extension('/tmp/ext.so'))",
    ]
    for (const sql of forbidden) {
      expect(() => validateAgentSql(sql, "execute")).toThrow(AgentDbError)
    }
    // Inside string literals or comments is allowed.
    expect(validateAgentSql("SELECT 'load_extension' AS text -- load_extension", "query")).toContain("load_extension")
    expect(validateAgentSql("SELECT 'it''s load_extension' /* load_extension */", "query")).toContain("load_extension")
  })

  test("refuses multi-statement strings, empty input, comment-only input, and unterminated literals or comments", () => {
    const bad = [
      "",
      "   ",
      "-- just a comment",
      "/* block only */",
      ";",
      "SELECT 1; SELECT 2",
      "SELECT 1;;",
      "INSERT INTO t VALUES (1); END;",
      "SELECT 'unterminated",
      "SELECT /* unterminated",
      'SELECT "unterminated',
      "SELECT `unterminated",
      "SELECT [unterminated",
      "SELECT X'abcd",
    ]
    for (const sql of bad) {
      expect(() => validateAgentSql(sql, "execute")).toThrow(AgentDbError)
    }
  })
})
