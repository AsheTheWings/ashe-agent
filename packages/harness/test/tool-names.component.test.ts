import { tmpdir } from "node:os"
import { describe, expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { appendReturnHint, formatReturnSchema, systemToolClock, type Tool, type ToolRun } from "../src/agent/tools.ts"
import { McpServers } from "../src/inputs/shapes.ts"
import { PermissionDenied, type PermissionCheck } from "../src/permissions/rules.ts"
import type { RequestContext } from "../src/server/websocket.ts"
import { sessionHandlers } from "../src/sessions/handlers.ts"
import { builtinTools } from "../src/tools/builtin.ts"
import { executeTool } from "../src/tools/codemode/execute.ts"
import { sessionTools } from "../src/tools/session/index.ts"
import { dbTools } from "../src/tools/db/index.ts"
import { ShellProcesses } from "../src/tools/shell/index.ts"
import { AgentHarness, callTools, configuredModel, say, testTools } from "./support/agent.ts"

const processes = () => new ShellProcesses({ shell: "/bin/sh", envFile: null, env: {}, maxProcesses: 4 })

const builtin = (shell: ShellProcesses) =>
  builtinTools(
    { shellYieldMs: 1_000, shellMaxOutputTokens: 1_000, exaBaseUrl: "http://127.0.0.1:9/", exaApiKey: Redacted.make("synthetic"), skillRoots: [] },
    shell,
    (() => Promise.reject(new Error("no network in this test"))) as unknown as typeof fetch,
  )

/** A tool run whose `authorize` records the check and refuses it, so no tool acts. */
const refusingRun = (checks: Array<PermissionCheck>): ToolRun => ({
  sessionId: "s",
  runId: "r",
  toolCallId: "c",
  // An existing directory, since `shell_command` checks its directory before authorizing.
  cwd: tmpdir(),
  imageInput: false,
  signal: new AbortController().signal,
  authorize: async (check) => {
    checks.push(check)
    throw new PermissionDenied(check.subjects)
  },
  started: () => {},
  onCancel: () => {},
  programCall: () => {},
  offered: () => true,
  deadline: Number.POSITIVE_INFINITY,
  clock: systemToolClock,
  note: () => undefined,
})

/** One valid call of each built-in tool, by the name models receive. */
const sampleArgs: Record<string, unknown> = {
  file_read: { path: "notes.md" },
  file_patch: { patch: "*** Begin Patch\n*** Add File: notes.md\n+x\n*** End Patch" },
  skill: { name: "demo" },
  shell_command: { cmd: "true" },
  shell_write_stdin: { process_id: 1 },
  web_search: { query: "q" },
  web_fetch: { urls: ["https://example.com/"] },
  execute: { code: "1" },
  session_message: { text: "hello" },
  session_fork: {},
  session_subscription: { sourceSessionId: "other", action: "subscribe" },
  session_list: {},
  session_set_title: { title: "Demo title" },
  db_list: {},
  db_schema: { name: "chess" },
  db_query: { name: "chess", sql: "SELECT 1" },
  db_execute: { name: "chess", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY)" },
  db_delete: { name: "chess" },
}

const permissionOf = async (tool: Tool) => {
  const checks: Array<PermissionCheck> = []
  await tool.run(sampleArgs[tool.spec.name], refusingRun(checks)).catch(() => undefined)
  return checks.length === 0 ? null : checks[0]!.permission
}

describe("tool names", () => {
  test("models receive the built-in tools under flat namespaced names", async () => {
    const shell = processes()
    const tools = [...builtin(shell), executeTool(() => testTools(), {})]
    const h = new AgentHarness({ tools })
    try {
      const id = h.create()
      h.model.next(say("hello"))
      h.input(id, "go")
      await h.turnsEnded(id, 1)
      expect(h.model.last().tools.map((tool) => tool.name)).toEqual([
        "file_read",
        "file_patch",
        "skill",
        "shell_command",
        "shell_write_stdin",
        "web_search",
        "web_fetch",
        "execute",
        "session_message",
        "session_fork",
        "session_subscription",
        "session_list",
        "session_set_title",
        "db_list",
        "db_schema",
        "db_query",
        "db_execute",
        "db_delete",
        "context_append",
        "context_get_open_items",
        "context_ask_question",
      ])
    } finally {
      await h.cleanup()
      shell.stopAll()
    }
  })

  test("each built-in tool is decided under its permission name", async () => {
    const shell = processes()
    try {
      const tools = [
        ...builtin(shell),
        executeTool(() => testTools(), {}),
        ...sessionTools({} as any),
        ...dbTools({} as any),
      ]
      const permissions: Record<string, string | null> = {}
      for (const tool of tools) permissions[tool.spec.name] = await permissionOf(tool)
      expect(permissions).toEqual({
        file_read: "read",
        file_patch: "edit",
        skill: "skill",
        shell_command: "shell",
        shell_write_stdin: null,
        web_search: "web",
        web_fetch: "web",
        execute: "execute",
        session_message: "session",
        session_fork: "session",
        session_subscription: "session",
        session_list: "session",
        session_set_title: "session",
        db_list: "db",
        db_schema: "db",
        db_query: "db",
        db_execute: "db",
        db_delete: "db",
      })
    } finally {
      shell.stopAll()
    }
  })

  test("shell_command offers no shell argument and refuses a call naming one", async () => {
    const shell = processes()
    try {
      const exec = builtin(shell).find((tool) => tool.spec.name === "shell_command")!
      const parameters = exec.spec.parameters as { properties: Record<string, unknown>; additionalProperties?: unknown }
      expect(Object.keys(parameters.properties).sort()).toEqual(["cmd", "login", "max_output_tokens", "tty", "workdir", "yield_time_ms"])
      expect(parameters.additionalProperties).toBe(false)
      const checks: Array<PermissionCheck> = []
      const refused = await exec.run({ cmd: "true", shell: "/bin/bash" }, refusingRun(checks))
      expect(refused).toMatchObject({ outcome: "failed", content: expect.stringContaining("shell") })
      expect(checks).toEqual([])
    } finally {
      shell.stopAll()
    }
  })

  test("models.list returns each model's capabilities and settings, and the default model", async () => {
    const models = [
      configuredModel("test/alpha", { contextLimit: 300_000, efforts: ["low", "high"], settings: { reasoningEffort: "low" } }),
      { ...configuredModel("test/beta", { imageInput: true }), name: "Beta" },
    ]
    const h = new AgentHarness({ models })
    try {
      const { handlers } = sessionHandlers(h.hub)
      expect(await handlers["models.list"]!({}, {} as RequestContext)).toEqual({
        models: [
          {
            id: "test/alpha",
            name: "test/alpha",
            contextLimit: 300_000,
            maxCheckpointWindowSize: 300_000,
            imageInput: false,
            pdfInput: false,
            temperatureCapable: false,
            temperature: null,
            reasoningEfforts: ["low", "high"],
            reasoningEffort: "low",
          },
          {
            id: "test/beta",
            name: "Beta",
            contextLimit: 400_000,
            maxCheckpointWindowSize: 400_000,
            imageInput: true,
            pdfInput: false,
            temperatureCapable: false,
            temperature: null,
            reasoningEfforts: [],
            reasoningEffort: null,
          },
        ],
        defaultModel: "test/alpha",
      })
    } finally {
      await h.cleanup()
    }
  })

  test("an MCP server named after a reserved namespace is refused", () => {
    const decode = Schema.decodeUnknownExit(McpServers)
    for (const name of ["web", "file", "shell", "session", "context", "db"]) {
      expect(decode({ [name]: { type: "stdio", command: "server" } })._tag).toBe("Failure")
    }
    expect(decode({ docs: { type: "stdio", command: "server" } })._tag).toBe("Success")
  })

  test("built-in tools document every parameter and append deterministic return hints from output schemas", () => {
    expect(
      formatReturnSchema({
        type: "object",
        properties: {
          id: { type: "string" },
          ok: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
          mode: { enum: ["fast", "full"] },
        },
        required: ["id", "ok"],
      }),
    ).toBe('{ id: string, ok: boolean, tags?: string[], mode?: "fast" | "full" }')

    expect(appendReturnHint("Do work.", { type: "object", properties: { id: { type: "string" } }, required: ["id"] })).toBe(
      "Do work. Returns { id: string }.",
    )
    expect(appendReturnHint("Do work.", undefined)).toBe("Do work.")

    const shell = processes()
    try {
      const tools = [...builtin(shell), executeTool(() => testTools(), {}), ...sessionTools({} as any)]
      for (const tool of tools) {
        expect(tool.spec.description.trim().length, tool.spec.name).toBeGreaterThan(0)
        if (tool.namespace === "session") {
          const properties = (tool.spec.parameters as { properties?: Record<string, { description?: string }> }).properties ?? {}
          for (const [key, prop] of Object.entries(properties)) {
            expect(prop.description?.trim().length ?? 0, `${tool.spec.name}.${key}`).toBeGreaterThan(0)
          }
        }
      }

      const byName = new Map(tools.map((tool) => [tool.spec.name, tool]))
      expect(byName.get("session_message")?.spec.description).toContain(
        "Returns { sessionId: string, inputId: string, created: boolean }.",
      )
      expect(byName.get("session_fork")?.spec.description).toContain(
        "Returns { sourceSessionId: string, sessionId: string, continued: boolean }.",
      )
      expect(byName.get("session_subscription")?.spec.description).toContain(
        "notifications are injected asynchronously",
      )
      expect(byName.get("session_list")?.spec.description).toContain(
        "Returns { sessions: Record<string, unknown>[], database: { available: boolean, database: string, queries: Record<string, unknown>[] } }.",
      )
      for (const tool of dbTools({} as any)) {
        expect(tool.spec.description, tool.spec.name).toContain("agent-dbs")
        expect(tool.spec.description, tool.spec.name).toContain("arbitrary filesystem")
      }
    } finally {
      shell.stopAll()
    }
  })

  test("an unknown tool call includes a closest-match suggestion when one resembles an offered tool", async () => {
    const shell = processes()
    const h = new AgentHarness({ tools: builtin(shell) })
    try {
      const id = h.create()
      h.model.next(
        callTools([
          { name: "shell_exec_command", args: { cmd: "true" } },
          { name: "totally_unrelated", args: {} },
        ]),
        say("done"),
      )
      h.input(id, "run")
      await h.turnsEnded(id, 1)
      const results = h
        .events(id)
        .map((entry) => entry.event)
        .filter((event): event is Extract<typeof event, { type: "TOOL_CALL_RESULT" }> => event.type === "TOOL_CALL_RESULT")
      expect(results[0]).toMatchObject({
        outcome: "failed",
        content: expect.stringContaining("`shell_exec_command` is not offered in this request, so the call did not run. Did you mean `shell_command`?"),
      })
      expect(results[1]).toMatchObject({
        outcome: "failed",
        content: expect.stringMatching(/^`totally_unrelated` is not offered in this request, so the call did not run\.\nOffered tools: /),
      })
    } finally {
      await h.cleanup()
      shell.stopAll()
    }
  })
})
