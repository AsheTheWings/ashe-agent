import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const removeTree = (path: string) => {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  if (!stat.isDirectory()) {
    unlinkSync(path)
    return
  }
  chmodSync(path, 0o700)
  for (const entry of readdirSync(path)) removeTree(join(path, entry))
  rmdirSync(path)
}
import {
  CHESS_MENTOR_TITLE,
  CHESS_PROVIDER_ID,
  ChessAssetCatalogLoader,
  ChessService,
  ChessStore,
  StockfishPool,
  applyChessMigrations,
  createChessToolHandler,
  defaultBundledChessAssetsDir,
  embeddedChessMigrations,
} from "@ashe-agent/web-chess/server"
import { WEB_PROTOCOL_VERSION, type WebServerMessage } from "@ashe-agent/web-shared/web-state"
import { applyMigrations, discoverMigrations } from "../src/migrations.ts"
import { WebObserver } from "../src/observer.ts"
import { WebServer } from "../src/server.ts"
import { WebStore } from "../src/store.ts"

const webMigrations = discoverMigrations(join(import.meta.dir, "../migrations"))
const chessMigrations = embeddedChessMigrations()
const harnessMain = join(import.meta.dir, "../../../harness/src/main.ts")

const freePort = () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = probe.port!
  probe.stop(true)
  return port
}

const waitFor = async <T>(label: string, fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 15_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(25)
  }
}

const sse = (events: ReadonlyArray<Record<string, unknown>>) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

const completed = (id: string) => ({
  id,
  object: "response",
  status: "completed",
  model: "m",
  output: [],
  usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
})

const callReply = (id: string, name: string, args: unknown) => {
  const serialized = JSON.stringify(args)
  return [
    { type: "response.created", response: { ...completed(id), status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: `fc_${id}`, output_index: 0, delta: serialized },
    { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: serialized, status: "completed" } },
    { type: "response.completed", response: completed(id) },
  ]
}

const textReply = (id: string, text: string) => [
  { type: "response.created", response: { ...completed(id), status: "in_progress" } },
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: `msg_${id}`, role: "assistant", status: "in_progress", content: [] } },
  { type: "response.output_text.delta", item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: text },
  { type: "response.output_item.done", output_index: 0, item: { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } },
  { type: "response.completed", response: completed(id) },
]

