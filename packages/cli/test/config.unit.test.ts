import { describe, expect, test } from "bun:test"
import type { FileRead, Sources } from "@ashe-agent/platform/inputs"
import {
  configuredApiToken,
  deriveHttpBase,
  deriveOrigin,
  InputValidationError,
  resolveCliInputs,
} from "../src/config.ts"

const defaultDirs = {
  home: "/home/alice",
  configHome: "/home/alice/.config",
  stateHome: "/home/alice/.local/state",
  cacheHome: "/home/alice/.cache",
} as const

const makeSources = (
  env: Record<string, string | undefined>,
  files: Record<string, { text: string; mode?: number }> = {},
): Sources => ({
  env,
  dirs: defaultDirs,
  readFile: (path): FileRead => {
    const file = files[path]
    if (file === undefined) return { kind: "absent" }
    return { kind: "ok", text: file.text, mode: file.mode ?? 0o600 }
  },
})

describe("resolveCliInputs", () => {
  test("defaults to XDG paths when ASHE_AGENT_HOME is unset", () => {
    const inputs = resolveCliInputs({ json: false }, makeSources({}))
    expect(inputs.home).toBeNull()
    expect(inputs.cliConfigFile).toBe("/home/alice/.config/ashe-agent/cli.json")
    expect(inputs.cliStateDir).toBe("/home/alice/.local/state/ashe-agent/cli")
    expect(inputs.cliServerUrl).toBeNull()
    expect(configuredApiToken(inputs)).toBeNull()
  })

  test("scopes cliConfigFile and cliStateDir under ASHE_AGENT_HOME from env or --home flag", () => {
    const fromEnv = resolveCliInputs({ json: false }, makeSources({ ASHE_AGENT_HOME: "/srv/aa" }))
    expect(fromEnv.home).toBe("/srv/aa")
    expect(fromEnv.cliConfigFile).toBe("/srv/aa/cli.json")
    expect(fromEnv.cliStateDir).toBe("/srv/aa/cli")

    const fromFlag = resolveCliInputs(
      { json: false, home: "/srv/override" },
      makeSources({ ASHE_AGENT_HOME: "/srv/aa" }),
    )
    expect(fromFlag.home).toBe("/srv/override")
    expect(fromFlag.cliConfigFile).toBe("/srv/override/cli.json")
    expect(fromFlag.cliStateDir).toBe("/srv/override/cli")
  })

  test("layers cli.json, environment, CLI flags, and 0600 protected token file", () => {
    const sources = makeSources(
      { ASHE_AGENT_CLI_DEFAULT_MODEL: "openai/env-model" },
      {
        "/srv/aa/cli.json": {
          text: JSON.stringify({
            cliServerUrl: "ws://127.0.0.1:4193/v1/ws",
            cliDefaultModel: "openai/config-model",
            cliDefaultTitle: "reviewer",
            cliMaxCheckpointWindowSize: 120_000,
          }),
          mode: 0o644,
        },
        "/srv/aa/token": { text: "tok-secret-123\n", mode: 0o600 },
      },
    )
    const inputs = resolveCliInputs(
      {
        json: false,
        home: "/srv/aa",
        server: "http://127.0.0.1:4999",
        tokenFile: "/srv/aa/token",
      },
      sources,
    )
    expect(inputs.cliServerUrl).toBe("ws://127.0.0.1:4999/v1/ws")
    expect(inputs.cliDefaultModel).toBe("openai/env-model")
    expect(inputs.cliDefaultTitle).toBe("reviewer")
    expect(inputs.cliMaxCheckpointWindowSize).toBe(120_000)
    expect(configuredApiToken(inputs)).toBe("tok-secret-123\n")
  })

  test("fails closed on non-owner-only, empty, or missing token file, or relative ASHE_AGENT_HOME", () => {
    const leaky = makeSources({}, { "/srv/aa/token": { text: "secret", mode: 0o644 } })
    expect(() => resolveCliInputs({ json: false, tokenFile: "/srv/aa/token" }, leaky)).toThrow(InputValidationError)

    const empty = makeSources({}, { "/srv/aa/empty": { text: "", mode: 0o600 } })
    expect(() => resolveCliInputs({ json: false, tokenFile: "/srv/aa/empty" }, empty)).toThrow(InputValidationError)

    expect(() => resolveCliInputs({ json: false, tokenFile: "/srv/aa/missing" }, makeSources({}))).toThrow(
      InputValidationError,
    )

    expect(() => resolveCliInputs({ json: false, home: "relative/home" }, makeSources({}))).toThrow(
      InputValidationError,
    )

    const inlineSecret = makeSources({}, { "/home/alice/.config/ashe-agent/cli.json": { text: JSON.stringify({ cliToken: "tok-inline" }), mode: 0o644 } })
    expect(() => resolveCliInputs({ json: false }, inlineSecret)).toThrow(InputValidationError)
  })
})

describe("deriveHttpBase and deriveOrigin", () => {
  test("maps ws/wss URLs to http/https bases and derives origins", () => {
    expect(deriveHttpBase("ws://127.0.0.1:4193/v1/ws")).toBe("http://127.0.0.1:4193")
    expect(deriveHttpBase("wss://agent.example.com/sub/v1/ws")).toBe("https://agent.example.com/sub")
    expect(deriveOrigin("wss://agent.example.com/sub/v1/ws", null)).toBe("https://agent.example.com")
    expect(deriveOrigin("ws://127.0.0.1:4193/v1/ws", "http://127.0.0.1:5173")).toBe("http://127.0.0.1:5173")
  })
})
