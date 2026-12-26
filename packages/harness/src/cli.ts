/**
 * Operator and server commands for the `ashe-agent` CLI.
 * Loaded lazily by `main.ts` so bounded worker subprocesses stay lean and fast.
 */
import { randomBytes } from "node:crypto"
import { dirname, join, resolve } from "node:path"
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, watch } from "node:fs"
import { userInfo } from "node:os"
import { deleteProtectedSecret, writeProtectedSecret } from "@ashe-agent/platform/secrets"
import { loginShell } from "./tools/shell/login-shell.ts"
import { Cause, Effect, Exit, Fiber, Layer, Redacted, Result } from "effect"
import { createApiToken, listApiTokens, revokeApiToken } from "./auth/credentials.ts"
import { loadInputsOrExit, processSources, readDiskFile, removeDependencyVariables } from "./inputs/bootstrap.ts"
import { readConnectionTokens, readProviderKeys, resolveInputs } from "./inputs/resolve.ts"
import { catalog } from "./inputs/catalog.ts"
import { ProtocolServer } from "./server/serve.ts"
import { protocolUrl } from "./server/websocket.ts"
import { Sessions } from "./sessions/hub.ts"
import { TitleRegistry } from "./titles/registry.ts"
import { fileSetup } from "./titles/setup.ts"
import { configuredModels } from "./models/registry.ts"
import { databasePath, openDatabase, openDatabaseReadonly, Store } from "./store/database.ts"
import { dumpDatabase } from "./store/dump.ts"
import { harnessIdentity } from "./store/identity.ts"
import { parseOtlpHeaders } from "./telemetry/headers.ts"
import { dumpAgentDbs } from "./agent-dbs/store.ts"
import { migrationFiles } from "./store/migration-files.ts"
import { applyMigrations, discoverMigrations, MigrationError, readMigrationStatus } from "./store/migrations.ts"
import { mcpLogEvents } from "./telemetry/mcp-events.ts"
import { toolPolicy } from "./agent/tools.ts"
import { BoundedMediaConverter } from "./content/conversion.ts"
import { runInteractiveSetup } from "./setup/index.ts"
import {
  acquireDaemonLock,
  controlEndpointFor,
  DaemonAlreadyRunningError,
  daemonControlTokenPath,
  daemonLogPath,
  installAutostart,
  queryAutostartStatus,
  queryDaemonStatus,
  readDaemonLogTail,
  reloadDaemonConnections,
  removeAutostart,
  startControlServer,
  startDaemon,
  stopDaemon,
  writeDaemonMetadata,
  type ControlServer,
} from "./daemon/index.ts"
import type { ManagedConnectionConfig } from "./remote/manager.ts"
import {
  addProviderCommand,
  executeConnectConfig,
  executeDisconnectConfig,
  formatTelemetryStatus,
  hasConfiguredProviders,
  listConnectionsCommand,
  listProvidersCommand,
  parseConnectArgs,
  removeProviderCommand,
  setDefaultModelCommand,
  setVendorTelemetryCommand,
} from "./cli-commands.ts"

export interface RunCliOptions {
  readonly vendorTelemetryEndpoint?: string | null
}

export const usage = `AsheAgent, a personal agent harness

usage: ashe-agent <command>

lifecycle & remote commands:
  up                                start the detached background daemon (runs setup & migrate if needed)
  down                              stop the running daemon gracefully
  restart                           restart the background daemon
  status                            print daemon state, listen URL, revision, and connection status
  logs [-n <lines>] [-f]            show or follow daemon lifecycle logs
  connect <url> [--name <name>] [--pair-token-file <path>]
                                    pair with a remote hub and attach it live
  disconnect <name>                 detach and remove a remote hub connection
  setup                             configure a provider, default model, and database interactively
  serve                             run the server in the foreground
  check                             validate the server's inputs and print the URL it would serve
  --version                         print AsheAgent and the version/revision this binary was built from

resource commands:
  provider add | list | remove <id> | set-default <provider>/<model>
  connection list | status
  token create <name> | list | revoke <name>
  telemetry status | enable | disable
  autostart install | remove | status
  db dump <path> | dump-agent-dbs <dir>
  migrate [status]
`

