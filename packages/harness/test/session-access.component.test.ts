import { describe, expect, test } from "bun:test"
import type { SessionEvent } from "@ashe-agent/protocol"
import { AgentHarness, callTools, say, toolResults } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"
import type { Tool } from "../src/agent/tools.ts"

const ofType = (events: ReadonlyArray<SessionEvent>, type: string) =>
  (events.map((event) => event.event) as Array<any>).filter((event) => event.type === type)

const withHarness = async (
  options: ConstructorParameters<typeof AgentHarness>[0],
  body: (harness: AgentHarness) => Promise<void>,
) => {
  const harness = new AgentHarness(options)
  try {
    await body(harness)
  } finally {
    await harness.cleanup()
  }
}

const codemodeWebTool: Tool = {
  namespace: "web",
  name: "search",
  permission: "web",
  codemode: true,
  spec: {
    name: "web_search",
    description: "Search the web",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  run: async () => ({ outcome: "success", content: "search-ok" }),
}

describe("session access matrix and session-scoped overrides", () => {
  test("denying a namespace withholds it and re-allowing restores it without accumulating stale rows", async () => {
    await withHarness(
      {
        permission: { edit: "ask" },
        codeModeTools: () => [codemodeWebTool],
      },
      async (h) => {
        const id = h.create()

        // Initial snapshot: edit is ask (title/global), web is codemode allow.
        const initial = h.hub.sessionAccess(id)
        expect(initial.namespaces.find((n) => n.namespace === "web")).toEqual({
          namespace: "web",
          mode: "codemode",
          permissions: ["web"],
          effectiveAction: "allow",
          isOverridden: false,
        })
        expect(initial.namespaces.find((n) => n.namespace === "execute")?.mode).toBe("direct")

        // Turn 1: deny `edit` and `web` via session.permission.set.
        const deniedSnap = h.hub.setSessionPermissions(id, [
          { permission: "edit", pattern: "*", action: "deny" },
          { permission: "web", pattern: "*", action: "deny" },
        ])
        expect(deniedSnap.namespaces.find((n) => n.namespace === "web")).toMatchObject({
          effectiveAction: "deny",
          isOverridden: true,
        })
        expect(ofType(h.events(id), "SESSION_PERMISSIONS_CHANGED")).toHaveLength(1)

        h.model.next(say("after deny"))
        h.input(id, "check tools while denied")
        await h.turnsEnded(id, 1)
        const deniedTools = h.model.calls[0]!.call.tools.map((tool) => tool.name)
        expect(deniedTools).not.toContain("touch")
        expect(deniedTools).not.toContain("pair")
        // Code mode catalog excludes wholly denied `web_search`.
        const latestCatalog = (call: unknown): string => {
          const text = JSON.stringify(call)
          const idx = text.lastIndexOf("# Code Mode Catalog Changed")
          return idx >= 0 ? text.slice(idx) : text
        }
        expect(latestCatalog(h.model.calls[0]!.call)).not.toContain("tools.web.search")

        // Re-allow `edit` and `web` mid-session: upsert replaces previous rows instead of duplicating.
        const reallowedSnap = h.hub.setSessionPermissions(id, [
          { permission: "edit", pattern: "*", action: "allow" },
          { permission: "web", pattern: "*", action: "allow" },
        ])
        expect(reallowedSnap.namespaces.find((n) => n.namespace === "web")).toMatchObject({
          effectiveAction: "allow",
          isOverridden: true,
        })
        expect(h.hub.store.grantsForTitle(id, "untitled")).toHaveLength(2)
        expect(ofType(h.events(id), "SESSION_PERMISSIONS_CHANGED")).toHaveLength(2)

        h.model.next(say("after reallow"))
        h.input(id, "check tools after reallow")
        await h.turnsEnded(id, 2)
        const reallowedTools = h.model.calls[1]!.call.tools.map((tool) => tool.name)
        expect(reallowedTools).toContain("touch")
        expect(reallowedTools).toContain("pair")
        expect(latestCatalog(h.model.calls[1]!.call)).toContain("tools.web.search")

        // Reset only `edit`: restores global/title `ask` while keeping `web` override.
        const partialReset = h.hub.resetSessionPermissions(id, ["edit"])
        expect(partialReset.namespaces.find((n) => n.namespace === "web")).toMatchObject({
          effectiveAction: "allow",
          isOverridden: true,
        })
        expect(h.hub.store.grantsForTitle(id, "untitled")).toHaveLength(1)
        expect(ofType(h.events(id), "SESSION_PERMISSIONS_CHANGED")).toHaveLength(3)

        // Full reset clears remaining overrides.
        const fullReset = h.hub.resetSessionPermissions(id)
        expect(fullReset.namespaces.find((n) => n.namespace === "web")).toMatchObject({
          effectiveAction: "allow",
          isOverridden: false,
        })
        expect(h.hub.store.grantsForTitle(id, "untitled")).toHaveLength(0)
        expect(ofType(h.events(id), "SESSION_PERMISSIONS_CHANGED")).toHaveLength(4)
      },
    )
  })

  test("permission.decide always emits SESSION_PERMISSIONS_CHANGED and stores action allow", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("done"))
      h.input(id, "go")
      const [req] = await waitFor(
        "permission request",
        () => {
          const list = ofType(h.events(id), "PERMISSION_REQUESTED")
          return list.length >= 1 ? list : undefined
        },
        10_000,
      )
      h.answer(id, req.requestId, "always")
      await h.turnsEnded(id, 1)
      expect(toolResults(h.events(id)).at(-1)).toMatchObject({ outcome: "success" })
      expect(ofType(h.events(id), "SESSION_PERMISSIONS_CHANGED")).toHaveLength(1)
      expect(h.hub.store.grantsForTitle(id, "untitled")).toMatchObject([
        { permission: "edit", action: "allow" },
      ])

      const grant = h.hub.store.grantsForTitle(id, "untitled")[0]!
      expect(h.hub.revokeGrant(id, "untitled", grant.position)).toBe(true)
      expect(ofType(h.events(id), "SESSION_PERMISSIONS_CHANGED")).toHaveLength(2)
    })
  })
})
