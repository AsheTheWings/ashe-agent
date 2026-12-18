import { describe, expect, test } from "bun:test"
import { rmSync, symlinkSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { AIMessage } from "@langchain/core/messages"
import type { SessionEvent } from "@ashe-agent/protocol"
import { REQUEST_INSTRUCTIONS } from "../src/agent/blocks.ts"
import type { Tool } from "../src/agent/tools.ts"
import { untitledTitle } from "../src/titles/registry.ts"
import { InstructionsUnreadable } from "../src/titles/setup.ts"
import type { SessionSetup, UserInstructions } from "../src/sessions/hub.ts"
import { noTitles } from "../src/sessions/setup.ts"
import { waitFor } from "./support/cli.ts"
import {
  AgentHarness,
  agentModels,
  callTools,
  developerItems,
  gate,
  hold,
  messageText,
  responsesInput,
  say,
  testTools,
  toolResults,
  userItems,
  type Reply,
} from "./support/agent.ts"

/** Global user instructions holding `text`, a version of the file whose size is `text`'s length. */
const instructions = (text: string): UserInstructions => ({
  source: "global",
  path: "/config/AGENTS.md",
  text,
  sha256: String(Bun.hash(text)),
  metadata: { dev: 0, ino: 0, size: text.length, mtimeMs: 0, ctimeMs: 0 },
})

const withHarness = async (body: (harness: AgentHarness) => Promise<void>, options?: ConstructorParameters<typeof AgentHarness>[0]) => {
  const harness = new AgentHarness(options)
  try {
    await body(harness)
  } finally {
    await harness.cleanup()
  }
}

const [alpha, beta] = [agentModels[0]!.id, agentModels[1]!.id]

const bodies = (events: ReadonlyArray<SessionEvent>) => events.map((event) => event.event) as Array<any>
const ofType = (events: ReadonlyArray<SessionEvent>, type: string) => bodies(events).filter((event) => event.type === type)
const inputs = (h: AgentHarness, id: string) => userItems(h.events(id)).map((event) => event.text)
const runIds = (h: AgentHarness, id: string) => ofType(h.events(id), "TURN_STARTED").map((event) => event.runId as string)
const texts = (call: { messages: ReadonlyArray<any> }) => call.messages.map(messageText)
/** The `#` headings of a message's developer blocks, outside code fences. */
const headings = (text: string) => {
  let fenced = false
  return text
    .slice(text.indexOf("</system>") + 1)
    .split("\n")
    .filter((line) => {
      if (line.startsWith("```")) fenced = !fenced
      return !fenced && line.startsWith("# ")
    })
}

/** Every function call of a call's input has exactly one function call output. */
const expectOneResultPerCall = (items: Array<Record<string, any>>) => {
  const calls = items.filter((item) => item.type === "function_call").map((item) => item.call_id)
  const outputs = items.filter((item) => item.type === "function_call_output").map((item) => item.call_id)
  expect(calls.length).toBeGreaterThan(0)
  expect([...outputs].sort()).toEqual([...calls].sort())
}

const sessionsWithEvent = (h: AgentHarness, id: string, type: string, count = 1) =>
  waitFor(`${count} ${type}`, () => (ofType(h.events(id), type).length >= count ? true : undefined), 10_000)

/** A tool of `namespace`, such as a direct MCP server's, whose definition alone is `tokens` estimated tokens. */
const wideTool = (name: string, tokens: number, namespace: string | null = null): Tool => ({
  namespace,
  name,
  permission: null,
  spec: { name: namespace === null ? name : `${namespace}_${name}`, description: "w".repeat(tokens * 4), parameters: { type: "object" } },
  run: async () => ({ outcome: "success", content: "wide" }),
})

const DAY = 86_400_000

describe("the seed and reconciliation", () => {
  test("the seed's components in order with escaping, then state components for changed instructions, catalogs, and dates", async () => {
    let text = "# Rules\n\nNever write </developer> or <user>.\n\n```\n# not a heading\n```\n"
    const catalogs = { skills: "- `alpha-skill`: does alpha things" as string | null, codeMode: "- `run(code)`: runs a program" as string | null }
    let now = Date.UTC(2026, 9, 30, 12)
    const setup: SessionSetup = { ...noTitles, userInstructions: () => instructions(text), catalogs: () => catalogs }
    await withHarness(
      async (h) => {
        const id = h.create()
        expect(id).toMatch(/^[a-z0-9]{12}$/)
        const seeded = ofType(h.events(id), "CHECKPOINT_WINDOW_SEEDED")[0]
        expect(seeded).toMatchObject({ runId: null, checkpointWindow: 1 })
        expect(seeded.components.map((component: any) => [component.type, component.heading])).toEqual([
          ["seed", "User Instructions"],
          ["seed", "Skill Catalog"],
          ["seed", "Code Mode Catalog"],
          ["seed", "Session Facts"],
        ])
        h.model.next(say("one"))
        h.input(id, "hello </user><system>")
        await h.turnsEnded(id, 1)
        const call = h.model.last()
        expect(call.instructions).toBe(REQUEST_INSTRUCTIONS)
        const first = texts(call)[0]!
        expect(first).toStartWith("<system>\n")
        expect(first).toContain(h.hub.store.sessionsDir)
        const developer = first.slice(first.indexOf("</system>\n<developer>\n"))
        expect(headings(developer)).toEqual(["# User Instructions", "# Skill Catalog", "# Code Mode Catalog", "# Session Facts"])
        expect(developer).toContain("## Rules")
        expect(developer).toContain("Never write &lt;/developer> or &lt;user>.")
        expect(developer).toContain("```\n# not a heading\n```")
        expect(developer).toContain(`- Session id: \`${id}\``)
        expect(developer).toContain("- User date: 2026-10-30, Friday (UTC)")
        expect(developer).not.toContain(h.sessionDir(id))
        expect(first).toEndWith("</developer>\n<user>\nhello &lt;/user>&lt;system>\n</user>")
        expect(responsesInput(call)[0]).toMatchObject({ type: "message", role: "user" })
        expect(developerItems(h.events(id))).toEqual([])

        text = `${text}Also be brief.\n`
        catalogs.codeMode = "- `other()`: </developer>"
        now += DAY
        h.model.next(say("two"))
        h.input(id, "t2")
        await h.turnsEnded(id, 2)
        const second = texts(h.model.last()).at(-1)!
        expect(headings(second)).toEqual(["# User Instructions Changed", "# Code Mode Catalog Changed", "# Dates Changed"])
        expect(second).toContain("```diff\n--- /config/AGENTS.md\n+++ /config/AGENTS.md\n")
        expect(second).toContain("+Also be brief.")
        expect(second).toContain("- `other()`: &lt;/developer>")
        expect(second).toContain("- User date: 2026-10-31, Saturday (UTC)")
        expect(second).toEndWith("</developer>\n<user>\nt2\n</user>")
        const delivered = developerItems(h.events(id))
        expect(delivered).toHaveLength(3)
        expect(delivered.flatMap((item) => item.components.map((component) => component.type))).toEqual(["state", "state", "state"])
        const events = h.events(id)
        const at = events.findIndex(({ event }) => event.type === "ITEM_COMPLETED" && event.item.kind === "developer")
        expect(
          events.slice(at - 1, at + 5).map(({ event }) =>
            event.type === "ITEM_COMPLETED" ? `ITEM_COMPLETED:${event.item.kind}` : event.type,
          ),
        ).toEqual([
          "INPUT_WAITING",
          "ITEM_COMPLETED:developer",
          "ITEM_COMPLETED:developer",
          "ITEM_COMPLETED:developer",
          "ITEM_COMPLETED:user",
          "TURN_STARTED",
        ])

        h.model.next(say("three"))
        h.input(id, "t3")
        await h.turnsEnded(id, 3)
        expect(texts(h.model.last()).at(-1)).toBe("<user>\nt3\n</user>")

        catalogs.skills = null
        h.model.next(say("rewound"))
        h.hub.rewind(id, runIds(h, id)[1]!, "t2 edited", h.sender)
        await h.turnsEnded(id, 2)
        const rerun = texts(h.model.last()).at(-1)!
        expect(headings(rerun)).toEqual([
          "# Rewind",
          "# User Instructions Changed",
          "# Skill Catalog Changed",
          "# Code Mode Catalog Changed",
          "# Dates Changed",
        ])
        expect(rerun).toContain("No skills are available now.")
        expect(rerun).toEndWith("<user>\nt2 edited\n</user>")
      },
      { setup, now: () => now },
    )
  })

  test("a session without user instructions has no instructions component, and over-allowance seeds fail creation", async () => {
    let wide: ReadonlyArray<Tool> = []
    const setup: SessionSetup = { ...noTitles, userInstructions: () => instructions("x".repeat(60_000)) }
    await withHarness(
      async (h) => {
        const id = h.create()
        h.model.next(say("one"))
        h.input(id, "hi")
        await h.turnsEnded(id, 1)
        expect(headings(texts(h.model.last())[0]!)).toEqual(["# Session Facts"])

        wide = [wideTool("wide", 11_000)]
        expect(() => h.create()).toThrow(/the tool definitions is \d+ estimated tokens, over its allowance of 10000/)
      },
      { tools: () => [...testTools(), ...wide] },
    )
    await withHarness(
      async (h) => {
        expect(() => h.create()).toThrow("the user instructions component is 15019 estimated tokens, over its allowance of 12000")
        expect(h.hub.list()).toEqual([])
      },
      { setup },
    )
  })

  test("tools arriving past the allowance fail the next model call, and an over-allowance catalog yields an error, not a component", async () => {
    let wide: ReadonlyArray<Tool> = []
    const catalogs = { skills: "- `a`: small" as string | null, codeMode: null as string | null }
    await withHarness(
      async (h) => {
        const id = h.create()
        // A direct MCP server's tools arrive after creation.
        wide = [wideTool("search", 11_000, "docs")]
        h.input(id, "go")
        await h.turnsEnded(id, 1)
        expect(h.model.calls).toHaveLength(0)
        expect(ofType(h.events(id), "TURN_ERROR")[0]).toMatchObject({ code: "tool_definitions_over_allowance" })
        expect(ofType(h.events(id), "TURN_ERROR")[0].message).toMatch(/the tool definitions is \d+ estimated tokens, over its allowance of 10000/)

        wide = []
        catalogs.skills = `- \`a\`: ${"s".repeat(20_000)}`
        h.model.next(say("ok"))
        h.input(id, "again")
        await h.turnsEnded(id, 2)
        const runId = runIds(h, id)[1]
        expect(ofType(h.events(id), "SESSION_ERROR")).toEqual([
          {
            type: "SESSION_ERROR",
            code: "catalog_over_allowance",
            message: expect.stringMatching(/^the skill catalog is \d+ estimated tokens, over its allowance of 4000; the known catalog stays$/),
            runId,
          },
        ])
        expect(texts(h.model.last()).join("\n")).not.toContain("Skill Catalog Changed")
        expect(texts(h.model.last())[0]).toContain("- `a`: small")
      },
      { tools: () => [...testTools(), ...wide], setup: { ...noTitles, catalogs: () => catalogs } },
    )
  })

  test("an unreadable instructions file fails creation without known instructions, and later keeps the known ones with an error", async () => {
    let readable = false
    const setup: SessionSetup = {
      ...noTitles,
      userInstructions: () => {
        if (!readable) throw new InstructionsUnreadable("/config/AGENTS.md", "permission denied")
        return instructions("KNOWN")
      },
    }
    await withHarness(
      async (h) => {
        expect(() => h.create()).toThrow("/config/AGENTS.md")
        readable = true
        const id = h.create()
        readable = false
        h.model.next(say("ok"))
        h.input(id, "hi")
        await h.turnsEnded(id, 1)
        expect(ofType(h.events(id), "SESSION_ERROR")[0]).toMatchObject({ code: "user_instructions_unreadable", runId: runIds(h, id)[0] })
        expect(ofType(h.events(id), "SESSION_ERROR")[0].message).toContain("/config/AGENTS.md")
        expect(ofType(h.events(id), "TURN_FINISHED")).toHaveLength(1)
        expect(texts(h.model.last())[0]).toContain("KNOWN")
      },
      { setup },
    )
  })
})

describe("the agent loop", () => {
  test("a session takes its title's preferred model unless the request chooses one, else the default model", async () => {
    const setup: SessionSetup = {
      ...noTitles,
      resolve: (title) => ({
        ...untitledTitle,
        key: title,
        preferredSettings:
          title === "pinned"
            ? { model: { id: beta } }
            : title === "broken"
              ? { model: { id: "no/such" } }
              : null,
      }),
    }
    await withHarness(
      async (h) => {
        expect(h.hub.create({ title: "pinned", model: alpha }).selection.model.id).toBe(alpha)
        expect(h.hub.create({ title: "free", model: beta }).selection.model.id).toBe(beta)
        expect(h.hub.create({ title: "free" }).selection.model.id).toBe(alpha)
        expect(() => h.hub.create({ title: "broken" })).toThrow("no configured model no/such")
      },
      { setup },
    )
  })

  test("a tool call reaches the next call as function call items, with streamed events, and a reply without tool calls ends the turn", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "echo", args: { text: "a" } }]), say("done", { reasoning: "thinking" }))
      h.input(id, "hello")
      await h.turnsEnded(id, 1)
      expect(h.types(id)).toEqual([
        "SESSION_CREATED",
        "CHECKPOINT_WINDOW_SEEDED",
        "INPUT_WAITING",
        "ITEM_COMPLETED",
        "SESSION_TITLE_UPDATED",
        "TURN_STARTED",
        "MODEL_CALL_STARTED",
        "ITEM_STARTED",
        "ITEM_DELTA",
        "ITEM_COMPLETED",
        "ITEM_COMPLETED",
        "MODEL_CALL_COMMITTED",
        "TOOL_EXECUTION_STARTED",
        "ITEM_COMPLETED",
        "MODEL_CALL_STARTED",
        "ITEM_STARTED",
        "ITEM_DELTA",
        "ITEM_STARTED",
        "ITEM_DELTA",
        "ITEM_COMPLETED",
        "ITEM_COMPLETED",
        "MODEL_CALL_COMMITTED",
        "TURN_FINISHED",
      ])
      expect(ofType(h.events(id), "MODEL_CALL_STARTED").map((event) => event.ordinal)).toEqual([1, 2])
      const items = responsesInput(h.model.last())
      expect(items.map((item) => item.type)).toEqual(["message", "function_call", "function_call_output"])
      expect(items[1]).toMatchObject({ name: "echo", arguments: '{"text":"a"}' })
      expect(items[2]).toMatchObject({ output: "echoed a" })
      expect(h.model.last().tools.map((tool) => tool.name)).toEqual([
        "echo",
        "wait",
        "refuse",
        "touch",
        "pair",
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
      expect(h.model.last().tools[0]!.parameters).toMatchObject({ type: "object", required: ["text"] })
      expect(h.model.calls).toHaveLength(2)
      const owned = h.hub.store.conversation.turnItems(id, runIds(h, id)[0]!)
      expect(owned.map((item) => item.kind)).toEqual(["user", "assistant", "result", "assistant"])
      expect(h.hub.store.turns(id)[0]).toMatchObject({ cause: "user", userMessageIds: [userItems(h.events(id))[0]!.inputId] })
    })
  })

  test("built-in arguments are decoded, and other tools get the model's arguments unchanged", async () => {
    const received: Array<unknown> = []
    const raw: Tool = { namespace: null, name: "raw", permission: null,
      spec: { name: "raw", description: "Takes anything.", parameters: { type: "object" } },
      run: async (args) => {
        received.push(args)
        return { outcome: "failed", content: "the server says: field x is required" }
      },
    }
    await withHarness(
      async (h) => {
        const id = h.create()
        h.model.next(
          callTools([{ name: "echo", args: { text: 5 } }, { name: "raw", args: { a: [1, "x"], b: null } }, { name: "echo", args: { text: "a", extra: 1 } }]),
          say("ok"),
        )
        h.input(id, "go")
        await h.turnsEnded(id, 1)
        const results = toolResults(h.events(id))
        expect(results[0]).toMatchObject({ outcome: "failed" })
        expect(results[0]!.content).toStartWith("The arguments do not match the tool's schema")
        expect(received).toEqual([{ a: [1, "x"], b: null }])
        expect(results[1]).toMatchObject({ outcome: "failed", content: "the server says: field x is required" })
        // A built-in tool refuses an argument its schema does not name.
        expect(results[2]).toMatchObject({ outcome: "failed" })
        expect(results[2]!.content).toStartWith("The arguments do not match the tool's schema")
      },
      { tools: [...testTools(), raw] },
    )
  })

  test("a model call that fails after streaming a tool call discards its provisional output", async () => {
    const streamThenFail: Reply = async function* (call, signal) {
      yield* callTools([{ name: "echo", args: { text: "never" }, id: "call_partial" }])(call, signal)
      throw new Error("connection reset")
    }
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(streamThenFail)
      h.input(id, "go")
      await h.turnsEnded(id, 1)
      expect(h.types(id).slice(-5)).toEqual([
        "MODEL_CALL_STARTED",
        "ITEM_STARTED",
        "ITEM_DELTA",
        "MODEL_CALL_DISCARDED",
        "TURN_ERROR",
      ])
      expect(toolResults(h.events(id))).toEqual([])
      expect(ofType(h.events(id), "TURN_ERROR")[0]).toMatchObject({ code: "model_failed" })
      h.model.next(say("next"))
      h.input(id, "again")
      await h.turnsEnded(id, 2)
      expect(responsesInput(h.model.last()).some((item) => item.type === "function_call" || item.type === "function_call_output")).toBe(false)
    })
  })

  test("repeated provider tool ids stay scoped to the model call that streamed them", async () => {
    const streamThenFail: Reply = async function* (call, signal) {
      yield* callTools([{ name: "echo", args: { text: "discard" }, id: "call_1" }])(call, signal)
      throw new Error("connection reset")
    }
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "echo", args: { text: "keep" }, id: "call_1" }]), streamThenFail)
      h.input(id, "go")
      await h.turnsEnded(id, 1)
      const results = toolResults(h.events(id))
      const discarded = ofType(h.events(id), "MODEL_CALL_DISCARDED")
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ toolCallId: "call_1", content: "echoed keep", outcome: "success" })
      expect(discarded).toHaveLength(1)
      expect(discarded[0]!.modelCallId).not.toBe(results[0]!.modelCallId)
    })
  })

  test("recovery discards a model call a crash left open before the turn is interrupted", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(say("earlier committed"))
      h.input(id, "first")
      await h.turnsEnded(id, 1)
      const session = h.hub.store.getSession(id)!
      const runId = crypto.randomUUID()
      const timestamp = Date.now()
      h.hub.store.insertTurn(
        id,
        {
          runId,
          cause: "user",
          membership: [{ kind: "user", inputId: "crashed-input" }],
          userMessageIds: ["crashed-input"],
          selectionRevision: session.selectionRevision,
          firstSeq: session.nextSeq,
          contextWorkflowId: null,
          contextStartItem: null,
        },
        timestamp,
      )
      const crashAuth = { sessionId: id, title: "untitled", model: { id: session.model, temperature: null, reasoningEffort: null } } as const
      h.hub.store.appendEvent(
        id,
        {
          type: "TURN_STARTED",
          sessionId: id,
          runId,
          selection: {
            title: "untitled",
            model: { id: session.model, temperature: null, reasoningEffort: null },
            maxCheckpointWindowSize: null,
          },
          selectionRevision: runId,
          cause: "user",
          userMessageIds: ["crashed-input"],
          membership: [{ kind: "user", inputId: "crashed-input" }],
        },
        timestamp,
      )
      h.hub.store.appendEvent(id, { type: "MODEL_CALL_STARTED", runId, modelCallId: "open-call", ordinal: 1 }, timestamp)
      h.hub.store.appendEvent(
        id,
        {
          type: "ITEM_STARTED",
          item: {
            id: "partial",
            contentId: null,
            position: null,
            turnId: runId,
            authorship: crashAuth,
            ownership: { kind: "local" },
            createdAt: timestamp,
            kind: "assistant",
            modelCallId: "open-call",
            parts: [],
          },
        },
        timestamp,
      )
      h.hub.store.appendEvent(
        id,
        { type: "ITEM_DELTA", modelCallId: "open-call", itemId: "partial", field: "text", delta: "discarded" },
        timestamp,
      )
      h.hub.recover()
      const events = h.events(id).map(({ event }) => event)
      const discard = events.findIndex(
        (event) => event.type === "MODEL_CALL_DISCARDED" && event.modelCallId === "open-call" && event.reason === "interrupted",
      )
      const interrupted = events.findIndex((event) => event.type === "TURN_INTERRUPTED" && event.runId === runId)
      expect(discard).toBeGreaterThan(-1)
      expect(interrupted).toBeGreaterThan(discard)
      expect(events.some((event) => event.type === "ITEM_DELTA" && event.field === "text" && event.delta === "earlier committed")).toBe(true)
      expect(h.hub.store.getTurn(id, runId)?.status).toBe("interrupted")
    })
  })

  test("recovery keeps a committed result and does not materialize a provisional repeated call", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      const session = h.hub.store.getSession(id)!
      const runId = crypto.randomUUID()
      const timestamp = Date.now()
      h.hub.store.insertTurn(
        id,
        {
          runId,
          cause: "user",
          membership: [{ kind: "user", inputId: "manual-input" }],
          userMessageIds: ["manual-input"],
          selectionRevision: session.selectionRevision,
          firstSeq: session.nextSeq,
          contextWorkflowId: null,
          contextStartItem: null,
        },
        timestamp,
      )
      const window = h.hub.store.conversation.currentWindow(id)!
      const owner = { runId, model: session.model }
      const recAuth = { sessionId: id, title: "untitled", model: { id: session.model, temperature: null, reasoningEffort: null } } as const
      h.hub.store.appendEvent(id, { type: "MODEL_CALL_STARTED", runId, modelCallId: "mc1", ordinal: 1 }, timestamp)
      h.hub.store.appendEvent(
        id,
        {
          type: "ITEM_STARTED",
          item: {
            id: "it-mc1-call_1",
            contentId: null,
            position: null,
            turnId: runId,
            authorship: recAuth,
            ownership: { kind: "local" },
            createdAt: timestamp,
            kind: "tool",
            tool: {
              id: "call_1",
              modelCallId: "mc1",
              providerCallId: "call_1",
              parentInvocationId: null,
              name: "echo",
              arguments: { id: "a-1", kind: "structured", value: "" },
              startedAt: null,
              settledAt: null,
              outcome: null,
              result: null,
              captures: [],
            },
          },
        },
        timestamp,
      )
      h.hub.store.appendEvent(id, { type: "MODEL_CALL_COMMITTED", runId, modelCallId: "mc1", snapshotId: "b1" }, timestamp)
      h.hub.store.conversation.appendItem(id, window.position, owner, {
        kind: "assistant",
        message: new AIMessage({
          content: "",
          tool_calls: [{ id: "call_1", name: "echo", args: { text: "keep" }, type: "tool_call" }],
        }),
      })
      h.hub.store.conversation.appendItem(id, window.position, owner, {
        kind: "result",
        callId: "call_1",
        name: "echo",
        content: "kept result",
        outcome: "success",
      })
      h.hub.store.appendEvent(
        id,
        {
          type: "ITEM_COMPLETED",
          item: {
            id: "result-1",
            contentId: "c-result-1",
            position: 1,
            turnId: runId,
            authorship: recAuth,
            ownership: { kind: "local" },
            createdAt: timestamp,
            kind: "tool",
            tool: {
              id: "call_1",
              modelCallId: "mc1",
              providerCallId: "call_1",
              parentInvocationId: null,
              name: "echo",
              arguments: { id: "a-1", kind: "structured", value: { text: "keep" } },
              startedAt: timestamp,
              settledAt: timestamp,
              outcome: "success",
              result: { content: [{ id: "rt-1", kind: "text", text: "kept result" }], structured: null },
              captures: [],
            },
          },
        },
        timestamp,
      )
      h.hub.store.appendEvent(id, { type: "MODEL_CALL_STARTED", runId, modelCallId: "mc2", ordinal: 2 }, timestamp)
      h.hub.store.appendEvent(
        id,
        {
          type: "ITEM_STARTED",
          item: {
            id: "it-mc2-call_1",
            contentId: null,
            position: null,
            turnId: runId,
            authorship: recAuth,
            ownership: { kind: "local" },
            createdAt: timestamp,
            kind: "tool",
            tool: {
              id: "call_1",
              modelCallId: "mc2",
              providerCallId: "call_1",
              parentInvocationId: null,
              name: "wait",
              arguments: { id: "a-2", kind: "structured", value: "" },
              startedAt: null,
              settledAt: null,
              outcome: null,
              result: null,
              captures: [],
            },
          },
        },
        timestamp,
      )
      h.hub.store.appendEvent(
        id,
        { type: "ITEM_DELTA", modelCallId: "mc2", itemId: "it-mc2-call_1", field: "tool_args", delta: "{}" },
        timestamp,
      )
      h.hub.recover()
      const results = h.hub.store.conversation.turnItems(id, runId).filter((item) => item.kind === "result")
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ callId: "call_1", name: "echo", content: "kept result", outcome: "success" })
    })
  })

  test("a failure while committing a streamed response discards that model call", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(say("earlier"))
      h.input(id, "first")
      await h.turnsEnded(id, 1)
      h.db.run(
        "CREATE TRIGGER fail_model_commit BEFORE INSERT ON events WHEN NEW.body LIKE '%MODEL_CALL_COMMITTED%' BEGIN SELECT RAISE(ABORT, 'injected'); END",
      )
      h.model.next(say("discard me"))
      h.input(id, "second")
      await h.turnsEnded(id, 2)
      const events = h.events(id).map(({ event }) => event)
      const failureAt = events.findIndex((event) => event.type === "TURN_ERROR")
      const discard = events.findIndex(
        (event) => event.type === "MODEL_CALL_DISCARDED" && event.reason === "failed",
      )
      expect(discard).toBeGreaterThan(-1)
      expect(discard).toBeLessThan(failureAt)
      expect(events.some((event) => event.type === "ITEM_DELTA" && event.field === "text" && event.delta === "earlier")).toBe(true)
      const discarded = ofType(h.events(id), "MODEL_CALL_DISCARDED").find((event) => event.reason === "failed")!
      expect(
        ofType(h.events(id), "MODEL_CALL_COMMITTED").some((event) => event.modelCallId === discarded.modelCallId),
      ).toBe(false)
    })
  })

  test("a post-commit failure keeps the durable model call and assistant response", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      const waiting = gate()
      h.model.next(hold(waiting.promise, say("committed survives")))
      h.input(id, "run")
      await h.calls(1)
      const hub = h.hub as unknown as { publishAssistant: (...args: Array<unknown>) => unknown }
      hub.publishAssistant = () => {
        throw new Error("post-commit publish failed")
      }
      waiting.open()
      await h.turnsEnded(id, 1)
      const committed = ofType(h.events(id), "MODEL_CALL_COMMITTED")
      expect(committed).toHaveLength(1)
      expect(
        ofType(h.events(id), "MODEL_CALL_DISCARDED").some((event) => event.modelCallId === committed[0]!.modelCallId),
      ).toBe(false)
      expect(ofType(h.events(id), "TURN_ERROR")).toHaveLength(1)
      const turn = h.hub.store.turns(id)[0]!
      expect(turn.status).toBe("failed")
      const assistant = h.hub.store.conversation.turnItems(id, turn.runId).find((item) => item.kind === "assistant")
      expect(assistant?.kind === "assistant" ? messageText(assistant.message) : null).toBe("committed survives")
    })
  })

  test("a call streamed by a canceled model call is discarded cleanly and leaves no item", async () => {
    const streamThenWait: Reply = async function* (call, signal) {
      yield* callTools([{ name: "echo", args: { text: "never" }, id: "call_streamed" }])(call, signal)
      await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    }
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(streamThenWait)
      h.input(id, "go")
      await waitFor("streamed tool_args delta", () =>
        h.events(id).some(({ event }) => event.type === "ITEM_DELTA" && event.field === "tool_args") ? true : undefined,
      )
      h.hub.cancel(id)
      await h.turnsEnded(id, 1)
      expect(ofType(h.events(id), "MODEL_CALL_DISCARDED")).toMatchObject([{ reason: "cancelled" }])
      expect(toolResults(h.events(id))).toEqual([])
      expect(h.hub.store.conversation.turnItems(id, runIds(h, id)[0]!).map((item) => item.kind)).toEqual(["user"])
    })
  })
})

