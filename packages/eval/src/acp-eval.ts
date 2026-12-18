/**
 * Direct-stdio scripted multi-turn ACP evaluation runner and post-rollover
 * `aa fork` recall/conformance probe harness.
 */
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import {
  PROTOCOL_VERSION,
  createAcpClient,
  methods,
  ndJsonStream,
  type SessionUpdate,
  type Stream,
} from "@ashe-agent/acp"
import type { SessionTimelines } from "@ashe-agent/protocol"
import { readEventsJsonl } from "./trajectory.ts"
import { loadScorecardFromDir, type Scorecard, type VerifierSummary, type WindowsDocument } from "./scorecard.ts"

export interface AcpEvalTurn {
  readonly id: string
  readonly prompt: string
  readonly expectMinWindow?: number
  readonly clarificationReplies?: ReadonlyArray<string>
}

export interface AcpEvalForkProbe {
  readonly id: string
  readonly prompt: string
  readonly allowTools?: boolean
  readonly maxToolCalls?: number
  readonly mustInclude?: ReadonlyArray<string>
  readonly mustExclude?: ReadonlyArray<string>
  readonly mustMatch?: ReadonlyArray<string>
}

export interface AcpEvalScenario {
  readonly id: string
  readonly description?: string
  readonly cwd: string
  readonly turns: ReadonlyArray<AcpEvalTurn>
  readonly forkProbes?: ReadonlyArray<AcpEvalForkProbe>
  readonly verifyCommand?: string
  readonly checkArtifactTrail?: boolean
}

export interface AcpEvalTurnResult {
  readonly id: string
  readonly stopReason: string
  readonly reply: string
  readonly clarificationsAnswered: number
  readonly unresolvedClarification: boolean
  readonly toolCalls: ReadonlyArray<string>
  readonly windowAfterTurn: number | null
  readonly minWindowMet: boolean
  readonly elapsedSec: number
}

export interface AcpEvalVerifyResult {
  readonly command: string
  readonly exitCode: number
  readonly passed: boolean
  readonly stdout: string
  readonly stderr: string
}

export interface AcpEvalArtifactTrailResult {
  readonly modifiedFiles: ReadonlyArray<string>
  readonly missingFromTrail: ReadonlyArray<string>
  readonly passed: boolean
}

export interface AcpEvalProbeResult {
  readonly id: string
  readonly forkedSessionId: string | null
  readonly exitCode: number
  readonly reply: string
  readonly toolCalls: number
  readonly passed: boolean
  readonly failures: ReadonlyArray<string>
}

export interface AcpEvalReport {
  readonly scenarioId: string
  readonly sessionId: string
  readonly passed: boolean
  readonly turns: ReadonlyArray<AcpEvalTurnResult>
  readonly verify: AcpEvalVerifyResult | null
  readonly artifactTrail: AcpEvalArtifactTrailResult | null
  readonly probes: ReadonlyArray<AcpEvalProbeResult>
  readonly scorecard: Scorecard | null
}

export interface AcpEvalConnection {
  readonly stream: Stream
  readonly close: () => Promise<number>
}

