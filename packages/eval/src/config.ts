/**
 * Pure `config.json` builder for isolated `ASHE_AGENT_HOME` evaluation runs,
 * validated directly against `@ashe-agent/harness` schemas and header parsers.
 */
import { Result, Schema } from "effect"
import {
  AbsolutePath,
  AuxiliaryModels,
  McpServers,
  Providers,
  RESERVED_NAMESPACES,
  TimeZone,
  type AuxiliaryModels as AuxiliaryModelsType,
  type McpServers as McpServersType,
  type Providers as ProvidersType,
} from "@ashe-agent/harness/inputs/shapes"
import { parseHeadersFile } from "@ashe-agent/harness/tools/mcp/credentials"

export const DEFAULT_PROVIDER_ID = "harbor"
export const DEFAULT_CONTEXT_LIMIT = 400_000
export const AUXILIARY_TASKS = ["handoff", "compaction", "research", "title"] as const
export type AuxiliaryTask = (typeof AUXILIARY_TASKS)[number]

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const RESERVED_SET: ReadonlySet<string> = new Set(RESERVED_NAMESPACES)
const AUXILIARY_SET: ReadonlySet<string> = new Set(AUXILIARY_TASKS)

export interface McpServerInput {
  readonly name: string
  readonly transport: string
  readonly command?: string | null
  readonly args?: ReadonlyArray<string> | null
  readonly url?: string | null
}

export interface AgentConfigRequest {
  readonly baseUrl: string
  readonly apiKeyFile: string
  readonly upstreamModel: string
  readonly providerId?: string
  readonly contextLimit?: number
  readonly maxCheckpointWindowSize?: number | null
  readonly reasoningEffort?: string | null
  readonly reasoningEfforts?: ReadonlyArray<string> | null
  readonly temperature?: number | null
  readonly auxiliaryModels?: Readonly<Record<string, string>> | null
  readonly skillsDir?: string | null
  readonly mcpServers?: ReadonlyArray<McpServerInput> | null
  readonly mcpHeaders?: Readonly<Record<string, Readonly<Record<string, string>>>> | null
  readonly secretsDir?: string
  readonly userTimeZone?: string
}

export interface RenderedAgentConfig {
  readonly config: Record<string, unknown>
  readonly defaultModelId: string
  readonly mcpHeaderFiles: Record<string, string>
}

export class ConfigBuildError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ConfigBuildError"
  }
}

/** Validates a credential-free HTTP(S) URL without whitespace or fragments. */
export const validateHttpUrl = (url: string, label = "baseURL"): string => {
  if (typeof url !== "string" || url.length === 0 || /\s/.test(url)) {
    throw new ConfigBuildError(`${label}: must be a non-empty http:// or https:// URL without whitespace`)
  }
  const parsed = URL.parse(url)
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname || parsed.hash) {
    throw new ConfigBuildError(`${label}: must be a valid http:// or https:// URL`)
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigBuildError(`${label}: must not embed credentials`)
  }
  return url
}

const requirePositiveInt = (value: unknown, label: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ConfigBuildError(`${label}: must be a positive integer`)
  }
  return value
}

const requireTemperature = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 2) {
    throw new ConfigBuildError("temperature: must be a finite number between 0 and 2")
  }
  return value
}

/** Renders HTTP MCP headers in `Name: value` format and verifies them with `parseHeadersFile`. */
export const formatMcpHeadersFile = (headers: Readonly<Record<string, string>>, serverName: string): string => {
  const lines: Array<string> = []
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_RE.test(name)) {
      throw new ConfigBuildError(`mcpServers.${serverName}: invalid HTTP header name ${JSON.stringify(name)}`)
    }
    if (typeof value !== "string" || /[\r\n]/.test(value)) {
      throw new ConfigBuildError(`mcpServers.${serverName}: header ${JSON.stringify(name)} contains CR/LF`)
    }
    lines.push(`${name}: ${value}`)
  }
  const rendered = lines.join("\n")
  const check = parseHeadersFile(rendered)
  if (Result.isFailure(check)) {
    throw new ConfigBuildError(`mcpServers.${serverName}: rendered headersFile failed validation (${check.failure})`)
  }
  return rendered
}

const decodeOrThrow = <S extends Schema.Codec<unknown, unknown, never, never>>(schema: S, value: unknown, label: string): S["Type"] => {
  const res = Schema.decodeUnknownResult(schema)(value, {
    errors: "all",
    onExcessProperty: "error",
  })
  if (Result.isFailure(res)) {
    throw new ConfigBuildError(`${label}: ${res.failure.message}`)
  }
  return res.success as S["Type"]
}

