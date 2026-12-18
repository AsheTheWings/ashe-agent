import { Schema } from "effect"
import {
  AbsolutePath,
  HttpUrl,
  ModelId,
  NullablePath,
  Port,
  PositiveInt,
  TimeZone,
  WebSocketUrl,
  configFileInput,
  configuration,
  homeInput,
  joinDir,
  scoped,
  telemetryInputs,
  workerLimitInputs,
  type Dirs,
  type Input,
  type ProtectedInput,
} from "@ashe-agent/platform/inputs"
import { REMOTE_MIN_MAX_FRAME_BYTES, UNTITLED_TITLE } from "@ashe-agent/protocol"
import {
  AgentDbMaxBytes,
  AuxiliaryModels,
  CodeModeLimits,
  Connections,
  McpServers,
  MemoryMaxFileChars,
  MemoryMaxFiles,
  Permission,
  Providers,
  Titles,
  ToolTimeoutOverrides,
} from "./shapes.ts"

export type { Dirs }

/** The processes the harness binary can start; each validates only its own inputs. */
export type Process = "serve" | "migrate" | "db" | "token" | "connect" | "telemetry"

const allHarness: ReadonlyArray<Process> = ["serve", "migrate", "db", "token", "connect", "telemetry"]
const serve: ReadonlyArray<Process> = ["serve"]
const serveAndTelemetry: ReadonlyArray<Process> = ["serve", "telemetry"]
const MiB = 1024 ** 2

const defaultSystemTimeZone = (dirs: Dirs): string => {
  if (dirs.home === "$HOME") return "UTC"
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (typeof zone === "string" && zone.length > 0) {
      new Intl.DateTimeFormat("en-US", { timeZone: zone })
      return zone
    }
  } catch {}
  return "UTC"
}

const defaultSqlite3Path = (): string => {
  if (process.platform === "win32") {
    return Bun.which("sqlite3.exe") ?? Bun.which("sqlite3") ?? "C:\\Windows\\System32\\sqlite3.exe"
  }
  if (process.platform === "darwin") {
    return Bun.which("sqlite3") ?? "/usr/bin/sqlite3"
  }
  return "/usr/bin/sqlite3"
}