export interface RunAcpEvalOptions {
  readonly scenario: AcpEvalScenario
  readonly outDir: string
  readonly homeDir?: string
  readonly aaBin?: string
  readonly harnessBin?: string
  readonly model?: string
  readonly effort?: string
  readonly temperature?: number
  readonly maxWindow?: number
  readonly timeoutSec?: number
  readonly maxRetries?: number
  readonly probeTimeoutSec?: number
  readonly env?: Readonly<Record<string, string>>
  readonly connectAcp?: () => Promise<AcpEvalConnection>
  readonly runForkProbe?: (args: {
    readonly sessionId: string
    readonly probe: AcpEvalForkProbe
  }) => Promise<{
    readonly forkedSessionId: string
    readonly reply: string
    readonly exitCode: number
    readonly toolCalls?: number
  }>
  readonly runVerifyCommand?: (
    command: string,
    cwd: string,
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>
  readonly collectModifiedFiles?: (cwd: string) => Promise<ReadonlyArray<string>>
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)

const assertNonEmptyString = (val: unknown, label: string): string => {
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
  return val
}

const optionalStringArray = (val: unknown, label: string): ReadonlyArray<string> | undefined => {
  if (val === undefined) return undefined
  if (!Array.isArray(val) || !val.every((x) => typeof x === "string" && x.length > 0)) {
    throw new Error(`${label} must be an array of non-empty strings`)
  }
  return val
}

/** Parses and validates a scripted ACP evaluation scenario definition. */
export const parseAcpEvalScenario = (raw: unknown): AcpEvalScenario => {
  if (!isRecord(raw)) throw new Error("scenario must be a JSON object")
  const id = assertNonEmptyString(raw.id, "scenario.id")
  const cwd = assertNonEmptyString(raw.cwd, "scenario.cwd")
  if (!isAbsolute(cwd)) throw new Error("scenario.cwd must be an absolute path")
  if (raw.description !== undefined && typeof raw.description !== "string") {
    throw new Error("scenario.description must be a string")
  }
  if (!Array.isArray(raw.turns) || raw.turns.length === 0) {
    throw new Error("scenario.turns must be a non-empty array")
  }
  const turns: Array<AcpEvalTurn> = raw.turns.map((item, idx) => {
    if (!isRecord(item)) throw new Error(`scenario.turns[${idx}] must be an object`)
    const turnId = assertNonEmptyString(item.id, `scenario.turns[${idx}].id`)
    const prompt = assertNonEmptyString(item.prompt, `scenario.turns[${idx}].prompt`)
    const expectMinWindow = item.expectMinWindow
    if (
      expectMinWindow !== undefined &&
      (typeof expectMinWindow !== "number" || !Number.isInteger(expectMinWindow) || expectMinWindow < 1)
    ) {
      throw new Error(`scenario.turns[${idx}].expectMinWindow must be a positive integer`)
    }
    const clarificationReplies = optionalStringArray(
      item.clarificationReplies,
      `scenario.turns[${idx}].clarificationReplies`,
    )
    return {
      id: turnId,
      prompt,
      ...(expectMinWindow === undefined ? {} : { expectMinWindow }),
      ...(clarificationReplies === undefined ? {} : { clarificationReplies }),
    }
  })

  let forkProbes: Array<AcpEvalForkProbe> | undefined
  if (raw.forkProbes !== undefined) {
    if (!Array.isArray(raw.forkProbes)) throw new Error("scenario.forkProbes must be an array")
    forkProbes = raw.forkProbes.map((item, idx) => {
      if (!isRecord(item)) throw new Error(`scenario.forkProbes[${idx}] must be an object`)
      const probeId = assertNonEmptyString(item.id, `scenario.forkProbes[${idx}].id`)
      const prompt = assertNonEmptyString(item.prompt, `scenario.forkProbes[${idx}].prompt`)
      if (item.allowTools !== undefined && typeof item.allowTools !== "boolean") {
        throw new Error(`scenario.forkProbes[${idx}].allowTools must be a boolean`)
      }
      if (
        item.maxToolCalls !== undefined &&
        (typeof item.maxToolCalls !== "number" || !Number.isInteger(item.maxToolCalls) || item.maxToolCalls < 0)
      ) {
        throw new Error(`scenario.forkProbes[${idx}].maxToolCalls must be a non-negative integer`)
      }
      const mustInclude = optionalStringArray(item.mustInclude, `scenario.forkProbes[${idx}].mustInclude`)
      const mustExclude = optionalStringArray(item.mustExclude, `scenario.forkProbes[${idx}].mustExclude`)
      const mustMatch = optionalStringArray(item.mustMatch, `scenario.forkProbes[${idx}].mustMatch`)
      for (const pattern of mustMatch ?? []) {
        try {
          new RegExp(pattern, "i")
        } catch {
          throw new Error(`scenario.forkProbes[${idx}].mustMatch contains invalid regex: ${pattern}`)
        }
      }
      return {
        id: probeId,
        prompt,
        ...(item.allowTools === undefined ? {} : { allowTools: item.allowTools }),
        ...(item.maxToolCalls === undefined ? {} : { maxToolCalls: item.maxToolCalls }),
        ...(mustInclude === undefined ? {} : { mustInclude }),
        ...(mustExclude === undefined ? {} : { mustExclude }),
        ...(mustMatch === undefined ? {} : { mustMatch }),
      }
    })
  }

  if (raw.verifyCommand !== undefined && (typeof raw.verifyCommand !== "string" || raw.verifyCommand.trim().length === 0)) {
    throw new Error("scenario.verifyCommand must be a non-empty string")
  }
  if (raw.checkArtifactTrail !== undefined && typeof raw.checkArtifactTrail !== "boolean") {
    throw new Error("scenario.checkArtifactTrail must be a boolean")
  }

  return {
    id,
    cwd,
    turns,
    ...(raw.description === undefined ? {} : { description: raw.description }),
    ...(forkProbes === undefined ? {} : { forkProbes }),
    ...(raw.verifyCommand === undefined ? {} : { verifyCommand: raw.verifyCommand }),
    ...(raw.checkArtifactTrail === undefined ? {} : { checkArtifactTrail: raw.checkArtifactTrail }),
  }
}

/** Evaluates deterministic substring/regex/tool-call assertions against a fork probe reply. */
export const evaluateProbeAssertions = (
  probe: AcpEvalForkProbe,
  reply: string,
  exitCode: number,
  toolCalls = 0,
): { readonly passed: boolean; readonly failures: ReadonlyArray<string> } => {
  const failures: Array<string> = []
  if (exitCode !== 0) failures.push(`probe exited with code ${exitCode}`)
  if (probe.maxToolCalls !== undefined && toolCalls > probe.maxToolCalls) {
    failures.push(`used ${toolCalls} tool call(s), exceeding maxToolCalls=${probe.maxToolCalls}`)
  }
  const lower = reply.toLowerCase()
  for (const needle of probe.mustInclude ?? []) {
    if (!lower.includes(needle.toLowerCase())) failures.push(`missing required text: ${JSON.stringify(needle)}`)
  }
  for (const forbidden of probe.mustExclude ?? []) {
    if (lower.includes(forbidden.toLowerCase())) failures.push(`contains forbidden text: ${JSON.stringify(forbidden)}`)
  }
  for (const pattern of probe.mustMatch ?? []) {
    if (!new RegExp(pattern, "i").test(reply)) failures.push(`did not match regex: /${pattern}/i`)
  }
  return { passed: failures.length === 0, failures }
}

/** Checks that every modified/created workspace file is reflected in the session's timeline or turn replies. */
export const evaluateArtifactTrail = (
  modifiedFiles: ReadonlyArray<string>,
  trailSources: ReadonlyArray<string>,
): AcpEvalArtifactTrailResult => {
  const haystack = trailSources.join("\n")
  const missingFromTrail: Array<string> = []
  for (const file of modifiedFiles) {
    const normalized = file.replace(/^\.\//, "")
    const base = normalized.split("/").at(-1) ?? normalized
    if (!haystack.includes(normalized) && !haystack.includes(base)) {
      missingFromTrail.push(normalized)
    }
  }
  return {
    modifiedFiles: [...modifiedFiles],
    missingFromTrail,
    passed: missingFromTrail.length === 0,
  }
}

const defaultSafeEnv = (override?: Readonly<Record<string, string>>): Record<string, string> => ({
  PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
  HOME: process.env.HOME ?? tmpdir(),
  TMPDIR: tmpdir(),
  LANG: "C.UTF-8",
  TZ: "UTC",
  OTEL_TRACES_EXPORTER: "none",
  OTEL_METRICS_EXPORTER: "none",
  OTEL_LOGS_EXPORTER: "none",
  ...(override ?? {}),
})

const resolveAaInvocation = (aaBin?: string): ReadonlyArray<string> => {
  if (aaBin !== undefined) return [aaBin]
  const sourceCli = join(import.meta.dir, "..", "..", "cli", "src", "main.ts")
  if (existsSync(sourceCli)) return [process.execPath, sourceCli]
  return ["aa"]
}

const resolveHarnessInvocation = (harnessBin?: string, aaBin?: string): ReadonlyArray<string> => {
  if (harnessBin !== undefined) return [harnessBin]
  if (aaBin !== undefined) {
    const sibling = join(dirname(aaBin), "ashe-agent")
    if (existsSync(sibling)) return [sibling]
  }
  const sourceHarness = join(import.meta.dir, "..", "..", "harness", "src", "main.ts")
  if (existsSync(sourceHarness)) return [process.execPath, sourceHarness]
  return ["ashe-agent"]
}

const readWindowCount = (outDir: string): number | null => {
  const winPath = join(outDir, "windows.json")
  if (!existsSync(winPath)) return null
  try {
    const doc = JSON.parse(readFileSync(winPath, "utf8")) as WindowsDocument
    return Array.isArray(doc.checkpointWindows) ? doc.checkpointWindows.length : null
  } catch {
    return null
  }
}

const readTimelineText = (outDir: string): Array<string> => {
  const path = join(outDir, "timelines.json")
  if (!existsSync(path)) return []
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as Partial<SessionTimelines>
    const out: Array<string> = []
    for (const item of doc.primaryTimeline ?? []) {
      if (typeof item.rendered === "string") out.push(item.rendered)
    }
    for (const sec of doc.secondaryTimelines ?? []) {
      if (typeof sec.path === "string") out.push(sec.path)
      if (typeof sec.description === "string") out.push(sec.description)
    }
    return out
  } catch {
    return []
  }
}

const spawnAaAcpConnection = (opts: RunAcpEvalOptions, env: Record<string, string>): AcpEvalConnection => {
  const argv: Array<string> = [...resolveAaInvocation(opts.aaBin)]
  if (opts.homeDir !== undefined) argv.push("--home", opts.homeDir)
  argv.push("acp", "--local", "--auto-approve", "always", "--on-question", "surface", "--out", opts.outDir)
  if (opts.harnessBin !== undefined) argv.push("--harness-bin", opts.harnessBin)
  if (opts.model !== undefined) argv.push("--model", opts.model)
  if (opts.effort !== undefined) argv.push("--effort", opts.effort)
  if (opts.temperature !== undefined) argv.push("--temperature", String(opts.temperature))
  if (opts.maxWindow !== undefined) argv.push("--max-window", String(opts.maxWindow))
  if (opts.timeoutSec !== undefined) argv.push("--timeout", String(opts.timeoutSec))
  if (opts.maxRetries !== undefined) argv.push("--max-retries", String(opts.maxRetries))

  const child = Bun.spawn(argv, {
    env,
    cwd: opts.scenario.cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const sink = child.stdin
  const stdout = child.stdout
  if (sink === undefined || typeof sink === "number" || stdout === undefined || typeof stdout === "number") {
    throw new Error("failed to attach stdio pipes to aa acp --local")
  }
  const stderrPromise = new Response(child.stderr).text()
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      sink.write(chunk)
      await sink.flush()
    },
    close() {
      sink.end()
    },
  })
  return {
    stream: ndJsonStream(writable, stdout),
    async close() {
      try {
        sink.end()
      } catch {}
      const [code] = await Promise.all([child.exited, stderrPromise])
      return code
    },
  }
}

