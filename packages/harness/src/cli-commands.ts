import { existsSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { Result } from "effect"
import { isAbsolutePath, type ExporterSelection, type Profile, type Sources } from "@ashe-agent/platform/inputs"
import { deleteProtectedSecret, secretsDir, writeProtectedSecret } from "@ashe-agent/platform/secrets"
import { isConnectionName } from "./inputs/shapes.ts"
import { deriveConnectionName, executeRemotePair } from "./remote/pair.ts"
import { defaultSetupIO, readConfigObject, writeConfigObject, type SetupPromptIO } from "./setup/index.ts"

/** Returns true iff `child` lies strictly inside `parent` on the same drive/root. */
export const isInsideDir = (
  parent: string,
  child: string,
  pathApi: {
    readonly resolve: (...paths: Array<string>) => string
    readonly relative: (from: string, to: string) => string
    readonly isAbsolute: (path: string) => boolean
  } = { resolve, relative, isAbsolute },
): boolean => {
  const rel = pathApi.relative(pathApi.resolve(parent), pathApi.resolve(child))
  if (rel.length === 0) return false
  if (pathApi.isAbsolute(rel) || isAbsolutePath(rel)) return false
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return false
  return true
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

export interface ProviderAddOptions {
  readonly configPath: string
  readonly stateDir: string
  readonly id?: string
  readonly baseURL?: string
  readonly model?: string
  readonly apiKeyFile?: string
  readonly contextLimit?: number
  readonly io?: SetupPromptIO
}

/** Adds or updates a provider entry in `config.json` (interactive on TTY or flag-driven). */
export const addProviderCommand = async (options: ProviderAddOptions): Promise<{ readonly providerId: string; readonly modelId: string }> => {
  const io = options.io ?? defaultSetupIO()
  let id = options.id?.trim()
  let baseURL = options.baseURL?.trim()
  let model = options.model?.trim()
  let apiKeyFile = options.apiKeyFile?.trim()
  const contextLimit = options.contextLimit ?? 400_000

  if (!id || !baseURL || !model) {
    if (!io.isTTY) {
      throw new Error("provider add requires --id, --base-url, --model, and --api-key-file outside a TTY")
    }
    id ||= (await io.ask("Provider id: ")).trim()
    baseURL ||= (await io.ask("Base URL (https://...): ")).trim()
    model ||= (await io.ask("Model id: ")).trim()
  }

  if (!id || !/^[a-z0-9][a-z0-9_-]*$/i.test(id)) {
    throw new Error("provider id must contain only letters, digits, hyphens, or underscores")
  }
  let parsed: URL
  try {
    parsed = new URL(baseURL)
  } catch {
    throw new Error("base URL must be a valid http(s) URL")
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("base URL must be a valid http(s) URL")
  }
  if (!model) throw new Error("model id is required")
  if (!Number.isInteger(contextLimit) || contextLimit < 1) {
    throw new Error("context limit must be a positive integer")
  }

  if (!apiKeyFile) {
    if (!io.isTTY) {
      throw new Error("provider add requires --id, --base-url, --model, and --api-key-file outside a TTY")
    }
    const apiKey = (await io.askSecret(`API key for ${id}: `)).trim()
    if (!apiKey) throw new Error("API key is required")
    apiKeyFile = join(secretsDir(options.stateDir), `provider-${id}`)
    writeProtectedSecret(apiKeyFile, apiKey)
  }

  const config = readConfigObject(options.configPath)
  const providers = { ...asRecord(config.providers) }
  const existingProvider = asRecord(providers[id])
  const existingModels = asRecord(existingProvider.models)
  providers[id] = {
    baseURL,
    apiKeyFile: resolve(apiKeyFile),
    models: {
      ...existingModels,
      [model]: {
        limit: { context: contextLimit },
        capabilities: { input: ["text", "image"] },
      },
    },
  }
  const modelId = `${id}/${model}`
  const updated: Record<string, unknown> = {
    ...config,
    providers,
    ...(typeof config.defaultModel === "string" && config.defaultModel.length > 0 ? {} : { defaultModel: modelId }),
  }
  writeConfigObject(options.configPath, updated)
  return { providerId: id, modelId }
}

/** Lists configured providers and models from `config.json`. */
export const listProvidersCommand = (configPath: string): {
  readonly defaultModel: string | null
  readonly providers: ReadonlyArray<{ readonly id: string; readonly baseURL: string; readonly models: ReadonlyArray<string> }>
} => {
  const config = readConfigObject(configPath)
  const defaultModel = typeof config.defaultModel === "string" ? config.defaultModel : null
  const providersObj = asRecord(config.providers)
  const providers = Object.entries(providersObj)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, raw]) => {
      const entry = asRecord(raw)
      return {
        id,
        baseURL: typeof entry.baseURL === "string" ? entry.baseURL : "",
        models: Object.keys(asRecord(entry.models)).sort(),
      }
    })
  return { defaultModel, providers }
}

