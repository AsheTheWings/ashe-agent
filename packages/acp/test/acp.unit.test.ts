import { describe, expect, test } from "bun:test"
import type { SessionEvent } from "@ashe-agent/protocol"
import {
  PERMISSION_OPTION_IDS,
  RequestError,
  buildPermissionOptions,
  createToolStreamTracker,
  formatQuestionsForMessage,
  formatToolTitle,
  mapPermissionOutcome,
  mapSessionEventToUpdates,
  parseToolArgs,
  promptBlocksToInput,
  toolKindForName,
} from "../src/index.ts"

const ev = (seq: number, event: SessionEvent["event"]): SessionEvent => ({
  sessionId: "sess-1",
  seq,
  timestamp: 1_700_000_000_000 + seq * 10,
  event,
})

describe("promptBlocksToInput", () => {
  test("converts text, embedded text/blob resources, resource links, and images", () => {
    const pngBytes = Buffer.from("fake-png-bytes").toString("base64")
    const blobBytes = Buffer.from("pdf-payload").toString("base64")
    const converted = promptBlocksToInput([
      { type: "text", text: "Review this file." },
      {
        type: "resource",
        resource: { uri: "file:///app/main.ts", mimeType: "text/typescript", text: "export const x = 1" },
      },
      {
        type: "resource_link",
        name: "spec",
        title: "API Spec",
        uri: "file:///app/spec.md",
        description: "v1 schema",
      },
      { type: "image", data: pngBytes, mimeType: "image/png", uri: "file:///tmp/screen.png?version=2#top" },
      { type: "resource", resource: { uri: "file:///app/doc.pdf#page=1", mimeType: "application/pdf", blob: blobBytes } },
      { type: "image", data: pngBytes, mimeType: "image/png", uri: "file:///" },
    ])

    expect(converted.text).toContain("Review this file.")
    expect(converted.text).toContain('<resource uri="file:///app/main.ts" mimeType="text/typescript">\nexport const x = 1\n</resource>')
    expect(converted.text).toContain("[Resource: API Spec (file:///app/spec.md) — v1 schema]")
    expect(converted.attachments).toHaveLength(3)
    expect(converted.attachments[0]!.fileName).toBe("screen.png")
    expect(converted.attachments[0]!.mediaType).toBe("image/png")
    expect(Buffer.from(converted.attachments[0]!.bytes).toString("utf8")).toBe("fake-png-bytes")
    expect(converted.attachments[1]!.fileName).toBe("doc.pdf")
    expect(converted.attachments[1]!.mediaType).toBe("application/pdf")
    expect(Buffer.from(converted.attachments[1]!.bytes).toString("utf8")).toBe("pdf-payload")
    expect(converted.attachments[2]!.fileName).toBe("image-6.png")
  })

  test("rejects empty prompts, unsupported audio blocks, and malformed base64", () => {
    expect(() => promptBlocksToInput([])).toThrow(RequestError)
    expect(() => promptBlocksToInput([{ type: "text", text: "   \n  " }])).toThrow(RequestError)
    expect(() => promptBlocksToInput([{ type: "audio", data: "AAAA", mimeType: "audio/wav" }])).toThrow(RequestError)
    expect(() => promptBlocksToInput([{ type: "image", data: "not-valid-base64!", mimeType: "image/png" }])).toThrow(
      RequestError,
    )
    expect(() => promptBlocksToInput([{ type: "image", data: "", mimeType: "image/png" }])).toThrow(RequestError)
  })
})

