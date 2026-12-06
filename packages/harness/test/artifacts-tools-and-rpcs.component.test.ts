import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ARTIFACT_INTERACT_ACTION, ErrorCode } from "@ashe-agent/protocol"
import { compileArtifactSource } from "../src/artifacts/worker.ts"
import type { ArtifactCompilerPort } from "../src/artifacts/compiler.ts"
import { ArtifactCompileError } from "../src/artifacts/compiler.ts"
import { sessionHandlers } from "../src/sessions/handlers.ts"
import type { Connection } from "../src/server/websocket.ts"
import { ProtocolError } from "../src/server/websocket.ts"
import { AgentHarness, callTools, configuredModel, say } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"
import { memoryTelemetry, offCatalog } from "./support/telemetry.ts"

const callTool = (name: string, args: unknown) => callTools([{ name, args }])

const fakeCompiler = (): ArtifactCompilerPort & { calls: number } => {
  const compiler = {
    calls: 0,
    async compile({ sourceCode }: { readonly sourceCode: string }) {
      compiler.calls += 1
      const outcome = await compileArtifactSource(sourceCode, 64 * 1024)
      if (!outcome.ok) throw new ArtifactCompileError(outcome.kind, outcome.message, outcome.diagnostics)
      const bytes = new Uint8Array(Buffer.from(outcome.bundleBase64, "base64"))
      return { bytes, byteLength: bytes.byteLength }
    },
  }
  return compiler
}

