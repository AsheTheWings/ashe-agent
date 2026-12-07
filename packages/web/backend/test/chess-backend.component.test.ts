import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ChessAssetCatalogLoader,
  ChessService,
  ChessStore,
  StockfishPool,
  applyChessMigrations,
  defaultBundledChessAssetsDir,
  embeddedChessMigrations,
} from "@ashe-agent/web-chess/server"
import { dumpWebDatabases } from "../src/dump.ts"
import { applyMigrations, discoverMigrations } from "../src/migrations.ts"
import { WebServer } from "../src/server.ts"
import { WebStore } from "../src/store.ts"

const webMigrations = discoverMigrations(join(import.meta.dir, "../migrations"))
const chessMigrations = embeddedChessMigrations()
const tempDirs: Array<string> = []
const serversToStop: Array<{ stop: (close?: boolean) => void }> = []

const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (serversToStop.length > 0) {
    try {
      serversToStop.pop()!.stop(true)
    } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("Web backend Chess persistence, dual dump, health, and asset auth (component)", () => {
  test("dumpWebDatabases atomically dumps web.sqlite and chess.sqlite at mode 0600 and refuses chess.sqlite basename collision", () => {
    const dir = makeTempDir("ashe-web-dump-")
    const stateDir = join(dir, "state")
    const dumpDir = join(dir, "dumps")
    mkdirSync(stateDir, { recursive: true })
    const webPath = join(stateDir, "web.sqlite")
    const chessPath = join(stateDir, "chess.sqlite")

    const webDb = new Database(webPath, { create: true, strict: true })
    applyMigrations(webDb, webMigrations)
    webDb.close()

    const chessDb = new Database(chessPath, { create: true, strict: true })
    applyChessMigrations(chessDb, chessMigrations)
    chessDb.close()

    // Collision refusal
    expect(() => dumpWebDatabases(webPath, chessPath, join(dumpDir, "chess.sqlite"))).toThrow(/chess\.sqlite/)

    // Atomic dual dump
    const dumped = dumpWebDatabases(webPath, chessPath, join(dumpDir, "web.sqlite"))
    expect(dumped.webDestination).toBe(join(dumpDir, "web.sqlite"))
    expect(dumped.chessDestination).toBe(join(dumpDir, "chess.sqlite"))
    expect(statSync(dumped.webDestination).mode & 0o777).toBe(0o600)
    expect(statSync(dumped.chessDestination!).mode & 0o777).toBe(0o600)

    // Verify dumped chess.sqlite is readable & has ledger
    const verifyChess = new Database(dumped.chessDestination!, { readonly: true, strict: true })
    const row = verifyChess.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM chess_schema_migrations").get()
    expect(row?.count).toBe(chessMigrations.length)
    verifyChess.close()

    // Clean dump when chess.sqlite does not exist
    const dumpDir2 = join(dir, "dumps2")
    rmSync(chessPath)
    const dumpedWebOnly = dumpWebDatabases(webPath, chessPath, join(dumpDir2, "web.sqlite"))
    expect(dumpedWebOnly.chessDestination).toBeNull()
    expect(existsSync(join(dumpDir2, "chess.sqlite"))).toBe(false)
  })

  test("health checks both web.sqlite and chess.sqlite, staticAsset blocks /chess-assets/, and /v1/web/chess/assets/* enforces auth and sandbox headers", async () => {
    const dir = makeTempDir("ashe-web-chess-http-")
    const assetsDir = join(dir, "site")
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(assetsDir, "index.html"), "<!doctype html><title>Test</title>")
    cpSync(defaultBundledChessAssetsDir(), join(assetsDir, "chess-assets"), { recursive: true })

    const harness = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/v1/auth/identity") {
          const token = req.headers.get("authorization")?.replace(/^Bearer /, "")
          if (token !== "valid-token") return new Response("no", { status: 401 })
          return Response.json({
            principal: { kind: "login", loginId: "owner" },
            harnessId: "harness-test",
            credentialExpiresAt: null,
          })
        }
        return new Response("not found", { status: 404 })
      },
    })
    serversToStop.push(harness)

    const webDb = new Database(join(dir, "web.sqlite"), { create: true, strict: true })
    applyMigrations(webDb, webMigrations)
    const webStore = new WebStore(webDb)

    const chessDb = new Database(join(dir, "chess.sqlite"), { create: true, strict: true })
    // Intentionally leave chessDb unmigrated first to check 503 health
    const chessStore = new ChessStore(chessDb)
    const chessAssets = new ChessAssetCatalogLoader(join(assetsDir, "chess-assets"))
    const pool = new StockfishPool({
      binaryPath: "/nonexistent/stockfish",
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 500,
      maxDepth: 10,
      maxProcesses: 1,
      multiPvMax: 2,
    })
    const chess = new ChessService({ store: chessStore, engine: pool, assets: chessAssets })

    const server = new WebServer({
      hostname: "127.0.0.1",
      port: 0,
      harnessUrl: `ws://127.0.0.1:${harness.port}/v1/ws`,
      origins: [],
      assetsDir,
      store: webStore,
      migrations: webMigrations,
      revision: "0".repeat(40),
      now: Date.now,
      chess,
      chessAssets,
      chessStore,
      chessMigrations,
    })
    serversToStop.push({ stop: () => server.stop() })
    const base = `http://127.0.0.1:${server.server.port}`

    try {
      // Unmigrated chess.sqlite -> /v1/web/health returns 503 pending
      const healthPending = await fetch(`${base}/v1/web/health`)
      expect(healthPending.status).toBe(503)
      expect(await healthPending.json()).toMatchObject({ ready: false, database: "current", chessDatabase: "pending" })

      // Migrate chess.sqlite -> /v1/web/health returns 200 current
      applyChessMigrations(chessDb, chessMigrations)
      const healthOk = await fetch(`${base}/v1/web/health`)
      expect(healthOk.status).toBe(200)
      expect(await healthOk.json()).toMatchObject({
        ready: true,
        database: "current",
        chessDatabase: "current",
        protocolVersion: 3,
      })

      // Unauthenticated staticAsset MUST refuse /chess-assets/*
      expect((await fetch(`${base}/chess-assets/catalog.json`)).status).toBe(404)
      expect((await fetch(`${base}/chess-assets/pieces/svg/Chess_klt45.svg`)).status).toBe(404)
      expect((await fetch(`${base}/chess-assets/pieces/burnett/150/wk.png`)).status).toBe(404)

      // Unauthenticated /v1/web/chess/assets/* returns 401
      expect((await fetch(`${base}/v1/web/chess/assets/catalog.json`)).status).toBe(401)
      expect((await fetch(`${base}/v1/web/chess/assets/pieces/burnett/150/wk.png`)).status).toBe(401)

      // Authenticated /v1/web/chess/assets/* serves allowlisted catalog & files with nosniff + sandbox CSP
      const authHeaders = { Authorization: "Bearer valid-token" }
      const catalogRes = await fetch(`${base}/v1/web/chess/assets/catalog.json`, { headers: authHeaders })
      expect(catalogRes.status).toBe(200)
      expect(catalogRes.headers.get("x-content-type-options")).toBe("nosniff")
      expect(catalogRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
      const catalog = (await catalogRes.json()) as { boards: Array<unknown>; pieces: Array<unknown> }
      expect(catalog.boards.length).toBe(6)

      const pieceRes = await fetch(`${base}/v1/web/chess/assets/pieces/burnett/150/wk.png`, { headers: authHeaders })
      expect(pieceRes.status).toBe(200)
      expect(pieceRes.headers.get("content-type")).toBe("image/png")
      expect(pieceRes.headers.get("x-content-type-options")).toBe("nosniff")
      expect(pieceRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")

      // Traversal / unlisted paths refused with 404
      expect((await fetch(`${base}/v1/web/chess/assets/..%2Findex.html`, { headers: authHeaders })).status).toBe(404)

      // HTTP chess CRUD flow
      const createRes = await fetch(`${base}/v1/web/chess/games`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          title: "HTTP Analysis",
          seats: { white: { kind: "human" }, black: { kind: "human" } },
        }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { game: { id: string } }

      const moveRes = await fetch(`${base}/v1/web/chess/games/${created.game.id}/moves`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ move: "e4" }),
      })
      expect(moveRes.status).toBe(200)
      expect(((await moveRes.json()) as { game: { ply: number } }).game.ply).toBe(1)

      // Hint returns structured 503 engine_unavailable when Stockfish is absent
      const hintRes = await fetch(`${base}/v1/web/chess/games/${created.game.id}/hint`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({}),
      })
      expect(hintRes.status).toBe(503)
      expect(((await hintRes.json()) as { code: string }).code).toBe("engine_unavailable")
    } finally {
      chess.stop()
      chessDb.close()
      webDb.close()
    }
  })
})
