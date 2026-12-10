import { describe, expect, test } from "bun:test"
import { displayTitle, parseTitleFile } from "../src/titles/titles.ts"
import { WORKING_MARGIN } from "../src/context/constants.ts"
import { resolveInputs, type FileRead, type Sources } from "../src/inputs/resolve.ts"
import { isTitle, type Providers } from "../src/inputs/shapes.ts"
import { callSettings, configuredModels, maxCheckpointWindowSize, workingMargin, type ConfiguredModel } from "../src/models/registry.ts"
import { compileRules, whollyDenied } from "../src/permissions/rules.ts"

const dirs = { home: "/home/owner", configHome: "/home/owner/.config", stateHome: "/home/owner/.local/state", cacheHome: "/home/owner/.cache" }

const entry = (fields: Record<string, unknown> = {}) => ({ limit: { context: 400_000 }, capabilities: { input: ["text"] }, ...fields })

const reasoning = entry({
  capabilities: { input: ["text"], temperature: false, reasoning: { efforts: ["low", "medium", "high"] } },
  reasoningEffort: "medium",
})
const sampling = entry({ capabilities: { input: ["text", "image"], temperature: true }, temperature: 0.7 })

const config = (overrides: Record<string, unknown> = {}) => ({
  providers: { main: { baseURL: "https://api.example.com/v1", apiKeyFile: "/run/key", models: { thinker: reasoning, sampler: sampling } } },
  defaultModel: "main/thinker",
  githubClientId: "test", githubClientSecretFile: "/run/key", githubCallbackUrl: "http://127.0.0.1/callback", githubOwnerId: 42,
  ...overrides,
})

/** Resolves serve's inputs with `config` as the config file. */
const resolve = (overrides: Record<string, unknown> = {}) => {
  const files: Record<string, FileRead> = { "/run/key": { kind: "ok", text: "synthetic", mode: 0o600 }, "/home/owner/.config/ashe-agent/config.json": { kind: "ok", text: JSON.stringify(config(overrides)), mode: 0o600 } }
  const sources: Sources = { env: { ASHE_AGENT_PROFILE: "development" }, dirs, readFile: (path) => files[path] ?? { kind: "absent" } }
  return resolveInputs("serve", sources)
}

const problems = (overrides: Record<string, unknown> = {}) => {
  const resolution = resolve(overrides)
  return resolution.ok ? [] : resolution.issues.map((issue) => `${issue.input}: ${issue.problem}`)
}

const models = (providers: unknown = config().providers) => new Map(configuredModels(providers as Providers).map((model) => [model.id, model]))
const thinker = models().get("main/thinker")!
const sampler = models().get("main/sampler")!

