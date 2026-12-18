import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { Schema } from "effect"
import { PROTOCOL_VERSION } from "@ashe-agent/protocol"
import { ModelCallError } from "../src/agent/model.ts"
import { IntegrityFailure } from "../src/agent/failure.ts"
import { builtinTool, EmptyArgs, toolPolicy, type Tool } from "../src/agent/tools.ts"
import { TitleRegistry } from "../src/titles/registry.ts"
import { fileSetup, InstructionsUnreadable } from "../src/titles/setup.ts"
import type { UserInstructions } from "../src/sessions/hub.ts"
import { noTitles } from "../src/sessions/setup.ts"
import { mcpLogEvents } from "../src/telemetry/mcp-events.ts"
import { builtinTools } from "../src/tools/builtin.ts"
import { fileTools } from "../src/tools/file/index.ts"
import { executeTool } from "../src/tools/codemode/execute.ts"
import { McpRegistry } from "../src/tools/mcp/servers.ts"
import { ShellProcesses } from "../src/tools/shell/index.ts"
import { AgentHarness, callTools, failWith, hold, ManualClock, say, testTools, toolResults, type Reply } from "./support/agent.ts"
import { Client, waitFor } from "./support/cli.ts"
import { contextHarness, publishTimelines, windowModel } from "./support/context.ts"
import { TestServer } from "./support/server.ts"
import { exportedText, memoryTelemetry, offCatalog } from "./support/telemetry.ts"

const telemetry = memoryTelemetry()
afterAll(() => telemetry.stop())

/** Synthetic content that no signal may carry. */
const marker = {
  prompt: "PROMPT-MARKER-7f3a",
  output: "OUTPUT-MARKER-7f3a",
  command: "COMMAND-MARKER-7f3a",
  commandOutput: "COMMAND-OUTPUT-MARKER-7f3a",
  file: "FILE-MARKER-7f3a",
  query: "QUERY-MARKER-7f3a",
  url: "URL-MARKER-7f3a",
  program: "PROGRAM-MARKER-7f3a",
  password: "PASSWORD-MARKER-7f3a",
  exaKey: "EXA-KEY-MARKER-7f3a",
  input: "INPUT-MARKER-7f3a",
} as const

const json = (body: unknown) => () => Response.json(body)

/** The test tools in namespace `srv`, each call authorized under `srv_<name>`, as an MCP server's are. */
const inventory: ReadonlyArray<Tool> = testTools().map((tool) => ({
  ...tool,
  namespace: "srv",
  spec: { ...tool.spec, name: `srv_${tool.name}` },
  run: async (args, run) => {
    await run.authorize({ permission: `srv_${tool.name}`, subjects: ["*"], patterns: ["*"] })
    return tool.run(args, run)
  },
}))

const runTurnWithTools = async () => {
  const replies: Array<() => Response> = [
    json({ results: [{ title: "T", url: "https://example.test/a", text: `found ${marker.query}` }] }),
    json({ results: [{ title: "P", url: `https://example.test/${marker.url}`, text: "page" }], statuses: [{ id: `https://example.test/${marker.url}`, status: "success" }] }),
  ]
  const exa = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (replies.shift() ?? (() => new Response("none", { status: 500 })))() })
  const processes = new ShellProcesses({ shell: "/bin/sh", envFile: null, env: { PATH: process.env.PATH }, maxProcesses: 2 })
  const builtin = builtinTools(
    { shellYieldMs: 10_000, shellMaxOutputTokens: 10_000, exaBaseUrl: `http://127.0.0.1:${exa.port}`, exaApiKey: Redacted.make(marker.exaKey), skillRoots: [] },
    processes,
  )
  const h = new AgentHarness({ tools: [...builtin, executeTool(() => inventory, {})] })
  try {
    const id = h.create()
    writeFileSync(join(h.sessionDir(id), "notes.md"), `${marker.file}\n`)
    h.model.next(
      callTools([
        { name: "shell_command", args: { cmd: `echo ${marker.commandOutput} # ${marker.command}` } },
        { name: "file_read", args: { path: "notes.md" } },
        { name: "web_search", args: { query: marker.query } },
        { name: "web_fetch", args: { urls: [`https://example.test/${marker.url}`] } },
        { name: "execute", args: { code: `return await tools.srv.echo({ text: "${marker.program}" })` } },
      ]),
      say(marker.output),
    )
    h.input(id, marker.prompt)
    await h.turnsEnded(id, 1)
    const results = toolResults(h.events(id))
    // Each call ran, so its content passed through the instrumented paths.
    expect(results.map((result) => result.outcome)).toEqual(["success", "success", "success", "success", "success"])
    expect(JSON.stringify(results)).toContain(marker.commandOutput)
    expect(JSON.stringify(results)).toContain(marker.file)
  } finally {
    await h.cleanup()
    processes.stopAll()
    exa.stop(true)
  }
}

