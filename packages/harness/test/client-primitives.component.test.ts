import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { ErrorCode } from "@ashe-agent/protocol"
import { ProtocolError } from "../src/server/websocket.ts"
import { TitleRegistry } from "../src/titles/registry.ts"
import { fileSetup } from "../src/titles/setup.ts"
import { AgentHarness, callTools, say } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"

// Valid 1x1 PNG raster image bytes.
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
)
const ONE_PIXEL_PNG_BASE64 = ONE_PIXEL_PNG.toString("base64")

const expectProtocolError = (fn: () => void, code: number) => {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolError)
    expect((error as ProtocolError).error.code).toBe(code)
    return
  }
  throw new Error(`expected ProtocolError with code ${code}`)
}

describe("Harness-Client primitives component behavior", () => {
  test("R1: client.registerTitles merges server settings/permissions, obeys <titlesDir>/<key>.md override, survives offline via durable snapshot, and forks cleanly", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "ashe-client-titles-"))
    const titlesDir = join(configDir, "titles")
    mkdirSync(titlesDir, { recursive: true })
    const registry = new TitleRegistry(
      {
        "chess-coach": {
          preferredSettings: { model: { id: "test/alpha" } },
          permission: { shell: "deny" },
        },
        "overridden-app": {
          permission: { edit: "deny" },
        },
      },
      null,
      titlesDir,
    )
    writeFileSync(
      join(titlesDir, "overridden-app.md"),
      "---\ndescription: Disk description override\n---\nDisk instructions override.",
    )
    const setup = fileSetup({
      titles: registry,
      instructionsFile: join(configDir, "AGENTS.md"),
      skillRoots: [],
    })
    const h = new AgentHarness({ setup })
    try {
      // Register two client titles; refuse untitled and another-provider collision
      expectProtocolError(
        () =>
          h.hub.registerClientTitles("chess-svc", "conn-1", [
            { key: "untitled", title: "Bad", description: "", instructions: "", toolsets: [] },
          ]),
        ErrorCode.invalidInput,
      )
      const registered = h.hub.registerClientTitles("chess-svc", "conn-1", [
        {
          key: "chess-coach",
          title: "Chess Coach",
          description: "Client chess description",
          instructions: "Always analyze tactics carefully.",
          toolsets: ["chess"],
        },
        {
          key: "overridden-app",
          title: "Overridden App",
          description: "Client description ignored when disk file present",
          instructions: "Client instructions ignored when disk file present",
          toolsets: ["app"],
        },
      ])
      expect(registered).toEqual(["chess-coach", "overridden-app"])

      // Collision with another provider is refused
      expectProtocolError(
        () =>
          h.hub.registerClientTitles("other-svc", "conn-2", [
            { key: "chess-coach", title: "Hijack", description: "", instructions: "", toolsets: [] },
          ]),
        ErrorCode.conflict,
      )

      // titles.list reflects merged server preferredSettings, client metadata/toolsets, and disk description override
      const listed = h.hub.titles().titles
      expect(listed.find((t) => t.key === "chess-coach")).toEqual({
        key: "chess-coach",
        title: "Chess Coach",
        description: "Client chess description",
        preferredSettings: { model: { id: "test/alpha" } },
        titleFile: { state: "absent" },
        builtin: false,
        providerId: "chess-svc",
        toolsets: ["chess"],
      })
      expect(listed.find((t) => t.key === "overridden-app")).toMatchObject({
        key: "overridden-app",
        title: "Overridden App",
        description: "Disk description override",
        builtin: false,
        providerId: "chess-svc",
        toolsets: ["app"],
      })

      // Create session with client-registered title -> snapshots instructions & respects server permission
      const sid = h.create({ title: "chess-coach" })
      const viewOnline = h.hub.titleView(sid)
      expect(viewOnline).toMatchObject({
        title: "chess-coach",
        displayTitle: "Chess Coach",
        description: "Client chess description",
        builtin: false,
        providerId: "chess-svc",
        toolsets: ["chess"],
        instructions: { source: "title", text: "Always analyze tactics carefully." },
      })
      expect(viewOnline.rules.some((r) => r.permission === "shell" && r.action === "deny")).toBe(true)

      // Overridden title gets disk instructions override
      const overriddenSid = h.create({ title: "overridden-app" })
      expect(h.hub.titleView(overriddenSid).instructions).toEqual({
        source: "title",
        text: "Disk instructions override.",
      })

      // Run a turn while online
      h.model.next(say("First reply"))
      h.input(sid, "Hello")
      await h.turnsEnded(sid, 1)

      // Reconnect takeover on conn-2 supersedes conn-1; disconnecting stale conn-1 keeps live titles!
      h.hub.registerClientTitles("chess-svc", "conn-2", [
        {
          key: "chess-coach",
          title: "Chess Coach",
          description: "Client chess description",
          instructions: "Always analyze tactics carefully.",
          toolsets: ["chess"],
        },
      ])
      h.hub.disconnectClient("conn-1")
      expect(h.hub.titles().titles.find((t) => t.key === "chess-coach")).toMatchObject({
        builtin: false,
        providerId: "chess-svc",
        toolsets: ["chess"],
      })

      // Active provider conn-2 disconnects -> removed from live titles.list (reverts to builtin server entry)
      h.hub.disconnectClient("conn-2")
      const afterDisconnect = h.hub.titles().titles.find((t) => t.key === "chess-coach")!
      expect(afterDisconnect.builtin).toBe(true)
      expect(afterDisconnect.providerId).toBeNull()

      // GC does NOT delete snapshotted instructions blob
      h.hub.store.files.deleteUnreferencedContents()

      // laterSeedSources offline fallback preserves snapshotted instructions & displayTitle
      const seedSources = (h.hub as any).laterSeedSources(h.hub.store.getSession(sid)!, 1)
      expect(seedSources.errors).toEqual([])
      expect(seedSources.sources.title).toBe("Chess Coach")
      expect(seedSources.sources.instructions).toMatchObject({
        source: "title",
        text: "Always analyze tactics carefully.",
      })

      // Existing session still views snapshotted title offline and runs next turn with ZERO spurious instructionsSwitched
      const viewOffline = h.hub.titleView(sid)
      expect(viewOffline).toMatchObject({
        title: "chess-coach",
        displayTitle: "Chess Coach",
        description: "Client chess description",
        builtin: false,
        providerId: "chess-svc",
        toolsets: ["chess"],
        instructions: { source: "title", text: "Always analyze tactics carefully." },
      })

      h.model.next(say("Second reply offline"))
      h.input(sid, "Continue offline")
      await h.turnsEnded(sid, 2)
      const devMessages = h
        .events(sid)
        .filter((e) => e.event.type === "DEVELOPER_MESSAGE")
        .flatMap((e) => (e.event.type === "DEVELOPER_MESSAGE" ? e.event.components : []))
      expect(devMessages.some((c) => c.heading === "User Instructions Changed")).toBe(false)

      // Fork copies session_title_snapshots so forked session works offline too
      const inspected = h.hub.historyInspect(sid, undefined)
      const forked = h.hub.fork(sid, undefined, {
        historyScope: inspected.scope.token,
        operationId: crypto.randomUUID(),
      })
      expect(h.hub.titleView(forked.id)).toMatchObject({
        title: "chess-coach",
        displayTitle: "Chess Coach",
        builtin: false,
        providerId: "chess-svc",
        instructions: { source: "title", text: "Always analyze tactics carefully." },
      })
    } finally {
      await h.cleanup()
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  test("R2: client.registerTools scopes tools by title toolset, enforces explicitAsk, and surfaces in resolveEffectiveRules", async () => {
    const h = new AgentHarness()
    try {
      const sent: Array<any> = []
      h.hub.registerClientTitles("game-svc", "conn-g", [
        {
          key: "chess",
          title: "Chess",
          description: "Chess assistant",
          instructions: "Play chess.",
          toolsets: ["chess"],
        },
      ])
      h.hub.registerClientTools("game-svc", "conn-g", (msg) => sent.push(msg), {
        namespace: "chess",
        permission: "chess",
        toolset: "chess",
        tools: [
          {
            name: "play",
            description: "Play a chess move",
            inputSchema: {
              type: "object",
              properties: {
                gameId: { type: "string" },
                origins: { type: "array", items: { type: "string" } },
              },
              required: ["gameId"],
            },
            subjectField: "gameId",
            extraPermissions: [
              { permission: "chess_net", argArrayField: "origins", explicitAsk: true, format: "public_https_origin" },
            ],
          },
        ],
      })
      h.hub.registerClientTools("game-svc", "conn-g", (msg) => sent.push(msg), {
        namespace: "globalutil",
        permission: "globalutil",
        toolset: null,
        tools: [{ name: "ping", description: "Always offered", inputSchema: { type: "object" } }],
      })

      // Untagged session gets toolset:null tool but NOT toolset:"chess" tool, and client tools stay excluded from Code Mode
      const plainSession = h.create()
      h.model.next(say("plain ok"))
      h.input(plainSession, "check tools")
      await h.turnsEnded(plainSession, 1)
      const plainOffered = h.model.calls[0]!.call.tools.map((t) => t.name)
      expect(plainOffered).toContain("globalutil_ping")
      expect(plainOffered).not.toContain("chess_play")
      expect(plainOffered).not.toContain("execute")

      // Chess session gets both tools AND sees chess_net explicitAsk default in session.title.get
      const chessSession = h.create({ title: "chess" })
      const titleView = h.hub.titleView(chessSession)
      expect(titleView.rules).toContainEqual({
        permission: "chess_net",
        pattern: "*",
        action: "ask",
        granted: false,
      })

      // Calling chess_play with a valid public origin prompts for chess_net (despite default allow)
      h.model.next(
        callTools([{ name: "chess_play", args: { gameId: "g1", origins: ["https://lichess.org"] } }]),
        say("Move played"),
      )
      h.input(chessSession, "Play e4")
      const permReq = await waitFor("chess_net permission request", () =>
        h
          .events(chessSession)
          .find((e) => e.event.type === "PERMISSION_REQUESTED" && e.event.permission === "chess_net"),
      )
      expect(permReq.event).toMatchObject({
        type: "PERMISSION_REQUESTED",
        permission: "chess_net",
        subjects: ["https://lichess.org"],
        patterns: ["https://lichess.org"],
      })
      // TOOL_EXECUTION_STARTED has NOT been emitted before permission approval
      expect(h.events(chessSession).some((e) => e.event.type === "TOOL_EXECUTION_STARTED")).toBe(false)

      // Approve once -> tool starts and dispatches client.tool.invoke
      h.hub.answer(chessSession, (permReq.event as any).requestId, "once", undefined, h.sender)
      const invokeMsg = await waitFor("client.tool.invoke", () =>
        sent.find((m) => m.method === "client.tool.invoke" && m.params.tool === "chess_play"),
      )
      expect(invokeMsg.params).toMatchObject({
        sessionId: chessSession,
        tool: "chess_play",
        arguments: { gameId: "g1", origins: ["https://lichess.org"] },
      })
      h.hub.respondClientTool("conn-g", invokeMsg.params.invocationId, "success", "e2e4 accepted")
      await h.turnsEnded(chessSession, 1)
      const toolResult = h.events(chessSession).find((e) => e.event.type === "TOOL_CALL_RESULT")!
      expect(toolResult.event).toMatchObject({ outcome: "success", content: "e2e4 accepted" })
    } finally {
      await h.cleanup()
    }
  })

  test("R3: session.notify enforces bounds, deduplicates before rate limiting, and wakes an idle session", async () => {
    let clockMs = 10_000
    const h = new AgentHarness({
      now: () => clockMs,
      notifyRateLimits: { minIntervalMs: 1_000, windowMs: 30_000, maxInWindow: 2 },
    })
    try {
      const sid = h.create()

      // Bounds validation
      expectProtocolError(
        () =>
          h.hub.notifySession({
            sessionId: sid,
            notificationId: "n-bad-h",
            heading: "a".repeat(129),
            body: "hello",
          }),
        ErrorCode.invalidInput,
      )
      expectProtocolError(
        () =>
          h.hub.notifySession({
            sessionId: sid,
            notificationId: "n-bad-b",
            heading: "ok",
            body: "x".repeat(16 * 1024 + 1),
          }),
        ErrorCode.invalidInput,
      )
      expectProtocolError(
        () =>
          h.hub.notifySession({
            sessionId: sid,
            notificationId: "n-bad-s",
            heading: "ok",
            body: "hello",
            source: "s".repeat(129),
          }),
        ErrorCode.invalidInput,
      )
      expectProtocolError(
        () =>
          h.hub.notifySession({
            sessionId: sid,
            notificationId: "n-bad-nl",
            heading: "ok",
            body: "hello",
            source: "app\n# Injected",
          }),
        ErrorCode.invalidInput,
      )

      // Rejects session.notify while session history is controlled (e.g. during rewind) without recording dedupe receipt
      ;(h.hub as any).state(sid).controlled = true
      expectProtocolError(
        () =>
          h.hub.notifySession({
            sessionId: sid,
            notificationId: "evt-during-rewind",
            heading: "During rewind",
            body: "should reject",
          }),
        ErrorCode.conflict,
      )
      ;(h.hub as any).state(sid).controlled = false
      expect(h.hub.store.clientPrimitives.notification(sid, "evt-during-rewind")).toBeNull()

      // First notification wakes idle session
      h.model.next(say("Acknowledged notification"))
      const first = h.hub.notifySession({
        sessionId: sid,
        notificationId: "evt-1",
        heading: "Opponent <user> Moved",
        body: "# Move\nWhite played e4",
        source: "chess",
      })
      expect(first.deduplicated).toBe(false)
      await h.turnsEnded(sid, 1)

      const devMsg = h
        .events(sid)
        .filter((e) => e.event.type === "DEVELOPER_MESSAGE")
        .flatMap((e) => (e.event.type === "DEVELOPER_MESSAGE" ? e.event.components : []))
        .find((c) => c.text.includes("White played e4"))!
      expect(devMsg.type).toBe("notification")
      expect(devMsg.text).toContain("&lt;user>")
      expect(devMsg.text).toContain("## Move")

      // Duplicate notificationId at the SAME timestamp succeeds WITHOUT consuming rate-limit slot!
      const dup = h.hub.notifySession({
        sessionId: sid,
        notificationId: "evt-1",
        heading: "Opponent <user> Moved",
        body: "# Move\nWhite played e4",
        source: "chess",
      })
      expect(dup).toEqual({ inputId: first.inputId, notificationId: "evt-1", deduplicated: true })

      // A DIFFERENT notificationId within minIntervalMs is rate-limited
      expectProtocolError(
        () =>
          h.hub.notifySession({
            sessionId: sid,
            notificationId: "evt-2",
            heading: "Too fast",
            body: "burst",
          }),
        ErrorCode.conflict,
      )

      // Advancing past minIntervalMs allows evt-2 (proving duplicate evt-1 did NOT consume the 2nd slot!)
      clockMs += 1_500
      h.model.next(say("Got second"))
      const second = h.hub.notifySession({
        sessionId: sid,
        notificationId: "evt-2",
        heading: "Second event",
        body: "ok",
      })
      expect(second.deduplicated).toBe(false)
      await h.turnsEnded(sid, 2)

      // Third distinct notification within 30s window exceeds maxInWindow=2
      clockMs += 1_500
      expectProtocolError(
        () =>
          h.hub.notifySession({
            sessionId: sid,
            notificationId: "evt-3",
            heading: "Third event",
            body: "over window",
          }),
        ErrorCode.conflict,
      )
    } finally {
      await h.cleanup()
    }
  })

  test("R4: content.store isolates sessions, gives unique storedContentIds on identical bytes, resolves content:// in agent-message with metadata, survives GC and fork", async () => {
    const h = new AgentHarness()
    try {
      const s1 = h.create()
      const s2 = h.create()

      // Rejects non-raster bytes and MIME mismatch and oversized metadata
      expectProtocolError(
        () =>
          h.hub.storeSessionContent({
            sessionId: s1,
            mediaType: "image/png",
            dataBase64: Buffer.from("not a png").toString("base64"),
            name: "fake.png",
          }),
        ErrorCode.invalidInput,
      )
      expectProtocolError(
        () =>
          h.hub.storeSessionContent({
            sessionId: s1,
            mediaType: "image/jpeg",
            dataBase64: ONE_PIXEL_PNG_BASE64,
            name: "mismatch.jpg",
          }),
        ErrorCode.invalidInput,
      )
      expectProtocolError(
        () =>
          h.hub.storeSessionContent({
            sessionId: s1,
            mediaType: "image/png",
            dataBase64: ONE_PIXEL_PNG_BASE64,
            name: "big-meta.png",
            metadata: { blob: "a".repeat(4_200) },
          }),
        ErrorCode.invalidInput,
      )

      // Two stores of identical bytes get distinct storedContentIds and distinct metadata
      const storedA = h.hub.storeSessionContent({
        sessionId: s1,
        mediaType: "image/png",
        dataBase64: ONE_PIXEL_PNG_BASE64,
        name: "board-1.png",
        metadata: { windowTarget: { kind: "builtin", app: "chess", ref: "g1", title: "Game 1", focus: "ply-1" } },
      })
      const storedB = h.hub.storeSessionContent({
        sessionId: s1,
        mediaType: "image/png",
        dataBase64: ONE_PIXEL_PNG_BASE64,
        name: "board-2.png",
        metadata: { windowTarget: { kind: "builtin", app: "chess", ref: "g1", title: "Game 1", focus: "ply-2" } },
      })
      expect(storedA.contentId).toBe(storedB.contentId)
      expect(storedA.storedContentId).not.toBe(storedB.storedContentId)
      expect(storedA.storedContentId).not.toBe(storedA.contentId)

      // Cross-session authorization: s1 can read, s2 cannot
      expect(h.hub.store.conversation.retainedContent(s1, storedA.contentId, storedA.storedContentId)?.available).toBe(true)
      expect(h.hub.store.conversation.retainedContent(s2, storedA.contentId, storedA.storedContentId)).toBeNull()

      // Store a third image in s2 so we can test cross-session content:// isolation in s1's assistant message
      const storedOtherSession = h.hub.storeSessionContent({
        sessionId: s2,
        mediaType: "image/png",
        dataBase64: ONE_PIXEL_PNG_BASE64,
        name: "secret.png",
      })

      // Assistant message referencing s1's content:// resolves with metadata, while s2's content:// is ignored
      h.model.next(
        say(
          `Position A: ![A](content://${storedA.storedContentId})\n` +
            `Position B: ![B](content://${storedB.storedContentId})\n` +
            `Cross-session ignored: ![X](content://${storedOtherSession.storedContentId})`,
        ),
      )
      h.input(s1, "Show boards")
      await h.turnsEnded(s1, 1)

      const entries = h.hub.semantics(s1).entries
      const assistant = entries.find((e) => e.kind === "agent-message")!
      expect(assistant.kind).toBe("agent-message")
      if (assistant.kind === "agent-message") {
        const media = assistant.parts.filter((p) => p.kind === "media")
        expect(media).toHaveLength(2)
        expect(media[0]).toMatchObject({
          kind: "media",
          name: "board-1.png",
          source: `content://${storedA.storedContentId}`,
          referenceId: storedA.storedContentId,
          metadata: { windowTarget: { kind: "builtin", app: "chess", ref: "g1", title: "Game 1", focus: "ply-1" } },
          content: { contentId: storedA.contentId, mediaType: "image/png" },
        })
        expect(media[1]).toMatchObject({
          kind: "media",
          name: "board-2.png",
          source: `content://${storedB.storedContentId}`,
          referenceId: storedB.storedContentId,
          metadata: { windowTarget: { kind: "builtin", app: "chess", ref: "g1", title: "Game 1", focus: "ply-2" } },
        })
      }

      // GC retains blobs while referenced
      h.hub.store.files.deleteUnreferencedContents()
      expect(h.hub.store.conversation.contentBytes(storedA.contentId)).not.toBeNull()

      // Fork copies session_stored_contents so forked session authorizes GET /v1/content/<forked>/<contentId>/<storedContentId>
      const inspected = h.hub.historyInspect(s1, undefined)
      const forked = h.hub.fork(s1, undefined, {
        historyScope: inspected.scope.token,
        operationId: crypto.randomUUID(),
      })
      expect(h.hub.store.conversation.retainedContent(forked.id, storedA.contentId, storedA.storedContentId)?.available).toBe(true)

      // Per-session cap of 256 stored contents is enforced
      const sCap = h.create()
      for (let i = 0; i < 256; i += 1) {
        h.hub.storeSessionContent({
          sessionId: sCap,
          mediaType: "image/png",
          dataBase64: ONE_PIXEL_PNG_BASE64,
          name: `img-${i}.png`,
        })
      }
      expectProtocolError(
        () =>
          h.hub.storeSessionContent({
            sessionId: sCap,
            mediaType: "image/png",
            dataBase64: ONE_PIXEL_PNG_BASE64,
            name: "img-256.png",
          }),
        ErrorCode.conflict,
      )
    } finally {
      await h.cleanup()
    }
  })
})