describe("providers and model ids", () => {
  test("models are named <provider>/<model> with their capabilities and settings", () => {
    expect(thinker).toEqual({
      id: "main/thinker",
      provider: "main",
      upstream: "thinker",
      name: "main/thinker",
      contextLimit: 400_000,
      imageInput: false,
      pdfInput: false,
      temperatureCapable: false,
      efforts: ["low", "medium", "high"],
      settings: { reasoningEffort: "medium" },
    })
    expect(sampler).toMatchObject({ imageInput: true, temperatureCapable: true, efforts: [], settings: { temperature: 0.7 } })
    expect(sampler).toMatchObject({ pdfInput: false })
    const reader = models({
      main: { ...config().providers.main, models: { reader: entry({ capabilities: { input: ["text", "pdf"] } }) } },
    }).get("main/reader")
    expect(reader).toMatchObject({ imageInput: false, pdfInput: true })
    const nested = models({ main: { ...config().providers.main, models: { "org/deep": entry({ name: "Deep" }) } } as never })
    expect(nested.get("main/org/deep")).toMatchObject({ provider: "main", upstream: "org/deep", name: "Deep" })
    expect(resolve().ok).toBe(true)
  })

  test("a provider id holding / and a malformed default model id are refused", () => {
    expect(problems({ providers: { "a/b": config().providers.main } }).join("\n")).toContain('the key "a/b" must be a non-empty provider id that does not hold /')
    expect(problems({ defaultModel: "thinker" }).join("\n")).toContain("must be a <provider>/<model> id")
  })

  test("every named model must be registered, and at least one must be", () => {
    expect(problems({ defaultModel: "main/other" })).toEqual(['ASHE_AGENT_DEFAULT_MODEL: names "main/other", which no provider registers'])
    expect(problems({ auxiliaryModels: { research: "other/x" } })).toEqual([
      'ASHE_AGENT_AUXILIARY_MODELS: research names "other/x", which no provider registers',
    ])
    expect(problems({ memoryCoherenceModel: "main/other" })).toEqual([
      'ASHE_AGENT_MEMORY_COHERENCE_MODEL: names "main/other", which no provider registers',
    ])
    expect(problems({ memoryCoherenceModel: "main/thinker" })).toEqual([])
    expect(problems({ titles: { helper: { preferredSettings: { model: { id: "main/other" } } } } })).toEqual([
      'ASHE_AGENT_TITLES: the title helper prefers "main/other", which no provider registers',
    ])
    expect(problems({ providers: { main: { ...config().providers.main, models: {} } } })).toEqual(["ASHE_AGENT_PROVIDERS: must register at least one model"])
  })

  test("the synthetic untitled title is reserved from title configuration", () => {
    expect(problems({ titles: { untitled: {} } }).join("\n")).toContain(
      'the key "untitled" must be a title',
    )
    expect(problems({ defaultTitle: "untitled" }).join("\n")).toContain("must not be the reserved untitled title")
  })

  test("a model entry and a title entry refuse any other field", () => {
    expect(problems({ providers: { main: { ...config().providers.main, models: { thinker: { ...reasoning, cost: 1 } } } } })).toHaveLength(1)
    expect(problems({ titles: { helper: { preferredSettings: { model: { id: "main/thinker", limit: { context: 1 } } } } } })).toHaveLength(1)
    expect(problems({ titles: { helper: { mode: "primary" } } })).toHaveLength(1)
  })
})

describe("settings and capabilities", () => {
  test("an effort the model does not list and a temperature without the capability are refused", () => {
    const withThinker = (fields: Record<string, unknown>) => ({ providers: { main: { ...config().providers.main, models: { thinker: { ...reasoning, ...fields } } } } })
    expect(problems(withThinker({ reasoningEffort: "extreme" }))).toEqual([
      'ASHE_AGENT_PROVIDERS: the model main/thinker sets the reasoning effort "extreme", which main/thinker does not list',
    ])
    expect(problems(withThinker({ temperature: 0.5 }))).toEqual(["ASHE_AGENT_PROVIDERS: the model main/thinker sets a temperature, which main/thinker does not accept"])
    expect(problems({ titles: { helper: { preferredSettings: { model: { id: "main/thinker", temperature: 1 } } } } })).toEqual([
      "ASHE_AGENT_TITLES: the title helper sets a temperature, which main/thinker does not accept",
    ])
    expect(problems({ titles: { helper: { preferredSettings: { model: { id: "main/sampler", reasoningEffort: "low" } } } } })).toEqual([
      'ASHE_AGENT_TITLES: the title helper sets the reasoning effort "low", which main/sampler does not list',
    ])
    expect(
      problems({
        titles: {
          helper: { preferredSettings: { model: { id: "main/thinker", reasoningEffort: "high" } } },
          writer: { preferredSettings: { model: { id: "main/sampler", temperature: 0 } } },
        },
      }),
    ).toEqual([])
  })

  test("a temperature spans 0 to 2", () => {
    const withSampler = (temperature: number) => ({ providers: { main: { ...config().providers.main, models: { thinker: reasoning, sampler: { ...sampling, temperature } } } } })
    expect(problems(withSampler(0))).toEqual([])
    expect(problems(withSampler(2))).toEqual([])
    expect(problems(withSampler(2.01))).toHaveLength(1)
    expect(problems(withSampler(-0.1))).toHaveLength(1)
  })

  test("the reasoning effort resolves from selection, model entry, to highest listed effort", () => {
    expect(callSettings(thinker, { temperature: null, reasoningEffort: "low" }).reasoning).toEqual({ effort: "low", summary: "auto" })
    expect(callSettings(thinker, { temperature: null, reasoningEffort: null }).reasoning).toEqual({ effort: "medium", summary: "auto" })
    expect(callSettings(thinker, { temperature: null, reasoningEffort: "extreme" }).reasoning).toEqual({ effort: "medium", summary: "auto" })
  })

  test("a reasoning model without a configured default falls back to its highest listed effort, and non-reasoning omits reasoning", () => {
    const bare: ConfiguredModel = { ...thinker, settings: {} }
    expect(callSettings(bare, { temperature: null, reasoningEffort: null })).toEqual({ reasoning: { effort: "high", summary: "auto" } })
    const reversed: ConfiguredModel = { ...thinker, efforts: ["high", "medium", "low"], settings: {} }
    expect(callSettings(reversed, { temperature: null, reasoningEffort: null })).toEqual({ reasoning: { effort: "high", summary: "auto" } })
    expect(callSettings(sampler, { temperature: null, reasoningEffort: "high" })).toEqual({ temperature: 0.7 })
  })

  test("the temperature resolves from selection to the model entry and is sent only with the capability", () => {
    expect(callSettings(sampler, { temperature: 0.2, reasoningEffort: null }).temperature).toBe(0.2)
    expect(callSettings(sampler, { temperature: null, reasoningEffort: null }).temperature).toBe(0.7)
    expect(callSettings({ ...sampler, settings: {} }, { temperature: null, reasoningEffort: null }).temperature).toBeUndefined()
    expect(callSettings(thinker, { temperature: 0.9, reasoningEffort: null })).not.toHaveProperty("temperature")
  })
})