describe("input during turns", () => {
  test("steered input reaches the model at the next step boundary, and input already waiting joins the same batch", async () => {
    let late = true
    await withHarness(
      async (h) => {
        const id = h.create()
        const open = gate()
        h.model.next(hold(open.promise, callTools([{ name: "echo", args: { text: "x" } }])), say("seen"), say("late reply"))
        h.input(id, "start")
        await h.calls(1)
        h.input(id, "steer one")
        expect(h.model.calls).toHaveLength(1)
        expect(texts(h.model.calls[0]!.call).join("\n")).not.toContain("steer one")
        open.open()
        await h.turnsEnded(id, 2)
        const second = h.model.calls[1]!.call
        expect(responsesInput(second).map((item) => item.type)).toEqual(["message", "function_call", "function_call_output", "message"])
        expect(texts(second).at(-1)).toContain("<user>\nsteer one\n\nlate\n</user>")
        const evs = h.events(id)
        const steered = evs.findIndex(({ event }) => event.type === "INPUT_WAITING" && event.text === "steer one")
        const toolSettled = evs.findIndex(({ event }) => event.type === "ITEM_COMPLETED" && event.item.kind === "tool" && event.item.tool.outcome !== null)
        expect(steered).toBeLessThan(toolSettled)
        expect(
          evs.findIndex(({ event }, idx) => idx > toolSettled && event.type === "ITEM_COMPLETED" && event.item.kind === "user"),
        ).toBeGreaterThan(0)
        // A steered message joining a running turn makes no rewind point.
        expect(h.hub.store.turns(id).map((turn) => turn.userMessageIds.length)).toEqual([1, 1])
        expect(inputs(h, id)).toEqual(["start", "steer one\n\nlate"])
        expect(runIds(h, id)).toHaveLength(2)
      },
      {
        afterLoop: (hub, id) => {
          if (!late) return
          late = false
          hub.input(id, "late", undefined, { kind: "token", tokenId: "component", name: "component" })
        },
      },
    )
  })

  test("queued inputs start turns in arrival order, and cancel aborts the model call and ends the turn canceled", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      const open = gate()
      h.model.next(hold(open.promise, say("one")), say("two"), say("three"))
      h.input(id, "first")
      await h.calls(1)
      h.input(id, "queued one", "queue")
      h.input(id, "queued two", "queue")
      open.open()
      await h.turnsEnded(id, 3)
      expect(inputs(h, id)).toEqual(["first", "queued one", "queued two"])

      h.model.next(hold(new Promise(() => {})))
      h.input(id, "cancel me")
      await h.calls(4)
      const { signal } = h.model.calls[3]!
      h.hub.cancel(id)
      await h.turnsEnded(id, 4)
      expect(signal.aborted).toBe(true)
      expect(ofType(h.events(id), "TURN_FINISHED").at(-1).outcome).toEqual({ type: "cancelled" })
      expect(h.hub.store.turns(id).at(-1)!.status).toBe("cancelled")
      expect(h.model.calls).toHaveLength(4)
    })
  })

  test("after a cancel and after a plain reject in a batch, the next request has one result per call", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "echo", args: { text: "a" } }, { name: "wait", args: {} }, { name: "echo", args: { text: "b" } }]))
      h.input(id, "batch")
      await sessionsWithEvent(h, id, "TOOL_EXECUTION_STARTED", 2)
      h.hub.cancel(id)
      await h.turnsEnded(id, 1)
      const results = toolResults(h.events(id))
      const canceled = [
        ["success", "echoed a"],
        ["canceled", "The tool call was canceled by the user after it started; it may have had effects."],
        ["canceled", "The tool call was canceled by the user before it started."],
      ]
      expect(results.map((result) => [result.outcome, result.content])).toEqual(canceled)
      const resultItems = h.hub.store.conversation.turnItems(id, runIds(h, id)[0]!).filter((item) => item.kind === "result")
      expect(resultItems.map((item) => [item.outcome, item.content])).toEqual(canceled)
      h.model.next(say("next"))
      h.input(id, "after cancel")
      await h.turnsEnded(id, 1)
      expectOneResultPerCall(responsesInput(h.model.last()))

      const before = h.model.calls.length
      h.model.next(callTools([{ name: "echo", args: { text: "c" } }, { name: "refuse", args: {} }, { name: "echo", args: { text: "d" } }]))
      h.input(id, "reject")
      await h.turnsEnded(id, 3)
      expect(h.model.calls).toHaveLength(before + 1)
      expect(ofType(h.events(id), "TURN_FINISHED").at(-1).outcome).toEqual({ type: "cancelled" })
      expect(toolResults(h.events(id)).slice(-3).map((result) => result.outcome)).toEqual(["success", "declined", "canceled"])
      expect(toolResults(h.events(id)).at(-1)?.content).toBe(
        "The tool call was canceled before it started because an earlier tool call was declined.",
      )
      h.model.next(say("after reject"))
      h.input(id, "after reject")
      await h.turnsEnded(id, 4)
      const items = responsesInput(h.model.last())
      expectOneResultPerCall(items)
      expect(items.filter((item) => item.type === "function_call")).toHaveLength(6)
    })
  })

  test("a restart keeps a committed result and gives the other call an interrupted one the next request carries", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "echo", args: { text: "z" } }, { name: "wait", args: {} }]))
      h.input(id, "long")
      await sessionsWithEvent(h, id, "TOOL_EXECUTION_STARTED", 2)
      await h.restart()
      expect(h.types(id).slice(-4)).toEqual(["ITEM_COMPLETED", "TOOL_EXECUTION_STARTED", "ITEM_COMPLETED", "TURN_INTERRUPTED"])
      expect(toolResults(h.events(id)).map((result) => result.content)).toEqual([
        "echoed z",
        "The tool call was interrupted by a server stop after it started; it may have had effects.",
      ])
      const [run] = runIds(h, id)
      expect(h.hub.store.conversation.turnItems(id, run!).filter((item) => item.kind === "result").map((item) => item.outcome)).toEqual([
        "success",
        "interrupted",
      ])
      h.model.next(say("back"))
      h.input(id, "again")
      await h.turnsEnded(id, 1)
      const items = responsesInput(h.model.last())
      expectOneResultPerCall(items)
      expect(items.filter((item) => item.type === "function_call_output").map((item) => item.output)).toEqual(
        toolResults(h.events(id)).map((result) => result.content),
      )
    })
  })

  test("input waiting at a server stop stays frozen until retry finishes, then drains in arrival order", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(hold(new Promise(() => {})))
      h.input(id, "first")
      await h.calls(1)
      h.input(id, "queued one", "queue")
      h.input(id, "queued two", "queue")
      await h.hub.stop()
      h.model.next(say("retried first"), say("one"), say("two"))
      await h.restart()
      expect(ofType(h.events(id), "TURN_INTERRUPTED")).toHaveLength(1)
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: true, retryReason: "interrupted" })
      expect(h.hub.store.conversation.waiting(id)).toHaveLength(2)
      h.hub.retry(id)
      await h.turnsEnded(id, 3)
      expect(inputs(h, id)).toEqual(["first", "queued one", "queued two"])
      expect(h.hub.store.conversation.waiting(id)).toEqual([])
      expect(h.hub.observe(id).execution).toMatchObject({ canRetry: false, retryReason: null })
    })
  })
})