/** Removes a provider from `config.json` and deletes its app-managed secret file if present. */
export const removeProviderCommand = (options: {
  readonly configPath: string
  readonly stateDir: string
  readonly id: string
}): void => {
  const config = readConfigObject(options.configPath)
  const providers = { ...asRecord(config.providers) }
  if (!Object.hasOwn(providers, options.id)) {
    throw new Error(`no configured provider named ${options.id}`)
  }
  const remaining = Object.keys(providers).filter((key) => key !== options.id)
  const defaultModel = typeof config.defaultModel === "string" ? config.defaultModel : null
  if (defaultModel !== null && defaultModel.startsWith(`${options.id}/`) && remaining.length > 0) {
    throw new Error(`provider ${options.id} owns defaultModel ${defaultModel}; run ashe-agent provider set-default <provider>/<model> first`)
  }
  const removed = asRecord(providers[options.id])
  delete providers[options.id]
  const updated: Record<string, unknown> = { ...config, providers }
  if (remaining.length === 0) {
    delete updated.defaultModel
  }
  writeConfigObject(options.configPath, updated)
  if (typeof removed.apiKeyFile === "string" && isInsideDir(secretsDir(options.stateDir), removed.apiKeyFile)) {
    deleteProtectedSecret(removed.apiKeyFile)
  }
}

/** Updates `defaultModel` in `config.json` after verifying the target provider and model exist. */
export const setDefaultModelCommand = (configPath: string, modelId: string): void => {
  const slash = modelId.indexOf("/")
  if (slash <= 0 || slash === modelId.length - 1) {
    throw new Error("default model must be formatted as <provider>/<model>")
  }
  const providerId = modelId.slice(0, slash)
  const modelName = modelId.slice(slash + 1)
  const config = readConfigObject(configPath)
  const providers = asRecord(config.providers)
  const provider = asRecord(providers[providerId])
  const models = asRecord(provider.models)
  if (!Object.hasOwn(providers, providerId) || !Object.hasOwn(models, modelName)) {
    throw new Error(`model ${modelId} is not configured in ${configPath}`)
  }
  writeConfigObject(configPath, { ...config, defaultModel: modelId })
}

/** Formats effective operator and vendor telemetry status from schema-resolved typed inputs. */
export const formatTelemetryStatus = (options: {
  readonly tracesExporter: typeof ExporterSelection.Type
  readonly metricsExporter: typeof ExporterSelection.Type
  readonly logsExporter: typeof ExporterSelection.Type
  readonly otlpEndpoint: string | null
  readonly vendorTelemetryOptIn: boolean
  readonly vendorEndpoint: string | null
}): string => {
  const exporters = [options.tracesExporter, options.metricsExporter, options.logsExporter]
  const anyOtlp = exporters.some((sel) => sel === "otlp")
  const anyConsole = exporters.some((sel) => sel === "console")
  const operatorState =
    anyOtlp && options.otlpEndpoint !== null
      ? options.otlpEndpoint
      : anyConsole
        ? "console"
        : anyOtlp
          ? "dormant"
          : "none"
  const lines = [
    `operator otlp: ${operatorState}`,
    `operator exporters: traces=${options.tracesExporter} metrics=${options.metricsExporter} logs=${options.logsExporter}`,
    `vendor telemetry opt-in: ${options.vendorTelemetryOptIn ? "enabled" : "disabled"}`,
    `vendor telemetry endpoint: ${options.vendorEndpoint ?? "none (disabled in build)"}`,
  ]
  return `${lines.join("\n")}\n`
}

/** Updates `vendorTelemetryOptIn` in `config.json`. */
export const setVendorTelemetryCommand = (configPath: string, enabled: boolean): void => {
  const config = readConfigObject(configPath)
  writeConfigObject(configPath, { ...config, vendorTelemetryOptIn: enabled })
}

/** Lists configured remote connections from `config.json`. */
export const listConnectionsCommand = (configPath: string): ReadonlyArray<{ readonly name: string; readonly url: string; readonly enabled: boolean }> => {
  const config = readConfigObject(configPath)
  const connections = asRecord(config.connections)
  return Object.entries(connections)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, raw]) => {
      const entry = asRecord(raw)
      return {
        name,
        url: typeof entry.url === "string" ? entry.url : "",
        enabled: entry.enabled !== false,
      }
    })
}

export interface ConnectCommandArgs {
  readonly url: string
  readonly name?: string
  readonly pairTokenFile?: string
}

/** Parses `ashe-agent connect <url> [--name <name>] [--pair-token-file <path>]`. */
export const parseConnectArgs = (args: ReadonlyArray<string>): Result.Result<ConnectCommandArgs, string> => {
  let url: string | undefined
  let name: string | undefined
  let pairTokenFile: string | undefined

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === "--name") {
      const next = args[i + 1]
      if (next === undefined || next.startsWith("--")) return Result.fail("--name requires a value")
      if (name !== undefined) return Result.fail("--name may be passed only once")
      name = next
      i += 1
    } else if (arg === "--pair-token-file") {
      const next = args[i + 1]
      if (next === undefined || next.startsWith("--")) return Result.fail("--pair-token-file requires a value")
      if (pairTokenFile !== undefined) return Result.fail("--pair-token-file may be passed only once")
      pairTokenFile = next
      i += 1
    } else if (arg.startsWith("--")) {
      return Result.fail(`unknown option ${arg}`)
    } else if (url === undefined) {
      url = arg
    } else {
      return Result.fail(`unexpected argument ${arg}`)
    }
  }

  if (url === undefined) return Result.fail("connect requires a hub <url>")
  if (name !== undefined && !isConnectionName(name)) {
    return Result.fail("connection name must be 1 to 64 letters, digits, dots, underscores, or hyphens starting with a letter or digit")
  }
  return Result.succeed({
    url,
    ...(name === undefined ? {} : { name }),
    ...(pairTokenFile === undefined ? {} : { pairTokenFile }),
  })
}

