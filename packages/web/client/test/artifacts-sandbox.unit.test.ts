import { describe, expect, test } from "bun:test"
import { ErrorCode } from "@ashe-agent/protocol"
import type { ArtifactSummary, SessionWindowState } from "@ashe-agent/web-shared/artifacts"
import {
  artifactItemFromSummary,
  builtinArtifactItemFromTarget,
  windowTargetFromArtifact,
} from "../src/client/ArtifactsPanel.tsx"
import {
  ArtifactBridgeController,
  WEB_ARTIFACT_SANDBOX_PATH,
  buildArtifactSandboxCsp,
  buildArtifactSandboxShellHtml,
  buildArtifactSandboxUrl,
  bytesToBase64,
} from "../src/client/artifacts/sandbox.ts"
import { applySessionWindowUpdate } from "../src/session/client.ts"
import { ProtocolError } from "../src/session/connection.ts"

const sampleSummary = (overrides: Partial<ArtifactSummary> = {}): ArtifactSummary => ({
  id: "art_meteo",
  kind: "app",
  title: "Meteo Widget",
  description: "Current weather",
  currentRevision: 2,
  stateVersion: 3,
  commands: [{ name: "refresh", description: "Refresh weather" }],
  networkAllowlist: ["https://api.open-meteo.com"],
  createdAt: 1000,
  updatedAt: 2000,
  ...overrides,
})

/** Pure deterministic virtual timer queue for unit tests (zero wall-clock waits). */
const createFakeClock = (initialNow = 10_000) => {
  let currentTime = initialNow
  let nextId = 1
  const timers = new Map<number, { readonly at: number; readonly fn: () => void }>()

  const flushMicrotasks = async (turns = 8) => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve()
    }
  }

  return {
    now: () => currentTime,
    setTimer: (fn: () => void, ms: number): unknown => {
      const id = nextId++
      timers.set(id, { at: currentTime + ms, fn })
      return id
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number)
    },
    advance: async (ms: number) => {
      const target = currentTime + ms
      for (;;) {
        let earliestId: number | null = null
        let earliestAt = Number.POSITIVE_INFINITY
        for (const [id, entry] of timers) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at
            earliestId = id
          }
        }
        if (earliestId === null) break
        const entry = timers.get(earliestId)!
        timers.delete(earliestId)
        currentTime = entry.at
        entry.fn()
        await flushMicrotasks()
      }
      currentTime = target
      await flushMicrotasks()
    },
    flushMicrotasks,
  }
}

