/**
 * Operator and server commands for the `ashe-agent` CLI.
 * Loaded lazily by `main.ts` so bounded worker subprocesses stay lean and fast.
 */
import { dirname, join, resolve } from "node:path"
import { existsSync } from "node:fs"
import { userInfo } from "node:os"
import { loginShell } from "./tools/shell/login-shell.ts"
import { Cause, Effect, Exit, Fiber, Layer, Redacted, Result } from "effect"
import { createApiToken, listApiTokens, revokeApiToken } from "./auth/credentials.ts"
import { loadInputsOrExit, processSources, readDiskFile, removeDependencyVariables } from "./inputs/bootstrap.ts"
import { readProviderKeys } from "./inputs/resolve.ts"
import { catalog } from "./inputs/catalog.ts"
import { ProtocolServer, serveProgram } from "./server/serve.ts"
import { protocolUrl } from "./server/websocket.ts"
import { Sessions } from "./sessions/hub.ts"
import { TitleRegistry } from "./titles/registry.ts"
import { fileSetup } from "./titles/setup.ts"
import { configuredModels } from "./models/registry.ts"
import { databasePath, openDatabase, openDatabaseReadonly, Store } from "./store/database.ts"
import { dumpDatabase } from "./store/dump.ts"
import { harnessIdentity } from "./store/identity.ts"
import { executeRelayPair, parseRelayPairArgs } from "./relay/pair.ts"
import { parseOtlpHeaders } from "./telemetry/headers.ts"
import { dumpAgentDbs } from "./agent-dbs/store.ts"
import { migrationFiles } from "./store/migration-files.ts"
import { applyMigrations, discoverMigrations, MigrationError, readMigrationStatus } from "./store/migrations.ts"
import { mcpLogEvents } from "./telemetry/mcp-events.ts"
import { toolPolicy } from "./agent/tools.ts"
import { BoundedMediaConverter } from "./content/conversion.ts"

export const usage = `AsheAgent, a single-owner agent server

usage: ashe-agent <command>

commands:
  serve                    run the server
  check                    validate the server's inputs and print the URL it would serve
  migrate                  apply pending database migrations
  migrate status           list applied and pending migrations without writing
  db dump <path>           write a consistent copy of the database to <path>
  db dump-agent-dbs <dir>  write consistent copies of named agent databases into <dir>
  token create <name>      create an API token and print it once
  token list               list active API tokens
  token revoke <name>      revoke an API token
  relay pair --url <url> --pair-token-file <path> [--token-file <path>]
                           exchange a one-time pairing token for a relay connector token
  --version                print AsheAgent and the revision this binary was built from
`

/** Exit codes: 1 for a failed command, 2 for invalid inputs, 64 for a usage error. */
const fail = (message: string, code = 1): never => {
  process.stderr.write(`ashe-agent: ${message}\n`)
  process.exit(code)
}

const usageError = (message: string): never => fail(`${message}\n\n${usage}`, 64)

const migrations = () => discoverMigrations(migrationFiles)

/** The database for an operator command: it must exist and have every migration applied. */
const openCurrentDatabase = (stateDir: string) => {
  const path = databasePath(stateDir)
  if (!existsSync(path)) fail(`no database at ${path}; run ashe-agent migrate`)
  const db = openDatabase(path)
  const status = readMigrationStatus(db, migrations())
  if (status.pending.length > 0) {
    db.close()
    fail(`${status.pending.length} migration(s) pending; run ashe-agent migrate`)
  }
  return db
}

const formatTime = (ms: number | null) => (ms === null ? "never" : new Date(ms).toISOString())

/**
 * Serve's inputs, provider API keys, and OTLP export headers, validated
 * before any other work; invalid ones exit with status 2.
 */
const serveInputs = () => {
  const sources = processSources()
  const { profile, inputs } = loadInputsOrExit("serve", sources)
  removeDependencyVariables(process.env)
  const keys = readProviderKeys(inputs.providers, readDiskFile)
  if (Result.isFailure(keys)) {
    fail(`invalid inputs\n${keys.failure.map((issue) => `  ${issue.input}: ${issue.problem}`).join("\n")}`, 2)
  }
  const headers = inputs.otlpHeaders === null ? Result.succeed({}) : parseOtlpHeaders(Redacted.value(inputs.otlpHeaders))
  if (Result.isFailure(headers)) fail(`invalid inputs\n  ${catalog.otlpHeadersFile.env}: ${headers.failure}`, 2)
  return { sources, profile, inputs, apiKeys: Result.getOrThrow(keys), otlpHeaders: Redacted.make(Result.getOrThrow(headers)) }
}