describe("checkpoint window sizes and the working margin", () => {
  test("the size is the selected override, else the entry's setting, else the context limit capped at 480,000", () => {
    const large: ConfiguredModel = { ...thinker, contextLimit: 1_000_000, settings: {} }
    expect(maxCheckpointWindowSize(large, null)).toBe(480_000)
    expect(maxCheckpointWindowSize({ ...thinker, settings: {} }, null)).toBe(400_000)
    expect(maxCheckpointWindowSize({ ...large, settings: { maxCheckpointWindowSize: 600_000 } }, null)).toBe(600_000)
    expect(maxCheckpointWindowSize({ ...large, settings: { maxCheckpointWindowSize: 600_000 } }, 300_000)).toBe(300_000)
  })

  test("a maxCheckpointWindowSize above limit.context is refused", () => {
    expect(problems({ providers: { main: { ...config().providers.main, models: { thinker: { ...reasoning, maxCheckpointWindowSize: 400_001 } } } } })).toEqual([
      "ASHE_AGENT_PROVIDERS: the model main/thinker sets a maxCheckpointWindowSize of 400001, above the 400000 tokens of main/thinker's limit.context",
    ])
    expect(
      problems({
        titles: { helper: { preferredSettings: { model: { id: "main/thinker" }, maxCheckpointWindowSize: 400_000 } } },
      }),
    ).toEqual([])
    expect(
      problems({
        titles: { helper: { preferredSettings: { model: { id: "main/thinker" }, maxCheckpointWindowSize: 400_001 } } },
      }),
    ).toEqual([
      "ASHE_AGENT_TITLES: the title helper sets a maxCheckpointWindowSize of 400001, above the 400000 tokens of main/thinker's limit.context",
    ])
  })

  test("the working margin is the size less the seed, tool definitions, and reserve allowances", () => {
    expect(workingMargin(256_000)).toBe(WORKING_MARGIN)
    expect(workingMargin(480_000)).toBe(324_000)
  })

  test("each model and title preferred maxCheckpointWindowSize needs the working margin", () => {
    const small = (context: number) => ({ providers: { main: { ...config().providers.main, models: { thinker: { ...reasoning, limit: { context } } } } } })
    expect(problems(small(256_000))).toEqual([])
    expect(problems(small(255_999))).toEqual([
      "ASHE_AGENT_PROVIDERS: the model main/thinker leaves a working margin of 99999 tokens, below 100000",
    ])
    expect(
      problems({
        titles: { helper: { preferredSettings: { model: { id: "main/sampler" }, maxCheckpointWindowSize: 255_000 } } },
      }),
    ).toEqual([
      "ASHE_AGENT_TITLES: the title helper sets a maxCheckpointWindowSize that leaves a working margin of 99000 tokens, below 100000",
    ])
  })
})

