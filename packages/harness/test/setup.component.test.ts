import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readDiskFile } from "@ashe-agent/platform/inputs"
import { runInteractiveSetup } from "../src/setup/index.ts"
import { resolveInputs } from "../src/inputs/resolve.ts"

describe("interactive setup", () => {
  test("fails closed when not attached to a TTY", async () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-setup-nontty-"))
    try {
      await expect(
        runInteractiveSetup({
          configPath: join(root, "config.json"),
          stateDir: join(root, "state"),
          io: {
            isTTY: false,
            ask: async () => "",
            askSecret: async () => "",
            write: () => {},
          },
        }),
      ).rejects.toThrow("requires a TTY")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("writes protected API key, config.json, and applies migrations on TTY", async () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-setup-tty-"))
    try {
      const answers = ["1", "gpt-4.1", "n"]
      const configPath = join(root, "config.json")
      const stateDir = join(root, "state")
      const result = await runInteractiveSetup({
        configPath,
        stateDir,
        io: {
          isTTY: true,
          ask: async () => answers.shift() ?? "",
          askSecret: async () => "sk-interactive-secret",
          write: () => {},
        },
      })
      expect(result.providerId).toBe("openai")
      expect(result.defaultModel).toBe("openai/gpt-4.1")
      expect(result.appliedMigrations).toBeGreaterThan(0)
      expect(statSync(result.apiKeyFile).mode & 0o777).toBe(0o600)
      expect(readFileSync(result.apiKeyFile, "utf8")).toBe("sk-interactive-secret")
      const saved = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>
      expect(saved.defaultModel).toBe("openai/gpt-4.1")
      expect(saved.vendorTelemetryOptIn).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("telemetry opt-in enables and re-running setup with N disables vendorTelemetryOptIn", async () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-setup-telemetry-"))
    try {
      const configPath = join(root, "config.json")
      const stateDir = join(root, "state")
      const enableAnswers = ["1", "gpt-4.1", "y"]
      await runInteractiveSetup({
        configPath,
        stateDir,
        runMigrations: false,
        io: {
          isTTY: true,
          ask: async () => enableAnswers.shift() ?? "",
          askSecret: async () => "sk-telemetry-secret",
          write: () => {},
        },
      })
      const enabled = resolveInputs("serve", {
        env: { ASHE_AGENT_CONFIG_FILE: configPath, ASHE_AGENT_STATE_DIR: stateDir },
        dirs: { home: root, configHome: root, stateHome: stateDir, cacheHome: join(root, "cache") },
        readFile: readDiskFile,
      })
      expect(enabled.ok).toBe(true)
      if (enabled.ok) {
        expect(enabled.profile).toBe("production")
        expect(enabled.inputs.vendorTelemetryOptIn).toBe(true)
        expect(enabled.inputs.defaultModel).toBe("openai/gpt-4.1")
      }

      // Re-running setup and declining telemetry must actively disable the prior true value.
      const disableAnswers = ["1", "gpt-4.1", "n"]
      await runInteractiveSetup({
        configPath,
        stateDir,
        runMigrations: false,
        io: {
          isTTY: true,
          ask: async () => disableAnswers.shift() ?? "",
          askSecret: async () => "sk-telemetry-secret",
          write: () => {},
        },
      })
      const disabled = resolveInputs("serve", {
        env: { ASHE_AGENT_CONFIG_FILE: configPath, ASHE_AGENT_STATE_DIR: stateDir },
        dirs: { home: root, configHome: root, stateHome: stateDir, cacheHome: join(root, "cache") },
        readFile: readDiskFile,
      })
      expect(disabled.ok).toBe(true)
      if (disabled.ok) {
        expect(disabled.inputs.vendorTelemetryOptIn).toBe(false)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("rejects non-http(s) baseURL for custom provider", async () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-setup-url-"))
    try {
      const answers = ["3", "local", "ftp://example.com/v1"]
      await expect(
        runInteractiveSetup({
          configPath: join(root, "config.json"),
          stateDir: join(root, "state"),
          runMigrations: false,
          io: {
            isTTY: true,
            ask: async () => answers.shift() ?? "",
            askSecret: async () => "sk-x",
            write: () => {},
          },
        }),
      ).rejects.toThrow("valid http(s) URL")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
