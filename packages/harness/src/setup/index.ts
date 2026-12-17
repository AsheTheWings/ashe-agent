import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { secretsDir, writeProtectedSecret } from "@ashe-agent/platform/secrets"
import { openDatabase, databasePath } from "../store/database.ts"
import { applyMigrations, discoverMigrations } from "../store/migrations.ts"
import { migrationFiles } from "../store/migration-files.ts"

export interface ProviderPreset {
  readonly id: string
  readonly label: string
  readonly baseURL: string
  readonly defaultModel: string
  readonly contextLimit: number
  readonly inputCapabilities: ReadonlyArray<"text" | "image" | "pdf">
}

export const PROVIDER_PRESETS: ReadonlyArray<ProviderPreset> = [
  {
    id: "openai",
    label: "OpenAI",
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    contextLimit: 1_047_576,
    inputCapabilities: ["text", "image", "pdf"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-4.1",
    contextLimit: 1_047_576,
    inputCapabilities: ["text", "image"],
  },
]

export interface SetupPromptIO {
  readonly isTTY: boolean
  readonly ask: (question: string) => Promise<string>
  readonly askSecret: (question: string) => Promise<string>
  readonly write: (text: string) => void
}

/** Reads a line from a TTY without echoing characters, printing `*` per byte or hiding input. */
export const readMaskedLine = async (prompt: string): Promise<string> => {
  process.stdout.write(prompt)
  return await new Promise<string>((resolve, reject) => {
    const stdin = process.stdin
    const wasRaw = stdin.isRaw
    let value = ""
    const cleanup = () => {
      stdin.off("data", onData)
      stdin.off("error", onError)
      if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw))
      stdin.pause()
    }
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onData = (chunk: Buffer) => {
      const str = chunk.toString("utf8")
      for (const ch of str) {
        if (ch === "\r" || ch === "\n") {
          process.stdout.write("\n")
          cleanup()
          resolve(value)
          return
        }
        if (ch === "\u0003") {
          process.stdout.write("\n")
          cleanup()
          reject(new Error("aborted"))
          return
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1)
          continue
        }
        value += ch
      }
    }
    if (stdin.isTTY) stdin.setRawMode(true)
    stdin.resume()
    stdin.on("data", onData)
    stdin.on("error", onError)
  })
}

export const defaultSetupIO = (): SetupPromptIO => ({
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ask: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await new Promise<string>((resolve) => rl.question(question, resolve))
    } finally {
      rl.close()
    }
  },
  askSecret: readMaskedLine,
  write: (text) => {
    process.stdout.write(text)
  },
})

/** Reads an existing JSON config file object, or returns an empty object if absent. */
export const readConfigObject = (configPath: string): Record<string, unknown> => {
  if (!existsSync(configPath)) return {}
  const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"))
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`config file ${configPath} must hold a JSON object`)
  }
  return parsed as Record<string, unknown>
}

/** Atomically writes `config` to `configPath` with pretty JSON formatting. */
export const writeConfigObject = (configPath: string, config: Readonly<Record<string, unknown>>): void => {
  const parent = dirname(configPath)
  mkdirSync(parent, { recursive: true })
  const tmp = join(parent, `.config-${process.pid}-${Date.now()}.tmp`)
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf8")
  renameSync(tmp, configPath)
}

export interface SetupResult {
  readonly providerId: string
  readonly defaultModel: string
  readonly apiKeyFile: string
  readonly configPath: string
  readonly appliedMigrations: number
}

/**
 * Runs interactive first-run setup: prompts for provider, default model, masked
 * API key (saved in `<stateDir>/secrets/provider-<id>`), and optional telemetry
 * opt-in, writes `config.json`, and applies pending database migrations.
 * Fails closed when stdin/stdout is not a TTY.
 */