describe("tool and permission mapping helpers", () => {
  test("maps built-in tool names to ACP kinds and concise titles", () => {
    expect(toolKindForName("file_read")).toBe("read")
    expect(toolKindForName("session_list")).toBe("read")
    expect(toolKindForName("db_list")).toBe("read")
    expect(toolKindForName("db_schema")).toBe("read")
    expect(toolKindForName("file_patch")).toBe("edit")
    expect(toolKindForName("db_delete")).toBe("delete")
    expect(toolKindForName("web_search")).toBe("search")
    expect(toolKindForName("db_query")).toBe("search")
    expect(toolKindForName("web_fetch")).toBe("fetch")
    expect(toolKindForName("shell_command")).toBe("execute")
    expect(toolKindForName("shell_write_stdin")).toBe("execute")
    expect(toolKindForName("execute")).toBe("execute")
    expect(toolKindForName("db_execute")).toBe("execute")
    expect(toolKindForName("context_append")).toBe("think")
    expect(toolKindForName("skill")).toBe("think")
    expect(toolKindForName("custom_mcp_tool")).toBe("other")

    expect(parseToolArgs("")).toEqual({})
    expect(parseToolArgs('{"cmd":"pytest -q"}')).toEqual({ cmd: "pytest -q" })
    expect(parseToolArgs("{bad")).toEqual({ raw: "{bad" })

    expect(formatToolTitle("shell_command", { cmd: "bun   test\npackages/acp" })).toBe("shell_command: bun test packages/acp")
    expect(formatToolTitle("file_read", { path: "/app/src/index.ts" })).toBe("file_read: /app/src/index.ts")
    expect(formatToolTitle("file_read", { path: ["src/a.ts", "src/b.ts"] })).toBe("file_read: src/a.ts, src/b.ts")
    expect(formatToolTitle("skill", { name: "testing" })).toBe("skill: testing")
    expect(formatToolTitle("db_query", { sql: "SELECT * FROM items" })).toBe("db_query: SELECT * FROM items")
    expect(formatToolTitle("shell_command", { cmd: "x".repeat(120) }).length).toBeLessThanOrEqual("shell_command: ".length + 80)
    expect(formatToolTitle("custom", {})).toBe("custom")
  })

  test("formats clarifying questions and maps permission options and outcomes", () => {
    const rendered = formatQuestionsForMessage({
      questionSetId: "qs-1",
      feedback: "Need one clarification before editing.",
      questions: [
        {
          id: "q1",
          header: "Storage",
          question: "Which engine should hold session metrics?",
          options: [
            { label: "SQLite", description: "Embedded single-file store" },
            { label: "Postgres", description: "External relational server" },
          ],
        },
      ],
    })
    expect(rendered).toContain("Need one clarification before editing.")
    expect(rendered).toContain("**Storage:** Which engine should hold session metrics?")
    expect(rendered).toContain("1. **SQLite** — Embedded single-file store")
    expect(rendered).toContain("2. **Postgres** — External relational server")
    expect(formatQuestionsForMessage({ questions: [] })).toContain("clarifying question")

    const options = buildPermissionOptions({ permission: "shell_command", subjects: ["rm -rf"], patterns: ["*"] })
    expect(options.map((o) => [o.optionId, o.kind])).toEqual([
      [PERMISSION_OPTION_IDS.once, "allow_once"],
      [PERMISSION_OPTION_IDS.always, "allow_always"],
      [PERMISSION_OPTION_IDS.reject, "reject_once"],
    ])
    expect(mapPermissionOutcome({ outcome: { outcome: "selected", optionId: PERMISSION_OPTION_IDS.once } })).toBe("once")
    expect(mapPermissionOutcome({ outcome: { outcome: "selected", optionId: PERMISSION_OPTION_IDS.always } })).toBe("always")
    expect(mapPermissionOutcome({ outcome: { outcome: "selected", optionId: PERMISSION_OPTION_IDS.reject } })).toBe("reject")
    expect(mapPermissionOutcome({ outcome: { outcome: "selected", optionId: "unknown" } })).toBe("reject")
    expect(mapPermissionOutcome({ outcome: { outcome: "cancelled" } })).toBe("reject")
  })
})

const authorship = { sessionId: "s1", title: "untitled", model: { id: "m", temperature: null, reasoningEffort: null } } as const
const ownership = { kind: "local" } as const

