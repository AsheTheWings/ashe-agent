import { afterAll, describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { systemToolClock, type Tool, type ToolRun } from "../src/agent/tools.ts"
import { resolveInputs, type Sources } from "../src/inputs/resolve.ts"
import type { PermissionCheck } from "../src/permissions/rules.ts"
import { builtinTools } from "../src/tools/builtin.ts"
import { ShellProcesses } from "../src/tools/shell/index.ts"
import { VertexError, extractMapsSources, vertexClient } from "../src/tools/vertex/index.ts"

const VERTEX_KEY = "synthetic-vertex-key-secret"
const EXA_KEY = "synthetic-exa-key-secret"
const DEFAULT_VERTEX_BASE = "https://aiplatform.googleapis.com/v1beta1/publishers/google/models"

const processes = new ShellProcesses({ shell: "/bin/sh", envFile: null, env: {}, maxProcesses: 1 })
afterAll(() => processes.stopAll())

const runTool = async (tool: Tool, args: unknown) => {
  const checks: Array<PermissionCheck> = []
  const run: ToolRun = {
    sessionId: "s",
    runId: "r",
    toolCallId: "c",
    cwd: "/",
    imageInput: false,
    signal: new AbortController().signal,
    authorize: async (check) => {
      checks.push(check)
    },
    started: () => {},
    onCancel: () => {},
    programCall: () => {},
    offered: () => true,
    deadline: Number.POSITIVE_INFINITY,
    clock: systemToolClock,
    note: () => undefined,
  }
  const result = await tool.run(args, run)
  return { result, checks }
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

type RecordedFetch = {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly body: Record<string, any> | null
  readonly redirect?: RequestInit["redirect"]
}

const makeMockFetch = (handler: (req: RecordedFetch) => Response | Promise<Response>) => {
  const calls: Array<RecordedFetch> = []
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? "GET"
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, any>) : null
    const recorded: RecordedFetch = { url, method, headers, body, redirect: init?.redirect }
    calls.push(recorded)
    return await handler(recorded)
  }) as unknown as typeof fetch
  return { calls, fetchFn }
}

const baseServeSources = (env: Record<string, string>, files: Record<string, string> = {}): Sources => ({
  env: {
    ASHE_AGENT_PROVIDERS: JSON.stringify({
      openai: {
        baseURL: "https://api.openai.com/v1",
        apiKeyFile: "/secrets/openai.key",
        models: {
          "gpt-test": { limit: { context: 400_000 }, capabilities: { input: ["text"] } },
        },
      },
    }),
    ASHE_AGENT_DEFAULT_MODEL: "openai/gpt-test",
    ...env,
  },
  dirs: {
    home: "/home/tester",
    configHome: "/home/tester/.config/ashe-agent",
    stateHome: "/home/tester/.local/state/ashe-agent",
    cacheHome: "/home/tester/.cache/ashe-agent",
  },
  readFile: (path) => {
    const text = files[path]
    if (text === undefined) return { kind: "absent" }
    return { kind: "ok", text, mode: 0o600 }
  },
})

describe("Vertex AI Express client", () => {
  test("sends x-goog-api-key header, never ?key= in URL, includes thinkingConfig and custom model", async () => {
    const { calls, fetchFn } = makeMockFetch(() =>
      jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
    )
    const client = vertexClient(
      {
        baseUrl: DEFAULT_VERTEX_BASE,
        apiKey: VERTEX_KEY,
        model: "gemini-2.5-pro-custom",
        thinkingLevel: "HIGH",
      },
      fetchFn,
    )
    await client.generateContent({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }, new AbortController().signal)

    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.method).toBe("POST")
    expect(call.url).toBe(`${DEFAULT_VERTEX_BASE}/gemini-2.5-pro-custom:generateContent`)
    expect(call.url).not.toContain("key=")
    expect(call.url).not.toContain(VERTEX_KEY)
    expect(call.headers.get("x-goog-api-key")).toBe(VERTEX_KEY)
    expect(call.body?.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "HIGH" } })
  })

  test("VertexError never leaks the API key", async () => {
    const { fetchFn } = makeMockFetch(() =>
      jsonResponse({ error: { status: "PERMISSION_DENIED", message: `bad key ${VERTEX_KEY}` } }, 403),
    )
    const client = vertexClient(
      { baseUrl: DEFAULT_VERTEX_BASE, apiKey: VERTEX_KEY, model: "gemini-3-flash-preview", thinkingLevel: "LOW" },
      fetchFn,
    )
    try {
      await client.generateContent({ contents: [] }, new AbortController().signal)
      expect.unreachable("should throw VertexError")
    } catch (error) {
      expect(error).toBeInstanceOf(VertexError)
      expect((error as VertexError).status).toBe(403)
      expect((error as VertexError).tag).toBe("PERMISSION_DENIED")
      expect((error as Error).message).not.toContain(VERTEX_KEY)
    }
  })

  test("extractMapsSources deduplicates by placeId or uri", () => {
    const sources = extractMapsSources({
      candidates: [
        {
          groundingMetadata: {
            groundingChunks: [
              { maps: { title: "Cafe A", placeId: "ChIJ1", uri: "https://maps.google.com/?cid=1" } },
              { maps: { title: "Cafe A duplicate", placeId: "ChIJ1", uri: "https://maps.google.com/?cid=1" } },
              { maps: { title: "Cafe B", uri: "https://maps.google.com/?cid=2" } },
              { maps: { title: "Cafe B dup", uri: "https://maps.google.com/?cid=2" } },
            ],
          },
        },
      ],
    })
    expect(sources).toEqual([
      { title: "Cafe A", placeId: "ChIJ1", uri: "https://maps.google.com/?cid=1" },
      { title: "Cafe B", placeId: null, uri: "https://maps.google.com/?cid=2" },
    ])
  })
})

