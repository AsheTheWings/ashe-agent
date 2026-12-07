import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { WebServerMessage } from "@ashe-agent/web-shared/web-state"
import type { ArtifactCompilerPort } from "../src/artifacts/compiler.ts"
import { WebArtifactService, WebArtifactServiceError } from "../src/artifacts/service.ts"
import { ArtifactStoreError, WebArtifactStore } from "../src/artifacts/store.ts"
import { createArtifactToolHandler } from "../src/artifacts/tools.ts"
import { applyMigrations, discoverMigrations } from "../src/migrations.ts"

const migrations = discoverMigrations(join(import.meta.dir, "../migrations"))

const openMigratedMemoryDb = (): Database => {
  const db = new Database(":memory:")
  db.run("PRAGMA foreign_keys = ON")
  expect(applyMigrations(db, migrations)).toBe(migrations.length)
  // Clean no-op rerun
  expect(applyMigrations(db, migrations)).toBe(0)
  return db
}

const fakeCompiler = (): ArtifactCompilerPort => ({
  async compile(job) {
    const bytes = new TextEncoder().encode(`/* compiled */ ${job.sourceCode}`)
    return {
      bytes,
      byteLength: bytes.byteLength,
    }
  },
})

describe("WebArtifactStore and 0002_artifacts migration", () => {
  test("creates, links, updates, enforces optimistic stateVersion, GCs unreferenced blobs, and stores window state without web_sessions FK", () => {
    const db = openMigratedMemoryDb()
    const store = new WebArtifactStore(db)
    try {
      const created = store.createCustom({
        title: "Weather",
        description: "Live weather card",
        sourceCode: "export default function App() { return null }",
        bundleBytes: new TextEncoder().encode("bundle-v1"),
        initialState: { city: "Paris", unit: "C" },
        commands: [{ name: "refresh", description: "Refresh weather" }],
        networkAllowlist: ["https://api.open-meteo.com"],
        linkSessionId: "session-without-web-sessions-row",
        maxStateBytes: 64 * 1024,
        now: 1_000,
      })

      expect(created.currentRevision).toBe(1)
      expect(created.stateVersion).toBe(0)
      expect(store.get(created.id).state).toEqual({ city: "Paris", unit: "C" })

      // Verify bundle bytes and revision storage
      const lookup = store.bundleBytes(created.id, 1)
      expect(lookup.status).toBe("ok")
      if (lookup.status === "ok") {
        expect(new TextDecoder().decode(lookup.bytes)).toBe("bundle-v1")
      }

      // Session-scoped list works even without a web_sessions row
      expect(store.list({ sessionId: "session-without-web-sessions-row", scope: "session" })).toHaveLength(1)
      expect(store.list({ sessionId: "other-session", scope: "session" })).toHaveLength(0)

      // Patch state with optimistic concurrency
      const patched = store.updateState({
        artifactId: created.id,
        mode: "patch",
        state: { unit: "F" },
        expectedStateVersion: 0,
        maxStateBytes: 64 * 1024,
        now: 1_500,
      })
      expect(patched.state).toEqual({ city: "Paris", unit: "F" })
      expect(patched.stateVersion).toBe(1)

      expect(() =>
        store.updateState({
          artifactId: created.id,
          mode: "patch",
          state: { unit: "K" },
          expectedStateVersion: 0,
          maxStateBytes: 64 * 1024,
          now: 1_600,
        }),
      ).toThrow(ArtifactStoreError)

      // Window state persists independently of web_sessions and clears dangling document targets safely
      const win1 = store.setWindowState(
        "session-without-web-sessions-row",
        true,
        {
          kind: "document",
          contentId: "c1",
          referenceId: "r1",
          title: "spec.pdf",
          mediaType: "application/pdf",
        },
        2_000,
      )
      expect(win1.revision).toBe(1)
      expect(store.clearDocumentTargetIfRevisionMatches("session-without-web-sessions-row", 99, 2_100)).toBeNull()
      const cleared = store.clearDocumentTargetIfRevisionMatches("session-without-web-sessions-row", 1, 2_200)
      expect(cleared).toMatchObject({ isOpen: true, activeTarget: null, revision: 2 })

      // Delete removes artifact, closes any window targeting it, and GCs orphaned artifact_contents blobs
      store.setWindowState("session-without-web-sessions-row", true, { kind: "app", artifactId: created.id }, 2_500)
      const deleted = store.delete(created.id, 3_000)
      expect(deleted.deleted).toBe(true)
      expect(deleted.updatedWindows).toHaveLength(1)
      expect(deleted.updatedWindows[0]?.activeTarget).toBeNull()
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM artifact_contents").get()?.n).toBe(0)
    } finally {
      db.close()
    }
  })
})