export const runInteractiveSetup = async (options: {
  readonly configPath: string
  readonly stateDir: string
  readonly io?: SetupPromptIO
  readonly runMigrations?: boolean
}): Promise<SetupResult> => {
  const io = options.io ?? defaultSetupIO()
  if (!io.isTTY) {
    throw new Error(
      `interactive setup requires a TTY; configure providers in ${options.configPath} or run ashe-agent setup in an interactive terminal`,
    )
  }

  io.write("AsheAgent setup\n")
  io.write("Select a provider:\n")
  PROVIDER_PRESETS.forEach((preset, idx) => {
    io.write(`  ${idx + 1}) ${preset.label} (${preset.baseURL})\n`)
  })
  io.write(`  ${PROVIDER_PRESETS.length + 1}) Custom OpenAI-compatible endpoint\n`)

  const choiceRaw = (await io.ask("Provider [1]: ")).trim()
  const choice = choiceRaw === "" ? 1 : Number(choiceRaw)

  let providerId: string
  let baseURL: string
  let suggestedModel: string
  let contextLimit = 400_000
  let inputCapabilities: ReadonlyArray<"text" | "image" | "pdf"> = ["text"]

  if (Number.isInteger(choice) && choice >= 1 && choice <= PROVIDER_PRESETS.length) {
    const preset = PROVIDER_PRESETS[choice - 1]!
    providerId = preset.id
    baseURL = preset.baseURL
    suggestedModel = preset.defaultModel
    contextLimit = preset.contextLimit
    inputCapabilities = preset.inputCapabilities
  } else if (choice === PROVIDER_PRESETS.length + 1) {
    providerId = (await io.ask("Provider id (e.g. local): ")).trim()
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(providerId)) {
      throw new Error("provider id must contain only letters, digits, hyphens, or underscores")
    }
    baseURL = (await io.ask("Base URL (https://...): ")).trim()
    let parsedBaseURL: URL
    try {
      parsedBaseURL = new URL(baseURL)
    } catch {
      throw new Error("base URL must be a valid http(s) URL")
    }
    if (parsedBaseURL.protocol !== "http:" && parsedBaseURL.protocol !== "https:") {
      throw new Error("base URL must be a valid http(s) URL")
    }
    suggestedModel = ""
  } else {
    throw new Error(`invalid provider selection: ${choiceRaw}`)
  }

  const modelPrompt = suggestedModel ? `Default model [${suggestedModel}]: ` : "Default model id: "
  const modelRaw = (await io.ask(modelPrompt)).trim()
  const modelName = modelRaw === "" ? suggestedModel : modelRaw
  if (!modelName) throw new Error("default model is required")

  const apiKey = (await io.askSecret(`API key for ${providerId}: `)).trim()
  if (!apiKey) throw new Error("API key is required")

  const telemetryRaw = (await io.ask("Send anonymous crash and startup telemetry? [y/N]: ")).trim().toLowerCase()
  const vendorTelemetryOptIn = telemetryRaw === "y" || telemetryRaw === "yes"

  const apiKeyFile = join(secretsDir(options.stateDir), `provider-${providerId}`)
  writeProtectedSecret(apiKeyFile, apiKey)

  const existing = readConfigObject(options.configPath)
  const existingProviders =
    typeof existing.providers === "object" && existing.providers !== null && !Array.isArray(existing.providers)
      ? (existing.providers as Record<string, unknown>)
      : {}
  const defaultModel = `${providerId}/${modelName}`
  const updated: Record<string, unknown> = {
    ...existing,
    providers: {
      ...existingProviders,
      [providerId]: {
        baseURL,
        apiKeyFile,
        models: {
          [modelName]: {
            limit: { context: contextLimit },
            capabilities: { input: [...inputCapabilities] },
          },
        },
      },
    },
    defaultModel,
    vendorTelemetryOptIn,
  }
  writeConfigObject(options.configPath, updated)

  let appliedMigrations = 0
  if (options.runMigrations !== false) {
    mkdirSync(options.stateDir, { recursive: true })
    const db = openDatabase(databasePath(options.stateDir))
    try {
      const applied = applyMigrations(db, discoverMigrations(migrationFiles))
      appliedMigrations = applied.length
    } finally {
      db.close()
    }
  }

  io.write(`Saved configuration to ${options.configPath}\n`)
  return {
    providerId,
    defaultModel,
    apiKeyFile,
    configPath: options.configPath,
    appliedMigrations,
  }
}