describe("Vertex-backed built-in tools", () => {
  test("maps_search supports optional lat/lng, include_web_search, deduplication, and rejects lat without lng", async () => {
    const { calls, fetchFn } = makeMockFetch((req) => {
      if (req.method === "HEAD") {
        return new Response(null, { status: 302, headers: { location: "https://example.com/coffee-guide" } })
      }
      return jsonResponse({
        candidates: [
          {
            content: { parts: [{ text: "Great coffee nearby." }] },
            groundingMetadata: {
              groundingChunks: [
                { maps: { title: "Roast House", placeId: "place-1", uri: "https://maps.google.com/?cid=1" } },
                { maps: { title: "Roast House dup", placeId: "place-1", uri: "https://maps.google.com/?cid=1" } },
                {
                  web: {
                    title: "Best Coffee",
                    domain: "example.com",
                    uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123",
                  },
                },
              ],
            },
          },
        ],
      })
    })

    const tools = builtinTools(
      {
        shellYieldMs: 1_000,
        shellMaxOutputTokens: 1_000,
        exaBaseUrl: "https://api.exa.ai",
        exaApiKey: null,
        vertexApiKey: Redacted.make(VERTEX_KEY),
        skillRoots: [],
      },
      processes,
      fetchFn,
    )
    const mapsSearch = tools.find((tool) => tool.spec.name === "maps_search")!
    expect(mapsSearch).toBeDefined()

    // Reject latitude without longitude
    const invalid = await runTool(mapsSearch, { query: "coffee", latitude: 33.5 })
    expect(invalid.result.outcome).toBe("failed")
    expect(invalid.result.content).toContain("latitude and longitude must both be provided together")
    expect(calls).toHaveLength(0)

    // With lat/lng and include_web_search
    const withCoords = await runTool(mapsSearch, {
      query: "best coffee",
      latitude: 33.5731,
      longitude: -7.5898,
      include_web_search: true,
    })
    expect(withCoords.checks).toEqual([{ permission: "maps", subjects: ["best coffee"], patterns: ["best coffee"] }])
    expect(withCoords.result.outcome).toBe("success")
    expect(withCoords.result.content).toContain("Great coffee nearby.")
    expect(withCoords.result.content).toContain("Roast House | placeId: place-1 | uri: https://maps.google.com/?cid=1")
    expect(String(withCoords.result.content).match(/Roast House/g)).toHaveLength(1)
    expect(withCoords.result.content).toContain("https://example.com/coffee-guide")
    expect(calls[0]!.body?.tools).toEqual([{ googleMaps: {} }, { googleSearch: {} }])
    expect(calls[0]!.body?.toolConfig).toEqual({
      retrievalConfig: { latLng: { latitude: 33.5731, longitude: -7.5898 } },
    })

    // Without lat/lng or include_web_search
    const plain = await runTool(mapsSearch, { query: "bakery" })
    expect(plain.result.outcome).toBe("success")
    expect(calls[2]!.body?.tools).toEqual([{ googleMaps: {} }])
    expect(calls[2]!.body?.toolConfig).toBeUndefined()
  })

  test("youtube_search unwraps grounding-api-redirect URLs in parallel and falls back on error", async () => {
    const redirectGood = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/yt-good"
    const redirectFail = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/yt-fail"
    const { calls, fetchFn } = makeMockFetch((req) => {
      if (req.method === "HEAD") {
        if (req.url === redirectGood) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
          })
        }
        throw new Error("network down")
      }
      return jsonResponse({
        candidates: [
          {
            content: { parts: [{ text: "Top video results." }] },
            groundingMetadata: {
              groundingChunks: [
                { web: { title: "Blog Post", domain: "blog.test", uri: redirectFail } },
                { web: { title: "YT Video", domain: "youtube.com", uri: redirectGood } },
              ],
            },
          },
        ],
      })
    })

    const tools = builtinTools(
      {
        shellYieldMs: 1_000,
        shellMaxOutputTokens: 1_000,
        exaBaseUrl: "https://api.exa.ai",
        exaApiKey: null,
        vertexApiKey: Redacted.make(VERTEX_KEY),
        skillRoots: [],
      },
      processes,
      fetchFn,
    )
    const ytSearch = tools.find((tool) => tool.spec.name === "youtube_search")!
    const { result, checks } = await runTool(ytSearch, { query: "effect ts tutorial", max_results: 2 })
    expect(checks).toEqual([{ permission: "youtube", subjects: ["effect ts tutorial"], patterns: ["effect ts tutorial"] }])
    expect(result.outcome).toBe("success")
    expect(result.content).toContain("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
    expect(result.content).toContain(redirectFail)
    // YouTube link prioritized before non-YouTube link
    const ytIdx = String(result.content).indexOf("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
    const blogIdx = String(result.content).indexOf(redirectFail)
    expect(ytIdx).toBeLessThan(blogIdx)
    const headCalls = calls.filter((call) => call.method === "HEAD")
    expect(headCalls).toHaveLength(2)
    for (const head of headCalls) {
      expect(head.redirect).toBe("manual")
    }
  })

  test("youtube_inspect sends video/mp4 fileData and rejects non-YouTube URLs", async () => {
    const { calls, fetchFn } = makeMockFetch(() =>
      jsonResponse({ candidates: [{ content: { parts: [{ text: "Video summary." }] } }] }),
    )
    const tools = builtinTools(
      {
        shellYieldMs: 1_000,
        shellMaxOutputTokens: 1_000,
        exaBaseUrl: "https://api.exa.ai",
        exaApiKey: null,
        vertexApiKey: Redacted.make(VERTEX_KEY),
        skillRoots: [],
      },
      processes,
      fetchFn,
    )
    const ytInspect = tools.find((tool) => tool.spec.name === "youtube_inspect")!

    const badUrl = await runTool(ytInspect, { url: "https://vimeo.com/12345", prompt: "Summarize" })
    expect(badUrl.result.outcome).toBe("failed")
    expect(calls).toHaveLength(0)

    const httpUrl = await runTool(ytInspect, { url: "http://youtube.com/watch?v=abc", prompt: "Summarize" })
    expect(httpUrl.result.outcome).toBe("failed")
    expect(calls).toHaveLength(0)

    const userinfoUrl = await runTool(ytInspect, { url: "https://user:pass@youtube.com/watch?v=abc", prompt: "Summarize" })
    expect(userinfoUrl.result.outcome).toBe("failed")
    expect(calls).toHaveLength(0)

    const portUrl = await runTool(ytInspect, { url: "https://youtube.com:8443/watch?v=abc", prompt: "Summarize" })
    expect(portUrl.result.outcome).toBe("failed")
    expect(calls).toHaveLength(0)

    const good = await runTool(ytInspect, { url: "https://youtu.be/abc123", prompt: "Summarize key points" })
    expect(good.checks).toEqual([{ permission: "youtube", subjects: ["https://youtu.be/abc123"], patterns: ["https://youtu.be/abc123"] }])
    expect(good.result).toEqual({ outcome: "success", content: "Video summary." })
    expect(calls[0]!.body?.contents).toEqual([
      {
        role: "user",
        parts: [
          { fileData: { fileUri: "https://youtu.be/abc123", mimeType: "video/mp4" } },
          { text: "Summarize key points" },
        ],
      },
    ])
  })
})