const runProtocolRequests = async () => {
  const server = new TestServer({})
  const token = server.token("telemetry")
  await server.start()
  try {
    const wrong = await Client.connect(server.url)
    expect((await wrong.request("auth.authenticate", { token: marker.password, protocolVersion: PROTOCOL_VERSION })).error).toBeDefined()
    const owner = await Client.connect(server.url)
    expect((await owner.request("auth.authenticate", { token, protocolVersion: PROTOCOL_VERSION })).error).toBeUndefined()
    const tokenClient = await Client.connect(server.url)
    expect((await tokenClient.request("auth.authenticate", { token, protocolVersion: PROTOCOL_VERSION })).error).toBeUndefined()
    const created = await tokenClient.request("session.create", {})
    const sessionId = created.result.session.id as string
    expect((await tokenClient.request("session.input", { sessionId, text: marker.input })).error).toBeUndefined()
    server.script.release(marker.input)
    expect((await tokenClient.request("session.input", { sessionId: `missing-${marker.input}`, text: marker.input })).error).toBeDefined()
    expect((await tokenClient.request(`no.such.${marker.input}`)).error).toBeDefined()
    owner.close()
    tokenClient.close()
  } finally {
    await server.cleanup()
  }
  return token
}

const runFailingMcpServer = async () => {
  const mcp = new McpRegistry({ broken: { type: "stdio", command: `/nonexistent/${marker.command}` } }, { env: {}, version: "test", events: mcpLogEvents })
  await mcp.start()
  await mcp.stop()
}

/** How many model calls the duration metric has recorded so far. */
const modelCallsTimed = async () =>
  (await telemetry.metrics()).scopeMetrics
    .flatMap((scope) => scope.metrics)
    .filter((metric) => metric.descriptor.name === "ashe_agent.model_call.duration")
    .flatMap((metric) => metric.dataPoints as Array<{ value: { count: number } }>)
    .reduce((total, point) => total + point.value.count, 0)