describe("artifact_* built-in tools, pre-start permissions, RPC handlers, and rate-limited events", () => {
  test("enforces pre-TOOL_EXECUTION_STARTED artifact_network default-ask permission, exact-origin always grant, and Title effective rules", async () => {
    let now = 10_000
    const compiler = fakeCompiler()
    const harness = new AgentHarness({
      artifactCompiler: compiler,
      permission: { "*": "allow" },
      now: () => (now += 10),
    })
    try {
      const sessionId = harness.create()

      // Title view exposes effective artifact_network default ask rule even under "*": "allow".
      const titleView = harness.hub.titleView(sessionId)
      expect(
        titleView.rules.some(
          (rule) => rule.permission === "artifact_network" && rule.pattern === "*" && rule.action === "ask",
        ),
      ).toBe(true)

      // 1. Declining artifact_network prevents TOOL_EXECUTION_STARTED and never compiles or creates an artifact.
      harness.model.next(
        callTool("artifact_create", {
          title: "Weather",
          sourceCode: "export default function App() { return <div>Sun</div> }",
          networkAllowlist: ["https://api.open-meteo.com"],
        }),
        say("Understood, network denied."),
      )
      harness.input(sessionId, "Build a weather widget")
      const req1 = await waitFor("artifact_network permission request", () =>
        harness
          .events(sessionId)
          .find(
            (e) =>
              e.event.type === "PERMISSION_REQUESTED" && e.event.permission === "artifact_network",
          ),
      )
      expect(req1.event.type === "PERMISSION_REQUESTED" && req1.event.subjects).toEqual(["https://api.open-meteo.com"])
      expect(req1.event.type === "PERMISSION_REQUESTED" && req1.event.patterns).toEqual(["https://api.open-meteo.com"])
      // TOOL_EXECUTION_STARTED must not have been emitted before authorization settled.
      expect(harness.events(sessionId).some((e) => e.event.type === "TOOL_EXECUTION_STARTED")).toBe(false)
      expect(compiler.calls).toBe(0)

      harness.answer(sessionId, (req1.event as { requestId: string }).requestId, "reject", "no network yet")
      await harness.turnsEnded(sessionId, 1)
      expect(compiler.calls).toBe(0)
      expect(harness.hub.listArtifacts({ sessionId, scope: "all" })).toEqual([])

      // 2. Always-allowing https://api.open-meteo.com grants ONLY that exact origin, not other origins.
      harness.model.next(
        callTool("artifact_create", {
          title: "Weather",
          sourceCode: "export default function App() { return <div>Sun</div> }",
          networkAllowlist: ["https://api.open-meteo.com"],
        }),
        say("Created Weather widget."),
      )
      harness.input(sessionId, "Now allow Open-Meteo")
      const req2 = await waitFor("second artifact_network permission request", () => {
        const list = harness
          .events(sessionId)
          .filter(
            (e) => e.event.type === "PERMISSION_REQUESTED" && e.event.permission === "artifact_network",
          )
        return list.length >= 2 ? list[1] : undefined
      })
      harness.answer(sessionId, (req2.event as { requestId: string }).requestId, "always")
      await harness.turnsEnded(sessionId, 2)

      expect(compiler.calls).toBe(1)
      const created = harness.hub.listArtifacts({ sessionId, scope: "session" })
      expect(created.length).toBe(1)
      expect(created[0]!.networkAllowlist).toEqual(["https://api.open-meteo.com"])
      expect(harness.hub.getSessionWindow(sessionId)).toMatchObject({
        isOpen: true,
        activeTarget: { kind: "app", artifactId: created[0]!.id },
      })
      const grants = harness.hub.listGrants(sessionId)
      expect(grants).toContainEqual(
        expect.objectContaining({ permission: "artifact_network", pattern: "https://api.open-meteo.com" }),
      )
    } finally {
      await harness.cleanup()
    }
  })

  test("supports headless artifact_interact(mode:'state') with zero clients and dynamic artifact.interact client routing across tabs", async () => {
    const compiler = fakeCompiler()
    const harness = new AgentHarness({
      artifactCompiler: compiler,
      clientActions: false, // Zero connected clients initially!
    })
    try {
      const sessionId = harness.create()

      // Create artifact and mutate its state headlessly with zero connected clients.
      harness.model.next(
        callTool("artifact_create", {
          title: "Counter",
          sourceCode: "export default function Counter() { return <div/> }",
          initialState: { count: 1, label: "A" },
          commands: [{ name: "ping", description: "Ping live widget" }],
          open: false,
        }),
        say("Created"),
      )
      harness.input(sessionId, "create counter")
      await harness.turnsEnded(sessionId, 1)
      const [artifact] = harness.hub.listArtifacts({ sessionId })
      expect(artifact).toBeDefined()

      harness.model.next(
        callTool("artifact_interact", {
          artifactId: artifact!.id,
          mode: "state",
          stateOp: "patch",
          state: { count: 2 },
          expectedStateVersion: 0,
        }),
        say("Updated"),
      )
      harness.input(sessionId, "bump counter")
      await harness.turnsEnded(sessionId, 2)
      const afterState = harness.hub.getArtifact(artifact!.id)
      expect(afterState.state).toEqual({ count: 2, label: "A" })
      expect(afterState.stateVersion).toBe(1)

      // mode:"client" with zero capable clients returns explicit unavailable error without hanging.
      harness.model.next(
        callTool("artifact_interact", {
          artifactId: artifact!.id,
          mode: "client",
          command: "ping",
          args: { seq: 1 },
        }),
        say("Unavailable noted"),
      )
      harness.input(sessionId, "ping client")
      await harness.turnsEnded(sessionId, 3)
      const toolResults = harness.events(sessionId).filter((e) => e.event.type === "TOOL_CALL_RESULT")
      expect(String((toolResults.at(-1)!.event as { content: string }).content)).toContain("unavailable")

      // Attach Tab 1 (advertising artifact.interact) and Tab 2 (newer subscriber WITHOUT artifact.interact).
      const tab1Conn: Connection = { id: "tab-1", principal: harness.sender, authenticating: false, deadline: null }
      const tab2Conn: Connection = { id: "tab-2", principal: harness.sender, authenticating: false, deadline: null }
      const tab1Calls: Array<unknown> = []
      const tab1Send = (msg: unknown) => {
        const notice = msg as { method?: string; params?: { actionId: string; sessionId: string; name: string; arguments: unknown } }
        if (notice.method === "action.execute" && notice.params?.name === ARTIFACT_INTERACT_ACTION) {
          tab1Calls.push(notice.params.arguments)
          harness.hub.actions.complete(tab1Conn.id, harness.sender, notice.params.sessionId, notice.params.actionId, {
            ok: true,
            value: { pong: true, from: "tab-1" },
          })
        }
      }
      harness.hub.actions.setCapabilities(tab1Conn, harness.sender, [ARTIFACT_INTERACT_ACTION], tab1Send)
      harness.hub.actions.subscribed(tab1Conn, harness.sender, sessionId, tab1Send)
      // Newer Tab 2 is subscribed but has no mounted iframe, so it does NOT advertise artifact.interact.
      harness.hub.actions.setCapabilities(tab2Conn, harness.sender, [], () => {})
      harness.hub.actions.subscribed(tab2Conn, harness.sender, sessionId, () => {})

      harness.model.next(
        callTool("artifact_interact", {
          artifactId: artifact!.id,
          mode: "client",
          command: "ping",
          args: { seq: 2 },
        }),
        say("Pinged"),
      )
      harness.input(sessionId, "ping now")
      await harness.turnsEnded(sessionId, 4)
      expect(tab1Calls).toEqual([{ artifactId: artifact!.id, command: "ping", args: { seq: 2 } }])
      const latestResult = harness.events(sessionId).filter((e) => e.event.type === "TOOL_CALL_RESULT").at(-1)!
      expect(String((latestResult.event as { content: string }).content)).toContain('"from": "tab-1"')
    } finally {
      await harness.cleanup()
    }
  })

  test("handles all 9 artifact/window RPCs, definition-only update, rate-limited wake-up events, and delete broadcasts", async () => {
    let now = 50_000
    const compiler = fakeCompiler()
    const harness = new AgentHarness({
      artifactCompiler: compiler,
      now: () => now,
      artifactRateLimits: {
        eventMinIntervalMs: 1_000,
        eventWindowMs: 10_000,
        eventMaxInWindow: 2,
        stateMinIntervalMs: 50,
        stateWindowMs: 10_000,
        stateMaxInWindow: 10,
      },
    })
    try {
      const s1 = harness.create()
      const s2 = harness.create()
      const { handlers } = sessionHandlers(harness.hub)
      const ctx = {
        principal: harness.sender,
        connection: { id: "rpc-conn", principal: harness.sender, authenticating: false, deadline: null },
        notify: () => {},
        afterResponse: () => {},
      }

      const created = await harness.hub.createCustomArtifact(
        s1,
        {
          title: "Meteo",
          description: "Forecast",
          sourceCode: "export default function Meteo() { return <div>22C</div> }",
          initialState: { city: "Rabat" },
          commands: [],
          networkAllowlist: [],
          open: true,
        },
        new AbortController().signal,
      )
      const artId = created.artifact.id

      // artifact.list & artifact.get & artifact.link & session.window.get/set
      const listS1 = await handlers["artifact.list"]!({ sessionId: s1, scope: "session" }, ctx)
      expect(listS1.artifacts.map((a) => a.id)).toEqual([artId])

      await handlers["artifact.link"]!({ sessionId: s2, artifactId: artId }, ctx)
      const detail = await handlers["artifact.get"]!({ artifactId: artId, includeSource: true }, ctx)
      expect(detail.artifact.sourceCode).toContain("22C")

      const win2 = await handlers["session.window.set"]!(
        { sessionId: s2, isOpen: true, activeTarget: { kind: "app", artifactId: artId } },
        ctx,
      )
      expect(win2.window.revision).toBe(1)
      expect((await handlers["session.window.get"]!({ sessionId: s2 }, ctx)).window.activeTarget).toEqual({
        kind: "app",
        artifactId: artId,
      })

      // artifact.state.set broadcasts ARTIFACT_STATE_UPDATED to both linked sessions.
      const stateRes = await handlers["artifact.state.set"]!(
        { artifactId: artId, mode: "patch", state: { temp: 24 }, expectedStateVersion: 0 },
        ctx,
      )
      expect(stateRes.stateVersion).toBe(1)
      expect(harness.events(s2).some((e) => e.event.type === "ARTIFACT_STATE_UPDATED")).toBe(true)

      // artifact_update metadata-only vs revision change emits ARTIFACT_UPDATED with accurate flags.
      const metaOnly = await harness.hub.updateArtifactDefinition(
        { artifactId: artId, title: "Meteo Pro" },
        new AbortController().signal,
      )
      expect(metaOnly.revisionChanged).toBe(false)
      expect(metaOnly.networkAllowlistChanged).toBe(false)

      // artifact.event.emit submits structured turn input, supports idempotent submissionId retry, and enforces rate limit.
      harness.model.next(say("Weather refreshed!"))
      const emit1 = await handlers["artifact.event.emit"]!(
        {
          sessionId: s1,
          artifactId: artId,
          submissionId: "sub_ev_1",
          eventType: "refresh_requested",
          summary: "User clicked refresh for Rabat",
          payload: { city: "Rabat" },
          delivery: "steer",
        },
        ctx,
      )
      expect(emit1.receipt.submissionId).toBe("sub_ev_1")
      await harness.turnsEnded(s1, 1)

      // Idempotent retry with same submissionId succeeds even within cooldown window.
      const retry1 = await handlers["artifact.event.emit"]!(
        {
          sessionId: s1,
          artifactId: artId,
          submissionId: "sub_ev_1",
          eventType: "refresh_requested",
          summary: "User clicked refresh for Rabat",
          payload: { city: "Rabat" },
          delivery: "steer",
        },
        ctx,
      )
      expect(retry1.receipt.inputId).toBe(emit1.receipt.inputId)

      // Immediate new submissionId within minIntervalMs is rejected with rate limit conflict.
      now += 200
      await expect(
        handlers["artifact.event.emit"]!(
          {
            sessionId: s1,
            artifactId: artId,
            submissionId: "sub_ev_2",
            eventType: "refresh_requested",
            summary: "Burst click",
            payload: {},
          },
          ctx,
        ),
      ).rejects.toThrow(ProtocolError)

      // After cooldown, second event succeeds, then third within windowMs hits maxInWindow=2.
      now += 1_500
      harness.model.next(say("Second refresh"))
      await handlers["artifact.event.emit"]!(
        {
          sessionId: s1,
          artifactId: artId,
          submissionId: "sub_ev_3",
          eventType: "refresh_requested",
          summary: "Allowed after cooldown",
          payload: {},
          delivery: "queue",
        },
        ctx,
      )
      await harness.turnsEnded(s1, 2)

      now += 1_500
      await expect(
        handlers["artifact.event.emit"]!(
          {
            sessionId: s1,
            artifactId: artId,
            submissionId: "sub_ev_4",
            eventType: "refresh_requested",
            summary: "Exceeds burst window",
            payload: {},
          },
          ctx,
        ),
      ).rejects.toThrow(ProtocolError)

      // Unlink RPC removes session link and clears displayed target without deleting artifact.
      const unlinked = await handlers["artifact.unlink"]!({ sessionId: s2, artifactId: artId }, ctx)
      expect(unlinked.unlinked).toBe(true)
      expect(harness.hub.getSessionWindow(s2).activeTarget).toBeNull()
      expect(harness.hub.getArtifact(artId).id).toBe(artId)

      // Re-link s2 and open it, then artifact.delete clears both s1 & s2 and broadcasts ARTIFACT_UNLINKED(deleted).
      await handlers["artifact.link"]!({ sessionId: s2, artifactId: artId }, ctx)
      await handlers["session.window.set"]!(
        { sessionId: s2, isOpen: true, activeTarget: { kind: "app", artifactId: artId } },
        ctx,
      )
      const del = await handlers["artifact.delete"]!({ artifactId: artId }, ctx)
      expect(del.deleted).toBe(true)
      expect(harness.events(s2).some((e) => e.event.type === "ARTIFACT_UNLINKED" && e.event.reason === "deleted")).toBe(true)
      expect(harness.hub.getSessionWindow(s2).activeTarget).toBeNull()
      await expect(handlers["artifact.get"]!({ artifactId: artId }, ctx)).rejects.toMatchObject({
        error: { code: ErrorCode.notFound },
      })
    } finally {
      await harness.cleanup()
    }
  })

  test("exercises artifact_update, artifact_get, artifact_list, artifact_link, artifact_window (app + document), artifact_delete, and verifies wake-up events cannot answer open permissions", async () => {
    let now = 80_000
    const compiler = fakeCompiler()
    const harness = new AgentHarness({
      artifactCompiler: compiler,
      models: [configuredModel("test/vision", { imageInput: true })],
      permission: { "*": "allow" },
      now: () => now,
      conversion: {
        async convert() {
          return {
            total: 1,
            firstPage: 1,
            lastPage: 1,
            pages: [
              {
                page: 1,
                total: 1,
                bytes: readFileSync(join(import.meta.dir, "fixtures/documents/red.png")),
                mediaType: "image/png",
                width: 1,
                height: 1,
              },
            ],
          }
        },
        async optimizeImage(job) {
          const bytes = await job.load()
          return {
            bytes,
            mediaType: job.mediaType,
            width: 1,
            height: 1,
            originalWidth: 1,
            originalHeight: 1,
            quality: null,
            transformed: false,
          }
        },
      },
    })
    try {
      const s1 = harness.create()
      const s2 = harness.create()
      const { handlers } = sessionHandlers(harness.hub)
      const ctx = {
        principal: harness.sender,
        connection: { id: "rpc-conn", principal: harness.sender, authenticating: false, deadline: null },
        notify: () => {},
        afterResponse: () => {},
      }

      // Create an app in s1 with open=false.
      harness.model.next(
        callTool("artifact_create", {
          title: "Board",
          sourceCode: "export default function Board() { return <div>v1</div> }",
          initialState: { score: 0 },
          open: false,
        }),
        say("Board created"),
      )
      harness.input(s1, "create board")
      await harness.turnsEnded(s1, 1)
      const [art] = harness.hub.listArtifacts({ sessionId: s1 })
      expect(art).toBeDefined()

      // artifact_update rejects unknown runtime state field (closed schema).
      harness.model.next(
        callTool("artifact_update", { artifactId: art!.id, state: { score: 99 } }),
        callTool("artifact_update", { artifactId: art!.id, title: "Board Pro" }),
        say("Updated"),
      )
      harness.input(s1, "update board")
      await harness.turnsEnded(s1, 2)
      const results = harness.events(s1).filter((e) => e.event.type === "TOOL_CALL_RESULT")
      expect((results.at(-2)!.event as { outcome: string }).outcome).toBe("failed")
      expect((results.at(-1)!.event as { outcome: string }).outcome).toBe("success")
      expect(harness.hub.getArtifact(art!.id).title).toBe("Board Pro")
      expect(harness.hub.getArtifact(art!.id).state).toEqual({ score: 0 })

      // artifact_window in s2 auto-links the owner-scoped artifact and opens it; close with keepOpen=true or target:null keeps window open on picker.
      harness.model.next(
        callTool("artifact_window", { action: "open", target: { kind: "app", artifactId: art!.id } }),
        callTool("artifact_get", { artifactId: art!.id, includeSource: true }),
        callTool("artifact_list", { scope: "session" }),
        callTool("artifact_window", { action: "close", target: null }),
        callTool("artifact_window", { action: "close", keepOpen: true }),
        callTool("artifact_window", { action: "close" }),
        callTool("artifact_link", { artifactId: art!.id, action: "unlink" }),
        say("Window and link checks done"),
      )
      harness.input(s2, "inspect and toggle window")
      await harness.turnsEnded(s2, 1)
      expect(harness.hub.getSessionWindow(s2)).toMatchObject({ isOpen: false, activeTarget: null })
      expect(harness.hub.listArtifacts({ sessionId: s2, scope: "session" })).toEqual([])
      // session.window.set refuses an unlinked app target rather than displaying an unlinked artifact.
      expect(() =>
        handlers["session.window.set"]!(
          { sessionId: s2, isOpen: true, activeTarget: { kind: "app", artifactId: art!.id } },
          ctx,
        ),
      ).toThrow(/not linked/)
      const winEvents = harness.events(s2).filter((e) => e.event.type === "SESSION_WINDOW_UPDATED")
      expect(winEvents.map((e) => [(e.event as { isOpen: boolean }).isOpen, (e.event as { activeTarget: unknown }).activeTarget])).toEqual([
        [true, { kind: "app", artifactId: art!.id }],
        [true, null],
        [true, null],
        [false, null],
      ])

      // artifact_window with a document target validates session ownership (accepting owned retained document, refusing foreign/missing).
      const pdfBytes = readFileSync(join(import.meta.dir, "fixtures/documents/orchard.pdf"))
      const digest = new Bun.CryptoHasher("sha256").update(pdfBytes).digest("hex")
      const ownerId = `login:${harness.sender.loginId}`
      const made = harness.hub.attachments.create(ownerId, "pdf", "report.pdf", "application/pdf", pdfBytes.byteLength, now)
      harness.hub.attachments.append(ownerId, made.uploadId, 0, Buffer.from(pdfBytes).toString("base64"), now)
      harness.hub.attachments.finalize(ownerId, made.uploadId, pdfBytes.byteLength, digest, now)
      const attachmentId = harness.hub.store.db
        .query<{ attachment_id: string }, [string, string]>(
          "SELECT attachment_id FROM uploads WHERE owner_id = ? AND upload_id = ?",
        )
        .get(ownerId, made.uploadId)!.attachment_id
      harness.model.next(say("Read PDF"))
      const pdfInput = harness.hub.input(s1, "inspect report", "steer", harness.sender, {
        attachments: [{ attachmentId, contentId: digest, representationId: digest, name: "report.pdf", mediaType: "application/pdf", digest }],
      })
      await harness.turnsEnded(s1, 3)

      const docTarget = {
        kind: "document" as const,
        contentId: digest,
        referenceId: pdfInput.inputId,
        title: "report.pdf",
        mediaType: "application/pdf",
      }
      const openedDoc = harness.hub.setSessionWindow(s1, true, docTarget)
      expect(openedDoc.activeTarget).toEqual(docTarget)
      expect(() => harness.hub.setSessionWindow(s2, true, docTarget)).toThrow()

      // A wake-up event submitted via artifact.event.emit cannot answer or resolve an open permission request.
      harness.model.next(
        callTool("artifact_update", {
          artifactId: art!.id,
          networkAllowlist: ["https://api.open-meteo.com"],
        }),
        say("After reject"),
      )
      harness.input(s1, "request network")
      const permReq = await waitFor("pending artifact_network permission", () =>
        harness.events(s1).find((e) => e.event.type === "PERMISSION_REQUESTED" && e.event.permission === "artifact_network"),
      )
      const requestId = (permReq.event as { requestId: string }).requestId
      await handlers["artifact.event.emit"]!(
        {
          sessionId: s1,
          artifactId: art!.id,
          submissionId: "sub_while_perm_open",
          eventType: "user_click",
          summary: "Clicked while permission open",
          payload: { ok: true },
          delivery: "queue",
        },
        ctx,
      )
      // Permission request must still be pending (not resolved by the wake-up event).
      expect(harness.events(s1).some((e) => e.event.type === "PERMISSION_RESOLVED" && e.event.requestId === requestId)).toBe(false)
      // Now reject the permission and let the queued wake-up turn finish.
      harness.model.next(say("Handled wake-up turn"))
      harness.answer(s1, requestId, "reject", "no network")
      await harness.turnsEnded(s1, 5)

      // artifact_delete removes the artifact cleanly.
      harness.model.next(callTool("artifact_delete", { artifactId: art!.id }), say("Deleted"))
      harness.input(s1, "delete board")
      await harness.turnsEnded(s1, 6)
      expect(harness.hub.listArtifacts({ scope: "all" })).toEqual([])
    } finally {
      await harness.cleanup()
    }
  })

  test("checks multi-origin networkAllowlist per origin without leaking pre-allowed origins, bounds emitArtifactEvent inputs, and emits catalogued closed telemetry spans", async () => {
    const telemetry = memoryTelemetry()
    let now = 90_000
    const compiler = fakeCompiler()
    const harness = new AgentHarness({
      artifactCompiler: compiler,
      permission: {
        "*": "allow",
        artifact_network: {
          "https://api.open-meteo.com": "allow",
          "https://blocked.example.com": "deny",
        },
      },
      now: () => now,
    })
    try {
      const s1 = harness.create()
      const s2 = harness.create()
      const { handlers, onClose } = sessionHandlers(harness.hub)
      const conn = { id: "rpc-bounds", principal: harness.sender, authenticating: false, deadline: null }
      const ctx = {
        principal: harness.sender,
        connection: conn,
        notify: () => {},
        afterResponse: () => {},
      }

      // 1. Multi-origin allowlist where origin A is already allowed and origin B asks:
      //    PERMISSION_REQUESTED subjects & patterns and persisted always-grant must name ONLY origin B.
      harness.model.next(
        callTool("artifact_create", {
          title: "MultiOrigin",
          sourceCode: "export default function App() { return <div>ok</div> }",
          networkAllowlist: ["https://api.open-meteo.com", "https://geocoding-api.open-meteo.com"],
        }),
        say("Created multi-origin"),
      )
      harness.input(s1, "create multi-origin app")
      const req = await waitFor("second-origin permission ask", () =>
        harness.events(s1).find((e) => e.event.type === "PERMISSION_REQUESTED" && e.event.permission === "artifact_network"),
      )
      expect((req.event as { subjects: ReadonlyArray<string> }).subjects).toEqual(["https://geocoding-api.open-meteo.com"])
      expect((req.event as { patterns: ReadonlyArray<string> }).patterns).toEqual(["https://geocoding-api.open-meteo.com"])
      harness.answer(s1, (req.event as { requestId: string }).requestId, "always")
      await harness.turnsEnded(s1, 1)

      const grants = harness.hub.listGrants(s1).filter((g) => g.permission === "artifact_network")
      expect(grants.map((g) => g.pattern)).toEqual(["https://geocoding-api.open-meteo.com"])

      // 2. Config-denied origin emits catalogued network_permission span with artifact_network_denied.
      harness.model.next(
        callTool("artifact_create", {
          title: "DeniedOrigin",
          sourceCode: "export default function App() { return <div/> }",
          networkAllowlist: ["https://blocked.example.com"],
        }),
        say("Denied noted"),
      )
      harness.input(s1, "try blocked origin")
      await harness.turnsEnded(s1, 2)

      // 3. emitArtifactEvent rejects unlinked artifact, empty/oversized eventType, oversized summary, and oversized payload while closing every span.
      const [art] = harness.hub.listArtifacts({ sessionId: s1 })
      expect(art).toBeDefined()
      for (const badParams of [
        { sessionId: s2, artifactId: art!.id, submissionId: "b1", eventType: "click", summary: "ok", payload: {} },
        { sessionId: s1, artifactId: art!.id, submissionId: "b2", eventType: "   ", summary: "ok", payload: {} },
        { sessionId: s1, artifactId: art!.id, submissionId: "b3", eventType: "x".repeat(129), summary: "ok", payload: {} },
        { sessionId: s1, artifactId: art!.id, submissionId: "b4", eventType: "click", summary: "s".repeat(513), payload: {} },
        { sessionId: s1, artifactId: art!.id, submissionId: "b5", eventType: "click", summary: "ok", payload: { big: "a".repeat(17_000) } },
      ]) {
        await expect(handlers["artifact.event.emit"]!(badParams, ctx)).rejects.toThrow(ProtocolError)
      }

      onClose(conn)

      const opSpans = telemetry.spans().filter((s) => s.name === "ashe_agent.artifact.operation")
      expect(opSpans.some((s) => s.attributes["ashe_agent.artifact.operation"] === "network_permission" && s.attributes["error.type"] === "artifact_network_denied")).toBe(true)
      expect(opSpans.filter((s) => s.attributes["ashe_agent.artifact.operation"] === "event" && s.attributes["error.type"] === "invalid_input").length).toBe(5)
      expect(await offCatalog(telemetry)).toEqual([])
    } finally {
      await harness.cleanup()
      await telemetry.stop()
    }
  })
})
