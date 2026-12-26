import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { builtinTools } from "../src/tools/builtin.ts"
import { dbTools } from "../src/tools/db/index.ts"
import { sessionTools } from "../src/tools/session/index.ts"
import { contextTools } from "../src/context/tools.ts"
import { ShellProcesses } from "../src/tools/shell/index.ts"
import { AgentHarness, callTools, say, toolResults } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

describe("built-in and client Code Mode defaults", () => {
  test("marks web, maps, youtube, and db as codemode: true and keeps file, shell, image_gen, skill, session, and context direct-only", () => {
    const processes = new ShellProcesses({ shell: "/bin/sh", envFile: null, env: {}, maxProcesses: 1 })
    try {
      const builtins = builtinTools(
        {
          shellYieldMs: 1_000,
          shellMaxOutputTokens: 1_000,
          exaBaseUrl: "https://api.exa.ai",
          exaApiKey: Redacted.make("synthetic-exa"),
          vertexBaseUrl: "https://aiplatform.googleapis.com/v1beta1/publishers/google/models",
          vertexApiKey: Redacted.make("synthetic-vertex"),
          imageGenBaseUrl: "http://127.0.0.1:8317/v1",
          imageGenApiKey: Redacted.make("synthetic-image"),
          imageGenModel: "test-image-model",
          skillRoots: [],
        },
        processes,
      )
      const all = [...builtins, ...dbTools({} as any), ...sessionTools({} as any), ...contextTools({} as any)]
      const codeModeNames = all.filter((t) => t.codemode === true).map((t) => t.spec.name)
      const directNames = all.filter((t) => t.codemode !== true).map((t) => t.spec.name)

      for (const name of [
        "web_search",
        "web_fetch",
        "maps_search",
        "youtube_search",
        "youtube_inspect",
        "db_list",
        "db_schema",
        "db_query",
        "db_execute",
        "db_delete",
      ]) {
        expect(codeModeNames).toContain(name)
        expect(directNames).not.toContain(name)
      }

      for (const name of [
        "file_read",
        "file_patch",
        "shell_command",
        "shell_write_stdin",
        "image_gen",
        "skill",
        "session_message",
        "session_fork",
        "session_subscription",
        "session_list",
        "session_set_title",
        "context_append",
        "context_get_open_items",
        "context_ask_question",
      ]) {
        expect(directNames).toContain(name)
        expect(codeModeNames).not.toContain(name)
      }
    } finally {
      processes.stopAll()
    }
  })

  test("offers execute with zero MCP servers, hides web/maps/youtube/db from direct tools, and runs them via execute with per-child permissions", async () => {
    const processes = new ShellProcesses({ shell: "/bin/sh", envFile: null, env: {}, maxProcesses: 1 })
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("/search")) {
        return jsonResponse({ results: [{ title: "Exa Hit", url: "https://example.com", highlights: ["hello"] }] })
      }
      if (url.includes("/contents")) {
        return jsonResponse({ results: [{ title: "Fetched", url: "https://example.com", text: "page body" }] })
      }
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: "vertex grounded answer" }] } }],
      })
    }) as unknown as typeof fetch

    const builtins = builtinTools(
      {
        shellYieldMs: 1_000,
        shellMaxOutputTokens: 1_000,
        exaBaseUrl: "https://api.exa.ai",
        exaApiKey: Redacted.make("synthetic-exa"),
        vertexBaseUrl: "https://aiplatform.googleapis.com/v1beta1/publishers/google/models",
        vertexApiKey: Redacted.make("synthetic-vertex"),
        imageGenBaseUrl: "http://127.0.0.1:8317/v1",
        imageGenApiKey: Redacted.make("synthetic-image"),
        imageGenModel: "test-image-model",
        skillRoots: [],
      },
      processes,
      mockFetch,
    )

    const h = new AgentHarness({
      tools: builtins.filter((t) => t.codemode !== true),
      codeModeTools: builtins.filter((t) => t.codemode === true),
      permission: {
        web: "allow",
        maps: "allow",
        youtube: "deny",
        db: "allow",
        execute: "allow",
      },
    })
    try {
      const id = h.create()
      h.model.next(
        callTools([
          {
            name: "execute",
            args: {
              code: [
                "const ws = await tools.web.search({ query: 'bun' });",
                "const wf = await tools.web.fetch({ urls: ['https://example.com'] });",
                "const ms = await tools.maps.search({ query: 'coffee' });",
                "let ytErr = null;",
                "try { await tools.youtube.search({ query: 'cats' }); } catch (e) { ytErr = e.message; }",
                "let shellErr = null;",
                "try { await tools.shell.command({ cmd: 'echo nope' }); } catch (e) { shellErr = e.message; }",
                "const dbl = await tools.db.list({});",
                "return { hasWs: ws.includes('Exa Hit'), hasWf: wf.includes('page body'), hasMs: ms.includes('vertex grounded'), ytErr, shellErr, dbs: JSON.parse(dbl).databases };",
              ].join("\n"),
            },
          },
        ]),
        say("done"),
      )
      h.input(id, "run codemode builtins")
      await h.turnsEnded(id, 1)

      const offered = h.model.calls[0]!.call.tools.map((t) => t.name)
      expect(offered).toContain("execute")
      expect(offered).toContain("file_read")
      expect(offered).toContain("shell_command")
      expect(offered).toContain("image_gen")
      expect(offered).toContain("skill")
      expect(offered).not.toContain("web_search")
      expect(offered).not.toContain("web_fetch")
      expect(offered).not.toContain("maps_search")
      expect(offered).not.toContain("youtube_search")
      expect(offered).not.toContain("youtube_inspect")
      expect(offered).not.toContain("db_list")

      const out = toolResults(h.events(id)).at(-1)!
      expect(out.outcome).toBe("success")
      const parsed = JSON.parse(out.content)
      expect(parsed.hasWs).toBe(true)
      expect(parsed.hasWf).toBe(true)
      expect(parsed.hasMs).toBe(true)
      expect(parsed.ytErr).toBeTruthy()
      expect(parsed.shellErr).toBeTruthy()
      expect(parsed.dbs).toEqual([])
    } finally {
      await h.cleanup()
      processes.stopAll()
    }
  })

  test("client.registerTools respects codemode flag, active title toolset scoping, subjectField/extraPermissions, and abort propagation", async () => {
    const h = new AgentHarness()
    try {
      const sent: Array<Record<string, any>> = []
      h.hub.registerClientTitles("svc", "conn-1", [
        {
          key: "studio",
          title: "Studio",
          description: "Studio mode",
          instructions: "Use studio tools.",
          toolsets: ["studio"],
        },
      ])
      h.hub.registerClientTools("svc", "conn-1", (msg) => sent.push(msg as Record<string, any>), {
        namespace: "directns",
        permission: "directns",
        toolset: null,
        tools: [{ name: "ping", description: "Direct ping", inputSchema: { type: "object" } }],
      })
      h.hub.registerClientTools("svc", "conn-1", (msg) => sent.push(msg as Record<string, any>), {
        namespace: "cmns",
        permission: "cmns",
        toolset: "studio",
        codemode: true,
        tools: [
          {
            name: "op",
            description: "Code mode studio op",
            inputSchema: {
              type: "object",
              properties: {
                itemId: { type: "string" },
                origins: { type: "array", items: { type: "string" } },
                hang: { type: "boolean" },
              },
              required: ["itemId"],
            },
            subjectField: "itemId",
            extraPermissions: [
              { permission: "cmns_net", argArrayField: "origins", explicitAsk: true, format: "public_https_origin" },
            ],
          },
        ],
      })

      // Plain session: directns_ping offered directly; cmns absent from both direct tools and execute runtime/catalog
      const plain = h.create()
      h.model.next(
        callTools([{ name: "execute", args: { code: "return await tools.cmns.op({ itemId: 'x1' })" } }]),
        say("blocked"),
      )
      h.input(plain, "try cmns without studio title")
      await h.turnsEnded(plain, 1)
      const plainOffered = h.model.calls[0]!.call.tools.map((t) => t.name)
      expect(plainOffered).toContain("directns_ping")
      expect(plainOffered).not.toContain("cmns_op")
      expect(toolResults(h.events(plain)).at(-1)!.outcome).toBe("failed")
      expect(sent.filter((m) => m.method === "client.tool.invoke")).toHaveLength(0)

      // Studio session: cmns_op NOT offered directly, IS callable in execute, enforces subjectField + explicitAsk extraPermissions
      const studio = h.create({ title: "studio" })
      const windowSeed = h.hub.store.conversation.currentWindow(studio)!
      const known = h.hub.store.conversation.knownStates(studio, windowSeed.position)
      expect(known.codeModeCatalog?.text).toContain("cmns")
      const plainWindow = h.hub.store.conversation.currentWindow(plain)!
      const plainKnown = h.hub.store.conversation.knownStates(plain, plainWindow.position)
      expect(plainKnown.codeModeCatalog?.text ?? "").not.toContain("cmns")

      h.model.next(
        callTools([
          {
            name: "execute",
            args: {
              code: "return await tools.cmns.op({ itemId: 'i42', origins: ['https://example.org'] })",
            },
          },
        ]),
        say("studio ok"),
      )
      h.input(studio, "run cmns op")

      const cmnsReq = await waitFor("cmns_net permission ask", () =>
        h
          .events(studio)
          .find((e) => e.event.type === "PERMISSION_REQUESTED" && e.event.permission === "cmns_net"),
      )
      expect(cmnsReq.event).toMatchObject({ permission: "cmns_net", subjects: ["https://example.org"] })
      h.answer(studio, (cmnsReq.event as any).requestId, "once")

      const invoke = await waitFor("client.tool.invoke dispatch", () =>
        sent.find((m) => m.method === "client.tool.invoke" && m.params.tool === "cmns_op"),
      )
      h.hub.respondClientTool("conn-1", invoke.params.invocationId, "success", "studio-result")
      await h.turnsEnded(studio, 1)
      expect(h.model.calls[1]!.call.tools.map((t) => t.name)).not.toContain("cmns_op")
      expect(toolResults(h.events(studio)).at(-1)!.content).toBe("studio-result")

      // Abort propagation: canceling turn while cmns_op is in flight sends client.tool.cancel
      const beforeCancels = sent.filter((m) => m.method === "client.tool.cancel").length
      h.model.next(
        callTools([
          {
            name: "execute",
            args: { code: "return await tools.cmns.op({ itemId: 'hang1', hang: true })" },
          },
        ]),
        say("never"),
      )
      h.input(studio, "hang cmns")
      const hangInvoke = await waitFor("hanging client.tool.invoke", () =>
        sent.find((m) => m.method === "client.tool.invoke" && m.params.arguments?.hang === true),
      )
      await h.hub.cancel(studio)
      const cancelMsg = await waitFor("client.tool.cancel", () =>
        sent.slice(beforeCancels).find((m) => m.method === "client.tool.cancel" && m.params.invocationId === hangInvoke.params.invocationId),
      )
      expect(cancelMsg.params.invocationId).toBe(hangInvoke.params.invocationId)
    } finally {
      await h.cleanup()
    }
  })
})
