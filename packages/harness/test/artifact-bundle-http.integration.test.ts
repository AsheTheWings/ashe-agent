import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { ARTIFACT_BUNDLE_PATH } from "@ashe-agent/protocol"
import { createApiToken } from "../src/auth/credentials.ts"
import { applyMigrations, discoverMigrations } from "../src/store/migrations.ts"
import { migrationFiles } from "../src/store/migration-files.ts"
import { SessionStore } from "../src/sessions/store.ts"
import { sessionHandlers } from "../src/sessions/handlers.ts"
import { startWebSocketServer } from "../src/server/websocket.ts"
import { ArtifactCompileError, BoundedArtifactCompiler } from "../src/artifacts/compiler.ts"
import { AgentHarness } from "./support/agent.ts"
import { Client, waitFor } from "./support/cli.ts"
import { exportedText, memoryTelemetry, offCatalog } from "./support/telemetry.ts"

const mainEntry = join(import.meta.dir, "../src/main.ts")

const createCompiler = (
  overrides: Partial<ConstructorParameters<typeof BoundedArtifactCompiler>[0]> = {},
  command = { executable: process.execPath, args: [mainEntry, "artifact-bundle-worker"] as ReadonlyArray<string> },
) =>
  new BoundedArtifactCompiler(
    {
      prlimitPath: "/usr/bin/prlimit",
      dataBytes: 4 * 1024 ** 3,
      stackBytes: 8 * 1024 ** 2,
      cpuSeconds: 20,
      wallMs: 15_000,
      activeWorkers: 2,
      queuedJobs: 8,
      maxSourceBytes: 64 * 1024,
      maxBundleBytes: 64 * 1024,
      ...overrides,
    },
    command,
  )

