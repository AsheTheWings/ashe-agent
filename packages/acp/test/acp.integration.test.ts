import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

const removeTree = (path: string) => {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  if (!stat.isDirectory()) {
    unlinkSync(path)
    return
  }
  chmodSync(path, 0o700)
  for (const entry of readdirSync(path)) removeTree(join(path, entry))
  rmdirSync(path)
}
import {
  PERMISSION_OPTION_IDS,
  PROTOCOL_VERSION,
  RequestError,
  createAcpClient,
  methods,
  ndJsonStream,
  type SessionUpdate,
} from "../src/index.ts"

const cliMain = join(import.meta.dir, "../../cli/src/main.ts")
const harnessMain = join(import.meta.dir, "../../harness/src/main.ts")

const sse = (events: ReadonlyArray<Record<string, unknown>>) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

const completed = (id: string) => ({
  id,
  object: "response",
  status: "completed",
  model: "model",
  output: [],
  usage: { input_tokens: 150, output_tokens: 20, total_tokens: 170 },
})

const callReply = (id: string, name: string, args: string) => [
  { type: "response.created", response: { ...completed(id), status: "in_progress" } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: "" },
  },
  { type: "response.function_call_arguments.delta", item_id: `fc_${id}`, output_index: 0, delta: args },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: args, status: "completed" },
  },
  { type: "response.completed", response: completed(id) },
]

const textReply = (id: string, text: string) => [
  { type: "response.created", response: { ...completed(id), status: "in_progress" } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: `msg_${id}`, role: "assistant", status: "in_progress", content: [] },
  },
  { type: "response.output_text.delta", item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: text },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] },
  },
  { type: "response.completed", response: completed(id) },
]

const spawnAcpStream = (child: ReturnType<typeof Bun.spawn>) => {
  const sink = child.stdin
  if (sink === undefined || typeof sink === "number") {
    throw new Error("expected piped stdin on ACP subprocess")
  }
  const stdout = child.stdout
  if (stdout === undefined || typeof stdout === "number") {
    throw new Error("expected piped stdout on ACP subprocess")
  }
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      sink.write(chunk)
      await sink.flush()
    },
    close() {
      sink.end()
    },
  })
  return ndJsonStream(writable, stdout)
}

