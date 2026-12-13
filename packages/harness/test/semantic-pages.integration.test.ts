import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { SemanticPage } from "@ashe-agent/protocol"
import { agentRunner } from "../src/agent/runner.ts"
import { builtinTool, EmptyArgs } from "../src/agent/tools.ts"
import { Client, inspectHistory, waitFor } from "./support/cli.ts"
import { callTools, FakeModel, say, testTools } from "./support/agent.ts"
import { models, TestServer } from "./support/server.ts"

const bigTool = builtinTool({
  name: "big",
  permission: null,
  description: "Returns a retained large observation.",
  args: EmptyArgs,
  run: async () => ({ outcome: "success", content: "x".repeat(2_000_000) }),
})

const connect = async (url: string, token: string) => {
  const client = await Client.connect(url)
  const auth = await client.request("auth.authenticate", { token, protocolVersion: 2 })
  if (auth.error !== undefined) throw new Error(auth.error.message)
  return client
}

const createSession = async (client: Client) => {
  const response = await client.request("session.create", {})
  if (response.error !== undefined) throw new Error(response.error.message)
  return response.result.session.id as string
}

describe("bounded semantic reads", () => {
  test("pages bodies and boundaries by revision and exposes provider usage and captures", async () => {
    const model = new FakeModel()
    const server = new TestServer({ shell: "deny" }, {
      models,
      runner: agentRunner({ port: model, models }),
      modelPort: model,
      tools: () => [...testTools(), bigTool],
    })
    const token = server.token("semantic-pages")
    try {
      await server.start()
      const client = await connect(server.url, token)
      const sessionId = await createSession(client)
      const large = "context ".repeat(9_000)
      model.next(
        callTools([{ name: "big", args: {} }]),
        say("complete", { inputTokens: 1_234, reasoningTokens: 42, cachedTokens: 600 }),
      )
      await client.request("session.input", { sessionId, text: large })
      await waitFor("the turn", async () =>
        (await server.hub()).store.eventsAfter(sessionId, 0).some((event) => event.event.type === "RUN_FINISHED")
          ? true
          : undefined,
      )

      const first = await client.request("session.semantics.page", { sessionId, object: "entries", limit: 10 })
      expect(first.error).toBeUndefined()
      expect(Schema.decodeUnknownExit(SemanticPage)(first.result)._tag).toBe("Success")
      const systemEntry = first.result.items[0]
      expect(systemEntry.entry.kind).toBe("system-message")
      expect(systemEntry.entry.position).toBe(1)
      expect(systemEntry.entry.ownership).toEqual({ kind: "local" })
      expect(systemEntry.entry.content.text).toContain("AsheAgent is the harness that runs this session.")
      expect(systemEntry.body).toBeNull()
      const userEntry = first.result.items.find((item: { entry: { kind: string } }) => item.entry.kind === "user-message")
      expect(userEntry.body).toMatchObject({ referenceId: userEntry.entry.id })
      expect(userEntry.entry.parts).toEqual([])
      expect(userEntry.entry.sender).toMatchObject({ kind: "token", name: "semantic-pages" })
      const firstPage = await client.request("session.semantics.page", { sessionId, object: "entries", limit: 2 })
      expect(firstPage.result.nextCursor).toBeString()
      const nextPage = await client.request("session.semantics.page", {
        sessionId,
        object: "entries",
        revision: firstPage.result.revision,
        cursor: firstPage.result.nextCursor,
        limit: 2,
      })
      expect(nextPage.error).toBeUndefined()
      expect(nextPage.result.items[0].entry.position).toBeGreaterThan(firstPage.result.items.at(-1)!.entry.position)

      const body = await client.request("session.semantics.body", {
        sessionId,
        entryId: userEntry.entry.id,
        contentId: userEntry.body.contentId,
      })
      expect(body.error).toBeUndefined()
      expect(body.result.entry.parts[0].text).toBe(large)
      expect(body.result.entry.sender).toMatchObject({ kind: "token", name: "semantic-pages" })

      const tool = first.result.items.find((item: { entry: { kind: string } }) => item.entry.kind === "agent-tool")
      expect(tool.entry.tool.captures.length).toBeGreaterThan(0)
      expect(tool.entry.tool.outcome).toBe("success")
      const capture = tool.entry.tool.captures[0]
      expect(capture.captureLossBytes).toBeGreaterThan(0)
      const chunk = await client.request("content.capture", {
        sessionId,
        entryId: tool.entry.id,
        contentId: capture.contentId,
        offset: 0,
        length: 64,
      })
      expect(chunk.error).toBeUndefined()
      expect(chunk.result.capture).toMatchObject({ contentId: capture.contentId, offset: 0 })
      expect(Buffer.from(chunk.result.capture.data, "base64")).toHaveLength(64)
      expect((await client.request("content.capture", {
        sessionId,
        entryId: "foreign-entry",
        contentId: capture.contentId,
        offset: 0,
        length: 1,
      })).error?.code).toBe(-32004)

      const windowsList = await client.request("session.checkpointWindows.list", { sessionId })
      expect(windowsList.error).toBeUndefined()
      expect(windowsList.result.checkpointWindows).toHaveLength(1)
      expect(windowsList.result.checkpointWindows[0].position).toBe(1)
      expect(windowsList.result.checkpointWindows[0].snapshotCount).toBeGreaterThan(0)

      const snapshots = await client.request("session.checkpointWindows.snapshots", {
        sessionId,
        checkpointWindowPosition: 1,
        limit: 10,
      })
      expect(snapshots.result.items.length).toBeGreaterThan(0)
      const snapshotPage = await client.request("session.checkpointWindows.snapshots", {
        sessionId,
        direction: "forward",
        limit: 1,
      })
      const nextSnapshotPage = await client.request("session.checkpointWindows.snapshots", {
        sessionId,
        direction: "forward",
        cursor: snapshotPage.result.nextCursor,
        limit: 1,
      })
      expect(nextSnapshotPage.result.items[0].id).not.toBe(snapshotPage.result.items[0].id)
      expect(snapshots.result.latestSnapshotId).toBeString()
      const latest = snapshots.result.items.find(
        (item: { id: string }) => item.id === snapshots.result.latestSnapshotId,
      )
      const full = await client.request("session.checkpointWindows.snapshot", {
        sessionId,
        snapshotId: latest.id,
      })
      expect(full.result.snapshot.items.length).toBeGreaterThan(0)
      expect(full.result.snapshot.items[0]).toMatchObject({
        kind: "system-message",
        sourceEntryId: systemEntry.entry.id,
      })
      expect(full.result.snapshot.tools.length).toBeGreaterThan(0)

      const byCall = await client.request("session.checkpointWindows.snapshot", {
        sessionId,
        modelCallId: full.result.snapshot.modelCallId,
      })
      expect(byCall.error).toBeUndefined()
      expect(byCall.result.snapshot.id).toBe(full.result.snapshot.id)

      const timelines = await client.request("session.timelines.get", { sessionId })
      expect(timelines.error).toBeUndefined()
      expect(timelines.result).toMatchObject({
        currentCheckpointWindowPosition: 1,
        secondaryTimelines: [],
        primaryTimeline: [],
        trimmedOpenCount: 0,
      })

      const titleView = await client.request("session.title.get", { sessionId })
      expect(titleView.error).toBeUndefined()
      expect(titleView.result.title).toBe("untitled")
      expect(titleView.result.rules.length).toBeGreaterThan(0)
      expect(titleView.result.grants).toEqual([])
      expect(titleView.result.hasGrants).toBe(false)

      const usage = await client.request("session.modelCalls.usage", {
        sessionId,
        modelCallIds: [full.result.snapshot.modelCallId],
      })
      expect(usage.result.usage).toEqual([
        {
          modelCallId: full.result.snapshot.modelCallId,
          providerUsage: { inputTokens: 1_234, outputTokens: 1, totalTokens: 1_235, reasoningTokens: 42, cachedTokens: 600 },
        },
      ])

      const inspected = await inspectHistory(client, sessionId)
      const forked = await client.request("session.fork", {
        sessionId,
        historyScope: inspected.scope.token,
        operationId: crypto.randomUUID(),
      })
      const branchId = forked.result.session.id
      expect((await client.request("session.modelCalls.usage", {
        sessionId: branchId,
        modelCallIds: snapshots.result.items.map((item: { modelCallId: string }) => item.modelCallId),
      })).result.usage).toEqual(
        (await client.request("session.modelCalls.usage", {
          sessionId,
          modelCallIds: snapshots.result.items.map((item: { modelCallId: string }) => item.modelCallId),
        })).result.usage,
      )
      expect((await client.request("session.semantics.page", {
        sessionId: branchId,
        object: "entries",
        revision: firstPage.result.revision,
        cursor: firstPage.result.nextCursor,
        limit: 2,
      })).error).toBeUndefined()

      await server.restart()
      const afterRestart = await connect(server.url, server.token("after-restart"))
      expect((await afterRestart.request("session.semantics.page", {
        sessionId,
        object: "entries",
        revision: first.result.revision,
        limit: 1,
      })).error).toBeUndefined()
      expect((await afterRestart.request("session.modelCalls.usage", {
        sessionId,
        modelCallIds: [full.result.snapshot.modelCallId],
      })).result.usage).toEqual(usage.result.usage)
      expect((await afterRestart.request("content.capture", {
        sessionId,
        entryId: tool.entry.id,
        contentId: capture.contentId,
        offset: 0,
        length: 16,
      })).error).toBeUndefined()
      expect((await afterRestart.request("content.capture", {
        sessionId: branchId,
        entryId: tool.entry.id,
        contentId: capture.contentId,
        offset: 0,
        length: 16,
      })).error).toBeUndefined()
      const otherSession = await createSession(afterRestart)
      expect((await afterRestart.request("session.semantics.body", {
        sessionId: otherSession,
        entryId: userEntry.entry.id,
        contentId: userEntry.entry.contentId,
      })).error?.code).toBe(-32004)
      expect((await afterRestart.request("content.capture", {
        sessionId,
        entryId: tool.entry.id,
        contentId: "../../ashe-agent.db",
        offset: 0,
        length: 1,
      })).error?.code).toBe(-32004)
      expect((await afterRestart.request("session.checkpointWindows.snapshot", {
        sessionId: otherSession,
        snapshotId: full.result.snapshot.id,
      })).error?.code).toBe(-32004)
      expect((await afterRestart.request("session.checkpointWindows.snapshot", {
        sessionId: otherSession,
        modelCallId: full.result.snapshot.modelCallId,
      })).error?.code).toBe(-32004)
      expect((await afterRestart.request("session.checkpointWindows.snapshot", {
        sessionId,
        modelCallId: "missing-model-call",
      })).error?.code).toBe(-32004)
      const liveDb = new Database(server.databasePath)
      liveDb.run(
        "UPDATE model_calls SET provider_input_tokens = NULL, provider_output_tokens = NULL, provider_total_tokens = NULL, provider_reasoning_tokens = NULL, provider_cached_tokens = NULL WHERE session_id = ? AND model_call_id = ?",
        [sessionId, full.result.snapshot.modelCallId],
      )
      liveDb.close()
      expect((await afterRestart.request("session.modelCalls.usage", {
        sessionId,
        modelCallIds: [full.result.snapshot.modelCallId],
      })).result.usage).toEqual([
        {
          modelCallId: full.result.snapshot.modelCallId,
          providerUsage: { inputTokens: null, outputTokens: null, totalTokens: null, reasoningTokens: null, cachedTokens: null },
        },
      ])
      rmSync(join(server.sessionsDir, branchId, "references", capture.name))
      expect((await afterRestart.request("content.capture", {
        sessionId: branchId,
        entryId: tool.entry.id,
        contentId: capture.contentId,
        offset: 0,
        length: 1,
      })).error?.code).toBe(-32004)

      model.next(say("next"))
      await afterRestart.request("session.input", { sessionId, text: "advance" })
      await waitFor("the next turn", async () =>
        (await server.hub()).store.eventsAfter(sessionId, 0).filter((event) => event.event.type === "RUN_FINISHED").length >= 2
          ? true
          : undefined,
      )
      const survivingCalls = snapshots.result.items.map((item: { modelCallId: string }) => item.modelCallId)
      const usageBeforeRewind = (await afterRestart.request("session.modelCalls.usage", {
        sessionId,
        modelCallIds: survivingCalls,
      })).result.usage
      const started = (await server.hub()).store.eventsAfter(sessionId, 0)
        .filter((event) => event.event.type === "RUN_STARTED")
      const secondRun = started[1]!.event.type === "RUN_STARTED" ? started[1]!.event.runId : ""
      const secondScope = await inspectHistory(afterRestart, sessionId, secondRun)
      await afterRestart.request("session.rewind", {
        sessionId,
        runId: secondRun,
        historyScope: secondScope.scope.token,
        operationId: crypto.randomUUID(),
      })
      expect((await afterRestart.request("session.modelCalls.usage", {
        sessionId,
        modelCallIds: survivingCalls,
      })).result.usage).toEqual(usageBeforeRewind)

      const firstRun = started[0]!.event.type === "RUN_STARTED" ? started[0]!.event.runId : ""
      const firstScope = await inspectHistory(afterRestart, sessionId, firstRun)
      await afterRestart.request("session.rewind", {
        sessionId,
        runId: firstRun,
        historyScope: firstScope.scope.token,
        operationId: crypto.randomUUID(),
      })
      expect((await afterRestart.request("content.capture", {
        sessionId,
        entryId: tool.entry.id,
        contentId: capture.contentId,
        offset: 0,
        length: 1,
      })).error?.code).toBe(-32004)
      expect((await afterRestart.request("session.semantics.body", {
        sessionId,
        entryId: userEntry.entry.id,
        contentId: userEntry.entry.contentId,
      })).error?.code).toBe(-32004)
      expect((await afterRestart.request("session.semantics.page", {
        sessionId,
        object: "entries",
        revision: firstPage.result.revision,
        cursor: firstPage.result.nextCursor,
        limit: 2,
      })).error?.code).toBe(-32005)

      const revokedToken = server.token("revoked-usage")
      const revoked = await connect(server.url, revokedToken)
      const revokedDb = new Database(server.databasePath)
      revokedDb.run("UPDATE api_tokens SET revoked_at = 1 WHERE name = 'revoked-usage'")
      revokedDb.close()
      expect((await revoked.request("session.modelCalls.usage", {
        sessionId,
        modelCallIds: survivingCalls,
      })).error?.code).toBe(-32001)
      await revoked.waitClosed()
      const stale = await afterRestart.request("session.semantics.page", {
        sessionId,
        object: "entries",
        revision: first.result.revision,
        limit: 1,
      })
      expect(stale.error?.code).toBe(-32005)
    } finally {
      await server.cleanup()
    }
  }, 30_000)

  test("exposes peer-session sender identity on user semantic entries", async () => {
    const model = new FakeModel()
    const server = new TestServer({ shell: "deny" }, {
      models,
      runner: agentRunner({ port: model, models }),
      modelPort: model,
      tools: () => testTools(),
    })
    const token = server.token("semantic-peer")
    try {
      await server.start()
      const client = await connect(server.url, token)
      const sourceSessionId = await createSession(client)
      const targetSessionId = await createSession(client)
      model.next(
        callTools([{ name: "session_message", args: { sessionId: targetSessionId, text: "hello peer" } }]),
        say("messaged peer"),
      )
      model.next(say("received peer"))
      await client.request("session.input", { sessionId: sourceSessionId, text: "notify peer" })
      await waitFor("both sessions finish", async () => {
        const hub = await server.hub()
        const sourceDone = hub.store.eventsAfter(sourceSessionId, 0).some((event) => event.event.type === "RUN_FINISHED")
        const targetDone = hub.store.eventsAfter(targetSessionId, 0).some((event) => event.event.type === "RUN_FINISHED")
        return sourceDone && targetDone ? true : undefined
      })
      const targetPage = await client.request("session.semantics.page", { sessionId: targetSessionId, object: "entries", limit: 10 })
      expect(targetPage.error).toBeUndefined()
      expect(Schema.decodeUnknownExit(SemanticPage)(targetPage.result)._tag).toBe("Success")
      const peerUserEntry = targetPage.result.items.find((item: { entry: { kind: string } }) => item.entry.kind === "user-message")
      expect(peerUserEntry.entry.sender).toEqual({
        kind: "session",
        sessionId: sourceSessionId,
        title: "untitled",
        model: { id: models[0]!.id, temperature: null, reasoningEffort: "low" },
      })
    } finally {
      await server.cleanup()
    }
  }, 30_000)

  test("pages backward from the tail for entries, turns, and contexts and supports inline compact and tail subscribe replay", async () => {
    const model = new FakeModel()
    const server = new TestServer({ shell: "deny" }, {
      models,
      runner: agentRunner({ port: model, models }),
      modelPort: model,
      tools: () => testTools(),
    })
    const token = server.token("semantic-backward-tail")
    try {
      await server.start()
      const client = await connect(server.url, token)
      const sessionId = await createSession(client)

      model.next(say("first answer"))
      await client.request("session.input", { sessionId, text: "first prompt" })
      await waitFor("first turn", async () =>
        (await server.hub()).store.eventsAfter(sessionId, 0).filter((e) => e.event.type === "RUN_FINISHED").length === 1
          ? true
          : undefined,
      )

      model.next(say("second answer"))
      await client.request("session.input", { sessionId, text: "second prompt" })
      await waitFor("second turn", async () =>
        (await server.hub()).store.eventsAfter(sessionId, 0).filter((e) => e.event.type === "RUN_FINISHED").length === 2
          ? true
          : undefined,
      )

      // Forward full entries list vs backward 2-by-2 traversal must produce identical ascending order.
      const allForward = await client.request("session.semantics.page", { sessionId, object: "entries", limit: 50 })
      expect(allForward.error).toBeUndefined()
      const forwardIds = allForward.result.items.map((item: { entry: { id: string } }) => item.entry.id)

      const collectedBack: Array<string> = []
      let cursor: string | undefined
      let revision: string | undefined
      for (let guard = 0; guard < 20; guard++) {
        const page = await client.request("session.semantics.page", {
          sessionId,
          object: "entries",
          direction: "backward",
          limit: 2,
          ...(revision === undefined ? {} : { revision }),
          ...(cursor === undefined ? {} : { cursor }),
        })
        expect(page.error).toBeUndefined()
        expect(Schema.decodeUnknownExit(SemanticPage)(page.result)._tag).toBe("Success")
        revision = page.result.revision
        const ids = page.result.items.map((item: { entry: { id: string } }) => item.entry.id)
        collectedBack.unshift(...ids)
        if (page.result.nextCursor === null) break
        cursor = page.result.nextCursor
      }
      expect(collectedBack).toEqual(forwardIds)

      // Backward paging for turns and contexts returns newest items in ascending order.
      const tailTurn = await client.request("session.semantics.page", {
        sessionId,
        object: "turns",
        direction: "backward",
        limit: 1,
      })
      expect(tailTurn.error).toBeUndefined()
      expect(tailTurn.result.items).toHaveLength(1)
      expect(tailTurn.result.items[0].position).toBe(2)
      expect(tailTurn.result.nextCursor).toBe("turns:2")

      const tailSnapshot = await client.request("session.checkpointWindows.snapshots", {
        sessionId,
        direction: "backward",
        limit: 1,
      })
      expect(tailSnapshot.error).toBeUndefined()
      expect(tailSnapshot.result.items).toHaveLength(1)
      expect(tailSnapshot.result.nextCursor).toBe("snapshots:1")

      // Inline compact replay returns compacted events directly; tail replay on finished idle session returns 0 events.
      const compactSub = await client.request("session.subscribe", { sessionId, replay: "compact" })
      expect(compactSub.error).toBeUndefined()
      expect(Array.isArray(compactSub.result.events)).toBe(true)
      expect(compactSub.result.events.length).toBeGreaterThan(0)
      expect(compactSub.result.events.at(-1).seq).toBe(compactSub.result.session.lastSeq)

      const tailSub = await client.request("session.subscribe", { sessionId, replay: "tail" })
      expect(tailSub.error).toBeUndefined()
      expect(tailSub.result.events).toEqual([])
      expect(tailSub.result.session.lastSeq).toBe(compactSub.result.session.lastSeq)
    } finally {
      await server.cleanup()
    }
  }, 30_000)
})
