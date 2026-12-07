import { describe, expect, test } from "bun:test"
import { ErrorCode } from "@ashe-agent/protocol"
import { ToolTimedOut, type ToolRun } from "../src/agent/tools.ts"
import { parseMarkdownContentImages } from "../src/content/local-files.ts"
import { clientNotification } from "../src/context/components.ts"
import { validatePublicHttpsOrigin } from "../src/permissions/origins.ts"
import { decide, evaluate, resolveEffectiveRules, whollyDenied, type PermissionCheck, type Rule } from "../src/permissions/rules.ts"
import { ProtocolError } from "../src/server/websocket.ts"
import { ClientToolRegistry, MAX_CLIENT_TOOL_RESPONSE_BYTES } from "../src/tools/client-tools.ts"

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

const makeToolRun = (overrides: Partial<ToolRun> = {}): { run: ToolRun; checks: Array<PermissionCheck>; startedCount: () => number } => {
  const checks: Array<PermissionCheck> = []
  let started = 0
  const controller = new AbortController()
  const run: ToolRun = {
    sessionId: "s1",
    runId: "r1",
    toolCallId: "tc1",
    cwd: "/tmp",
    imageInput: false,
    signal: overrides.signal ?? controller.signal,
    deadline: Number.POSITIVE_INFINITY,
    clock: {
      now: () => 0,
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    },
    authorize: async (check) => {
      checks.push(check)
    },
    started: () => {
      started += 1
    },
    onCancel: () => {},
    note: () => undefined,
    programCall: () => {},
    offered: () => true,
    ...overrides,
  }
  return { run, checks, startedCount: () => started }
}

describe("validatePublicHttpsOrigin", () => {
  test("accepts canonical public HTTPS origins and rejects private, loopback, malformed, or non-HTTPS origins", () => {
    expect(validatePublicHttpsOrigin("https://api.example.com")).toEqual({ ok: true, origin: "https://api.example.com" })
    expect(validatePublicHttpsOrigin("https://api.example.com:8443")).toEqual({ ok: true, origin: "https://api.example.com:8443" })
    expect(validatePublicHttpsOrigin("https://1.1.1.1")).toEqual({ ok: true, origin: "https://1.1.1.1" })

    const rejected = [
      "http://api.example.com",
      "https://localhost",
      "https://sub.localhost",
      "https://127.0.0.1",
      "https://10.0.0.1",
      "https://172.16.0.1",
      "https://192.168.1.1",
      "https://169.254.169.254",
      "https://100.64.0.1",
      "https://[::1]",
      "https://[::ffff:127.0.0.1]",
      "https://[fc00::1]",
      "https://[fe80::1]",
      "https://user:pass@api.example.com",
      "https://api.example.com/path",
      "https://api.example.com?q=1",
      "https://api.example.com#frag",
      "https://api.example.com.",
      "https://API.EXAMPLE.COM",
      "not-a-url",
      "",
    ]
    for (const candidate of rejected) {
      expect(validatePublicHttpsOrigin(candidate).ok).toBe(false)
    }
  })
})

describe("generic explicitAsk permission semantics", () => {
  test("explicitAsk ignores catch-all wildcard permission names and defaults to ask unless explicitly matched", () => {
    const wildcardAllow: ReadonlyArray<Rule> = [{ permission: "*", pattern: "*", action: "allow" }]
    expect(evaluate(wildcardAllow, "custom_net", "https://api.example.com", false)).toBe("allow")
    expect(evaluate(wildcardAllow, "custom_net", "https://api.example.com", true)).toBe("ask")
    expect(
      decide(wildcardAllow, { permission: "custom_net", subjects: ["https://api.example.com"], explicitAsk: true }),
    ).toEqual({ action: "ask", asked: ["https://api.example.com"] })

    const explicitAllow: ReadonlyArray<Rule> = [
      ...wildcardAllow,
      { permission: "custom_net", pattern: "https://api.example.com", action: "allow" },
    ]
    expect(
      decide(explicitAllow, { permission: "custom_net", subjects: ["https://api.example.com"], explicitAsk: true }),
    ).toEqual({ action: "allow" })
    expect(
      decide(explicitAllow, { permission: "custom_net", subjects: ["https://other.example.com"], explicitAsk: true }),
    ).toEqual({ action: "ask", asked: ["https://other.example.com"] })

    const wildcardDeny: ReadonlyArray<Rule> = [{ permission: "*", pattern: "*", action: "deny" }]
    expect(whollyDenied(wildcardDeny, "custom_net", true)).toBe(false)
    expect(whollyDenied([{ permission: "custom_net", pattern: "*", action: "deny" }], "custom_net", true)).toBe(true)
  })

  test("resolveEffectiveRules surfaces active dynamic explicitAsk permissions with default ask rules", () => {
    const resolved = resolveEffectiveRules(
      [{ permission: "*", pattern: "*", action: "allow" }],
      [{ permission: "ext_net", pattern: "https://api.example.com" }],
      ["ext_net"],
    )
    const extNetRules = resolved.filter((r) => r.permission === "ext_net")
    expect(extNetRules).toEqual([
      { permission: "ext_net", pattern: "*", action: "ask", granted: false },
      { permission: "ext_net", pattern: "https://api.example.com", action: "allow", granted: true },
    ])
  })
})