describe("telemetry", () => {
  test("a tool deadline reaches its tool span without exporting the call's arguments or output", async () => {
    const before = new Set(telemetry.spans())
    const clock = new ManualClock()
    const slow = builtinTool({
      name: "slow",
      permission: null,
      description: "Waits for the test clock.",
      args: Schema.Struct({ secret: Schema.String }),
      run: async (_args, run) => {
        run.started()
        await new Promise<void>((resolve) => setTimeout(resolve, 30_000))
        return { outcome: "success", content: "unexpected" }
      },
    })
    const h = new AgentHarness({ tools: [slow], toolPolicy: toolPolicy(1_000, { slow: 100 }, clock) })
    try {
      const id = h.create()
      h.model.next(callTools([{ name: "slow", args: { secret: marker.command } }]), say("continued"))
      h.input(id, marker.prompt)
      await waitFor("the started call", () =>
        h.types(id).includes("TOOL_EXECUTION_STARTED") ? true : undefined,
      )
      await clock.advance(100)
      await h.turnsEnded(id, 1)
    } finally {
      await h.cleanup()
    }
    const spans = telemetry.spans().filter((span) => !before.has(span))
    const call = spans.find(
      (span) => span.name === "ashe_agent.tool_call" && span.attributes["ashe_agent.tool"] === "slow",
    )
    expect(call).toMatchObject({
      attributes: { "ashe_agent.tool.outcome": "failed", "ashe_agent.tool.timed_out": true },
    })
    expect(spans.some((span) => span.name === "ashe_agent.turn_admission")).toBe(true)
    expect(await offCatalog(telemetry)).toEqual([])
    const exported = await exportedText(telemetry)
    for (const value of [marker.command, marker.prompt]) expect(exported).not.toContain(value)
  })

  test("a canceled pending action and an owned integrity failure reach their operation spans", async () => {
    const before = new Set(telemetry.spans())
    const canceled = new AgentHarness({ clientActions: false, permission: { edit: "ask" } })
    try {
      const id = canceled.create()
      canceled.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("continued"))
      canceled.input(id, marker.prompt)
      const pending = await waitFor("the pending permission action", () => canceled.hub.observe(id).pendingActions[0], 10_000)
      canceled.hub.actions.cancel(pending.actionId, "canceled")
      await canceled.turnsEnded(id, 1)
    } finally {
      await canceled.cleanup()
    }
    const brittle = builtinTool({
      name: "brittle",
      permission: null,
      description: "Fails session integrity.",
      args: EmptyArgs,
      run: async () => {
        throw new IntegrityFailure("injected state failure")
      },
    })
    const failing = new AgentHarness({ tools: [brittle] })
    try {
      const id = failing.create()
      failing.model.next(callTools([{ name: "brittle", args: {} }]))
      failing.input(id, marker.prompt)
      await failing.turnsEnded(id, 1)
    } finally {
      await failing.cleanup()
    }
    const spans = telemetry.spans().filter((span) => !before.has(span))
    expect(
      spans.find((span) => span.name === "ashe_agent.tool_call" && span.attributes["ashe_agent.tool"] === "touch")?.attributes[
        "ashe_agent.tool.outcome"
      ],
    ).toBe("failed")
    expect(spans.find((span) => span.name === "ashe_agent.action")?.attributes["ashe_agent.action.outcome"]).toBe("canceled")
    expect(spans.some((span) => span.name === "ashe_agent.turn" && span.status.code === 2)).toBe(true)
    expect(await offCatalog(telemetry)).toEqual([])
    const exported = await exportedText(telemetry)
    expect(exported).not.toContain(marker.prompt)
  })

  test("a question settlement failure reaches its question, action, and turn spans", async () => {
    const before = new Set(telemetry.spans())
    const h = new AgentHarness()
    try {
      const id = h.create()
      h.model.next(
        callTools([
          {
            name: "context_ask_question",
            args: {
              questions: [
                {
                  id: "q",
                  header: "Pick",
                  question: marker.prompt,
                  options: [
                    { label: "A", description: "First" },
                    { label: "B", description: "Second" },
                  ],
                },
              ],
            },
          },
        ]),
        say("must not run"),
      )
      h.input(id, marker.prompt)
      const asked = await waitFor("the question", () => h.events(id).find(({ event }) => event.type === "QUESTIONS_ASKED"), 10_000)
      const append = h.hub.store.appendEvent.bind(h.hub.store)
      h.hub.store.appendEvent = (sessionId, body, timestamp) => {
        if (body.type === "ACTION_SETTLED") throw new Error("injected question settlement failure")
        return append(sessionId, body, timestamp)
      }
      expect(() => h.replyQuestionByMessage(id, (asked.event as any).questionSetId)).toThrow("injected question settlement failure")
      await h.turnsEnded(id, 1)
    } finally {
      await h.cleanup()
    }
    const spans = telemetry.spans().filter((span) => !before.has(span))
    expect(spans.find((span) => span.name === "ashe_agent.question_wait")).toMatchObject({
      attributes: { "ashe_agent.question.outcome": "canceled", "error.type": "internal" },
      status: { code: 2 },
    })
    expect(spans.find((span) => span.name === "ashe_agent.action")).toMatchObject({
      attributes: { "ashe_agent.action.outcome": "failed", "error.type": "internal" },
      status: { code: 2 },
    })
    expect(spans.some((span) => span.name === "ashe_agent.turn" && span.status.code === 2)).toBe(true)
    expect(await offCatalog(telemetry)).toEqual([])
    expect(await exportedText(telemetry)).not.toContain(marker.prompt)
  })

  test("a question assignment failure reaches its question, action, and turn spans", async () => {
    const before = new Set(telemetry.spans())
    const h = new AgentHarness()
    try {
      const id = h.create()
      h.model.next(
        callTools([
          {
            name: "context_ask_question",
            args: {
              questions: [
                {
                  id: "q",
                  header: "Pick",
                  question: marker.prompt,
                  options: [
                    { label: "A", description: "First" },
                    { label: "B", description: "Second" },
                  ],
                },
              ],
            },
          },
        ]),
        say("must not run"),
      )
      const append = h.hub.store.appendEvent.bind(h.hub.store)
      h.hub.store.appendEvent = (sessionId, body, timestamp) => {
        if (body.type === "ACTION_ASSIGNED") throw new Error("injected question assignment failure")
        return append(sessionId, body, timestamp)
      }
      h.input(id, marker.prompt)
      await h.turnsEnded(id, 1)
    } finally {
      await h.cleanup()
    }
    const spans = telemetry.spans().filter((span) => !before.has(span))
    expect(spans.find((span) => span.name === "ashe_agent.question_wait")).toMatchObject({
      attributes: { "ashe_agent.question.outcome": "canceled", "error.type": "internal" },
      status: { code: 2 },
    })
    expect(spans.find((span) => span.name === "ashe_agent.action")).toMatchObject({
      attributes: { "ashe_agent.action.outcome": "failed", "error.type": "internal" },
      status: { code: 2 },
    })
    expect(spans.some((span) => span.name === "ashe_agent.turn" && span.status.code === 2)).toBe(true)
    expect(await offCatalog(telemetry)).toEqual([])
    expect(await exportedText(telemetry)).not.toContain(marker.prompt)
  })

  test("requests, turns, model calls, and tool calls are traced and timed, and no signal carries content or credentials", async () => {
    const before = new Set(telemetry.spans())
    const token = await runProtocolRequests()
    await runTurnWithTools()
    await runFailingMcpServer()

    const spans = telemetry.spans().filter((span) => !before.has(span))
    const methods = spans.filter((span) => span.name === "ashe_agent.request").map((span) => span.attributes["rpc.method"])
    expect(methods).toEqual(expect.arrayContaining(["auth.authenticate", "session.create", "session.input", "unknown"]))
    expect(spans.some((span) => span.attributes["rpc.method"] === "auth.authenticate" && span.attributes["error.type"] === "authentication_failed")).toBe(true)
    const missing = spans.find((span) => span.name === "ashe_agent.request" && span.attributes["error.type"] === "not_found")
    expect(missing).toBeDefined()

    const turn = spans.find((span) => span.name === "ashe_agent.turn" && span.attributes["ashe_agent.model"] === "test/alpha")!
    expect(turn.attributes["ashe_agent.turn.status"]).toBe("finished")
    const modelCalls = spans.filter((span) => span.name === "ashe_agent.model_call" && span.spanContext().traceId === turn.spanContext().traceId)
    expect(modelCalls).toHaveLength(2)
    for (const call of modelCalls) expect(call.parentSpanContext?.spanId).toBe(turn.spanContext().spanId)

    const toolCalls = spans.filter(
      (span) => span.name === "ashe_agent.tool_call" && span.spanContext().traceId === turn.spanContext().traceId,
    )
    const direct = toolCalls.filter((span) => span.attributes["ashe_agent.tool.in_program"] === false)
    expect(direct.map((span) => span.attributes["ashe_agent.tool"]).sort()).toEqual(["execute", "file_read", "shell_command", "web_fetch", "web_search"])
    for (const span of direct) {
      expect(span.parentSpanContext?.spanId).toBe(turn.spanContext().spanId)
      expect(span.attributes["ashe_agent.tool.outcome"]).toBe("success")
    }
    const execute = direct.find((span) => span.attributes["ashe_agent.tool"] === "execute")!
    const inProgram = toolCalls.filter((span) => span.attributes["ashe_agent.tool.in_program"] === true)
    expect(inProgram.map((span) => [span.attributes["ashe_agent.tool"], span.parentSpanContext?.spanId])).toEqual([["srv_echo", execute.spanContext().spanId]])

    const metrics = (await telemetry.metrics()).scopeMetrics.flatMap((scope) => scope.metrics.map((metric) => metric.descriptor.name))
    expect(metrics).toEqual(expect.arrayContaining(["ashe_agent.turn.duration", "ashe_agent.model_call.duration", "ashe_agent.tool_call.duration"]))

    expect(telemetry.logs().map((record) => [record.eventName, record.attributes])).toEqual([
      ["ashe_agent.mcp.unavailable", { "ashe_agent.mcp.server": "broken", "error.type": "mcp_connect_failed" }],
    ])

    expect(await offCatalog(telemetry)).toEqual([])
    const exported = await exportedText(telemetry)
    for (const value of [...Object.values(marker), token]) expect(exported).not.toContain(value)
  }, 60_000)

  test("an MCP name collision's log record names both servers, both tools, and the shared name", async () => {
    const before = telemetry.logs().length
    mcpLogEvents.collision!({
      name: "x_a_b",
      tools: [
        { server: "x", tool: "a.b" },
        { server: "y", tool: "a_b" },
      ],
    })
    expect(telemetry.logs().slice(before).map((record) => [record.eventName, record.attributes])).toEqual([
      [
        "ashe_agent.mcp.collision",
        { "ashe_agent.tool": "x_a_b", "ashe_agent.mcp.collision.servers": ["x", "y"], "ashe_agent.mcp.collision.tools": ["a.b", "a_b"] },
      ],
    ])
    expect(await offCatalog(telemetry)).toEqual([])
  })

  test("context work is traced and measured, and no signal carries entries, files, prompts, questions, or answers", async () => {
    const marker = {
      entry: "ENTRY-MARKER-9c1e",
      memory: "MEMORY-MARKER-9c1e",
      research: "RESEARCH-MARKER-9c1e",
      compaction: "COMPACTION-INPUT-MARKER-9c1e",
      handoff: "HANDOFF-MARKER-9c1e",
      title: "TITLE-MARKER-9c1e",
      instructions: "INSTRUCTIONS-MARKER-9c1e",
      question: "QUESTION-MARKER-9c1e",
      note: "NOTE-MARKER-9c1e",
      feedback: "FEEDBACK-MARKER-9c1e",
    } as const
    const before = new Set(telemetry.spans())
    const mid = windowModel("test/mid", 120_000)
    const config = mkdtempSync(join(tmpdir(), "ashe-agent-telemetry-"))
    mkdirSync(join(config, "titles"))
    writeFileSync(join(config, "titles", "helper.md"), `---\ndescription: Helps ${marker.title}\n---\n${marker.instructions}\n`)
    const { h, aux } = contextHarness({
      models: [mid],
      setup: fileSetup({ titles: new TitleRegistry({ helper: { preferredSettings: { model: { id: mid.id } } } }, null, join(config, "titles")), instructionsFile: join(config, "AGENTS.md"), skillRoots: [] }),
    })
    const blob = (tokens: number) => callTools([{ name: "blob", args: { tokens } }])
    const option = (label: string) => ({ label, description: `${label} described` })
    const ask = (extra: Record<string, unknown> = {}) =>
      callTools([{ name: "context_ask_question", args: { questions: [{ id: "q", header: "Pick", question: marker.question, options: [option("A"), option("B")] }], ...extra } }])
    const asked = (id: string, count: number) =>
      waitFor(`${count} QUESTIONS_ASKED`, () => h.events(id).flatMap(({ event }) => (event.type === "QUESTIONS_ASKED" ? [event] : []))[count - 1], 10_000)
    const ended = (id: string, type: string, count = 1) =>
      waitFor(`${count} ${type}`, () => (h.types(id).filter((candidate) => candidate === type).length >= count ? true : undefined), 10_000)
    const doing =
      (act: () => void, then: Reply): Reply =>
      (call, signal) => {
        act()
        return then(call, signal)
      }
    try {
      // A session with questions, an entry, timelines, research, a compaction call, and a ContextManagement workflow whose second validation passes.
      const id = h.create({ title: "helper" })
      publishTimelines(h, id, { "notes.md": `---\ndescription: Notes ${marker.memory}\n---\n` })
      const research = join(h.sessionDir(id), "research", "topic.md")
      writeFileSync(research, `# Topic\n\n${marker.research}\n`)
      h.model.next(
        callTools([{ name: "context_append", args: { entries: [{ kind: "open", Text: marker.entry }] } }]),
        ask(),
        ask({ feedback: marker.feedback }),
        blob(72_000),
        say("first done"),
      )
      h.input(id, marker.compaction)
      const first = await asked(id, 1)
      h.answerQuestion(id, first.questionSetId, [{ id: "q", selection: "A", note: marker.note }])
      const second = await asked(id, 2)
      h.answerQuestion(id, second.questionSetId, [{ id: "q" }])
      await h.turnsEnded(id, 1)
      await ended(id, "TIMELINE_ENTRY", 2)
      const fix = () => writeFileSync(research, `---\ndescription: Topic\n---\n${marker.research}\n`)
      h.model.next(blob(7_000), say("in order"), doing(fix, say("fixed")), say("continuing"))
      h.input(id, "second")
      await h.turnsEnded(id, 3)
      expect(h.types(id).filter((type) => type === "VALIDATION_FAILED")).toHaveLength(1)
      expect(h.types(id).filter((type) => type === "CHECKPOINT_WINDOW_SEEDED")).toHaveLength(2)

      // A session that reaches the context limit three times and hands off, then a rewind that restores its files.
      const limited = h.create({ title: "helper" })
      const overflow = () => failWith(new ModelCallError("context_length_exceeded", true))
      h.model.next(blob(50_000), blob(70_000), overflow(), overflow(), overflow(), say("continued"))
      h.input(limited, `go ${marker.handoff}`)
      await h.turnsEnded(limited, 2)
      expect(aux.calls("handoff")).toHaveLength(1)
      const [rewound] = h.events(limited).flatMap(({ event }) => (event.type === "TURN_STARTED" ? [event.runId] : []))
      h.model.next(say("again"))
      h.hub.rewind(limited, rewound!, "again", h.sender)
      await h.turnsEnded(limited, 1)
    } finally {
      await h.cleanup()
      rmSync(config, { recursive: true, force: true })
    }

    const spans = telemetry.spans().filter((span) => !before.has(span))
    const names = new Set(spans.map((span) => span.name))
    for (const name of [
      "ashe_agent.workflow",
      "ashe_agent.clearing",
      "ashe_agent.compaction_call",
      "ashe_agent.research_call",
      "ashe_agent.handoff_call",
      "ashe_agent.question_wait",
      "ashe_agent.checkpoint_window_construction",
      "ashe_agent.reconciliation",
      "ashe_agent.turn_admission",
      "ashe_agent.action",
      "ashe_agent.validation",
      "ashe_agent.timelines_check",
      "ashe_agent.timelines_publish",
      "ashe_agent.snapshot",
      "ashe_agent.restore",
    ]) {
      expect(names).toContain(name)
    }
    const turns = new Set(spans.filter((span) => span.name === "ashe_agent.turn").map((span) => span.spanContext().spanId))
    for (const span of spans.filter((candidate) => candidate.name === "ashe_agent.workflow")) expect(turns).toContain(span.parentSpanContext!.spanId)
    expect(spans.filter((span) => span.name === "ashe_agent.clearing").map((span) => span.attributes["ashe_agent.clearing.attempt"])).toEqual([1, 2, 3])
    expect(spans.filter((span) => span.name === "ashe_agent.validation").map((span) => span.attributes["ashe_agent.validation.result"])).toEqual(
      expect.arrayContaining(["failed", "passed"]),
    )
    expect(spans.filter((span) => span.name === "ashe_agent.question_wait").map((span) => span.attributes["ashe_agent.question.outcome"])).toEqual([
      "answered",
      "answered",
    ])
    expect(
      spans
        .filter((span) => span.name === "ashe_agent.action")
        .map((span) => [span.attributes["ashe_agent.action.name"], span.attributes["ashe_agent.action.outcome"]]),
    ).toEqual([
      ["questions.answer", "completed"],
      ["questions.answer", "completed"],
    ])
    const metrics = (await telemetry.metrics()).scopeMetrics.flatMap((scope) => scope.metrics.map((metric) => metric.descriptor.name))
    expect(metrics).toEqual(
      expect.arrayContaining([
        "ashe_agent.clearing.freed",
        "ashe_agent.checkpoint_window.size",
        "ashe_agent.validation.failures",
        "ashe_agent.action.duration",
      ]),
    )

    expect(await offCatalog(telemetry)).toEqual([])
    const exported = await exportedText(telemetry)
    for (const value of Object.values(marker)) expect(exported).not.toContain(value)
  }, 60_000)

  test("a research call with no text is marked failed, and a ContextManagement workflow a restart interrupts still exports its span", async () => {
    const before = new Set(telemetry.spans())
    const fresh = () => telemetry.spans().filter((span) => !before.has(span))
    const mid = windowModel("test/mid", 120_000)
    const { h, aux } = contextHarness({ models: [mid] })
    try {
      const id = h.create({ model: mid.id })
      writeFileSync(join(h.sessionDir(id), "research", "topic.md"), "---\ndescription: Topic\n---\nA finding.\n")
      aux.next("research", say(""))
      const blob = (tokens: number) => callTools([{ name: "blob", args: { tokens } }])
      h.model.next(blob(72_000), say("first done"))
      h.input(id, "first")
      await h.turnsEnded(id, 1)
      // The second turn's tool result passes the reserve, starting a ContextManagement workflow.
      h.model.next(blob(7_000), hold(new Promise(() => {})))
      h.input(id, "second")
      const research = await waitFor("a research call span", () => fresh().find((span) => span.name === "ashe_agent.research_call"), 10_000)
      expect(research.attributes["error.type"]).toBe("research_failed")
      expect(
        h.hub.store.conversation.successfulManifests(id).some((entry) => (entry.manifest as any).purpose === "research"),
      ).toBe(false)
      await h.calls(4)
      await h.restart()
      const workflowSpan = await waitFor("the workflow span", () => fresh().find((span) => span.name === "ashe_agent.workflow"), 10_000)
      expect(workflowSpan.attributes["error.type"]).toBe("interrupted")
      expect(workflowSpan.attributes["ashe_agent.workflow.constructed"]).toBe(false)
    } finally {
      await h.cleanup()
    }
  }, 60_000)

  test("a creation that cannot read the user instructions ends its construction span as unreadable instructions, and one over allowance as failed", async () => {
    const before = new Set(telemetry.spans())
    let read = (): UserInstructions => {
      throw new InstructionsUnreadable("/config/AGENTS.md", "permission denied")
    }
    const h = new AgentHarness({ setup: { ...noTitles, userInstructions: () => read() } })
    try {
      expect(() => h.create()).toThrow("/config/AGENTS.md")
      read = () => {
        const text = "x".repeat(60_000)
        return { source: "global", path: "/config/AGENTS.md", text, sha256: String(Bun.hash(text)), metadata: { dev: 0, ino: 0, size: text.length, mtimeMs: 0, ctimeMs: 0 } }
      }
      expect(() => h.create()).toThrow("cannot be built")
    } finally {
      await h.cleanup()
    }
    const classes = telemetry
      .spans()
      .filter((span) => !before.has(span) && span.name === "ashe_agent.checkpoint_window_construction")
      .map((span) => span.attributes["error.type"])
    expect(classes).toEqual(["user_instructions_unreadable", "checkpoint_window_failed"])
  })

  test("a suppressed failure-cascade reentry is observable without its content", async () => {
    const h = new AgentHarness()
    try {
      const first = h.create()
      const second = h.create()
      const third = h.create()
      h.model.next(say("first ready"), say("second ready"), say("third ready"))
      for (const id of [first, second, third]) {
        h.input(id, "ready")
        await h.turnsEnded(id, 1)
      }
      const run = (id: string) => h.hub.store.turns(id)[0]!.runId
      h.hub.communication.subscribe(second, first, false, second, run(second), Date.now())
      h.hub.communication.subscribe(third, second, false, third, run(third), Date.now())
      h.hub.communication.subscribe(first, third, false, first, run(first), Date.now())
      h.model.next(
        failWith(new Error("CASCADE-CONTENT-MARKER")),
        failWith(new Error("CASCADE-CONTENT-MARKER")),
        failWith(new Error("CASCADE-CONTENT-MARKER")),
      )
      h.input(first, "fail first")
      await waitFor("the cascade turns", () =>
        h.hub.store.turns(first).length === 2 &&
        h.hub.store.turns(second).length === 2 &&
        h.hub.store.turns(third).length === 2 ? true : undefined,
      )
      const suppressed = await waitFor("the suppression log", () =>
        telemetry.logs().find((record) => record.eventName === "ashe_agent.subscription.suppressed"),
      )
      expect(suppressed.attributes).toEqual({
        "ashe_agent.subscription.suppression_reason": "reentry",
      })
      expect(await exportedText(telemetry)).not.toContain("CASCADE-CONTENT-MARKER")
      expect(await offCatalog(telemetry)).toEqual([])
    } finally {
      await h.cleanup()
    }
  }, 20_000)

  test("automatic title generation emits a catalogued span and records failure classes", async () => {
    const before = new Set(telemetry.spans())
    const h = new AgentHarness({ autoTitle: true })
    try {
      const id = h.create()
      h.model.next(say("reply"), failWith(new Error("TITLE-SECRET-MARKER")))
      h.input(id, "hello")
      await h.turnsEnded(id, 1)
      const span = await waitFor("the failed title generation span", () =>
        telemetry.spans().find((candidate) => !before.has(candidate) && candidate.name === "ashe_agent.title_generation"),
      )
      expect(span.attributes).toEqual({
        "ashe_agent.model": "test/alpha",
        "error.type": "title_generation_failed",
      })
      expect(span.status.code).toBe(2)
      expect(await exportedText(telemetry)).not.toContain("TITLE-SECRET-MARKER")
      expect(await offCatalog(telemetry)).toEqual([])
    } finally {
      await h.cleanup()
    }
  }, 15_000)

  test("websocket session.input parents turn_admission under request and isolates linked turns and queued follow-ups", async () => {
    const before = new Set(telemetry.spans())
    const server = new TestServer({})
    const token = server.token("ws-trace")
    await server.start()
    try {
      const client = await Client.connect(server.url)
      try {
        expect((await client.request("auth.authenticate", { token, protocolVersion: PROTOCOL_VERSION })).error).toBeUndefined()
        const created = await client.request("session.create", {})
        const sessionId = created.result.session.id as string
        expect((await client.request("session.input", { sessionId, text: "first", mode: "steer" })).error).toBeUndefined()
        expect((await client.request("session.input", { sessionId, text: "second", mode: "queue" })).error).toBeUndefined()
        server.script.release("first")
        server.script.release("second")
        const hub = await server.hub()
        await waitFor("both turns finished", () =>
          hub.store.turns(sessionId).filter((turn) => turn.status === "finished").length === 2 ? true : undefined,
        )
        const spans = telemetry.spans().filter((span) => !before.has(span))
        const inputRequests = spans.filter((span) => span.name === "ashe_agent.request" && span.attributes["rpc.method"] === "session.input")
        const admissions = spans.filter((span) => span.name === "ashe_agent.turn_admission")
        const turns = spans.filter((span) => span.name === "ashe_agent.turn")
        expect(inputRequests).toHaveLength(2)
        expect(admissions).toHaveLength(2)
        expect(turns).toHaveLength(2)

        const firstRequest = inputRequests[0]!
        const firstAdmission = admissions[0]!
        const firstTurn = turns[0]!
        const secondAdmission = admissions[1]!
        const secondTurn = turns[1]!

        // First admission is a child of the WebSocket session.input request span.
        expect(firstAdmission.spanContext().traceId).toBe(firstRequest.spanContext().traceId)
        expect(firstAdmission.parentSpanContext?.spanId).toBe(firstRequest.spanContext().spanId)

        // First turn starts its own root trace linked to the triggering admission/request trace.
        expect(firstTurn.parentSpanContext).toBeUndefined()
        expect(firstTurn.spanContext().traceId).not.toBe(firstRequest.spanContext().traceId)
        expect(firstTurn.links.map((link) => link.context.traceId)).toContain(firstRequest.spanContext().traceId)
        expect(firstTurn.links.map((link) => link.context.spanId)).toContain(firstAdmission.spanContext().spanId)

        // Queued follow-up turn started from endTurn does not leak onto the first turn's request/admission trace.
        expect(secondAdmission.parentSpanContext).toBeUndefined()
        expect(secondAdmission.spanContext().traceId).not.toBe(firstRequest.spanContext().traceId)
        expect(secondAdmission.spanContext().traceId).not.toBe(firstTurn.spanContext().traceId)
        expect(secondTurn.parentSpanContext).toBeUndefined()
        expect(secondTurn.spanContext().traceId).not.toBe(firstRequest.spanContext().traceId)
        expect(secondTurn.spanContext().traceId).not.toBe(firstTurn.spanContext().traceId)
        expect(secondTurn.links.map((link) => link.context.spanId)).toContain(secondAdmission.spanContext().spanId)
        expect(await offCatalog(telemetry)).toEqual([])
      } finally {
        client.close()
      }
    } finally {
      await server.cleanup()
    }
  }, 15_000)

  test("background memory coherence emits catalogued span and duration without exporting memory content", async () => {
    const before = new Set(telemetry.spans())
    const { h, aux } = contextHarness({ tools: fileTools() })
    try {
      const id = h.create()
      h.model.next(
        callTools([
          {
            name: "file_patch",
            args: {
              patch: `*** Begin Patch\n*** Update File: memory/user.md\n@@\n description: Durable facts, preferences, and standing context about the user\n ---\n+Secret fact ${marker.file}.\n*** End Patch`,
            },
          },
        ]),
        say("saved"),
      )
      h.input(id, "save")
      await h.turnsEnded(id, 1)

      aux.next("memory_coherence", say(`Coherent ${marker.output}`))
      await h.hub.memoryCoherence.trigger("idle", null)

      const spans = telemetry.spans().filter((span) => !before.has(span) && span.name === "ashe_agent.memory.coherence")
      expect(spans).toHaveLength(1)
      expect(spans[0]!.attributes).toMatchObject({
        "ashe_agent.memory.coherence.trigger": "idle",
        "ashe_agent.memory.coherence.outcome": "clean",
      })
      const durationMetrics = (await telemetry.metrics()).scopeMetrics
        .flatMap((scope) => scope.metrics)
        .filter((metric) => metric.descriptor.name === "ashe_agent.memory.coherence.duration")
      expect(durationMetrics.length).toBeGreaterThan(0)
      const exported = await exportedText(telemetry)
      expect(exported).not.toContain(marker.file)
      expect(exported).not.toContain(marker.output)
      expect(await offCatalog(telemetry)).toEqual([])
    } finally {
      await h.cleanup()
    }
  })

  test("model call failures record classified error.type on spans and duration histograms without leaking bodies or secrets", async () => {
    const before = new Set(telemetry.spans())
    const beforeDurationCounts = new Map<string, number>()
    const collectDurationCounts = async () => {
      const counts = new Map<string, number>()
      const metrics = (await telemetry.metrics()).scopeMetrics
        .flatMap((scope) => scope.metrics)
        .filter((metric) => metric.descriptor.name === "ashe_agent.model_call.duration")
      for (const metric of metrics) {
        for (const point of metric.dataPoints as Array<{ attributes: Record<string, unknown>; value: { count: number } }>) {
          const errorType = String(point.attributes["error.type"] ?? "none")
          counts.set(errorType, (counts.get(errorType) ?? 0) + point.value.count)
        }
      }
      return counts
    }
    for (const [key, count] of await collectDurationCounts()) beforeDurationCounts.set(key, count)

    const h = new AgentHarness()
    try {
      const classes = [
        "model_invalid_request",
        "model_auth_failed",
        "model_rate_limited",
        "model_upstream_failed",
        "model_call_failed",
      ] as const
      for (const errorClass of classes) {
        const id = h.create()
        h.model.next(failWith(new ModelCallError(`SECRET-BODY-${errorClass}-${marker.prompt}`, false, errorClass)))
        h.input(id, marker.prompt)
        await h.turnsEnded(id, 1)
      }

      const canceledId = h.create()
      h.model.next(hold(new Promise(() => {})))
      h.input(canceledId, marker.prompt)
      await waitFor("in-flight model call", () =>
        h.events(canceledId).some(({ event }) => event.type === "MODEL_CALL_STARTED") ? true : undefined,
      )
      h.hub.cancel(canceledId)
      await h.turnsEnded(canceledId, 1)

      const spans = telemetry
        .spans()
        .filter((span) => !before.has(span) && span.name === "ashe_agent.model_call")
      expect(spans.map((span) => span.attributes["error.type"])).toEqual([
        ...classes,
        "canceled",
      ])
      for (const span of spans) {
        expect(span.attributes["ashe_agent.model"]).toBe("test/alpha")
        expect(span.status.code).toBe(2)
      }

      const afterDurationCounts = await collectDurationCounts()
      for (const expected of [...classes, "canceled"]) {
        expect((afterDurationCounts.get(expected) ?? 0) - (beforeDurationCounts.get(expected) ?? 0)).toBeGreaterThanOrEqual(1)
      }

      expect(await offCatalog(telemetry)).toEqual([])
      const exported = await exportedText(telemetry)
      expect(exported).not.toContain("SECRET-BODY-")
      expect(exported).not.toContain(marker.prompt)
    } finally {
      await h.cleanup()
    }
  })
})
