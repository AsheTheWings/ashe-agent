import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Subprocess } from "bun"
import { removeTree } from "../../src/sessions/files.ts"

import { FakeGithub } from "./github.ts"

const main = join(import.meta.dir, "../../src/main.ts")

/** Bounded wait for a condition, polling every 10 ms. */
export const waitFor = async <A>(what: string, check: () => A | undefined | Promise<A | undefined>, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(10)
  }
}

/**
 * A run-owned state directory, inputs, and the `ashe-agent` CLI run
 * against them, from inside the run's directory: from source by default,
 * or the given command, such as a built binary. Its one provider `test`
 * serves the model `test/model` at `modelBaseUrl`, with a synthetic key.
 */
export class CliRun {
  readonly github = new FakeGithub()
  readonly dir = mkdtempSync(join(tmpdir(), "ashe-agent-cli-"))
  readonly stateDir = join(this.dir, "state")
  readonly env: Record<string, string>
  private readonly servers: Array<Subprocess> = []

  constructor(
    extraEnv: Record<string, string> = {},
    private readonly command: ReadonlyArray<string> = [process.execPath, main],
    modelBaseUrl = "http://127.0.0.1:9/v1",
  ) {
    mkdirSync(this.stateDir)
    const keyFile = join(this.dir, "provider-api-key")
    writeFileSync(keyFile, "sk-synthetic-test-key")
    chmodSync(keyFile, 0o600)
    const githubKey = join(this.dir, "github-key")
    writeFileSync(githubKey, "synthetic-github-secret", { mode: 0o600 })
    this.env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: this.dir,
      ASHE_AGENT_PROFILE: "development",
      ASHE_AGENT_STATE_DIR: this.stateDir,
      ASHE_AGENT_CONFIG_FILE: join(this.dir, "config.json"),
      ASHE_AGENT_PROVIDERS: JSON.stringify({
        test: { baseURL: modelBaseUrl, apiKeyFile: keyFile, models: { model: { limit: { context: 400_000 }, capabilities: { input: ["text"] } } } },
      }),
      ASHE_AGENT_DEFAULT_MODEL: "test/model",
      ASHE_AGENT_LISTEN_PORT: "0",
      ASHE_AGENT_GITHUB_CLIENT_ID: "test-client",
      ASHE_AGENT_GITHUB_CLIENT_SECRET_FILE: githubKey,
      ASHE_AGENT_GITHUB_CALLBACK_URL: "http://127.0.0.1/callback",
      ASHE_AGENT_GITHUB_OWNER_ID: "42",
      ASHE_AGENT_GITHUB_URL: this.github.base,
      ASHE_AGENT_GITHUB_API_URL: this.github.base,
      ASHE_AGENT_ORIGINS: JSON.stringify(["http://127.0.0.1:5173"]),
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
      ...extraEnv,
    }
  }

  get databasePath() {
    return join(this.stateDir, "database", "ashe-agent.db")
  }

  /** Process identifiers of the `serve` commands this run started. */
  get serverPids(): ReadonlyArray<number> {
    return this.servers.map((server) => server.pid)
  }

  async run(args: ReadonlyArray<string>, options: { stdin?: string; env?: Record<string, string> } = {}) {
    const child = Bun.spawn([...this.command, ...args], {
      env: { ...this.env, ...options.env },
      cwd: this.dir,
      stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, stdout, stderr }
  }

  /** Migrates and returns this run. */
  async prepare() {
    const migrated = await this.run(["migrate"])
    if (migrated.code !== 0) throw new Error(`migrate failed: ${migrated.stderr}`)
    return this
  }

  /** Starts `serve` and returns the WebSocket URL it prints. */
  async serve(): Promise<string> {
    const child = Bun.spawn([...this.command, "serve"], { env: this.env, cwd: this.dir, stdout: "pipe", stderr: "inherit" })
    this.servers.push(child)
    const reader = child.stdout.getReader()
    let output = ""
    return await waitFor("serve to print its URL", async () => {
      const { value, done } = await reader.read()
      if (done) throw new Error(`serve exited with ${await child.exited}`)
      output += new TextDecoder().decode(value)
      const line = output.split("\n")[0]
      return output.includes("\n") ? line : undefined
    })
  }

  /** Stops every `serve` this run started, as SIGTERM does, and waits for each to exit. */
  async stopServers() {
    for (const server of this.servers) {
      server.kill()
      await server.exited
    }
  }

  async cleanup() {
    await this.stopServers()
    this.github.stop()
    removeTree(this.dir)
  }
}