describe("mapSessionEventToUpdates", () => {
  test("translates text, reasoning, tool lifecycle, and replay user messages", () => {
    const tracker = createToolStreamTracker()

    const userEvent = ev(1, {
      type: "ITEM_COMPLETED",
      item: {
        id: "in-1",
        contentId: "c-in-1",
        position: 1,
        turnId: "t1",
        authorship,
        ownership,
        createdAt: 1,
        kind: "user",
        inputId: "in-1",
        sender: { kind: "token", tokenId: "t1", name: "acp" },
        parts: [{ kind: "text", text: "hello" }],
      },
    })
    expect(mapSessionEventToUpdates(userEvent, tracker)).toEqual([])
    expect(mapSessionEventToUpdates(userEvent, tracker, { includeUserMessages: true })).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" }, messageId: "in-1" },
    ])

    expect(
      mapSessionEventToUpdates(
        ev(2, {
          type: "ITEM_STARTED",
          item: {
            id: "r1",
            contentId: null,
            position: null,
            turnId: "t1",
            authorship,
            ownership,
            createdAt: 2,
            kind: "reasoning",
            modelCallId: "m1",
            text: "",
          },
        }),
        tracker,
      ),
    ).toEqual([])
    expect(
      mapSessionEventToUpdates(ev(2, { type: "ITEM_DELTA", modelCallId: "m1", itemId: "r1", field: "reasoning", delta: "plan" }), tracker),
    ).toEqual([{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" }, messageId: "r1" }])

    expect(
      mapSessionEventToUpdates(
        ev(3, {
          type: "ITEM_STARTED",
          item: {
            id: "it-tc-1",
            contentId: null,
            position: null,
            turnId: "t1",
            authorship,
            ownership,
            createdAt: 3,
            kind: "tool",
            tool: {
              id: "tc-1",
              modelCallId: "m1",
              providerCallId: "tc-1",
              parentInvocationId: null,
              name: "shell_command",
              arguments: { id: "a-tc-1", kind: "structured", value: "" },
              startedAt: null,
              settledAt: null,
              outcome: null,
              result: null,
              captures: [],
            },
          },
        }),
        tracker,
      ),
    ).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "shell_command",
        name: "shell_command",
        kind: "execute",
        status: "pending",
      },
    ])

    expect(
      mapSessionEventToUpdates(ev(4, { type: "ITEM_DELTA", modelCallId: "m1", itemId: "it-tc-1", field: "tool_args", delta: '{"cmd":"echo hi"}' }), tracker),
    ).toEqual([])

    expect(
      mapSessionEventToUpdates(
        ev(5, {
          type: "ITEM_COMPLETED",
          item: {
            id: "it-tc-1",
            contentId: "c-tc-1",
            position: 2,
            turnId: "t1",
            authorship,
            ownership,
            createdAt: 5,
            kind: "tool",
            tool: {
              id: "tc-1",
              modelCallId: "m1",
              providerCallId: "tc-1",
              parentInvocationId: null,
              name: "shell_command",
              arguments: { id: "a-tc-1", kind: "structured", value: { cmd: "echo hi" } },
              startedAt: null,
              settledAt: null,
              outcome: null,
              result: null,
              captures: [],
            },
          },
        }),
        tracker,
      ),
    ).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        title: "shell_command: echo hi",
        status: "in_progress",
        rawInput: { cmd: "echo hi" },
      },
    ])

    // Duplicate TOOL_EXECUTION_STARTED after committed tool call does not re-emit
    expect(
      mapSessionEventToUpdates(ev(6, { type: "TOOL_EXECUTION_STARTED", modelCallId: "m1", toolCallId: "tc-1" }), tracker),
    ).toEqual([])

    expect(
      mapSessionEventToUpdates(
        ev(7, {
          type: "ITEM_COMPLETED",
          item: {
            id: "it-tc-1",
            contentId: "c-tc-1",
            position: 2,
            turnId: "t1",
            authorship,
            ownership,
            createdAt: 7,
            kind: "tool",
            tool: {
              id: "tc-1",
              modelCallId: "m1",
              providerCallId: "tc-1",
              parentInvocationId: null,
              name: "shell_command",
              arguments: { id: "a-tc-1", kind: "structured", value: { cmd: "echo hi" } },
              startedAt: 6,
              settledAt: 7,
              outcome: "success",
              result: {
                content: [{ id: "rt-1", kind: "text", text: "hi\n" }],
                structured: null,
              },
              captures: [],
            },
          },
        }),
        tracker,
      ),
    ).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "hi\n" } }],
        rawOutput: { outcome: "success", content: "hi\n" },
      },
    ])

    // Failed result without prior committed tool call still includes parsed rawInput and failed status
    mapSessionEventToUpdates(
      ev(8, {
        type: "ITEM_STARTED",
        item: {
          id: "it-tc-2",
          contentId: null,
          position: null,
          turnId: "t1",
          authorship,
          ownership,
          createdAt: 8,
          kind: "tool",
          tool: {
            id: "tc-2",
            modelCallId: "m1",
            providerCallId: "tc-2",
            parentInvocationId: null,
            name: "file_read",
            arguments: { id: "a-tc-2", kind: "structured", value: "" },
            startedAt: null,
            settledAt: null,
            outcome: null,
            result: null,
            captures: [],
          },
        },
      }),
      tracker,
    )
    mapSessionEventToUpdates(ev(9, { type: "ITEM_DELTA", modelCallId: "m1", itemId: "it-tc-2", field: "tool_args", delta: '{"path":"/nope"}' }), tracker)
    expect(
      mapSessionEventToUpdates(
        ev(10, {
          type: "ITEM_COMPLETED",
          item: {
            id: "it-tc-2",
            contentId: "c-tc-2",
            position: 3,
            turnId: "t1",
            authorship,
            ownership,
            createdAt: 10,
            kind: "tool",
            tool: {
              id: "tc-2",
              modelCallId: "m1",
              providerCallId: "tc-2",
              parentInvocationId: null,
              name: "file_read",
              arguments: { id: "a-tc-2", kind: "structured", value: { path: "/nope" } },
              startedAt: 9,
              settledAt: 10,
              outcome: "failed",
              result: {
                content: [{ id: "rt-2", kind: "text", text: "ENOENT" }],
                structured: null,
              },
              captures: [],
            },
          },
        }),
        tracker,
      ),
    ).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-2",
        title: "file_read: /nope",
        rawInput: { path: "/nope" },
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "ENOENT" } }],
        rawOutput: { outcome: "failed", content: "ENOENT" },
      },
    ])

    expect(
      mapSessionEventToUpdates(ev(11, { type: "ITEM_DELTA", modelCallId: "m1", itemId: "a1", field: "text", delta: "" }), tracker),
    ).toEqual([])
    expect(
      mapSessionEventToUpdates(ev(12, { type: "ITEM_DELTA", modelCallId: "m1", itemId: "a1", field: "text", delta: "Done." }), tracker),
    ).toEqual([{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." }, messageId: "a1" }])
  })
})
