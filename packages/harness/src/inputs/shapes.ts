import { Schema } from "effect"
import {
  AbsolutePath,
  ExporterSelection,
  HttpUrl,
  ModelId,
  NullablePath,
  Origin,
  OtlpProtocol,
  Port,
  PositiveInt,
  TimeZone,
  WebSocketUrl,
} from "@ashe-agent/platform/inputs"
import { UNTITLED_TITLE } from "@ashe-agent/protocol"
import { TITLE_MAX_LENGTH } from "../context/constants.ts"

export {
  AbsolutePath,
  ExporterSelection,
  HttpUrl,
  ModelId,
  NullablePath,
  Origin,
  OtlpProtocol,
  Port,
  PositiveInt,
  TimeZone,
  WebSocketUrl,
}

/** Per-database byte cap of at least one SQLite page (4096 bytes) so `PRAGMA max_page_count` is always >= 1. */
export const AgentDbMaxBytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(4096))

/** Shared memory per-file character limit: at least 256 so built-in seed files and content always fit. */
export const MemoryMaxFileChars = Schema.Int.check(Schema.isGreaterThanOrEqualTo(256))

/** Shared memory file count limit: at least 2 so built-in `user.md` and `memory.md` always fit. */
export const MemoryMaxFiles = Schema.Int.check(Schema.isGreaterThanOrEqualTo(2))

export const PermissionAction = Schema.Literals(["allow", "ask", "deny"])

/**
 * opencode's permission shape: one action for everything, or a map from
 * permission name to an action or to a map from pattern to action.
 */
export const Permission = Schema.Union([
  PermissionAction,
  Schema.Record(
    Schema.String,
    Schema.Union([PermissionAction, Schema.Record(Schema.String, PermissionAction)]),
  ),
])

export type Permission = typeof Permission.Type

/** Tool namespaces the harness's built-in tools own. */
export const RESERVED_NAMESPACES = ["web", "maps", "youtube", "browser", "file", "shell", "session", "context", "db", "image_gen"] as const

/** Optional image generation default model ID. */
export const NullableImageGenModel = Schema.NullOr(Schema.NonEmptyString)

/** Metadata for a configured image generation model entry. */
export const ImageGenModelEntry = Schema.Struct({
  description: Schema.optionalKey(Schema.NonEmptyString),
})
export type ImageGenModelEntry = typeof ImageGenModelEntry.Type

/** Map of configured image generation model IDs to optional metadata. */
export const ImageGenModels = Schema.Record(Schema.NonEmptyString, ImageGenModelEntry)
export type ImageGenModels = typeof ImageGenModels.Type

/** Google Gemini thinking level semantics sent as `generationConfig.thinkingConfig.thinkingLevel`. */
export const VertexThinkingLevel = Schema.Literals(["MINIMAL", "LOW", "MEDIUM", "HIGH"])
export type VertexThinkingLevel = typeof VertexThinkingLevel.Type

/** Provider selection for the built-in `web_search` tool. */
export const WebSearchProvider = Schema.Literals(["auto", "exa", "vertex"])
export type WebSearchProvider = typeof WebSearchProvider.Type

const McpStdioServer = Schema.Struct({
  type: Schema.Literal("stdio"),
  command: Schema.NonEmptyString,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  envFile: Schema.optionalKey(AbsolutePath),
  codemode: Schema.optionalKey(Schema.Literal(false)),
})

const McpHttpServer = Schema.Struct({
  type: Schema.Literal("http"),
  url: HttpUrl,
  headersFile: Schema.optionalKey(AbsolutePath),
  codemode: Schema.optionalKey(Schema.Literal(false)),
})

export const McpServers = Schema.Record(
  Schema.NonEmptyString,
  Schema.Union([McpStdioServer, McpHttpServer]),
).check(
  Schema.makeFilter((servers: Readonly<Record<string, unknown>>) => {
    const reserved = Object.keys(servers).filter((name) =>
      (RESERVED_NAMESPACES as ReadonlyArray<string>).includes(name),
    )
    return reserved.length === 0 || `uses the reserved name ${JSON.stringify(reserved[0])}`
  }),
)

export type McpServers = typeof McpServers.Type

export const CodeModeLimits = Schema.Struct({
  toolCalls: Schema.optionalKey(PositiveInt),
  outputBytes: Schema.optionalKey(PositiveInt),
})

/** Positive elapsed-time limits by exact registered tool name; null disables a tool's local limit. */
export const ToolTimeoutOverrides = Schema.Record(Schema.String, Schema.NullOr(PositiveInt))