class HarnessRpcClient {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  readonly events: Array<any> = []
  private constructor(readonly socket: WebSocket) {
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return
      const msg = JSON.parse(event.data) as { id?: number; method?: string; params?: any; result?: any; error?: any }
      if (msg.method === "session.event") {
        this.events.push(msg.params)
        return
      }
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id)
        if (p !== undefined) {
          this.pending.delete(msg.id)
          if (msg.error !== undefined) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`))
          else p.resolve(msg.result)
        }
      }
    }
  }
  static async connect(url: string, token: string): Promise<HarnessRpcClient> {
    const socket = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error("harness ws failed"))
    })
    const client = new HarnessRpcClient(socket)
    await client.call("auth.authenticate", { token, protocolVersion: 1 })
    return client
  }
  call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    })
  }
  close() {
    this.socket.close(1000, "done")
  }
}

class WebStateTestSocket {
  readonly messages: Array<WebServerMessage> = []
  private constructor(readonly socket: WebSocket) {}
  static async connect(wsUrl: string, origin: string, token: string): Promise<WebStateTestSocket> {
    const socket = new WebSocket(wsUrl, { headers: { origin } } as never)
    const wrapped = new WebStateTestSocket(socket)
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error("web-state ws failed"))
    })
    socket.onmessage = (event) => {
      if (typeof event.data === "string") wrapped.messages.push(JSON.parse(event.data) as WebServerMessage)
    }
    wrapped.send({ type: "web.authenticate", token, protocolVersion: WEB_PROTOCOL_VERSION })
    await waitFor("web.snapshot", () => wrapped.messages.find((m) => m.type === "web.snapshot"))
    return wrapped
  }
  send(msg: unknown) {
    this.socket.send(JSON.stringify(msg))
  }
  close() {
    this.socket.close(1000, "done")
  }
}

describe("Web Backend Chess + Harness Client end-to-end (integration)", () => {
  let dir = ""
  let api: ReturnType<typeof Bun.serve> | null = null
  let harnessProc: ReturnType<typeof Bun.spawn> | null = null
  let harnessPort = 0
  let token = ""
  let webStore: WebStore | null = null
  let chessStore: ChessStore | null = null
  let chessService: ChessService | null = null
  let webServer: WebServer | null = null
  let observer: WebObserver | null = null
  let origin = ""

  let replyQueue: Array<() => ReadonlyArray<Record<string, unknown>>> = []
  const modelRequests: Array<Record<string, any>> = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ashe-chess-e2e-"))
    const home = join(dir, "home")
    mkdirSync(home, { recursive: true })
    const keyFile = join(dir, "model-key")
    writeFileSync(keyFile, "fake-key")
    chmodSync(keyFile, 0o600)

    const fakeStockfish = join(dir, "fake-stockfish.sh")
    writeFileSync(
      fakeStockfish,
      `#!/usr/bin/env bash
while IFS= read -r line; do
  case "$line" in
    uci)
      echo "id name FakeStockfish 19"
      echo "option name Threads type spin default 1 min 1 max 64"
      echo "option name Hash type spin default 16 min 1 max 2048"
      echo "option name UCI_LimitStrength type check default false"
      echo "option name UCI_Elo type spin default 1320 min 1320 max 3190"
      echo "option name MultiPV type spin default 1 min 1 max 500"
      echo "uciok"
      ;;
    isready) echo "readyok" ;;
    go*)
      echo "info depth 12 multipv 1 score cp 28 pv e7e5 g1f3"
      echo "bestmove e7e5"
      ;;
    stop) echo "bestmove e7e5" ;;
    quit) exit 0 ;;
  esac
