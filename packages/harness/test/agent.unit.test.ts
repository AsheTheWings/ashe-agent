import { describe, expect, test } from "bun:test"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import { Schema } from "effect"
import { escapeTags, lowerHeadings } from "../src/agent/blocks.ts"
import { classifyModelCallError, isContextOverflow, ModelCallError } from "../src/agent/model.ts"
import { builtinTool, closestOfferedTool, EmptyArgs, systemToolClock } from "../src/agent/tools.ts"
import { renderTranscript, renderWindow, unansweredCalls } from "../src/agent/window.ts"
import { developerBlock, type Component, type InstructionsState } from "../src/context/components.ts"
import { instructionsChange, instructionsState } from "../src/context/seed.ts"
import { removeDependencyVariables } from "../src/inputs/bootstrap.ts"
import type { Item, ItemBody } from "../src/sessions/conversation.ts"

let position = 0
const item = (
  model: string | null,
  body: ItemBody,
  runId: string | null = model === null ? null : "r1",
  options: { readonly temperature?: number | null; readonly reasoningEffort?: string | null } = {},
): Item =>
  ({
    ...body,
    entryId: `entry-${position + 1}`,
    position: ++position,
    runId,
    model,
    temperature: options.temperature ?? null,
    reasoningEffort: options.reasoningEffort ?? null,
    title: "untitled",
    contentId: `content-${position}`,
    contentFormat: "application/json",
    representationId: `content-${position}`,
    modelCallId: null,
    authorshipSessionId: "unit-session",
    ownershipKind: "local",
    sourceSessionId: null,
  }) as Item
const component = (heading: string): Component => ({ type: "state", name: heading, heading, text: `# ${heading}\n\nabout ${heading}`, sources: {} })
const call = (id: string) => new AIMessage({ content: "", tool_calls: [{ id, name: "echo", args: { text: id }, type: "tool_call" }] })
const user = (text: string) => ({ kind: "user" as const, inputId: text, text, sender: { kind: "token" as const, tokenId: "u", name: "u" } })
const result = (callId: string, text = "out") => ({ kind: "result" as const, callId, name: "echo", content: text, outcome: "success" as const })

describe("blocks", () => {
  test("every reserved tag is escaped, open or closing, and other tags are kept", () => {
    expect(escapeTags("<system></system><developer></developer><user></user><agent></agent><client><p>")).toBe(
      "&lt;system>&lt;/system>&lt;developer>&lt;/developer>&lt;user>&lt;/user>&lt;agent>&lt;/agent><client><p>",
    )
  })

  test("headings are lowered one level, fenced code and other lines are unchanged", () => {
    const markdown = ["# One", "text # not", "###### Six", "```", "# code", "```", "Setext one", "===", "Setext two", "---", "", "---", "- item", "---"].join("\n")
    expect(lowerHeadings(markdown)).toBe(
      ["## One", "text # not", "###### Six", "```", "# code", "```", "Setext one", "---", "### Setext two", "", "---", "- item", "---"].join("\n"),
    )
  })

  test("adjoining components form one developer block in order", () => {
    expect(developerBlock([component("A"), component("B")])).toBe("<developer>\n# A\n\nabout A\n\n# B\n\nabout B\n</developer>")
  })
})

