import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tokenHash } from "../src/auth/tokens.ts"
import { CliRun, Client } from "./support/cli.ts"

/** Runs `body` against a run-owned state directory, migrated unless `fresh`, and cleans up. */
const withRun = async (
  body: (run: CliRun, url: string) => Promise<void>,
  options: { fresh?: boolean; serve?: boolean; env?: Record<string, string> } = {},
) => {
  const run = new CliRun(options.env)
  try {
    if (!options.fresh) await run.prepare()
    const url = options.serve === false ? "" : await run.serve()
    await body(run, url)
  } finally {
    await run.cleanup()
  }
}

const authenticateWith = async (url: string, token: string, protocolVersion = 3) => {
  const client = await Client.connect(url)
  return { client, response: await client.request("auth.authenticate", { token, protocolVersion }) }
}

const createAndAuth = async (run: CliRun, url: string, name = "primary") => {
  const token = (await run.run(["token", "create", name])).stdout.trim()
  return { token, ...(await authenticateWith(url, token)) }
}

/** An authenticated connection answers a later request instead of closing as unauthenticated. */
const expectAuthenticated = async (client: Client) => {
  const response = await client.request("models.list")
  expect(response.error?.code).not.toBe(-32001)
  expect(client.closed).toBeNull()
}

describe("entry point and database", () => {
  test("a command exits naming each invalid or missing input before any work", async () => {
    await withRun(
      async (run) => {
        const result = await run.run(["serve"], { env: { ASHE_AGENT_LISTEN_PORT: "http", ASHE_AGENT_DEFAULT_MODEL: "test/other" } })
        expect(result.code).toBe(2)
        expect(result.stderr).toContain("ASHE_AGENT_LISTEN_PORT")
        expect(result.stderr).toContain("ASHE_AGENT_DEFAULT_MODEL")
        expect(result.stdout).toBe("")
      },
      { fresh: true, serve: false },
    )
  })

  test("check validates serve's inputs without a database and prints the URL serve would listen on", async () => {
    await withRun(
      async (run) => {
        const checked = await run.run(["check"], { env: { ASHE_AGENT_LISTEN_PORT: "7999" } })
        expect(checked).toEqual({ code: 0, stdout: "ws://127.0.0.1:7999/v1/ws\n", stderr: "" })
        expect(readdirSync(run.stateDir)).toEqual([])
        const invalid = await run.run(["check"], { env: { ASHE_AGENT_DEFAULT_MODEL: "test/other" } })
        expect(invalid.code).toBe(2)
        expect(invalid.stderr).toContain("ASHE_AGENT_DEFAULT_MODEL")
        const providers = JSON.parse(run.env.ASHE_AGENT_PROVIDERS!)
        providers.test.apiKeyFile = join(run.dir, "absent-key")
        const keyless = await run.run(["check"], { env: { ASHE_AGENT_PROVIDERS: JSON.stringify(providers) } })
        expect(keyless.code).toBe(2)
        expect(keyless.stdout).toBe("")
        const headersFile = join(run.dir, "otlp-headers")
        writeFileSync(headersFile, "api-key=secret-value\nnot a header line\n", { mode: 0o600 })
        for (const command of ["check", "serve"]) {
          const malformed = await run.run([command], { env: { ASHE_AGENT_OTLP_HEADERS_FILE: headersFile } })
          expect(malformed.code).toBe(2)
          expect(malformed.stderr).toContain("ASHE_AGENT_OTLP_HEADERS_FILE: line 2 is not name=value")
          expect(malformed.stderr).not.toContain("secret-value")
        }
      },
      { fresh: true, serve: false },
    )
  })

  test("migrate creates an absent state directory", async () => {
    await withRun(
      async (run) => {
        const stateDir = join(run.dir, "absent", "ashe-agent")
        const result = await run.run(["migrate"], { env: { ASHE_AGENT_STATE_DIR: stateDir } })
        expect(result.code).toBe(0)
        expect(existsSync(join(stateDir, "database", "ashe-agent.db"))).toBe(true)
        const beside = readdirSync(join(stateDir, "database")).filter((name) => name !== "ashe-agent.db")
        expect(beside.every((name) => name === "ashe-agent.db-wal" || name === "ashe-agent.db-shm")).toBe(true)
        expect(readdirSync(stateDir)).toEqual(["database"])
      },
      { fresh: true, serve: false },
    )
  })

  test("serve exits nonzero when it cannot listen", async () => {
    const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
    try {
      await withRun(
        async (run) => {
          const result = await run.run(["serve"], { env: { ASHE_AGENT_LISTEN_PORT: String(occupied.port) } })
          expect(result.code).toBe(1)
          expect(result.stderr).toContain("serve stopped")
        },
        { serve: false },
      )
    } finally {
      occupied.stop(true)
    }
  })

  test("db dump writes a copy that opens, and migrate status lists applied migrations", async () => {
    await withRun(
      async (run) => {
        const status = await run.run(["migrate", "status"])
        expect(status.stdout).toContain("applied  0002_credentials.sql")
        const destination = join(run.dir, "dump.db")
        expect((await run.run(["db", "dump", destination])).code).toBe(0)
        const copy = new Database(destination, { readonly: true })
        expect(copy.query("SELECT count(*) AS n FROM api_tokens").get()).toEqual({ n: 0 })
        copy.close()
      },
      { serve: false },
    )
  })
})