describe("bounded prlimit artifact compiler worker and HTTP bundle endpoint", () => {
  test(
    "compiles a React weather widget via prlimit-bounded worker, enforces limits, and emits catalogued telemetry",
    async () => {
      const telemetry = memoryTelemetry()
      const compiler = createCompiler()
      const tinyCompiler = createCompiler({ maxSourceBytes: 16 })
      try {
        const widget = `
          import { useState } from "react"
          import { Sun } from "lucide-react"
          export default function Meteo() {
            const [city] = useState("Rabat")
            return <main><Sun /><h1>{city}</h1></main>
          }
        `
        const compiled = await compiler.compile({ sourceCode: widget, signal: new AbortController().signal })
        expect(compiled.byteLength).toBeGreaterThan(50)
        const js = Buffer.from(compiled.bytes).toString("utf8")
        expect(js).toContain("react/jsx-runtime")
        expect(js).not.toContain("react/jsx-dev-runtime")

        // Disallowed import returns structured compile error without crashing worker.
        let caught: unknown
        try {
          await compiler.compile({
            sourceCode: `import fs from "node:fs"\nexport default () => <div>{String(fs)}</div>`,
            signal: new AbortController().signal,
          })
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(ArtifactCompileError)
        expect((caught as ArtifactCompileError).kind).toBe("compile")
        expect((caught as ArtifactCompileError).diagnostics.length).toBeGreaterThan(0)

        // Oversized source rejected before spawning worker AND still emits telemetry with artifact_bundle_limit.
        await expect(
          tinyCompiler.compile({ sourceCode: widget, signal: new AbortController().signal }),
        ).rejects.toThrow("over the limit of 16 bytes")

        expect(await offCatalog(telemetry)).toEqual([])
        const bundleSpans = telemetry.spans().filter((s) => s.name === "ashe_agent.artifact.bundle")
        expect(bundleSpans.length).toBe(3)
        expect(bundleSpans.map((s) => s.attributes["ashe_agent.artifact.bundle.outcome"])).toEqual([
          "success",
          "compile",
          "limit",
        ])
        expect(bundleSpans[1]!.attributes["error.type"]).toBe("artifact_bundle_failed")
        expect(bundleSpans[2]!.attributes["error.type"]).toBe("artifact_bundle_limit")
        // Telemetry never exports source code.
        const exported = await exportedText(telemetry)
        expect(exported).not.toContain("Rabat")
      } finally {
        compiler.stop()
        tinyCompiler.stop()
        await telemetry.stop()
      }
    },
    15_000,
  )

  test(
    "fails closed on unbounded worker start, malformed limits, missing prlimit, timeout, queue full, malformed output, stdout limit, and stop()",
    async () => {
      // 1. Direct unbounded start fails closed before reading stdin.
      const unbounded = Bun.spawn(
        [process.execPath, mainEntry, "artifact-bundle-worker", JSON.stringify({ dataBytes: 1024, stackBytes: 1024, cpuSeconds: 5 })],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: {} },
      )
      expect(await unbounded.exited).not.toBe(0)

      // 2. Malformed limits JSON {} under prlimit fails closed before reading stdin.
      const malformedLimits = Bun.spawn(
        [
          "/usr/bin/prlimit",
          "--data=4294967296",
          "--stack=8388608",
          "--cpu=20",
          "--core=0",
          "--",
          process.execPath,
          mainEntry,
          "artifact-bundle-worker",
          "{}",
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: {} },
      )
      expect(await malformedLimits.exited).not.toBe(0)

      // 3. Missing prlimit fails closed with unsupported (no in-process fallback).
      const missingPrlimit = createCompiler({ prlimitPath: "/nonexistent/prlimit-missing" })
      try {
        let err: unknown
        try {
          await missingPrlimit.compile({ sourceCode: "export default () => null", signal: new AbortController().signal })
        } catch (e) {
          err = e
        }
        expect(err).toBeInstanceOf(ArtifactCompileError)
        expect((err as ArtifactCompileError).kind).toBe("unsupported")
      } finally {
        missingPrlimit.stop()
      }

      // 4. Wall timeout kills worker and reports timeout.
      const slowCompiler = createCompiler(
        { wallMs: 120 },
        { executable: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] },
      )
      try {
        let err: unknown
        try {
          await slowCompiler.compile({ sourceCode: "export default () => null", signal: new AbortController().signal })
        } catch (e) {
          err = e
        }
        expect(err).toBeInstanceOf(ArtifactCompileError)
        expect((err as ArtifactCompileError).kind).toBe("timeout")
      } finally {
        slowCompiler.stop()
      }

      // 5. Queue saturation rejects immediately with queue, and stop() classifies active job as canceled.
      const queuedCompiler = createCompiler(
        { activeWorkers: 1, queuedJobs: 0, wallMs: 5_000 },
        { executable: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] },
      )
      const first = queuedCompiler.compile({ sourceCode: "export default () => 1", signal: new AbortController().signal })
      let queueErr: unknown
      try {
        await queuedCompiler.compile({ sourceCode: "export default () => 2", signal: new AbortController().signal })
      } catch (e) {
        queueErr = e
      }
      expect(queueErr).toBeInstanceOf(ArtifactCompileError)
      expect((queueErr as ArtifactCompileError).kind).toBe("queue")
      queuedCompiler.stop()
      let stopErr: unknown
      try {
        await first
      } catch (e) {
        stopErr = e
      }
      expect(stopErr).toBeInstanceOf(ArtifactCompileError)
      expect((stopErr as ArtifactCompileError).kind).toBe("canceled")

      // 6. Malformed JSON response ("null") produces ArtifactCompileError("failed") rather than TypeError.
      const badJsonCompiler = createCompiler(
        {},
        { executable: process.execPath, args: ["-e", "process.stdout.write('null')"] },
      )
      try {
        let err: unknown
        try {
          await badJsonCompiler.compile({ sourceCode: "export default () => null", signal: new AbortController().signal })
        } catch (e) {
          err = e
        }
        expect(err).toBeInstanceOf(ArtifactCompileError)
        expect((err as ArtifactCompileError).kind).toBe("failed")
      } finally {
        badJsonCompiler.stop()
      }

      // 7. Oversized stdout triggers output error.
      const noisyCompiler = createCompiler(
        { maxBundleBytes: 1024 },
        { executable: process.execPath, args: ["-e", "process.stdout.write('a'.repeat(100000))"] },
      )
      try {
        let err: unknown
        try {
          await noisyCompiler.compile({ sourceCode: "export default () => null", signal: new AbortController().signal })
        } catch (e) {
          err = e
        }
        expect(err).toBeInstanceOf(ArtifactCompileError)
        expect((err as ArtifactCompileError).kind).toBe("output")
      } finally {
        noisyCompiler.stop()
      }
    },
    15_000,
  )

  test("serves artifact bundles over authenticated HTTP with CORS preflight, Vary, nosniff, and sandbox CSP", async () => {
    const db = new Database(":memory:", { strict: true })
    db.run("PRAGMA foreign_keys = ON")
    applyMigrations(db, discoverMigrations(migrationFiles))
    const store = new SessionStore(db, "/tmp/sessions")
    const tokenRes = createApiToken(db, "test-owner", Date.now())
    if (!tokenRes.ok) throw new Error("failed to mint api token")
    const bundleText = "export default function App() { return 'ok'; }\n"
    const artifact = store.artifacts.createCustom({
      id: "art_http_1",
      title: "HTTP Test",
      description: "",
      sourceCode: "export default function App() { return 'ok' }",
      bundleBytes: Buffer.from(bundleText, "utf8"),
      initialState: {},
      commands: [],
      networkAllowlist: [],
      maxStateBytes: 4096,
      now: Date.now(),
    })

    const server = startWebSocketServer({
      db,
      hostname: "127.0.0.1",
      port: 0,
      origins: ["https://allowed.example"],
      github: null,
      password: null,
      ownerId: 1,
      handlers: {},
      artifactBundle: (artifactId, revision) => store.artifacts.bundleBytes(artifactId, revision),
    })
    try {
      const httpBase = server.url.replace(/^ws:/, "http:").replace(/\/v1\/ws$/, "")
      const bundleUrl = `${httpBase}${ARTIFACT_BUNDLE_PATH}/${artifact.id}/revisions/1/bundle`

      // Disallowed origin fails closed with 403.
      const forbidden = await fetch(bundleUrl, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example" },
      })
      expect(forbidden.status).toBe(403)

      // Allowed origin OPTIONS preflight returns 204 with exact CORS headers.
      const preflight = await fetch(bundleUrl, {
        method: "OPTIONS",
        headers: { Origin: "https://allowed.example" },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get("access-control-allow-origin")).toBe("https://allowed.example")
      expect(preflight.headers.get("access-control-allow-methods")).toBe("GET")
      expect(preflight.headers.get("access-control-allow-headers")).toBe("Authorization")
      expect(preflight.headers.get("vary")).toContain("Origin")

      // Unauthenticated GET returns 401.
      const unauth = await fetch(bundleUrl, {
        headers: { Origin: "https://allowed.example" },
      })
      expect(unauth.status).toBe(401)

      // Authenticated GET returns 200 with exact security headers and bundle bytes.
      const ok = await fetch(bundleUrl, {
        headers: {
          Origin: "https://allowed.example",
          Authorization: `Bearer ${tokenRes.token}`,
        },
      })
      expect(ok.status).toBe(200)
      expect(ok.headers.get("cache-control")).toBe("no-store")
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff")
      expect(ok.headers.get("content-disposition")).toContain("attachment;")
      expect(ok.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
      expect(ok.headers.get("vary")).toContain("Authorization")
      expect(await ok.text()).toBe(bundleText)

      // Unknown revision and malformed path return 404.
      const missingRev = await fetch(`${httpBase}${ARTIFACT_BUNDLE_PATH}/${artifact.id}/revisions/99/bundle`, {
        headers: { Authorization: `Bearer ${tokenRes.token}` },
      })
      expect(missingRev.status).toBe(404)

      const malformed = await fetch(`${httpBase}${ARTIFACT_BUNDLE_PATH}/${artifact.id}/revisions/0/bundle`, {
        headers: { Authorization: `Bearer ${tokenRes.token}` },
      })
      expect(malformed.status).toBe(404)
    } finally {
      await server.stop()
      db.close()
    }
  })

  test(
    "synchronizes artifact state, metadata/revision updates, and Secondary Window state live across two WebSocket clients",
    async () => {
      const compiler = createCompiler()
      const harness = new AgentHarness({ artifactCompiler: compiler })
      const tokenRes = createApiToken(harness.db, "ws-owner", Date.now())
      if (!tokenRes.ok) throw new Error("failed to mint api token")
      const { handlers, onClose } = sessionHandlers(harness.hub)
      const server = startWebSocketServer({
        db: harness.db,
        hostname: "127.0.0.1",
        port: 0,
        origins: [],
        github: null,
        password: null,
        ownerId: 1,
        handlers,
        onClose,
        artifactBundle: (artifactId, revision) => harness.hub.store.artifacts.bundleBytes(artifactId, revision),
      })
      let clientA: Client | null = null
      let clientB: Client | null = null
      try {
        clientA = await Client.connect(server.url)
        clientB = await Client.connect(server.url)
        await clientA.request("auth.authenticate", { token: tokenRes.token, protocolVersion: 1 })
        await clientB.request("auth.authenticate", { token: tokenRes.token, protocolVersion: 1 })

        const eventsA: Array<any> = []
        const eventsB: Array<any> = []
        clientA.onNotification = (msg) => {
          if (msg.method === "session.event") eventsA.push(msg.params.event)
        }
        clientB.onNotification = (msg) => {
          if (msg.method === "session.event") eventsB.push(msg.params.event)
        }

        const createdSession = await clientA.request("session.create", {})
        const sessionId = createdSession.result.session.id
        await clientA.request("session.subscribe", { sessionId })
        await clientB.request("session.subscribe", { sessionId })

        const created = await harness.hub.createCustomArtifact(
          sessionId,
          {
            title: "Live Meteo",
            description: "Rabat weather",
            sourceCode: `import { useState } from "react"; export default function App() { const [n] = useState(1); return <div>{n}</div> }`,
            initialState: { city: "Rabat", tempC: 21 },
            commands: [],
            networkAllowlist: [],
            open: true,
          },
          new AbortController().signal,
        )
        const artifactId = created.artifact.id

        // Both tabs observe ARTIFACT_LINKED and SESSION_WINDOW_UPDATED(open, app).
        await waitFor("both tabs receive linked & window events", () =>
          eventsB.some((e) => e.type === "ARTIFACT_LINKED" && e.artifact.id === artifactId) &&
          eventsB.some((e) => e.type === "SESSION_WINDOW_UPDATED" && e.activeTarget?.artifactId === artifactId)
            ? true
            : undefined,
        )

        // Client A updates state via RPC -> Client B receives live ARTIFACT_STATE_UPDATED.
        const stateUpdate = await clientA.request("artifact.state.set", {
          artifactId,
          mode: "patch",
          state: { tempC: 25 },
          expectedStateVersion: 0,
        })
        expect(stateUpdate.error).toBeUndefined()
        await waitFor("client B receives state update", () =>
          eventsB.some((e) => e.type === "ARTIFACT_STATE_UPDATED" && e.stateVersion === 1 && e.state?.tempC === 25)
            ? true
            : undefined,
        )

        // Metadata-only update emits revisionChanged=false; source update emits revisionChanged=true.
        await harness.hub.updateArtifactDefinition({ artifactId, title: "Live Meteo v2" }, new AbortController().signal)
        await waitFor("client B receives metadata update", () =>
          eventsB.some((e) => e.type === "ARTIFACT_UPDATED" && e.artifact.title === "Live Meteo v2" && e.revisionChanged === false)
            ? true
            : undefined,
        )

        // Client B closes active viewer to picker -> Client A receives SESSION_WINDOW_UPDATED(isOpen:true, activeTarget:null).
        const winClose = await clientB.request("session.window.set", {
          sessionId,
          isOpen: true,
          activeTarget: null,
        })
        expect(winClose.result.window.revision).toBe(2)
        await waitFor("client A receives window close-to-picker", () =>
          eventsA.some((e) => e.type === "SESSION_WINDOW_UPDATED" && e.revision === 2 && e.isOpen === true && e.activeTarget === null)
            ? true
            : undefined,
        )
      } finally {
        clientA?.close()
        clientB?.close()
        await server.stop()
        compiler.stop()
        await harness.cleanup()
      }
    },
    15_000,
  )
})
