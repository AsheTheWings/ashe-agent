import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

const removeTree = (path: string) => {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  if (!stat.isDirectory()) {
    unlinkSync(path)
    return
  }
  chmodSync(path, 0o700)
  for (const entry of readdirSync(path)) removeTree(join(path, entry))
  rmdirSync(path)
}

const harnessMain = join(import.meta.dir, "../../harness/src/main.ts")
const cliMain = join(import.meta.dir, "../src/main.ts")

const sse = (events: ReadonlyArray<Record<string, unknown>>) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

const completed = (id: string) => ({
  id,
  object: "response",
  status: "completed",
  model: "model",
  output: [],
  usage: { input_tokens: 120, output_tokens: 12, total_tokens: 132 },
})

const callReply = (id: string, name: string, args: string) => [
  { type: "response.created", response: { ...completed(id), status: "in_progress" } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: "" },
  },
  { type: "response.function_call_arguments.delta", item_id: `fc_${id}`, output_index: 0, delta: args },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: args, status: "completed" },
  },
  { type: "response.completed", response: completed(id) },
]

const textReply = (id: string, text: string) => [
  { type: "response.created", response: { ...completed(id), status: "in_progress" } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: `msg_${id}`, role: "assistant", status: "in_progress", content: [] },
  },
  { type: "response.output_text.delta", item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: text },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] },
  },
  { type: "response.completed", response: completed(id) },
]

const runCmd = async (
  command: ReadonlyArray<string>,
  env: Record<string, string>,
  cwd: string,
  stdin?: string,
) => {
  const child = Bun.spawn([...command], {
    env,
    cwd,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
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

const waitFor = async <T>(what: string, check: () => T | undefined | Promise<T | undefined>, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(15)
  }
}

const readFirstLine = async (stream: ReadableStream<Uint8Array>, timeoutMs = 15_000): Promise<string> => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  const deadline = Date.now() + timeoutMs
  try {
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error("timed out reading first line from server")
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ])
      if (next.done) throw new Error("server closed stdout before printing URL")
      buf += decoder.decode(next.value, { stream: true })
      const nl = buf.indexOf("\n")
      if (nl !== -1) return buf.slice(0, nl).trim()
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
}