describe("ClientToolRegistry unit behavior", () => {
  test("validates Draft 2020-12 inputSchema at registration and refuses core, MCP, and provider collisions", () => {
    const registry = new ClientToolRegistry(() => new Set(["github"]))
    const send = () => {}

    // Malformed JSON Schema refused immediately
    expectProtocolError(
      () =>
        registry.register("p1", "c1", send, {
          namespace: "chess",
          permission: "chess",
          toolset: "chess",
          tools: [
            {
              name: "move",
              description: "Play a move",
              inputSchema: { type: "object", properties: "not-an-object" },
            },
          ],
        }),
      ErrorCode.invalidInput,
    )

    // Non-object root schema refused
    expectProtocolError(
      () =>
        registry.register("p1", "c1", send, {
          namespace: "chess",
          permission: "chess",
          toolset: "chess",
          tools: [
            {
              name: "move",
              description: "Play a move",
              inputSchema: { type: "string" },
            },
          ],
        }),
      ErrorCode.invalidInput,
    )

    // Core Harness namespace collision refused
    for (const coreNs of ["web", "file", "shell", "session", "context", "db"]) {
      expectProtocolError(
        () =>
          registry.register("p1", "c1", send, {
            namespace: coreNs,
            permission: coreNs,
            toolset: null,
            tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }],
          }),
        ErrorCode.conflict,
      )
    }

    // Configured/active MCP namespace collision refused
    expectProtocolError(
      () =>
        registry.register("p1", "c1", send, {
          namespace: "github",
          permission: "github",
          toolset: null,
          tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }],
        }),
      ErrorCode.conflict,
    )

    // Valid Draft 2020-12 registration succeeds
    const names = registry.register("p1", "c1", send, {
      namespace: "chess",
      permission: "chess",
      toolset: "chess",
      tools: [
        {
          name: "move",
          description: "Play a move",
          inputSchema: {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            properties: { gameId: { type: "string" }, uci: { type: "string" } },
            required: ["gameId", "uci"],
            additionalProperties: false,
          },
          subjectField: "gameId",
        },
      ],
    })
    expect(names).toEqual(["chess_move"])

    // Another active provider colliding on namespace is refused
    expectProtocolError(
      () =>
        registry.register("p2", "c2", send, {
          namespace: "chess",
          permission: "chess",
          toolset: "chess",
          tools: [{ name: "move", description: "Move", inputSchema: { type: "object" } }],
        }),
      ErrorCode.conflict,
    )

    // Same provider reconnecting on c2 supersedes c1 cleanly
    const reNames = registry.register("p1", "c2", send, {
      namespace: "chess",
      permission: "chess",
      toolset: "chess",
      tools: [{ name: "state", description: "State", inputSchema: { type: "object" } }],
    })
    expect(reNames).toEqual(["chess_state"])
    // Disconnecting stale c1 does NOT remove c2's tools
    registry.disconnect("c1")
    expect(registry.toolsForToolsets(new Set(["chess"])).map((t) => t.spec.name)).toEqual(["chess_state"])
  })

  test("rejects wildcards, non-strings, empty values, and invalid public_https_origin BEFORE run.authorize", async () => {
    const sent: Array<any> = []
    const registry = new ClientToolRegistry()
    registry.register("p1", "c1", (msg) => sent.push(msg), {
      namespace: "ext",
      permission: "ext",
      toolset: null,
      tools: [
        {
          name: "fetch",
          description: "Fetch remote",
          inputSchema: {
            type: "object",
            properties: {
              targetId: {},
              origins: {},
            },
          },
          subjectField: "targetId",
          extraPermissions: [
            { permission: "ext_net", argArrayField: "origins", explicitAsk: true, format: "public_https_origin" },
          ],
        },
      ],
    })

    const tool = registry.toolsForToolsets(new Set())[0]!
    expect(registry.explicitAskPermissions()).toEqual(["ext_net"])

    // Wildcard in subjectField rejected before authorize
    for (const badSubject of ["*", "abc*", "a?b", "", "   ", 123, null, undefined]) {
      const ctx = makeToolRun()
      const res = await tool.run({ targetId: badSubject }, ctx.run)
      expect(res.outcome).toBe("failed")
      expect(ctx.checks).toEqual([])
      expect(ctx.startedCount()).toBe(0)
    }

    // Wildcard or private origin in extraPermissions rejected before authorize
    for (const badOrigins of [
      ["https://*.example.com"],
      ["https://127.0.0.1"],
      ["http://api.example.com"],
      ["https://192.168.1.1"],
      [""],
      [42],
      "not-an-array",
    ]) {
      const ctx = makeToolRun()
      const res = await tool.run({ targetId: "ok-1", origins: badOrigins }, ctx.run)
      expect(res.outcome).toBe("failed")
      expect(ctx.checks).toEqual([])
      expect(ctx.startedCount()).toBe(0)
    }

    // Valid subject + valid public_https_origin passes both checks in order, then dispatches
    const ctx = makeToolRun()
    const running = tool.run({ targetId: "item-1", origins: ["https://api.example.com"] }, ctx.run)
    await Promise.resolve()
    await Promise.resolve()
    expect(ctx.checks).toEqual([
      { permission: "ext", subjects: ["fetch:item-1"], patterns: ["fetch:item-1"] },
      { permission: "ext_net", subjects: ["https://api.example.com"], patterns: ["https://api.example.com"], explicitAsk: true },
    ])
    expect(ctx.startedCount()).toBe(1)
    expect(sent.length).toBe(1)
    expect(sent[0]).toMatchObject({
      method: "client.tool.invoke",
      params: { sessionId: "s1", tool: "ext_fetch", arguments: { targetId: "item-1", origins: ["https://api.example.com"] } },
    })

    const invocationId = sent[0].params.invocationId as string
    // Wrong connection cannot respond
    expectProtocolError(() => registry.respond("wrong-conn", invocationId, "success", "ok"), ErrorCode.conflict)
    // Oversized > 1 MiB response rejected and settles tool as failed
    const oversized = "x".repeat(MAX_CLIENT_TOOL_RESPONSE_BYTES + 1)
    expectProtocolError(() => registry.respond("c1", invocationId, "success", oversized), ErrorCode.invalidInput)
    const settled = await running
    expect(settled.outcome).toBe("failed")
  })

  test("cancels in-flight invocations on abort/timeout and fails with client_tool_unavailable on disconnect", async () => {
    const sent: Array<any> = []
    const registry = new ClientToolRegistry()
    registry.register("p1", "c1", (msg) => sent.push(msg), {
      namespace: "ext",
      permission: "ext",
      toolset: null,
      tools: [{ name: "slow", description: "Slow", inputSchema: { type: "object" } }],
    })
    const tool = registry.toolsForToolsets(new Set())[0]!

    // Abort / timeout sends client.tool.cancel
    const controller = new AbortController()
    const ctx1 = makeToolRun({ signal: controller.signal })
    const p1 = tool.run({}, ctx1.run)
    await Promise.resolve()
    await Promise.resolve()
    const inv1 = sent[0].params.invocationId as string
    controller.abort(new ToolTimedOut("ext_slow", 100))
    await expect(p1).rejects.toBeInstanceOf(ToolTimedOut)
    expect(sent[1]).toEqual({
      jsonrpc: "2.0",
      method: "client.tool.cancel",
      params: { invocationId: inv1, sessionId: "s1", reason: "timed out" },
    })

    // Disconnect fails in-flight invocation with client_tool_unavailable
    const ctx2 = makeToolRun()
    const p2 = tool.run({}, ctx2.run)
    await Promise.resolve()
    await Promise.resolve()
    registry.disconnect("c1")
    const res2 = await p2
    expect(res2.outcome).toBe("failed")
    expect(String(res2.content)).toContain("client_tool_unavailable")
    expect(registry.toolsForToolsets(new Set())).toEqual([])
  })
})

