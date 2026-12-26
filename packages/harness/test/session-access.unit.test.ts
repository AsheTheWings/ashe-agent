import { describe, expect, test } from "bun:test"
import type { NamespaceHealth } from "@ashe-agent/protocol"
import type { Tool } from "../src/agent/tools.ts"
import { computeSessionAccessSnapshot } from "../src/permissions/access.ts"
import { resolveEffectiveRules } from "../src/permissions/rules.ts"

const stubTool = (input: {
  namespace: string | null
  name: string
  permission: string | null
  codemode?: boolean
  extraPermissions?: ReadonlyArray<string>
}): Tool => ({
  namespace: input.namespace,
  name: input.name,
  permission: input.permission,
  ...(input.codemode ? { codemode: true } : {}),
  ...(input.extraPermissions ? { extraPermissions: input.extraPermissions } : {}),
  spec: {
    name: input.namespace === null ? input.name : `${input.namespace}_${input.name}`,
    description: `${input.name} description`,
    parameters: { type: "object", properties: {} },
  },
  run: async () => ({ outcome: "success", content: "ok" }),
})

describe("computeSessionAccessSnapshot", () => {
  test("groups direct and codemode namespaces, excludes internal unchecked tools, and surfaces capabilities/skills/health", () => {
    const tools: ReadonlyArray<Tool> = [
      stubTool({ namespace: "file", name: "read", permission: "read", extraPermissions: ["memory"] }),
      stubTool({ namespace: "file", name: "patch", permission: "edit", extraPermissions: ["memory"] }),
      stubTool({ namespace: "shell", name: "exec", permission: "shell" }),
      stubTool({ namespace: "shell", name: "write_stdin", permission: null }),
      stubTool({ namespace: "web", name: "search", permission: "web", codemode: true }),
      stubTool({ namespace: "context", name: "append", permission: null }),
      stubTool({ namespace: "context", name: "get_open_items", permission: null }),
      stubTool({ namespace: "context", name: "ask_question", permission: "context_ask_question" }),
      stubTool({ namespace: "image", name: "generate", permission: "image_gen", extraPermissions: ["read"] }),
      stubTool({ namespace: "docs", name: "lookup", permission: "docs", codemode: true }),
    ]
    const healthByServer = new Map<string, NamespaceHealth>([
      ["docs", { status: "ok" }],
      ["broken", { status: "error", detail: "failed to connect: ECONNREFUSED" }],
    ])

    const snapshot = computeSessionAccessSnapshot({
      globalRules: [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "edit", pattern: "*", action: "ask" },
      ],
      titleRules: [
        { permission: "shell", pattern: "*", action: "ask" },
        { permission: "shell", pattern: "git status*", action: "allow" },
      ],
      sessionRules: [
        { permission: "web", pattern: "*", action: "deny" },
        { permission: "skill", pattern: "alpha", action: "deny" },
      ],
      tools,
      extraPermissions: [{ permission: "artifact_network", explicitAsk: true }],
      skills: [
        { name: "alpha", description: "Alpha skill" },
        { name: "beta", description: "Beta skill" },
      ],
      mcpNamespaces: new Set(["docs", "broken"]),
      mcpHealth: (ns) => healthByServer.get(ns),
    })

    // Multi-permission `file` namespace: edit=ask, read=allow -> mixed with subRules.
    const file = snapshot.namespaces.find((n) => n.namespace === "file")!
    expect(file).toMatchObject({
      namespace: "file",
      mode: "direct",
      permissions: ["edit", "read"],
      effectiveAction: "mixed",
      isOverridden: false,
    })
    expect(file.health).toBeUndefined()
    expect(file.subRules).toEqual([
      { permission: "edit", pattern: "*", action: "ask", source: "global" },
      { permission: "*", pattern: "*", action: "allow", source: "global" },
    ])

    // Single-permission `shell` namespace with narrow allow rule -> mixed, ignores permission:null sibling.
    const shell = snapshot.namespaces.find((n) => n.namespace === "shell")!
    expect(shell).toMatchObject({
      namespace: "shell",
      mode: "direct",
      permissions: ["shell"],
      effectiveAction: "mixed",
      isOverridden: false,
    })
    expect(shell.subRules).toEqual([
      { permission: "*", pattern: "*", action: "allow", source: "global" },
      { permission: "shell", pattern: "*", action: "ask", source: "title" },
      { permission: "shell", pattern: "git status*", action: "allow", source: "title" },
    ])

    // Code Mode namespace overridden by session deny.
    const web = snapshot.namespaces.find((n) => n.namespace === "web")!
    expect(web).toEqual({
      namespace: "web",
      mode: "codemode",
      permissions: ["web"],
      effectiveAction: "deny",
      isOverridden: true,
    })

    // Context keeps only permission-checked ask_question.
    const context = snapshot.namespaces.find((n) => n.namespace === "context")!
    expect(context.permissions).toEqual(["context_ask_question"])

    // Connected and disconnected MCP servers carry health.
    expect(snapshot.namespaces.find((n) => n.namespace === "docs")?.health).toEqual({ status: "ok" })
    expect(snapshot.namespaces.find((n) => n.namespace === "broken")).toEqual({
      namespace: "broken",
      mode: "codemode",
      permissions: ["broken"],
      effectiveAction: "allow",
      isOverridden: false,
      health: { status: "error", detail: "failed to connect: ECONNREFUSED" },
    })

    // Secondary capabilities: artifact_network stays ask despite global `* -> allow`; `read` is excluded (primary on file).
    expect(snapshot.capabilities).toEqual([
      { permission: "artifact_network", explicitAsk: true, effectiveAction: "ask", isOverridden: false },
      { permission: "memory", explicitAsk: false, effectiveAction: "allow", isOverridden: false },
    ])

    // Skills summary becomes mixed when one skill is denied by session override.
    expect(snapshot.skills).toEqual({
      effectiveAction: "mixed",
      isOverridden: true,
      items: [
        { name: "alpha", description: "Alpha skill", effectiveAction: "deny", isOverridden: true },
        { name: "beta", description: "Beta skill", effectiveAction: "allow", isOverridden: false },
      ],
    })
  })

  test("explicitAsk capability transitions from ask to mixed/allow/deny with explicit rules", () => {
    const base = {
      globalRules: [{ permission: "*", pattern: "*", action: "allow" as const }],
      titleRules: [],
      tools: [],
      extraPermissions: [{ permission: "artifact_network", explicitAsk: true }],
    }

    const mixed = computeSessionAccessSnapshot({
      ...base,
      sessionRules: [{ permission: "artifact_network", pattern: "https://example.com", action: "allow" }],
    })
    expect(mixed.capabilities).toEqual([
      {
        permission: "artifact_network",
        explicitAsk: true,
        effectiveAction: "mixed",
        isOverridden: true,
        subRules: [{ permission: "artifact_network", pattern: "https://example.com", action: "allow", source: "session" }],
      },
    ])

    const allowed = computeSessionAccessSnapshot({
      ...base,
      sessionRules: [{ permission: "artifact_network", pattern: "*", action: "allow" }],
    })
    expect(allowed.capabilities).toEqual([
      { permission: "artifact_network", explicitAsk: true, effectiveAction: "allow", isOverridden: true },
    ])

    const denied = computeSessionAccessSnapshot({
      ...base,
      sessionRules: [{ permission: "artifact_network", pattern: "*", action: "deny" }],
    })
    expect(denied.capabilities).toEqual([
      { permission: "artifact_network", explicitAsk: true, effectiveAction: "deny", isOverridden: true },
    ])
  })
})