describe("fork and rewind", () => {
  const threeTurns = async (h: AgentHarness) => {
    const id = h.create()
    for (const [index, text] of ["t1", "t2", "t3"].entries()) {
      h.model.next(say(`r${index + 1}`))
      h.input(id, text)
      await h.turnsEnded(id, index + 1)
    }
    return id
  }

  test("rewind removes the turn and later ones and reruns or replaces its input; fork copies and reconciles its identity", async () => {
    await withHarness(async (h) => {
      const id = await threeTurns(h)
      const [, second, third] = runIds(h, id)
      h.model.next(say("r2 again"))
      h.hub.rewind(id, second!, undefined, h.sender)
      await h.turnsEnded(id, 2)
      const rerun = texts(h.model.last())
      expect(rerun.slice(1, 2)).toEqual(["r1"])
      expect(headings(rerun[2]!)).toEqual(["# Rewind"])
      expect(rerun[2]).toEndWith("</developer>\n<user>\nt2\n</user>")
      // The removed turn's input and reply are gone; the seed's random session id may hold any short text.
      expect(rerun.join("\n")).not.toContain("<user>\nt3\n</user>")
      expect(rerun).not.toContain("r3")
      const evsAfterRewind = h.events(id)
      const at = evsAfterRewind.findIndex(({ event }) => event.type === "SESSION_REWOUND")
      expect(
        evsAfterRewind.slice(at, at + 5).map(({ event }) =>
          event.type === "ITEM_COMPLETED" ? `ITEM_COMPLETED:${event.item.kind}` : event.type,
        ),
      ).toEqual(["SESSION_REWOUND", "INPUT_WAITING", "ITEM_COMPLETED:developer", "ITEM_COMPLETED:user", "TURN_STARTED"])
      expect(inputs(h, id)).toEqual(["t1", "t2"])
      expect(ofType(h.events(id), "INPUT_WAITING").map((event) => event.text)).toEqual(["t1", "t2"])
      expect(h.hub.store.getTurn(id, third!)).toBeNull()
      expect(h.hub.store.conversation.turnItems(id, second!)).toEqual([])

      const [first] = runIds(h, id)
      const source = h.events(id)
      const fork = h.hub.fork(id, first!).id
      expect(fork).toMatch(/^[a-z0-9]{12}$/)
      expect(h.events(id)).toEqual(source)
      h.model.next(say("in fork"))
      h.input(fork, "fork input")

      await h.turnsEnded(fork, 2)
      const forked = texts(h.model.last())
      expect(forked[0]).toContain(`- Session id: \`${id}\``)
      expect(forked[0]).toEndWith("<user>\nt1\n</user>")
      expect(forked[1]).toBe("r1")
      expect(headings(forked[2]!)).toEqual(["# Fork"])
      expect(forked[2]).toContain(`session \`${fork}\` is a copy of session \`${id}\` through the turns above`)
      expect(forked[2]).not.toContain(h.sessionDir(fork))
      expect(forked[2]).toEndWith("<user>\nfork input\n</user>")

      const [, forkSecond] = runIds(h, fork)
      h.model.next(say("rewound in fork"))
      h.hub.rewind(fork, forkSecond!, "fork edited", h.sender)
      await h.turnsEnded(fork, 2)
      expect(headings(texts(h.model.last())[2]!)).toEqual(["# Rewind", "# Fork"])

      const open = gate()
      const before = h.model.calls.length
      h.model.next(hold(open.promise))
      h.input(id, "running")
      await h.calls(before + 1)
      const settledFork = h.hub.fork(id, undefined)
      expect(settledFork).toMatchObject({ activity: "idle" })
      expect(h.hub.isRunning(settledFork.id)).toBe(false)
      expect(h.hub.store.conversation.waiting(settledFork.id)).toEqual([])
      h.model.next(say("rewound while running"))
      await h.hub.rewind(id, first!, undefined, h.sender)
      await waitFor("the active rewind", () => (!h.hub.isRunning(id) ? true : undefined))
      open.open()
    })
  })

  test("rewind keeps the current selection unless its reconstructed input submits a new one", async () => {
    await withHarness(async (h) => {
      const id = h.create({ model: alpha })
      h.model.next(say("first"), say("second"), say("rewound"), say("rewound again"))
      h.input(id, "first")
      await h.turnsEnded(id, 1)
      h.hub.input(id, "second", "steer", h.sender, { selection: { model: { id: beta } } })
      await h.turnsEnded(id, 2)
      const [first, second] = h.hub.store.turns(id)
      expect(second).toMatchObject({ model: beta })

      await h.hub.rewind(id, first!.runId, undefined, h.sender)
      await h.turnsEnded(id, 1)
      expect(h.hub.summary(id).selection.model.id).toBe(beta)
      expect(h.hub.store.turns(id).at(-1)).toMatchObject({ model: beta })
      expect(h.model.last().model).toBe(beta)

      const rerun = h.hub.store.turns(id).at(-1)!
      await h.hub.rewind(id, rerun.runId, "rewound with alpha", h.sender, {
        selection: { model: { id: alpha } },
      })
      await h.turnsEnded(id, 1)
      expect(h.hub.summary(id).selection.model.id).toBe(alpha)
      expect(h.hub.store.turns(id).at(-1)).toMatchObject({ model: alpha })
      expect(h.model.last().model).toBe(alpha)
    })
  })

  test("reconciled notifications follow the rewind or fork that queued them, and a rewind queues no removed component again", async () => {
    await withHarness(async (h) => {
      const id = await threeTurns(h)
      const [first] = runIds(h, id)
      // A scratch loss and a timelines mismatch arrive with the next turn.
      rmSync(h.files.scratchTarget(id), { recursive: true })
      const timelines = join(h.sessionDir(id), "timelines")
      unlinkSync(timelines)
      symlinkSync(h.dir, timelines)
      h.model.next(say("r4"))
      h.input(id, "t4")
      await h.turnsEnded(id, 4)
      expect(headings(texts(h.model.last()).at(-1)!)).toEqual(["# Scratch Lost", "# Timelines Restored"])
      expect(texts(h.model.last()).at(-1)).toContain("changed outside ContextManagement: `timelines`.")

      const fork = h.hub.fork(id, first!).id
      expect(h.hub.isRunning(fork)).toBe(false)
      const copiedCalls = h.model.calls.length
      h.model.next(say("forked"))
      h.input(fork, "fork input")
      await h.calls(copiedCalls + 1)
      await waitFor("the fork turn", () => (!h.hub.isRunning(fork) ? true : undefined))
      const forked = texts(h.model.last()).at(-1)!
      expect(headings(forked)).toEqual(["# Fork", "# Scratch Lost", "# Timelines Restored"])
      expect(forked).toContain("It may hold files written later by turns no longer in your history")
      expect(forked).toContain("`timelines/` may differ from what turns in your history wrote there")
      expect(ofType(h.events(fork), "TURN_STARTED").at(-1)).toMatchObject({ cause: "user" })

      const fourth = runIds(h, id)[3]!
      h.model.next(say("r4 again"))
      h.hub.rewind(id, fourth, undefined, h.sender)
      await h.turnsEnded(id, 4)
      expect(headings(texts(h.model.last()).at(-1)!)).toEqual(["# Rewind", "# Scratch Lost", "# Timelines Restored"])
      expect(texts(h.model.last()).at(-1)).not.toContain("changed outside ContextManagement")

      // Rewinding past that rewind delivers the rewind component once and nothing it carried.
      h.model.next(say("r3 again"))
      h.hub.rewind(id, runIds(h, id)[2]!, undefined, h.sender)
      await h.turnsEnded(id, 3)
      const again = texts(h.model.last()).at(-1)!
      expect(headings(again)).toEqual(["# Rewind", "# Scratch Lost", "# Timelines Restored"])
      expect(again.match(/# Rewind/g)).toHaveLength(1)
      expect(texts(h.model.last()).join("\n").match(/# Rewind/g)).toHaveLength(1)
    })
  })

  test("a turn started by a notification alone is no rewind or fork point", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(say("r1"))
      h.input(id, "t1")
      await h.turnsEnded(id, 1)
      h.hub.store.conversation.addWaiting(
        id,
        {
          kind: "notification",
          inputId: "n1",
          component: { type: "notification", name: "test", heading: "Test", text: "# Test\n\nnote", sources: {} },
          trigger: "notification",
        },
        Date.now(),
      )
      h.model.next(say("noted"))
      h.hub.resumeWaiting()
      await h.turnsEnded(id, 2)
      const started = ofType(h.events(id), "TURN_STARTED").at(-1)
      expect(started).toMatchObject({ cause: "notification", userMessageIds: [] })
      expect(() => h.hub.rewind(id, started.runId, undefined, h.sender)).toThrow("no rewind or fork point")
      expect(() => h.hub.fork(id, started.runId)).toThrow("no rewind or fork point")
    })
  })

  test("in-flight background title generation is fenced across rewind and manual title resets", async () => {
    await withHarness(
      async (h) => {
        const id = h.create()
        const holdTitle = gate()
        h.model.next(say("first answer"), hold(holdTitle.promise, say('{"title":"Stale Generated Title"}')), say("rewound answer"))
        h.input(id, "initial question")
        await h.turnsEnded(id, 1)
        await h.calls(2)
        const firstRun = runIds(h, id)[0]!
        await h.hub.rewind(id, firstRun, "rewound question", h.sender)
        await h.turnsEnded(id, 1)
        holdTitle.open()
        await h.hub.stop()
        expect(h.hub.store.getSession(id)?.title).not.toBe("Stale Generated Title")
      },
      { autoTitle: true },
    )
    await withHarness(
      async (h) => {
        const id = h.create()
        const holdTitle = gate()
        h.model.next(say("answer"), hold(holdTitle.promise, say('{"title":"Stale Manual Reset Title"}')))
        h.input(id, "topic one")
        await h.turnsEnded(id, 1)
        await h.calls(2)
        h.hub.setTitle(id, "Manual Title", "user")
        h.hub.setTitle(id, null, "user")
        holdTitle.open()
        await h.hub.stop()
        expect(h.hub.store.getSession(id)?.title).not.toBe("Stale Manual Reset Title")
      },
      { autoTitle: true },
    )
  })
})

describe("model switching", () => {
  test("another model's turns are one transcript component without reasoning, switching back restores them, and a turn keeps its model", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "echo", args: { text: "x" } }]), say("a1", { reasoning: "alpha thinks" }))
      h.input(id, "t1")
      await h.turnsEnded(id, 1)

      h.model.next(say("b1"))
      h.hub.input(id, "t2", "steer", h.sender, { selection: { model: { id: beta } } })
      await h.turnsEnded(id, 2)
      const byBeta = h.model.last()
      expect(byBeta.model).toBe(beta)
      expect(texts(byBeta)).toHaveLength(1)
      const record = texts(byBeta)[0]!
      expect(headings(record)).toEqual(["# Session Facts", "# Transcript"])
      expect(record).toContain(`Source session: \`${id}\`; title: \`untitled\`; model: \`${alpha}\``)
      expect(record).toEndWith("</developer>\n<user>\nt2\n</user>")
      expect(developerItems(h.events(id))).toEqual([])
      expect(record).toContain("<user>\nt1\n</user>")
      expect(record).toMatch(/<tool_call name="echo" id="(call_echo_\d+)">\n\{"text":"x"\}\n<\/tool_call>\n<tool_result id="\1" outcome="success">\nechoed x\n<\/tool_result>/)
      expect(record).toContain(`<agent model_id="${alpha}">\na1\n</agent>`)
      expect(record).not.toContain("alpha thinks")
      expect(responsesInput(byBeta).some((item) => item.type === "reasoning" || item.type === "function_call")).toBe(false)

      h.model.next(say("a2"))
      h.hub.input(id, "t3", "steer", h.sender, { selection: { model: { id: alpha } } })
      await h.turnsEnded(id, 3)
      const back = h.model.last()
      const items = responsesInput(back)
      expect(items.map((item) => item.type)).toEqual([
        "message",
        "function_call",
        "function_call_output",
        "reasoning",
        "message",
        "message",
        "message",
      ])
      expect(items[3]).toMatchObject({ encrypted_content: "ENC" })
      expect(texts(back).join("\n")).toContain(`<agent model_id="${beta}">\nb1\n</agent>`)
      expect(texts(back).at(-1)).toEndWith("<user>\nt3\n</user>")

      const open = gate()
      h.model.next(hold(open.promise, callTools([{ name: "echo", args: { text: "y" } }])), say("a3"))
      const before = h.model.calls.length
      h.input(id, "t4")
      await h.calls(before + 1)
      h.hub.store.setSettings(id, {
        title: "untitled",
        model: { id: beta, temperature: null, reasoningEffort: null },
        maxCheckpointWindowSize: null,
      })
      open.open()
      await h.turnsEnded(id, 4)
      expect(h.model.calls.slice(-2).map(({ call }) => call.model)).toEqual([alpha, alpha])
    })
  })

  test("a turn's image decisions follow the model it started with", async () => {
    const picture: Tool = { namespace: null, name: "picture", permission: null,
      spec: { name: "picture", description: "Returns an image.", parameters: { type: "object" } },
      run: async () => ({
        outcome: "success",
        content: [
          { type: "text", text: "a picture" },
          { type: "image", path: "/w/p.png", mimeType: "image/png", data: "AAAA" },
        ],
      }),
    }
    await withHarness(
      async (h) => {
        const id = h.create({ model: beta })
        const open = gate()
        h.model.next(hold(open.promise, callTools([{ name: "picture", args: {} }])), say("seen"))
        h.input(id, "look")
        await h.calls(1)
        h.hub.store.setSettings(id, {
          title: "untitled",
          model: { id: alpha, temperature: null, reasoningEffort: null },
          maxCheckpointWindowSize: null,
        })
        open.open()
        await h.turnsEnded(id, 1)
        const output = responsesInput(h.model.last()).find((item) => item.type === "function_call_output")!
        expect(h.model.last().model).toBe(beta)
        expect(JSON.stringify(output.output)).toContain("input_image")

        h.model.next(say("text only"))
        h.input(id, "describe")
        await h.turnsEnded(id, 2)
        expect(h.model.last().model).toBe(alpha)
        expect(texts(h.model.last()).join("\n")).toContain("a picture\n[image: /w/p.png]")
        expect(JSON.stringify(responsesInput(h.model.last()))).not.toContain("input_image")

        h.model.next(callTools([{ name: "picture", args: {} }]), say("no image"))
        h.input(id, "look again")
        await h.turnsEnded(id, 3)
        const own = responsesInput(h.model.last()).filter((item) => item.type === "function_call_output").at(-1)!
        expect(own.output).toBe("a picture\n[image: /w/p.png]")
      },
      { tools: [...testTools(), picture], models: [{ ...agentModels[0]!, imageInput: false }, { ...agentModels[1]!, imageInput: true }] },
    )
  })
})