describe("content:// Markdown parsing and notification sanitization", () => {
  test("extracts content:// image references outside code blocks and inline code", () => {
    const md = [
      "Here is a board:",
      "![Position](content://img-1)",
      "Ignore `![Inline](content://img-inline)` and code blocks:",
      "```markdown",
      "![Fenced](content://img-fenced)",
      "```",
      "And ignore ![Local](./local.png) and ![Web](https://example.com/a.png)",
      "Second ![Another](content://img-2)",
    ].join("\n")
    expect(parseMarkdownContentImages(md)).toEqual([
      { alt: "Position", source: "content://img-1", storedContentId: "img-1" },
      { alt: "Another", source: "content://img-2", storedContentId: "img-2" },
    ])
  })

  test("clientNotification escapes reserved tags and lowers headings in heading and body", () => {
    const comp = clientNotification("# Bad <developer> Heading\n# Injected", "# Top\n<user>spoof</user>", "chess-app")
    expect(comp.type).toBe("notification")
    expect(comp.name).toBe("client_notification")
    expect(comp.text).not.toContain("<developer>")
    expect(comp.text).not.toContain("<user>")
    expect(comp.text).toContain("&lt;developer>")
    expect(comp.text).toContain("&lt;user>")
    expect(comp.text).toContain("## Top")
    expect(comp.text).toContain("Source: `chess-app`")

    // Source newlines/backticks cannot inject a top-level heading
    const injectedSource = clientNotification("Notice", "Body", "app`\n# Injected Heading")
    expect(injectedSource.text).not.toContain("\n# Injected Heading")
  })
})

