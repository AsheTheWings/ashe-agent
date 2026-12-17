import { describe, expect, test } from "bun:test"
import { Redacted, Result } from "effect"
import { readConnectionTokens, readProtectedFile, readProviderKeys, resolveInputs, type FileRead, type Sources } from "../src/inputs/resolve.ts"

const dirs = { home: "/home/owner", configHome: "/home/owner/.config/ashe-agent", stateHome: "/home/owner/.local/state/ashe-agent", cacheHome: "/home/owner/.cache/ashe-agent" }
const configPath = "/home/owner/.config/ashe-agent/config.json"
const keyPath = "/run/ashe-agent/exa-api-key"

const modelEntry = { limit: { context: 400_000 }, capabilities: { input: ["text", "image"] } }
const providers = { main: { baseURL: "http://127.0.0.1:8317/v1", apiKeyFile: "/run/ashe-agent/main-key", models: { "model-a": modelEntry } } }

/** Sources with the given process input and files, everything else absent. */
const sources = (
  env: Record<string, string>,
  files: Record<string, FileRead> = {},
): Sources => ({
  env: { ASHE_AGENT_PROFILE: "development", ...env },
  dirs,
  readFile: (path) => files[path] ?? { kind: "absent" },
})

const protectedFile = (text: string, mode = 0o600): FileRead => ({ kind: "ok", text, mode })
const configFile = (config: unknown): FileRead => ({ kind: "ok", text: JSON.stringify(config), mode: 0o644 })

/** Process input that satisfies every input serve requires in development, with the Exa key file as a protected input. */
const serveEnv = {
  ASHE_AGENT_EXA_API_KEY_FILE: keyPath,
  ASHE_AGENT_PROVIDERS: JSON.stringify(providers),
  ASHE_AGENT_DEFAULT_MODEL: "main/model-a",
}
const serveFiles = { [keyPath]: protectedFile("sk-test-key") }

const issuesOf = (resolution: ReturnType<typeof resolveInputs>) =>
  resolution.ok ? [] : resolution.issues.map((issue) => issue.input)

describe("profiles", () => {
  test("an absent profile defaults to production", () => {
    const resolution = resolveInputs("token", { ...sources({}), env: {} })
    expect(resolution.ok).toBe(true)
    if (resolution.ok) expect(resolution.profile).toBe("production")
  })

  test("an unknown profile is refused", () => {
    const resolution = resolveInputs("token", sources({ ASHE_AGENT_PROFILE: "staging" }))
    expect(issuesOf(resolution)).toEqual(["ASHE_AGENT_PROFILE"])
  })

  test("an invalid profile still reports invalid process input", () => {
    const resolution = resolveInputs("token", sources({ ASHE_AGENT_PROFILE: "staging", ASHE_AGENT_STATE_DIR: "state" }))
    expect(issuesOf(resolution).sort()).toEqual(["ASHE_AGENT_PROFILE", "ASHE_AGENT_STATE_DIR"])
  })

  test("an invalid profile still reports the config file and protected files", () => {
    const env = { ...serveEnv, ASHE_AGENT_PROFILE: "staging" }
    const files = { [configPath]: { kind: "ok", text: "{", mode: 0o644 } as const }
    expect(issuesOf(resolveInputs("serve", sources(env, files))).sort()).toEqual([
      "ASHE_AGENT_CONFIG_FILE",
      "ASHE_AGENT_EXA_API_KEY_FILE",
      "ASHE_AGENT_PROFILE",
    ])
  })
})