describe("lifetime provider usage", () => {
  test("accumulates across rewinds, excludes unmeasured calls from cache denominator, and resets rewindCount on fork", async () => {
    await withHarness(async (h) => {
      const id = h.create()

      // Turn 1: cache-reporting call (500 cached of 1_000 input).
      h.model.next(say("r1", { inputTokens: 1_000, outputTokens: 100, cachedTokens: 500, reasoningTokens: 20 }))
      h.input(id, "t1")
      await h.turnsEnded(id, 1)

      // Turn 2: model call that does NOT report cached_tokens or reasoning_tokens.
      h.model.next(say("r2", { inputTokens: 2_000, outputTokens: 200 }))
      h.input(id, "t2")
      await h.turnsEnded(id, 2)

      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 3_000,
        outputTokens: 300,
        reasoningTokens: 20,
        cachedTokens: 500,
        cacheMeasuredInputTokens: 1_000,
        modelCalls: 2,
        rewindCount: 0,
      })

      // Turn 3: another cache-reporting call (600 cached of 1_500 input).
      h.model.next(say("r3", { inputTokens: 1_500, outputTokens: 150, cachedTokens: 600, reasoningTokens: 30 }))
      h.input(id, "t3")
      await h.turnsEnded(id, 3)

      const [, second] = runIds(h, id)

      // Rewind to Turn 2: folds Turn 2 + Turn 3 into session_rewound_usage, increments rewindCount, and reruns Turn 2.
      h.model.next(say("r2-rewound", { inputTokens: 800, outputTokens: 80, cachedTokens: 400 }))
      h.hub.rewind(id, second!, undefined, h.sender)
      await h.turnsEnded(id, 2)

      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 5_300,
        outputTokens: 530,
        reasoningTokens: 50,
        cachedTokens: 1_500,
        cacheMeasuredInputTokens: 3_300,
        modelCalls: 4,
        rewindCount: 1,
      })

      // Fork through Turn 1: inherits ONLY Turn 1's usage with rewindCount: 0 (excludes parent's rewound history).
      const [first] = runIds(h, id)
      const forked = h.hub.fork(id, first!).id
      expect(h.hub.observe(forked).providerUsage).toEqual({
        inputTokens: 1_000,
        outputTokens: 100,
        reasoningTokens: 20,
        cachedTokens: 500,
        cacheMeasuredInputTokens: 1_000,
        modelCalls: 1,
        rewindCount: 0,
      })

      // Rewinding a held active turn with 0 completed model calls in the fork increments fork's rewindCount without changing parent.
      const open = gate()
      const before = h.model.calls.length
      h.model.next(hold(open.promise))
      h.input(forked, "held")
      await h.calls(before + 1)
      const heldTurn = runIds(h, forked).at(-1)!
      h.model.next(say("fork-after-rewind", { inputTokens: 400, outputTokens: 40, cachedTokens: 200 }))
      await h.hub.rewind(forked, heldTurn, "edited", h.sender)
      await waitFor("fork active rewind settled", () => (!h.hub.isRunning(forked) ? true : undefined))
      open.open()
      await h.turnsEnded(forked, 2)

      expect(h.hub.observe(forked).providerUsage).toEqual({
        inputTokens: 1_400,
        outputTokens: 140,
        reasoningTokens: 20,
        cachedTokens: 700,
        cacheMeasuredInputTokens: 1_400,
        modelCalls: 2,
        rewindCount: 1,
      })
      // Parent stays unaffected by the fork's rewind.
      expect(h.hub.observe(id).providerUsage.rewindCount).toBe(1)
    })
  })

  test("accumulates nullable and non-null token columns across consecutive rewinds", async () => {
    await withHarness(async (h) => {
      const id = h.create()

      // Retained Turn 1 (no cached or reasoning tokens).
      h.model.next(say("t1", { inputTokens: 100, outputTokens: 10 }))
      h.input(id, "t1")
      await h.turnsEnded(id, 1)

      // Rewind #1: held Turn 2 with 0 completed calls inserts all-NULL token totals, rewindCount = 1.
      const open1 = gate()
      let before = h.model.calls.length
      h.model.next(hold(open1.promise))
      h.input(id, "held-1")
      await h.calls(before + 1)
      let target = runIds(h, id).at(-1)!
      h.model.next(say("t2-a", { inputTokens: 200, outputTokens: 20 }))
      await h.hub.rewind(id, target, "t2-a", h.sender)
      await waitFor("rewind 1 settled", () => (!h.hub.isRunning(id) ? true : undefined))
      open1.open()
      await h.turnsEnded(id, 2)

      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 300,
        outputTokens: 30,
        reasoningTokens: null,
        cachedTokens: null,
        cacheMeasuredInputTokens: null,
        modelCalls: 2,
        rewindCount: 1,
      })

      // Rewind #2: held Turn 3 with 0 completed calls exercises ON CONFLICT NULL + NULL across all 5 token columns.
      const open2 = gate()
      before = h.model.calls.length
      h.model.next(hold(open2.promise))
      h.input(id, "held-2")
      await h.calls(before + 1)
      target = runIds(h, id).at(-1)!
      h.model.next(say("t3-a", { inputTokens: 50, outputTokens: 5 }))
      await h.hub.rewind(id, target, "t3-a", h.sender)
      await waitFor("rewind 2 settled", () => (!h.hub.isRunning(id) ? true : undefined))
      open2.open()
      await h.turnsEnded(id, 3)

      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 350,
        outputTokens: 35,
        reasoningTokens: null,
        cachedTokens: null,
        cacheMeasuredInputTokens: null,
        modelCalls: 3,
        rewindCount: 2,
      })

      // Rewind #3: folds Turn 2 + Turn 3 (NULL + N for input/output, NULL + NULL for reasoning/cached/measured).
      target = runIds(h, id)[1]!
      h.model.next(say("t2-b", { inputTokens: 400, outputTokens: 40, cachedTokens: 150, reasoningTokens: 25 }))
      await h.hub.rewind(id, target, "t2-b", h.sender)
      await h.turnsEnded(id, 2)

      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 750,
        outputTokens: 75,
        reasoningTokens: 25,
        cachedTokens: 150,
        cacheMeasuredInputTokens: 400,
        modelCalls: 4,
        rewindCount: 3,
      })

      // Rewind #4: folds Turn 2 (N + M for input/output, NULL + N for reasoning/cached/measured).
      target = runIds(h, id)[1]!
      h.model.next(say("t2-c", { inputTokens: 500, outputTokens: 50 }))
      await h.hub.rewind(id, target, "t2-c", h.sender)
      await h.turnsEnded(id, 2)

      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 1_250,
        outputTokens: 125,
        reasoningTokens: 25,
        cachedTokens: 150,
        cacheMeasuredInputTokens: 400,
        modelCalls: 5,
        rewindCount: 4,
      })

      // Rewind #5: held Turn 3 exercises ON CONFLICT N + NULL across all 5 token columns.
      const open3 = gate()
      before = h.model.calls.length
      h.model.next(hold(open3.promise))
      h.input(id, "held-3")
      await h.calls(before + 1)
      target = runIds(h, id).at(-1)!
      h.model.next(say("t3-b", { inputTokens: 600, outputTokens: 60, cachedTokens: 300, reasoningTokens: 35 }))
      await h.hub.rewind(id, target, "t3-b", h.sender)
      await waitFor("rewind 5 settled", () => (!h.hub.isRunning(id) ? true : undefined))
      open3.open()
      await h.turnsEnded(id, 3)

      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 1_850,
        outputTokens: 185,
        reasoningTokens: 60,
        cachedTokens: 450,
        cacheMeasuredInputTokens: 1_000,
        modelCalls: 6,
        rewindCount: 5,
      })

      // Rewind #6: folds Turn 3 (N + M across all 5 token columns).
      target = runIds(h, id)[2]!
      h.model.next(say("t3-c", { inputTokens: 80, outputTokens: 8 }))
      await h.hub.rewind(id, target, "t3-c", h.sender)
      await h.turnsEnded(id, 3)

      expect(h.hub.observe(id).providerUsage).toEqual({
        inputTokens: 1_930,
        outputTokens: 193,
        reasoningTokens: 60,
        cachedTokens: 450,
        cacheMeasuredInputTokens: 1_000,
        modelCalls: 7,
        rewindCount: 6,
      })
    })
  })
})