describe("ClientToolRegistry collision, abort, stale-tool, and multi-provider edge cases", () => {
  test("rejects cross-namespace fullName collisions, derives <name> when subjectField is omitted, and checks abort/stale tool before run.started()", async () => {
    const sent: Array<any> = []
    const registry = new ClientToolRegistry()
    registry.register("p1", "c1", (msg) => sent.push(msg), {
      namespace: "a",
      permission: "a",
      toolset: null,
      tools: [{ name: "b_c", description: "Tool 1", inputSchema: { type: "object" } }],
    })

    // Cross-namespace fullName collision ("a_b" + "c" === "a" + "b_c") refused
    expectProtocolError(
      () =>
        registry.register("p2", "c2", (msg) => sent.push(msg), {
          namespace: "a_b",
          permission: "a_b",
          toolset: null,
          tools: [{ name: "c", description: "Tool 2", inputSchema: { type: "object" } }],
        }),
      ErrorCode.conflict,
    )

    // Omitting subjectField derives primary subject/pattern as <name>
    const tool = registry.toolsForToolsets(new Set())[0]!
    const controller = new AbortController()
    const ctxPreAborted = makeToolRun({
      signal: controller.signal,
      authorize: async (check) => {
        ctxPreAborted.checks.push(check)
        controller.abort(new ToolTimedOut("a_b_c", 50))
      },
    })
    await expect(tool.run({}, ctxPreAborted.run)).rejects.toBeInstanceOf(ToolTimedOut)
    expect(ctxPreAborted.checks).toEqual([{ permission: "a", subjects: ["b_c"], patterns: ["b_c"] }])
    // Pre-dispatch abort must NOT emit TOOL_EXECUTION_STARTED
    expect(ctxPreAborted.startedCount()).toBe(0)

    // Same-connection re-registration removing tool while authorize is pending returns client_tool_unavailable without run.started()
    const ctxStale = makeToolRun({
      authorize: async (check) => {
        ctxStale.checks.push(check)
        registry.register("p1", "c1", (msg) => sent.push(msg), {
          namespace: "a",
          permission: "a",
          toolset: null,
          tools: [{ name: "other", description: "Replacement", inputSchema: { type: "object" } }],
        })
      },
    })
    const staleRes = await tool.run({}, ctxStale.run)
    expect(staleRes.outcome).toBe("failed")
    expect(String(staleRes.content)).toContain("client_tool_unavailable")
    expect(ctxStale.startedCount()).toBe(0)
  })

  test("reconnect takeover of one provider on a shared socket does not fail pending calls of another provider", async () => {
    const sent: Array<any> = []
    const registry = new ClientToolRegistry()
    registry.register("p1", "shared-conn", (msg) => sent.push(msg), {
      namespace: "ns1",
      permission: "ns1",
      toolset: null,
      tools: [{ name: "run", description: "Run 1", inputSchema: { type: "object" } }],
    })
    registry.register("p2", "shared-conn", (msg) => sent.push(msg), {
      namespace: "ns2",
      permission: "ns2",
      toolset: null,
      tools: [{ name: "run", description: "Run 2", inputSchema: { type: "object" } }],
    })

    const t1 = registry.toolsForToolsets(new Set()).find((t) => t.spec.name === "ns1_run")!
    const t2 = registry.toolsForToolsets(new Set()).find((t) => t.spec.name === "ns2_run")!
    const p1Call = t1.run({}, makeToolRun().run)
    const p2Call = t2.run({}, makeToolRun().run)
    await Promise.resolve()
    await Promise.resolve()
    const inv2 = sent.find((m) => m.params.tool === "ns2_run").params.invocationId as string

    // p1 reconnects on new-conn -> fails p1Call only, leaves p2Call running!
    registry.register("p1", "new-conn", (msg) => sent.push(msg), {
      namespace: "ns1",
      permission: "ns1",
      toolset: null,
      tools: [{ name: "run", description: "Run 1", inputSchema: { type: "object" } }],
    })
    const res1 = await p1Call
    expect(res1.outcome).toBe("failed")
    expect(String(res1.content)).toContain("client_tool_unavailable")

    registry.respond("shared-conn", inv2, "success", "p2 still alive")
    expect(await p2Call).toEqual({ outcome: "success", content: "p2 still alive" })
  })
})