describe("defaults", () => {
  test("development defaults apply and paths follow the XDG directories", () => {
    const resolution = resolveInputs("serve", sources(serveEnv, serveFiles))
    if (!resolution.ok) throw new Error(JSON.stringify(resolution.issues))
    expect(resolution.inputs.listenHost).toBe("127.0.0.1")
    expect(resolution.inputs.listenPort).toBe(7420)
    expect(resolution.inputs.stateDir).toBe("/home/owner/.local/state/ashe-agent")
    expect(resolution.inputs.instructionsFile).toBe("/home/owner/.config/ashe-agent/AGENTS.md")
    expect(resolution.inputs.titlesDir).toBe("/home/owner/.config/ashe-agent/titles")
    expect(resolution.inputs.scratchRoot).toBe("/home/owner/.cache/ashe-agent/scratch")
    expect(resolution.inputs.userTimeZone).toBe("UTC")
    expect(resolution.inputs.titles).toEqual({})
    expect(resolution.inputs.defaultTitle).toBeNull()
    expect(resolution.inputs.auxiliaryModels).toEqual({})
    expect(resolution.inputs.skillRoots).toEqual([
      "/home/owner/.agents/skills",
      "/home/owner/.config/ashe-agent/skills",
    ])
    expect(resolution.inputs.shellYieldMs).toBe(30_000)
    expect(resolution.inputs.contentMaxOriginalBytes).toBe(32 * 1024 ** 2)
    expect(resolution.inputs.contentMaxImageBytes).toBe(20 * 1024 ** 2)
    expect(resolution.inputs.contentMaxAttachments).toBe(10)
    expect(resolution.inputs.contentMaxSubmissionBytes).toBe(128 * 1024 ** 2)
    expect(resolution.inputs.contentUploadQuotaBytes).toBe(512 * 1024 ** 2)
    expect(resolution.inputs.contentUploadExpiryMs).toBe(24 * 60 * 60 * 1_000)
    expect(resolution.inputs.contentUploadChunkBytes).toBe(1024 ** 2)
    expect(resolution.inputs.conversionDataLimitBytes).toBe(4 * 1024 ** 3)
    expect(resolution.inputs.conversionStackLimitBytes).toBe(8 * 1024 ** 2)
    expect(resolution.inputs.conversionCpuSeconds).toBe(20)
    expect(resolution.inputs.conversionWallMs).toBe(30_000)
    expect(resolution.inputs.conversionOutputBytes).toBe(128 * 1024 ** 2)
    expect(resolution.inputs.conversionActiveWorkers).toBe(2)
    expect(resolution.inputs.conversionQueuedJobs).toBe(16)
    expect(resolution.inputs.sqlite3Path).toBe("/usr/bin/sqlite3")
  })

  test("production provides safe personal-harness defaults and leaves unconfigured operator OTLP dormant", () => {
    const resolution = resolveInputs("serve", sources({ ...serveEnv, ASHE_AGENT_PROFILE: "production" }, serveFiles))
    if (!resolution.ok) throw new Error(JSON.stringify(resolution.issues))
    expect(resolution.inputs.listenHost).toBe("127.0.0.1")
    expect(resolution.inputs.listenPort).toBe(7430)
    expect(resolution.inputs.deploymentEnvironment).toBe("production")
    expect(resolution.inputs.otlpEndpoint).toBeNull()
    expect(resolution.inputs.userTimeZone.length).toBeGreaterThan(0)
  })

  test("explicit OTEL_*_EXPORTER=otlp without OTEL_EXPORTER_OTLP_ENDPOINT fails closed in production", () => {
    const fromEnv = resolveInputs(
      "serve",
      sources({ ...serveEnv, ASHE_AGENT_PROFILE: "production", OTEL_TRACES_EXPORTER: "otlp" }, serveFiles),
    )
    expect(issuesOf(fromEnv)).toEqual(["OTEL_EXPORTER_OTLP_ENDPOINT"])

    const fromConfig = resolveInputs(
      "serve",
      sources(
        { ...serveEnv, ASHE_AGENT_PROFILE: "production" },
        { ...serveFiles, [configPath]: configFile({ logsExporter: "otlp" }) },
      ),
    )
    expect(issuesOf(fromConfig)).toEqual(["OTEL_EXPORTER_OTLP_ENDPOINT"])

    const explicitNone = resolveInputs(
      "serve",
      sources({ ...serveEnv, ASHE_AGENT_PROFILE: "production", OTEL_TRACES_EXPORTER: "none" }, serveFiles),
    )
    expect(explicitNone.ok).toBe(true)
  })

  test("providers and defaultModel remain required in production", () => {
    const resolution = resolveInputs("serve", sources({ ASHE_AGENT_PROFILE: "production" }))
    expect(issuesOf(resolution).sort()).toEqual(["ASHE_AGENT_DEFAULT_MODEL", "ASHE_AGENT_PROVIDERS"])
  })

  test("production serve resolves cleanly without OAuth, password, or origins inputs", () => {
    const resolution = resolveInputs(
      "serve",
      sources(
        {
          ...serveEnv,
          ASHE_AGENT_PROFILE: "production",
          ASHE_AGENT_LISTEN_PORT: "7420",
          ASHE_AGENT_USER_TIME_ZONE: "UTC",
          ASHE_AGENT_DEPLOYMENT_ENVIRONMENT: "production",
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
        },
        serveFiles,
      ),
    )
    expect(resolution.ok).toBe(true)
  })

  test("a process validates only the inputs it uses", () => {
    const resolution = resolveInputs("token", sources({ ASHE_AGENT_PROVIDERS: "not json" }))
    expect(resolution.ok).toBe(true)
  })
})

