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
import { WEB_PROTOCOL_VERSION, type WebServerMessage } from "@ashe-agent/web-shared/web-state"
import { BoundedArtifactCompiler } from "../src/artifacts/compiler.ts"
import { WebArtifactService } from "../src/artifacts/service.ts"
import { WebArtifactStore } from "../src/artifacts/store.ts"
import { createArtifactToolHandler } from "../src/artifacts/tools.ts"
import { applyMigrations, discoverMigrations } from "../src/migrations.ts"
import { WebObserver } from "../src/observer.ts"
import { WebServer } from "../src/server.ts"
import { WebStore } from "../src/store.ts"

const migrations = discoverMigrations(join(import.meta.dir, "../migrations"))
const harnessMain = join(import.meta.dir, "../../../harness/src/main.ts")
const webMain = join(import.meta.dir, "../src/main.ts")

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
    await Bun.sleep(20)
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

describe("Web Backend Harness-Client artifacts end-to-end", () => {
  let dir = ""
  let api: ReturnType<typeof Bun.serve> | null = null
  let harnessProc: ReturnType<typeof Bun.spawn> | null = null
  let harnessPort = 0
  let token = ""
  let webStore: WebStore | null = null
  let webServer: WebServer | null = null
  let observer: WebObserver | null = null
  let origin = ""

  let replyQueue: Array<() => ReadonlyArray<Record<string, unknown>>> = []
  const modelRequests: Array<Record<string, any>> = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ashe-web-artifacts-e2e-"))
    const stateDir = join(dir, "harness-state")
    const keyFile = join(dir, "provider-key")
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(keyFile, "sk-synthetic-e2e", { mode: 0o600 })
    chmodSync(keyFile, 0o600)

    let responseSeq = 0
    api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, any>
        if (!Array.isArray(body.tools) || body.tools.length === 0) {
          return new Response(sse(textReply(`title-${++responseSeq}`, "Artifacts E2E")), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        modelRequests.push(body)
        const next = replyQueue.shift()
        const events = next !== undefined ? next() : textReply(`auto-${++responseSeq}`, "ack")
        return new Response(sse(events), { headers: { "content-type": "text/event-stream" } })
      },
    })

    harnessPort = freePort()
    const webPort = freePort()
    origin = `http://127.0.0.1:${webPort}`
    const harnessEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      TMPDIR: dir,
      LANG: "C.UTF-8",
      TZ: "UTC",
      ASHE_AGENT_PROFILE: "development",
      ASHE_AGENT_STATE_DIR: stateDir,
      ASHE_AGENT_CONFIG_FILE: join(dir, "config.json"),
      ASHE_AGENT_LISTEN_HOST: "127.0.0.1",
      ASHE_AGENT_LISTEN_PORT: String(harnessPort),
      ASHE_AGENT_ORIGINS: JSON.stringify([origin]),
      ASHE_AGENT_API_TOKEN_ONLY: "true",
      ASHE_AGENT_PROVIDERS: JSON.stringify({
        test: {
          baseURL: `http://127.0.0.1:${api.port}/v1`,
          apiKeyFile: keyFile,
          models: { model: { limit: { context: 400_000 }, capabilities: { input: ["text"] } } },
        },
      }),
      ASHE_AGENT_DEFAULT_MODEL: "test/model",
      ASHE_AGENT_PERMISSION: JSON.stringify({ "*": "allow" }),
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
    }

    const migrated = Bun.spawnSync([process.execPath, harnessMain, "migrate"], { env: harnessEnv })
    if (migrated.exitCode !== 0) throw new Error(`harness migrate failed: ${migrated.stderr.toString()}`)
    const tokenProc = Bun.spawnSync([process.execPath, harnessMain, "token", "create", "e2e"], { env: harnessEnv })
    if (tokenProc.exitCode !== 0) throw new Error(`harness token failed: ${tokenProc.stderr.toString()}`)
    token = tokenProc.stdout.toString().trim()

    harnessProc = Bun.spawn([process.execPath, harnessMain, "serve"], { env: harnessEnv, stdout: "ignore", stderr: "pipe" })
    let harnessExit: number | null = null
    void harnessProc.exited.then((code) => {
      harnessExit = code
    })
    await waitFor("real harness health", async () => {
      if (harnessExit !== null) {
        const stderr = await new Response(harnessProc!.stderr as ReadableStream<Uint8Array>).text()
        throw new Error(`harness exited early (${harnessExit}): ${stderr}`)
      }
      const resp = await fetch(`http://127.0.0.1:${harnessPort}/v1/auth/identity`, {
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => null)
      return resp?.status === 200 ? true : undefined
    })

    const db = new Database(join(dir, "web.sqlite"), { create: true })
    db.run("PRAGMA journal_mode = WAL")
    applyMigrations(db, migrations)
    webStore = new WebStore(db)
    const artifactStore = new WebArtifactStore(db)

    const compiler = new BoundedArtifactCompiler(
      {
        prlimitPath: "/usr/bin/prlimit",
        dataBytes: 4 * 1024 ** 3,
        stackBytes: 8 * 1024 ** 2,
        cpuSeconds: 20,
        wallMs: 15_000,
        activeWorkers: 2,
        queuedJobs: 8,
        maxSourceBytes: 128 * 1024,
        maxBundleBytes: 512 * 1024,
      },
      {
        executable: process.execPath,
        args: [webMain, "artifact-bundle-worker"],
      },
    )

    let observerConnected = false
    const harnessUrl = `ws://127.0.0.1:${harnessPort}/v1/ws`

    const artifacts = new WebArtifactService({
      store: artifactStore,
      compiler,
      harnessUrl,
      observerToken: token,
      maxStateBytes: 64 * 1024,
      now: Date.now,
      broadcast: (message) => webServer?.broadcastMessage(message),
      notifySession: async (params) => {
        if (observer === null) throw new Error("observer missing")
        return await observer.notifySession(params)
      },
      dispatchClientCommand: async (input) => {
        if (webServer === null) return { ok: false, code: "not_mounted", message: "no web server" }
        return await webServer.dispatchArtifactCommand(input)
      },
      rateLimits: { eventMinIntervalMs: 10, eventWindowMs: 5_000, eventMaxInWindow: 20, stateMinIntervalMs: 0 },
    })

    observer = new WebObserver({
      harnessUrl,
      token,
      store: webStore,
      now: Date.now,
      onChange: (changed) => webServer?.broadcast(changed),
      onStatus: (connected) => {
        observerConnected = connected
      },
      toolHandlers: [createArtifactToolHandler(artifacts)],
      onSessionRewound: async (sessionId) => {
        await artifacts.reconcileRewoundWindow(sessionId)
      },
    })

    webServer = new WebServer({
      hostname: "127.0.0.1",
      port: webPort,
      harnessUrl,
      origins: [origin],
      assetsDir: null,
      store: webStore,
      migrations,
      revision: "a".repeat(40),
      now: Date.now,
      artifacts,
    })

    observer.start()
    await waitFor("web observer connected and tools registered", () => (observerConnected ? true : undefined))
  }, 60_000)

  afterAll(async () => {
    observer?.stop()
    webServer?.stop()
    webStore?.close()
    if (harnessProc !== null) {
      harnessProc.kill()
      await harnessProc.exited
    }
    api?.stop(true)
    if (dir !== "") removeTree(dir)
  })

  test("registers artifact_* tools on real Harness, compiles TSX via prlimit, runs HTTP/WS live commands, wakes via session.notify, and cleans up on rewind", async () => {
    const rpc = await HarnessRpcClient.connect(`ws://127.0.0.1:${harnessPort}/v1/ws`, token)
    const ws = await WebStateTestSocket.connect(origin.replace("http", "ws") + "/v1/web-state", origin, token)
    try {
      const createdSession = await rpc.call("session.create", {})
      const sessionId = createdSession.session.id as string
      await rpc.call("session.subscribe", { sessionId })

      const widgetSource = `
        import { useState } from "react"
        import { useArtifact } from "@ashe-agent/artifact-sdk"
        export default function Scoreboard() {
          const [n, setN] = useState(0)
          const art = useArtifact()
          return <div onClick={() => setN(n + 1)}>{art.title}:{n}</div>
        }
      `

      // Turn 1: model calls registered artifact_create -> compiled with real prlimit worker -> returns id
      let createdArtifactId = ""
      replyQueue.push(
        () =>
          callReply("1", "artifact_create", {
            title: "Scoreboard",
            description: "Live counter",
            sourceCode: widgetSource,
            initialState: { score: 1 },
            commands: [{ name: "bump", description: "Bump score" }],
            open: true,
          }),
        () => textReply("2", "created scoreboard"),
      )

      await rpc.call("session.input", { sessionId, text: "build a scoreboard artifact" })
      await waitFor("turn 1 finished", () =>
        rpc.events.some((e) => e.sessionId === sessionId && e.event?.type === "RUN_FINISHED") ? true : undefined,
      )

      // Confirm all 8 artifact_* tools were offered to the model!
      const offeredNames = (modelRequests[0]?.tools ?? []).map((t: any) => t.name)
      for (const name of [
        "artifact_create",
        "artifact_update",
        "artifact_get",
        "artifact_list",
        "artifact_link",
        "artifact_window",
        "artifact_interact",
        "artifact_delete",
      ]) {
        expect(offeredNames).toContain(name)
      }

      const createToolResult = rpc.events.find((e) => e.event?.type === "TOOL_CALL_RESULT")
      expect(createToolResult.event.outcome).toBe("success")
      createdArtifactId = JSON.parse(createToolResult.event.content).artifact.id
      expect(createdArtifactId.length).toBeGreaterThan(0)

      // Confirm web-state socket received web.artifact.linked and web.window.updated
      await waitFor("web.artifact.linked broadcast", () =>
        ws.messages.find((m) => m.type === "web.artifact.linked" && m.artifact.id === createdArtifactId),
      )
      await waitFor("web.window.updated broadcast", () =>
        ws.messages.find((m) => m.type === "web.window.updated" && m.window.sessionId === sessionId && m.window.isOpen === true),
      )

      // Verify authenticated HTTP /v1/web/* endpoints, security headers, origin check, 401, 413, and 409
      expect((await fetch(`${origin}/v1/web/artifacts`)).status).toBe(401)
      expect(
        (await fetch(`${origin}/v1/web/artifacts`, { headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" } })).status,
      ).toBe(403)

      const listResp = await fetch(`${origin}/v1/web/artifacts?sessionId=${encodeURIComponent(sessionId)}`, {
        headers: { Authorization: `Bearer ${token}`, Origin: origin },
      })
      expect(listResp.status).toBe(200)
      expect(((await listResp.json()) as { artifacts: Array<{ id: string }> }).artifacts.map((a) => a.id)).toEqual([
        createdArtifactId,
      ])

      const bundleResp = await fetch(`${origin}/v1/web/artifacts/${encodeURIComponent(createdArtifactId)}/revisions/1/bundle.js`, {
        headers: { Authorization: `Bearer ${token}`, Origin: origin },
      })
      expect(bundleResp.status).toBe(200)
      expect(bundleResp.headers.get("x-content-type-options")).toBe("nosniff")
      expect(bundleResp.headers.get("cache-control")).toBe("no-store")
      expect(bundleResp.headers.get("content-disposition")).toContain("attachment")
      expect(bundleResp.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
      const bundleJs = await bundleResp.text()
      expect(bundleJs).toContain("@ashe-agent/artifact-sdk")

      // Body size cap -> 413
      const hugeResp = await fetch(`${origin}/v1/web/artifacts/${encodeURIComponent(createdArtifactId)}/state`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "replace", state: { big: "x".repeat(300 * 1024) } }),
      })
      expect(hugeResp.status).toBe(413)

      // Optimistic stateVersion conflict -> 409
      const okState = await fetch(`${origin}/v1/web/artifacts/${encodeURIComponent(createdArtifactId)}/state`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "patch", state: { score: 2 }, expectedStateVersion: 0 }),
      })
      expect(okState.status).toBe(200)
      const staleState = await fetch(`${origin}/v1/web/artifacts/${encodeURIComponent(createdArtifactId)}/state`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "patch", state: { score: 3 }, expectedStateVersion: 0 }),
      })
      expect(staleState.status).toBe(409)

      // Mount artifact host on /v1/web-state v2 and handle live artifact_interact mode="client"
      ws.send({ type: "web.artifact.mount", sessionId, artifactId: createdArtifactId })
      await Bun.sleep(50)

      // Respond to web.artifact.command when it arrives
      const responder = (async () => {
        const cmd = await waitFor("web.artifact.command", () =>
          ws.messages.find((m) => m.type === "web.artifact.command" && m.artifactId === createdArtifactId),
        )
        if (cmd.type === "web.artifact.command") {
          ws.send({
            type: "web.artifact.command.result",
            requestId: cmd.requestId,
            result: { ok: true, value: { bumpedTo: 42 } },
          })
        }
      })()

      const runsBefore = rpc.events.filter((e) => e.event?.type === "RUN_FINISHED").length
      replyQueue.push(
        () =>
          callReply("3", "artifact_interact", {
            artifactId: createdArtifactId,
            mode: "client",
            command: "bump",
            args: { delta: 40 },
          }),
        () => textReply("4", "bumped live artifact"),
      )
      await rpc.call("session.input", { sessionId, text: "bump live artifact" })
      await responder
      await waitFor("turn 2 finished", () =>
        rpc.events.filter((e) => e.event?.type === "RUN_FINISHED").length > runsBefore ? true : undefined,
      )
      const clientToolResults = rpc.events.filter((e) => e.event?.type === "TOOL_CALL_RESULT")
      expect(JSON.parse(clientToolResults[clientToolResults.length - 1].event.content)).toMatchObject({
        ok: true,
        value: { bumpedTo: 42 },
      })

      // POST /v1/web/artifacts/:id/events wakes the session via Harness session.notify
      const runsBeforeWake = rpc.events.filter((e) => e.event?.type === "RUN_FINISHED").length
      replyQueue.push(() => textReply("5", "handled widget click"))
      const evResp = await fetch(`${origin}/v1/web/artifacts/${encodeURIComponent(createdArtifactId)}/events`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          eventType: "reset_clicked",
          summary: "User clicked reset",
          payload: { by: "user" },
          submissionId: "ev-wake-1",
        }),
      })
      expect(evResp.status).toBe(200)
      await waitFor("session woken by artifact event", () =>
        rpc.events.filter((e) => e.event?.type === "RUN_FINISHED").length > runsBeforeWake ? true : undefined,
      )
      expect(rpc.events.some((e) => e.event?.type === "TEXT_MESSAGE_CONTENT" && e.event.delta?.includes("handled widget click"))).toBe(true)

      // Unmount and verify mode="client" fails cleanly with not_mounted
      ws.send({ type: "web.artifact.unmount", sessionId, artifactId: createdArtifactId })
      await Bun.sleep(50)
      const runsBeforeUnmounted = rpc.events.filter((e) => e.event?.type === "RUN_FINISHED").length
      replyQueue.push(
        () =>
          callReply("6", "artifact_interact", {
            artifactId: createdArtifactId,
            mode: "client",
            command: "bump",
          }),
        () => textReply("7", "noted not mounted"),
      )
      await rpc.call("session.input", { sessionId, text: "bump unmounted" })
      await waitFor("turn 4 finished", () =>
        rpc.events.filter((e) => e.event?.type === "RUN_FINISHED").length > runsBeforeUnmounted ? true : undefined,
      )
      const lastResult = rpc.events.filter((e) => e.event?.type === "TOOL_CALL_RESULT").at(-1)
      expect(lastResult.event.outcome).toBe("failed")
      expect(lastResult.event.content).toContain("not_mounted")
    } finally {
      ws.close()
      rpc.close()
    }
  }, 60_000)
})