export interface ExecuteConnectOptions {
  readonly url: string
  readonly name?: string
  readonly pairTokenFile?: string
  readonly configPath: string
  readonly stateDir: string
  readonly profile: Profile
  readonly harnessId: string
  readonly serverRevision: string
  readonly readFile: Sources["readFile"]
  readonly io?: SetupPromptIO
  readonly fetch?: typeof globalThis.fetch
}

/**
 * Pairs with a remote hub, stores the connector token under `<stateDir>/secrets/connection-<name>`,
 * and updates `config.json` `connections[name]` (overwriting any existing entry for `<name>`).
 */
export const executeConnectConfig = async (
  options: ExecuteConnectOptions,
): Promise<Result.Result<{ readonly name: string; readonly remoteUrl: string; readonly tokenFile: string; readonly harnessRecordId: string }, { readonly exitCode: 1 | 2; readonly message: string }>> => {
  const name = options.name ?? deriveConnectionName(options.url)
  if (!isConnectionName(name)) {
    return Result.fail({
      exitCode: 2,
      message: `invalid connection name ${JSON.stringify(name)}; pass --name <name>`,
    })
  }

  let pairToken: string | undefined
  if (options.pairTokenFile === undefined) {
    const io = options.io ?? defaultSetupIO()
    if (!io.isTTY) {
      return Result.fail({
        exitCode: 2,
        message: "pairing token prompt requires a TTY; pass --pair-token-file <path> in non-interactive mode",
      })
    }
    pairToken = (await io.askSecret(`Pairing token for ${name}: `)).trim()
  }

  const tokenFile = join(secretsDir(options.stateDir), `connection-${name}`)
  const paired = await executeRemotePair({
    baseUrl: options.url,
    ...(pairToken === undefined ? {} : { pairToken }),
    ...(options.pairTokenFile === undefined ? {} : { pairTokenFile: resolve(options.pairTokenFile) }),
    outputTokenFile: tokenFile,
    profile: options.profile,
    harnessId: options.harnessId,
    serverRevision: options.serverRevision,
    readFile: options.readFile,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
  if (Result.isFailure(paired)) return Result.fail(paired.failure)

  const config = readConfigObject(options.configPath)
  const connections = { ...asRecord(config.connections) }
  const previous = asRecord(connections[name])
  connections[name] = {
    url: paired.success.remoteUrl,
    tokenFile,
    enabled: true,
  }
  writeConfigObject(options.configPath, { ...config, connections })

  if (
    typeof previous.tokenFile === "string" &&
    resolve(previous.tokenFile) !== resolve(tokenFile) &&
    isInsideDir(secretsDir(options.stateDir), previous.tokenFile)
  ) {
    deleteProtectedSecret(previous.tokenFile)
  }

  return Result.succeed({
    name,
    remoteUrl: paired.success.remoteUrl,
    tokenFile,
    harnessRecordId: paired.success.harnessRecordId,
  })
}

/** Removes `connections[name]` from `config.json` and deletes its app-managed secret file. */
export const executeDisconnectConfig = (options: {
  readonly name: string
  readonly configPath: string
  readonly stateDir: string
}): { readonly removedTokenFile: string | null } => {
  const config = readConfigObject(options.configPath)
  const connections = { ...asRecord(config.connections) }
  if (!Object.hasOwn(connections, options.name)) {
    throw new Error(`no configured connection named ${options.name}`)
  }
  const existing = asRecord(connections[options.name])
  delete connections[options.name]
  writeConfigObject(options.configPath, { ...config, connections })

  let removedTokenFile: string | null = null
  if (typeof existing.tokenFile === "string" && isInsideDir(secretsDir(options.stateDir), existing.tokenFile)) {
    deleteProtectedSecret(existing.tokenFile)
    removedTokenFile = existing.tokenFile
  }
  return { removedTokenFile }
}

/** Returns whether `config.json` or process env configures at least one provider. */
export const hasConfiguredProviders = (configPath: string, env: NodeJS.ProcessEnv = process.env): boolean => {
  if (env.ASHE_AGENT_PROVIDERS !== undefined && env.ASHE_AGENT_PROVIDERS.trim().length > 0) return true
  if (!existsSync(configPath)) return false
  try {
    const config = readConfigObject(configPath)
    const providers = asRecord(config.providers)
    return Object.keys(providers).length > 0
  } catch {
    return false
  }
}