describe("protected inputs", () => {
  test("a missing protected file is refused", () => {
    const resolution = resolveInputs("serve", sources(serveEnv))
    expect(issuesOf(resolution)).toEqual(["ASHE_AGENT_EXA_API_KEY_FILE"])
  })

  test("an optional protected input without its file input is null", () => {
    const { ASHE_AGENT_EXA_API_KEY_FILE: _, ...withoutKey } = serveEnv
    const resolution = resolveInputs("serve", sources(withoutKey))
    expect(resolution.ok && resolution.inputs.exaApiKey).toBeNull()
  })

  test("the value is the file's bytes, redacted", () => {
    const resolution = resolveInputs("serve", sources(serveEnv, { [keyPath]: protectedFile("sk-test-key\n") }))
    if (!resolution.ok) throw new Error(JSON.stringify(resolution.issues))
    const key = resolution.inputs.exaApiKey
    expect(key).not.toBeNull()
    expect(Redacted.value(key!)).toBe("sk-test-key\n")
    expect(String(key)).not.toContain("sk-test-key")
  })

  test("a file its group or others can read is refused", () => {
    const resolution = resolveInputs("serve", sources(serveEnv, { [keyPath]: protectedFile("sk-test-key", 0o640) }))
    expect(issuesOf(resolution)).toEqual(["ASHE_AGENT_EXA_API_KEY_FILE"])
  })

  test("a protected input in the config file is refused", () => {
    const resolution = resolveInputs(
      "serve",
      sources(serveEnv, { ...serveFiles, [configPath]: configFile({ exaApiKey: "sk-test-key" }) }),
    )
    expect(issuesOf(resolution)).toEqual(['config file key "exaApiKey"'])
  })

  test("issues never carry a protected value", () => {
    const resolution = resolveInputs(
      "serve",
      sources(serveEnv, { ...serveFiles, [configPath]: configFile({ exaApiKey: "sk-secret-marker" }) }),
    )
    expect(JSON.stringify(resolution)).not.toContain("sk-secret-marker")
  })

  test("the protected file reader refuses files others can access and redacts the rest", () => {
    const files: Record<string, FileRead> = {
      "/run/a": protectedFile("token-a", 0o600),
      "/run/b": protectedFile("token-b", 0o604),
      "/run/c": { kind: "error", message: "EACCES" },
    }
    const reader = (path: string) => files[path] ?? ({ kind: "absent" } as const)
    const ok = readProtectedFile("/run/a", reader)
    expect(Result.isSuccess(ok) && Redacted.value(ok.success)).toBe("token-a")
    expect(Result.isFailure(readProtectedFile("/run/b", reader))).toBe(true)
    expect(Result.isFailure(readProtectedFile("/run/c", reader))).toBe(true)
    expect(Result.isFailure(readProtectedFile("/run/none", reader))).toBe(true)
  })
})