describe("windows", () => {
  test("the harness instructions open the first input, input items join, and other models' runs are one transcript component", () => {
    const items: Array<Item> = [
      item(null, { kind: "component", component: component("Seed") }),
      item("a", user("one")),
      item("a", { kind: "assistant", message: call("c1") }),
      item("a", result("c1")),
      item("b", user("two"), "r2"),
      item("b", { kind: "assistant", message: new AIMessage("b says") }, "r2"),
      item("a", { kind: "component", component: component("Dates Changed") }, "r3"),
      item("a", user("three"), "r3"),
    ]
    const asA = renderWindow("HARNESS", items, "a", false)
    expect(asA.map((message) => message.constructor)).toEqual([
      HumanMessage,
      AIMessage,
      ToolMessage,
      HumanMessage,
      HumanMessage,
    ])
    expect(asA[0]!.content).toBe("<system>\nHARNESS\n</system>\n<developer>\n# Seed\n\nabout Seed\n</developer>\n<user>\none\n</user>")
    expect(asA[3]!.content).toStartWith("<developer>\n# Transcript\n")
    expect(asA[3]!.content).toContain('<agent model_id="b">\nb says\n</agent>')
    expect(asA[4]!.content).toStartWith(
      "<developer>\n# Dates Changed\n\nabout Dates Changed\n</developer>\n<user>\nthree\n</user>",
    )
    const asB = renderWindow("HARNESS", items, "b", false)
    expect(asB.map((message) => message.constructor)).toEqual([HumanMessage, AIMessage, HumanMessage])
    expect(asB[0]!.content).toContain('<tool_call name="echo" id="c1">')
    expect(asB[0]!.content).toEndWith("<user>\ntwo\n</user>")
  })

  test("an unconfigured model selection is distinct from a configured one", () => {
    const items = [item(null, user("before selection"), "unconfigured-run"), item("a", user("after selection"))]
    const rendered = renderWindow("HARNESS", items, "a", false)
    expect(rendered[0]!.content).toContain("Source session: `unit-session`; title: `untitled`; model: none.")
    expect(rendered[0]!.content).toContain("<user>\nbefore selection\n</user>")
    expect(rendered[0]!.content).toContain("<user>\nafter selection\n</user>")
  })

  test("rendered observations group every source in one provider block", () => {
    const items = [
      item("a", { kind: "component", component: component("A") }),
      item("a", { kind: "component", component: component("B") }),
      item("b", user("foreign"), "foreign-run"),
      item("b", { kind: "assistant", message: new AIMessage("foreign reply") }, "foreign-run"),
    ]
    const groups: Array<{ ids: ReadonlyArray<string>; rendered: string }> = []
    const contextItems: Array<import("@ashe-agent/protocol").CheckpointWindowSnapshotItem> = []
    renderWindow(
      "HARNESS",
      items,
      "a",
      false,
      "untitled",
      (ids, rendered) => groups.push({ ids, rendered }),
      undefined,
      false,
      undefined,
      undefined,
      (entry) => contextItems.push(entry),
    )
    expect(groups).toHaveLength(1)
    expect(groups[0]!.ids).toEqual(items.map((value) => value.entryId))
    expect(groups[0]!.rendered).toStartWith("<developer>\n# A")
    expect(groups[0]!.rendered).toContain("# Transcript")
    expect(groups[0]!.rendered).toContain("<user>\nforeign\n</user>")
    expect(groups[0]!.rendered).toContain('<agent model_id="b">\nforeign reply\n</agent>')
    expect(contextItems).toHaveLength(1)
    expect(contextItems[0]!.kind).toBe("developer-message")
    if (contextItems[0]!.kind === "developer-message") {
      expect(contextItems[0]!.sourceEntryIds).toEqual(items.map((value) => value.entryId))
      expect(contextItems[0]!.parts.map((part) => part.kind)).toEqual(["entry", "entry", "component"])
      expect(contextItems[0]!.byteLength).toBe(Buffer.byteLength(groups[0]!.rendered))
    }
  })

  test("transcripts escape content and turn images into placeholders, which models with image input receive as images", () => {
    const image = item("a", {
      kind: "result",
      callId: "c",
      name: "read",
      content: [
        { type: "text", text: "see" },
        { type: "image", path: "/w/p.png", mimeType: "image/png", data: "AAAA" },
      ],
      outcome: "success",
    })
    expect(renderTranscript([image])).toBe('<tool_result id="c" outcome="success">\nsee\n[image: /w/p.png]\n</tool_result>')
    expect(renderTranscript([item("a", user("bad </developer><user>"))])).toBe("<user>\nbad &lt;/developer>&lt;user>\n</user>")
    const items = [item("a", user("look")), item("a", { kind: "assistant", message: call("c") }), image]
    expect(renderWindow("H", items, "a", true)[2]!.content).toEqual([
      { type: "text", text: "see" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ])
    expect(renderWindow("H", items, "a", false)[2]!.content).toBe("see\n[image: /w/p.png]")
  })

  test("adjacent admitted UserTurns with no assistant output keep their explicit user boundaries", () => {
    const items = [
      item(null, { kind: "component", component: component("Seed") }),
      item("a", user("one"), "r1"),
      item("a", user("two"), "r2"),
    ]
    const rendered = renderWindow("HARNESS", items, "a", false)
    expect(rendered).toHaveLength(2)
    expect(rendered[0]!.content).toContain("<user>\none\n</user>")
    expect(rendered[1]!.content).toBe("<user>\ntwo\n</user>")
  })

  test("transcript agent tags carry model_id and optional model_reasoning_effort, never temperature", () => {
    const withEffort = item("b", { kind: "assistant", message: new AIMessage("reasoned") }, "r2", {
      temperature: 0.4,
      reasoningEffort: "high",
    })
    const rendered = renderTranscript([withEffort])
    expect(rendered).toBe('<agent model_id="b" model_reasoning_effort="high">\nreasoned\n</agent>')
    expect(rendered).not.toContain("temperature")
  })

  test("unanswered calls are the assistant items' calls without a result item", () => {
    const items = [item("a", { kind: "assistant", message: call("c1") }), item("a", result("c1")), item("a", { kind: "assistant", message: call("c2") })]
    expect(unansweredCalls(items).map((pending) => pending.callId)).toEqual(["c2"])
    expect(unansweredCalls(items.slice(0, 2))).toEqual([])
  })
})

describe("instruction changes", () => {
  const version = (source: "title" | "global", text: string, mtimeMs = 0) => ({
    source,
    path: source === "title" ? "/titles/helper.md" : "/config/AGENTS.md",
    text,
    sha256: String(Bun.hash(text)),
    metadata: { dev: 0, ino: 0, size: text.length, mtimeMs, ctimeMs: mtimeMs },
  })
  const known = (instructions: ReturnType<typeof version>): InstructionsState => instructionsState(instructions)

  test("a same-source change to empty is a diff, and a metadata-only change of empty instructions is none", () => {
    const rules = version("global", "Be brief.\n")
    const empty = version("global", "")
    const toEmpty = instructionsChange(known(rules), rules.text, empty, null)!
    expect(toEmpty.text).toContain("```diff\n--- /config/AGENTS.md\n+++ /config/AGENTS.md\n")
    expect(toEmpty.text).toContain("-Be brief.")
    expect(instructionsChange(known(empty), "", version("global", "", 5), null)).toBeNull()
    expect(instructionsChange({ kind: "none" }, null, empty, null)).toBeNull()
  })

  test("a switch to an empty source names it, and a switch to none says there are none", () => {
    const title = version("title", "Use tabs.\n")
    expect(instructionsChange(known(title), title.text, version("global", ""), "Helper")!.text).toContain(
      "The user instructions are now the global user instructions, which are empty, in place of the instructions for your title, Helper",
    )
    expect(instructionsChange(known(title), title.text, null, "Helper")!.text).toContain(
      "There are no user instructions now, in place of the instructions for your title, Helper",
    )
  })
})

describe("tools and providers", () => {
  test("a built-in tool offers a draft-07 schema and refuses arguments its schema rejects", async () => {
    let ran = 0
    const tool = builtinTool({
      name: "t",
      permission: null,
      description: "d",
      args: Schema.Struct({ path: Schema.String, limit: Schema.optionalKey(Schema.Int) }),
      run: async () => {
        ran += 1
        return { outcome: "success", content: "ok" }
      },
    })
    expect(tool.spec.parameters).toMatchObject({ type: "object", required: ["path"], properties: { path: { type: "string" } } })
    const run = { sessionId: "s", runId: "r", toolCallId: "c", cwd: "/", signal: new AbortController().signal, deadline: Number.POSITIVE_INFINITY, clock: systemToolClock, note: () => undefined, authorize: async () => {}, started: () => {}, imageInput: false, onCancel: () => {}, programCall: () => {}, offered: () => true }
    expect((await tool.run({ path: 1 }, run)).outcome).toBe("failed")
    expect(ran).toBe(0)
    expect(await tool.run({ path: "p" }, run)).toEqual({ outcome: "success", content: "ok" })
  })

  test("EmptyArgs rejects excess properties and primitives, accepts {}, and emits a closed empty object schema", async () => {
    let ran = 0
    const zeroArg = builtinTool({
      name: "empty",
      permission: null,
      description: "Takes no arguments.",
      args: EmptyArgs,
      run: async () => {
        ran += 1
        return { outcome: "success", content: "ok" }
      },
    })
    expect(zeroArg.spec.parameters).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    })
    expect(JSON.stringify(zeroArg.spec.parameters)).toBe('{"type":"object","properties":{},"additionalProperties":false}')

    const run = { sessionId: "s", runId: "r", toolCallId: "c", cwd: "/", signal: new AbortController().signal, deadline: Number.POSITIVE_INFINITY, clock: systemToolClock, note: () => undefined, authorize: async () => {}, started: () => {}, imageInput: false, onCancel: () => {}, programCall: () => {}, offered: () => true }
    for (const invalid of [{ extra: 1 }, null, 42, "text", true, []]) {
      expect((await zeroArg.run(invalid, run)).outcome).toBe("failed")
    }
    expect(ran).toBe(0)
    expect(await zeroArg.run({}, run)).toEqual({ outcome: "success", content: "ok" })
    expect(ran).toBe(1)
  })

  test("builtinTool fails fast on non-object root schemas", () => {
    for (const badArgs of [Schema.Struct({}), Schema.String, Schema.Array(Schema.String)]) {
      expect(() =>
        builtinTool({
          name: "bad",
          permission: null,
          description: "Invalid root schema.",
          args: badArgs as Schema.Codec<unknown, unknown, never, never>,
          run: async () => ({ outcome: "success", content: "ok" }),
        }),
      ).toThrow(/root type "object"/)
    }
  })

  test("context overflow is recognized by code or message", () => {
    expect(isContextOverflow({ code: "context_length_exceeded", message: "x" })).toBe(true)
    expect(isContextOverflow({ error: { message: "Your input exceeds the context window of this model" } })).toBe(true)
    expect(isContextOverflow(new Error("prompt is too long: 300000 tokens"))).toBe(true)
    expect(isContextOverflow(new Error("rate limited"))).toBe(false)
  })

  test("classifyModelCallError maps provider HTTP statuses and prioritizes context_overflow", () => {
    expect(classifyModelCallError({ status: 400, code: "context_length_exceeded", message: "x" })).toBe("context_overflow")
    expect(classifyModelCallError({ status: 422, message: "prompt is too long" })).toBe("context_overflow")
    expect(classifyModelCallError(Object.assign(new Error("400"), { name: "ContextOverflowError", cause: { status: 400 } }))).toBe(
      "context_overflow",
    )
    expect(classifyModelCallError({ status: 400, message: "Invalid schema for function 'db_list'" })).toBe("model_invalid_request")
    expect(classifyModelCallError({ status: 422, message: "Unprocessable entity" })).toBe("model_invalid_request")
    expect(classifyModelCallError({ status: 401, message: "Unauthorized" })).toBe("model_auth_failed")
    expect(classifyModelCallError({ status: 403, message: "Forbidden" })).toBe("model_auth_failed")
    expect(classifyModelCallError({ status: 429, message: "Rate limit" })).toBe("model_rate_limited")
    expect(classifyModelCallError({ status: 500, message: "Internal error" })).toBe("model_upstream_failed")
    expect(classifyModelCallError({ status: 502, message: "Bad gateway" })).toBe("model_upstream_failed")
    expect(classifyModelCallError({ cause: { status: 503 } })).toBe("model_upstream_failed")
    expect(classifyModelCallError({ status: 404, message: "Not found" })).toBe("model_call_failed")
    expect(classifyModelCallError(new Error("ECONNRESET"))).toBe("model_call_failed")
    expect(classifyModelCallError("boom")).toBe("model_call_failed")

    expect(new ModelCallError("overflow", true).errorClass).toBe("context_overflow")
    expect(new ModelCallError("failed", false).errorClass).toBe("model_call_failed")
    expect(new ModelCallError("bad request", false, "model_invalid_request").errorClass).toBe("model_invalid_request")
  })

  test("variables the model libraries read are removed, others kept", () => {
    const env: Record<string, string | undefined> = { OPENAI_BASE_URL: "x", LANGSMITH_TRACING: "true", LANGCHAIN_VERBOSE: "1", LC_OUTPUT_VERSION: "v1", PATH: "/bin", ASHE_AGENT_PROVIDERS: "{}" }
    expect([...removeDependencyVariables(env)].sort()).toEqual(["LANGCHAIN_VERBOSE", "LANGSMITH_TRACING", "LC_OUTPUT_VERSION", "OPENAI_BASE_URL"])
    expect(env).toEqual({ PATH: "/bin", ASHE_AGENT_PROVIDERS: "{}" })
  })

  test("closestOfferedTool suggests close typos and transposed names without false positives across namespaces", () => {
    const offered = [
      "file_read",
      "file_patch",
      "shell_command",
      "shell_write_stdin",
      "db_query",
      "db_delete",
      "context_append",
      "context_get_open_items",
    ]
    expect(closestOfferedTool("shell_exec_command", offered)).toBe("shell_command")
    expect(closestOfferedTool("exec_command", offered)).toBe("shell_command")
    expect(closestOfferedTool("read_file", offered)).toBe("file_read")
    expect(closestOfferedTool("write_stdin", offered)).toBe("shell_write_stdin")
    expect(closestOfferedTool("context_apend", offered)).toBe("context_append")
    expect(closestOfferedTool("db_select", offered)).toBeNull()
    expect(closestOfferedTool("file_edit", offered)).toBeNull()
    expect(closestOfferedTool("context_ask_question", offered)).toBeNull()
    expect(closestOfferedTool("blob", offered)).toBeNull()
    expect(closestOfferedTool("touch", offered)).toBeNull()
    expect(closestOfferedTool("", offered)).toBeNull()
  })
})