describe("webSearchProvider routing and config validation", () => {
  test("auto prefers Exa when both keys exist", async () => {
    const { calls, fetchFn } = makeMockFetch(() => jsonResponse({ results: [{ title: "Exa Result", url: "https://exa.test/1" }] }))
    const tools = builtinTools(
      {
        shellYieldMs: 1_000,
        shellMaxOutputTokens: 1_000,
        exaBaseUrl: "https://api.exa.ai",
        exaApiKey: Redacted.make(EXA_KEY),
        vertexApiKey: Redacted.make(VERTEX_KEY),
        webSearchProvider: "auto",
        skillRoots: [],
      },
      processes,
      fetchFn,
    )
    const names = tools.map((tool) => tool.spec.name)
    expect(names).toEqual(expect.arrayContaining(["web_search", "web_fetch", "maps_search", "youtube_search", "youtube_inspect"]))
    const search = tools.find((tool) => tool.spec.name === "web_search")!
    await runTool(search, { query: "hello" })
    expect(calls[0]!.url).toBe("https://api.exa.ai/search")
  })

  test("auto falls back to Vertex when only vertexApiKey is set", async () => {
    const { calls, fetchFn } = makeMockFetch(() =>
      jsonResponse({ candidates: [{ content: { parts: [{ text: "Vertex web result." }] } }] }),
    )
    const tools = builtinTools(
      {
        shellYieldMs: 1_000,
        shellMaxOutputTokens: 1_000,
        exaBaseUrl: "https://api.exa.ai",
        exaApiKey: null,
        vertexApiKey: Redacted.make(VERTEX_KEY),
        webSearchProvider: "auto",
        skillRoots: [],
      },
      processes,
      fetchFn,
    )
    const names = tools.map((tool) => tool.spec.name)
    expect(names).toContain("web_search")
    expect(names).not.toContain("web_fetch")
    const search = tools.find((tool) => tool.spec.name === "web_search")!
    const { result } = await runTool(search, { query: "hello" })
    expect(result.outcome).toBe("success")
    expect(result.content).toContain("Vertex web result.")
    expect(calls[0]!.url).toBe(`${DEFAULT_VERTEX_BASE}/gemini-3-flash-preview:generateContent`)
  })

  test("vertex overrides Exa for web_search while keeping Exa web_fetch", async () => {
    const { calls, fetchFn } = makeMockFetch(() =>
      jsonResponse({ candidates: [{ content: { parts: [{ text: "Forced vertex." }] } }] }),
    )
    const tools = builtinTools(
      {
        shellYieldMs: 1_000,
        shellMaxOutputTokens: 1_000,
        exaBaseUrl: "https://api.exa.ai",
        exaApiKey: Redacted.make(EXA_KEY),
        vertexApiKey: Redacted.make(VERTEX_KEY),
        webSearchProvider: "vertex",
        skillRoots: [],
      },
      processes,
      fetchFn,
    )
    expect(tools.map((tool) => tool.spec.name)).toEqual(expect.arrayContaining(["web_search", "web_fetch"]))
    const search = tools.find((tool) => tool.spec.name === "web_search")!
    await runTool(search, { query: "override" })
    expect(calls[0]!.url).toBe(`${DEFAULT_VERTEX_BASE}/gemini-3-flash-preview:generateContent`)
  })

  test("resolveInputs rejects missing key files for explicit vertex or exa webSearchProvider", () => {
    const files = { "/secrets/openai.key": "sk-test" }
    const missingVertex = resolveInputs("serve", baseServeSources({ ASHE_AGENT_WEB_SEARCH_PROVIDER: "vertex" }, files))
    expect(missingVertex.ok).toBe(false)
    if (!missingVertex.ok) {
      expect(missingVertex.issues.some((i) => i.input === "ASHE_AGENT_VERTEX_API_KEY_FILE")).toBe(true)
    }

    const missingExa = resolveInputs("serve", baseServeSources({ ASHE_AGENT_WEB_SEARCH_PROVIDER: "exa" }, files))
    expect(missingExa.ok).toBe(false)
    if (!missingExa.ok) {
      expect(missingExa.issues.some((i) => i.input === "ASHE_AGENT_EXA_API_KEY_FILE")).toBe(true)
    }

    const validVertex = resolveInputs(
      "serve",
      baseServeSources(
        {
          ASHE_AGENT_WEB_SEARCH_PROVIDER: "vertex",
          ASHE_AGENT_VERTEX_API_KEY_FILE: "/secrets/vertex.key",
          ASHE_AGENT_VERTEX_MODEL: "gemini-3-flash-preview",
          ASHE_AGENT_VERTEX_THINKING_LEVEL: "HIGH",
        },
        { ...files, "/secrets/vertex.key": VERTEX_KEY },
      ),
    )
    expect(validVertex.ok).toBe(true)
    if (validVertex.ok) {
      expect(validVertex.inputs.vertexBaseUrl).toBe(DEFAULT_VERTEX_BASE)
      expect(validVertex.inputs.vertexThinkingLevel).toBe("HIGH")
      expect(validVertex.inputs.webSearchProvider).toBe("vertex")
      expect(Redacted.value(validVertex.inputs.vertexApiKey!)).toBe(VERTEX_KEY)
    }
  })
})