describe("malformed values", () => {
  test("a non-numeric port is refused", () => {
    const resolution = resolveInputs("serve", sources({ ...serveEnv, ASHE_AGENT_LISTEN_PORT: "http" }, serveFiles))
    expect(issuesOf(resolution)).toEqual(["ASHE_AGENT_LISTEN_PORT"])
  })

  test("a port out of range is refused", () => {
    const resolution = resolveInputs("serve", sources({ ...serveEnv, ASHE_AGENT_LISTEN_PORT: "70000" }, serveFiles))
    expect(issuesOf(resolution)).toEqual(["ASHE_AGENT_LISTEN_PORT"])
  })

  test("port 0 is accepted", () => {
    const resolution = resolveInputs("serve", sources({ ...serveEnv, ASHE_AGENT_LISTEN_PORT: "0" }, serveFiles))
    expect(resolution.ok && resolution.inputs.listenPort).toBe(0)
  })

  test("a relative path is refused", () => {
    const resolution = resolveInputs("token", sources({ ASHE_AGENT_STATE_DIR: "state" }))
    expect(issuesOf(resolution)).toEqual(["ASHE_AGENT_STATE_DIR"])
  })

  test("an unknown config file key is refused", () => {
    const resolution = resolveInputs("token", sources({}, { [configPath]: configFile({ listenPrt: 1 }) }))
    expect(issuesOf(resolution)).toEqual(['config file key "listenPrt"'])
  })

  test("a config file that is not JSON is refused", () => {
    const resolution = resolveInputs("token", sources({}, { [configPath]: { kind: "ok", text: "{", mode: 0o644 } }))
    expect(issuesOf(resolution)).toEqual(["ASHE_AGENT_CONFIG_FILE"])
  })

  test("an unreadable config file is refused", () => {
    const resolution = resolveInputs("token", sources({}, { [configPath]: { kind: "error", message: "EACCES" } }))
    expect(issuesOf(resolution)).toEqual(["ASHE_AGENT_CONFIG_FILE"])
  })

  test("an MCP server named after a reserved namespace is refused", () => {
    const env = {
      ...serveEnv,
      ASHE_AGENT_MCP_SERVERS: JSON.stringify({ shell: { type: "stdio", command: "server" } }),
    }
    expect(issuesOf(resolveInputs("serve", sources(env, serveFiles)))).toEqual(["ASHE_AGENT_MCP_SERVERS"])
  })

  test("an MCP server cannot claim the session or db namespace", () => {
    for (const reserved of ["session", "db"]) {
      const env = {
        ...serveEnv,
        ASHE_AGENT_MCP_SERVERS: JSON.stringify({ [reserved]: { type: "stdio", command: "server" } }),
      }
      expect(issuesOf(resolveInputs("serve", sources(env, serveFiles)))).toEqual(["ASHE_AGENT_MCP_SERVERS"])
    }
  })

  test("agentDbMaxBytesPerDb enforces at least one 4096-byte SQLite page", () => {
    for (const bad of ["0", "4095"]) {
      const env = { ...serveEnv, ASHE_AGENT_AGENT_DB_MAX_BYTES_PER_DB: bad }
      expect(issuesOf(resolveInputs("serve", sources(env, serveFiles)))).toEqual(["ASHE_AGENT_AGENT_DB_MAX_BYTES_PER_DB"])
    }
    const ok = resolveInputs("serve", sources({ ...serveEnv, ASHE_AGENT_AGENT_DB_MAX_BYTES_PER_DB: "4096" }, serveFiles))
    expect(ok.ok).toBe(true)
  })

  test("an MCP server accepts only codemode false", () => {
    const withCodemode = (codemode: boolean) =>
      resolveInputs("serve", sources({
        ...serveEnv,
        ASHE_AGENT_MCP_SERVERS: JSON.stringify({ docs: { type: "http", url: "https://mcp.example.com", codemode } }),
      }, serveFiles))
    expect(withCodemode(false).ok).toBe(true)
    expect(issuesOf(withCodemode(true))).toEqual(["ASHE_AGENT_MCP_SERVERS"])
  })

  test("every problem is reported at once", () => {
    const env = { ...serveEnv, ASHE_AGENT_LISTEN_PORT: "-1", ASHE_AGENT_SHELL_YIELD_MS: "10" }
    expect(issuesOf(resolveInputs("serve", sources(env, serveFiles))).sort()).toEqual([
      "ASHE_AGENT_LISTEN_PORT",
      "ASHE_AGENT_SHELL_YIELD_MS",
    ])
  })
})

