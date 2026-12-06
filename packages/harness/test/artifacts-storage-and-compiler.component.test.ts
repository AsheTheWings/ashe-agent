import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { applyMigrations, discoverMigrations } from "../src/store/migrations.ts"
import { migrationFiles } from "../src/store/migration-files.ts"
import { SessionStore } from "../src/sessions/store.ts"
import { ArtifactStoreError } from "../src/artifacts/store.ts"
import { compileArtifactSource } from "../src/artifacts/worker.ts"
import { AgentHarness, say } from "./support/agent.ts"

const createMigratedDb = () => {
  const db = new Database(":memory:", { strict: true })
  db.run("PRAGMA foreign_keys = ON")
  applyMigrations(db, discoverMigrations(migrationFiles))
  return db
}

const seedSession = (store: SessionStore, id: string, now = 1_700_000_000_000) => {
  store.createSession(
    {
      id,
      titleKey: "untitled",
      model: null,
      temperature: null,
      reasoningEffort: null,
      maxCheckpointWindowSize: null,
      permission: null,
      createdAt: now,
    },
    null,
  )
  return store.getSession(id)!
}

describe("artifact storage migration, GC, fork/rewind cleanup, and TSX compilation", () => {
  test("enforces STRICT check constraints, retains contents across GC, cascades revisions, and clears affected windows on delete and unlink", () => {
    const db = createMigratedDb()
    try {
      const store = new SessionStore(db, "/tmp/sessions")
      const s1 = seedSession(store, "sess_1", 1000)
      const s2 = seedSession(store, "sess_2", 1001)

      // Check constraint refuses unknown artifact kind or source.
      expect(() =>
        db.run(
          `INSERT INTO artifacts (id, kind, source, title, current_revision, created_at, updated_at)
           VALUES ('bad', 'widget', 'custom', 'Bad', 1, 1, 1)`,
        ),
      ).toThrow()

      const created = store.artifacts.createCustom({
        id: "art_meteo",
        title: "Weather Widget",
        description: "Shows local weather",
        sourceCode: "export default function App() { return <div>Sunny</div> }",
        bundleBytes: Buffer.from("export default function App() { return null; }\n", "utf8"),
        initialState: { city: "Rabat", unit: "C" },
        commands: [{ name: "setCity", description: "Switch active city" }],
        networkAllowlist: ["https://api.open-meteo.com"],
        linkSessionId: s1.id,
        maxStateBytes: 4096,
        now: 2000,
      })
      expect(created.currentRevision).toBe(1)
      expect(created.stateVersion).toBe(0)

      // Explicit null initialState is preserved rather than coerced to {}.
      const nullStateArt = store.artifacts.createCustom({
        id: "art_null_state",
        title: "Null State",
        description: "",
        sourceCode: "export default function NullStateApp() { return null }",
        bundleBytes: Buffer.from("export default function NullStateApp() { return null; }\n", "utf8"),
        initialState: null,
        commands: [],
        networkAllowlist: [],
        linkSessionId: s1.id,
        maxStateBytes: 4096,
        now: 2000,
      })
      expect(store.artifacts.get(nullStateArt.id).state).toBeNull()
      // Patching a non-object current state fails with invalid error.
      expect(() =>
        store.artifacts.updateState({
          artifactId: nullStateArt.id,
          mode: "patch",
          state: { a: 1 },
          maxStateBytes: 4096,
          now: 2001,
        }),
      ).toThrow(ArtifactStoreError)

      // Link to second session and open in both sessions' Secondary Windows.
      expect(store.artifacts.link(s2.id, created.id, 2001).newlyLinked).toBe(true)
      const w1 = store.artifacts.setWindowState(s1.id, true, { kind: "app", artifactId: created.id }, 2002)
      const w2 = store.artifacts.setWindowState(s2.id, true, { kind: "app", artifactId: created.id }, 2003)
      expect(w1.revision).toBe(1)
      expect(w2.revision).toBe(1)

      // Unlinking an artifact currently displayed in a session clears its active target.
      const unlinked = store.artifacts.unlink(s2.id, created.id, 2004)
      expect(unlinked.unlinked).toBe(true)
      expect(unlinked.updatedWindow).toMatchObject({ sessionId: s2.id, isOpen: true, activeTarget: null, revision: 2 })
      // Re-link and reopen in s2 to test delete broadcast across all sessions.
      store.artifacts.link(s2.id, created.id, 2005)
      store.artifacts.setWindowState(s2.id, true, { kind: "app", artifactId: created.id }, 2006)

      // Both source and bundle content rows exist with explicit formats and survive content GC.
      store.files.deleteUnreferencedContents()
      const revRow = db
        .query<{ source_content_sha256: string; bundle_content_sha256: string }, [string]>(
          "SELECT source_content_sha256, bundle_content_sha256 FROM artifact_revisions WHERE artifact_id = ?",
        )
        .get(created.id)!
      const formats = db
        .query<{ sha256: string; format: string }, [string, string]>(
          "SELECT sha256, format FROM contents WHERE sha256 IN (?, ?)",
        )
        .all(revRow.source_content_sha256, revRow.bundle_content_sha256)
      expect(formats.map((f) => f.format).sort()).toEqual(["text/javascript", "text/typescript"])

      // Updating definition without source leaves revision unchanged; with source bumps revision.
      const metaUpdate = store.artifacts.updateDefinition({
        artifactId: created.id,
        title: "Meteo Dashboard",
        now: 2010,
      })
      expect(metaUpdate.revisionChanged).toBe(false)
      expect(metaUpdate.networkAllowlistChanged).toBe(false)
      expect(metaUpdate.artifact.currentRevision).toBe(1)

      const srcUpdate = store.artifacts.updateDefinition({
        artifactId: created.id,
        sourceCode: "export default function App() { return <div>Cloudy</div> }",
        bundleBytes: Buffer.from("export default function App() { return 'cloudy'; }\n", "utf8"),
        now: 2020,
      })
      expect(srcUpdate.revisionChanged).toBe(true)
      expect(srcUpdate.artifact.currentRevision).toBe(2)

      // Optimistic state update, conflict detection, non-object patch rejection, and maxStateBytes ceiling.
      const patched = store.artifacts.updateState({
        artifactId: created.id,
        mode: "patch",
        state: { city: "Casablanca" },
        expectedStateVersion: 0,
        maxStateBytes: 4096,
        now: 2030,
      })
      expect(patched.stateVersion).toBe(1)
      expect(patched.state).toEqual({ city: "Casablanca", unit: "C" })
      expect(() =>
        store.artifacts.updateState({
          artifactId: created.id,
          mode: "patch",
          state: { city: "Tangier" },
          expectedStateVersion: 0,
          maxStateBytes: 4096,
          now: 2031,
        }),
      ).toThrow(ArtifactStoreError)
      expect(() =>
        store.artifacts.updateState({
          artifactId: created.id,
          mode: "patch",
          state: [1, 2, 3],
          maxStateBytes: 4096,
          now: 2031,
        }),
      ).toThrow(ArtifactStoreError)
      try {
        store.artifacts.updateState({
          artifactId: created.id,
          mode: "replace",
          state: { blob: "x".repeat(500) },
          maxStateBytes: 64,
          now: 2032,
        })
        throw new Error("expected state byte ceiling error")
      } catch (error) {
        expect(error).toBeInstanceOf(ArtifactStoreError)
        expect((error as ArtifactStoreError).code).toBe("limit")
      }

      // Fork copies session_artifacts and session_window_state referencing the same owner-scoped artifact.
      const forked = store.fork(s1, { id: "sess_fork", createdAt: 2040 }, null)
      expect(store.artifacts.list({ sessionId: forked.id, scope: "session" }).map((a) => a.id)).toContain(created.id)
      expect(store.artifacts.windowState(forked.id).activeTarget).toEqual({ kind: "app", artifactId: created.id })

      // Deleting artifact cascades revisions/links, clears all active windows, and collects unreferenced contents.
      const deleted = store.artifacts.delete(created.id, 2050)
      expect(deleted.deleted).toBe(true)
      expect([...deleted.unlinkedSessionIds].sort()).toEqual(["sess_1", "sess_2", "sess_fork"])
      expect(deleted.updatedWindows.map((w) => w.sessionId).sort()).toEqual(["sess_1", "sess_2", "sess_fork"])
      for (const win of deleted.updatedWindows) {
        expect(win.activeTarget).toBeNull()
      }
      expect(db.query("SELECT COUNT(*) AS n FROM artifact_revisions WHERE artifact_id = ?").get(created.id)).toEqual({ n: 0 })
      expect(
        db
          .query("SELECT COUNT(*) AS n FROM contents WHERE sha256 IN (?, ?)")
          .get(revRow.source_content_sha256, revRow.bundle_content_sha256),
      ).toEqual({ n: 0 })
    } finally {
      db.close()
    }
  })

  test("SessionHub.rewind clears a dangling document window target and emits SESSION_WINDOW_UPDATED while leaving app targets intact", async () => {
    const harness = new AgentHarness()
    try {
      harness.model.next(say("First reply"), say("Second reply"), say("Rewound reply"))
      const sessionId = harness.create()
      const events: Array<{ readonly type: string; readonly [k: string]: unknown }> = []
      const unsubscribe = harness.hub.subscribe(sessionId, 0, (env) => {
        events.push(env.event as { readonly type: string })
      })
      try {
        harness.input(sessionId, "turn one")
        await harness.turnsEnded(sessionId, 1)
        harness.input(sessionId, "turn two")
        await harness.turnsEnded(sessionId, 2)

        const turns = harness.hub.store.turns(sessionId)
        expect(turns.length).toBe(2)

        // Set a document window target pointing to a non-existent/removed retained doc.
        harness.hub.store.artifacts.setWindowState(
          sessionId,
          true,
          { kind: "document", contentId: "sha_removed_doc", referenceId: "ref_removed_doc", title: "gone.pdf", mediaType: "application/pdf" },
          Date.now(),
        )

        const inspected = harness.hub.historyInspect(sessionId, turns[1]!.runId)
        await harness.hub.rewind(
          sessionId,
          turns[1]!.runId,
          undefined,
          harness.sender,
          { historyScope: inspected.scope.token, operationId: "op_rewind_doc" },
        )
        await harness.turnsEnded(sessionId, 2)

        expect(harness.hub.store.artifacts.windowState(sessionId).activeTarget).toBeNull()
        const windowUpdated = events.filter((e) => e.type === "SESSION_WINDOW_UPDATED")
        expect(windowUpdated.length).toBeGreaterThanOrEqual(1)
        expect(windowUpdated.at(-1)?.activeTarget).toBeNull()

        // Now set an owner-scoped app target and rewind again: app and window target remain intact.
        harness.model.next(say("Rewound again"))
        const app = harness.hub.store.artifacts.createCustom({
          id: "art_survives_rewind",
          title: "Persistent App",
          description: "",
          sourceCode: "export default function App() { return null }",
          bundleBytes: Buffer.from("export default function App() { return null; }\n", "utf8"),
          initialState: { count: 7 },
          commands: [],
          networkAllowlist: [],
          linkSessionId: sessionId,
          maxStateBytes: 4096,
          now: Date.now(),
        })
        harness.hub.store.artifacts.setWindowState(sessionId, true, { kind: "app", artifactId: app.id }, Date.now())
        const turnsAfter = harness.hub.store.turns(sessionId)
        const inspected2 = harness.hub.historyInspect(sessionId, turnsAfter.at(-1)!.runId)
        await harness.hub.rewind(
          sessionId,
          turnsAfter.at(-1)!.runId,
          undefined,
          harness.sender,
          { historyScope: inspected2.scope.token, operationId: "op_rewind_app" },
        )
        await harness.turnsEnded(sessionId, 2)
        expect(harness.hub.store.artifacts.get(app.id).state).toEqual({ count: 7 })
        expect(harness.hub.store.artifacts.windowState(sessionId).activeTarget).toEqual({ kind: "app", artifactId: app.id })
      } finally {
        unsubscribe()
      }
    } finally {
      await harness.cleanup()
    }
  })

  test("compileArtifactSource compiles curated TSX to non-dev ESM and rejects disallowed imports, Bun macros, self-imports, and oversized bundles", async () => {
    const validSource = `
      import { useState } from "react"
      import { CloudSun } from "lucide-react"
      import { useArtifact } from "@ashe-agent/artifact-sdk"

      export default function WeatherApp() {
        const [unit, setUnit] = useState("C")
        const sdk = useArtifact()
        const note = 'literal string mentioning with { type: "macro" } is harmless'
        return <div title={note} onClick={() => setUnit(unit === "C" ? "F" : "C")}><CloudSun /> {sdk.artifactId} {unit}</div>
      }
    `
    const ok = await compileArtifactSource(validSource, 64 * 1024)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      const code = Buffer.from(ok.bundleBase64, "base64").toString("utf8")
      expect(code).toContain("react/jsx-runtime")
      expect(code).not.toContain("react/jsx-dev-runtime")
      expect(code).toContain("lucide-react")
      expect(code).toContain("@ashe-agent/artifact-sdk")
      expect(ok.byteLength).toBeLessThan(8192)
    }

    for (const badImport of [
      `import fs from "node:fs"\nexport default () => <div>{String(fs)}</div>`,
      `import { file } from "bun"\nexport default () => <div>{String(file)}</div>`,
      `import x from "./secret.ts"\nexport default () => <div>{String(x)}</div>`,
      `import x from "/etc/passwd"\nexport default () => <div>{String(x)}</div>`,
      `import x from "/virtual/artifact.tsx"\nexport default () => <div>{String(x)}</div>`,
      `import x from "https://evil.example/a.js"\nexport default () => <div>{String(x)}</div>`,
      `import _ from "lodash"\nexport default () => <div>{String(_)}</div>`,
      `import { join } from "node:path" with { type: "macro" }\nexport default () => <div>{join("a", "b")}</div>`,
      `import { join } from "node:path" assert { type: "macro" }\nexport default () => <div>{join("a", "b")}</div>`,
      `import { createElement } from "react" with { type: "macro" }\nexport default () => createElement("div")`,
      `const r = /'/;\nimport { createElement } from "react" with { type: "macro" };\nexport default () => createElement("div");`,
      `export { createElement } from "react" with { type: "macro" }`,
    ]) {
      const rejected = await compileArtifactSource(badImport, 64 * 1024)
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) {
        expect(rejected.kind).toBe("compile")
        expect(rejected.diagnostics.length).toBeGreaterThan(0)
      }
    }

    const tooSmallCap = await compileArtifactSource(validSource, 16)
    expect(tooSmallCap.ok).toBe(false)
    if (!tooSmallCap.ok) {
      expect(tooSmallCap.kind).toBe("limit")
    }
  })
})
