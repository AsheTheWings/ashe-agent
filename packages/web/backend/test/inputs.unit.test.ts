import { describe, expect, test } from "bun:test"
import type { FileRead, Sources } from "@ashe-agent/platform/inputs"
import { resolveWebInputs } from "../src/inputs/resolve.ts"

const dirs = {
  home: "/home/owner",
  configHome: "/home/owner/.config",
  stateHome: "/home/owner/.local/state",
  cacheHome: "/home/owner/.cache",
}

const sources = (env: Record<string, string>, files: Record<string, FileRead> = {}): Sources => ({
  env: { ASHE_AGENT_PROFILE: "development", ...env },
  dirs,
  readFile: (path) => files[path] ?? { kind: "absent" },
})

const issuesOf = (resolution: ReturnType<typeof resolveWebInputs>) =>
  resolution.ok ? [] : resolution.issues.map((issue) => issue.input)

describe("web backend inputs", () => {
  test("webServe and webMigrate require their paths without null defaults while webDb omits migrations", () => {
    const serveMissing = resolveWebInputs("webServe", sources({ ASHE_AGENT_PROFILE: "development" }))
    expect(issuesOf(serveMissing)).toEqual([
      "ASHE_AGENT_WEB_OBSERVER_CREDENTIAL_FILE",
      "ASHE_AGENT_WEB_ASSETS_DIR",
      "ASHE_AGENT_WEB_MIGRATIONS_DIR",
    ])
    const migrateMissing = resolveWebInputs("webMigrate", sources({ ASHE_AGENT_PROFILE: "development" }))
    expect(issuesOf(migrateMissing)).toEqual(["ASHE_AGENT_WEB_MIGRATIONS_DIR"])
    const dbOk = resolveWebInputs("webDb", sources({ ASHE_AGENT_PROFILE: "development" }))
    expect(dbOk.ok).toBe(true)
  })

  test("devWeb resolves only its own inputs with loopback web backend and empty allowed-host defaults", () => {
    const defaults = resolveWebInputs("devWeb", sources({}))
    expect(defaults.ok && defaults.inputs.devWebAllowedHosts).toEqual([])
    expect(defaults.ok && defaults.inputs.devWebBackendUrl).toBe("http://127.0.0.1:7430")
    const configured = resolveWebInputs("devWeb", sources({ ASHE_AGENT_DEV_WEB_ALLOWED_HOSTS: '["dev.example"]' }))
    expect(configured.ok && configured.inputs.devWebAllowedHosts).toEqual(["dev.example"])
    expect(resolveWebInputs("webDb", sources({ ASHE_AGENT_DEV_WEB_ALLOWED_HOSTS: "invalid" })).ok).toBe(true)
  })

  test("the development backend URL accepts HTTP(S) URLs and refuses malformed or credential-bearing URLs", () => {
    for (const url of ["http://127.0.0.1:7430", "https://web.example"]) {
      const resolved = resolveWebInputs("devWeb", sources({ ASHE_AGENT_DEV_WEB_BACKEND_URL: url }))
      expect(resolved.ok && resolved.inputs.devWebBackendUrl).toBe(url)
    }
    for (const url of ["", "/v1", "ws://127.0.0.1:7430/v1/ws", "http://", "http://user:secret@web.example", "http://web.example#fragment"]) {
      expect(issuesOf(resolveWebInputs("devWeb", sources({ ASHE_AGENT_DEV_WEB_BACKEND_URL: url })))).toContain("ASHE_AGENT_DEV_WEB_BACKEND_URL")
    }
  })

  test("ASHE_AGENT_HOME scopes web.json and webStateDir and rejects unknown keys in web.json", () => {
    const customHome = "/srv/ashe-isolated/"
    const webConfig = "/srv/ashe-isolated/web.json"
    const dbOk = resolveWebInputs(
      "webDb",
      sources(
        { ASHE_AGENT_HOME: customHome },
        { [webConfig]: { kind: "ok", text: JSON.stringify({ webInactivityDays: 5 }), mode: 0o644 } },
      ),
    )
    if (!dbOk.ok) throw new Error(JSON.stringify(dbOk.issues))
    expect(dbOk.inputs.webConfigFile).toBe(webConfig)
    expect(dbOk.inputs.webStateDir).toBe("/srv/ashe-isolated/web")

    const unknown = resolveWebInputs(
      "webDb",
      sources(
        { ASHE_AGENT_HOME: customHome },
        { [webConfig]: { kind: "ok", text: JSON.stringify({ listenPort: 7420 }), mode: 0o644 } },
      ),
    )
    expect(issuesOf(unknown)).toEqual(['config file key "listenPort"'])
  })
})