describe("boundaries", () => {
  const accepts = (env: Record<string, string>) => resolveInputs("serve", sources({ ...serveEnv, ...env }, serveFiles)).ok

  test("the listen port spans 0 to 65535", () => {
    expect(accepts({ ASHE_AGENT_LISTEN_PORT: "65535" })).toBe(true)
    expect(accepts({ ASHE_AGENT_LISTEN_PORT: "65536" })).toBe(false)
    expect(accepts({ ASHE_AGENT_LISTEN_PORT: "-1" })).toBe(false)
    expect(accepts({ ASHE_AGENT_LISTEN_PORT: "7420.5" })).toBe(false)
  })

  test("the shell yield spans 250 to 240000 ms", () => {
    expect(accepts({ ASHE_AGENT_SHELL_YIELD_MS: "250" })).toBe(true)
    expect(accepts({ ASHE_AGENT_SHELL_YIELD_MS: "249" })).toBe(false)
    expect(accepts({ ASHE_AGENT_SHELL_YIELD_MS: "240000" })).toBe(true)
    expect(accepts({ ASHE_AGENT_SHELL_YIELD_MS: "240001" })).toBe(false)
  })

  test("counts and budgets are at least 1", () => {
    expect(accepts({ ASHE_AGENT_SHELL_MAX_PROCESSES: "1" })).toBe(true)
    expect(accepts({ ASHE_AGENT_SHELL_MAX_PROCESSES: "0" })).toBe(false)
    expect(accepts({ ASHE_AGENT_SHELL_MAX_OUTPUT_TOKENS: "1" })).toBe(true)
    expect(accepts({ ASHE_AGENT_SHELL_MAX_OUTPUT_TOKENS: "0" })).toBe(false)
    expect(accepts({ ASHE_AGENT_CODE_MODE_LIMITS: JSON.stringify({ toolCalls: 1 }) })).toBe(true)
    expect(accepts({ ASHE_AGENT_CODE_MODE_LIMITS: JSON.stringify({ toolCalls: 0 }) })).toBe(false)
    expect(accepts({ ASHE_AGENT_MEMORY_COHERENCE_IDLE_MS: "1" })).toBe(true)
    expect(accepts({ ASHE_AGENT_MEMORY_COHERENCE_IDLE_MS: "0" })).toBe(false)
  })

  test("memory limits enforce built-in minimums", () => {
    expect(accepts({ ASHE_AGENT_MEMORY_MAX_FILE_CHARS: "256" })).toBe(true)
    expect(accepts({ ASHE_AGENT_MEMORY_MAX_FILE_CHARS: "255" })).toBe(false)
    expect(accepts({ ASHE_AGENT_MEMORY_MAX_FILE_CHARS: "0" })).toBe(false)
    expect(accepts({ ASHE_AGENT_MEMORY_MAX_FILES: "2" })).toBe(true)
    expect(accepts({ ASHE_AGENT_MEMORY_MAX_FILES: "1" })).toBe(false)
    expect(accepts({ ASHE_AGENT_MEMORY_MAX_FILES: "0" })).toBe(false)
  })
})

