import { describe, expect, test } from "bun:test"
import { Redacted, Result, Schema } from "effect"
import { RemoteHttpPath, RemoteWsPath } from "@ashe-agent/protocol"
import { createApiToken } from "../src/auth/credentials.ts"
import { RESERVED_NAMESPACES } from "../src/inputs/shapes.ts"
import { parseBrowserLivePath, parseBrowserVncPath, startWebSocketServer } from "../src/server/websocket.ts"
import { BrowserManager } from "../src/tools/browser/index.ts"
import type { ToolRun } from "../src/agent/tools.ts"
import { builtinTools } from "../src/tools/builtin.ts"
import { ShellProcesses } from "../src/tools/shell/index.ts"
import { AgentHarness, callTools, say, toolResults } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"

const makeTestRun = (sessionId: string): ToolRun => ({
  sessionId,
  runId: "r1",
  title: "untitled",
  modelCallId: "m1",
  toolCallId: "t1",
  cwd: process.cwd(),
  imageInput: true,
  signal: new AbortController().signal,
  deadline: Date.now() + 30_000,
  clock: {
    now: () => Date.now(),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
  note: () => {},
  offered: () => true,
  authorize: async () => {},
  started: () => {},
  onCancel: () => {},
  programCall: () => {},
})

const TEST_TOKEN = "bctl_test_token_12345"
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII="

interface MockBrowserctlOptions {
  readonly initialView?: "window" | "screencast" | "none"
  readonly canTakeover?: boolean
  readonly omitCanTakeover?: boolean
}

interface MockSession {
  readonly id: string
  provider: string
  source: string
  view: "window" | "screencast" | "none"
  takeover: boolean
  canTakeover?: boolean
  closed: boolean
}

function startMockBrowserctl(options: MockBrowserctlOptions = {}) {
  const view = options.initialView ?? "window"
  const sessionsByMcp = new Map<string, MockSession>()
  const sessionsById = new Map<string, MockSession>()
  const closedIds: Array<string> = []
  const calls: Array<{ tool: string; args: Record<string, unknown>; auth: string | null }> = []
  const liveRequests: Array<{ url: string; auth: string | null }> = []
  const takeoverRequests: Array<{ method: string; path: string; auth: string | null }> = []
  const vncReceived: Array<string | Uint8Array> = []
  let failNextNavigateTakenOver = false
  let abortedStreams = 0
  let nextSessionSeq = 1
  let nextMcpSeq = 1
  let nextStreamAbortedResolve: (() => void) | null = null
  const waitForStreamAbort = () =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for upstream live-view abort")), 5_000)
      nextStreamAbortedResolve = () => {
        clearTimeout(timer)
        resolve()
      }
    })

  const jsonRpc = (id: unknown, result: unknown, mcpSessionId?: string) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(mcpSessionId === undefined ? {} : { "mcp-session-id": mcpSessionId }),
      },
    })

  const server = Bun.serve<{ readonly sessionId: string }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url)
      const auth = request.headers.get("authorization")
      if (auth !== `Bearer ${TEST_TOKEN}`) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })
      }

      const vncMatch = /^\/v1\/sessions\/([^/]+)\/live\/vnc$/u.exec(url.pathname)
      if (vncMatch !== null) {
        const session = sessionsById.get(decodeURIComponent(vncMatch[1]!))
        if (!session || session.closed) {
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404 })
        }
        if (!session.takeover) {
          return new Response(JSON.stringify({ error: "takeover not active" }), { status: 409 })
        }
        if (server.upgrade(request, { data: { sessionId: session.id } })) return undefined
        return new Response("upgrade required", { status: 426 })
      }

      const takeoverMatch = /^\/v1\/sessions\/([^/]+)\/takeover(\/release)?$/u.exec(url.pathname)
      if (takeoverMatch !== null && request.method === "POST") {
        takeoverRequests.push({ method: request.method, path: url.pathname, auth })
        const session = sessionsById.get(decodeURIComponent(takeoverMatch[1]!))
        if (!session || session.closed) {
          return new Response(JSON.stringify({ error: "session not found" }), { status: 404 })
        }
        const release = takeoverMatch[2] === "/release"
        if (!release && session.takeover) {
          return new Response(JSON.stringify({ error: "session already taken over" }), { status: 409 })
        }
        session.takeover = !release
        return new Response(JSON.stringify({ session, takeover: session.takeover }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }

      if (url.pathname.startsWith("/v1/sessions/") && url.pathname.includes("/live/")) {
        liveRequests.push({ url: `${url.pathname}${url.search}`, auth })
        const isWindow = url.pathname.endsWith("/live/window")
        const isScreencast = url.pathname.endsWith("/live/screencast")
        if (!isWindow && !isScreencast) {
          return new Response("not found", { status: 404, headers: { "Cache-Control": "no-store" } })
        }
        const contentType = isWindow
          ? "video/mp4"
          : "multipart/x-mixed-replace; boundary=browserctl-frame"
        const firstChunk = new TextEncoder().encode(isWindow ? "FAKE_MP4_CHUNK_1" : "--browserctl-frame\r\nContent-Type: image/jpeg\r\n\r\nFRAME1\r\n")
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(firstChunk)
            const onAbort = () => {
              abortedStreams += 1
              nextStreamAbortedResolve?.()
              nextStreamAbortedResolve = null
              try {
                controller.close()
              } catch {}
            }
            if (request.signal.aborted) onAbort()
            else request.signal.addEventListener("abort", onAbort, { once: true })
          },
        })
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Cache-Control": "no-store",
          },
        })
      }

      if (url.pathname === "/mcp") {
        if (request.method === "DELETE") {
          return new Response(null, { status: 204 })
        }
        if (request.method === "GET") {
          return new Response(null, { status: 405 })
        }
        const body = (await request.json()) as {
          id?: unknown
          method: string
          params?: { name?: string; arguments?: Record<string, unknown> }
        }
        if (body.method === "initialize") {
          const mcpId = `mcp-${nextMcpSeq++}`
          return jsonRpc(
            body.id ?? 1,
            {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "mock-browserctl", version: "0.0.0" },
            },
            mcpId,
          )
        }
        if (body.method.startsWith("notifications/")) {
          return new Response(null, { status: 202 })
        }
        const mcpId = request.headers.get("mcp-session-id") ?? "default"
        if (body.method === "tools/call") {
          const name = body.params?.name ?? ""
          const args = body.params?.arguments ?? {}
          calls.push({ tool: name, args, auth })
          if (name === "session_open") {
            const id = `s-mock-${nextSessionSeq++}`
            const session: MockSession = {
              id,
              provider: "managed",
              source: typeof args.profile === "string" ? `profile:${args.profile}` : "ephemeral",
              view,
              takeover: false,
              ...(options.omitCanTakeover ? {} : { canTakeover: options.canTakeover ?? false }),
              closed: false,
            }
            sessionsByMcp.set(mcpId, session)
            sessionsById.set(id, session)
            return jsonRpc(body.id, {
              content: [{ type: "text", text: JSON.stringify(session) }],
            })
          }
          const session = sessionsByMcp.get(mcpId)
          if (!session || session.closed) {
            return jsonRpc(body.id, {
              isError: true,
              content: [{ type: "text", text: "session not found" }],
            })
          }
          if (name === "session_status") {
            return jsonRpc(body.id, {
              content: [{ type: "text", text: JSON.stringify(session) }],
            })
          }
          if (name === "session_close") {
            session.closed = true
            closedIds.push(session.id)
            sessionsByMcp.delete(mcpId)
            return jsonRpc(body.id, {
              content: [{ type: "text", text: JSON.stringify({ closed: true, id: session.id }) }],
            })
          }
          if (name === "browser_navigate") {
            if (failNextNavigateTakenOver) {
              failNextNavigateTakenOver = false
              session.takeover = true
              return jsonRpc(body.id, {
                isError: true,
                content: [{ type: "text", text: "Session has been taken over by an operator." }],
              })
            }
            return jsonRpc(body.id, {
              content: [{ type: "text", text: `Navigated to ${String(args.url)}` }],
            })
          }
          if (name === "browser_snapshot") {
            return jsonRpc(body.id, {
              content: [{ type: "text", text: `- document "Example Page"` }],
            })
          }
          if (name === "browser_take_screenshot") {
            return jsonRpc(body.id, {
              content: [
                { type: "text", text: "Screenshot captured." },
                { type: "image", mimeType: "image/png", data: PNG_BASE64 },
              ],
            })
          }
          return jsonRpc(body.id, {
            content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name, args }) }],
          })
        }
        return jsonRpc(body.id ?? null, {})
      }
      return new Response("not found", { status: 404 })
    },
    websocket: {
      open(ws) {
        ws.send(new TextEncoder().encode("RFB 003.008\n"))
      },
      message(ws, raw) {
        if (typeof raw === "string") {
          vncReceived.push(raw)
          ws.send(`echo:${raw}`)
        } else {
          const bytes = new Uint8Array(raw)
          vncReceived.push(bytes)
          ws.send(bytes)
        }
      },
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    closedIds,
    liveRequests,
    takeoverRequests,
    vncReceived,
    triggerOperatorTakeover() {
      failNextNavigateTakenOver = true
    },
    get abortedStreams() {
      return abortedStreams
    },
    waitForStreamAbort,
    stop: async () => {
      await server.stop(true)
    },
  }
}