describe("aa acp --local subprocess integration", () => {
  const dir = mkdtempSync(join(tmpdir(), "ashe-acp-integration-"))
  const homeDir = join(dir, "home")
  const keyFile = join(dir, "provider.key")
  const outDir = join(dir, "acp-out")

  let apiServer: ReturnType<typeof Bun.serve> | null = null
  const spawnedChildren = new Set<ReturnType<typeof Bun.spawn>>()

  const stopChild = async (child: ReturnType<typeof Bun.spawn>) => {
    try {
      if (child.stdin !== undefined && typeof child.stdin !== "number") child.stdin.end()
    } catch {
      // Ignore already-closed stdin.
    }
    if (child.exitCode === null) {
      child.kill("SIGTERM")
      const exited = await Promise.race([
        child.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
      ])
      if (!exited && child.exitCode === null) {
        child.kill("SIGKILL")
        await child.exited.catch(() => {})
      }
    }
    spawnedChildren.delete(child)
  }

  afterAll(async () => {
    for (const child of [...spawnedChildren]) {
      await stopChild(child)
    }
    apiServer?.stop(true)
    removeTree(dir)
  })

  test("runs multi-turn ACP v1 session over stdio, forwards permissions, reloads history, and exports artifacts", async () => {
    let mainTurnCalls = 0
    apiServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>
        if (!Array.isArray(body.tools) || body.tools.length === 0) {
          return new Response(sse(textReply("title", "ACP Test")), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        mainTurnCalls += 1
        if (mainTurnCalls === 1) {
          return new Response(sse(callReply("c1", "shell_command", JSON.stringify({ cmd: "echo acp-live-ok" }))), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        if (mainTurnCalls === 2) {
          return new Response(sse(textReply("t1", "turn-one-complete")), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        return new Response(sse(textReply(`t${mainTurnCalls}`, `turn-${mainTurnCalls}-complete`)), {
          headers: { "content-type": "text/event-stream" },
        })
      },
    })

    mkdirSync(homeDir, { recursive: true })
    writeFileSync(keyFile, "sk-synthetic-acp-int-key", { mode: 0o600 })
    chmodSync(keyFile, 0o600)
    writeFileSync(
      join(homeDir, "config.json"),
      JSON.stringify(
        {
          providers: {
            test: {
              baseURL: `http://127.0.0.1:${apiServer.port}/v1`,
              apiKeyFile: keyFile,
              models: { model: { limit: { context: 400_000 }, capabilities: { input: ["text"] } } },
            },
          },
          defaultModel: "test/model",
          permission: { shell: "ask" },
        },
        null,
        2,
      ),
    )

    const env: Record<string, string> = {
      PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      HOME: dir,
      TMPDIR: tmpdir(),
      LANG: "C.UTF-8",
      TZ: "UTC",
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
    }

    const child1 = Bun.spawn(
      [process.execPath, cliMain, "--home", homeDir, "acp", "--local", "--out", outDir],
      { env, cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    )
    spawnedChildren.add(child1)
    const stderr1Promise = new Response(child1.stderr).text()

    const updates1: Array<SessionUpdate> = []
    let permissionPrompts = 0
    const permissionToolCallIds: Array<string> = []
    const client1 = createAcpClient({ name: "acp-int-1" })
    client1.onNotification(methods.client.session.update, ({ params }) => {
      updates1.push(params.update)
    })
    client1.onRequest(methods.client.session.requestPermission, ({ params }) => {
      permissionPrompts += 1
      permissionToolCallIds.push(params.toolCall.toolCallId)
      return { outcome: { outcome: "selected", optionId: PERMISSION_OPTION_IDS.once } }
    })

    let sessionId = ""
    try {
      await client1.connectWith(spawnAcpStream(child1), async (ctx) => {
        const init = await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION })
        expect(init.protocolVersion).toBe(1)
        expect(init.agentCapabilities?.loadSession).toBe(true)

        // Unknown sessionId on session/load and session/resume returns ACP -32002 (sessionNotFound)
        for (const req of [
          ctx.request(methods.agent.session.load, { sessionId: "nonexistent-id", cwd: dir, mcpServers: [] }),
          ctx.request(methods.agent.session.resume, { sessionId: "nonexistent-id", cwd: dir, mcpServers: [] }),
        ]) {
          let caught: unknown = null
          try {
            await req
          } catch (error) {
            caught = error
          }
          expect(caught).toBeInstanceOf(RequestError)
          expect((caught as RequestError).code).toBe(-32002)
        }

        const created = await ctx.request(methods.agent.session.new, { cwd: dir, mcpServers: [] })
        sessionId = created.sessionId

        const p1 = await ctx.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "Run shell check" }],
        })
        expect(p1.stopReason).toBe("end_turn")
        expect(permissionPrompts).toBe(1)

        const p2 = await ctx.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "Follow up turn" }],
        })
        expect(p2.stopReason).toBe("end_turn")

        await ctx.request(methods.agent.session.close, { sessionId })
      })
    } finally {
      child1.stdin.end()
    }

    const [code1, stderr1] = await Promise.all([child1.exited, stderr1Promise])
    spawnedChildren.delete(child1)
    expect({ code1, stderr1 }).toMatchObject({ code1: 0 })
    const toolCallUpdate = updates1.find((u) => u.sessionUpdate === "tool_call" && u.name === "shell_command")
    expect(toolCallUpdate).toBeDefined()
    expect(permissionToolCallIds).toEqual([
      toolCallUpdate && toolCallUpdate.sessionUpdate === "tool_call" ? toolCallUpdate.toolCallId : "",
    ])
    expect(updates1.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("turn-one-complete"))).toBe(true)
    expect(updates1.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("turn-3-complete"))).toBe(true)

    for (const file of ["events.jsonl", "observe.json", "timelines.json", "windows.json", "snapshots.json", "usage.json", "meta.json"]) {
      expect(existsSync(join(outDir, file))).toBe(true)
    }
    const meta = JSON.parse(readFileSync(join(outDir, "meta.json"), "utf8")) as { sessionId: string; error: string | null }
    expect(meta.sessionId).toBe(sessionId)
    expect(meta.error).toBeNull()

    // Second subprocess reconnects to the exact same SQLite session via session/load and replays prior turns
    const child2 = Bun.spawn(
      [process.execPath, cliMain, "--home", homeDir, "acp", "--local", "--auto-approve", "always"],
      { env, cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    )
    spawnedChildren.add(child2)
    const stderr2Promise = new Response(child2.stderr).text()
    const replayed: Array<SessionUpdate> = []
    const client2 = createAcpClient({ name: "acp-int-2" })
    client2.onNotification(methods.client.session.update, ({ params }) => {
      replayed.push(params.update)
    })

    try {
      await client2.connectWith(spawnAcpStream(child2), async (ctx) => {
        await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION })
        await ctx.request(methods.agent.session.load, { sessionId, cwd: dir, mcpServers: [] })
        const p3 = await ctx.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "Third turn after reload" }],
        })
        expect(p3.stopReason).toBe("end_turn")
        await ctx.request(methods.agent.session.close, { sessionId })
      })
    } finally {
      child2.stdin.end()
    }

    const [code2, stderr2] = await Promise.all([child2.exited, stderr2Promise])
    spawnedChildren.delete(child2)
    expect({ code2, stderr2 }).toMatchObject({ code2: 0 })
    expect(replayed.some((u) => u.sessionUpdate === "user_message_chunk" && u.content.type === "text" && u.content.text === "Run shell check")).toBe(true)
    expect(replayed.some((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && u.content.text.includes("turn-4-complete"))).toBe(true)

    // Verify ephemeral tokens were revoked after both ACP runs exited
    const tokenList = Bun.spawnSync([process.execPath, harnessMain, "token", "list"], {
      env: { ...env, ASHE_AGENT_HOME: homeDir, ASHE_AGENT_PROFILE: "development" },
      cwd: dir,
    })
    expect(tokenList.exitCode).toBe(0)
    expect(tokenList.stdout.toString().trim()).toBe("")
  }, 60_000)
})