describe("layer precedence", () => {
  test("the config file overrides a default and process input overrides the config file", () => {
    const files = { ...serveFiles, [configPath]: configFile({ listenHost: "0.0.0.0", listenPort: 9000 }) }
    const resolution = resolveInputs("serve", sources({ ...serveEnv, ASHE_AGENT_LISTEN_PORT: "9100" }, files))
    if (!resolution.ok) throw new Error(JSON.stringify(resolution.issues))
    expect(resolution.inputs.listenHost).toBe("0.0.0.0")
    expect(resolution.inputs.listenPort).toBe(9100)
  })

  test("process input names another config file", () => {
    const other = "/etc/ashe-agent/config.json"
    const files = { ...serveFiles, [other]: configFile({ listenHost: "10.0.0.1" }) }
    const resolution = resolveInputs("serve", sources({ ...serveEnv, ASHE_AGENT_CONFIG_FILE: other }, files))
    expect(resolution.ok && resolution.inputs.listenHost).toBe("10.0.0.1")
  })

  test("the config file cannot name another config file", () => {
    const resolution = resolveInputs("token", sources({}, { [configPath]: configFile({ configFile: "/tmp/x.json" }) }))
    expect(issuesOf(resolution)).toEqual(['config file key "configFile"'])
  })

  test("providers set by the config file are used when process input sets none", () => {
    const { ASHE_AGENT_PROVIDERS: _, ...env } = serveEnv
    const files = { ...serveFiles, [configPath]: configFile({ providers }) }
    const resolution = resolveInputs("serve", sources(env, files))
    expect(resolution.ok && (resolution.inputs.providers as unknown)).toEqual(providers)
  })
})

describe("ASHE_AGENT_HOME", () => {
  test("ASHE_AGENT_HOME scopes server defaults without leaking host skill roots", () => {
    const customHome = "/srv/ashe-isolated/"
    const homeConfig = "/srv/ashe-isolated/config.json"
    const files = {
      ...serveFiles,
      [homeConfig]: configFile({
        listenPort: 8899,
      }),
    }
    const served = resolveInputs("serve", sources({ ...serveEnv, ASHE_AGENT_HOME: customHome }, files))
    if (!served.ok) throw new Error(JSON.stringify(served.issues))
    expect(served.inputs.home).toBe(customHome)
    expect(served.inputs.configFile).toBe(homeConfig)
    expect(served.inputs.stateDir).toBe("/srv/ashe-isolated/state")
    expect(served.inputs.instructionsFile).toBe("/srv/ashe-isolated/AGENTS.md")
    expect(served.inputs.titlesDir).toBe("/srv/ashe-isolated/titles")
    expect(served.inputs.scratchRoot).toBe("/srv/ashe-isolated/cache/scratch")
    expect(served.inputs.skillRoots).toEqual(["/srv/ashe-isolated/skills"])
    expect(served.inputs.listenPort).toBe(8899)
  })

  test("individual path inputs still override ASHE_AGENT_HOME", () => {
    const res = resolveInputs(
      "serve",
      sources(
        {
          ...serveEnv,
          ASHE_AGENT_HOME: "/srv/ashe-isolated",
          ASHE_AGENT_STATE_DIR: "/mnt/data/state",
          ASHE_AGENT_SCRATCH_ROOT: "/tmp/scratch",
        },
        serveFiles,
      ),
    )
    if (!res.ok) throw new Error(JSON.stringify(res.issues))
    expect(res.inputs.stateDir).toBe("/mnt/data/state")
    expect(res.inputs.scratchRoot).toBe("/tmp/scratch")
    expect(res.inputs.titlesDir).toBe("/srv/ashe-isolated/titles")
  })

  test("relative ASHE_AGENT_HOME skips default XDG config.json and setting home in config.json fails closed", () => {
    const relative = resolveInputs(
      "token",
      sources({ ASHE_AGENT_HOME: "relative/home" }, { [configPath]: { kind: "ok", text: "{", mode: 0o644 } }),
    )
    expect(issuesOf(relative)).toEqual(["ASHE_AGENT_HOME"])

    const fromConfig = resolveInputs("token", sources({}, { [configPath]: configFile({ home: "/tmp/other" }) }))
    expect(issuesOf(fromConfig)).toEqual(['config file key "home"'])
  })
})