/** Every input owned by the domain-agnostic harness binary. */
export const catalog = {
  home: homeInput(allHarness),
  configFile: configFileInput({
    env: "ASHE_AGENT_CONFIG_FILE",
    description: "Path of the harness JSON config file, an overlay layer of harness inputs.",
    defaultFileName: "config.json",
    processes: allHarness,
  }),
  stateDir: configuration<typeof AbsolutePath, Process>({
    description: "Directory holding the server's database and other state.",
    env: "ASHE_AGENT_STATE_DIR",
    codec: "string",
    schema: AbsolutePath,
    processes: allHarness,
    default: (dirs) => scoped(dirs, "state", dirs.stateHome),
  }),
  listenHost: configuration<typeof Schema.NonEmptyString, Process>({
    description: "Address the WebSocket server listens on.",
    env: "ASHE_AGENT_LISTEN_HOST",
    codec: "string",
    schema: Schema.NonEmptyString,
    processes: serve,
    default: () => "127.0.0.1",
  }),
  listenPort: configuration<typeof Port, Process>({
    description: "Port the WebSocket server listens on; 0 picks a free port.",
    env: "ASHE_AGENT_LISTEN_PORT",
    codec: "json",
    schema: Port,
    processes: serve,
    default: () => 7430,
  }),
  providers: configuration<typeof Providers, Process>({
    description:
      "OpenAI Responses endpoints by provider id, each with its base URL, the protected file of its API key, and its models by upstream model id.",
    env: "ASHE_AGENT_PROVIDERS",
    codec: "json",
    schema: Providers,
    processes: serve,
  }),
  defaultModel: configuration<typeof ModelId, Process>({
    description: "The <provider>/<model> id sessions start with when neither the request nor the title's preferredSettings names a model.",
    env: "ASHE_AGENT_DEFAULT_MODEL",
    codec: "string",
    schema: ModelId,
    processes: serve,
  }),
  auxiliaryModels: configuration<typeof AuxiliaryModels, Process>({
    description: "Optional <provider>/<model> ids for the handoff, compaction, research, and title tasks.",
    env: "ASHE_AGENT_AUXILIARY_MODELS",
    codec: "json",
    schema: AuxiliaryModels,
    processes: serve,
    default: () => ({}),
  }),
  permission: configuration<typeof Permission, Process>({
    description: "Permission rules in opencode's shape; a tool call no rule matches is allowed.",
    env: "ASHE_AGENT_PERMISSION",
    codec: "json",
    schema: Permission,
    processes: serve,
    default: () => ({}),
  }),
  shellEnvFile: configuration<typeof NullablePath, Process>({
    description: "Optional script every shell command sources before it runs.",
    env: "ASHE_AGENT_SHELL_ENV_FILE",
    codec: "string",
    schema: NullablePath,
    processes: serve,
    default: () => null,
  }),
  shellYieldMs: configuration({
    description: "Milliseconds a shell command runs before it yields, unless its call says otherwise.",
    env: "ASHE_AGENT_SHELL_YIELD_MS",
    codec: "json",
    schema: Schema.Int.check(Schema.isBetween({ minimum: 250, maximum: 240_000 })),
    processes: serve,
    default: () => 30_000,
  }),
  shellMaxOutputTokens: configuration<typeof PositiveInt, Process>({
    description: "Estimated tokens a shell result holds, unless its call says otherwise.",
    env: "ASHE_AGENT_SHELL_MAX_OUTPUT_TOKENS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 10_000,
  }),
  shellMaxProcesses: configuration<typeof PositiveInt, Process>({
    description: "Shell processes a session holds at most.",
    env: "ASHE_AGENT_SHELL_MAX_PROCESSES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 64,
  }),
  instructionsFile: configuration<typeof AbsolutePath, Process>({
    description: "Global instructions file, the user instructions of sessions whose title has no title file.",
    env: "ASHE_AGENT_INSTRUCTIONS_FILE",
    codec: "string",
    schema: AbsolutePath,
    processes: serve,
    default: (dirs) => scoped(dirs, "AGENTS.md", joinDir(dirs.configHome, "AGENTS.md")),
  }),
  titles: configuration<typeof Titles, Process>({
    description: "Configured titles by key, each an instructions and permissions template with optional preferredSettings; the key untitled is reserved.",
    env: "ASHE_AGENT_TITLES",
    codec: "json",
    schema: Titles,
    processes: serve,
    default: () => ({}),
  }),
  defaultTitle: configuration({
    description: "Optional key of the title new sessions start with by default; the synthetic untitled title is not configurable.",
    env: "ASHE_AGENT_DEFAULT_TITLE",
    codec: "string",
    schema: Schema.NullOr(
      Schema.NonEmptyString.check(
        Schema.makeFilter((value: string) =>
          value === UNTITLED_TITLE ? "must not be the reserved untitled title" : true,
        ),
      ),
    ),
    processes: serve,
    default: () => null,
  }),
  titlesDir: configuration<typeof AbsolutePath, Process>({
    description: "Directory of title files, <title>.md, holding each title's description and user instructions.",
    env: "ASHE_AGENT_TITLES_DIR",
    codec: "string",
    schema: AbsolutePath,
    processes: serve,
    default: (dirs) => scoped(dirs, "titles", joinDir(dirs.configHome, "titles")),
  }),
  scratchRoot: configuration<typeof AbsolutePath, Process>({
    description: "Directory holding each session's scratch directory, for reproducible and disposable files.",
    env: "ASHE_AGENT_SCRATCH_ROOT",
    codec: "string",
    schema: AbsolutePath,
    processes: serve,
    default: (dirs) => scoped(dirs, "cache/scratch", joinDir(dirs.cacheHome, "scratch")),
  }),
  userTimeZone: configuration<typeof TimeZone, Process>({
    description: "The user's IANA time zone, in which session facts give the user's date.",
    env: "ASHE_AGENT_USER_TIME_ZONE",
    codec: "string",
    schema: TimeZone,
    processes: serve,
    default: defaultSystemTimeZone,
  }),
  skillRoots: configuration({
    description: "Directories searched for skills, the first winning a duplicate name.",
    env: "ASHE_AGENT_SKILL_ROOTS",
    codec: "json",
    schema: Schema.Array(AbsolutePath),
    processes: serve,
    default: (dirs) =>
      dirs.asheAgentHome
        ? [joinDir(dirs.asheAgentHome, "skills")]
        : [joinDir(dirs.home, ".agents", "skills"), joinDir(dirs.configHome, "skills")],
  }),
  mcpServers: configuration<typeof McpServers, Process>({
    description: "MCP servers by name: stdio commands or Streamable HTTP URLs.",
    env: "ASHE_AGENT_MCP_SERVERS",
    codec: "json",
    schema: McpServers,
    processes: serve,
    default: () => ({}),
  }),
  codeModeLimits: configuration<typeof CodeModeLimits, Process>({
    description: "Optional limits on a code mode program's tool calls and output bytes.",
    env: "ASHE_AGENT_CODE_MODE_LIMITS",
    codec: "json",
    schema: CodeModeLimits,
    processes: serve,
    default: () => ({}),
  }),
  contentMaxOriginalBytes: configuration<typeof PositiveInt, Process>({
    description: "Largest submitted original file the harness accepts.",
    env: "ASHE_AGENT_CONTENT_MAX_ORIGINAL_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 32 * MiB,
  }),
  contentMaxImageBytes: configuration<typeof PositiveInt, Process>({
    description: "Largest submitted image original the harness accepts.",
    env: "ASHE_AGENT_CONTENT_MAX_IMAGE_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 20 * MiB,
  }),
  contentMaxAttachments: configuration<typeof PositiveInt, Process>({
    description: "Most attachments one submission may hold.",
    env: "ASHE_AGENT_CONTENT_MAX_ATTACHMENTS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 10,
  }),
  contentMaxSubmissionBytes: configuration<typeof PositiveInt, Process>({
    description: "Largest combined original bytes one submission may hold.",
    env: "ASHE_AGENT_CONTENT_MAX_SUBMISSION_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 128 * MiB,
  }),
  contentCollectionBytes: configuration<typeof PositiveInt, Process>({
    description: "Bytes a tool producer may collect before recording capture loss.",
    env: "ASHE_AGENT_CONTENT_COLLECTION_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => MiB,
  }),
  contentPreviewLines: configuration<typeof PositiveInt, Process>({
    description: "Lines of oversized retained text a model observation includes.",
    env: "ASHE_AGENT_CONTENT_PREVIEW_LINES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 2_000,
  }),
  contentPreviewBytes: configuration<typeof PositiveInt, Process>({
    description: "Bytes of oversized retained text a model observation includes.",
    env: "ASHE_AGENT_CONTENT_PREVIEW_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 50 * 1024,
  }),
  contentPdfPagesPerWindow: configuration<typeof PositiveInt, Process>({
    description: "Most PDF pages one fallback model observation includes.",
    env: "ASHE_AGENT_CONTENT_PDF_PAGES_PER_WINDOW",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 8,
  }),
  contentPdfDpi: configuration<typeof PositiveInt, Process>({
    description: "Dots per inch used to render fallback PDF pages.",
    env: "ASHE_AGENT_CONTENT_PDF_DPI",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 144,
  }),
  contentPdfMaxLongEdge: configuration<typeof PositiveInt, Process>({
    description: "Longest pixel edge of one rendered PDF page.",
    env: "ASHE_AGENT_CONTENT_PDF_MAX_LONG_EDGE",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 2_048,
  }),
  contentPdfMaxPixelsPerPage: configuration<typeof PositiveInt, Process>({
    description: "Most pixels one rendered PDF page may allocate.",
    env: "ASHE_AGENT_CONTENT_PDF_MAX_PIXELS_PER_PAGE",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 4_194_304,
  }),
  contentPdfDocumentTokens: configuration<typeof PositiveInt, Process>({
    description: "Estimated token allowance for one native PDF contribution.",
    env: "ASHE_AGENT_CONTENT_PDF_DOCUMENT_TOKENS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 2_000,
  }),
  contentImageTokens: configuration<typeof PositiveInt, Process>({
    description: "Estimated token allowance for one model-facing image.",
    env: "ASHE_AGENT_CONTENT_IMAGE_TOKENS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 1_500,
  }),
  contentImageMaxLongEdge: configuration<typeof PositiveInt, Process>({
    description: "Longest pixel edge of one bounded model-facing image representation.",
    env: "ASHE_AGENT_CONTENT_IMAGE_MAX_LONG_EDGE",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 1_568,
  }),
  contentImageMaxPixels: configuration<typeof PositiveInt, Process>({
    description: "Most pixels one bounded model-facing image representation may contain.",
    env: "ASHE_AGENT_CONTENT_IMAGE_MAX_PIXELS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 4_194_304,
  }),
  contentImageTargetBytes: configuration<typeof PositiveInt, Process>({
    description: "Target raw byte ceiling for one bounded model-facing image representation.",
    env: "ASHE_AGENT_CONTENT_IMAGE_TARGET_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 3 * MiB,
  }),
  contentRequestMaxMediaBytes: configuration<typeof PositiveInt, Process>({
    description: "Largest combined raw media bytes one model call request may carry.",
    env: "ASHE_AGENT_CONTENT_REQUEST_MAX_MEDIA_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 12 * MiB,
  }),
  contentUploadQuotaBytes: configuration<typeof PositiveInt, Process>({
    description: "Unclaimed upload staging bytes allowed for one owner.",
    env: "ASHE_AGENT_CONTENT_UPLOAD_QUOTA_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 512 * MiB,
  }),
  contentUploadExpiryMs: configuration<typeof PositiveInt, Process>({
    description: "Milliseconds after creation that unclaimed upload staging expires.",
    env: "ASHE_AGENT_CONTENT_UPLOAD_EXPIRY_MS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 24 * 60 * 60 * 1_000,
  }),
  contentUploadChunkBytes: configuration<typeof PositiveInt, Process>({
    description: "Largest bytes one upload append may send.",
    env: "ASHE_AGENT_CONTENT_UPLOAD_CHUNK_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => MiB,
  }),
  ...workerLimitInputs(serve),
  conversionWallMs: configuration<typeof PositiveInt, Process>({
    description: "Milliseconds after launch when the parent terminates a conversion worker.",
    env: "ASHE_AGENT_CONVERSION_WALL_MS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 30_000,
  }),
  conversionOutputBytes: configuration<typeof PositiveInt, Process>({
    description: "Largest result bytes one conversion worker may return.",
    env: "ASHE_AGENT_CONVERSION_OUTPUT_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 128 * MiB,
  }),
  agentDbMaxDatabases: configuration<typeof PositiveInt, Process>({
    description: "Maximum number of named agent SQLite databases allowed under <state-dir>/agent-dbs.",
    env: "ASHE_AGENT_AGENT_DB_MAX_DATABASES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 16,
  }),
  agentDbMaxBytesPerDb: configuration<typeof AgentDbMaxBytes, Process>({
    description: "Maximum SQLite file size in bytes enforced per agent database via PRAGMA max_page_count (at least 4096).",
    env: "ASHE_AGENT_AGENT_DB_MAX_BYTES_PER_DB",
    codec: "json",
    schema: AgentDbMaxBytes,
    processes: serve,
    default: () => 32 * MiB,
  }),
  agentDbMaxQueryRows: configuration<typeof PositiveInt, Process>({
    description: "Maximum number of rows returned by one db_query call before truncating.",
    env: "ASHE_AGENT_AGENT_DB_MAX_QUERY_ROWS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 500,
  }),
  agentDbMaxResultBytes: configuration<typeof PositiveInt, Process>({
    description: "Maximum UTF-8 JSON byte length returned by one db_query call before truncating.",
    env: "ASHE_AGENT_AGENT_DB_MAX_RESULT_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 128 * 1024,
  }),
  agentDbBusyTimeoutMs: configuration<typeof PositiveInt, Process>({
    description: "SQLite busy timeout in milliseconds applied to every agent database connection.",
    env: "ASHE_AGENT_AGENT_DB_BUSY_TIMEOUT_MS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 5_000,
  }),
  memoryMaxFileChars: configuration<typeof MemoryMaxFileChars, Process>({
    description: "Maximum Unicode characters allowed in one shared memory file under memory/ (at least 256).",
    env: "ASHE_AGENT_MEMORY_MAX_FILE_CHARS",
    codec: "json",
    schema: MemoryMaxFileChars,
    processes: serve,
    default: () => 4_000,
  }),
  memoryMaxFiles: configuration<typeof MemoryMaxFiles, Process>({
    description: "Maximum number of shared memory files under memory/ (at least 2 for built-in user.md and memory.md).",
    env: "ASHE_AGENT_MEMORY_MAX_FILES",
    codec: "json",
    schema: MemoryMaxFiles,
    processes: serve,
    default: () => 32,
  }),
  memoryCoherenceIdleMs: configuration<typeof PositiveInt, Process>({
    description: "Idle milliseconds after a turn that patched memory before running the background coherence agent.",
    env: "ASHE_AGENT_MEMORY_COHERENCE_IDLE_MS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 1_800_000,
  }),
  memoryCoherenceModel: configuration({
    description: "Optional <provider>/<model> id for background shared-memory coherence; null uses the triggering session's model.",
    env: "ASHE_AGENT_MEMORY_COHERENCE_MODEL",
    codec: "string",
    schema: Schema.NullOr(ModelId),
    processes: serve,
    default: () => null,
  }),
  sqlite3Path: configuration<typeof AbsolutePath, Process>({
    description: "Official sqlite3 executable used for bounded read-only session discovery.",
    env: "ASHE_AGENT_SQLITE3_PATH",
    codec: "string",
    schema: AbsolutePath,
    processes: serve,
    default: defaultSqlite3Path,
  }),
  toolTimeoutMs: configuration<typeof PositiveInt, Process>({
    description: "Elapsed milliseconds one tool invocation may take, including validation, permission waits, and effects.",
    env: "ASHE_AGENT_TOOL_TIMEOUT_MS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 300_000,
  }),
  toolTimeoutOverrides: configuration<typeof ToolTimeoutOverrides, Process>({
    description: "Elapsed-time limits by exact registered tool name; null disables a tool's local limit.",
    env: "ASHE_AGENT_TOOL_TIMEOUT_OVERRIDES",
    codec: "json",
    schema: ToolTimeoutOverrides,
    processes: serve,
    default: () => ({}),
  }),
  exaBaseUrl: configuration<typeof HttpUrl, Process>({
    description: "Base URL of the Exa API behind the web tools.",
    env: "ASHE_AGENT_EXA_BASE_URL",
    codec: "string",
    schema: HttpUrl,
    processes: serve,
    default: () => "https://api.exa.ai",
  }),
  exaApiKeyFile: configuration<typeof NullablePath, Process>({
    description: "Optional path of the protected file holding the Exa API key; without it the web tools are off.",
    env: "ASHE_AGENT_EXA_API_KEY_FILE",
    codec: "string",
    schema: NullablePath,
    processes: serve,
    default: () => null,
  }),
  exaApiKey: {
    class: "protected",
    description: "API key sent to Exa as x-api-key.",
    file: "exaApiKeyFile",
    schema: Schema.String,
    processes: serve,
  } satisfies ProtectedInput<typeof Schema.String, Process>,
  connections: configuration<typeof Connections, Process>({
    description:
      "Named outbound remote hub connections, each with its WebSocket endpoint URL, protected connector token file, and optional enabled flag.",
    env: "ASHE_AGENT_CONNECTIONS",
    codec: "json",
    schema: Connections,
    processes: serve,
    default: () => ({}),
  }),
  relayMaxFrameBytes: configuration({
    description: "Maximum UTF-8 byte length of one outbound or inbound remote frame (at least 65536).",
    env: "ASHE_AGENT_RELAY_MAX_FRAME_BYTES",
    codec: "json",
    schema: Schema.Int.check(Schema.isGreaterThanOrEqualTo(REMOTE_MIN_MAX_FRAME_BYTES)),
    processes: serve,
    default: () => 2 * MiB,
  }),
  relayReconnectMaxMs: configuration<typeof PositiveInt, Process>({
    description: "Maximum backoff delay in milliseconds between transient remote reconnect attempts.",
    env: "ASHE_AGENT_RELAY_RECONNECT_MAX_MS",
    codec: "json",
    schema: PositiveInt,
    processes: serve,
    default: () => 30_000,
  }),
  vendorTelemetryOptIn: configuration({
    description: "Opt in to sending minimal non-PII lifecycle signals to the build's vendor OTLP endpoint, when present.",
    env: "ASHE_AGENT_VENDOR_TELEMETRY_OPT_IN",
    codec: "json",
    schema: Schema.Boolean,
    processes: serveAndTelemetry,
    default: () => false,
  }),
  ...telemetryInputs(serveAndTelemetry),
} as const satisfies Record<string, Input<Process>>

export type Catalog = typeof catalog
export type InputKey = keyof Catalog