const unique = (what: string) =>
  Schema.makeFilter((values: ReadonlyArray<string>) => new Set(values).size === values.length || `repeats a ${what}`)

const nonEmpty = Schema.makeFilter((values: ReadonlyArray<unknown>) => values.length > 0 || "must not be empty")

/** A sampling temperature from 0 to 2. */
export const Temperature = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 2 }, { message: "must be a number from 0 to 2" }),
)

const modelDefaultFields = {
  maxCheckpointWindowSize: Schema.optionalKey(PositiveInt),
  temperature: Schema.optionalKey(Temperature),
  reasoningEffort: Schema.optionalKey(Schema.NonEmptyString),
}

export const ModelDefaults = Schema.Struct(modelDefaultFields)
export type ModelDefaults = typeof ModelDefaults.Type

export const ModelEntry = Schema.Struct({
  name: Schema.optionalKey(Schema.NonEmptyString),
  limit: Schema.Struct({ context: PositiveInt }),
  capabilities: Schema.Struct({
    input: Schema.Array(Schema.Literals(["text", "image", "pdf"])).check(nonEmpty, unique("input kind")),
    temperature: Schema.optionalKey(Schema.Boolean),
    reasoning: Schema.optionalKey(
      Schema.Struct({ efforts: Schema.Array(Schema.NonEmptyString).check(nonEmpty, unique("reasoning effort")) }),
    ),
  }),
  ...modelDefaultFields,
})
export type ModelEntry = typeof ModelEntry.Type

const keyedRecord = <S extends Schema.Top>(value: S, valid: (key: string) => boolean, rule: string) =>
  Schema.Record(Schema.String, value).check(
    Schema.makeFilter((record: Readonly<Record<string, unknown>>) => {
      const bad = Object.keys(record).find((key) => !valid(key))
      return bad === undefined || `the key ${JSON.stringify(bad)} ${rule}`
    }),
  )

const isProviderId = (id: string) => id.length > 0 && !id.includes("/")

export const Provider = Schema.Struct({
  baseURL: HttpUrl,
  apiKeyFile: AbsolutePath,
  models: Schema.Record(Schema.NonEmptyString, ModelEntry),
})

export const Providers = keyedRecord(Provider, isProviderId, "must be a non-empty provider id that does not hold /")
export type Providers = typeof Providers.Type

export const PreferredModel = Schema.Struct({
  id: ModelId,
  temperature: Schema.optionalKey(Temperature),
  reasoningEffort: Schema.optionalKey(Schema.NonEmptyString),
})
export type PreferredModel = typeof PreferredModel.Type

export const PreferredSettings = Schema.Struct({
  model: Schema.optionalKey(PreferredModel),
  maxCheckpointWindowSize: Schema.optionalKey(PositiveInt),
})
export type PreferredSettings = typeof PreferredSettings.Type

export const TitleEntry = Schema.Struct({
  preferredSettings: Schema.optionalKey(PreferredSettings),
  permission: Schema.optionalKey(Permission),
})
export type TitleEntry = typeof TitleEntry.Type

export const TITLE_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/

export const isTitle = (key: string) => key.length <= TITLE_MAX_LENGTH && TITLE_PATTERN.test(key)

export const Titles = keyedRecord(
  TitleEntry,
  (key) => isTitle(key) && key !== UNTITLED_TITLE,
  `must be a title: 1 to ${TITLE_MAX_LENGTH} characters of a-z and 0-9 words joined by single dashes, and must not be ${JSON.stringify(UNTITLED_TITLE)}`,
)
export type Titles = typeof Titles.Type

export const AuxiliaryModels = Schema.Struct({
  handoff: Schema.optionalKey(ModelId),
  compaction: Schema.optionalKey(ModelId),
  research: Schema.optionalKey(ModelId),
  title: Schema.optionalKey(ModelId),
})
export type AuxiliaryModels = typeof AuxiliaryModels.Type

export type AuxiliaryTask = keyof AuxiliaryModels

export const CONNECTION_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export const isConnectionName = (name: string): boolean => CONNECTION_NAME_PATTERN.test(name)

export const ConnectionEntry = Schema.Struct({
  url: WebSocketUrl,
  tokenFile: AbsolutePath,
  enabled: Schema.optionalKey(Schema.Boolean),
})
export type ConnectionEntry = typeof ConnectionEntry.Type

export const Connections = keyedRecord(
  ConnectionEntry,
  isConnectionName,
  "must be 1 to 64 letters, digits, dots, underscores, or hyphens starting with a letter or digit",
)
export type Connections = typeof Connections.Type