describe("connections inputs", () => {
  const connTokenPath = "/run/ashe-agent/connection-main"
  const connFiles = { ...serveFiles, [connTokenPath]: protectedFile("connector-token-secret") }

  test("serve defaults leave connections empty with bounded ceilings", () => {
    const resolution = resolveInputs("serve", sources(serveEnv, serveFiles))
    if (!resolution.ok) throw new Error(JSON.stringify(resolution.issues))
    expect(resolution.inputs.connections).toEqual({})
    expect(resolution.inputs.relayMaxConcurrentStreams).toBe(64)
    expect(resolution.inputs.relayMaxFrameBytes).toBe(2 * 1024 * 1024)
    expect(resolution.inputs.relayReconnectMaxMs).toBe(30_000)
  })

  test("enforces TLS on connection URLs, bounds on relayMaxFrameBytes, and token permissions", () => {
    const devLoopback = resolveInputs(
      "serve",
      sources(
        {
          ...serveEnv,
          ASHE_AGENT_CONNECTIONS: JSON.stringify({
            local: { url: "ws://127.0.0.1:8080/v1/relay/connect", tokenFile: connTokenPath },
          }),
        },
        connFiles,
      ),
    )
    expect(devLoopback.ok).toBe(true)

    const devRemoteWs = resolveInputs(
      "serve",
      sources(
        {
          ...serveEnv,
          ASHE_AGENT_CONNECTIONS: JSON.stringify({
            remote: { url: "ws://relay.example.com/v1/relay/connect", tokenFile: connTokenPath },
          }),
        },
        connFiles,
      ),
    )
    expect(issuesOf(devRemoteWs)).toEqual(["ASHE_AGENT_CONNECTIONS"])

    const prodLoopbackWs = resolveInputs(
      "serve",
      sources(
        {
          ...serveEnv,
          ASHE_AGENT_PROFILE: "production",
          ASHE_AGENT_LISTEN_PORT: "7420",
          ASHE_AGENT_USER_TIME_ZONE: "UTC",
          ASHE_AGENT_DEPLOYMENT_ENVIRONMENT: "production",
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
          ASHE_AGENT_CONNECTIONS: JSON.stringify({
            local: { url: "ws://127.0.0.1:8080/v1/relay/connect", tokenFile: connTokenPath },
          }),
        },
        connFiles,
      ),
    )
    expect(issuesOf(prodLoopbackWs)).toEqual(["ASHE_AGENT_CONNECTIONS"])

    const tooSmallFrame = resolveInputs(
      "serve",
      sources({ ...serveEnv, ASHE_AGENT_RELAY_MAX_FRAME_BYTES: "65535" }, serveFiles),
    )
    expect(issuesOf(tooSmallFrame)).toEqual(["ASHE_AGENT_RELAY_MAX_FRAME_BYTES"])

    const minFrame = resolveInputs(
      "serve",
      sources({ ...serveEnv, ASHE_AGENT_RELAY_MAX_FRAME_BYTES: "65536" }, serveFiles),
    )
    expect(minFrame.ok && minFrame.inputs.relayMaxFrameBytes).toBe(65_536)

    const laxRead = readConnectionTokens(
      { main: { url: "wss://relay.example.com/v1/relay/connect", tokenFile: connTokenPath } },
      (p) => (p === connTokenPath ? protectedFile("secret", 0o644) : { kind: "absent" }),
    )
    expect(Result.isFailure(laxRead)).toBe(true)

    const emptyRead = readConnectionTokens(
      { main: { url: "wss://relay.example.com/v1/relay/connect", tokenFile: connTokenPath } },
      (p) => (p === connTokenPath ? protectedFile("", 0o600) : { kind: "absent" }),
    )
    expect(Result.isFailure(emptyRead)).toBe(true)

    const disabledSkipped = readConnectionTokens(
      { main: { url: "wss://relay.example.com/v1/relay/connect", tokenFile: "/nonexistent", enabled: false } },
      () => ({ kind: "absent" }),
    )
    expect(Result.isSuccess(disabledSkipped) && disabledSkipped.success.size).toBe(0)
  })

  test("connect process resolves configFile and stateDir without requiring providers", () => {
    const resolution = resolveInputs("connect", sources({}))
    expect(resolution.ok).toBe(true)
  })
})