describe("migration gate", () => {
  test("serve refuses a pending migration, and status reports it without writing", async () => {
    await withRun(
      async (run) => {
        mkdirSync(dirname(run.databasePath), { recursive: true })
        const db = new Database(run.databasePath, { create: true })
        db.run("PRAGMA journal_mode = WAL")
        db.close()
        const before = readFileSync(run.databasePath)
        const status = await run.run(["migrate", "status"])
        expect(status.code).toBe(0)
        expect(status.stdout).toContain("pending  0001_checkpoints.sql")
        expect(readFileSync(run.databasePath).equals(before)).toBe(true)
        const serve = await run.run(["serve"])
        expect(serve.code).toBe(1)
        expect(serve.stderr).toContain("pending")
      },
      { fresh: true, serve: false },
    )
  })

  test("serve refuses a drifted ledger, and status reports it without writing", async () => {
    await withRun(
      async (run) => {
        const db = new Database(run.databasePath)
        db.run("UPDATE schema_migrations SET sha256 = ? WHERE position = 1", ["0".repeat(64)])
        db.run("PRAGMA wal_checkpoint(TRUNCATE)")
        db.close()
        const before = readFileSync(run.databasePath)
        const status = await run.run(["migrate", "status"])
        expect(status.code).toBe(1)
        expect(status.stderr).toContain("checksum")
        expect(readFileSync(run.databasePath).equals(before)).toBe(true)
        const serve = await run.run(["serve"])
        expect(serve.code).toBe(1)
        expect(serve.stderr).toContain("checksum")
      },
      { serve: false },
    )
  })
})

describe("authentication over a real WebSocket", () => {
  test("serve prints its WebSocket URL", async () => {
    await withRun(async (_run, url) => expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/v1\/ws$/))
  })

  test("an API token authenticates and returns protocol v3 handshake capabilities and harnessId", async () => {
    await withRun(async (run, url) => {
      const token = (await run.run(["token", "create", "auth-test"])).stdout.trim()
      const api = await authenticateWith(url, token)
      expect(api.response.error).toBeUndefined()
      expect(api.response.result).toEqual({
        principal: { kind: "token", tokenId: expect.any(String), name: "auth-test" },
        protocolVersion: 3,
        supportedVersions: [3],
        harnessId: expect.any(String),
        serverRevision: expect.any(String),
        capabilities: {
          clientPrimitives: true,
          agentDbs: true,
          sharedMemory: true,
          stagePath: true,
          fsComplete: true,
        },
      })
      await expectAuthenticated(api.client)
      api.client.close()
    })
  })

  test("missing, malformed, and revoked tokens are refused and close the connection", async () => {
    await withRun(async (run, url) => {
      const missing = await Client.connect(url)
      expect((await missing.request("auth.authenticate", { protocolVersion: 3 })).error.code).toBe(-32602)
      await missing.waitClosed()

      const malformed = await authenticateWith(url, "not-a-token")
      expect(malformed.response.error.code).toBe(-32002)
      expect((await malformed.client.waitClosed()).code).toBe(1008)

      const token = (await run.run(["token", "create", "to-revoke"])).stdout.trim()
      expect((await run.run(["token", "revoke", "to-revoke"])).code).toBe(0)
      const revoked = await authenticateWith(url, token)
      expect(revoked.response.error.code).toBe(-32002)
      await revoked.client.waitClosed()
    })
  }, 15_000)

  test("a first message that does not authenticate closes the connection", async () => {
    await withRun(async (_run, url) => {
      const client = await Client.connect(url)
      expect((await client.request("models.list")).error.code).toBe(-32001)
      expect((await client.waitClosed()).code).toBe(1008)
    })
  })

  test("a connection silent for 10 seconds is closed", async () => {
    await withRun(async (_run, url) => {
      const client = await Client.connect(url)
      const started = Date.now()
      expect((await client.waitClosed(15_000)).code).toBe(1008)
      expect(Date.now() - started).toBeGreaterThanOrEqual(9_000)
    })
  }, 25_000)

  test("any Origin header is refused on WebSocket upgrade and HTTP endpoints", async () => {
    await withRun(async (run, url) => {
      await expect(Client.connect(url, "https://elsewhere.example")).rejects.toThrow()
      await expect(Client.connect(url, "http://127.0.0.1:5173")).rejects.toThrow()
      const token = (await run.run(["token", "create", "origin-check"])).stdout.trim()
      const httpBase = url.replace(/^ws:/, "http:").replace(/\/v1\/ws$/, "")
      const withOrigin = await fetch(`${httpBase}/v1/auth/identity`, {
        headers: { Authorization: `Bearer ${token}`, Origin: "http://127.0.0.1:5173" },
      })
      expect(withOrigin.status).toBe(403)
      const withoutOrigin = await fetch(`${httpBase}/v1/auth/identity`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(withoutOrigin.status).toBe(200)
    })
  })

  test("protocol v3 authenticates and v1, v2, or unknown versions are refused naming [3]", async () => {
    await withRun(async (run, url) => {
      const token = (await run.run(["token", "create", "versions"])).stdout.trim()
      const ok = await authenticateWith(url, token, 3)
      expect(ok.response.result.principal.kind).toBe("token")
      ok.client.close()
      for (const version of [1, 2, 99]) {
        const unsupported = await authenticateWith(url, token, version)
        expect(unsupported.response.error.code).toBe(-32000)
        expect(unsupported.response.error.data.supportedVersions).toEqual([3])
        expect(unsupported.response.result).toBeUndefined()
        expect((await unsupported.client.waitClosed()).code).toBe(1008)
      }
    })
  })
})