describe("aa CLI integration", () => {
  const dir = mkdtempSync(join(tmpdir(), "ashe-cli-integration-"))
  const serverHome = join(dir, "server-home")
  const clientHome = join(dir, "client-home")
  const keyFile = join(dir, "provider-key")
  const devPasswordFile = join(dir, "dev-password")
  const tokenFile = join(dir, "api-token")
  const newlineTokenFile = join(dir, "newline-token")
  const emptyTokenFile = join(dir, "empty-token")
  const leakyTokenFile = join(dir, "leaky-token")
  const badTokenFile = join(dir, "bad-token")
  const sampleAttachment = join(dir, "note.txt")

  let replySeq = 0
  let failOnceForRetry = true
  let retryProgressPhase = 0
  let apiServer!: ReturnType<typeof Bun.serve>
  let harnessProc: ReturnType<typeof Bun.spawn> | null = null
  let wsUrl = ""
  let httpOrigin = ""

  const baseEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    TMPDIR: tmpdir(),
    LANG: "C.UTF-8",
    TZ: "UTC",
    OTEL_TRACES_EXPORTER: "none",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_LOGS_EXPORTER: "none",
    ...extra,
  })

  const aa = (args: ReadonlyArray<string>, extraEnv: Record<string, string> = {}, stdin?: string) =>
    runCmd([process.execPath, cliMain, ...args], baseEnv(extraEnv), dir, stdin)

  beforeAll(async () => {
    mkdirSync(serverHome, { recursive: true })
    mkdirSync(clientHome, { recursive: true })
    writeFileSync(keyFile, "sk-synthetic-cli-test-key", { mode: 0o600 })
    chmodSync(keyFile, 0o600)
    writeFileSync(devPasswordFile, "synthetic-dev-password-12345", { mode: 0o600 })
    chmodSync(devPasswordFile, 0o600)
    writeFileSync(badTokenFile, "invalid-token-value\n", { mode: 0o600 })
    chmodSync(badTokenFile, 0o600)
    writeFileSync(sampleAttachment, "attached payload from cli\n")

    apiServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>
        if (!Array.isArray(body.tools) || body.tools.length === 0) {
          return new Response(sse(textReply(`t${++replySeq}`, "Auto Title")), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        const input = (body.input ?? []) as ReadonlyArray<Record<string, unknown>>
        let lastUserIdx = -1
        for (let i = input.length - 1; i >= 0; i -= 1) {
          if (input[i]?.role === "user" && JSON.stringify(input[i]).includes("<user")) {
            lastUserIdx = i
            break
          }
        }
        const turnSlice = lastUserIdx === -1 ? input : input.slice(lastUserIdx)
        const latestUserText = lastUserIdx === -1 ? "" : JSON.stringify(input[lastUserIdx])
        const turnToolOutputs = turnSlice.filter((item) => item.type === "function_call_output")
        const hasTurnToolOutput = turnToolOutputs.length > 0

        if (latestUserText.includes("trigger-fail-once") && failOnceForRetry) {
          failOnceForRetry = false
          return new Response(JSON.stringify({ error: { message: "non-retryable mock failure" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          })
        }

        if (latestUserText.includes("trigger-always-fail")) {
          return new Response(JSON.stringify({ error: { message: "persistent mock failure" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          })
        }

        if (latestUserText.includes("trigger-retry-after-progress")) {
          retryProgressPhase += 1
          if (retryProgressPhase === 1) {
            return new Response(JSON.stringify({ error: { message: "first transient mock failure" } }), {
              status: 400,
              headers: { "content-type": "application/json" },
            })
          }
          if (retryProgressPhase === 2) {
            return new Response(
              sse(callReply(`r${++replySeq}`, "shell_command", JSON.stringify({ cmd: "echo progress-step" }))),
              { headers: { "content-type": "text/event-stream" } },
            )
          }
          if (retryProgressPhase === 3) {
            return new Response(JSON.stringify({ error: { message: "post-progress transient mock failure" } }), {
              status: 400,
              headers: { "content-type": "application/json" },
            })
          }
          return new Response(sse(textReply(`r${++replySeq}`, "recovered-after-progress")), {
            headers: { "content-type": "text/event-stream" },
          })
        }

        if (latestUserText.includes("trigger-slow-shell") && !hasTurnToolOutput) {
          return new Response(
            sse(callReply(`r${++replySeq}`, "shell_command", JSON.stringify({ cmd: "sleep 30" }))),
            { headers: { "content-type": "text/event-stream" } },
          )
        }

        if (latestUserText.includes("trigger-permission") && !hasTurnToolOutput) {
          return new Response(
            sse(callReply(`r${++replySeq}`, "shell_command", JSON.stringify({ cmd: "echo permitted-ok" }))),
            { headers: { "content-type": "text/event-stream" } },
          )
        }

        if (latestUserText.includes("trigger-question") && !hasTurnToolOutput) {
          return new Response(
            sse(
              callReply(
                `r${++replySeq}`,
                "context_ask_question",
                JSON.stringify({
                  questions: [
                    {
                      id: "q1",
                      header: "Mode",
                      question: "Choose mode",
                      options: [
                        { label: "Alpha", description: "first mode" },
                        { label: "Beta", description: "second mode" },
                      ],
                    },
                  ],
                }),
              ),
            ),
            { headers: { "content-type": "text/event-stream" } },
          )
        }

        if (hasTurnToolOutput) {
          const outputs = turnToolOutputs
            .map((item) => String(item.output ?? ""))
            .join(" | ")
          return new Response(sse(textReply(`r${++replySeq}`, `tool-done: ${outputs.slice(0, 120)}`)), {
            headers: { "content-type": "text/event-stream" },
          })
        }

        if (latestUserText.includes("rewound prompt")) {
          return new Response(sse(textReply(`r${++replySeq}`, "rewound-reply")), {
            headers: { "content-type": "text/event-stream" },
          })
        }

        return new Response(sse(textReply(`r${++replySeq}`, "hello from mock model")), {
          headers: { "content-type": "text/event-stream" },
        })
      },
    })

    const serverConfig = {
      listenHost: "127.0.0.1",
      listenPort: 0,
      providers: {
        test: {
          baseURL: `http://127.0.0.1:${apiServer.port}/v1`,
          apiKeyFile: keyFile,
          models: {
            model: { limit: { context: 400_000 }, capabilities: { input: ["text"] } },
          },
        },
      },
      defaultModel: "test/model",
      githubOwnerId: 1,
      devPasswordFile,
      origins: ["http://127.0.0.1:5173"],
      permission: { shell: "ask" },
    }
    writeFileSync(join(serverHome, "config.json"), JSON.stringify(serverConfig, null, 2))

    const serverEnv = baseEnv({
      ASHE_AGENT_HOME: serverHome,
      ASHE_AGENT_PROFILE: "development",
    })
    const migrated = await runCmd([process.execPath, harnessMain, "migrate"], serverEnv, dir)
    expect(migrated.code).toBe(0)

    const tokenRes = await runCmd([process.execPath, harnessMain, "token", "create", "cli-test"], serverEnv, dir)
    expect(tokenRes.code).toBe(0)
    const token = tokenRes.stdout.trim()
    writeFileSync(tokenFile, token, { mode: 0o600 })
    chmodSync(tokenFile, 0o600)
    writeFileSync(newlineTokenFile, `${token}\n`, { mode: 0o600 })
    chmodSync(newlineTokenFile, 0o600)
    writeFileSync(emptyTokenFile, "", { mode: 0o600 })
    chmodSync(emptyTokenFile, 0o600)
    writeFileSync(leakyTokenFile, token, { mode: 0o644 })
    chmodSync(leakyTokenFile, 0o644)

    harnessProc = Bun.spawn([process.execPath, harnessMain, "serve"], {
      env: serverEnv,
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    wsUrl = await readFirstLine(harnessProc.stdout as ReadableStream<Uint8Array>)
    httpOrigin = "http://127.0.0.1:5173"
  }, 30_000)

  afterAll(async () => {
    if (harnessProc !== null) {
      try {
        harnessProc.kill("SIGTERM")
      } catch {}
      await harnessProc.exited
    }
    apiServer?.stop(true)
    removeTree(dir)
  })

  test("enforces auth: accepts 0600 token, rejects 0644/invalid token, and supports dev login/logout", async () => {
    const check = await aa(["--home", clientHome, "--server", wsUrl, "--token-file", tokenFile, "--json", "check"])
    expect(check.code).toBe(0)
    const checkJson = JSON.parse(check.stdout)
    expect(checkJson).toMatchObject({
      home: clientHome,
      cliStateDir: join(clientHome, "cli"),
      serverUrl: wsUrl,
      hasTokenFile: true,
    })

    const leaky = await aa(["--home", clientHome, "--server", wsUrl, "--token-file", leakyTokenFile, "models"])
    expect(leaky.code).toBe(2)

    const empty = await aa(["--home", clientHome, "--server", wsUrl, "--token-file", emptyTokenFile, "models"])
    expect(empty.code).toBe(2)

    // Protected files are delivered byte-for-byte, so a trailing newline does not match the token.
    const withNewline = await aa(["--home", clientHome, "--server", wsUrl, "--token-file", newlineTokenFile, "models"])
    expect(withNewline.code).toBe(1)

    const bad = await aa(["--home", clientHome, "--server", wsUrl, "--token-file", badTokenFile, "models"])
    expect(bad.code).toBe(1)

    const bogusFlag = await aa(["--home", clientHome, "--server", wsUrl, "--token-file", tokenFile, "models", "--bogus"])
    expect(bogusFlag.code).toBe(64)

    const models = await aa(["--home", clientHome, "--server", wsUrl, "--token-file", tokenFile, "--json", "models"])
    expect(models.code).toBe(0)
    expect(JSON.parse(models.stdout).defaultModel).toBe("test/model")

    const login = await aa([
      "--home",
      clientHome,
      "--server",
      wsUrl,
      "--origin",
      httpOrigin,
      "--json",
      "login",
      "--password-file",
      devPasswordFile,
    ])
    expect(login.code).toBe(0)
    const authFile = join(clientHome, "cli", "auth.json")
    expect(existsSync(authFile)).toBe(true)
    expect(statSync(authFile).mode & 0o077).toBe(0)

    // Empty token file still fails closed with exit 2 instead of falling back to stored auth.json.
    const emptyOverStored = await aa(["--home", clientHome, "--server", wsUrl, "--token-file", emptyTokenFile, "models"])
    expect(emptyOverStored.code).toBe(2)

    const withStoredAuth = await aa(["--home", clientHome, "--server", wsUrl, "--json", "titles"])
    expect(withStoredAuth.code).toBe(0)

    const logout = await aa(["--home", clientHome, "--json", "logout"])
    expect(logout.code).toBe(0)
    expect(JSON.parse(logout.stdout).removed).toBe(true)
    expect(existsSync(authFile)).toBe(false)

    const afterLogout = await aa(["--home", clientHome, "--server", wsUrl, "models"])
    expect(afterLogout.code).toBe(1)
  }, 30_000)

  test("covers session CRUD, attachment upload, stateless permission & question actions, grants, history, fork, rewind, retry, and cancel", async () => {
    const common = ["--home", clientHome, "--server", wsUrl, "--token-file", tokenFile]

    const created = await aa([...common, "--json", "create", "--name", "CLI Parity"])
    expect(created.code).toBe(0)
    const sessionId = JSON.parse(created.stdout).session.id as string

    const listed = await aa([...common, "--json", "sessions"])
    expect(listed.code).toBe(0)
    expect(JSON.parse(listed.stdout).sessions.some((s: { id: string; title: string | null }) => s.id === sessionId && s.title === "CLI Parity")).toBe(true)

    const renamed = await aa([...common, "--json", "set-title", sessionId, "Renamed Session"])
    expect(renamed.code).toBe(0)
    expect(JSON.parse(renamed.stdout).session.title).toBe("Renamed Session")

    // Send with local file attachment + --wait.
    const sentWithAttach = await aa([
      ...common,
      "send",
      sessionId,
      "--attach",
      sampleAttachment,
      "--wait",
      "inspect attached note",
    ])
    expect(sentWithAttach.code).toBe(0)
    expect(sentWithAttach.stdout).toContain("hello from mock model")

    const entries = await aa([...common, "--json", "history", sessionId, "--entries"])
    expect(entries.code).toBe(0)
    expect(entries.stdout).toContain("note.txt")

    // Stateless permission decision across disconnected CLI invocations + grants management.
    const sendPerm = await aa([...common, "--json", "send", sessionId, "trigger-permission"])
    expect(sendPerm.code).toBe(0)
    const waitPerm = await aa([...common, "--json", "wait", sessionId, "--until", "action", "--timeout", "15"])
    expect(waitPerm.code).toBe(0)
    expect(JSON.parse(waitPerm.stdout).reason).toBe("action")

    const actionsPerm = await aa([...common, "--json", "actions", sessionId])
    expect(actionsPerm.code).toBe(0)
    const permAction = JSON.parse(actionsPerm.stdout).pendingActions[0]
    expect(permAction.name).toBe("permission.decide")

    const decided = await aa([...common, "--json", "decide", sessionId, permAction.actionId, "always"])
    expect(decided.code).toBe(0)

    const waitPermIdle = await aa([...common, "--json", "wait", sessionId, "--until", "idle", "--timeout", "15"])
    expect(waitPermIdle.code).toBe(0)

    const grants = await aa([...common, "--json", "grants", sessionId])
    expect(grants.code).toBe(0)
    const grantList = JSON.parse(grants.stdout).grants as ReadonlyArray<{ title: string; position: number }>
    expect(grantList.length).toBeGreaterThanOrEqual(1)
    const cleared = await aa([...common, "--json", "grants", sessionId, "clear", grantList[0]!.title])
    expect(cleared.code).toBe(0)
    expect(JSON.parse(cleared.stdout).cleared).toBeGreaterThanOrEqual(1)

    // Stateless question answer across disconnected CLI invocations.
    const sendQ = await aa([...common, "--json", "send", sessionId, "trigger-question"])
    expect(sendQ.code).toBe(0)
    const waitQ = await aa([...common, "--json", "wait", sessionId, "--until", "action", "--timeout", "15"])
    expect(waitQ.code).toBe(0)

    const actionsQ = await aa([...common, "--json", "actions", sessionId])
    expect(actionsQ.code).toBe(0)
    const qAction = JSON.parse(actionsQ.stdout).pendingActions[0]
    expect(qAction.name).toBe("questions.answer")

    const answered = await aa([
      ...common,
      "--json",
      "answer",
      sessionId,
      qAction.actionId,
      "--answer",
      "q1=Alpha",
      "--note",
      "q1=selected via aa",
    ])
    expect(answered.code).toBe(0)

    const waitQIdle = await aa([...common, "--json", "wait", sessionId, "--until", "idle", "--timeout", "15"])
    expect(waitQIdle.code).toBe(0)

    // Inspection commands: observe, history, timelines, windows, snapshot, usage, log, rpc.
    const obs = await aa([...common, "--json", "observe", sessionId])
    expect(obs.code).toBe(0)
    expect(JSON.parse(obs.stdout).pendingActions).toEqual([])

    const turnsRes = await aa([...common, "--json", "history", sessionId])
    expect(turnsRes.code).toBe(0)
    const turnsPage = JSON.parse(turnsRes.stdout) as { revision: string; items: ReadonlyArray<{ id: string }> }
    const turns = turnsPage.items
    expect(turns.length).toBeGreaterThanOrEqual(3)

    // Paginated history requires --revision alongside --cursor and returns subsequent pages cleanly.
    const cursorMissingRev = await aa([...common, "history", sessionId, "--cursor", turns[0]!.id])
    expect(cursorMissingRev.code).toBe(64)
    const firstTurnPage = await aa([...common, "--json", "history", sessionId, "--limit", "1"])
    expect(firstTurnPage.code).toBe(0)
    const firstParsed = JSON.parse(firstTurnPage.stdout) as { revision: string; nextCursor: string | null; items: Array<{ id: string }> }
    expect(firstParsed.items).toHaveLength(1)
    expect(firstParsed.nextCursor).not.toBeNull()
    const secondTurnPage = await aa([
      ...common,
      "--json",
      "history",
      sessionId,
      "--limit",
      "1",
      "--revision",
      firstParsed.revision,
      "--cursor",
      firstParsed.nextCursor!,
    ])
    expect(secondTurnPage.code).toBe(0)
    expect((JSON.parse(secondTurnPage.stdout) as { items: Array<{ id: string }> }).items[0]!.id).not.toBe(firstParsed.items[0]!.id)

    // Invalid --until values fail closed with exit 64.
    const badWait = await aa([...common, "wait", sessionId, "--until", "bogus"])
    expect(badWait.code).toBe(64)

    // Invalid grants invocations fail closed with exit 64 before needing server inputs.
    const emptyHome = join(dir, "grants-usage-home")
    mkdirSync(emptyHome, { recursive: true })
    for (const badArgs of [
      ["--home", emptyHome, "grants", sessionId, "bogus"],
      ["--home", emptyHome, "grants", sessionId, "list", "extra"],
      ["--home", emptyHome, "grants", sessionId, "revoke", "untitled", "0"],
      ["--home", emptyHome, "grants", sessionId, "revoke", "untitled", "abc"],
    ]) {
      const badGrants = await aa(badArgs)
      expect(badGrants.code).toBe(64)
    }

    const tl = await aa([...common, "--json", "timelines", sessionId])
    expect(tl.code).toBe(0)

    const wins = await aa([...common, "--json", "windows", sessionId])
    expect(wins.code).toBe(0)
    const latestSnapshotId = JSON.parse(wins.stdout).list.latestSnapshotId as string
    expect(typeof latestSnapshotId).toBe("string")

    const snap = await aa([...common, "snapshot", sessionId, latestSnapshotId])
    expect(snap.code).toBe(0)
    expect(JSON.parse(snap.stdout).snapshot.id).toBe(latestSnapshotId)

    const usage = await aa([...common, "--json", "usage", sessionId])
    expect(usage.code).toBe(0)
    expect((JSON.parse(usage.stdout) as Array<unknown>).length).toBeGreaterThan(0)

    const logEvents = await aa([...common, "--json", "log", sessionId, "--replay", "events"])
    expect(logEvents.code).toBe(0)
    expect(logEvents.stdout.trim().split("\n").length).toBeGreaterThan(5)

    const rpc = await aa([...common, "rpc", "session.observe", JSON.stringify({ sessionId })])
    expect(rpc.code).toBe(0)
    expect(JSON.parse(rpc.stdout).sessionId).toBe(sessionId)

    // Fork and rewind.
    const forked = await aa([...common, "--json", "fork", sessionId])
    expect(forked.code).toBe(0)
    const forkedId = JSON.parse(forked.stdout).session.id as string
    expect(forkedId).not.toBe(sessionId)

    const rewound = await aa([...common, "--json", "rewind", forkedId, "--turn", turns[0]!.id, "rewound prompt"])
    expect(rewound.code).toBe(0)
    const waitRewind = await aa([...common, "--json", "wait", forkedId, "--until", "idle", "--timeout", "15"])
    expect(waitRewind.code).toBe(0)
    const forkedLog = await aa([...common, "--json", "log", forkedId, "--replay", "compact"])
    expect(forkedLog.stdout).toContain("rewound-reply")

    // Retry after failed turn.
    const failedTurn = await aa([...common, "send", forkedId, "--wait", "trigger-fail-once"])
    expect(failedTurn.code).toBe(1)
    const retried = await aa([...common, "--json", "retry", forkedId])
    expect(retried.code).toBe(0)
    const waitRetry = await aa([...common, "--json", "wait", forkedId, "--until", "idle", "--timeout", "15"])
    expect(waitRetry.code).toBe(0)

    // Cancel an in-flight turn waiting on permission.
    const slowSend = await aa([...common, "--json", "send", forkedId, "trigger-slow-shell"])
    expect(slowSend.code).toBe(0)
    await aa([...common, "--json", "wait", forkedId, "--until", "action", "--timeout", "15"])
    const canceled = await aa([...common, "--json", "cancel", forkedId])
    expect(canceled.code).toBe(0)
    expect(JSON.parse(canceled.stdout).outcome).toBe("cancelled")
    const afterCancel = await aa([...common, "--json", "wait", forkedId, "--until", "idle", "--timeout", "15"])
    expect(afterCancel.code).toBe(0)
  }, 60_000)

  test("aa exec --local bootstraps ASHE_AGENT_HOME, runs to completion, writes --out artifacts, and revokes its ephemeral token", async () => {
    const localHome = join(dir, "local-exec-home")
    const outDir = join(dir, "local-exec-out")
    mkdirSync(localHome, { recursive: true })
    writeFileSync(
      join(localHome, "config.json"),
      JSON.stringify(
        {
          providers: {
            test: {
              baseURL: `http://127.0.0.1:${apiServer.port}/v1`,
              apiKeyFile: keyFile,
              models: { model: { limit: { context: 400_000 }, capabilities: { input: ["text"] } } },
            },
          },
          defaultModel: "test/model",
          permission: { shell: "ask" },
        },
        null,
        2,
      ),
    )

    const execOk = await aa([
      "--home",
      localHome,
      "exec",
      "--local",
      "--out",
      outDir,
      "--auto-approve",
      "once",
      "--on-question",
      "skip",
      "trigger-permission",
    ])
    expect(execOk.code).toBe(0)
    expect(execOk.stdout).toContain("permitted-ok")
    expect(existsSync(join(localHome, "state", "database", "ashe-agent.db"))).toBe(true)
    for (const file of ["events.jsonl", "observe.json", "timelines.json", "windows.json", "snapshots.json", "usage.json", "meta.json"]) {
      expect(existsSync(join(outDir, file))).toBe(true)
    }
    const meta = JSON.parse(readFileSync(join(outDir, "meta.json"), "utf8"))
    expect(meta.error).toBeNull()

    // --session continues the same persisted session across a second aa exec --local invocation.
    const outDir2 = join(dir, "local-exec-resume-out")
    const execResumed = await aa([
      "--home",
      localHome,
      "exec",
      "--local",
      "--session",
      meta.sessionId,
      "--out",
      outDir2,
      "--auto-approve",
      "once",
      "second local turn",
    ])
    expect(execResumed.code).toBe(0)
    const meta2 = JSON.parse(readFileSync(join(outDir2, "meta.json"), "utf8"))
    expect(meta2.sessionId).toBe(meta.sessionId)
    expect(meta2.error).toBeNull()
    const resumedEvents = readFileSync(join(outDir2, "events.jsonl"), "utf8")
    expect(resumedEvents).toContain("trigger-permission")
    expect(resumedEvents).toContain("second local turn")

    // Invalid flag combinations fail with usage code 64.
    const badMode = await aa(["--home", localHome, "exec", "--local", "--mode", "steer", "hello"])
    expect(badMode.code).toBe(64)
    const badName = await aa(["--home", localHome, "exec", "--local", "--session", meta.sessionId, "--name", "nope", "hello"])
    expect(badName.code).toBe(64)

    // Ephemeral API token must be revoked on exit.
    const tokens = await runCmd(
      [process.execPath, harnessMain, "token", "list"],
      baseEnv({ ASHE_AGENT_HOME: localHome, ASHE_AGENT_PROFILE: "development" }),
      dir,
    )
    expect(tokens.code).toBe(0)
    expect(tokens.stdout.trim()).toBe("")

    // Default --auto-approve policy in exec fails closed ("reject") when permission is asked.
    const execDefaultReject = await aa([
      "--home",
      localHome,
      "exec",
      "--local",
      "trigger-permission",
    ])
    expect(execDefaultReject.code).toBe(1)

    // --on-question fail cancels the turn, exits non-zero, and still revokes the ephemeral token.
    const execFail = await aa([
      "--home",
      localHome,
      "exec",
      "--local",
      "--on-question",
      "fail",
      "trigger-question",
    ])
    expect(execFail.code).toBe(1)

    await waitFor("ephemeral token cleanup after failed local exec", async () => {
      const checkTokens = await runCmd(
        [process.execPath, harnessMain, "token", "list"],
        baseEnv({ ASHE_AGENT_HOME: localHome, ASHE_AGENT_PROFILE: "development" }),
        dir,
      )
      return checkTokens.code === 0 && checkTokens.stdout.trim() === "" ? true : undefined
    })

    // SIGTERM during an active local exec cancels the turn, flushes --out artifacts, and revokes the token.
    const termOutDir = join(dir, "local-exec-sigterm-out")
    const termProc = Bun.spawn(
      [
        process.execPath,
        cliMain,
        "--home",
        localHome,
        "exec",
        "--local",
        "--out",
        termOutDir,
        "--auto-approve",
        "once",
        "trigger-slow-shell",
      ],
      {
        env: baseEnv(),
        cwd: dir,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const eventsPath = join(termOutDir, "events.jsonl")
    await waitFor("slow shell tool execution start", () =>
      existsSync(eventsPath) && readFileSync(eventsPath, "utf8").includes("TOOL_EXECUTION_STARTED") ? true : undefined,
    )
    termProc.kill("SIGTERM")
    const termCode = await termProc.exited
    expect(termCode).toBe(1)
    for (const file of ["events.jsonl", "observe.json", "timelines.json", "windows.json", "snapshots.json", "usage.json", "meta.json"]) {
      expect(existsSync(join(termOutDir, file))).toBe(true)
    }
    const termMeta = JSON.parse(readFileSync(join(termOutDir, "meta.json"), "utf8"))
    expect(termMeta.error).toBe("interrupted")
    await waitFor("ephemeral token cleanup after SIGTERM local exec", async () => {
      const checkTokens = await runCmd(
        [process.execPath, harnessMain, "token", "list"],
        baseEnv({ ASHE_AGENT_HOME: localHome, ASHE_AGENT_PROFILE: "development" }),
        dir,
      )
      return checkTokens.code === 0 && checkTokens.stdout.trim() === "" ? true : undefined
    })
  }, 60_000)

  test("aa exec resets consecutive retry backoff after committed model calls while enforcing consecutive caps", async () => {
    const common = ["--home", clientHome, "--server", wsUrl, "--token-file", tokenFile]

    // Two consecutive failures without a committed model call exhaust --max-retries 1.
    const failOut = join(dir, "retry-exhausted-out")
    const exhausted = await aa([
      ...common,
      "exec",
      "--max-retries",
      "1",
      "--out",
      failOut,
      "trigger-always-fail",
    ])
    expect(exhausted.code).toBe(1)
    const failMeta = JSON.parse(readFileSync(join(failOut, "meta.json"), "utf8"))
    expect(failMeta.retries).toBe(1)
    expect(failMeta.error).toContain("persistent mock failure")

    // Two transient failures separated by a committed model call both recover under --max-retries 1.
    retryProgressPhase = 0
    const progressOut = join(dir, "retry-progress-out")
    const recovered = await aa([
      ...common,
      "exec",
      "--max-retries",
      "1",
      "--auto-approve",
      "once",
      "--out",
      progressOut,
      "trigger-retry-after-progress",
    ])
    expect(recovered.code).toBe(0)
    expect(recovered.stdout).toContain("recovered-after-progress")
    const progressMeta = JSON.parse(readFileSync(join(progressOut, "meta.json"), "utf8"))
    expect(progressMeta.retries).toBe(2)
    expect(progressMeta.error).toBeNull()
  }, 60_000)
})