/** A protocol client over a real WebSocket that queues every message and records the close. */
export class Client {
  private readonly messages: Array<any> = []
  closed: { code: number } | null = null
  /** Receives every notification; a client without it queues them with responses. */
  onNotification: ((message: any) => void) | null = null
  /** Receives only this connection's directed execute commands. */
  onActionExecute: ((params: any) => void) | null = null
  /** Receives only this connection's directed cancellation commands. */
  onActionCancel: ((params: any) => void) | null = null
  /** Receives directed client tool invocations dispatched to this connection. */
  onClientToolInvoke: ((params: any) => void) | null = null
  /** Receives directed client tool cancellations dispatched to this connection. */
  onClientToolCancel: ((params: any) => void) | null = null
  private nextId = 1

  private constructor(private readonly socket: WebSocket) {
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id !== undefined) return void this.messages.push(message)
      if (message.method === "session.event") this.onNotification?.(message)
      else if (message.method === "action.execute") this.onActionExecute?.(message.params)
      else if (message.method === "action.cancel") this.onActionCancel?.(message.params)
      else if (message.method === "client.tool.invoke") this.onClientToolInvoke?.(message.params)
      else if (message.method === "client.tool.cancel") this.onClientToolCancel?.(message.params)
    }
    socket.onclose = (event) => {
      this.closed = { code: event.code }
    }
  }

  /** Connects, or rejects when the upgrade is refused. */
  static async connect(url: string, origin?: string): Promise<Client> {
    const socket = new WebSocket(url, origin === undefined ? undefined : { headers: { Origin: origin } } as any)
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error("the WebSocket connection was refused"))
    })
    return new Client(socket)
  }

  send(message: unknown) {
    this.socket.send(typeof message === "string" ? message : JSON.stringify(message))
  }

  /** Sends a request and waits for its response. */
  async request(method: string, params?: unknown): Promise<any> {
    const id = this.nextId++
    this.send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })
    return await waitFor(`the response to ${method}`, () => {
      const index = this.messages.findIndex((message) => message.id === id)
      if (index === -1) return undefined
      return this.messages.splice(index, 1)[0]
    })
  }

  async waitClosed(timeoutMs = 10_000) {
    return await waitFor("the connection to close", () => this.closed ?? undefined, timeoutMs)
  }

  close() {
    this.socket.close()
  }
}

/** The current mutation scope for a history boundary, or the session's latest settled one. */
export const inspectHistory = async (client: Client, sessionId: string, runId?: string) => {
  const response = await client.request("session.history.inspect", { sessionId, ...(runId === undefined ? {} : { runId }) })
  if (response.error !== undefined) throw new Error(response.error.message)
  return response.result
}

/** Rewinds through the harness-issued scope with a fresh owner operation identity. */
export const rewindSession = async (
  client: Client,
  params: { readonly sessionId: string; readonly runId: string | undefined; readonly text?: string; readonly selection?: unknown },
) => {
  const inspected = await inspectHistory(client, params.sessionId, params.runId)
  return client.request("session.rewind", {
    ...params,
    historyScope: inspected.scope.token,
    operationId: crypto.randomUUID(),
  })
}

/** Forks through the harness-issued scope with a fresh owner operation identity. */
export const forkSession = async (
  client: Client,
  params: { readonly sessionId: string; readonly runId?: string | undefined },
) => {
  const inspected = await inspectHistory(client, params.sessionId, params.runId)
  return client.request("session.fork", {
    ...params,
    historyScope: inspected.scope.token,
    operationId: crypto.randomUUID(),
  })
}

/** Stops the observed turn, if one is running. */
export const cancelSession = async (client: Client, sessionId: string) => {
  const inspected = await inspectHistory(client, sessionId)
  if (inspected.scope.activeTurnId === null) {
    return { error: { code: -32005, message: "no turn is running" } }
  }
  return client.request("session.cancel", { sessionId, expectedTurnId: inspected.scope.activeTurnId })
}