describe("resolveEffectiveRules with action overrides", () => {
  test("applies session deny/ask/allow overrides in place and preserves precedence when shadowed", () => {
    const base = [
      { permission: "shell", pattern: "*", action: "allow" as const },
      { permission: "shell", pattern: "rm *", action: "deny" as const },
    ]
    // Overriding `shell:*` to `deny` while `shell:rm *` is also `deny` stays in place.
    expect(
      resolveEffectiveRules(base, [{ permission: "shell", pattern: "*", action: "deny" }]),
    ).toEqual([
      { permission: "shell", pattern: "*", action: "deny", granted: true },
      { permission: "shell", pattern: "rm *", action: "deny", granted: false },
    ])
    // Overriding `shell:*` to `allow` when `shell:rm *` is `deny` moves to end so precedence holds.
    expect(
      resolveEffectiveRules(base, [{ permission: "shell", pattern: "*", action: "allow" }]),
    ).toEqual([
      { permission: "shell", pattern: "rm *", action: "deny", granted: false },
      { permission: "shell", pattern: "*", action: "allow", granted: true },
    ])
    // Omitted action defaults to allow for legacy grant inputs.
    expect(
      resolveEffectiveRules(base, [{ permission: "shell", pattern: "rm *" }]),
    ).toEqual([
      { permission: "shell", pattern: "*", action: "allow", granted: false },
      { permission: "shell", pattern: "rm *", action: "allow", granted: true },
    ])
  })
})