describe("titles", () => {
  test("titles are 1 to 64 characters of lowercase words joined by single dashes", () => {
    for (const key of ["a", "code-reviewer", "r2-d2", "x".repeat(64)]) expect(isTitle(key)).toBe(true)
    for (const key of ["", "Code", "code_reviewer", "-a", "a-", "a--b", "a b", "x".repeat(65)]) expect(isTitle(key)).toBe(false)
    expect(problems({ titles: { "Code-Reviewer": {} } }).join("\n")).toContain('the key "Code-Reviewer" must be a title')
    expect(problems({ titles: { "code-reviewer": {} } })).toEqual([])
  })

  test("a display title is the key in capitalized words", () => {
    expect(displayTitle("code-reviewer")).toBe("Code Reviewer")
    expect(displayTitle("r2-d2")).toBe("R2 D2")
    expect(displayTitle("writer")).toBe("Writer")
  })

  test("the default title must be a configured title key", () => {
    expect(problems({ defaultTitle: "helper" })).toEqual(['ASHE_AGENT_DEFAULT_TITLE: names "helper", which is no title'])
    expect(problems({ defaultTitle: "helper", titles: { helper: {} } })).toEqual([])
  })

  test("a title file holds only a description of 1 to 1,024 characters, then its user instructions", () => {
    expect(parseTitleFile("---\ndescription: Reviews code\n---\nReview carefully.\n")).toEqual({ ok: true, description: "Reviews code", body: "Review carefully.\n" })
    expect(parseTitleFile(`---\ndescription: ${"d".repeat(1_024)}\n---\n`)).toMatchObject({ ok: true })
    expect(parseTitleFile(`---\ndescription: ${"d".repeat(1_025)}\n---\n`)).toEqual({ ok: false, reason: "its description is longer than 1024 characters" })
    expect(parseTitleFile("---\ndescription: d\nmodel: x\n---\n")).toEqual({ ok: false, reason: 'its frontmatter holds "model", not only description' })
    expect(parseTitleFile("No frontmatter.")).toEqual({ ok: false, reason: "its frontmatter has no description" })
    expect(parseTitleFile("---\ndescription: ''\n---\n")).toEqual({ ok: false, reason: "its frontmatter has no description" })
  })

  test("the time zone must be an IANA zone name", () => {
    expect(problems({ userTimeZone: "Europe/Berlin" })).toEqual([])
    expect(problems({ userTimeZone: "Mars/Olympus" })).toHaveLength(1)
  })
})

describe("wholly denied tools", () => {
  const rules = (permission: Parameters<typeof compileRules>[0]) => compileRules(permission, "/home/owner")

  test("a tool is wholly denied when the last rule matching its name denies the pattern *", () => {
    expect(whollyDenied(rules({ shell: "deny" }), "shell")).toBe(true)
    expect(whollyDenied(rules({ "docs_*": "deny" }), "docs_search")).toBe(true)
    expect(whollyDenied(rules("deny"), "execute")).toBe(true)
    expect(whollyDenied(rules({ shell: { "rm *": "deny" } }), "shell")).toBe(false)
    expect(whollyDenied(rules({ shell: "ask" }), "shell")).toBe(false)
    expect(whollyDenied(rules({}), "shell")).toBe(false)
  })

  test("a later narrower allow keeps the tool offered", () => {
    expect(whollyDenied(rules({ shell: { "*": "deny", "git status": "allow" } }), "shell")).toBe(false)
    expect(whollyDenied([...rules("deny"), { permission: "web", pattern: "https://docs.example.com/*", action: "allow" }], "web")).toBe(false)
    expect(whollyDenied([...rules({ shell: { "git *": "allow" } }), ...rules({ "*": "deny" })], "shell")).toBe(true)
  })
})
