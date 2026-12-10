import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { WEB_PROTOCOL_VERSION } from "@ashe-agent/web-shared/web-state"

/*
 * Qualifies the web image `bun run test:web-image` names: its annotations
 * carry the revision, and the exact container serves the browser shell
 * while accepting an online-validated web-state operation.
 */

const layout = process.env.ASHE_AGENT_QUALIFICATION_IMAGE
const revision = process.env.ASHE_AGENT_QUALIFICATION_REVISION
if (layout === undefined || revision === undefined) {
  throw new Error("ASHE_AGENT_QUALIFICATION_IMAGE and _REVISION name no image; run bun run test:web-image")
}

const layoutTag = "qualified"
const dir = mkdtempSync(join(tmpdir(), "aa-web-"))
const name = `ashe-agent-web-qualification-${process.pid}`
const credentials = join(dir, "credentials")
mkdirSync(credentials, { recursive: true, mode: 0o700 })
writeFileSync(join(credentials, "observer"), "observer-token", { mode: 0o600 })
chmodSync(credentials, 0o700)
chmodSync(join(credentials, "observer"), 0o600)
const data = join(dir, "data")
mkdirSync(data, { recursive: true, mode: 0o777 })
chmodSync(data, 0o777)
let harness: ReturnType<typeof Bun.serve> | null = null
let observerSocket: import("bun").ServerWebSocket<unknown> | null = null
let observerToolsRegistered = false
const toolResponses = new Map<string, { outcome: string; content: string }>()
let webPort = 0
let loadedImage = ""
let containerEnv: Array<string> = []

const podman = (...args: Array<string>) => {
  const base = [
    "--root", join(dir, "storage"), "--runroot", join(dir, "run"), "--tmpdir", join(dir, "tmp"),
    "--storage-driver", "vfs", "--cgroup-manager", "cgroupfs", "--events-backend", "file",
  ]
  return Bun.spawnSync(["podman", ...base, ...args], { timeout: 120_000 })
}