const buildModelEntry = (opts: {
  readonly contextLimit: number
  readonly reasoningEffort: string | null
  readonly reasoningEfforts: ReadonlyArray<string> | null
  readonly temperature: number | null
  readonly maxCheckpointWindowSize: number | null
}): Record<string, unknown> => {
  const capabilities: Record<string, unknown> = { input: ["text", "image"] }
  if (opts.temperature !== null) capabilities.temperature = true
  if (opts.reasoningEfforts !== null && opts.reasoningEfforts.length > 0) {
    capabilities.reasoning = { efforts: [...opts.reasoningEfforts] }
  } else if (opts.reasoningEffort !== null) {
    capabilities.reasoning = { efforts: [opts.reasoningEffort] }
  }

  const entry: Record<string, unknown> = {
    limit: { context: opts.contextLimit },
    capabilities,
  }
  if (opts.temperature !== null) entry.temperature = opts.temperature
  if (opts.reasoningEffort !== null) entry.reasoningEffort = opts.reasoningEffort
  if (opts.maxCheckpointWindowSize !== null) entry.maxCheckpointWindowSize = opts.maxCheckpointWindowSize
  return entry
}

const normalizeMcpServers = (
  mcpServers: ReadonlyArray<McpServerInput> | null | undefined,
  secretsDir: string,
  mcpHeaders: Readonly<Record<string, Readonly<Record<string, string>>>> | null | undefined,
): { readonly mcpServers: Record<string, Record<string, unknown>>; readonly mcpHeaderFiles: Record<string, string> } => {
  if (!mcpServers || mcpServers.length === 0) return { mcpServers: {}, mcpHeaderFiles: {} }
  const rendered: Record<string, Record<string, unknown>> = {}
  const headerFiles: Record<string, string> = {}
  const headersByServer = mcpHeaders ?? {}

  mcpServers.forEach((server, index) => {
    const name = typeof server.name === "string" ? server.name.trim() : ""
    if (!name) throw new ConfigBuildError(`mcpServers[${index}]: server name must be non-empty`)
    if (RESERVED_SET.has(name)) {
      throw new ConfigBuildError(`mcpServers.${name}: uses reserved tool namespace ${JSON.stringify(name)}`)
    }
    if (Object.hasOwn(rendered, name)) {
      throw new ConfigBuildError(`mcpServers.${name}: duplicate MCP server name`)
    }
    const transport = typeof server.transport === "string" ? server.transport.trim() : ""
    if (transport === "stdio") {
      const command = typeof server.command === "string" ? server.command.trim() : ""
      if (!command) throw new ConfigBuildError(`mcpServers.${name}: stdio transport requires command`)
      const entry: Record<string, unknown> = { type: "stdio", command }
      if (server.args && server.args.length > 0) entry.args = server.args.map(String)
      rendered[name] = entry
      return
    }
    if (transport === "streamable-http" || transport === "http") {
      const url = validateHttpUrl(String(server.url ?? ""), `mcpServers.${name}.url`)
      const entry: Record<string, unknown> = { type: "http", url }
      const serverHeaders = headersByServer[name]
      if (serverHeaders && Object.keys(serverHeaders).length > 0) {
        const remotePath = `${secretsDir.replace(/\/+$/, "")}/mcp-${index}.headers`
        headerFiles[remotePath] = formatMcpHeadersFile(serverHeaders, name)
        entry.headersFile = remotePath
      }
      rendered[name] = entry
      return
    }
    throw new ConfigBuildError(`mcpServers.${name}: unsupported transport ${JSON.stringify(transport)} (expected stdio or streamable-http/http)`)
  })

  return { mcpServers: rendered, mcpHeaderFiles: headerFiles }
}