/** Exit codes: 1 for a failed command, 2 for invalid inputs, 64 for a usage error. */
const fail = (message: string, code = 1): never => {
  process.stderr.write(`ashe-agent: ${message}\n`)
  process.exit(code)
}

const usageError = (message: string): never => fail(`${message}\n\n${usage}`, 64)

const migrations = () => discoverMigrations(migrationFiles)

/** Applies pending database migrations explicitly before starting a daemon or pairing. */
const ensureDatabaseMigrated = (stateDir: string): void => {
  const db = openDatabase(databasePath(stateDir))
  try {
    applyMigrations(db, migrations())
  } finally {
    db.close()
  }
}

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

const buildManagedConnections = (
  connections: Readonly<Record<string, { readonly url: string; readonly tokenFile: string; readonly enabled?: boolean }>>,
  tokens: ReadonlyMap<string, Redacted.Redacted<string>>,
): ReadonlyArray<ManagedConnectionConfig> =>
  Object.entries(connections).map(([name, entry]) => ({
    name,
    url: entry.url,
    token: tokens.get(name) ?? null,
    enabled: entry.enabled !== false,
  }))

/**
 * Serve's inputs, provider API keys, connection tokens, and OTLP export headers,
 * validated before any other work; invalid ones exit with status 2.
 */
const loadValidatedServeInputs = (options: { readonly stripDependencyVars: boolean }) => {
  const sources = processSources()
  const { inputs } = loadInputsOrExit("serve", sources)
  if (options.stripDependencyVars) removeDependencyVariables(process.env)
  const keys = readProviderKeys(inputs.providers, readDiskFile)
  if (Result.isFailure(keys)) {
    fail(`invalid inputs\n${keys.failure.map((issue) => `  ${issue.input}: ${issue.problem}`).join("\n")}`, 2)
  }
  const connectionTokens = readConnectionTokens(inputs.connections, readDiskFile)
  if (Result.isFailure(connectionTokens)) {
    fail(`invalid inputs\n${connectionTokens.failure.map((issue) => `  ${issue.input}: ${issue.problem}`).join("\n")}`, 2)
  }
  const headers = inputs.otlpHeaders === null ? Result.succeed({}) : parseOtlpHeaders(Redacted.value(inputs.otlpHeaders))
  if (Result.isFailure(headers)) fail(`invalid inputs\n  ${catalog.otlpHeadersFile.env}: ${headers.failure}`, 2)
  return {
    sources,
    inputs,
    apiKeys: Result.getOrThrow(keys),
    connectionTokens: Result.getOrThrow(connectionTokens),
    otlpHeaders: Redacted.make(Result.getOrThrow(headers)),
  }
}

const serveInputs = () => loadValidatedServeInputs({ stripDependencyVars: true })
const preflightServeInputs = () => loadValidatedServeInputs({ stripDependencyVars: false })

const ensureSetupForInteractiveCommand = async (configPath: string, stateDir: string): Promise<void> => {
  if (hasConfiguredProviders(configPath)) return
  if (process.stdin.isTTY && process.stdout.isTTY) {
    await runInteractiveSetup({ configPath, stateDir })
    return
  }
  fail(
    `no providers configured in ${configPath}; run "ashe-agent setup" in an interactive terminal or provide config/env inputs`,
    2,
  )
}