const podmanOk = (...args: Array<string>) => {
  const result = podman(...args)
  if (result.exitCode !== 0) throw new Error(`podman ${args[0]}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

const freePort = () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = server.port!
  server.stop(true)
  return port
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>

const summary = {
  id: "session-image",
  sessionDir: "/tmp/session-image",
  title: null,
  titleSource: "auto",
  agent: { sessionId: "session-image", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
  selection: { title: "untitled", model: { id: null, temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
  activeSelection: null,
  titleSettings: {},
  activity: "idle",
  createdAt: 1,
  lastSeq: 0,
}

beforeAll(async () => {
  mkdirSync(join(dir, "tmp"))
  const owned = Bun.spawnSync(["podman", "unshare", "chown", "-R", "65532:65532", credentials])
  if (owned.exitCode !== 0) throw new Error(`podman unshare chown: ${owned.stderr.toString()}`)
  harness = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url)
      if (url.pathname === "/v1/auth/identity") {
        const token = request.headers.get("authorization")?.replace(/^Bearer /, "")
        if (token !== "user-token" && token !== "observer-token") return new Response("no", { status: 401 })
        return Response.json({ principal: { kind: "login", loginId: "image" }, harnessId: "harness-image", credentialExpiresAt: null })
      }
      if (server.upgrade(request, { data: {} })) return undefined
      return new Response("not found", { status: 404 })
    },
    websocket: {
      close(socket) {
        if (socket === observerSocket) {
          observerSocket = null
          observerToolsRegistered = false
        }
      },
      message(socket, raw) {
        const request = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, unknown> }
        const respond = (result: unknown) => socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
        if (request.method === "auth.authenticate") {
          if (request.params.token === "observer-token") {
            observerSocket = socket
            observerToolsRegistered = false
          }
          respond({ principal: { kind: "token", tokenId: "observer", name: "observer" } })
        }
        else if (request.method === "client.setActions") respond({})
        else if (request.method === "client.registerTitles") {
          const titles = Array.isArray(request.params.titles) ? (request.params.titles as Array<{ key: string }>) : []
          respond({ registered: titles.map((title) => title.key) })
        }
        else if (request.method === "client.registerTools") {
          const namespace = String(request.params.namespace ?? "")
          const tools = Array.isArray(request.params.tools) ? (request.params.tools as Array<{ name: string }>) : []
          if (socket === observerSocket) observerToolsRegistered = true
          respond({ registered: tools.map((tool) => `${namespace}_${tool.name}`) })
        }
        else if (request.method === "client.tool.respond") {
          toolResponses.set(String(request.params.invocationId ?? ""), {
            outcome: String(request.params.outcome ?? ""),
            content: String(request.params.content ?? ""),
          })
          respond({})
        }
        else if (request.method === "session.list") respond({ sessions: [summary] })
        else if (request.method === "session.subscribe") respond({ session: summary })
        else if (request.method === "session.observe") respond({
          sessionId: summary.id,
          revision: "rev-1",
          cursor: 0,
          selection: summary.selection,
          activeSelection: null,
          titleSettings: {},
          pending: [],
          execution: { activeTurnId: null, activity: "idle", canRetry: false, retryReason: null, canRewind: false, canFork: false, activeWorkflow: "none", restorePending: false },
          userTurnIds: [],
          checkpointWindow: { position: 1, checkpointWindowSize: 0, maxCheckpointWindowSize: null, reserve: 40_000, latestSnapshotId: null },
          providerUsage: { inputTokens: null, outputTokens: null, reasoningTokens: null, cachedTokens: null, cacheMeasuredInputTokens: null, modelCalls: 0, rewindCount: 0 },
          attention: [],
          pendingActions: [],
        })
        else respond({})
      },
    },
  })
  webPort = freePort()
  const image = podmanOk("pull", "--quiet", `oci:${layout}:${layoutTag}`)
  loadedImage = image
  const environment = [
    "--env", "ASHE_AGENT_PROFILE=production",
    "--env", "ASHE_AGENT_WEB_STATE_DIR=/data",
    "--env", "ASHE_AGENT_WEB_LISTEN_HOST=127.0.0.1",
    "--env", `ASHE_AGENT_WEB_LISTEN_PORT=${webPort}`,
    "--env", `ASHE_AGENT_WEB_HARNESS_URL=ws://127.0.0.1:${harness.port}/v1/ws`,
    "--env", `ASHE_AGENT_WEB_ORIGINS=["http://127.0.0.1:${webPort}"]`,
    "--env", "ASHE_AGENT_WEB_OBSERVER_CREDENTIAL_FILE=/run/credentials/observer",
    "--env", "ASHE_AGENT_WEB_ASSETS_DIR=/app",
    "--env", "ASHE_AGENT_WEB_MIGRATIONS_DIR=/app/migrations",
    "--env", "ASHE_AGENT_WEB_INACTIVITY_DAYS=3",
    "--env", "ASHE_AGENT_DEPLOYMENT_ENVIRONMENT=qualification",
    "--env", "OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:1",
    "--env", "OTEL_TRACES_EXPORTER=none",
    "--env", "OTEL_METRICS_EXPORTER=none",
    "--env", "OTEL_LOGS_EXPORTER=none",
  ]
  containerEnv = environment
  podmanOk(
    "run", "--rm", "--network", "host",
    "--volume", `${data}:/data:rw,z`, "--volume", `${credentials}:/run/credentials:ro,z`,
    ...environment, image, "migrate",
  )
  podmanOk(
    "run", "--detach", "--name", name, "--read-only", "--network", "host",
    "--tmpfs", "/tmp:rw,size=128m",
    "--volume", `${data}:/data:rw,z`, "--volume", `${credentials}:/run/credentials:ro,z`,
    "--cap-drop", "all", "--security-opt", "no-new-privileges",
    ...environment, image,
  )
  const deadline = Date.now() + 60_000
  for (;;) {
    const status = await fetch(`http://127.0.0.1:${webPort}/v1/web/health`).then((response) => response.status, () => 0)
    if (status === 200) break
    if (podmanOk("inspect", "--format", "{{.State.Running}}", name) !== "true") {
      const logs = podman("logs", name)
      throw new Error(`the image's container stopped: ${logs.stdout.toString()}${logs.stderr.toString()}`)
    }
    if (Date.now() > deadline) throw new Error(`the image never became ready on ${webPort}`)
    await Bun.sleep(200)
  }
}, 180_000)

afterAll(() => {
  podman("rm", "--force", "--time", "0", name)
  podman("unshare", "rm", "-rf", dir)
  harness?.stop(true)
}, 60_000)

const base = () => `http://127.0.0.1:${webPort}`