/** Builds and schema-validates an isolated `config.json` document for evaluation runs. */
export const buildAgentConfig = (req: AgentConfigRequest): RenderedAgentConfig => {
  const providerId = req.providerId ?? DEFAULT_PROVIDER_ID
  const secretsDir = req.secretsDir ?? "/installed-agent/ashe-agent-home/secrets"
  const userTimeZone = req.userTimeZone ?? "UTC"

  const baseURL = validateHttpUrl(req.baseUrl, "baseURL")
  decodeOrThrow(AbsolutePath, req.apiKeyFile, "apiKeyFile")
  if (!providerId || providerId.includes("/") || /\s/.test(providerId)) {
    throw new ConfigBuildError("providerId: must be non-empty without '/' or whitespace")
  }
  if (!req.upstreamModel || /\s/.test(req.upstreamModel)) {
    throw new ConfigBuildError("upstreamModel: must be a non-empty model identifier without whitespace")
  }
  const contextLimit = requirePositiveInt(req.contextLimit ?? DEFAULT_CONTEXT_LIMIT, "contextLimit")
  const maxWindow =
    req.maxCheckpointWindowSize === undefined || req.maxCheckpointWindowSize === null
      ? null
      : requirePositiveInt(req.maxCheckpointWindowSize, "maxCheckpointWindowSize")
  if (maxWindow !== null && maxWindow > contextLimit) {
    throw new ConfigBuildError(`maxCheckpointWindowSize (${maxWindow}) exceeds contextLimit (${contextLimit})`)
  }
  const trimmedEffort = typeof req.reasoningEffort === "string" ? req.reasoningEffort.trim() : ""
  const reasoningEffort = trimmedEffort.length > 0 ? trimmedEffort : null
  let reasoningEfforts: Array<string> | null = null
  if (req.reasoningEfforts !== undefined && req.reasoningEfforts !== null) {
    if (!Array.isArray(req.reasoningEfforts)) {
      throw new ConfigBuildError("reasoningEfforts: must be an array of non-empty effort strings")
    }
    const seen = new Set<string>()
    const normalized: Array<string> = []
    for (const raw of req.reasoningEfforts) {
      if (typeof raw !== "string") {
        throw new ConfigBuildError("reasoningEfforts: each entry must be a string")
      }
      const cleaned = raw.trim()
      if (cleaned.length === 0 || /\s/.test(cleaned)) {
        throw new ConfigBuildError("reasoningEfforts: entries must be non-empty without whitespace")
      }
      if (!seen.has(cleaned)) {
        seen.add(cleaned)
        normalized.push(cleaned)
      }
    }
    if (normalized.length > 0) {
      if (reasoningEffort !== null && !seen.has(reasoningEffort)) {
        throw new ConfigBuildError(
          `reasoningEffort (${JSON.stringify(reasoningEffort)}) must be listed in reasoningEfforts (${normalized.join(", ")})`,
        )
      }
      reasoningEfforts = normalized
    }
  }
  const temperature =
    req.temperature === undefined || req.temperature === null ? null : requireTemperature(req.temperature)
  decodeOrThrow(TimeZone, userTimeZone, "userTimeZone")

  const models: Record<string, Record<string, unknown>> = {
    [req.upstreamModel]: buildModelEntry({
      contextLimit,
      reasoningEffort,
      reasoningEfforts,
      temperature,
      maxCheckpointWindowSize: maxWindow,
    }),
  }

  const auxiliaryModels: Record<string, string> = {}
  if (req.auxiliaryModels) {
    const prefix = `${providerId}/`
    for (const [task, rawModel] of Object.entries(req.auxiliaryModels)) {
      if (!AUXILIARY_SET.has(task)) {
        throw new ConfigBuildError(`auxiliaryModels.${task}: unknown task (expected one of ${AUXILIARY_TASKS.join(", ")})`)
      }
      if (typeof rawModel !== "string" || rawModel.trim().length === 0 || /\s/.test(rawModel.trim())) {
        throw new ConfigBuildError(`auxiliaryModels.${task}: must be a non-empty model id without whitespace`)
      }
      const cleaned = rawModel.trim()
      const auxUpstream = cleaned.startsWith(prefix) ? cleaned.slice(prefix.length) : cleaned
      if (!auxUpstream) {
        throw new ConfigBuildError(`auxiliaryModels.${task}: missing upstream model id after ${prefix}`)
      }
      if (!Object.hasOwn(models, auxUpstream)) {
        models[auxUpstream] = buildModelEntry({
          contextLimit,
          reasoningEffort: null,
          reasoningEfforts: null,
          temperature: null,
          maxCheckpointWindowSize: null,
        })
      }
      auxiliaryModels[task] = `${providerId}/${auxUpstream}`
    }
  }

  const { mcpServers, mcpHeaderFiles } = normalizeMcpServers(req.mcpServers, secretsDir, req.mcpHeaders)

  const skillRoots: Array<string> = []
  if (req.skillsDir) {
    decodeOrThrow(AbsolutePath, req.skillsDir, "skillsDir")
    skillRoots.push(req.skillsDir)
  }

  const providersInput = {
    [providerId]: {
      baseURL,
      apiKeyFile: req.apiKeyFile,
      models,
    },
  }
  const validatedProviders: ProvidersType = decodeOrThrow(Providers, providersInput, "providers")
  const validatedMcp: McpServersType = decodeOrThrow(McpServers, mcpServers, "mcpServers")
  const validatedAux: AuxiliaryModelsType | null =
    Object.keys(auxiliaryModels).length > 0
      ? decodeOrThrow(AuxiliaryModels, auxiliaryModels, "auxiliaryModels")
      : null

  const defaultModelId = `${providerId}/${req.upstreamModel}`
  const config: Record<string, unknown> = {
    providers: validatedProviders,
    defaultModel: defaultModelId,
    permission: "allow",
    userTimeZone,
    skillRoots,
    titles: {},
    defaultTitle: null,
    mcpServers: validatedMcp,
    tracesExporter: "none",
    metricsExporter: "none",
    logsExporter: "none",
  }
  if (validatedAux !== null) config.auxiliaryModels = validatedAux

  return { config, defaultModelId, mcpHeaderFiles }
}