const makeCommands = (revision: string): Record<string, (args: ReadonlyArray<string>) => Promise<void>> => ({
  async serve(args) {
    if (args.length > 0) usageError("serve takes no arguments")
    const { sources, inputs, apiKeys, otlpHeaders } = serveInputs()
    const models = configuredModels(inputs.providers)
    openCurrentDatabase(inputs.stateDir).close()
    // The agent loop's libraries load only for serve, so operator commands start quickly.
    const [
      { responsesModelPort },
      { agentRunner },
      { ShellProcesses },
      { builtinTools },
      { McpRegistry },
      { executeTool, sessionCodeModeCatalog },
      { startTelemetry },
    ] = await Promise.all([
      import("./agent/model.ts"),
      import("./agent/runner.ts"),
      import("./tools/shell/index.ts"),
      import("./tools/builtin.ts"),
      import("./tools/mcp/servers.ts"),
      import("./tools/codemode/execute.ts"),
      import("./telemetry/sdk.ts"),
    ])
    // The SDK starts before any work, so every signal reaches the selected exporters.
    const telemetry = startTelemetry({
      traces: inputs.tracesExporter,
      metrics: inputs.metricsExporter,
      logs: inputs.logsExporter,
      endpoint: inputs.otlpEndpoint,
      protocol: inputs.otlpProtocol,
      headers: otlpHeaders,
      serviceVersion: revision,
      deploymentEnvironment: inputs.deploymentEnvironment,
    })
    const { effectLayer, shutdown: shutdownTelemetry } = telemetry
    // Commands run in the server user's login shell, without the server's own
    // input variables; every process ends with the server.
    const commandEnv: Record<string, string | undefined> = { ...process.env }
    for (const input of Object.values(catalog)) if ("env" in input) delete commandEnv[input.env]
    const processes = new ShellProcesses({
      shell: loginShell(process.getuid?.() ?? userInfo().uid),
      envFile: inputs.shellEnvFile,
      env: commandEnv,
      maxProcesses: inputs.shellMaxProcesses,
    })
    const endProcesses = () => processes.stopAll()
    process.on("exit", endProcesses)
    const conversion = new BoundedMediaConverter(
      {
        prlimitPath: inputs.conversionPrlimitPath,
        dataBytes: inputs.conversionDataLimitBytes,
        stackBytes: inputs.conversionStackLimitBytes,
        cpuSeconds: inputs.conversionCpuSeconds,
        wallMs: inputs.conversionWallMs,
        outputBytes: inputs.conversionOutputBytes,
        activeWorkers: inputs.conversionActiveWorkers,
        queuedJobs: inputs.conversionQueuedJobs,
        inputBytes: inputs.contentMaxOriginalBytes,
      },
      {
        executable: process.execPath,
        args: Bun.isStandaloneExecutable ? ["conversion-worker"] : [Bun.main, "conversion-worker"],
      },
    )
    const pdfGeometry = {
      dpi: inputs.contentPdfDpi,
      maxLongEdge: inputs.contentPdfMaxLongEdge,
      maxPixelsPerPage: inputs.contentPdfMaxPixelsPerPage,
    }
    const imagePolicy = {
      maxLongEdge: inputs.contentImageMaxLongEdge,
      maxPixels: inputs.contentImageMaxPixels,
      maxBytes: inputs.contentImageTargetBytes,
    }
    const contentPolicy = {
      collectionBytes: inputs.contentCollectionBytes,
      previewLines: inputs.contentPreviewLines,
      previewBytes: inputs.contentPreviewBytes,
    }
    const builtin = builtinTools(
      {
        ...inputs,
        fileRead: {
          conversion,
          pdfGeometry,
          pdfPagesPerWindow: inputs.contentPdfPagesPerWindow,
          imagePolicy,
        },
      },
      processes,
    )
    const port = responsesModelPort((id) => {
      const model = models.find((candidate) => candidate.id === id)
      const key = model === undefined ? undefined : apiKeys.get(model.provider)
      if (model === undefined || key === undefined) return undefined
      return { baseURL: inputs.providers[model.provider]!.baseURL, apiKey: Redacted.value(key), upstream: model.upstream }
    })
    // MCP servers connect in the background; each server's tools appear once it has listed them.
    const mcp = new McpRegistry(inputs.mcpServers, {
      env: commandEnv,
      version: revision,
      events: mcpLogEvents,
    })
    void mcp.start()
    // Code mode programs call the tools of servers without `codemode: false`; `execute` is offered while there are any.
    const toolTimePolicy = toolPolicy(inputs.toolTimeoutMs, inputs.toolTimeoutOverrides)
    const execute = executeTool(() => mcp.tools(false), inputs.codeModeLimits, toolTimePolicy)
    const tools = () => [...builtin, ...mcp.tools(true), ...(mcp.tools(false).length === 0 ? [] : [execute])]
    const relay =
      inputs.relayUrl !== null && inputs.relayToken !== null
        ? {
            url: inputs.relayUrl,
            token: inputs.relayToken,
            maxConcurrentStreams: inputs.relayMaxConcurrentStreams,
            maxFrameBytes: inputs.relayMaxFrameBytes,
            reconnectMaxMs: inputs.relayReconnectMaxMs,
          }
        : undefined
    const layer = ProtocolServer.layer({
      hostname: inputs.listenHost,
      port: inputs.listenPort,
      serverRevision: revision,
      ...(relay === undefined ? {} : { relay }),
    }).pipe(
      Layer.provideMerge(
        Sessions.layer({
          models,
          defaultModel: inputs.defaultModel,
          sessionsDir: join(inputs.stateDir, "sessions"),
          timelinesDir: join(inputs.stateDir, "timelines"),
          scratchRoot: inputs.scratchRoot,
          setup: fileSetup({
            titles: new TitleRegistry(inputs.titles, inputs.defaultTitle, inputs.titlesDir),
            instructionsFile: inputs.instructionsFile,
            skillRoots: inputs.skillRoots,
            codeMode: sessionCodeModeCatalog(() => mcp.tools(false)),
          }),
          tools,
          mcpNamespaces: () => mcp.namespaces(),
          permission: inputs.permission,
          home: sources.dirs.home,
          userTimeZone: inputs.userTimeZone,
          port,
          auxiliaryModels: inputs.auxiliaryModels,
          databasePath: databasePath(inputs.stateDir),
          sqlite3Path: inputs.sqlite3Path,
          conversion,
          agentDbsDir: join(inputs.stateDir, "agent-dbs"),
          agentDbOptions: {
            maxDatabases: inputs.agentDbMaxDatabases,
            maxBytesPerDb: inputs.agentDbMaxBytesPerDb,
            maxQueryRows: inputs.agentDbMaxQueryRows,
            maxResultBytes: inputs.agentDbMaxResultBytes,
            busyTimeoutMs: inputs.agentDbBusyTimeoutMs,
          },
          sharedMemoryViewsDir: join(inputs.stateDir, "shared-memory-views"),
          memoryOptions: {
            maxFileChars: inputs.memoryMaxFileChars,
            maxFiles: inputs.memoryMaxFiles,
            coherenceIdleMs: inputs.memoryCoherenceIdleMs,
            coherenceModel: inputs.memoryCoherenceModel,
          },
          contentMediaOptions: {
            ...pdfGeometry,
            pagesPerWindow: inputs.contentPdfPagesPerWindow,
            previewLines: inputs.contentPreviewLines,
            previewBytes: inputs.contentPreviewBytes,
            imagePolicy,
            imageTokens: inputs.contentImageTokens,
            pdfTokens: inputs.contentPdfDocumentTokens,
          },
          toolPolicy: toolTimePolicy,
          uploadLimits: {
            maxFileBytes: inputs.contentMaxOriginalBytes,
            maxImageBytes: inputs.contentMaxImageBytes,
            maxAttachments: inputs.contentMaxAttachments,
            maxSubmissionBytes: inputs.contentMaxSubmissionBytes,
            quotaBytes: inputs.contentUploadQuotaBytes,
            expiryMs: inputs.contentUploadExpiryMs,
            chunkBytes: inputs.contentUploadChunkBytes,
          },
          runner: agentRunner({
            port,
            models,
            imageTokens: inputs.contentImageTokens,
            pdfTokens: inputs.contentPdfDocumentTokens,
            pagesPerWindow: inputs.contentPdfPagesPerWindow,
            imagePolicy,
            maxRequestMediaBytes: inputs.contentRequestMaxMediaBytes,
            contentPolicy,
          }),
        }),
      ),
      Layer.provide(Store.layer(databasePath(inputs.stateDir))),
      Layer.provide(effectLayer),
    )
    let interrupt = () => {}
    let stopping = false
    const stop = () => {
      stopping = true
      interrupt()
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
    const fiber = Effect.runFork(
      serveProgram((url) => process.stdout.write(`${url}\n`)).pipe(Effect.provide(layer)),
    )
    interrupt = () => Effect.runFork(Fiber.interrupt(fiber))
    if (stopping) interrupt()
    const exit = await Effect.runPromise(Fiber.await(fiber))
    conversion.stop()
    endProcesses()
    await mcp.stop()
    await shutdownTelemetry()
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
      fail(`serve stopped: ${Cause.squash(exit.cause) instanceof Error ? (Cause.squash(exit.cause) as Error).message : Cause.pretty(exit.cause)}`)
    }
  },

  async check(args) {
    if (args.length > 0) usageError("check takes no arguments")
    const { inputs } = serveInputs()
    process.stdout.write(`${protocolUrl(inputs.listenHost, inputs.listenPort)}\n`)
  },

  async migrate(args) {
    const { inputs } = loadInputsOrExit("migrate")
    const path = databasePath(inputs.stateDir)
    if (args.length === 1 && args[0] === "status") {
      const db = openDatabaseReadonly(path)
      try {
        const status = readMigrationStatus(db, migrations())
        for (const entry of status.applied) process.stdout.write(`applied  ${entry.name}  ${formatTime(entry.appliedAt)}\n`)
        for (const migration of status.pending) process.stdout.write(`pending  ${migration.name}\n`)
      } finally {
        db?.close()
      }
      return
    }
    if (args.length > 0) usageError("migrate takes no arguments but status")
    const db = openDatabase(path)
    try {
      const applied = applyMigrations(db, migrations())
      for (const migration of applied) process.stdout.write(`applied  ${migration.name}\n`)
      if (applied.length === 0) process.stdout.write("no pending migrations\n")
    } finally {
      db.close()
    }
  },

  async db(args) {
    if (args.length === 2 && args[0] === "dump") {
      const { inputs } = loadInputsOrExit("db")
      const destination = resolve(args[1]!)
      if (!existsSync(dirname(destination))) fail(`no directory ${dirname(destination)}`)
      openCurrentDatabase(inputs.stateDir).close()
      dumpDatabase(databasePath(inputs.stateDir), destination)
      process.stdout.write(`dumped to ${destination}\n`)
      return
    }
    if (args.length === 2 && args[0] === "dump-agent-dbs") {
      const { inputs } = loadInputsOrExit("db")
      const destination = resolve(args[1]!)
      const result = dumpAgentDbs(inputs.stateDir, destination)
      process.stdout.write(`dumped ${result.dumped.length} agent database(s) to ${destination}\n`)
      return
    }
    usageError("db takes dump <path> or dump-agent-dbs <dir>")
  },

  async token(args) {
    const [action, ...rest] = args
    const { inputs } = loadInputsOrExit("token")
    const db = openCurrentDatabase(inputs.stateDir)
    try {
      if (action === "create" && rest.length === 1) {
        const result = createApiToken(db, rest[0]!, Date.now())
        if (!result.ok) {
          fail(result.reason === "empty-name" ? "the token name is empty" : `an active token is named ${rest[0]}`)
        } else {
          process.stdout.write(`${result.token}\n`)
        }
      } else if (action === "list" && rest.length === 0) {
        for (const token of listApiTokens(db)) {
          process.stdout.write(`${token.name}\tcreated ${formatTime(token.createdAt)}\tlast used ${formatTime(token.lastUsedAt)}\n`)
        }
      } else if (action === "revoke" && rest.length === 1) {
        if (!revokeApiToken(db, rest[0]!, Date.now())) fail(`no active token is named ${rest[0]}`)
        process.stdout.write(`revoked ${rest[0]}\n`)
      } else {
        usageError("token takes create <name>, list, or revoke <name>")
      }
    } finally {
      db.close()
    }
  },

  async relay(args) {
    const [action, ...rest] = args
    if (action !== "pair") {
      return usageError("relay takes pair --url <base-url> --pair-token-file <path> [--token-file <output-path>]")
    }
    const parsed = parseRelayPairArgs(rest)
    if (Result.isFailure(parsed)) return usageError(parsed.failure)
    const { profile, inputs } = loadInputsOrExit("relay")
    const db = openCurrentDatabase(inputs.stateDir)
    let harnessId: string
    try {
      harnessId = harnessIdentity(db)
    } finally {
      db.close()
    }
    const outputTokenFile =
      parsed.success.tokenFile !== undefined
        ? resolve(parsed.success.tokenFile)
        : (inputs.relayTokenFile ?? join(inputs.stateDir, "relay-token"))
    const outcome = await executeRelayPair({
      baseUrl: parsed.success.url,
      pairTokenFile: resolve(parsed.success.pairTokenFile),
      outputTokenFile,
      profile,
      harnessId,
      serverRevision: revision,
      readFile: readDiskFile,
    })
    if (Result.isFailure(outcome)) return fail(outcome.failure.message, outcome.failure.exitCode)
    process.stdout.write(`${JSON.stringify(outcome.success)}\n`)
  },
})

export const runCli = async (revision: string, name: string | undefined, args: ReadonlyArray<string>): Promise<void> => {
  if (name === undefined || name === "--help" || name === "help") {
    process.stdout.write(usage)
    return
  }
  const commands = makeCommands(revision)
  const command = commands[name]
  if (command === undefined) usageError(`unknown command ${name}`)
  try {
    await command!(args)
  } catch (error) {
    if (error instanceof MigrationError) fail(error.message)
    throw error
  }
}