describe("WebArtifactService and artifact_* tool handler", () => {
  test("exercises all 8 artifact_* tools, rate limiting, session.notify dedupe, and SESSION_REWOUND cleanup", async () => {
    const db = openMigratedMemoryDb()
    const store = new WebArtifactStore(db)
    const broadcasts: Array<WebServerMessage> = []
    const notifications: Array<{ sessionId: string; notificationId: string; heading: string; body: string }> = []
    const clientCommands: Array<{ sessionId: string; artifactId: string; command: string; args: unknown }> = []
    let now = 10_000
    let harnessDocStatus: number | "network_error" = 200

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes("/v1/content/s1/")) {
        if (harnessDocStatus === "network_error") throw new Error("ECONNREFUSED")
        return new Response(null, { status: harnessDocStatus })
      }
      return new Response(null, { status: 404 })
    }) as typeof fetch

    try {
      const service = new WebArtifactService({
        store,
        compiler: fakeCompiler(),
        harnessUrl: "ws://127.0.0.1:7420/v1/ws",
        observerToken: "obs-token",
        maxStateBytes: 64 * 1024,
        now: () => now,
        broadcast: (message) => broadcasts.push(message),
        notifySession: async (params) => {
          notifications.push({
            sessionId: params.sessionId,
            notificationId: params.notificationId,
            heading: params.heading,
            body: params.body,
          })
          return { inputId: `in-${notifications.length}`, notificationId: params.notificationId, deduplicated: false }
        },
        dispatchClientCommand: async (input) => {
          clientCommands.push({
            sessionId: input.sessionId,
            artifactId: input.artifactId,
            command: input.command,
            args: input.args,
          })
          return { ok: true, value: { executed: input.command } }
        },
      })

      const handler = createArtifactToolHandler(service)
      const ac = new AbortController()
      expect(handler.declarations.map((decl) => decl.name)).toEqual([
        "create",
        "update",
        "get",
        "list",
        "link",
        "window",
        "interact",
        "delete",
      ])

      // 1. artifact_create
      const createdRes = await handler.execute(
        "artifact_create",
        "s1",
        {
          title: "Counter",
          description: "Simple counter",
          sourceCode: "export default function Counter() { return null }",
          initialState: { count: 0 },
          commands: [{ name: "reset", description: "Reset counter" }],
          open: true,
        },
        ac.signal,
      )
      expect(createdRes.outcome).toBe("success")
      const createdBody = JSON.parse(createdRes.content) as { artifact: { id: string }; window: { isOpen: boolean } }
      const artifactId = createdBody.artifact.id
      expect(createdBody.window.isOpen).toBe(true)

      // 2. artifact_get & artifact_list
      const gotRes = await handler.execute("artifact_get", "s1", { artifactId, includeSource: true }, ac.signal)
      expect(gotRes.outcome).toBe("success")
      expect(JSON.parse(gotRes.content).artifact.sourceCode).toContain("Counter")

      const listRes = await handler.execute("artifact_list", "s1", { scope: "session" }, ac.signal)
      expect(listRes.outcome).toBe("success")
      expect(JSON.parse(listRes.content).artifacts).toHaveLength(1)

      // 3. artifact_update
      const updateRes = await handler.execute(
        "artifact_update",
        "s1",
        { artifactId, title: "Counter v2", sourceCode: "export default function CounterV2() { return null }" },
        ac.signal,
      )
      expect(updateRes.outcome).toBe("success")
      expect(JSON.parse(updateRes.content).artifact.currentRevision).toBe(2)

      // 4. artifact_interact (state & client)
      const stateRes = await handler.execute(
        "artifact_interact",
        "s1",
        { artifactId, mode: "state", stateOp: "patch", state: { count: 5 } },
        ac.signal,
      )
      expect(stateRes.outcome).toBe("success")
      expect(JSON.parse(stateRes.content).state).toEqual({ count: 5 })

      const clientRes = await handler.execute(
        "artifact_interact",
        "s1",
        { artifactId, mode: "client", command: "reset", args: { to: 0 } },
        ac.signal,
      )
      expect(clientRes.outcome).toBe("success")
      expect(clientCommands).toEqual([{ sessionId: "s1", artifactId, command: "reset", args: { to: 0 } }])

      // 5. artifact_link (unlink + relink)
      const unlinkRes = await handler.execute("artifact_link", "s1", { artifactId, action: "unlink" }, ac.signal)
      expect(unlinkRes.outcome).toBe("success")
      expect(service.list({ sessionId: "s1", scope: "session" })).toHaveLength(0)
      const relinkRes = await handler.execute("artifact_link", "s1", { artifactId, action: "link" }, ac.signal)
      expect(relinkRes.outcome).toBe("success")

      // 6. emitEvent forwards via session.notify, deduplicates same submissionId, and enforces rate limit
      const ev1 = await service.emitEvent({
        artifactId,
        sessionId: "s1",
        eventType: "clicked",
        summary: "User clicked go",
        payload: { button: "go" },
        submissionId: "sub-1",
      })
      expect(ev1.deduplicated).toBe(false)
      expect(notifications).toHaveLength(1)
      expect(notifications[0]?.heading).toContain("Counter v2")

      const ev1Dup = await service.emitEvent({
        artifactId,
        sessionId: "s1",
        eventType: "clicked",
        summary: "User clicked go",
        payload: { button: "go" },
        submissionId: "sub-1",
      })
      expect(ev1Dup.deduplicated).toBe(true)
      expect(notifications).toHaveLength(1)

      // Immediate second distinct event hits rate limiter
      await expect(
        service.emitEvent({
          artifactId,
          sessionId: "s1",
          eventType: "clicked",
          summary: "User clicked again",
          payload: { button: "again" },
          submissionId: "sub-2",
        }),
      ).rejects.toThrow(WebArtifactServiceError)

      // 7. artifact_window with document target + builtin target + SESSION_REWOUND cleanup
      const docWinRes = await handler.execute(
        "artifact_window",
        "s1",
        {
          action: "open",
          target: {
            kind: "document",
            contentId: "c-doc",
            referenceId: "r-doc",
            title: "Spec.pdf",
            mediaType: "application/pdf",
          },
        },
        ac.signal,
      )
      expect(docWinRes.outcome).toBe("success")
      expect(service.getWindow("s1").activeTarget?.kind).toBe("document")

      // Transient Harness 5xx or network error during reconcileRewoundWindow must NOT clear a valid document target
      harnessDocStatus = 503
      expect(await service.reconcileRewoundWindow("s1")).toBeNull()
      expect(service.getWindow("s1").activeTarget?.kind).toBe("document")

      harnessDocStatus = "network_error"
      expect(await service.reconcileRewoundWindow("s1")).toBeNull()
      expect(service.getWindow("s1").activeTarget?.kind).toBe("document")

      // setWindow still fails closed on transient Harness errors
      await expect(
        service.setWindow("s1", true, {
          kind: "document",
          contentId: "c-doc",
          referenceId: "r-doc",
          title: "Spec.pdf",
          mediaType: "application/pdf",
        }),
      ).rejects.toThrow(WebArtifactServiceError)

      // Confirmed 404 after rewind clears the dangling document target
      harnessDocStatus = 404
      const reconciled = await service.reconcileRewoundWindow("s1")
      expect(reconciled).not.toBeNull()
      expect(reconciled?.activeTarget).toBeNull()
      expect(broadcasts.some((message) => message.type === "web.window.updated" && message.window.activeTarget === null)).toBe(true)

      // Builtin target opens without Harness document check
      const builtinWinRes = await handler.execute(
        "artifact_window",
        "s1",
        {
          action: "open",
          target: { kind: "builtin", app: "viewer", ref: "item-1", title: "Built-in" },
        },
        ac.signal,
      )
      expect(builtinWinRes.outcome).toBe("success")
      expect(service.getWindow("s1").activeTarget).toEqual({
        kind: "builtin",
        app: "viewer",
        ref: "item-1",
        title: "Built-in",
      })

      // 8. artifact_delete
      const delRes = await handler.execute("artifact_delete", "s1", { artifactId }, ac.signal)
      expect(delRes.outcome).toBe("success")
      expect(JSON.parse(delRes.content).deleted).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
      db.close()
    }
  })
})
