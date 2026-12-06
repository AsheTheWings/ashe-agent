import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { applyMigrations, discoverMigrations } from "../src/migrations.ts"
import { WebServer } from "../src/server.ts"
import { WebStore } from "../src/store.ts"

const migrations = discoverMigrations(join(import.meta.dir, "../migrations"))
const ORIGIN = "http://127.0.0.1:7430"
const OTHER_ORIGIN = "https://evil.example"

const freePort = () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = probe.port!
  probe.stop(true)
  return port
}

const waitFor = async <A>(what: string, predicate: () => A | undefined, timeout = 5_000): Promise<A> => {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = predicate()
    if (value !== undefined) return value
    await Bun.sleep(10)
  }
  throw new Error(`integration proxy: timed out waiting for ${what}; reproduce with bun run test:integration`)
}

describe("web backend Full BFF HTTP and /v1/ws proxy", () => {
  let dir: string
  let store: WebStore
  let server: WebServer
  let harness: ReturnType<typeof Bun.serve<{ origin: string | null }>>
  const seenOrigins: Array<string | null> = []
  const upstreamClosed: Array<{ code: number; reason: string }> = []
  let harnessHits = 0

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ashe-web-bff-proxy-"))
    harness = Bun.serve<{ origin: string | null }>({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, bunServer) {
        harnessHits += 1
        const url = new URL(request.url)
        const origin = request.headers.get("origin")
        if (url.pathname === "/v1/ws") {
          seenOrigins.push(origin)
          if (bunServer.upgrade(request, { data: { origin } })) return undefined
          return new Response("upgrade required", { status: 426 })
        }
        if (url.pathname === "/v1/auth/github/start") {
          return new Response(null, {
            status: 302,
            headers: {
              Location: `https://github.com/login/oauth/authorize?state=xyz&return=${encodeURIComponent(url.searchParams.get("origin") ?? "")}`,
              "Cache-Control": "no-store",
            },
          })
        }
        if (url.pathname === "/v1/auth/password/exchange") {
          if (request.method === "OPTIONS") {
            return new Response(null, {
              status: 204,
              headers: {
                "Access-Control-Allow-Origin": origin ?? "*",
                "Access-Control-Allow-Methods": "POST",
                "Access-Control-Allow-Headers": "Content-Type",
              },
            })
          }
          const payload = (await request.json()) as { password?: string; origin?: string }
          return Response.json(
            { receivedPassword: payload.password ?? null, receivedOrigin: payload.origin ?? null, headerOrigin: origin },
            { status: 200, headers: { "Cache-Control": "no-store" } },
          )
        }
        if (url.pathname === "/v1/auth/identity") {
          return Response.json(
            { auth: request.headers.get("authorization"), query: url.search },
            { status: 200 },
          )
        }
        if (url.pathname === "/v1/content/sess-1/blob-1") {
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              "X-Auth-Seen": request.headers.get("authorization") ?? "",
              Connection: "keep-alive, x-strip-me",
              "X-Strip-Me": "hop",
            },
          })
        }
        if (url.pathname === "/v1/uploads/up-1") {
          return new Response("upload-bytes", { status: 200, headers: { "Content-Type": "text/plain" } })
        }
        if (url.pathname === "/v1/artifacts/art-1/revisions/1/bundle.js") {
          return new Response("export default 42;", { status: 200, headers: { "Content-Type": "text/javascript" } })
        }
        return new Response("not found", { status: 404 })
      },
      websocket: {
        message(ws, raw) {
          if (typeof raw !== "string") {
            ws.send(new Uint8Array([...new Uint8Array(raw), 0xff]))
            return
          }
          const parsed = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> }
          if (parsed.method === "auth.authenticate") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { origin: ws.data.origin } }))
            ws.send(JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: { seq: 1, text: "streamed" } }))
            return
          }
          if (parsed.method === "test.closeCustom") {
            ws.close(4009, "x".repeat(180))
            return
          }
          if (parsed.method === "test.echo") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: parsed.params }))
          }
        },
        close(_ws, code, reason) {
          upstreamClosed.push({ code, reason })
        },
      },
    })

    const db = new Database(join(dir, "web.sqlite"), { create: true })
    db.run("PRAGMA journal_mode = WAL")
    applyMigrations(db, migrations)
    store = new WebStore(db)
    server = new WebServer({
      hostname: "127.0.0.1",
      port: 0,
      harnessUrl: `ws://127.0.0.1:${harness.port}/v1/ws`,
      origins: [ORIGIN],
      assetsDir: null,
      store,
      migrations,
      revision: "bff-proxy-test",
      now: () => 1_800_000_000_000,
    })
  })

  afterAll(() => {
    server.stop()
    store.close()
    harness.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })

  const base = () => `http://127.0.0.1:${server.server.port}`
  const wsBase = () => `ws://127.0.0.1:${server.server.port}`

  test("proxies OAuth 302 redirects manually, POST password exchange bodies, OPTIONS preflight, and content/upload/artifact downloads", async () => {
    const redirect = await fetch(`${base()}/v1/auth/github/start?origin=${encodeURIComponent(ORIGIN)}`, {
      redirect: "manual",
    })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toContain("https://github.com/login/oauth/authorize")
    expect(redirect.headers.get("location")).toContain(encodeURIComponent(ORIGIN))

    const preflight = await fetch(`${base()}/v1/auth/password/exchange`, {
      method: "OPTIONS",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "Content-Type" },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe(ORIGIN)
    expect(preflight.headers.get("access-control-allow-methods")).toBe("POST")

    const exchanged = await fetch(`${base()}/v1/auth/password/exchange`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "secret-password", origin: ORIGIN }),
    })
    expect(exchanged.status).toBe(200)
    expect(await exchanged.json()).toEqual({
      receivedPassword: "secret-password",
      receivedOrigin: ORIGIN,
      headerOrigin: ORIGIN,
    })

    const identity = await fetch(`${base()}/v1/auth/identity?verbose=1`, {
      headers: { Authorization: "Bearer tok-abc", Origin: ORIGIN },
    })
    expect(identity.status).toBe(200)
    expect(await identity.json()).toEqual({ auth: "Bearer tok-abc", query: "?verbose=1" })

    const content = await fetch(`${base()}/v1/content/sess-1/blob-1`, {
      headers: { Authorization: "Bearer tok-content", Origin: ORIGIN },
    })
    expect(content.status).toBe(200)
    expect(content.headers.get("content-type")).toBe("image/png")
    expect(content.headers.get("x-auth-seen")).toBe("Bearer tok-content")
    expect(content.headers.get("x-strip-me")).toBeNull()
    expect(Array.from(new Uint8Array(await content.arrayBuffer()))).toEqual([0x89, 0x50, 0x4e, 0x47])

    expect(await (await fetch(`${base()}/v1/uploads/up-1`, { headers: { Origin: ORIGIN } })).text()).toBe("upload-bytes")
    expect(await (await fetch(`${base()}/v1/artifacts/art-1/revisions/1/bundle.js`, { headers: { Origin: ORIGIN } })).text()).toBe("export default 42;")
  })

  test("rejects disallowed Origin on HTTP proxy and /v1/ws without reaching Harness, and returns 426 on non-upgrade /v1/ws", async () => {
    const hitsBefore = harnessHits
    const badHttp = await fetch(`${base()}/v1/auth/identity`, { headers: { Origin: OTHER_ORIGIN } })
    expect(badHttp.status).toBe(403)
    const badWs = await fetch(`${base()}/v1/ws`, { headers: { Origin: OTHER_ORIGIN } })
    expect(badWs.status).toBe(403)
    const nonUpgrade = await fetch(`${base()}/v1/ws`, { headers: { Origin: ORIGIN } })
    expect(nonUpgrade.status).toBe(426)
    const nonUpgradeNoOrigin = await fetch(`${base()}/v1/ws`)
    expect(nonUpgradeNoOrigin.status).toBe(426)
    expect(harnessHits).toBe(hitsBefore)
  })

  test("relays JSON-RPC handshake, streaming events, binary frames, absent-Origin clients, and close propagation over /v1/ws", async () => {
    // 1. Browser client with allowed Origin: text JSON-RPC + streaming + binary relay + client-initiated close propagation
    const received: Array<string | Uint8Array> = []
    const ws = new WebSocket(`${wsBase()}/v1/ws`, { headers: { origin: ORIGIN } } as never)
    ws.binaryType = "arraybuffer"
    ws.onmessage = (event) => {
      if (typeof event.data === "string") received.push(event.data)
      else received.push(new Uint8Array(event.data as ArrayBuffer))
    }
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = () => reject(new Error("ws open failed"))
    })
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.authenticate", params: {} }))
    ws.send(new Uint8Array([1, 2, 3]))
    await waitFor("handshake, stream, and binary echo", () => (received.length >= 3 ? true : undefined))
    expect(JSON.parse(received[0] as string)).toEqual({ jsonrpc: "2.0", id: 1, result: { origin: ORIGIN } })
    expect(JSON.parse(received[1] as string)).toEqual({ jsonrpc: "2.0", method: "session.event", params: { seq: 1, text: "streamed" } })
    expect(Array.from(received[2] as Uint8Array)).toEqual([1, 2, 3, 0xff])

    const closedBefore = upstreamClosed.length
    ws.close(4002, "client done")
    await waitFor("upstream close propagation", () => (upstreamClosed.length > closedBefore ? true : undefined))
    expect(upstreamClosed[upstreamClosed.length - 1]).toEqual({ code: 4002, reason: "client done" })

    // 2. Programmatic Harness Client without Origin header + upstream close with >123-byte reason clamping
    const cliMessages: Array<string> = []
    let cliClosed: { code: number; reason: string } | undefined
    const cliWs = new WebSocket(`${wsBase()}/v1/ws`)
    cliWs.onmessage = (event) => cliMessages.push(String(event.data))
    cliWs.onclose = (event) => {
      cliClosed = { code: event.code, reason: event.reason }
    }
    await new Promise<void>((resolve, reject) => {
      cliWs.onopen = () => resolve()
      cliWs.onerror = () => reject(new Error("cli ws open failed"))
    })
    cliWs.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "auth.authenticate", params: {} }))
    await waitFor("cli auth response", () => (cliMessages.length >= 1 ? true : undefined))
    expect(JSON.parse(cliMessages[0]!)).toEqual({ jsonrpc: "2.0", id: 2, result: { origin: null } })

    cliWs.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "test.closeCustom", params: {} }))
    const closeInfo = await waitFor("upstream custom close", () => cliClosed)
    expect(closeInfo.code).toBe(4009)
    expect(Buffer.byteLength(closeInfo.reason, "utf8")).toBe(123)
  })

  test("returns 502 without leaking host details on unreachable Harness HTTP, and closes /v1/ws with sanitized 1011", async () => {
    const deadPort = freePort()
    const deadDbDir = mkdtempSync(join(tmpdir(), "ashe-web-bff-dead-"))
    const db = new Database(join(deadDbDir, "web.sqlite"), { create: true })
    applyMigrations(db, migrations)
    const deadStore = new WebStore(db)
    const deadServer = new WebServer({
      hostname: "127.0.0.1",
      port: 0,
      harnessUrl: `ws://127.0.0.1:${deadPort}/v1/ws`,
      origins: [ORIGIN],
      assetsDir: null,
      store: deadStore,
      migrations,
      revision: "dead-test",
      now: () => 1_800_000_000_000,
    })
    try {
      const response = await fetch(`http://127.0.0.1:${deadServer.server.port}/v1/auth/methods`, {
        headers: { Origin: ORIGIN },
      })
      expect(response.status).toBe(502)
      const text = await response.text()
      expect(text).not.toContain(String(deadPort))
      expect(text).not.toContain("127.0.0.1")

      let closed: { code: number; reason: string } | undefined
      const ws = new WebSocket(`ws://127.0.0.1:${deadServer.server.port}/v1/ws`, { headers: { origin: ORIGIN } } as never)
      ws.onclose = (event) => {
        closed = { code: event.code, reason: event.reason }
      }
      const result = await waitFor("unreachable ws close", () => closed)
      expect(result.code).toBe(1011)
    } finally {
      deadServer.stop()
      deadStore.close()
      rmSync(deadDbDir, { recursive: true, force: true })
    }
  })

  test("buffers pre-open client frames and flushes them in FIFO order once the Harness opens", async () => {
    const upgradeGate = Promise.withResolvers<void>()
    let upgradePending = false
    const receivedByUpstream: Array<string> = []
    const gatedHarness = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, bunServer) {
        if (new URL(request.url).pathname === "/v1/ws") {
          upgradePending = true
          await upgradeGate.promise
          if (bunServer.upgrade(request, { data: undefined })) return undefined
        }
        return new Response("not found", { status: 404 })
      },
      websocket: {
        message(ws, raw) {
          const text = String(raw)
          receivedByUpstream.push(text)
          ws.send(`ack:${text}`)
        },
      },
    })
    const fifoDir = mkdtempSync(join(tmpdir(), "ashe-web-bff-fifo-"))
    const fifoDb = new Database(join(fifoDir, "web.sqlite"), { create: true })
    applyMigrations(fifoDb, migrations)
    const fifoStore = new WebStore(fifoDb)
    const fifoServer = new WebServer({
      hostname: "127.0.0.1",
      port: 0,
      harnessUrl: `ws://127.0.0.1:${gatedHarness.port}/v1/ws`,
      origins: [ORIGIN],
      assetsDir: null,
      store: fifoStore,
      migrations,
      revision: "fifo-test",
      now: () => 1_800_000_000_000,
    })
    try {
      const replies: Array<string> = []
      const ws = new WebSocket(`ws://127.0.0.1:${fifoServer.server.port}/v1/ws`, { headers: { origin: ORIGIN } } as never)
      ws.onmessage = (event) => replies.push(String(event.data))
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve()
        ws.onerror = () => reject(new Error("fifo ws open failed"))
      })
      await waitFor("upstream upgrade pending", () => (upgradePending ? true : undefined))
      ws.send("first")
      ws.send("second")
      upgradeGate.resolve()
      await waitFor("FIFO echoed frames", () => (replies.length >= 2 ? true : undefined))
      expect(receivedByUpstream).toEqual(["first", "second"])
      expect(replies).toEqual(["ack:first", "ack:second"])
      ws.close()
    } finally {
      upgradeGate.resolve()
      fifoServer.stop()
      fifoStore.close()
      gatedHarness.stop(true)
      rmSync(fifoDir, { recursive: true, force: true })
    }
  })

  test("fails closed when pre-open client frame queue exceeds frame-count or byte ceiling, and tears down on WebServer.stop()", async () => {
    // 1. Pre-open queue overflow (use a slow-handshaking TCP listener that accepts TCP without sending HTTP 101)
    const stalledSockets: Array<import("bun").Socket<unknown>> = []
    const stalled = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) { stalledSockets.push(socket) },
        data() {},
      },
    })
    const qDir = mkdtempSync(join(tmpdir(), "ashe-web-bff-queue-"))
    const qDb = new Database(join(qDir, "web.sqlite"), { create: true })
    applyMigrations(qDb, migrations)
    const qStore = new WebStore(qDb)
    const qServer = new WebServer({
      hostname: "127.0.0.1",
      port: 0,
      harnessUrl: `ws://127.0.0.1:${stalled.port}/v1/ws`,
      origins: [ORIGIN],
      assetsDir: null,
      store: qStore,
      migrations,
      revision: "queue-test",
      now: () => 1_800_000_000_000,
      proxyLimits: { maxPreOpenFrames: 2, maxPreOpenBytes: 64 },
    })
    try {
      // Exceed frame count limit (> 2 frames)
      let countClosed: { code: number; reason: string } | undefined
      const wsCount = new WebSocket(`ws://127.0.0.1:${qServer.server.port}/v1/ws`, { headers: { origin: ORIGIN } } as never)
      wsCount.onclose = (event) => {
        countClosed = { code: event.code, reason: event.reason }
      }
      await new Promise<void>((resolve, reject) => {
        wsCount.onopen = () => resolve()
        wsCount.onerror = () => reject(new Error("wsCount open failed"))
      })
      wsCount.send("a")
      wsCount.send("b")
      wsCount.send("c")
      const countResult = await waitFor("frame-count overflow close", () => countClosed)
      expect(countResult.code).toBe(1008)

      // Exceed byte limit (> 64 bytes in a single frame)
      let byteClosed: { code: number; reason: string } | undefined
      const wsBytes = new WebSocket(`ws://127.0.0.1:${qServer.server.port}/v1/ws`, { headers: { origin: ORIGIN } } as never)
      wsBytes.onclose = (event) => {
        byteClosed = { code: event.code, reason: event.reason }
      }
      await new Promise<void>((resolve, reject) => {
        wsBytes.onopen = () => resolve()
        wsBytes.onerror = () => reject(new Error("wsBytes open failed"))
      })
      wsBytes.send("x".repeat(65))
      const byteResult = await waitFor("byte-cap overflow close", () => byteClosed)
      expect(byteResult.code).toBe(1008)
    } finally {
      qServer.stop()
      qStore.close()
      for (const s of stalledSockets) s.end()
      stalled.stop(true)
      rmSync(qDir, { recursive: true, force: true })
    }

    // 2. Clean teardown on WebServer.stop()
    const stopDir = mkdtempSync(join(tmpdir(), "ashe-web-bff-stop-"))
    const stopDb = new Database(join(stopDir, "web.sqlite"), { create: true })
    applyMigrations(stopDb, migrations)
    const stopStore = new WebStore(stopDb)
    const stopServer = new WebServer({
      hostname: "127.0.0.1",
      port: 0,
      harnessUrl: `ws://127.0.0.1:${harness.port}/v1/ws`,
      origins: [ORIGIN],
      assetsDir: null,
      store: stopStore,
      migrations,
      revision: "stop-test",
      now: () => 1_800_000_000_000,
    })
    try {
      let stopClosed: { code: number; reason: string } | undefined
      const stopReplies: Array<string> = []
      const wsStop = new WebSocket(`ws://127.0.0.1:${stopServer.server.port}/v1/ws`, { headers: { origin: ORIGIN } } as never)
      wsStop.onmessage = (event) => stopReplies.push(String(event.data))
      wsStop.onclose = (event) => {
        stopClosed = { code: event.code, reason: event.reason }
      }
      await new Promise<void>((resolve, reject) => {
        wsStop.onopen = () => resolve()
        wsStop.onerror = () => reject(new Error("wsStop open failed"))
      })
      wsStop.send(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "test.echo", params: { ok: true } }))
      await waitFor("echo reply before stop", () => (stopReplies.length >= 1 ? true : undefined))
      const upstreamBefore = upstreamClosed.length
      stopServer.stop()
      const closedResult = await waitFor("stop teardown close", () => stopClosed)
      expect(closedResult.code).toBe(1001)
      expect(closedResult.reason).toBe("server stopping")
      await waitFor("upstream stop close", () => (upstreamClosed.length > upstreamBefore ? true : undefined))
    } finally {
      stopStore.close()
      rmSync(stopDir, { recursive: true, force: true })
    }
  })
})