describe("built-in browser namespace and live-view proxy", () => {
  test("reserves browser namespace and registers browser_* tools in Code Mode only when configured", () => {
    expect(RESERVED_NAMESPACES).toContain("browser")
    const processes = new ShellProcesses({ shell: "/bin/sh", envFile: null, env: {}, maxProcesses: 1 })
    try {
      const withoutBrowser = builtinTools(
        {
          shellYieldMs: 1_000,
          shellMaxOutputTokens: 1_000,
          exaBaseUrl: "https://api.exa.ai",
          exaApiKey: null,
          skillRoots: [],
        },
        processes,
      )
      expect(withoutBrowser.some((t) => t.namespace === "browser")).toBe(false)

      const manager = new BrowserManager({
        url: "http://127.0.0.1:19999",
        token: Redacted.make(TEST_TOKEN),
      })
      const withBrowser = builtinTools(
        {
          shellYieldMs: 1_000,
          shellMaxOutputTokens: 1_000,
          exaBaseUrl: "https://api.exa.ai",
          exaApiKey: null,
          skillRoots: [],
          browserManager: manager,
        },
        processes,
      )
      const browserOnly = withBrowser.filter((t) => t.namespace === "browser")
      expect(browserOnly.length).toBeGreaterThanOrEqual(18)
      for (const tool of browserOnly) {
        expect(tool.codemode).toBe(true)
        expect(tool.permission).toBe("browser")
      }
    } finally {
      processes.stopAll()
    }
  })

  test("RemoteHttpPath permits stream query only on /v1/browser/:sessionId/live", () => {
    const decode = Schema.decodeUnknownResult(RemoteHttpPath)
    expect(Result.isSuccess(decode("/v1/browser/sess-1/live"))).toBe(true)
    expect(Result.isSuccess(decode("/v1/browser/sess-1/live?stream=focused"))).toBe(true)
    expect(Result.isSuccess(decode("/v1/browser/sess-1/live?stream=grid"))).toBe(true)
    expect(Result.isFailure(decode("/v1/browser/sess-1/live?stream=other"))).toBe(true)
    expect(Result.isFailure(decode("/v1/auth/identity?stream=focused"))).toBe(true)
    expect(Result.isFailure(decode("/v1/browser/sess-1/live#frag"))).toBe(true)

    expect(parseBrowserLivePath("/v1/browser/sess-1/live")).toEqual({ sessionId: "sess-1" })
    expect(parseBrowserLivePath("/v1/browser/sess-1/live?stream=focused")).toEqual({
      sessionId: "sess-1",
      stream: "focused",
    })
    expect(parseBrowserLivePath("/v1/browser/sess-1/live?stream=grid")).toEqual({
      sessionId: "sess-1",
      stream: "grid",
    })
    expect(parseBrowserLivePath("/v1/browser/sess-1/live?stream=other")).toBeNull()
    expect(parseBrowserLivePath("/v1/browser/sess-1/live?foo=bar")).toBeNull()
    expect(parseBrowserLivePath("/v1/browser/sess-1/live?stream=grid&extra=1")).toBeNull()
    expect(parseBrowserLivePath("/v1/browser/sess-1/live?")).toBeNull()
  })

  test("runs full Code Mode lifecycle, emits BROWSER_SESSION_CHANGED, forwards screenshots, and updates session.observe", async () => {
    const mock = startMockBrowserctl({ initialView: "window" })
    const browserManager = new BrowserManager({
      url: mock.url,
      token: Redacted.make(TEST_TOKEN),
    })
    const processes = new ShellProcesses({ shell: "/bin/sh", envFile: null, env: {}, maxProcesses: 1 })
    const builtins = builtinTools(
      {
        shellYieldMs: 1_000,
        shellMaxOutputTokens: 1_000,
        exaBaseUrl: "https://api.exa.ai",
        exaApiKey: null,
        skillRoots: [],
        browserManager,
      },
      processes,
    )
    const harness = new AgentHarness({
      tools: () => builtins.filter((t) => t.codemode !== true),
      codeModeTools: () => builtins.filter((t) => t.codemode === true),
      browserManager,
    })

    try {
      const { id } = harness.hub.create({})
      const events: Array<unknown> = []
      harness.hub.subscribe(id, 0, (event) => {
        if (event.event.type === "BROWSER_SESSION_CHANGED") {
          events.push(event.event.browserSession)
        }
      })

      expect(harness.hub.observe(id).browserSession).toBeNull()

      harness.model.next(
        callTools([
          {
            id: "exec-1",
            name: "execute",
            args: {
              code: `
                const opened = await tools.browser.open({ ephemeral: true });
                const nav = await tools.browser.navigate({ url: "https://example.com" });
                const snap = await tools.browser.snapshot({});
                const shot = await tools.browser.take_screenshot({});
                return { opened, nav, snap, shot };
              `,
            },
          },
        ]),
        say("done"),
      )
      harness.hub.input(id, "browse example.com", "queue", { kind: "token", tokenId: "t1", name: "owner" })
      await waitFor("first turn idle", () => (!harness.hub.isRunning(id) ? true : undefined))

      const observed = harness.hub.observe(id)
      expect(observed.browserSession).toEqual({
        id: "s-mock-1",
        provider: "managed",
        source: "ephemeral",
        view: "window",
        takeover: false,
        canTakeover: false,
      })
      expect(events).toHaveLength(1)
      expect(events[0]).toEqual(observed.browserSession)

      const results = toolResults(harness.events(id))
      expect(results).toHaveLength(1)
      expect(results[0]!.outcome).toBe("success")
      const mediaParts = (results[0]!.tool.result?.content ?? []).filter((part) => part.kind === "media")
      expect(mediaParts).toHaveLength(1)
      expect(mediaParts[0]!.content.mediaType).toBe("image/png")

      harness.model.next(
        callTools([
          {
            id: "exec-2",
            name: "execute",
            args: { code: `return await tools.browser.close({});` },
          },
        ]),
        say("closed"),
      )
      harness.hub.input(id, "close browser", "queue", { kind: "token", tokenId: "t1", name: "owner" })
      await waitFor("second turn idle", () => (!harness.hub.isRunning(id) ? true : undefined))

      expect(harness.hub.observe(id).browserSession).toBeNull()
      expect(events).toHaveLength(2)
      expect(events[1]).toBeNull()
      expect(mock.closedIds).toEqual(["s-mock-1"])
    } finally {
      await harness.cleanup()
      processes.stopAll()
      await mock.stop()
    }
  })

  test("auto-closes bound browser session on session.delete and hub.stop", async () => {
    const mock = startMockBrowserctl({ initialView: "screencast" })
    const browserManager = new BrowserManager({
      url: mock.url,
      token: Redacted.make(TEST_TOKEN),
    })
    const harness = new AgentHarness({ browserManager })
    try {
      const { id: s1 } = harness.hub.create({})
      const { id: s2 } = harness.hub.create({})
      expect((await browserManager.open(s1, { ephemeral: true }, makeTestRun(s1))).outcome).toBe("success")
      expect((await browserManager.open(s2, { ephemeral: true }, makeTestRun(s2))).outcome).toBe("success")

      await harness.hub.deleteSession(s1)
      expect(mock.closedIds).toContain("s-mock-1")
      expect(browserManager.get(s1)).toBeNull()

      await harness.hub.stop()
      expect(mock.closedIds).toContain("s-mock-2")
      expect(browserManager.get(s2)).toBeNull()
    } finally {
      await harness.cleanup()
      await mock.stop()
    }
  })

  test("GET /v1/browser/:sessionId/live proxies window/screencast, returns 404 when unavailable, and aborts upstream", async () => {
    const mockWindow = startMockBrowserctl({ initialView: "window" })
    const mockScreencast = startMockBrowserctl({ initialView: "screencast" })
    const mockNone = startMockBrowserctl({ initialView: "none" })
    const harness = new AgentHarness({})
    const issued = createApiToken(harness.db, "owner", Date.now())
    if (!issued.ok) throw new Error("failed to create test API token")
    const managerWindow = new BrowserManager({ url: mockWindow.url, token: Redacted.make(TEST_TOKEN) })
    const managerScreencast = new BrowserManager({ url: mockScreencast.url, token: Redacted.make(TEST_TOKEN) })
    const managerNone = new BrowserManager({ url: mockNone.url, token: Redacted.make(TEST_TOKEN) })
    let activeManager: BrowserManager = managerWindow

    const server = startWebSocketServer({
      db: harness.db,
      hostname: "127.0.0.1",
      port: 0,
      handlers: {},
      browserLiveStream: (sessionId, opts) => activeManager.openLiveStream(sessionId, opts),
    })
    const baseUrl = server.url.replace(/^ws:/, "http:").replace(/\/v1\/ws$/, "")
    const headers = { Authorization: `Bearer ${issued.token}` }
    const makeRun = makeTestRun

    try {
      // No browser session bound -> 404 + no-store
      const missing = await fetch(`${baseUrl}/v1/browser/sess-missing/live`, { headers })
      expect(missing.status).toBe(404)
      expect(missing.headers.get("cache-control")).toBe("no-store")

      // Invalid query parameter or extra params -> 400 + no-store
      for (const badQuery of ["?stream=other", "?foo=bar", "?stream=grid&extra=1"]) {
        const bad = await fetch(`${baseUrl}/v1/browser/sess-win/live${badQuery}`, { headers })
        expect(bad.status).toBe(400)
        expect(bad.headers.get("cache-control")).toBe("no-store")
      }

      // view === "none" -> 404 + no-store
      activeManager = managerNone
      await managerNone.open("sess-none", { ephemeral: true }, makeRun("sess-none"))
      const noneRes = await fetch(`${baseUrl}/v1/browser/sess-none/live`, { headers })
      expect(noneRes.status).toBe(404)
      expect(noneRes.headers.get("cache-control")).toBe("no-store")

      // window -> video/mp4 + no-store + abort on disconnect
      activeManager = managerWindow
      await managerWindow.open("sess-win", { ephemeral: true }, makeRun("sess-win"))
      const winAbort = new AbortController()
      const abortedWindow = mockWindow.waitForStreamAbort()
      const winRes = await fetch(`${baseUrl}/v1/browser/sess-win/live`, { headers, signal: winAbort.signal })
      expect(winRes.status).toBe(200)
      expect(winRes.headers.get("content-type")).toBe("video/mp4")
      expect(winRes.headers.get("cache-control")).toBe("no-store")
      const reader = winRes.body!.getReader()
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain("FAKE_MP4_CHUNK_1")
      winAbort.abort()
      await abortedWindow
      expect(mockWindow.abortedStreams).toBe(1)
      expect(mockWindow.liveRequests[0]!.url).toBe("/v1/sessions/s-mock-1/live/window")

      // screencast -> multipart/x-mixed-replace + ?stream=grid forwarded
      activeManager = managerScreencast
      await managerScreencast.open("sess-sc", { ephemeral: true }, makeRun("sess-sc"))
      const scAbort = new AbortController()
      const abortedSc = mockScreencast.waitForStreamAbort()
      const scRes = await fetch(`${baseUrl}/v1/browser/sess-sc/live?stream=grid`, { headers, signal: scAbort.signal })
      expect(scRes.status).toBe(200)
      expect(scRes.headers.get("content-type")).toBe("multipart/x-mixed-replace; boundary=browserctl-frame")
      expect(scRes.headers.get("cache-control")).toBe("no-store")
      const scReader = scRes.body!.getReader()
      const scFirst = await scReader.read()
      expect(new TextDecoder().decode(scFirst.value)).toContain("FRAME1")
      scAbort.abort()
      await abortedSc
      expect(mockScreencast.abortedStreams).toBe(1)
      expect(mockScreencast.liveRequests[0]!.url).toBe("/v1/sessions/s-mock-1/live/screencast?stream=grid")
    } finally {
      await managerWindow.closeAll()
      await managerScreencast.closeAll()
      await managerNone.closeAll()
      await server.stop()
      await harness.cleanup()
      await mockWindow.stop()
      await mockScreencast.stop()
      await mockNone.stop()
    }
  })

  test("serializes per-session open/close lifecycle and closes upstream when closed mid-open", async () => {
    const mock = startMockBrowserctl({ initialView: "window" })
    let openStartedResolve!: () => void
    const openStarted = new Promise<void>((resolve) => {
      openStartedResolve = resolve
    })
    let releaseOpen!: () => void
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve
    })
    let gatedOnce = false
    const changes: Array<unknown> = []

    const manager = new BrowserManager({
      url: mock.url,
      token: Redacted.make(TEST_TOKEN),
      onChange: (_sessionId, info) => {
        changes.push(info)
      },
      fetchFn: Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          if (!gatedOnce && typeof init?.body === "string" && init.body.includes('"name":"session_open"')) {
            gatedOnce = true
            openStartedResolve()
            await openGate
          }
          return fetch(input, init)
        },
        { preconnect: fetch.preconnect },
      ),
    })

    try {
      const firstOpen = manager.open("sess-race", { ephemeral: true }, makeTestRun("sess-race"))
      await openStarted

      // Concurrent second open while first is in flight is rejected immediately.
      const secondOpen = await manager.open("sess-race", { ephemeral: true }, makeTestRun("sess-race"))
      expect(secondOpen.outcome).toBe("failed")
      expect(String(secondOpen.content)).toContain("already in progress")

      // closeSession while session_open is awaited triggers immediate upstream close after open resolves.
      const closePromise = manager.closeSession("sess-race")
      releaseOpen()

      const [firstResult] = await Promise.all([firstOpen, closePromise])
      expect(firstResult.outcome).toBe("failed")
      expect(String(firstResult.content)).toContain("canceled")
      expect(manager.get("sess-race")).toBeNull()
      expect(changes).toEqual([])
      expect(mock.closedIds).toEqual(["s-mock-1"])
    } finally {
      await manager.closeAll()
      await mock.stop()
    }
  })

  test("validates RemoteWsPath and parseBrowserVncPath strictly", () => {
    const decode = Schema.decodeUnknownResult(RemoteWsPath)
    expect(Result.isSuccess(decode("/v1/browser/sess-1/vnc"))).toBe(true)
    expect(Result.isSuccess(decode("/v1/browser/sess%2F1/vnc"))).toBe(true)
    expect(Result.isFailure(decode("/v1/browser/sess-1/vnc?foo=bar"))).toBe(true)
    expect(Result.isFailure(decode("/v1/browser/sess-1/vnc#frag"))).toBe(true)
    expect(Result.isFailure(decode("/v1/browser//vnc"))).toBe(true)
    expect(Result.isFailure(decode("/v1/browser/sess-1/live"))).toBe(true)

    expect(parseBrowserVncPath("/v1/browser/sess-1/vnc")).toEqual({ sessionId: "sess-1" })
    expect(parseBrowserVncPath("/v1/browser/sess%201/vnc")).toEqual({ sessionId: "sess 1" })
    expect(parseBrowserVncPath("/v1/browser/sess-1/vnc?x=1")).toBeNull()
    expect(parseBrowserVncPath("/v1/browser/sess-1/vnc#x")).toBeNull()
  })

  test("parses canTakeover, toggles takeover via hub RPC methods, updates stale takeover on conflict, and bridges direct WS /v1/browser/:sessionId/vnc", async () => {
    const mock = startMockBrowserctl({ initialView: "window", canTakeover: true })
    const browserManager = new BrowserManager({
      url: mock.url,
      token: Redacted.make(TEST_TOKEN),
    })
    const harness = new AgentHarness({ browserManager })
    const issued = createApiToken(harness.db, "owner", Date.now())
    if (!issued.ok) throw new Error("failed to create test API token")
    const server = startWebSocketServer({
      db: harness.db,
      hostname: "127.0.0.1",
      port: 0,
      handlers: {},
      browserVncSocket: (sessionId) => browserManager.openVncSocket(sessionId),
    })
    const httpBase = server.url.replace(/^ws:/, "http:").replace(/\/v1\/ws$/, "")
    const wsBase = server.url.replace(/\/v1\/ws$/, "")

    try {
      const { id } = harness.hub.create({})
      const changes: Array<unknown> = []
      harness.hub.subscribe(id, 0, (event) => {
        if (event.event.type === "BROWSER_SESSION_CHANGED") {
          changes.push(event.event.browserSession)
        }
      })

      // Open session with canTakeover: true
      const opened = await browserManager.open(id, { ephemeral: true }, makeTestRun(id))
      expect(opened.outcome).toBe("success")
      expect(browserManager.get(id)).toEqual({
        id: "s-mock-1",
        provider: "managed",
        source: "ephemeral",
        view: "window",
        takeover: false,
        canTakeover: true,
      })

      // Direct VNC WS checks before takeover: 401, 403 Origin, 404 missing, 409 inactive takeover
      const unauth = await fetch(`${httpBase}/v1/browser/${id}/vnc`)
      expect(unauth.status).toBe(401)
      const originBlocked = await fetch(`${httpBase}/v1/browser/${id}/vnc`, {
        headers: { Authorization: `Bearer ${issued.token}`, Origin: "https://evil.example" },
      })
      expect(originBlocked.status).toBe(403)
      const missing = await fetch(`${httpBase}/v1/browser/no-such-session/vnc`, {
        headers: { Authorization: `Bearer ${issued.token}` },
      })
      expect(missing.status).toBe(404)
      const inactive = await fetch(`${httpBase}/v1/browser/${id}/vnc`, {
        headers: { Authorization: `Bearer ${issued.token}` },
      })
      expect(inactive.status).toBe(409)

      // Start takeover via hub
      const started = await harness.hub.startBrowserTakeover(id)
      expect(started.takeover).toBe(true)
      expect(started.canTakeover).toBe(true)
      expect(mock.takeoverRequests[0]!.path).toBe("/v1/sessions/s-mock-1/takeover")

      // Direct VNC WS bidirectional binary/text relay
      const ws = new WebSocket(`${wsBase}/v1/browser/${id}/vnc`, {
        headers: { Authorization: `Bearer ${issued.token}` },
      })
      ws.binaryType = "arraybuffer"
      const received: Array<string | Uint8Array> = []
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true })
        ws.addEventListener("error", () => reject(new Error("vnc ws open failed")), { once: true })
      })
      ws.addEventListener("message", (event) => {
        if (typeof event.data === "string") received.push(event.data)
        else received.push(new Uint8Array(event.data as ArrayBuffer))
      })
      await waitFor("RFB banner", () => (received.length >= 1 ? true : undefined))
      expect(new TextDecoder().decode(received[0] as Uint8Array)).toBe("RFB 003.008\n")

      ws.send(new Uint8Array([1, 2, 3, 4]))
      await waitFor("binary echo", () => (received.length >= 2 ? true : undefined))
      expect(Array.from(received[1] as Uint8Array)).toEqual([1, 2, 3, 4])
      ws.close(1000, "done")
      await waitFor("ws closed", () => (ws.readyState === WebSocket.CLOSED ? true : undefined))

      // Release takeover via hub
      const released = await harness.hub.releaseBrowserTakeover(id)
      expect(released.takeover).toBe(false)
      expect(mock.takeoverRequests[1]!.path).toBe("/v1/sessions/s-mock-1/takeover/release")

      // Stale takeover detection on browser tool conflict
      mock.triggerOperatorTakeover()
      const conflict = await browserManager.call(
        id,
        "browser_navigate",
        "browser_navigate",
        { url: "https://example.com" },
        makeTestRun(id),
      )
      expect(conflict.outcome).toBe("failed")
      expect(browserManager.get(id)?.takeover).toBe(true)
      const lastChange = changes.at(-1) as { takeover: boolean } | undefined
      expect(lastChange?.takeover).toBe(true)
    } finally {
      await server.stop()
      await harness.cleanup()
      await mock.stop()
    }
  })
})