describe("the web image", () => {
  test("its manifest is annotated with the revision, source, and version", () => {
    const index = readJson(join(layout, "index.json")) as { manifests: Array<{ digest: string }> }
    expect(index.manifests).toHaveLength(1)
    const digest = (index.manifests[0]?.digest ?? "").replace("sha256:", "")
    const manifest = readJson(join(layout, "blobs/sha256", digest)) as { annotations: Record<string, string> }
    expect(manifest.annotations["org.opencontainers.image.revision"]).toBe(revision)
    expect(manifest.annotations["org.opencontainers.image.source"]).toMatch(/^https:\/\//)
    expect(manifest.annotations["org.opencontainers.image.version"]).toBe("0.0.0")
  })

  test("serves the built shell from the backend with no static state fallthrough", async () => {
    const page = await fetch(`${base()}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get("cache-control")).toBe("no-cache")
    expect(page.headers.get("x-content-type-options")).toBe("nosniff")
    const html = await page.text()
    expect(html).toContain("<title>AsheAgent</title>")
    const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
    expect(asset).toBeDefined()
    const script = await fetch(`${base()}${asset}`)
    expect(script.status).toBe(200)
    expect(script.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect((await fetch(`${base()}/missing`)).status).toBe(404)
    expect((await fetch(`${base()}/assets/missing.js`)).status).toBe(404)
    expect((await fetch(`${base()}/web.sqlite`)).status).toBe(404)
  })

  test("accepts an online-validated web-state operation from the exact image", async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${webPort}/v1/web-state`, { headers: { origin: `http://127.0.0.1:${webPort}` } } as never)
    const messages: Array<any> = []
    socket.onmessage = (event) => { if (typeof event.data === "string") messages.push(JSON.parse(event.data)) }
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("web state did not open")) })
    socket.send(JSON.stringify({ type: "web.authenticate", token: "user-token", protocolVersion: WEB_PROTOCOL_VERSION }))
    const deadline = Date.now() + 5_000
    while (!messages.some((message) => message.type === "web.snapshot")) {
      if (Date.now() > deadline) throw new Error("no web snapshot")
      await Bun.sleep(20)
    }
    socket.send(JSON.stringify({ type: "web.command", command: { kind: "organization.set", operationId: "image-op", sessionId: "session-image", patch: { pinned: true } } }))
    while (!messages.some((message) => message.type === "web.receipt" && message.operationId === "image-op")) {
      if (Date.now() > deadline) throw new Error("no web receipt")
      await Bun.sleep(20)
    }
    expect(messages.find((message) => message.type === "web.receipt" && message.operationId === "image-op")).toMatchObject({ outcome: "confirmed" })
    socket.close()
  })

  test("proxies Harness HTTP and /v1/ws through the exact image with origin enforcement", async () => {
    const identity = await fetch(`${base()}/v1/auth/identity`, {
      headers: { Authorization: "Bearer user-token", Origin: base() },
    })
    expect(identity.status).toBe(200)
    expect(await identity.json()).toMatchObject({ harnessId: "harness-image" })

    expect((await fetch(`${base()}/v1/auth/identity`, { headers: { Origin: "https://evil.example" } })).status).toBe(403)
    expect((await fetch(`${base()}/v1/ws`, { headers: { Origin: "https://evil.example" } })).status).toBe(403)
    expect((await fetch(`${base()}/v1/ws`, { headers: { Origin: base() } })).status).toBe(426)

    const ws = new WebSocket(`ws://127.0.0.1:${webPort}/v1/ws`, { headers: { origin: base() } } as never)
    const replies: Array<Record<string, unknown>> = []
    ws.onmessage = (event) => {
      if (typeof event.data === "string") replies.push(JSON.parse(event.data) as Record<string, unknown>)
    }
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = () => reject(new Error("proxied /v1/ws did not open"))
    })
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.authenticate", params: { token: "user-token" } }))
    const deadline = Date.now() + 5_000
    while (!replies.some((message) => message.id === 1)) {
      if (Date.now() > deadline) throw new Error("no proxied auth.authenticate reply")
      await Bun.sleep(20)
    }
    expect(replies.find((message) => message.id === 1)).toMatchObject({
      result: { principal: { kind: "token", tokenId: "observer" } },
    })
    ws.close()
  })

  test("compiles a custom React/TSX artifact via prlimit inside the read-only container with /tmp tmpfs and serves its bundle", async () => {
    const deadline = Date.now() + 15_000
    while (observerSocket === null || !observerToolsRegistered) {
      if (Date.now() > deadline) throw new Error("observer never registered artifact tools")
      await Bun.sleep(20)
    }
    const invocationId = "qual-image-artifact-create"
    observerSocket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "client.tool.invoke",
        params: {
          invocationId,
          sessionId: summary.id,
          tool: "artifact_create",
          arguments: {
            title: "Container Widget",
            description: "Compiled inside read-only container",
            sourceCode: `
              import { useArtifact } from "@ashe-agent/artifact-sdk"
              export default function Widget() {
                const art = useArtifact()
                return <div>{art.title}</div>
              }
            `,
            initialState: { ready: true },
            open: true,
          },
        },
      }),
    )
    while (!toolResponses.has(invocationId)) {
      if (Date.now() > deadline) throw new Error("timed out waiting for artifact_create response from container")
      await Bun.sleep(20)
    }
    const response = toolResponses.get(invocationId)!
    expect(response.outcome).toBe("success")
    const parsed = JSON.parse(response.content) as { artifact: { id: string; currentRevision: number } }
    const bundleResp = await fetch(
      `${base()}/v1/web/artifacts/${encodeURIComponent(parsed.artifact.id)}/revisions/${parsed.artifact.currentRevision}/bundle.js`,
      { headers: { Authorization: "Bearer user-token", Origin: base() } },
    )
    expect(bundleResp.status).toBe(200)
    expect(bundleResp.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
    expect(await bundleResp.text()).toContain("@ashe-agent/artifact-sdk")
  }, 30_000)

  test("ships Stockfish 19 + GPL notice, runs Chess MultiPV analysis, blocks unauthenticated /chess-assets, and dumps both web.sqlite and chess.sqlite", async () => {
    const licenseText = podmanOk("exec", name, "/bin/cat", "/app/LICENSE-stockfish")
    expect(licenseText).toContain("Stockfish 19")
    expect(licenseText).toContain("sf_19")

    // Unauthenticated /chess-assets/ static fallthrough is refused; authenticated /v1/web/chess/assets/ serves catalog
    expect((await fetch(`${base()}/chess-assets/catalog.json`)).status).toBe(404)
    const catalogResp = await fetch(`${base()}/v1/web/chess/assets/catalog.json`, {
      headers: { Authorization: "Bearer user-token", Origin: base() },
    })
    expect(catalogResp.status).toBe(200)
    const catalog = (await catalogResp.json()) as { boards: Array<unknown>; pieces: Array<unknown> }
    expect(catalog.boards.length).toBeGreaterThanOrEqual(6)
    expect(catalog.pieces.length).toBeGreaterThanOrEqual(1)

    // Native /usr/local/bin/stockfish executes MultiPV analysis inside the read-only container
    const analyzeResp = await fetch(`${base()}/v1/web/chess/analyze`, {
      method: "POST",
      headers: {
        Authorization: "Bearer user-token",
        Origin: base(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        depth: 6,
        moveTimeMs: 1500,
        multiPv: 2,
      }),
    })
    expect(analyzeResp.status).toBe(200)
    const analyzed = (await analyzeResp.json()) as {
      analysis: { bestMoveUci: string | null; lines: Array<{ pvSan: Array<string> }> }
    }
    expect(analyzed.analysis.bestMoveUci).toMatch(/^[a-h][1-8][a-h][1-8][qrbn]?$/)
    expect(analyzed.analysis.lines.length).toBeGreaterThanOrEqual(2)
    expect(analyzed.analysis.lines[0]!.pvSan.length).toBeGreaterThanOrEqual(1)

    // Create a persistent chess game so chess.sqlite has data, then run atomic dual dump
    const createResp = await fetch(`${base()}/v1/web/chess/games`, {
      method: "POST",
      headers: {
        Authorization: "Bearer user-token",
        Origin: base(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Container Qualification Game",
        seats: { white: { kind: "human" }, black: { kind: "human" } },
      }),
    })
    expect(createResp.status).toBe(201)

    const dumps = join(data, "dumps")
    mkdirSync(dumps, { recursive: true, mode: 0o777 })
    chmodSync(dumps, 0o777)
    const dumpOut = podmanOk(
      "run", "--rm", "--read-only", "--network", "none",
      "--tmpfs", "/tmp:rw,size=128m",
      "--volume", `${data}:/data:rw,z`,
      "--cap-drop", "all", "--security-opt", "no-new-privileges",
      ...containerEnv, loadedImage, "db", "dump", "/data/dumps/web.sqlite",
    )
    expect(dumpOut).toContain("wrote /data/dumps/web.sqlite")
    expect(dumpOut).toContain("wrote /data/dumps/chess.sqlite")
    expect(existsSync(join(dumps, "web.sqlite"))).toBe(true)
    expect(existsSync(join(dumps, "chess.sqlite"))).toBe(true)
    expect(statSync(join(dumps, "web.sqlite")).size).toBeGreaterThan(0)
    expect(statSync(join(dumps, "chess.sqlite")).size).toBeGreaterThan(0)
  }, 60_000)
})