describe("API token lifecycle", () => {
  test("a token is printed once, stored as its hash, listed, revoked, and its name reused", async () => {
    await withRun(async (run, url) => {
      const created = await run.run(["token", "create", "laptop"])
      expect(created.code).toBe(0)
      const token = created.stdout.trim()
      expect(created.stdout).toBe(`${token}\n`)

      const db = new Database(run.databasePath, { readonly: true })
      const stored = db.query<Record<string, unknown>, []>("SELECT * FROM api_tokens").all()
      db.close()
      expect(stored).toHaveLength(1)
      expect(stored[0]!.token_hash).toBe(tokenHash(token))
      expect(JSON.stringify(stored)).not.toContain(token)

      expect((await run.run(["token", "list"])).stdout).toMatch(/^laptop\tcreated \S+\tlast used never\n$/)
      expect((await run.run(["token", "create", ""])).code).toBe(1)
      expect((await run.run(["token", "create", "laptop"])).code).toBe(1)

      const connection = await authenticateWith(url, token)
      const firstId = connection.response.result.principal.tokenId
      expect((await run.run(["token", "list"])).stdout).not.toContain("last used never")
      expect((await run.run(["token", "revoke", "laptop"])).code).toBe(0)
      expect((await connection.client.waitClosed()).code).toBe(1008)
      expect((await authenticateWith(url, token)).response.error.code).toBe(-32002)
      expect((await run.run(["token", "list"])).stdout).not.toContain("laptop")

      const again = (await run.run(["token", "create", "laptop"])).stdout.trim()
      const second = await authenticateWith(url, again)
      expect(second.response.result.principal.tokenId).not.toBe(firstId)
      expect((await authenticateWith(url, token)).response.error.code).toBe(-32002)
      expect((await run.run(["token", "list"])).stdout).toContain("laptop")
    })
  }, 20_000)
})

describe("titles over a real WebSocket", () => {
  test("an authenticated client lists the configured titles with their title file states and the default title", async () => {
    await withRun(
      async (run, url) => {
        const dir = join(run.dir, ".config", "ashe-agent", "titles")
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "helper.md"), "---\ndescription: Helps\n---\nBody")
        writeFileSync(join(dir, "broken.md"), "---\nmode: sometimes\n---\n")
        const { client } = await createAndAuth(run, url, "titles-test")
        expect((await client.request("titles.list")).result).toEqual({
          titles: [
            {
              key: "untitled",
              title: "Untitled",
              description: null,
              preferredSettings: null,
              titleFile: { state: "absent" },
              builtin: true,
              providerId: null,
              toolsets: [],
            },
            {
              key: "helper",
              title: "Helper",
              description: "Helps",
              preferredSettings: { model: { id: "test/model" } },
              titleFile: { state: "present" },
              builtin: true,
              providerId: null,
              toolsets: [],
            },
            {
              key: "broken",
              title: "Broken",
              description: null,
              preferredSettings: null,
              titleFile: { state: "refused", reason: 'its frontmatter holds "mode", not only description' },
              builtin: true,
              providerId: null,
              toolsets: [],
            },
          ],
          defaultTitle: "helper",
        })
        const created = await client.request("session.create", {})
        expect(created.result.session).toMatchObject({
          agent: { title: "helper", model: { id: "test/model" } },
        })
        const untitled = await client.request("session.create", {
          selection: { title: "untitled" },
        })
        expect(untitled.result.session).toMatchObject({
          agent: { title: "untitled", model: { id: "test/model" } },
          selection: {
            title: "untitled",
            model: { id: "test/model", temperature: null, reasoningEffort: null },
            maxCheckpointWindowSize: null,
          },
        })
        const titleView = await client.request("session.title.get", { sessionId: created.result.session.id })
        expect(titleView.result).toMatchObject({
          title: "helper",
          displayTitle: "Helper",
          description: "Helps",
          preferredSettings: { model: { id: "test/model" } },
          instructions: { source: "title", text: "Body" },
          grants: [],
          hasGrants: false,
        })
        client.close()
      },
      {
        env: {
          ASHE_AGENT_TITLES: JSON.stringify({
            helper: { preferredSettings: { model: { id: "test/model" } } },
            broken: {},
          }),
          ASHE_AGENT_DEFAULT_TITLE: "helper",
        },
      },
    )
  })
})