const makeCommands = (
  revision: string,
  cliOptions: RunCliOptions,
): Record<string, (args: ReadonlyArray<string>) => Promise<void>> => ({
  async serve(args) {
    if (args.length > 0) usageError("serve takes no arguments")
    const { sources, inputs, apiKeys, connectionTokens, otlpHeaders } = serveInputs()
    const models = configuredModels(inputs.providers)
    openCurrentDatabase(inputs.stateDir).close()

    let lock: ReturnType<typeof acquireDaemonLock>
    try {
      lock = acquireDaemonLock(inputs.stateDir)
    } catch (error) {
      if (error instanceof DaemonAlreadyRunningError) fail(error.message)
      throw error
    }

    try {
    // The agent loop's libraries load only for serve, so operator commands start quickly.
    const [
      { responsesModelPort },
      { agentRunner },
      { ShellProcesses },
      { builtinTools },
      { BrowserManager },
      { McpRegistry },
      { startTelemetry },
    ] = await Promise.all([
      import("./agent/model.ts"),
      import("./agent/runner.ts"),
      import("./tools/shell/index.ts"),
      import("./tools/builtin.ts"),
      import("./tools/browser/index.ts"),
      import("./tools/mcp/servers.ts"),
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
      vendorOptIn: inputs.vendorTelemetryOptIn,
      vendorEndpoint: cliOptions.vendorTelemetryEndpoint ?? null,
    })
    telemetry.emitVendorLifecycle("startup")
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
    const browserManager =
      inputs.browserctlUrl !== null && inputs.browserctlToken !== null
        ? new BrowserManager({
            url: inputs.browserctlUrl,
            token: inputs.browserctlToken,
            clientVersion: revision,
          })
        : null
    const builtin = builtinTools(
      {
        ...inputs,
        browserManager,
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
    // Split built-in tools into direct and Code Mode; SessionHub combines Code Mode built-ins, MCP tools, db tools, and Code Mode client tools.
    const toolTimePolicy = toolPolicy(inputs.toolTimeoutMs, inputs.toolTimeoutOverrides)
    const directBuiltin = builtin.filter((tool) => tool.codemode !== true)
    const codeModeBuiltin = builtin.filter((tool) => tool.codemode === true)
    const tools = () => [...directBuiltin, ...mcp.tools(true)]
    const codeModeTools = () => [...codeModeBuiltin, ...mcp.tools(false)]
    const initialConnections = buildManagedConnections(inputs.connections, connectionTokens)
    const layer = ProtocolServer.layer({
      hostname: inputs.listenHost,
      port: inputs.listenPort,
      serverRevision: revision,
      connections: initialConnections,
      relayLimits: {
        maxFrameBytes: inputs.relayMaxFrameBytes,
        reconnectMaxMs: inputs.relayReconnectMaxMs,
      },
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
          }),
          tools,
          codeModeTools,
          codeModeLimits: inputs.codeModeLimits,
          mcpNamespaces: () => mcp.namespaces(),
          browserManager,
          mcpHealth: (namespace) => mcp.health(namespace),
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
      if (stopping) return
      stopping = true
      interrupt()
    }
    const controlEndpoint = controlEndpointFor(inputs.stateDir)

    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
    const serveWithControl = Effect.scoped(
      Effect.gen(function* () {
        const server = yield* ProtocolServer
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => {
              const controlToken = randomBytes(32).toString("hex")
              writeProtectedSecret(daemonControlTokenPath(inputs.stateDir), controlToken)
              const control = await startControlServer({
                endpoint: controlEndpoint,
                authToken: controlToken,
                handlers: {
                  status: () => ({
                    pid: process.pid,
                    startedAt: lock.startedAt,
                    uptimeMs: Date.now() - lock.startedAt,
                    listenUrl: server.url,
                    controlEndpoint,
                    revision,
                    connections: server.connections.status(),
                  }),
                  stop: () => {
                    setTimeout(stop, 10)
                    return { stopping: true }
                  },
                  reloadConnections: async () => {
                    const reloaded = resolveInputs("serve", processSources())
                    if (!reloaded.ok) {
                      const detail = reloaded.issues.map((issue) => `${issue.input}: ${issue.problem}`).join("; ")
                      throw new Error(`cannot reload connections: ${detail}`)
                    }
                    const nextTokens = readConnectionTokens(reloaded.inputs.connections, readDiskFile)
                    if (Result.isFailure(nextTokens)) {
                      const detail = nextTokens.failure.map((issue) => `${issue.input}: ${issue.problem}`).join("; ")
                      throw new Error(`cannot reload connections: ${detail}`)
                    }
                    const snapshots = await server.connections.reconcile(
                      buildManagedConnections(reloaded.inputs.connections, Result.getOrThrow(nextTokens)),
                    )
                    return { connections: snapshots }
                  },
                },
              })
              writeDaemonMetadata(inputs.stateDir, {
                pid: process.pid,
                startedAt: lock.startedAt,
                listenUrl: server.url,
                controlEndpoint,
                revision,
              })
              return control
            },
            catch: (error) =>
              new Error(`control IPC failed: ${error instanceof Error ? error.message : String(error)}`),
          }),
          (control: ControlServer) =>
            Effect.promise(async () => {
              await control.close()
              deleteProtectedSecret(daemonControlTokenPath(inputs.stateDir))
            }),
        )
        process.stdout.write(`${server.url}\n`)
        return yield* Effect.never
      }),
    )
    const fiber = Effect.runFork(serveWithControl.pipe(Effect.provide(layer)))
    interrupt = () => Effect.runFork(Fiber.interrupt(fiber))
    if (stopping) interrupt()
    const exit = await Effect.runPromise(Fiber.await(fiber))
    lock.release()
    conversion.stop()
    endProcesses()
    await mcp.stop()
    const fatal = Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
    if (fatal) {
      telemetry.emitVendorLifecycle("crash", "serve_failed")
    }
    await shutdownTelemetry()
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    if (fatal) {
      fail(`serve stopped: ${Cause.squash(exit.cause) instanceof Error ? (Cause.squash(exit.cause) as Error).message : Cause.pretty(exit.cause)}`)
    }
    } finally {
      lock.release()
    }
  },

  async up(args) {
    if (args.length > 0) usageError("up takes no arguments")
    const { inputs } = loadInputsOrExit("migrate")
    await ensureSetupForInteractiveCommand(inputs.configFile, inputs.stateDir)
    preflightServeInputs()
    ensureDatabaseMigrated(inputs.stateDir)
    try {
      const { status, alreadyRunning } = await startDaemon({ stateDir: inputs.stateDir })
      process.stdout.write(`${status.listenUrl}${alreadyRunning ? " (already running)" : ""}\n`)
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  },

  async down(args) {
    if (args.length > 0) usageError("down takes no arguments")
    const { inputs } = loadInputsOrExit("migrate")
    try {
      const result = await stopDaemon(inputs.stateDir)
      if (!result.stopped) {
        process.stdout.write("daemon is not running\n")
      } else {
        process.stdout.write(`stopped daemon (pid ${result.pid})\n`)
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  },

  async restart(args) {
    if (args.length > 0) usageError("restart takes no arguments")
    const { inputs } = loadInputsOrExit("migrate")
    await ensureSetupForInteractiveCommand(inputs.configFile, inputs.stateDir)
    preflightServeInputs()
    try {
      await stopDaemon(inputs.stateDir)
      ensureDatabaseMigrated(inputs.stateDir)
      const { status } = await startDaemon({ stateDir: inputs.stateDir })
      process.stdout.write(`${status.listenUrl}\n`)
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  },

  async status(args) {
    if (args.length > 0) usageError("status takes no arguments")
    const { inputs } = loadInputsOrExit("migrate")
    const status = await queryDaemonStatus(inputs.stateDir)
    if (status === null) {
      process.stdout.write("daemon: stopped\n")
      return
    }
    process.stdout.write(`daemon: running\n`)
    process.stdout.write(`pid: ${status.pid}\n`)
    process.stdout.write(`listen: ${status.listenUrl}\n`)
    process.stdout.write(`revision: ${status.revision}\n`)
    process.stdout.write(`uptime: ${Math.floor(status.uptimeMs / 1000)}s\n`)
    if (status.connections.length === 0) {
      process.stdout.write("connections: none\n")
    } else {
      process.stdout.write("connections:\n")
      for (const conn of status.connections) {
        const detail = conn.rejectionCode ? ` (${conn.rejectionCode})` : ""
        process.stdout.write(`  ${conn.name}\t${conn.status}${detail}\t${conn.url}\n`)
      }
    }
  },

  async logs(args) {
    let lines = 100
    let follow = false
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === "-f" || arg === "--follow") {
        follow = true
      } else if (arg === "-n" || arg === "--lines") {
        const raw = args[i + 1]
        if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) < 1) {
          usageError(`${arg} requires a positive integer`)
        }
        lines = Number(raw)
        i += 1
      } else {
        usageError(`unexpected logs argument ${arg}`)
      }
    }
    const { inputs } = loadInputsOrExit("migrate")
    const tail = readDaemonLogTail(inputs.stateDir, lines)
    if (tail.length > 0) process.stdout.write(`${tail}\n`)
    if (!follow) return

    const logFile = daemonLogPath(inputs.stateDir)
    mkdirSync(dirname(logFile), { recursive: true })
    let offset = existsSync(logFile) ? statSync(logFile).size : 0
    await new Promise<void>((resolveDone) => {
      const watcher = watch(dirname(logFile), () => {
        let fd: number | null = null
        try {
          const size = statSync(logFile).size
          if (size < offset) offset = 0
          if (size === offset) return
          fd = openSync(logFile, "r")
          const buf = Buffer.alloc(size - offset)
          const read = readSync(fd, buf, 0, buf.length, offset)
          offset += read
          if (read > 0) process.stdout.write(buf.subarray(0, read).toString("utf8"))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            process.stderr.write(`ashe-agent: log read failed: ${error instanceof Error ? error.message : String(error)}\n`)
          }
        } finally {
          if (fd !== null) {
            try {
              closeSync(fd)
            } catch {}
          }
        }
      })
      const finish = () => {
        watcher.close()
        process.off("SIGINT", finish)
        process.off("SIGTERM", finish)
        resolveDone()
      }
      process.on("SIGINT", finish)
      process.on("SIGTERM", finish)
    })
  },

  async connect(args) {
    const parsed = parseConnectArgs(args)
    if (Result.isFailure(parsed)) return usageError(parsed.failure)
    const { inputs } = loadInputsOrExit("connect")
    await ensureSetupForInteractiveCommand(inputs.configFile, inputs.stateDir)
    ensureDatabaseMigrated(inputs.stateDir)
    const db = openCurrentDatabase(inputs.stateDir)
    let harnessId: string
    try {
      harnessId = harnessIdentity(db)
    } finally {
      db.close()
    }
    const outcome = await executeConnectConfig({
      ...parsed.success,
      configPath: inputs.configFile,
      stateDir: inputs.stateDir,
      harnessId,
      serverRevision: revision,
      readFile: readDiskFile,
    })
    if (Result.isFailure(outcome)) return fail(outcome.failure.message, outcome.failure.exitCode)
    let reloaded: Awaited<ReturnType<typeof reloadDaemonConnections>> = null
    try {
      reloaded = await reloadDaemonConnections(inputs.stateDir)
    } catch (error) {
      fail(`connected ${outcome.success.name} in config, but running daemon failed to reload: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (reloaded !== null) {
      process.stdout.write(`connected ${outcome.success.name} (${outcome.success.remoteUrl}); reloaded running daemon\n`)
      return
    }
    try {
      const { status } = await startDaemon({ stateDir: inputs.stateDir })
      process.stdout.write(`connected ${outcome.success.name} (${outcome.success.remoteUrl}); daemon listening on ${status.listenUrl}\n`)
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  },

  async disconnect(args) {
    if (args.length !== 1) usageError("disconnect takes <name>")
    const name = args[0]!
    const { inputs } = loadInputsOrExit("connect")
    try {
      executeDisconnectConfig({ name, configPath: inputs.configFile, stateDir: inputs.stateDir })
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
    let reloaded: Awaited<ReturnType<typeof reloadDaemonConnections>> = null
    try {
      reloaded = await reloadDaemonConnections(inputs.stateDir)
    } catch (error) {
      fail(`removed ${name} from config, but running daemon failed to reload: ${error instanceof Error ? error.message : String(error)}`)
    }
    process.stdout.write(`disconnected ${name}${reloaded !== null ? "; reloaded running daemon" : ""}\n`)
  },

  async provider(args) {
    const [action, ...rest] = args
    const { inputs } = loadInputsOrExit("migrate")
    try {
      if (action === "add") {
        let id: string | undefined
        let baseURL: string | undefined
        let model: string | undefined
        let apiKeyFile: string | undefined
        let contextLimit: number | undefined
        for (let i = 0; i < rest.length; i += 1) {
          const flag = rest[i]!
          const next = rest[i + 1]
          if (flag === "--id" && next !== undefined) {
            id = next
            i += 1
          } else if (flag === "--base-url" && next !== undefined) {
            baseURL = next
            i += 1
          } else if (flag === "--model" && next !== undefined) {
            model = next
            i += 1
          } else if (flag === "--api-key-file" && next !== undefined) {
            apiKeyFile = next
            i += 1
          } else if (flag === "--context-limit" && next !== undefined) {
            contextLimit = Number(next)
            i += 1
          } else {
            usageError(`unexpected provider add argument ${flag}`)
          }
        }
        const added = await addProviderCommand({
          configPath: inputs.configFile,
          stateDir: inputs.stateDir,
          ...(id === undefined ? {} : { id }),
          ...(baseURL === undefined ? {} : { baseURL }),
          ...(model === undefined ? {} : { model }),
          ...(apiKeyFile === undefined ? {} : { apiKeyFile }),
          ...(contextLimit === undefined ? {} : { contextLimit }),
        })
        process.stdout.write(`added provider ${added.providerId} (${added.modelId})\n`)
      } else if (action === "list" && rest.length === 0) {
        const listed = listProvidersCommand(inputs.configFile)
        if (listed.providers.length === 0) {
          process.stdout.write("no providers configured\n")
          return
        }
        for (const p of listed.providers) {
          const modelsText = p.models
            .map((m) => (`${p.id}/${m}` === listed.defaultModel ? `${m} (default)` : m))
            .join(", ")
          process.stdout.write(`${p.id}\t${p.baseURL}\t${modelsText}\n`)
        }
      } else if (action === "remove" && rest.length === 1) {
        removeProviderCommand({ configPath: inputs.configFile, stateDir: inputs.stateDir, id: rest[0]! })
        process.stdout.write(`removed provider ${rest[0]}\n`)
      } else if (action === "set-default" && rest.length === 1) {
        setDefaultModelCommand(inputs.configFile, rest[0]!)
        process.stdout.write(`default model set to ${rest[0]}\n`)
      } else {
        usageError("provider takes add, list, remove <id>, or set-default <provider>/<model>")
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  },

  async connection(args) {
    const [action, ...rest] = args
    const { inputs } = loadInputsOrExit("migrate")
    if (action === "list" && rest.length === 0) {
      const listed = listConnectionsCommand(inputs.configFile)
      if (listed.length === 0) {
        process.stdout.write("no remote connections configured\n")
        return
      }
      for (const conn of listed) {
        process.stdout.write(`${conn.name}\t${conn.enabled ? "enabled" : "disabled"}\t${conn.url}\n`)
      }
      return
    }
    if (action === "status" && rest.length === 0) {
      const status = await queryDaemonStatus(inputs.stateDir)
      if (status === null) {
        const listed = listConnectionsCommand(inputs.configFile)
        if (listed.length === 0) {
          process.stdout.write("daemon stopped; no remote connections configured\n")
          return
        }
        for (const conn of listed) {
          process.stdout.write(`${conn.name}\tstopped\t${conn.url}\n`)
        }
        return
      }
      if (status.connections.length === 0) {
        process.stdout.write("no remote connections active\n")
        return
      }
      for (const conn of status.connections) {
        const detail = conn.rejectionCode ? ` (${conn.rejectionCode})` : ""
        process.stdout.write(`${conn.name}\t${conn.status}${detail}\t${conn.url}\n`)
      }
      return
    }
    usageError("connection takes list or status")
  },

  async telemetry(args) {
    const [action, ...rest] = args
    if (rest.length > 0) usageError("telemetry takes status, enable, or disable")
    if (action === "enable") {
      const { inputs } = loadInputsOrExit("migrate")
      setVendorTelemetryCommand(inputs.configFile, true)
      process.stdout.write("vendor telemetry opt-in: enabled\n")
      return
    }
    if (action === "disable") {
      const { inputs } = loadInputsOrExit("migrate")
      setVendorTelemetryCommand(inputs.configFile, false)
      process.stdout.write("vendor telemetry opt-in: disabled\n")
      return
    }
    if (action === "status") {
      const { inputs } = loadInputsOrExit("telemetry")
      process.stdout.write(
        formatTelemetryStatus({
          tracesExporter: inputs.tracesExporter,
          metricsExporter: inputs.metricsExporter,
          logsExporter: inputs.logsExporter,
          otlpEndpoint: inputs.otlpEndpoint,
          vendorTelemetryOptIn: inputs.vendorTelemetryOptIn,
          vendorEndpoint: cliOptions.vendorTelemetryEndpoint ?? null,
        }),
      )
      return
    }
    usageError("telemetry takes status, enable, or disable")
  },

  async autostart(args) {
    const [action, ...rest] = args
    if (rest.length > 0) usageError("autostart takes install, remove, or status")
    try {
      if (action === "install") {
        const { target } = installAutostart()
        process.stdout.write(`installed autostart (${target})\n`)
      } else if (action === "remove") {
        const { target } = removeAutostart()
        process.stdout.write(`removed autostart (${target})\n`)
      } else if (action === "status") {
        const st = queryAutostartStatus()
        process.stdout.write(`installed: ${st.installed}\nactive: ${st.active}\ntarget: ${st.target}\ndetail: ${st.detail}\n`)
      } else {
        usageError("autostart takes install, remove, or status")
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  },

  async check(args) {
    if (args.length > 0) usageError("check takes no arguments")
    const { inputs } = serveInputs()
    process.stdout.write(`${protocolUrl(inputs.listenHost, inputs.listenPort)}\n`)
  },

  async setup(args) {
    if (args.length > 0) usageError("setup takes no arguments")
    const { inputs } = loadInputsOrExit("migrate")
    try {
      await runInteractiveSetup({
        configPath: inputs.configFile,
        stateDir: inputs.stateDir,
      })
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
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
})

export const runCli = async (
  revision: string,
  name: string | undefined,
  args: ReadonlyArray<string>,
  options: RunCliOptions = {},
): Promise<void> => {
  if (name === undefined || name === "--help" || name === "help") {
    process.stdout.write(usage)
    return
  }
  const commands = makeCommands(revision, options)
  const command = commands[name]
  if (command === undefined) usageError(`unknown command ${name}`)
  try {
    await command!(args)
  } catch (error) {
    if (error instanceof MigrationError) fail(error.message)
    throw error
  }
}
