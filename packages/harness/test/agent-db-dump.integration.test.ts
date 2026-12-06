import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentDbStore, dumpAgentDbs } from "../src/agent-dbs/store.ts"

const CLI = join(import.meta.dir, "../src/main.ts")

const runCli = (stateDir: string, args: ReadonlyArray<string>) =>
  Bun.spawnSync([process.execPath, CLI, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ASHE_AGENT_PROFILE: "development",
      ASHE_AGENT_STATE_DIR: stateDir,
    },
    stdout: "pipe",
    stderr: "pipe",
  })

describe("agent SQLite databases WAL concurrency and staged CLI dumps", () => {
  test("ashe-agent db dump-agent-dbs succeeds cleanly when agent-dbs is absent or empty, dumps WAL databases consistently under a live writer, and prunes stale dumps only after full success", () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-agent-db-dump-"))
    try {
      const stateDir = join(root, "state")
      const destDir = join(root, "dumps/agent-dbs")
      mkdirSync(stateDir, { recursive: true, mode: 0o700 })

      // 1. Clean no-op when agent-dbs does not exist yet (creates destDir with mode 0700).
      const emptyRun = runCli(stateDir, ["db", "dump-agent-dbs", destDir])
      expect(emptyRun.exitCode).toBe(0)
      expect(emptyRun.stdout.toString()).toContain("dumped 0 agent database(s)")
      expect(statSync(destDir).mode & 0o777).toBe(0o700)

      // 2. Populate two live WAL agent databases and keep a live writer connection open on `chess`.
      const store = new AgentDbStore({ dir: join(stateDir, "agent-dbs") })
      store.execute("chess", [
        { sql: "CREATE TABLE games (id INTEGER PRIMARY KEY, pgn TEXT NOT NULL)" },
        { sql: "INSERT INTO games (pgn) VALUES ('1. e4 e5')" },
      ])
      store.execute("reading", [
        { sql: "CREATE TABLE articles (id INTEGER PRIMARY KEY, title TEXT NOT NULL)" },
        { sql: "INSERT INTO articles (title) VALUES ('SQLite WAL')" },
      ])

      const liveWriter = new Database(join(stateDir, "agent-dbs", "chess.db"), { readwrite: true, strict: true })
      try {
        liveWriter.run("PRAGMA journal_mode = WAL")
        liveWriter.run("INSERT INTO games (pgn) VALUES ('1. d4 d5')")
        // Leave an uncommitted write open in WAL while dumping to verify consistent snapshot isolation.
        liveWriter.run("BEGIN IMMEDIATE")
        liveWriter.run("INSERT INTO games (pgn) VALUES ('uncommitted-move')")

        // Seed a stale dump and a non-.db note in destDir to verify pruning scope.
        writeFileSync(join(destDir, "obsolete.db"), "stale")
        writeFileSync(join(destDir, "README.txt"), "keep-me")

        const dumpRun = runCli(stateDir, ["db", "dump-agent-dbs", destDir])
        expect(dumpRun.stderr.toString()).toBe("")
        expect(dumpRun.exitCode).toBe(0)
        expect(dumpRun.stdout.toString()).toContain("dumped 2 agent database(s)")

        liveWriter.run("ROLLBACK")
      } finally {
        liveWriter.close()
      }

      // Consistent 0600 copies exist, obsolete.db was pruned, non-.db file was untouched.
      expect(statSync(join(destDir, "chess.db")).mode & 0o777).toBe(0o600)
      expect(statSync(join(destDir, "reading.db")).mode & 0o777).toBe(0o600)
      expect(existsSync(join(destDir, "obsolete.db"))).toBe(false)
      expect(existsSync(join(destDir, "README.txt"))).toBe(true)

      const dumpedChess = new Database(join(destDir, "chess.db"), { readonly: true })
      try {
        expect(dumpedChess.query<{ pgn: string }, []>("SELECT pgn FROM games ORDER BY id").all()).toEqual([
          { pgn: "1. e4 e5" },
          { pgn: "1. d4 d5" },
        ])
      } finally {
        dumpedChess.close()
      }

      // 3. Failure preservation: if a second DB is corrupt/unreadable, existing valid chess.db dump is NOT replaced and stale dump is NOT pruned.
      store.execute("chess", [{ sql: "INSERT INTO games (pgn) VALUES ('1. c4 e5')" }])
      writeFileSync(join(destDir, "should-stay-on-fail.db"), "keep-on-failure")
      writeFileSync(join(stateDir, "agent-dbs", "zzz-corrupt.db"), "not-a-sqlite-database")

      const failedRun = runCli(stateDir, ["db", "dump-agent-dbs", destDir])
      expect(failedRun.exitCode).not.toBe(0)
      // No leftover .tmp files in destDir.
      expect(readdirSync(destDir).filter((name) => name.includes(".tmp-"))).toEqual([])
      // Existing chess.db dump was NOT replaced (still has 2 rows, not 3), and should-stay-on-fail.db was NOT pruned.
      expect(existsSync(join(destDir, "should-stay-on-fail.db"))).toBe(true)
      const preservedChess = new Database(join(destDir, "chess.db"), { readonly: true })
      try {
        expect(preservedChess.query<{ pgn: string }, []>("SELECT pgn FROM games ORDER BY id").all()).toHaveLength(2)
      } finally {
        preservedChess.close()
      }

      // 4. Remove corrupt DB and symlink test: symlinked source entry also fails closed without pruning.
      rmSync(join(stateDir, "agent-dbs", "zzz-corrupt.db"))
      const outside = join(root, "outside.db")
      writeFileSync(outside, "")
      symlinkSync(outside, join(stateDir, "agent-dbs", "linked.db"))
      expect(() => dumpAgentDbs(stateDir, destDir)).toThrow(/symlink/)
      expect(existsSync(join(destDir, "should-stay-on-fail.db"))).toBe(true)
      rmSync(join(stateDir, "agent-dbs", "linked.db"))

      // 5. Refusing equal source/destination directory prevents overwriting live WAL files.
      expect(() => dumpAgentDbs(stateDir, join(stateDir, "agent-dbs"))).toThrow(/must differ/)

      // 6. Once healthy again, dumping updates chess.db to 3 rows and prunes should-stay-on-fail.db.
      store.delete("reading")
      const finalResult = dumpAgentDbs(stateDir, destDir)
      expect(finalResult.dumped).toEqual(["chess"])
      expect(finalResult.pruned).toEqual(["reading.db", "should-stay-on-fail.db"])
      const finalChess = new Database(join(destDir, "chess.db"), { readonly: true })
      try {
        expect(finalChess.query<{ pgn: string }, []>("SELECT pgn FROM games ORDER BY id").all()).toHaveLength(3)
      } finally {
        finalChess.close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