/** Reads lines from a stream until a `ws://` or `wss://` URL appears, then releases the reader lock. */
export const readFirstWsUrl = async (stream: ReadableStream<Uint8Array>, timeoutMs: number): Promise<string> => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  const deadline = Date.now() + timeoutMs
  try {
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error("timed out waiting for temporary ashe-agent serve URL")
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), remaining),
        ),
      ])
      if (next.done) break
      buf += decoder.decode(next.value, { stream: true })
      let nl = buf.indexOf("\n")
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line.startsWith("ws://") || line.startsWith("wss://")) return line
        nl = buf.indexOf("\n")
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
  throw new Error("temporary ashe-agent serve exited before emitting a WebSocket URL")
}

/** Drains remaining chunks from a stream (including one previously read via `getReader()`) until EOF. */
export const drainStream = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
  } catch {
    // Ignore stream close errors during shutdown.
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
}

const withTempHarnessServer = async <T>(
  opts: RunAcpEvalOptions,
  env: Record<string, string>,
  fn: (server: { readonly wsUrl: string; readonly tokenFile: string }) => Promise<T>,
): Promise<T> => {
  const harnessCmd = resolveHarnessInvocation(opts.harnessBin, opts.aaBin)
  const serverEnv: Record<string, string> = {
    ...env,
    ASHE_AGENT_PROFILE: "development",
    ASHE_AGENT_LISTEN_HOST: "127.0.0.1",
    ASHE_AGENT_LISTEN_PORT: "0",
    // Require explicit permission approval so `aa exec --auto-approve always|reject` enforces `probe.allowTools`.
    ASHE_AGENT_PERMISSION: JSON.stringify("ask"),
    ...(opts.homeDir === undefined ? {} : { ASHE_AGENT_HOME: opts.homeDir }),
  }

  const runHarness = (sub: ReadonlyArray<string>) =>
    Bun.spawnSync([...harnessCmd, ...sub], { env: serverEnv, stdout: "pipe", stderr: "pipe" })

  const mig = runHarness(["migrate"])
  if (mig.exitCode !== 0) {
    throw new Error(`ashe-agent migrate failed: ${mig.stderr.toString("utf8").trim()}`)
  }
  const tokenName = `acp-eval-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`
  const tokRes = runHarness(["token", "create", tokenName])
  if (tokRes.exitCode !== 0) {
    throw new Error(`ashe-agent token create failed: ${tokRes.stderr.toString("utf8").trim()}`)
  }
  const token = tokRes.stdout.toString("utf8").trim()
  const tmpRoot = mkdtempSync(join(tmpdir(), "ashe-acp-eval-tok-"))
  const tokenFile = join(tmpRoot, "token")
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })
  chmodSync(tokenFile, 0o600)

  const proc = Bun.spawn([...harnessCmd, "serve"], {
    env: serverEnv,
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderrPromise = new Response(proc.stderr).text().catch(() => "")
  let stdoutDrain: Promise<void> | null = null
  try {
    let wsUrl: string
    try {
      wsUrl = await readFirstWsUrl(proc.stdout, 20_000)
    } catch (error) {
      const errText = (await Promise.race([stderrPromise, Bun.sleep(500).then(() => "")])).trim()
      const suffix = errText.length > 0 ? `: ${errText}` : ""
      throw new Error(`${error instanceof Error ? error.message : String(error)}${suffix}`)
    }
    stdoutDrain = drainStream(proc.stdout)
    return await fn({ wsUrl, tokenFile })
  } finally {
    try {
      proc.kill("SIGTERM")
    } catch {}
    await Promise.race([proc.exited, Bun.sleep(5_000)])
    try {
      proc.kill("SIGKILL")
    } catch {}
    await proc.exited
    await Promise.allSettled([stderrPromise, ...(stdoutDrain === null ? [] : [stdoutDrain])])
    try {
      runHarness(["token", "revoke", tokenName])
    } catch {}
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

const defaultRunVerify = async (
  command: string,
  cwd: string,
  env: Record<string, string>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
  const proc = Bun.spawn(["bash", "-lc", command], { cwd, env, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

const defaultCollectModifiedFiles = async (cwd: string, env: Record<string, string>): Promise<ReadonlyArray<string>> => {
  const proc = Bun.spawn(["git", "status", "--porcelain", "-uall"], { cwd, env, stdout: "pipe", stderr: "pipe" })
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  if (exitCode !== 0) return []
  const files: Array<string> = []
  for (const line of stdout.split("\n")) {
    if (line.length < 4) continue
    const rawPath = line.slice(3).trim()
    const arrow = rawPath.indexOf(" -> ")
    const target = arrow === -1 ? rawPath : rawPath.slice(arrow + 4)
    if (target.length > 0) files.push(target.replace(/^"(.*)"$/, "$1"))
  }
  return files
}

/** Runs a scripted multi-turn ACP session, optional verification/artifact-trail checks, and isolated fork probes. */
export const runAcpEval = async (opts: RunAcpEvalOptions): Promise<AcpEvalReport> => {
  mkdirSync(opts.outDir, { recursive: true })
  const env = defaultSafeEnv(opts.env)
  const conn = opts.connectAcp ? await opts.connectAcp() : spawnAaAcpConnection(opts, env)

  const turnResults: Array<AcpEvalTurnResult> = []
  let sessionId = ""
  let turnChunks: Array<string> = []
  let turnTools: Array<string> = []
  let turnSurfacedQuestion = false

  const client = createAcpClient({ name: "ashe-acp-eval" })
  client.onNotification(methods.client.session.update, ({ params }) => {
    const update: SessionUpdate = params.update
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      turnChunks.push(update.content.text)
      if (typeof update.messageId === "string" && update.messageId.startsWith("question-")) {
        turnSurfacedQuestion = true
      }
    } else if (update.sessionUpdate === "tool_call" && typeof update.name === "string") {
      turnTools.push(update.name)
    }
  })

  try {
    await client.connectWith(conn.stream, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION })
      const created = await ctx.request(methods.agent.session.new, { cwd: opts.scenario.cwd, mcpServers: [] })
      sessionId = created.sessionId

      for (const turn of opts.scenario.turns) {
        const started = Date.now()
        turnChunks = []
        turnTools = []
        turnSurfacedQuestion = false

        let res = await ctx.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: turn.prompt }],
        })
        let clarificationsAnswered = 0
        const replies = turn.clarificationReplies ?? []
        while (turnSurfacedQuestion && clarificationsAnswered < replies.length) {
          const replyText = replies[clarificationsAnswered]!
          clarificationsAnswered += 1
          turnSurfacedQuestion = false
          turnChunks.push("\n")
          res = await ctx.request(methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: replyText }],
          })
        }

        const windowAfterTurn = readWindowCount(opts.outDir)
        const minWindowMet =
          turn.expectMinWindow === undefined
            ? true
            : windowAfterTurn !== null && windowAfterTurn >= turn.expectMinWindow
        const unresolvedClarification = turnSurfacedQuestion
        turnResults.push({
          id: turn.id,
          stopReason: res.stopReason,
          reply: turnChunks.join(""),
          clarificationsAnswered,
          unresolvedClarification,
          toolCalls: [...turnTools],
          windowAfterTurn,
          minWindowMet,
          elapsedSec: Math.round(((Date.now() - started) / 1000) * 10) / 10,
        })
        if (unresolvedClarification) break
      }

      await ctx.request(methods.agent.session.close, { sessionId })
    })
  } finally {
    await conn.close()
  }

  let verify: AcpEvalVerifyResult | null = null
  if (opts.scenario.verifyCommand !== undefined) {
    const v = opts.runVerifyCommand
      ? await opts.runVerifyCommand(opts.scenario.verifyCommand, opts.scenario.cwd)
      : await defaultRunVerify(opts.scenario.verifyCommand, opts.scenario.cwd, env)
    verify = {
      command: opts.scenario.verifyCommand,
      exitCode: v.exitCode,
      passed: v.exitCode === 0,
      stdout: v.stdout,
      stderr: v.stderr,
    }
  }

  let artifactTrail: AcpEvalArtifactTrailResult | null = null
  if (opts.scenario.checkArtifactTrail) {
    const modifiedFiles = opts.collectModifiedFiles
      ? await opts.collectModifiedFiles(opts.scenario.cwd)
      : await defaultCollectModifiedFiles(opts.scenario.cwd, env)
    const trailSources = [
      ...readTimelineText(opts.outDir),
      ...turnResults.map((t) => t.reply),
    ]
    artifactTrail = evaluateArtifactTrail(modifiedFiles, trailSources)
  }

  const probeResults: Array<AcpEvalProbeResult> = []
  const probes = opts.scenario.forkProbes ?? []
  if (probes.length > 0) {
    if (opts.runForkProbe) {
      for (const probe of probes) {
        const res = await opts.runForkProbe({ sessionId, probe })
        const toolCalls = res.toolCalls ?? 0
        const check = evaluateProbeAssertions(probe, res.reply, res.exitCode, toolCalls)
        probeResults.push({
          id: probe.id,
          forkedSessionId: res.forkedSessionId,
          exitCode: res.exitCode,
          reply: res.reply,
          toolCalls,
          passed: check.passed,
          failures: check.failures,
        })
      }
    } else {
      const aaCmd = resolveAaInvocation(opts.aaBin)
      const homeFlags = opts.homeDir === undefined ? [] : ["--home", opts.homeDir]
      const probeTimeout = opts.probeTimeoutSec ?? 180
      await withTempHarnessServer(opts, env, async ({ wsUrl, tokenFile }) => {
        for (const probe of probes) {
          const forkProc = Bun.spawnSync(
            [...aaCmd, ...homeFlags, "--server", wsUrl, "--token-file", tokenFile, "fork", sessionId],
            { env, cwd: opts.scenario.cwd, stdout: "pipe", stderr: "pipe" },
          )
          if (forkProc.exitCode !== 0) {
            probeResults.push({
              id: probe.id,
              forkedSessionId: null,
              exitCode: forkProc.exitCode ?? 1,
              reply: "",
              toolCalls: 0,
              passed: false,
              failures: [`aa fork failed: ${forkProc.stderr.toString("utf8").trim()}`],
            })
            continue
          }
          const forkedSessionId = forkProc.stdout.toString("utf8").trim()
          const probeOutDir = join(opts.outDir, "probes", probe.id)
          mkdirSync(probeOutDir, { recursive: true })
          const execArgs: Array<string> = [
            ...aaCmd,
            ...homeFlags,
            "--server",
            wsUrl,
            "--token-file",
            tokenFile,
            "exec",
            "--session",
            forkedSessionId,
            "--stdin",
            "--auto-approve",
            probe.allowTools ? "always" : "reject",
            "--on-question",
            "skip",
            "--timeout",
            String(probeTimeout),
            "--max-retries",
            String(opts.maxRetries ?? 2),
            "--out",
            probeOutDir,
          ]
          if (opts.effort !== undefined) execArgs.push("--effort", opts.effort)
          const execProc = Bun.spawn(execArgs, {
            env,
            cwd: opts.scenario.cwd,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          })
          execProc.stdin.write(probe.prompt)
          await execProc.stdin.flush()
          execProc.stdin.end()
          const [reply, stderrText, exitCode] = await Promise.all([
            new Response(execProc.stdout).text(),
            new Response(execProc.stderr).text(),
            execProc.exited,
          ])
          const probeEvents = existsSync(join(probeOutDir, "events.jsonl"))
            ? readEventsJsonl(join(probeOutDir, "events.jsonl"))
            : []
          const mainParentEvents = existsSync(join(opts.outDir, "events.jsonl"))
            ? readEventsJsonl(join(opts.outDir, "events.jsonl"))
            : []
          const parentMaxSeq = mainParentEvents.reduce((max, ev) => (ev.seq > max ? ev.seq : max), 0)
          const toolCallIds = new Set<string>()
          for (const ev of probeEvents) {
            if (ev.seq <= parentMaxSeq) continue
            if ((ev.event.type === "ITEM_STARTED" || ev.event.type === "ITEM_COMPLETED") && ev.event.item.kind === "tool") {
              toolCallIds.add(ev.event.item.id)
            }
          }
          const toolCalls = toolCallIds.size
          const check = evaluateProbeAssertions(probe, reply, exitCode, toolCalls)
          const failures = [...check.failures]
          if (exitCode !== 0 && stderrText.trim().length > 0) {
            failures.push(`aa exec stderr: ${stderrText.trim()}`)
          }
          probeResults.push({
            id: probe.id,
            forkedSessionId,
            exitCode,
            reply,
            toolCalls,
            passed: check.passed && failures.length === 0,
            failures,
          })
        }
      })
    }
  }

  const turnsPassed = turnResults.every((t) => t.stopReason === "end_turn" && t.minWindowMet && !t.unresolvedClarification)
  const verifyPassed = verify === null || verify.passed
  const trailPassed = artifactTrail === null || artifactTrail.passed
  const probesPassed = probeResults.every((p) => p.passed)
  const passed = turnsPassed && verifyPassed && trailPassed && probesPassed

  const verifier: VerifierSummary = {
    passed,
    reward: passed ? 1 : 0,
    summary: `turns=${turnResults.filter((t) => t.stopReason === "end_turn" && t.minWindowMet && !t.unresolvedClarification).length}/${turnResults.length}, verify=${verify === null ? "n/a" : verify.passed ? "pass" : "fail"}, probes=${probeResults.filter((p) => p.passed).length}/${probeResults.length}`,
  }
  const scorecard = existsSync(join(opts.outDir, "events.jsonl"))
    ? loadScorecardFromDir(opts.outDir, { taskId: opts.scenario.id, verifier })
    : null

  const report: AcpEvalReport = {
    scenarioId: opts.scenario.id,
    sessionId,
    passed,
    turns: turnResults,
    verify,
    artifactTrail,
    probes: probeResults,
    scorecard,
  }
  writeFileSync(join(opts.outDir, "acp-eval-report.json"), `${JSON.stringify(report, null, 2)}\n`)
  return report
}
