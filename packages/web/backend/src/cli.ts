import { existsSync, mkdirSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { processSources } from "@ashe-agent/platform/inputs"
import { openDatabase, openDatabaseReadonly } from "@ashe-agent/platform/store/database"
import { dumpDatabase } from "@ashe-agent/platform/store/dump"
import { startTelemetry } from "@ashe-agent/platform/telemetry/sdk"
import type { WebSessionState } from "@ashe-agent/web-shared/web-state"
import { BoundedArtifactCompiler } from "./artifacts/compiler.ts"
import { WebArtifactService } from "./artifacts/service.ts"
import { WebArtifactStore } from "./artifacts/store.ts"
import { createArtifactToolHandler } from "./artifacts/tools.ts"
import { loadWebConfig, WebInputError, type WebConfig } from "./config.ts"
import { resolveWebInputs } from "./inputs/resolve.ts"
import { applyMigrations, discoverMigrations, MigrationError, readMigrationStatus } from "./migrations.ts"
import { WebObserver } from "./observer.ts"
import { WebServer } from "./server.ts"
import { WebStore } from "./store.ts"

const usage = `ashe-agent-web, the built-in browser application's backend

usage: ashe-agent-web <command>

commands:
  serve                    run the web backend, Harness Client, and artifact service
  migrate                  apply pending web database migrations
  migrate status           list applied and pending migrations without writing
  db dump <path>           write a consistent web database copy
  --version                print the revision this backend was built from
`

const fail = (message: string, code = 1): never => {
  process.stderr.write(`ashe-agent-web: ${message}\n`)
  process.exit(code)
}

const usageError = (message: string): never => fail(`${message}\n\n${usage}`, 64)

const databasePath = (stateDir: string) => join(stateDir, "web.sqlite")

const commandMigrate = (statusOnly: boolean) => {
  const resolution = resolveWebInputs("webMigrate", processSources())
  if (!resolution.ok) {
    const message = resolution.issues.map((issue) => `  ${issue.input}: ${issue.problem}`).join("\n")
    return fail(`invalid inputs\n${message}`, 2)
  }
  const migrations = discoverMigrations(resolution.inputs.webMigrationsDir)
  const path = databasePath(resolution.inputs.webStateDir)
  if (statusOnly) {
    const db = openDatabaseReadonly(path)
    if (db === null) {
      process.stdout.write(`applied: 0\npending:\n${migrations.map((migration) => `  ${migration.name}`).join("\n")}\n`)
      return
    }
    try {
      const status = readMigrationStatus(db, migrations)
      process.stdout.write(
        `applied: ${status.applied.length}\n${status.applied.map((row) => `  ${row.name}`).join("\n")}\npending: ${status.pending.length}\n${status.pending.map((name) => `  ${name}`).join("\n")}\n`,
      )
      return
    } finally {
      db.close()
    }
  }
  const db = openDatabase(path)
  try {
    const applied = applyMigrations(db, migrations)
    process.stdout.write(`applied ${applied} web migration(s) to ${path}\n`)
  } finally {
    db.close()
  }
}

const commandDump = (given: string) => {
  const resolution = resolveWebInputs("webDb", processSources())
  if (!resolution.ok) {
    const message = resolution.issues.map((issue) => `  ${issue.input}: ${issue.problem}`).join("\n")
    return fail(`invalid inputs\n${message}`, 2)
  }
  const path = databasePath(resolution.inputs.webStateDir)
  if (!existsSync(path)) fail(`no web database at ${path}; run migrate`)
  const destination = isAbsolute(given) ? given : resolve(given)
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
  dumpDatabase(path, destination)
  process.stdout.write(`wrote ${destination}\n`)
}

const commandServe = async (revision: string) => {
  const config: WebConfig = loadWebConfig(processSources())
  const migrations = discoverMigrations(config.inputs.webMigrationsDir)
  const path = databasePath(config.inputs.webStateDir)
  if (!existsSync(path)) fail(`no web database at ${path}; run ashe-agent-web migrate`)
  const db = openDatabase(path)
  const status = readMigrationStatus(db, migrations)
  if (status.pending.length > 0) {
    db.close()
    fail(`${status.pending.length} web migration(s) pending; run ashe-agent-web migrate`)
  }
  const store = new WebStore(db)
  const telemetry = startTelemetry({
    traces: config.inputs.tracesExporter,
    metrics: config.inputs.metricsExporter,
    logs: config.inputs.logsExporter,
    endpoint: config.inputs.otlpEndpoint,
    protocol: config.inputs.otlpProtocol,
    headers: config.otlpHeaders,
    serviceVersion: revision,
    deploymentEnvironment: config.inputs.deploymentEnvironment,
    serviceName: "ashe-agent-web",
  })

  const artifactCompiler = new BoundedArtifactCompiler(
    {
      prlimitPath: config.inputs.conversionPrlimitPath,
      dataBytes: config.inputs.conversionDataLimitBytes,
      stackBytes: config.inputs.conversionStackLimitBytes,
      cpuSeconds: config.inputs.conversionCpuSeconds,
      wallMs: config.inputs.artifactBundleWallMs,
      activeWorkers: config.inputs.conversionActiveWorkers,
      queuedJobs: config.inputs.conversionQueuedJobs,
      maxSourceBytes: config.inputs.artifactMaxSourceBytes,
      maxBundleBytes: config.inputs.artifactMaxBundleBytes,
    },
    {
      executable: process.execPath,
      args: Bun.isStandaloneExecutable ? ["artifact-bundle-worker"] : [Bun.main, "artifact-bundle-worker"],
    },
  )

  let server: WebServer | null = null
  let observer: WebObserver | null = null
  const artifactStore = new WebArtifactStore(db)
  const artifacts = new WebArtifactService({
    store: artifactStore,
    compiler: artifactCompiler,
    harnessUrl: config.inputs.webHarnessUrl,
    observerToken: config.observerToken,
    maxStateBytes: config.inputs.artifactMaxStateBytes,
    now: Date.now,
    broadcast: (message) => server?.broadcastMessage(message),
    notifySession: async (params) => {
      if (observer === null) throw new Error("observer is not initialized")
      return await observer.notifySession(params)
    },
    dispatchClientCommand: async (input) => {
      if (server === null) {
        return { ok: false, code: "not_mounted", message: "web server is not running" }
      }
      return await server.dispatchArtifactCommand(input)
    },
  })

  observer = new WebObserver({
    harnessUrl: config.inputs.webHarnessUrl,
    token: config.observerToken,
    store,
    now: Date.now,
    onChange: (changed: ReadonlyArray<WebSessionState>) => server?.broadcast(changed),
    toolHandler: createArtifactToolHandler(artifacts),
    onSessionRewound: async (sessionId) => {
      await artifacts.reconcileRewoundWindow(sessionId)
    },
  })
  server = new WebServer({
    hostname: config.inputs.webListenHost,
    port: config.inputs.webListenPort,
    harnessUrl: config.inputs.webHarnessUrl,
    origins: config.inputs.webOrigins,
    assetsDir: config.inputs.webAssetsDir,
    store,
    migrations,
    revision,
    now: Date.now,
    artifacts,
  })
  observer.start()
  const filing = setInterval(() => {
    server?.broadcast(store.fileInactive(Date.now(), config.inputs.webInactivityDays))
  }, 60_000)
  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    process.stdout.write(`ashe-agent-web: ${signal}; stopping\n`)
    clearInterval(filing)
    artifactCompiler.stop()
    observer?.stop()
    server?.stop()
    await telemetry.shutdown()
    store.close()
    process.exit(0)
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.stdout.write(`ashe-agent-web listening on http://${config.inputs.webListenHost}:${server.server.port}\n`)
  await new Promise(() => {})
}

export const runWebCli = async (revision: string, command: string | undefined, rest: ReadonlyArray<string>) => {
  try {
    if (command === "serve" && rest.length === 0) await commandServe(revision)
    else if (command === "migrate" && rest.length === 0) commandMigrate(false)
    else if (command === "migrate" && rest.length === 1 && rest[0] === "status") commandMigrate(true)
    else if (command === "db" && rest.length === 2 && rest[0] === "dump") commandDump(rest[1]!)
    else usageError(command === undefined ? "a command is required" : `unknown command ${command}`)
  } catch (error) {
    if (error instanceof WebInputError) fail(error.message, 2)
    if (error instanceof MigrationError) fail(error.message, 1)
    fail(error instanceof Error ? error.message : String(error), 1)
  }
}