describe("artifact item projection, window revision ordering, CSP, breakout immunity, and postMessage bridge", () => {
  test("projects ArtifactItem union cleanly and orders SESSION_WINDOW_UPDATED by monotonic revision", () => {
    const appItem = artifactItemFromSummary(sampleSummary())
    expect(appItem.kind).toBe("app")
    expect(windowTargetFromArtifact(appItem)).toEqual({ kind: "app", artifactId: "art_meteo" })
    expect(windowTargetFromArtifact(null)).toBeNull()

    const builtinItem = builtinArtifactItemFromTarget({
      kind: "builtin",
      app: "chess",
      ref: "game-1",
      title: "Match #1",
      focus: { move: 12 },
    })
    expect(builtinItem.kind).toBe("builtin")
    expect(windowTargetFromArtifact(builtinItem)).toEqual({
      kind: "builtin",
      app: "chess",
      ref: "game-1",
      title: "Match #1",
      focus: { move: 12 },
    })

    const docItem = {
      id: "doc_1",
      kind: "document" as const,
      title: "report.pdf",
      mediaType: "application/pdf",
      source: {
        kind: "retained" as const,
        sessionId: "s1",
        contentId: "sha_pdf",
        referenceId: "att_1",
      },
    }
    expect(windowTargetFromArtifact(docItem)).toEqual({
      kind: "document",
      contentId: "sha_pdf",
      referenceId: "att_1",
      title: "report.pdf",
      mediaType: "application/pdf",
    })

    const rev2: SessionWindowState = {
      sessionId: "s1",
      isOpen: true,
      activeTarget: { kind: "app", artifactId: "art_meteo" },
      revision: 2,
      updatedAt: 2000,
    }
    const staleRev1: SessionWindowState = {
      sessionId: "s1",
      isOpen: false,
      activeTarget: null,
      revision: 1,
      updatedAt: 1500,
    }
    const sameRev2: SessionWindowState = {
      sessionId: "s1",
      isOpen: false,
      activeTarget: null,
      revision: 2,
      updatedAt: 2000,
    }
    const rev3: SessionWindowState = {
      sessionId: "s1",
      isOpen: true,
      activeTarget: null,
      revision: 3,
      updatedAt: 3000,
    }

    expect(applySessionWindowUpdate(undefined, rev2)).toBe(rev2)
    expect(applySessionWindowUpdate(rev2, staleRev1)).toBe(rev2)
    expect(applySessionWindowUpdate(rev2, sameRev2)).toBe(rev2)
    expect(applySessionWindowUpdate(rev2, rev3)).toBe(rev3)
  })

  test("builds strict HTTP sandbox CSP, fragment-scoped URL, and static breakout-proof shell HTML", () => {
    const nonce = "0123456789abcdef0123456789abcdef"
    const channelId = "fedcba9876543210fedcba9876543210"

    const defaultCsp = buildArtifactSandboxCsp(nonce, [])
    expect(defaultCsp).toContain("default-src 'none'")
    expect(defaultCsp).toContain(`script-src 'nonce-${nonce}' blob:`)
    expect(defaultCsp).toContain("img-src data: blob:")
    expect(defaultCsp).toContain("connect-src 'none'")
    expect(defaultCsp).toContain("object-src 'none'")
    expect(defaultCsp).toContain("base-uri 'none'")
    expect(defaultCsp).toContain("form-action 'none'")
    expect(defaultCsp).toContain("frame-ancestors 'self'")

    const allowedCsp = buildArtifactSandboxCsp(nonce, ["https://api.open-meteo.com"])
    expect(allowedCsp).toContain("connect-src https://api.open-meteo.com")
    expect(allowedCsp).toContain("img-src data: blob: https://api.open-meteo.com")
    expect(() => buildArtifactSandboxCsp(nonce, ["javascript:alert(1)"])).toThrow()
    expect(() => buildArtifactSandboxCsp(nonce, ["https://localhost"])).toThrow()
    expect(() => buildArtifactSandboxCsp(nonce, ["https://127.0.0.1"])).toThrow()

    const url = buildArtifactSandboxUrl(["https://api.open-meteo.com"], channelId, "v123")
    expect(url.startsWith(`${WEB_ARTIFACT_SANDBOX_PATH}?`)).toBe(true)
    expect(url).toContain("allow=https%3A%2F%2Fapi.open-meteo.com")
    expect(url).toContain(`#channel=${channelId}`)
    expect(url.split("#")[0]).not.toContain(channelId)

    const shellHtml = buildArtifactSandboxShellHtml(nonce)
    expect(shellHtml).toContain(`<script nonce="${nonce}">`)
    expect(shellHtml).not.toContain("</script><img")

    const breakoutJs = `export default function App() { return "</script><img src=x onerror=alert(1)><!-- breakout -->"; }`
    const bundleBase64 = bytesToBase64(new TextEncoder().encode(breakoutJs))
    expect(bundleBase64).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(Buffer.from(bundleBase64, "base64").toString("utf8")).toBe(breakoutJs)
  })

  test("validates postMessage source/origin/channelId, recovers from numeric ProtocolError conflicts, rate-limits events, and settles commands purely", async () => {
    const clock = createFakeClock(10_000)
    const channelId = "aabbccddeeff00112233445566778899"
    const fakeIframeWin = {} as MessageEventSource
    const otherWin = {} as MessageEventSource
    const posted: Array<Record<string, unknown>> = []
    let readyCalls = 0
    const rateLimitedMessages: Array<string> = []
    const emittedEvents: Array<unknown> = []
    let serverVersion = 2
    let refreshCalls = 0
    let failMode: "conflict" | "unrelated-version-msg" | "rate-limit" | "none" = "conflict"
    const persistCalls: Array<{ mode: string; state: unknown; expected: number | undefined }> = []

    const bridge = new ArtifactBridgeController({
      channelId,
      sessionId: "s1",
      artifactId: "art_1",
      getTargetWindow: () => fakeIframeWin,
      postToIframe: (msg) => posted.push(msg),
      getRuntimeModules: async () => ({
        react: "export default {};",
        jsxRuntime: "export const jsx = () => null;",
        reactDomClient: "export const createRoot = () => ({ render() {} });",
        lucideReact: "export const Sun = () => null;",
        artifactSdk: "export const useArtifact = () => ({});",
      }),
      getBundleBase64: () => bytesToBase64(new TextEncoder().encode("export default function App() { return null }")),
      getMetaSnapshot: () => ({
        artifactId: "art_1",
        title: "Meteo Widget",
        description: "Current weather",
        revision: 2,
      }),
      getInitialState: () => ({ state: { city: "Rabat" }, stateVersion: 1 }),
      getThemeSnapshot: () => ({ theme: "light", cssVars: { "--background": "#ffffff" } }),
      persistState: async (mode, state, expected) => {
        persistCalls.push({ mode, state, expected })
        if (failMode === "conflict") {
          failMode = "none"
          // Real JSON-RPC numeric ErrorCode.conflict (-32006) without mentioning the word "version".
          throw new ProtocolError({ code: ErrorCode.conflict, message: "stale state" })
        }
        if (failMode === "unrelated-version-msg") {
          failMode = "none"
          throw new ProtocolError({ code: ErrorCode.invalidParams, message: "unsupported protocol version" })
        }
        if (failMode === "rate-limit") {
          failMode = "none"
          throw new ProtocolError({
            code: ErrorCode.conflict,
            message: "artifact state update rate limit exceeded; retry after 500 ms",
          })
        }
        serverVersion += 1
        return {
          state: mode === "replace" ? state : { city: "Rabat", ...(state as Record<string, unknown>) },
          stateVersion: serverVersion,
        }
      },
      refreshState: async () => {
        refreshCalls += 1
        return { state: { city: "Rabat", server: true }, stateVersion: serverVersion }
      },
      emitEvent: async (ev) => {
        emittedEvents.push(ev)
      },
      onReady: () => {
        readyCalls += 1
      },
      onRuntimeError: () => {},
      onRateLimited: (msg) => rateLimitedMessages.push(msg),
      stateCoalesceMs: 10,
      eventMinIntervalMs: 1_000,
      eventWindowMs: 10_000,
      eventMaxInWindow: 2,
      commandTimeoutMs: 50,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })

    try {
      // Spoofed source, non-opaque origin, and wrong channelId are ignored.
      expect(bridge.handleMessage({ source: otherWin, origin: "null", data: { channelId, type: "ready" } })).toBe(false)
      expect(bridge.handleMessage({ source: fakeIframeWin, origin: "https://evil.example", data: { channelId, type: "ready" } })).toBe(false)
      expect(bridge.handleMessage({ source: fakeIframeWin, origin: "null", data: { channelId: "wrong", type: "ready" } })).toBe(false)
      expect(readyCalls).toBe(0)

      // Valid bootstrap_ready triggers runtime_init once with base64 bundle & meta; repeat pings are idempotent.
      expect(bridge.handleMessage({ source: fakeIframeWin, origin: "null", data: { channelId, type: "bootstrap_ready" } })).toBe(true)
      expect(bridge.handleMessage({ source: fakeIframeWin, origin: "null", data: { channelId, type: "bootstrap_ready" } })).toBe(true)
      await clock.flushMicrotasks()
      const inits = posted.filter((m) => m.type === "runtime_init")
      expect(inits).toHaveLength(1)
      expect(typeof inits[0]!.bundleBase64).toBe("string")
      expect(inits[0]!.meta).toEqual({
        artifactId: "art_1",
        title: "Meteo Widget",
        description: "Current weather",
        revision: 2,
      })

      expect(bridge.handleMessage({ source: fakeIframeWin, origin: "null", data: { channelId, type: "ready" } })).toBe(true)
      expect(readyCalls).toBe(1)

      // Coalesced patchState recovers from numeric ErrorCode.conflict (-32006) and resolves both callers.
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "state_set", requestId: "s_1", mode: "patch", state: { a: 1 }, expectedStateVersion: 1 },
      })
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "state_set", requestId: "s_2", mode: "patch", state: { b: 2 }, expectedStateVersion: 1 },
      })
      await clock.advance(10)
      expect(persistCalls).toHaveLength(2)
      expect(persistCalls[0]!.state).toEqual({ a: 1, b: 2 })
      expect(persistCalls[1]!.expected).toBe(2)
      expect(posted.filter((m) => m.type === "response" && (m.requestId === "s_1" || m.requestId === "s_2"))).toHaveLength(2)

      // Non-conflict ProtocolError mentioning "version" must NOT falsely retry as a conflict.
      const refreshBeforeUnrelated = refreshCalls
      failMode = "unrelated-version-msg"
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "state_set", requestId: "s_3", mode: "patch", state: { c: 3 }, expectedStateVersion: 3 },
      })
      await clock.advance(10)
      expect(persistCalls).toHaveLength(3)
      expect(refreshCalls).toBe(refreshBeforeUnrelated)
      const s3Resp = posted.find((m) => m.type === "response" && m.requestId === "s_3")
      expect(s3Resp?.ok).toBe(false)

      // Server rate-limit rejection (ErrorCode.conflict with rate-limit message) must NOT refresh or retry.
      const refreshBeforeRateLimit = refreshCalls
      failMode = "rate-limit"
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "state_set", requestId: "s_rate", mode: "patch", state: { d: 4 }, expectedStateVersion: 3 },
      })
      await clock.advance(10)
      expect(persistCalls).toHaveLength(4)
      expect(refreshCalls).toBe(refreshBeforeRateLimit)
      const rateResp = posted.find((m) => m.type === "response" && m.requestId === "s_rate")
      expect(rateResp?.ok).toBe(false)

      // setState (replace) followed by patchState within the coalesce window merges into one replace.
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "state_set", requestId: "s_rep1", mode: "replace", state: { city: "Lyon" }, expectedStateVersion: 3 },
      })
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "state_set", requestId: "s_pat1", mode: "patch", state: { unit: "F" }, expectedStateVersion: 3 },
      })
      await clock.advance(10)
      expect(persistCalls).toHaveLength(5)
      expect(persistCalls[4]).toEqual({ mode: "replace", state: { city: "Lyon", unit: "F" }, expected: 3 })
      expect(posted.filter((m) => m.type === "response" && (m.requestId === "s_rep1" || m.requestId === "s_pat1") && m.ok === true)).toHaveLength(2)

      // Patching over a pending non-object replace rejects the patch without dropping the replace.
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "state_set", requestId: "s_prim", mode: "replace", state: "raw-text", expectedStateVersion: 4 },
      })
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "state_set", requestId: "s_badpat", mode: "patch", state: { k: 1 }, expectedStateVersion: 4 },
      })
      const badPatchResp = posted.find((m) => m.type === "response" && m.requestId === "s_badpat")
      expect(badPatchResp?.ok).toBe(false)
      await clock.advance(10)
      expect(persistCalls).toHaveLength(6)
      expect(persistCalls[5]).toEqual({ mode: "replace", state: "raw-text", expected: 4 })

      // Wake-up event cooldown + burst window enforcement.
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "event_emit", requestId: "e_1", eventType: "refresh", summary: "first", payload: {} },
      })
      await clock.flushMicrotasks()
      expect(emittedEvents).toHaveLength(1)

      // Within 1000ms cooldown -> rate limited locally without calling emitEvent.
      await clock.advance(200)
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: { channelId, type: "event_emit", requestId: "e_2", eventType: "refresh", summary: "burst", payload: {} },
      })
      await clock.flushMicrotasks()
      expect(emittedEvents).toHaveLength(1)
      expect(rateLimitedMessages.length).toBe(1)

      // Live command round-trip + deterministic timeout via virtual timer.
      const cmdPromise = bridge.executeCommand("refresh", { city: "Rabat" })
      const sentCmd = posted.find((m) => m.type === "command")!
      expect(sentCmd.command).toBe("refresh")
      bridge.handleMessage({
        source: fakeIframeWin,
        origin: "null",
        data: {
          channelId,
          type: "command_result",
          requestId: sentCmd.requestId,
          result: { ok: true, value: { tempC: 23 } },
        },
      })
      expect(await cmdPromise).toEqual({ ok: true, value: { tempC: 23 } })

      const timeoutPromise = bridge.executeCommand("hang", {})
      await clock.advance(50)
      const timedOut = await timeoutPromise
      expect(timedOut.ok).toBe(false)
      if (!timedOut.ok) expect(timedOut.code).toBe("timeout")
    } finally {
      bridge.dispose()
    }

    // Disposing marks subsequent command calls as not_mounted.
    const afterDispose = await bridge.executeCommand("refresh", {})
    expect(afterDispose.ok).toBe(false)
    if (!afterDispose.ok) expect(afterDispose.code).toBe("not_mounted")
  })
})