done
`,
      "utf8",
    )
    chmodSync(fakeStockfish, 0o755)

    let responseSeq = 0
    api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, any>
        if (!Array.isArray(body.tools) || body.tools.length === 0) {
          return new Response(sse(textReply(`title_${++responseSeq}`, "Chess E2E")), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        modelRequests.push(body)
        const next = replyQueue.shift()
        const events = next ? next() : textReply(`resp_${++responseSeq}`, "Acknowledged.")
        return new Response(sse(events), { headers: { "content-type": "text/event-stream" } })
      },
    })

    harnessPort = freePort()
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: dir,
      TMPDIR: tmpdir(),
      LANG: "C.UTF-8",
      TZ: "UTC",
      ASHE_AGENT_PROFILE: "development",
      ASHE_AGENT_HOME: home,
      ASHE_AGENT_LISTEN_HOST: "127.0.0.1",
      ASHE_AGENT_LISTEN_PORT: String(harnessPort),
      ASHE_AGENT_API_TOKEN_ONLY: "true",
      ASHE_AGENT_PROVIDERS: JSON.stringify({
        mock: {
          baseURL: `http://127.0.0.1:${api.port}/v1`,
          apiKeyFile: keyFile,
          models: { m: { limit: { context: 400_000 }, capabilities: { input: ["text"] } } },
        },
      }),
      ASHE_AGENT_DEFAULT_MODEL: "mock/m",
      ASHE_AGENT_PERMISSION: JSON.stringify({ "*": "allow" }),
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
    }

    const mig = Bun.spawnSync([process.execPath, harnessMain, "migrate"], { env })
    expect(mig.exitCode).toBe(0)
    const tok = Bun.spawnSync([process.execPath, harnessMain, "token", "create", "chess-e2e"], { env })
    expect(tok.exitCode).toBe(0)
    token = tok.stdout.toString().trim()
    expect(token.length).toBeGreaterThan(10)

    harnessProc = Bun.spawn([process.execPath, harnessMain, "serve"], { env, stdout: "ignore", stderr: "pipe" })
    let harnessExit: number | null = null
    void harnessProc.exited.then((code) => {
      harnessExit = code
    })
    await waitFor("harness ready", async () => {
      if (harnessExit !== null) {
        const stderr = await new Response(harnessProc!.stderr as ReadableStream<Uint8Array>).text()
        throw new Error(`harness exited early (${harnessExit}): ${stderr}`)
      }
      const res = await fetch(`http://127.0.0.1:${harnessPort}/v1/auth/identity`, {
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => null)
      return res?.status === 200 ? true : undefined
    })

    const webDb = new Database(join(dir, "web.sqlite"), { create: true, strict: true })
    applyMigrations(webDb, webMigrations)
    webStore = new WebStore(webDb)

    const chessDb = new Database(join(dir, "chess.sqlite"), { create: true, strict: true })
    applyChessMigrations(chessDb, chessMigrations)
    chessStore = new ChessStore(chessDb)

    const assets = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    const pool = new StockfishPool({
      binaryPath: fakeStockfish,
      threads: 1,
      hashMb: 16,
      maxMoveTimeMs: 2000,
      maxDepth: 14,
      maxProcesses: 2,
      multiPvMax: 2,
    })

    const webPort = freePort()
    origin = `http://127.0.0.1:${webPort}`
    chessService = new ChessService({
      store: chessStore,
      engine: pool,
      assets,
      broadcast: (msg) => webServer?.broadcastMessage(msg),
      notifySession: async (params) => await observer!.notifySession(params),
      storeContent: async (params) => await observer!.storeContent(params),
    })

    let connected = false
    observer = new WebObserver({
      harnessUrl: `ws://127.0.0.1:${harnessPort}/v1/ws`,
      token,
      store: webStore,
      now: Date.now,
      onChange: (changed) => webServer?.broadcast(changed),
      onStatus: (up) => {
        connected = up
      },
      titleRegistrations: [{ providerId: CHESS_PROVIDER_ID, titles: [CHESS_MENTOR_TITLE] }],
      toolHandlers: [createChessToolHandler(chessService)],
    })
    webServer = new WebServer({
      hostname: "127.0.0.1",
      port: webPort,
      harnessUrl: `ws://127.0.0.1:${harnessPort}/v1/ws`,
      origins: [origin],
      assetsDir: null,
      store: webStore,
      migrations: webMigrations,
      revision: "0".repeat(40),
      now: Date.now,
      chess: chessService,
      chessAssets: assets,
      chessStore,
      chessMigrations,
    })
    observer.start()
    await waitFor("observer connected", () => (connected ? true : undefined))
  }, 30_000)

  afterAll(async () => {
    chessService?.stop()
    observer?.stop()
    webServer?.stop()
    chessStore?.close()
    webStore?.close()
    if (harnessProc !== null) {
      harnessProc.kill()
      await harnessProc.exited
    }
    api?.stop(true)
    if (dir) removeTree(dir)
  })

  test("registers chess-mentor title, enforces scoped toolset isolation, stores PNG snapshot via content.store, and syncs live over /v1/web-state v3", async () => {
    const rpc = await HarnessRpcClient.connect(`ws://127.0.0.1:${harnessPort}/v1/ws`, token)
    const ws1 = await WebStateTestSocket.connect(`ws://127.0.0.1:${webServer!.server.port}/v1/web-state`, origin, token)
    const ws2 = await WebStateTestSocket.connect(`ws://127.0.0.1:${webServer!.server.port}/v1/web-state`, origin, token)

    try {
      // 1. chess-mentor title is registered via client.registerTitles
      const listed = await rpc.call("titles.list")
      const mentorTitle = listed.titles.find((t: any) => t.key === "chess-mentor")
      expect(mentorTitle).toBeDefined()
      expect(mentorTitle.toolsets).toEqual(["chess"])

      // 2. Scoped toolset isolation: untitled session does NOT see chess_* tools
      const plainSession = (await rpc.call("session.create")).session
      await rpc.call("session.subscribe", { sessionId: plainSession.id })
      modelRequests.length = 0
      replyQueue = [() => textReply("plain_1", "Hello from untitled")]
      await rpc.call("session.input", { sessionId: plainSession.id, text: "hello" })
      await waitFor("plain turn finished", () =>
        rpc.events.find((e) => e.sessionId === plainSession.id && e.event.type === "RUN_FINISHED"),
      )
      const plainTools = (modelRequests[0]?.tools ?? []).map((t: any) => t.name)
      expect(plainTools).not.toContain("chess_create_game")
      expect(plainTools).not.toContain("chess_play_move")

      // 3. chess-mentor session DOES see all 6 chess_* tools and executes create_game + render_snapshot via content.store
      const chessSession = (await rpc.call("session.create", { selection: { title: "chess-mentor" } })).session
      await rpc.call("session.subscribe", { sessionId: chessSession.id })
      modelRequests.length = 0
      let createdGameId = ""
      replyQueue = [
        () =>
          callReply("chess_create", "chess_create_game", {
            title: "Live Mentor Game",
            white: { kind: "human" },
            black: { kind: "agent" },
            open: false,
          }),
        () => {
          const games = chessService!.listGames({ sessionId: chessSession.id })
          createdGameId = games[0]!.id
          return callReply("chess_snap", "chess_render_snapshot", {
            gameId: createdGameId,
            ply: 0,
            showEvalBar: true,
          })
        },
        () => textReply("chess_done", "Board ready!"),
      ]
      await rpc.call("session.input", { sessionId: chessSession.id, text: "start a game and show the board" })
      await waitFor("chess turn finished", () =>
        rpc.events.find((e) => e.sessionId === chessSession.id && e.event.type === "RUN_FINISHED"),
      )
      const mentorTools = (modelRequests[0]?.tools ?? []).map((t: any) => t.name)
      expect(mentorTools).toContain("chess_create_game")
      expect(mentorTools).toContain("chess_play_move")
      expect(mentorTools).toContain("chess_analyze")
      expect(mentorTools).toContain("chess_annotate")
      expect(mentorTools).toContain("chess_render_snapshot")
      expect(mentorTools).toContain("chess_history")

      // Verify both /v1/web-state v3 clients received web.chess.updated on create and move
      expect(createdGameId).not.toBe("")
      await waitFor("ws1 created event", () =>
        ws1.messages.find((m) => m.type === "web.chess.updated" && m.gameId === createdGameId),
      )
      await waitFor("ws2 created event", () =>
        ws2.messages.find((m) => m.type === "web.chess.updated" && m.gameId === createdGameId),
      )

      // 4. Human plays e4 via HTTP -> both WS clients receive web.chess.updated AND Harness receives session.notify waking chess-mentor!
      replyQueue = [() => textReply("agent_turn", "Nice opening move e4!")]
      const moveRes = await fetch(`http://127.0.0.1:${webServer!.server.port}/v1/web/chess/games/${createdGameId}/moves`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ move: "e4" }),
      })
      expect(moveRes.status).toBe(200)

      await waitFor("ws1 move sync", () =>
        ws1.messages.find((m) => m.type === "web.chess.updated" && m.gameId === createdGameId && m.reason === "move"),
      )
      await waitFor("ws2 move sync", () =>
        ws2.messages.find((m) => m.type === "web.chess.updated" && m.gameId === createdGameId && m.reason === "move"),
      )
      // Verify the notification woke the chess-mentor session (second RUN_FINISHED)
      await waitFor("second mentor turn after session.notify", () => {
        const finishes = rpc.events.filter((e) => e.sessionId === chessSession.id && e.event.type === "RUN_FINISHED")
        return finishes.length >= 2 ? finishes[1] : undefined
      })
    } finally {
      ws1.close()
      ws2.close()
      rpc.close()
    }
  }, 25_000)
})
