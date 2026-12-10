#!/usr/bin/env bun
/**
 * The `aa` stateless CLI client for AsheAgent.
 *
 * Connects directly to a running `ashe-agent serve` over WebSocket JSON-RPC v1,
 * or spawns an ephemeral loopback `ashe-agent serve` for `aa exec --local`.
 * Inputs resolve through the shared repository input schema with optional
 * `ASHE_AGENT_HOME` scoping and owner-only protected token files.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { createInterface } from "node:readline/promises"
import { Readable, Writable } from "node:stream"
import {
  createAcpAgent,
  ndJsonStream,
  type AcpHarnessListeners,
  type AcpHarnessPort,
  type AcpPermissionPolicy,
  type AcpQuestionPolicy,
} from "@ashe-agent/acp"
import {
  methodNames,
  PERMISSION_ACTION,
  QUESTIONS_ACTION,
  type MethodName,
  type PermissionAnswer,
  type QuestionsActionArgs,
  type QuestionsActionResult,
  type RetainedAttachmentRef,
  type SessionEvent,
  type SessionObservation,
} from "@ashe-agent/protocol"
import {
  allValues,
  buildSelectionPatch,
  oneValue,
  parseCommandFlags,
  parseGlobalArgv,
  parseIntFlag,
  parseQuestionResult,
  USAGE,
  UsageError,
  type ParsedFlags,
} from "./args.ts"
import {
  clearStoredAuth,
  deriveOrigin,
  InputValidationError,
  readOwnerOnlySecret,
  resolveCliInputs,
  type CliInputs,
} from "./config.ts"
import {
  AsheClient,
  fetchSnapshotsAndUsage,
  isSessionActive,
  performDevLogin,
  resolveAuthToken,
  uploadAttachmentBytes,
  uploadLocalFile,
  type ActionExecuteParams,
} from "./client.ts"
import {
  formatEventLine,
  formatGrants,
  formatModels,
  formatObservation,
  formatPendingAction,
  formatSessions,
  formatTimelines,
  formatTitles,
} from "./format.ts"
import { startLocalHarnessServer } from "./local.ts"
import { createRetryBudget } from "./retry.ts"

declare const ASHE_AGENT_REVISION: string | undefined
const revision = typeof ASHE_AGENT_REVISION === "undefined" ? "unknown" : ASHE_AGENT_REVISION

const out = (text: string) => {
  process.stdout.write(`${text}\n`)
}

const outJson = (value: unknown) => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

const readStdinText = async (): Promise<string> => {
  const chunks: Array<Uint8Array> = []
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

const resolveTextInput = async (flags: ParsedFlags, startIndex: number): Promise<string> => {
  const file = oneValue(flags, "--file")
  if (file !== undefined) return readFileSync(file, "utf8")
  if (flags.booleans.has("--stdin")) return await readStdinText()
  return flags.positionals.slice(startIndex).join(" ")
}

const requireServerUrl = (inputs: CliInputs): string => {
  if (inputs.cliServerUrl === null) {
    throw new InputValidationError([
      "  ASHE_AGENT_CLI_SERVER_URL: is required (set --server, ASHE_AGENT_CLI_SERVER_URL, or cliServerUrl in cli.json)",
    ])
  }
  return inputs.cliServerUrl
}

const openRemoteClient = async (
  inputs: CliInputs,
  opts: {
    readonly actions?: ReadonlyArray<string>
    readonly handlers?: {
      readonly onEvent?: (event: SessionEvent) => void
      readonly onAction?: (action: ActionExecuteParams) => void
      readonly onActionCancel?: (notice: { readonly actionId: string; readonly sessionId: string; readonly reason: string }) => void
      readonly onClose?: (code: number, reason: string) => void
    }
  } = {},
): Promise<AsheClient> => {
  const serverUrl = requireServerUrl(inputs)
  const token = await resolveAuthToken(inputs, serverUrl)
  const client = new AsheClient(serverUrl, opts.handlers)
  await client.connect(token, opts.actions ?? [])
  return client
}

type AutoApprovePolicy = PermissionAnswer | null
type QuestionPolicy = "skip" | "fail" | null

const parseAutoApprove = (raw: string | undefined): AutoApprovePolicy => {
  if (raw === undefined) return null
  if (raw === "once" || raw === "always" || raw === "reject") return raw
  throw new UsageError(`--auto-approve must be once, always, or reject, got ${JSON.stringify(raw)}`)
}

const parseOnQuestion = (raw: string | undefined): QuestionPolicy => {
  if (raw === undefined) return null
  if (raw === "skip" || raw === "fail") return raw
  throw new UsageError(`--on-question must be skip or fail, got ${JSON.stringify(raw)}`)
}

const parseAcpPermissionPolicy = (raw: string | undefined): AcpPermissionPolicy => {
  if (raw === undefined) return "ask"
  if (raw === "ask" || raw === "once" || raw === "always" || raw === "reject") return raw
  throw new UsageError(`--auto-approve must be ask, once, always, or reject, got ${JSON.stringify(raw)}`)
}

const parseAcpQuestionPolicy = (raw: string | undefined): AcpQuestionPolicy => {
  if (raw === undefined) return "surface"
  if (raw === "surface" || raw === "skip" || raw === "fail") return raw
  throw new UsageError(`--on-question must be surface, skip, or fail, got ${JSON.stringify(raw)}`)
}

const VALID_WAIT_REASONS = new Set(["idle", "action", "workflow", "window_seeded", "error", "any"])

const requirePositionals = (f: ParsedFlags, min: number, max: number | null, usage: string) => {
  if (f.positionals.length < min || (max !== null && f.positionals.length > max)) {
    throw new UsageError(usage)
  }
}

/** Handles one live permission or question action via flags or interactive TTY prompts. */
const handleLiveAction = async (
  client: AsheClient,
  action: ActionExecuteParams,
  policy: { readonly autoApprove: AutoApprovePolicy; readonly onQuestion: QuestionPolicy; readonly interactive: boolean },
  signal: AbortSignal,
) => {
  if (signal.aborted) return
  if (action.name === PERMISSION_ACTION) {
    if (policy.autoApprove !== null) {
      await client.rpc("action.complete", {
        sessionId: action.sessionId,
        actionId: action.actionId,
        result: { answer: policy.autoApprove },
      })
      return
    }
    if (!policy.interactive) return
    const args = action.arguments as { permission?: string; subjects?: ReadonlyArray<string> }
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      const reply = (
        await rl.question(
          `[permission ${args.permission ?? ""}] ${(args.subjects ?? []).join(", ")} — [o]nce / [a]lways / [r]eject: `,
          { signal },
        )
      )
        .trim()
        .toLowerCase()
      if (signal.aborted) return
      const answer: PermissionAnswer =
        reply === "a" || reply === "always" ? "always" : reply === "o" || reply === "once" ? "once" : "reject"
      await client.rpc("action.complete", {
        sessionId: action.sessionId,
        actionId: action.actionId,
        result: { answer },
      })
    } catch (error) {
      if (signal.aborted) return
      throw error
    } finally {
      rl.close()
    }
    return
  }

  if (action.name === QUESTIONS_ACTION) {
    const args = action.arguments as Partial<QuestionsActionArgs>
    const questions = args.questions ?? []
    if (policy.onQuestion === "skip") {
      const result: QuestionsActionResult = { kind: "answered", answers: questions.map((q) => ({ id: q.id })) }
      await client.rpc("action.complete", {
        sessionId: action.sessionId,
        actionId: action.actionId,
        result,
      })
      return
    }
    if (policy.onQuestion === "fail") {
      const obs = await client.rpc("session.observe", { sessionId: action.sessionId }).catch(() => null)
      const turnId = obs?.execution.activeTurnId ?? null
      if (turnId !== null) {
        await client.rpc("session.cancel", { sessionId: action.sessionId, expectedTurnId: turnId }).catch(() => {})
      }
      return
    }
    if (!policy.interactive) return
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      const answers: Array<{ id: string; selection?: string; note?: string }> = []
      for (const q of questions) {
        if (signal.aborted) return
        process.stderr.write(`\n[${q.header}] ${q.question}\n`)
        q.options.forEach((opt, idx) => {
          process.stderr.write(`  ${idx + 1}. ${opt.label} — ${opt.description}\n`)
        })
        const raw = (await rl.question("Select number, text, or empty to skip: ", { signal })).trim()
        if (raw === "") {
          answers.push({ id: q.id })
        } else if (/^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= q.options.length) {
          answers.push({ id: q.id, selection: q.options[Number(raw) - 1]!.label })
        } else {
          answers.push({ id: q.id, note: raw })
        }
      }
      if (signal.aborted) return
      const result: QuestionsActionResult = { kind: "answered", answers }
      await client.rpc("action.complete", {
        sessionId: action.sessionId,
        actionId: action.actionId,
        result,
      })
    } catch (error) {
      if (signal.aborted) return
      throw error
    } finally {
      rl.close()
    }
  }
}

type TurnSignal = {
  readonly kind: "finished" | "error" | "interrupted" | "closed" | "timeout" | "aborted"
  readonly detail?: unknown
}

/** Captures live session events and actions from before subscribe/input so fast turns never race. */
const createSessionDriver = (opts: {
  readonly jsonMode: boolean
  readonly autoApprove: AutoApprovePolicy
  readonly onQuestion: QuestionPolicy
  readonly interactive: boolean
  readonly outDir?: string
}) => {
  const startedAt = Date.now()
  const events: Array<SessionEvent> = []
  const textBuffers = new Map<string, string>()
  let lastSeq = 0
  let lastAssistantText = ""
  const terminalQueue: Array<TurnSignal> = []
  let resolveWait: ((signal: TurnSignal) => void) | null = null
  let activeClient: AsheClient | null = null
  let activeSessionId: string | null = null
  let replaying = true
  const bufferedLive: Array<SessionEvent> = []
  let actionChain = Promise.resolve()
  const actionControllers = new Map<string, AbortController>()
  const canceledActions = new Set<string>()
  let onModelCallCommitted: (() => void) | null = null

  const eventsFile = opts.outDir !== undefined ? join(opts.outDir, "events.jsonl") : null
  if (opts.outDir !== undefined) {
    mkdirSync(opts.outDir, { recursive: true })
    writeFileSync(eventsFile!, "")
  }

  const pushSignal = (sig: TurnSignal) => {
    if (resolveWait !== null) {
      const fn = resolveWait
      resolveWait = null
      fn(sig)
    } else {
      terminalQueue.push(sig)
    }
  }

  const recordEvent = (env: SessionEvent, isReplay: boolean) => {
    if (env.seq <= lastSeq) return
    lastSeq = env.seq
    events.push(env)
    if (eventsFile !== null) appendFileSync(eventsFile, `${JSON.stringify(env)}\n`)
    if (opts.jsonMode && !isReplay) process.stdout.write(`${JSON.stringify(env)}\n`)

    const e = env.event
    if (e.type === "TEXT_MESSAGE_START") textBuffers.set(e.messageId, "")
    else if (e.type === "TEXT_MESSAGE_CONTENT") {
      textBuffers.set(e.messageId, (textBuffers.get(e.messageId) ?? "") + e.delta)
      if (!opts.jsonMode && !isReplay) process.stdout.write(e.delta)
    } else if (e.type === "TEXT_MESSAGE_END") {
      const full = textBuffers.get(e.messageId) ?? ""
      textBuffers.delete(e.messageId)
      if (full.trim() !== "") {
        lastAssistantText = full
        if (!opts.jsonMode && !isReplay && !full.endsWith("\n")) process.stdout.write("\n")
      }
    } else if (e.type === "MODEL_CALL_COMMITTED" && !isReplay) {
      onModelCallCommitted?.()
    } else if (e.type === "RUN_FINISHED" && !isReplay) {
      pushSignal({ kind: "finished", detail: e })
    } else if (e.type === "RUN_ERROR" && !isReplay) {
      pushSignal({ kind: "error", detail: e })
    } else if (e.type === "RUN_INTERRUPTED" && !isReplay) {
      pushSignal({ kind: "interrupted", detail: e })
    }
  }

  const handlers = {
    onEvent: (ev: SessionEvent) => {
      if (activeSessionId !== null && ev.sessionId !== activeSessionId) return
      if (replaying) bufferedLive.push(ev)
      else recordEvent(ev, false)
    },
    onAction: (action: ActionExecuteParams) => {
      if (activeClient === null || (activeSessionId !== null && action.sessionId !== activeSessionId)) return
      if (canceledActions.has(action.actionId)) return
      const client = activeClient
      const controller = new AbortController()
      actionControllers.set(action.actionId, controller)
      actionChain = actionChain
        .then(async () => {
          if (canceledActions.has(action.actionId) || controller.signal.aborted) return
          await handleLiveAction(
            client,
            action,
            {
              autoApprove: opts.autoApprove,
              onQuestion: opts.onQuestion,
              interactive: opts.interactive,
            },
            controller.signal,
          )
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            process.stderr.write(`aa: action ${action.name} failed: ${err instanceof Error ? err.message : String(err)}\n`)
          }
        })
        .finally(() => {
          actionControllers.delete(action.actionId)
        })
    },
    onActionCancel: (notice: { readonly actionId: string; readonly sessionId: string; readonly reason: string }) => {
      canceledActions.add(notice.actionId)
      actionControllers.get(notice.actionId)?.abort()
    },
    onClose: (code: number, reason: string) => {
      for (const controller of actionControllers.values()) controller.abort()
      pushSignal({ kind: "closed", detail: { code, reason } })
    },
  }

  /** Binds the client and session id before `session.subscribe` so immediate actions and live events are captured. */
  const bind = (client: AsheClient, sessionId: string) => {
    activeClient = client
    activeSessionId = sessionId
    replaying = true
  }

  /** Applies inline replay events from `session.subscribe` and then flushes any live events buffered during subscribe. */
  const applyReplay = (replayEvents: ReadonlyArray<SessionEvent> = []) => {
    for (const env of replayEvents) recordEvent(env, true)
    replaying = false
    for (const env of bufferedLive.splice(0)) recordEvent(env, false)
  }

  /** Unblocks `waitToIdle` and aborts any interactive prompts on caller-initiated shutdown (SIGINT/SIGTERM). */
  const abort = (reason: string) => {
    for (const controller of actionControllers.values()) controller.abort()
    pushSignal({ kind: "aborted", detail: reason })
  }

  const waitNext = (remainingMs: number) =>
    new Promise<TurnSignal>((resolve) => {
      if (terminalQueue.length > 0) {
        resolve(terminalQueue.shift()!)
        return
      }
      if (remainingMs <= 0) {
        resolve({ kind: "timeout" })
        return
      }
      const timer = setTimeout(() => {
        resolveWait = null
        resolve({ kind: "timeout" })
      }, remainingMs)
      resolveWait = (sig) => {
        clearTimeout(timer)
        resolveWait = null
        resolve(sig)
      }
    })

  const waitToIdle = async (timeoutSec: number, maxRetries: number) => {
    const client = activeClient!
    const sessionId = activeSessionId!
    const deadline = startedAt + timeoutSec * 1000
    const retryBudget = createRetryBudget(maxRetries)
    let finalError: string | null = null
    onModelCallCommitted = () => retryBudget.noteProgress()

    const initialObs = await client.rpc("session.observe", { sessionId })
    const waiting = isSessionActive(initialObs) || terminalQueue.length > 0

    try {
      while (waiting) {
        const remaining = deadline - Date.now()
        const sig = await waitNext(remaining)
        if (sig.kind === "finished") {
          const outcome = (sig.detail as { outcome?: { type?: string } } | undefined)?.outcome?.type
          if (outcome === "cancelled") {
            finalError = "turn cancelled"
            break
          }
          if (terminalQueue.length > 0) continue
          if (!client.connected) {
            finalError = "WebSocket closed before session settled"
            break
          }
          const obs = await client.rpc("session.observe", { sessionId })
          if (terminalQueue.length > 0) continue
          if (isSessionActive(obs)) continue
          break
        }
        if (sig.kind === "timeout") {
          if (client.connected) {
            const obs = await client.rpc("session.observe", { sessionId }).catch(() => null)
            const activeTurn = obs?.execution.activeTurnId ?? null
            if (activeTurn !== null) {
              await client.rpc("session.cancel", { sessionId, expectedTurnId: activeTurn }).catch(() => {})
            }
          }
          finalError = `timed out after ${timeoutSec}s`
          break
        }
        if (sig.kind === "error") {
          const detail = sig.detail as { message?: string } | undefined
          if (client.connected) {
            const obs = await client.rpc("session.observe", { sessionId }).catch(() => null)
            if (obs?.execution.canRetry) {
              const delayMs = retryBudget.planDelayMs(deadline - Date.now())
              if (delayMs !== null) {
                const waitSig = await waitNext(delayMs)
                if (waitSig.kind === "aborted") {
                  finalError = typeof waitSig.detail === "string" ? waitSig.detail : "interrupted"
                  break
                }
                if (waitSig.kind === "closed") {
                  finalError = "WebSocket closed before session settled"
                  break
                }
                if (waitSig.kind !== "timeout") {
                  terminalQueue.unshift(waitSig)
                  continue
                }
                if (!client.connected) {
                  finalError = "WebSocket closed before session settled"
                  break
                }
                retryBudget.recordRetry()
                try {
                  await client.rpc("session.retry", { sessionId })
                  continue
                } catch (err) {
                  finalError = err instanceof Error ? err.message : String(err)
                  break
                }
              }
            }
          }
          finalError = detail?.message ?? "turn failed"
          break
        }
        if (sig.kind === "closed") {
          finalError = "WebSocket closed before session settled"
          break
        }
        if (sig.kind === "aborted") {
          if (client.connected) {
            const obs = await client.rpc("session.observe", { sessionId }).catch(() => null)
            const activeTurn = obs?.execution.activeTurnId ?? null
            if (activeTurn !== null) {
              await client.rpc("session.cancel", { sessionId, expectedTurnId: activeTurn }).catch(() => {})
            }
          }
          finalError = typeof sig.detail === "string" ? sig.detail : "interrupted"
          break
        }
        if (sig.kind === "interrupted") {
          finalError = "turn interrupted"
          break
        }
        break
      }
    } finally {
      onModelCallCommitted = null
    }

    const retries = retryBudget.total()

    await actionChain
    const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1))
    let observe: SessionObservation | null = null

    if (client.connected) {
      observe = await client.rpc("session.observe", { sessionId }).catch(() => null)
      if (opts.outDir !== undefined) {
        const [timelines, windows, snapUsage] = await Promise.all([
          client.rpc("session.timelines.get", { sessionId }).catch(() => null),
          client.rpc("session.checkpointWindows.list", { sessionId }).catch(() => null),
          fetchSnapshotsAndUsage(client, sessionId, { includeSamples: true }).catch(() => null),
        ])
        if (observe !== null) writeFileSync(join(opts.outDir, "observe.json"), `${JSON.stringify(observe, null, 2)}\n`)
        if (timelines !== null) writeFileSync(join(opts.outDir, "timelines.json"), `${JSON.stringify(timelines, null, 2)}\n`)
        if (windows !== null) writeFileSync(join(opts.outDir, "windows.json"), `${JSON.stringify(windows, null, 2)}\n`)
        if (snapUsage !== null) {
          writeFileSync(join(opts.outDir, "snapshots.json"), `${JSON.stringify(snapUsage.snapshots, null, 2)}\n`)
          writeFileSync(join(opts.outDir, "usage.json"), `${JSON.stringify(snapUsage.usageByCallId, null, 2)}\n`)
          writeFileSync(
            join(opts.outDir, "sampled-snapshots.json"),
            `${JSON.stringify(snapUsage.sampledSnapshots, null, 2)}\n`,
          )
        }
      }
    }

    if (opts.outDir !== undefined) {
      writeFileSync(
        join(opts.outDir, "meta.json"),
        `${JSON.stringify({ sessionId, retries, elapsedSec, error: finalError }, null, 2)}\n`,
      )
    }

    return { observe, lastAssistantText, events, retries, elapsedSec, finalError }
  }

  return { handlers, bind, applyReplay, abort, waitToIdle }
}

const uploadAttachments = async (
  client: AsheClient,
  paths: ReadonlyArray<string>,
): Promise<ReadonlyArray<RetainedAttachmentRef>> => {
  if (paths.length === 0) return []
  const draftId = crypto.randomUUID()
  const refs: Array<RetainedAttachmentRef> = []
  for (const path of paths) refs.push(await uploadLocalFile(client, draftId, path))
  return refs
}

const runCommand = async (argv: ReadonlyArray<string>): Promise<number> => {
  const parsed = parseGlobalArgv(argv)
  if (parsed.version) {
    out(`aa ${revision}`)
    return 0
  }
  if (parsed.help || parsed.command === null) {
    out(USAGE.trimEnd())
    return 0
  }

  const inputs = resolveCliInputs(parsed.global)
  const json = parsed.global.json
  const cmd = parsed.command
  const args = parsed.args

  switch (cmd) {
    case "check": {
      const f = parseCommandFlags(args, {})
      if (f.positionals.length > 0) throw new UsageError("check takes no positional arguments")
      const info = {
        home: inputs.home,
        configFile: inputs.cliConfigFile,
        cliStateDir: inputs.cliStateDir,
        serverUrl: inputs.cliServerUrl,
        origin: inputs.cliServerUrl !== null ? deriveOrigin(inputs.cliServerUrl, inputs.cliOrigin) : inputs.cliOrigin,
        hasTokenFile: inputs.cliTokenFile !== null,
        harnessBin: inputs.cliHarnessBin,
      }
      if (json) outJson(info)
      else {
        out(`config: ${info.configFile}`)
        out(`state:  ${info.cliStateDir}`)
        out(`server: ${info.serverUrl ?? "(unset)"}`)
        out(`token:  ${info.hasTokenFile ? "configured" : "(unset)"}`)
      }
      return 0
    }

    case "login": {
      const f = parseCommandFlags(args, { valueFlags: ["--password-file"] })
      requirePositionals(f, 0, 0, "login takes no positional arguments")
      const pwFile = oneValue(f, "--password-file")
      if (pwFile === undefined) throw new UsageError("login requires --password-file <path>")
      const serverUrl = requireServerUrl(inputs)
      const password = readOwnerOnlySecret(pwFile, "--password-file")
      if (password.length === 0) throw new InputValidationError(["  --password-file: file is empty"])
      const auth = await performDevLogin(inputs, serverUrl, password)
      const summary = {
        ok: true,
        serverUrl: auth.serverUrl,
        principal: auth.principal,
        accessTokenExpiresAt: new Date(auth.accessTokenExpiresAt).toISOString(),
        refreshTokenExpiresAt: new Date(auth.refreshTokenExpiresAt).toISOString(),
      }
      if (json) outJson(summary)
      else out(`signed in to ${auth.serverUrl} (expires ${summary.accessTokenExpiresAt})`)
      return 0
    }

    case "logout": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 0, 0, "logout takes no arguments")
      const removed = clearStoredAuth(inputs.cliStateDir)
      if (json) outJson({ removed })
      else out(removed ? "removed stored login credentials" : "no stored login credentials")
      return 0
    }

    case "models": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 0, 0, "models takes no arguments")
      const client = await openRemoteClient(inputs)
      try {
        const res = await client.rpc("models.list", {})
        if (json) outJson(res)
        else out(formatModels(res.models, res.defaultModel))
        return 0
      } finally {
        client.close()
      }
    }

    case "titles": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 0, 0, "titles takes no arguments")
      const client = await openRemoteClient(inputs)
      try {
        const res = await client.rpc("titles.list", {})
        if (json) outJson(res)
        else out(formatTitles(res.titles, res.defaultTitle))
        return 0
      } finally {
        client.close()
      }
    }

    case "sessions": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 0, 0, "sessions takes no arguments")
      const client = await openRemoteClient(inputs)
      try {
        const res = await client.rpc("session.list", {})
        if (json) outJson(res)
        else out(formatSessions(res.sessions))
        return 0
      } finally {
        client.close()
      }
    }

    case "create": {
      const f = parseCommandFlags(args, {
        valueFlags: ["--title", "--model", "--effort", "--temperature", "--max-window", "--name"],
      })
      requirePositionals(f, 0, 0, "create takes no positional arguments")
      const selection = buildSelectionPatch(f, {
        model: inputs.cliDefaultModel,
        title: inputs.cliDefaultTitle,
        maxCheckpointWindowSize: inputs.cliMaxCheckpointWindowSize,
      })
      const name = oneValue(f, "--name")
      const client = await openRemoteClient(inputs)
      try {
        const created = await client.rpc("session.create", selection === undefined ? {} : { selection })
        let session = created.session
        if (name !== undefined) {
          session = (await client.rpc("session.setTitle", { sessionId: session.id, title: name })).session
        }
        if (json) outJson({ session })
        else out(session.id)
        return 0
      } finally {
        client.close()
      }
    }

    case "observe": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 1, 1, "observe requires <sessionId>")
      const sessionId = f.positionals[0]!
      const client = await openRemoteClient(inputs)
      try {
        const obs = await client.rpc("session.observe", { sessionId })
        if (json) outJson(obs)
        else out(formatObservation(obs))
        return 0
      } finally {
        client.close()
      }
    }

    case "set-title": {
      const f = parseCommandFlags(args, { boolFlags: ["--clear"] })
      const sessionId = f.positionals[0]
      if (sessionId === undefined) throw new UsageError("set-title requires <sessionId> <title|--clear>")
      const clear = f.booleans.has("--clear")
      if (clear && f.positionals.length > 1) throw new UsageError("set-title --clear takes no title text")
      const title = clear ? null : f.positionals.slice(1).join(" ")
      if (!clear && title === "") throw new UsageError("set-title requires <title> or --clear")
      const client = await openRemoteClient(inputs)
      try {
        const res = await client.rpc("session.setTitle", { sessionId, title })
        if (json) outJson(res)
        else out(`${res.session.id}  title=${res.session.title ?? "(cleared)"}`)
        return 0
      } finally {
        client.close()
      }
    }

    case "actions": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 1, 1, "actions requires <sessionId>")
      const sessionId = f.positionals[0]!
      const client = await openRemoteClient(inputs)
      try {
        const obs = await client.rpc("session.observe", { sessionId })
        if (json) outJson({ sessionId, pendingActions: obs.pendingActions })
        else if (obs.pendingActions.length === 0) out("No pending actions.")
        else out(obs.pendingActions.map(formatPendingAction).join("\n"))
        return 0
      } finally {
        client.close()
      }
    }

    case "decide": {
      const f = parseCommandFlags(args, { valueFlags: ["--message"] })
      requirePositionals(f, 3, 3, "decide requires <sessionId> <actionId> once|always|reject [--message <text>]")
      const [sessionId, actionId, decision] = f.positionals as [string, string, string]
      if (decision !== "once" && decision !== "always" && decision !== "reject") {
        throw new UsageError(`decision must be once, always, or reject, got ${JSON.stringify(decision)}`)
      }
      const message = oneValue(f, "--message")
      const client = await openRemoteClient(inputs)
      try {
        await client.rpc("action.complete", {
          sessionId,
          actionId,
          result: message === undefined ? { answer: decision } : { answer: decision, message },
        })
        if (json) outJson({ ok: true, sessionId, actionId, answer: decision })
        else out(`decided ${actionId}: ${decision}`)
        return 0
      } finally {
        client.close()
      }
    }

    case "answer": {
      const f = parseCommandFlags(args, {
        valueFlags: ["--answers-json", "--answer", "--note", "--skip"],
        boolFlags: ["--reply-by-message"],
      })
      requirePositionals(
        f,
        2,
        2,
        "answer requires <sessionId> <actionId> (--answers-json <json> | --reply-by-message | --answer <id>=<choice>...)",
      )
      const [sessionId, actionId] = f.positionals as [string, string]
      const result = parseQuestionResult(f)
      const client = await openRemoteClient(inputs)
      try {
        await client.rpc("action.complete", { sessionId, actionId, result })
        if (json) outJson({ ok: true, sessionId, actionId, result })
        else out(`answered ${actionId}`)
        return 0
      } finally {
        client.close()
      }
    }

    case "send": {
      const f = parseCommandFlags(args, {
        valueFlags: [
          "--mode",
          "--file",
          "--attach",
          "--title",
          "--model",
          "--effort",
          "--temperature",
          "--max-window",
          "--auto-approve",
          "--on-question",
          "--timeout",
          "--max-retries",
          "--out",
        ],
        boolFlags: ["--stdin", "--wait"],
      })
      const sessionId = f.positionals[0]
      if (sessionId === undefined) throw new UsageError("send requires <sessionId>")
      const modeRaw = oneValue(f, "--mode")
      if (modeRaw !== undefined && modeRaw !== "steer" && modeRaw !== "queue") {
        throw new UsageError(`--mode must be steer or queue, got ${JSON.stringify(modeRaw)}`)
      }
      const text = await resolveTextInput(f, 1)
      const attachPaths = allValues(f, "--attach")
      if (text === "" && attachPaths.length === 0) {
        throw new UsageError("send requires message text (--file, --stdin, or positional text) or --attach <path>")
      }
      const selection = buildSelectionPatch(f)
      const wait = f.booleans.has("--wait")
      const autoApprove = parseAutoApprove(oneValue(f, "--auto-approve"))
      const onQuestion = parseOnQuestion(oneValue(f, "--on-question"))
      const timeoutSec = parseIntFlag(f, "--timeout", { min: 1 }) ?? 3600
      const maxRetries = parseIntFlag(f, "--max-retries", { min: 0 }) ?? 0
      const outDir = oneValue(f, "--out")

      const interactive = Boolean(process.stdin.isTTY && !json)
      const driver = wait
        ? createSessionDriver({
            jsonMode: json,
            autoApprove,
            onQuestion,
            interactive,
            ...(outDir === undefined ? {} : { outDir }),
          })
        : null

      const advertisedActions: Array<string> = []
      if (wait) {
        if (interactive || autoApprove !== null) advertisedActions.push(PERMISSION_ACTION)
        if (interactive || onQuestion !== null) advertisedActions.push(QUESTIONS_ACTION)
      }

      const client = await openRemoteClient(inputs, {
        actions: advertisedActions,
        ...(driver === null ? {} : { handlers: driver.handlers }),
      })
      let waitingForIdle = false
      let shuttingDown = false
      const stopSend = () => {
        if (shuttingDown || !waitingForIdle) {
          driver?.abort("interrupted")
          client.close()
          return
        }
        shuttingDown = true
        driver?.abort("interrupted")
      }
      if (driver !== null) {
        process.on("SIGINT", stopSend)
        process.on("SIGTERM", stopSend)
      }
      try {
        const attachments = await uploadAttachments(client, attachPaths)
        if (driver !== null) {
          driver.bind(client, sessionId)
          const sub = await client.rpc("session.subscribe", { sessionId, replay: "tail" })
          driver.applyReplay(sub.events ?? [])
        }
        const submitted = await client.rpc("session.input", {
          sessionId,
          text,
          submissionId: crypto.randomUUID(),
          ...(modeRaw === undefined ? {} : { mode: modeRaw }),
          ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
          ...(selection === undefined ? {} : { selection }),
        })
        if (driver === null) {
          if (json) outJson(submitted)
          else out(`sent ${submitted.inputId} (${submitted.receipt.disposition})`)
          return 0
        }
        waitingForIdle = true
        const res = await driver.waitToIdle(timeoutSec, maxRetries)
        if (res.finalError !== null) {
          process.stderr.write(`aa: ${res.finalError}\n`)
          return 1
        }
        return 0
      } finally {
        waitingForIdle = false
        if (driver !== null) {
          process.off("SIGINT", stopSend)
          process.off("SIGTERM", stopSend)
        }
        client.close()
      }
    }

    case "watch": {
      const f = parseCommandFlags(args, {
        valueFlags: ["--after-seq", "--auto-approve", "--on-question"],
      })
      requirePositionals(f, 1, 1, "watch requires <sessionId>")
      const sessionId = f.positionals[0]!
      const afterSeq = parseIntFlag(f, "--after-seq", { min: 1 })
      const autoApprove = parseAutoApprove(oneValue(f, "--auto-approve"))
      const onQuestion = parseOnQuestion(oneValue(f, "--on-question"))
      const interactive = Boolean(process.stdin.isTTY && !json)

      let actionChain = Promise.resolve()
      const actionControllers = new Map<string, AbortController>()
      const canceledActions = new Set<string>()
      const emit = (ev: SessionEvent) => {
        if (json) process.stdout.write(`${JSON.stringify(ev)}\n`)
        else {
          const line = formatEventLine(ev)
          if (line !== null) out(line)
        }
      }

      let closedResolve: (() => void) | null = null
      const closed = new Promise<void>((resolve) => {
        closedResolve = resolve
      })
      const advertisedActions: Array<string> = []
      if (interactive || autoApprove !== null) advertisedActions.push(PERMISSION_ACTION)
      if (interactive || onQuestion !== null) advertisedActions.push(QUESTIONS_ACTION)
      const client = await openRemoteClient(inputs, {
        actions: advertisedActions,
        handlers: {
          onEvent: emit,
          onAction: (action) => {
            if (action.sessionId !== sessionId || canceledActions.has(action.actionId)) return
            const controller = new AbortController()
            actionControllers.set(action.actionId, controller)
            actionChain = actionChain
              .then(async () => {
                if (canceledActions.has(action.actionId) || controller.signal.aborted) return
                await handleLiveAction(client, action, { autoApprove, onQuestion, interactive }, controller.signal)
              })
              .catch((err) => {
                if (!controller.signal.aborted) {
                  process.stderr.write(`aa: action ${action.name} failed: ${err instanceof Error ? err.message : String(err)}\n`)
                }
              })
              .finally(() => {
                actionControllers.delete(action.actionId)
              })
          },
          onActionCancel: (notice) => {
            canceledActions.add(notice.actionId)
            actionControllers.get(notice.actionId)?.abort()
          },
          onClose: () => {
            for (const controller of actionControllers.values()) controller.abort()
            closedResolve?.()
          },
        },
      })
      const stop = () => {
        for (const controller of actionControllers.values()) controller.abort()
        client.close()
        closedResolve?.()
      }
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      try {
        const sub = await client.rpc("session.subscribe", {
          sessionId,
          replay: afterSeq === undefined ? "tail" : "compact",
          ...(afterSeq === undefined ? {} : { afterSeq }),
        })
        for (const ev of sub.events ?? []) emit(ev)
        await closed
        await actionChain
        return 0
      } finally {
        process.off("SIGINT", stop)
        process.off("SIGTERM", stop)
        client.close()
      }
    }

    case "wait": {
      const f = parseCommandFlags(args, { valueFlags: ["--until", "--timeout"] })
      requirePositionals(f, 1, 1, "wait requires <sessionId>")
      const sessionId = f.positionals[0]!
      const untilRaw = oneValue(f, "--until") ?? "idle,action,error"
      const untilTokens = untilRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
      if (untilTokens.length === 0) {
        throw new UsageError("--until must list at least one condition (idle, action, workflow, window_seeded, error, any)")
      }
      for (const token of untilTokens) {
        if (!VALID_WAIT_REASONS.has(token)) {
          throw new UsageError(`unknown --until condition ${JSON.stringify(token)}; expected one of ${[...VALID_WAIT_REASONS].join(", ")}`)
        }
      }
      const until = new Set(untilTokens)
      const timeoutSec = parseIntFlag(f, "--timeout", { min: 1 }) ?? 180

      let resolveHit: ((payload: Record<string, unknown>) => void) | null = null
      const hitPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveHit = resolve
      })
      let client!: AsheClient
      const trigger = (reason: string, detail?: unknown) => {
        if (!until.has(reason) && !until.has("any")) return
        resolveHit?.({ reason, sessionId, detail })
        resolveHit = null
      }

      client = await openRemoteClient(inputs, {
        handlers: {
          onEvent: (env) => {
            const e = env.event
            if (e.type === "ACTION_ASSIGNED") trigger("action", e)
            else if (e.type === "WORKFLOW_STARTED") trigger("workflow", e)
            else if (e.type === "CHECKPOINT_WINDOW_SEEDED") trigger("window_seeded", e)
            else if (e.type === "RUN_ERROR") trigger("error", e)
            else if (e.type === "RUN_INTERRUPTED") trigger("idle", e)
            else if (e.type === "RUN_FINISHED") {
              void client
                .rpc("session.observe", { sessionId })
                .then((obs) => {
                  if (!isSessionActive(obs)) trigger("idle", { runId: e.runId, outcome: e.outcome.type })
                })
                .catch(() => {})
            }
          },
          onClose: (code, reason) => {
            resolveHit?.({ reason: "disconnected", sessionId, detail: { code, reason } })
            resolveHit = null
          },
        },
      })
      const timer = setTimeout(() => {
        resolveHit?.({ reason: "timeout", sessionId })
        resolveHit = null
      }, timeoutSec * 1000)
      try {
        await client.rpc("session.subscribe", { sessionId, replay: "tail" })
        const initial: SessionObservation = await client.rpc("session.observe", { sessionId })
        if ((until.has("action") || until.has("any")) && initial.pendingActions.length > 0) {
          trigger("action", initial.pendingActions[0])
        } else if ((until.has("workflow") || until.has("any")) && initial.execution.activeWorkflow !== "none") {
          trigger("workflow", { workflow: initial.execution.activeWorkflow })
        } else if ((until.has("idle") || until.has("any")) && !isSessionActive(initial)) {
          trigger("idle", { cursor: initial.cursor })
        }
        const hit = await hitPromise
        if (json) outJson(hit)
        else out(`${String(hit.reason)} (${sessionId})`)
        return hit.reason === "timeout" || hit.reason === "disconnected" ? 1 : 0
      } finally {
        clearTimeout(timer)
        client.close()
      }
    }

    case "fork": {
      const f = parseCommandFlags(args, { valueFlags: ["--turn"] })
      requirePositionals(f, 1, 1, "fork requires <sessionId> [--turn <runId>]")
      const sessionId = f.positionals[0]!
      const runId = oneValue(f, "--turn")
      const client = await openRemoteClient(inputs)
      try {
        const inspected = await client.rpc("session.history.inspect", {
          sessionId,
          ...(runId === undefined ? {} : { runId }),
        })
        const res = await client.rpc("session.fork", {
          sessionId,
          ...(runId === undefined ? {} : { runId }),
          historyScope: inspected.scope.token,
          operationId: crypto.randomUUID(),
        })
        if (json) outJson(res)
        else out(res.session.id)
        return 0
      } finally {
        client.close()
      }
    }

    case "rewind": {
      const f = parseCommandFlags(args, {
        valueFlags: ["--turn", "--file", "--title", "--model", "--effort", "--temperature", "--max-window"],
        boolFlags: ["--stdin"],
      })
      const sessionId = f.positionals[0]
      const runId = oneValue(f, "--turn")
      if (sessionId === undefined || runId === undefined) {
        throw new UsageError("rewind requires <sessionId> --turn <runId> [replacement text]")
      }
      const text = await resolveTextInput(f, 1)
      const selection = buildSelectionPatch(f)
      const client = await openRemoteClient(inputs)
      try {
        const inspected = await client.rpc("session.history.inspect", { sessionId, runId })
        await client.rpc("session.rewind", {
          sessionId,
          runId,
          historyScope: inspected.scope.token,
          operationId: crypto.randomUUID(),
          ...(text === "" ? {} : { text }),
          ...(selection === undefined ? {} : { selection }),
        })
        if (json) outJson({ ok: true, sessionId, runId })
        else out(`rewound ${sessionId} to ${runId}`)
        return 0
      } finally {
        client.close()
      }
    }

    case "cancel": {
      const f = parseCommandFlags(args, { valueFlags: ["--turn"] })
      requirePositionals(f, 1, 1, "cancel requires <sessionId> [--turn <runId>]")
      const sessionId = f.positionals[0]!
      const client = await openRemoteClient(inputs)
      try {
        let turnId = oneValue(f, "--turn")
        if (turnId === undefined) {
          const obs = await client.rpc("session.observe", { sessionId })
          if (obs.execution.activeTurnId === null) {
            if (json) outJson({ outcome: "no_longer_current", currentTurnId: null })
            else out(`session ${sessionId} is idle`)
            return 0
          }
          turnId = obs.execution.activeTurnId
        }
        const res = await client.rpc("session.cancel", { sessionId, expectedTurnId: turnId })
        if (json) outJson(res)
        else out(`${res.outcome} (${sessionId})`)
        return 0
      } finally {
        client.close()
      }
    }

    case "retry": {
      const f = parseCommandFlags(args, {
        valueFlags: ["--title", "--model", "--effort", "--temperature", "--max-window"],
      })
      requirePositionals(f, 1, 1, "retry requires <sessionId>")
      const sessionId = f.positionals[0]!
      const selection = buildSelectionPatch(f)
      const client = await openRemoteClient(inputs)
      try {
        await client.rpc("session.retry", { sessionId, ...(selection === undefined ? {} : { selection }) })
        if (json) outJson({ ok: true, sessionId })
        else out(`retrying ${sessionId}`)
        return 0
      } finally {
        client.close()
      }
    }

    case "history": {
      const f = parseCommandFlags(args, {
        valueFlags: ["--limit", "--cursor", "--revision", "--direction"],
        boolFlags: ["--turns", "--entries"],
      })
      requirePositionals(f, 1, 1, "history requires <sessionId>")
      const sessionId = f.positionals[0]!
      const object: "turns" | "entries" = f.booleans.has("--entries") ? "entries" : "turns"
      const limit = parseIntFlag(f, "--limit", { min: 1, max: 200 }) ?? 50
      const cursor = oneValue(f, "--cursor")
      const revision = oneValue(f, "--revision")
      if (cursor !== undefined && revision === undefined) {
        throw new UsageError("history --cursor requires --revision <rev>")
      }
      const directionRaw = oneValue(f, "--direction")
      if (directionRaw !== undefined && directionRaw !== "forward" && directionRaw !== "backward") {
        throw new UsageError("--direction must be forward or backward")
      }
      const client = await openRemoteClient(inputs)
      try {
        const page = await client.rpc("session.semantics.page", {
          sessionId,
          object,
          limit,
          ...(revision === undefined ? {} : { revision }),
          ...(cursor === undefined ? {} : { cursor }),
          ...(directionRaw === undefined ? {} : { direction: directionRaw }),
        })
        if (json) outJson(page)
        else if (page.object === "turns") {
          for (const t of page.items) {
            out(
              `${t.id}  #${t.position}  outcome=${t.outcome ?? "running"}  workflow=${t.workflow ?? "none"}  model=${t.selection.model.id ?? "none"}`,
            )
          }
        } else {
          for (const item of page.items) {
            out(`#${item.entry.position}  ${item.entry.kind}  turn=${item.entry.turnId ?? "-"}`)
          }
        }
        return 0
      } finally {
        client.close()
      }
    }

    case "timelines": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 1, 1, "timelines requires <sessionId>")
      const sessionId = f.positionals[0]!
      const client = await openRemoteClient(inputs)
      try {
        const res = await client.rpc("session.timelines.get", { sessionId })
        if (json) outJson(res)
        else out(formatTimelines(res))
        return 0
      } finally {
        client.close()
      }
    }

    case "windows": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 1, 1, "windows requires <sessionId>")
      const sessionId = f.positionals[0]!
      const client = await openRemoteClient(inputs)
      try {
        const list = await client.rpc("session.checkpointWindows.list", { sessionId })
        const snaps = await client.rpc("session.checkpointWindows.snapshots", { sessionId, limit: 200 })
        if (json) outJson({ list, snapshots: snaps })
        else {
          for (const w of list.checkpointWindows) {
            out(`window #${w.position}  snapshots=${w.snapshotCount}  latest=${w.latestSnapshotId ?? "none"}`)
          }
        }
        return 0
      } finally {
        client.close()
      }
    }

    case "snapshot": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 2, 2, "snapshot requires <sessionId> <snapshotId>")
      const [sessionId, snapshotId] = f.positionals as [string, string]
      const client = await openRemoteClient(inputs)
      try {
        const res = await client.rpc("session.checkpointWindows.snapshot", { sessionId, snapshotId })
        outJson(res)
        return 0
      } finally {
        client.close()
      }
    }

    case "usage": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 1, 1, "usage requires <sessionId>")
      const sessionId = f.positionals[0]!
      const client = await openRemoteClient(inputs)
      try {
        const { snapshots, usageByCallId } = await fetchSnapshotsAndUsage(client, sessionId)
        const rows = snapshots.map((s) => {
          const u = usageByCallId[s.modelCallId]?.providerUsage
          return {
            win: s.checkpointWindowPosition,
            callId: s.modelCallId,
            snapshotId: s.id,
            tools: s.toolCount,
            items: s.itemCount,
            input: u?.inputTokens ?? null,
            cached: u?.cachedTokens ?? null,
            output: u?.outputTokens ?? null,
            reasoning: u?.reasoningTokens ?? null,
          }
        })
        if (json) outJson(rows)
        else {
          for (const r of rows) {
            out(`w${r.win}  ${r.callId.slice(0, 8)}  items=${r.items}  in=${r.input ?? "-"}  cached=${r.cached ?? "-"}  out=${r.output ?? "-"}`)
          }
        }
        return 0
      } finally {
        client.close()
      }
    }

    case "log": {
      const f = parseCommandFlags(args, {
        valueFlags: ["--replay", "--after-seq"],
        boolFlags: ["--follow"],
      })
      requirePositionals(f, 1, 1, "log requires <sessionId>")
      const sessionId = f.positionals[0]!
      const replayRaw = oneValue(f, "--replay") ?? "compact"
      if (replayRaw !== "compact" && replayRaw !== "tail" && replayRaw !== "events") {
        throw new UsageError("--replay must be compact, tail, or events")
      }
      const afterSeq = parseIntFlag(f, "--after-seq", { min: 1 })
      const follow = f.booleans.has("--follow")

      const emit = (ev: SessionEvent) => {
        if (json) process.stdout.write(`${JSON.stringify(ev)}\n`)
        else {
          const line = formatEventLine(ev)
          if (line !== null) out(line)
        }
      }

      let doneResolve: (() => void) | null = null
      const donePromise = new Promise<void>((resolve) => {
        doneResolve = resolve
      })
      let targetLastSeq: number | null = null
      let highestSeenSeq = 0
      const maybeFinishReplay = () => {
        if (!follow && replayRaw === "events" && targetLastSeq !== null && highestSeenSeq >= targetLastSeq) {
          doneResolve?.()
        }
      }
      const client = await openRemoteClient(inputs, {
        handlers: {
          onEvent: (ev) => {
            if (ev.seq > highestSeenSeq) highestSeenSeq = ev.seq
            emit(ev)
            maybeFinishReplay()
          },
          onClose: () => doneResolve?.(),
        },
      })
      const stop = () => {
        client.close()
        doneResolve?.()
      }
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      try {
        const sub = await client.rpc("session.subscribe", {
          sessionId,
          replay: replayRaw,
          ...(afterSeq === undefined ? {} : { afterSeq }),
        })
        targetLastSeq = sub.session.lastSeq
        for (const ev of sub.events ?? []) {
          if (ev.seq > highestSeenSeq) highestSeenSeq = ev.seq
          emit(ev)
        }
        maybeFinishReplay()
        if (follow || (replayRaw === "events" && targetLastSeq > Math.max(highestSeenSeq, afterSeq ?? 0))) {
          await donePromise
        }
        return 0
      } finally {
        process.off("SIGINT", stop)
        process.off("SIGTERM", stop)
        client.close()
      }
    }

    case "grants": {
      const f = parseCommandFlags(args, {})
      const [sessionId, sub = "list", title, posRaw] = f.positionals
      if (sessionId === undefined) throw new UsageError("grants requires <sessionId> [list | revoke <title> <pos> | clear <title>]")
      let position = 0
      if (sub === "list") {
        requirePositionals(f, 1, 2, "grants list takes only <sessionId> [list]")
      } else if (sub === "revoke") {
        requirePositionals(f, 4, 4, "grants revoke requires <sessionId> revoke <title> <position>")
        if (title === undefined || posRaw === undefined || !/^[1-9]\d*$/.test(posRaw) || !Number.isSafeInteger(Number(posRaw))) {
          throw new UsageError("grants revoke requires <sessionId> revoke <title> <position> with a positive integer position")
        }
        position = Number(posRaw)
      } else if (sub === "clear") {
        requirePositionals(f, 3, 3, "grants clear requires <sessionId> clear <title>")
      } else {
        throw new UsageError(`unknown grants subcommand: ${sub}`)
      }
      const client = await openRemoteClient(inputs)
      try {
        if (sub === "list") {
          const res = await client.rpc("session.grants.list", { sessionId })
          if (json) outJson(res)
          else out(formatGrants(res.grants))
          return 0
        }
        if (sub === "revoke") {
          const res = await client.rpc("session.grants.revoke", { sessionId, title: title!, position })
          if (json) outJson(res)
          else out(res.revoked ? `revoked grant #${position}` : `grant #${position} not found`)
          return 0
        }
        const res = await client.rpc("session.grants.clear", { sessionId, title: title! })
        if (json) outJson(res)
        else out(`cleared ${res.cleared} grant(s) for ${title}`)
        return 0
      } finally {
        client.close()
      }
    }

    case "exec": {
      const f = parseCommandFlags(args, {
        valueFlags: [
          "--session",
          "--mode",
          "--file",
          "--attach",
          "--title",
          "--model",
          "--effort",
          "--temperature",
          "--max-window",
          "--name",
          "--auto-approve",
          "--on-question",
          "--timeout",
          "--max-retries",
          "--out",
          "--harness-bin",
        ],
        boolFlags: ["--stdin", "--local"],
      })
      const prompt = await resolveTextInput(f, 0)
      const attachPaths = allValues(f, "--attach")
      if (prompt === "" && attachPaths.length === 0) {
        throw new UsageError("exec requires a prompt (--file, --stdin, or positional text) or --attach <path>")
      }
      const existingSessionId = oneValue(f, "--session")
      const modeRaw = oneValue(f, "--mode")
      if (modeRaw !== undefined && modeRaw !== "steer" && modeRaw !== "queue") {
        throw new UsageError(`--mode must be steer or queue, got ${JSON.stringify(modeRaw)}`)
      }
      if (modeRaw !== undefined && existingSessionId === undefined) {
        throw new UsageError("--mode requires --session <sessionId>")
      }
      const name = oneValue(f, "--name")
      if (name !== undefined && existingSessionId !== undefined) {
        throw new UsageError("--name cannot be combined with --session <sessionId>")
      }
      const local = f.booleans.has("--local")
      const harnessBinFlag = oneValue(f, "--harness-bin")
      if (harnessBinFlag !== undefined && !isAbsolute(harnessBinFlag)) {
        throw new UsageError("--harness-bin must be an absolute path")
      }
      const harnessBin = harnessBinFlag ?? inputs.cliHarnessBin
      const selection =
        existingSessionId === undefined
          ? buildSelectionPatch(f, {
              model: inputs.cliDefaultModel,
              title: inputs.cliDefaultTitle,
              maxCheckpointWindowSize: inputs.cliMaxCheckpointWindowSize,
            })
          : buildSelectionPatch(f)
      const autoApprove = parseAutoApprove(oneValue(f, "--auto-approve")) ?? "reject"
      const onQuestion = parseOnQuestion(oneValue(f, "--on-question")) ?? "skip"
      const timeoutSec = parseIntFlag(f, "--timeout", { min: 1 }) ?? 3600
      const maxRetries = parseIntFlag(f, "--max-retries", { min: 0 }) ?? 4
      const outDir = oneValue(f, "--out")

      let localHandle: Awaited<ReturnType<typeof startLocalHarnessServer>> | null = null
      let client: AsheClient | null = null
      const driver = createSessionDriver({
        jsonMode: json,
        autoApprove,
        onQuestion,
        interactive: false,
        ...(outDir === undefined ? {} : { outDir }),
      })

      let waitingForIdle = false
      let shuttingDown = false
      const shutdown = () => {
        if (shuttingDown || !waitingForIdle) {
          driver.abort("interrupted")
          client?.close()
          void localHandle?.stop()
          return
        }
        shuttingDown = true
        driver.abort("interrupted")
      }
      process.on("SIGINT", shutdown)
      process.on("SIGTERM", shutdown)

      try {
        let wsUrl: string
        let token: string
        if (local) {
          localHandle = await startLocalHarnessServer({
            harnessBin,
            home: inputs.home,
          })
          wsUrl = localHandle.wsUrl
          token = localHandle.token
        } else {
          wsUrl = requireServerUrl(inputs)
          token = await resolveAuthToken(inputs, wsUrl)
        }

        client = new AsheClient(wsUrl, driver.handlers)
        await client.connect(token, [PERMISSION_ACTION, QUESTIONS_ACTION])

        let sessionId: string
        if (existingSessionId !== undefined) {
          sessionId = existingSessionId
        } else {
          const created = await client.rpc("session.create", selection === undefined ? {} : { selection })
          sessionId = created.session.id
          if (name !== undefined) {
            await client.rpc("session.setTitle", { sessionId, title: name })
          }
        }
        driver.bind(client, sessionId)
        const sub = await client.rpc("session.subscribe", { sessionId, replay: "compact" })
        driver.applyReplay(sub.events ?? [])
        const attachments = await uploadAttachments(client, attachPaths)

        await client.rpc("session.input", {
          sessionId,
          text: prompt,
          submissionId: crypto.randomUUID(),
          ...(modeRaw === undefined ? {} : { mode: modeRaw }),
          ...(existingSessionId !== undefined && selection !== undefined ? { selection } : {}),
          ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
        })

        waitingForIdle = true
        const result = await driver.waitToIdle(timeoutSec, maxRetries)
        if (result.finalError !== null) {
          process.stderr.write(`aa: exec failed: ${result.finalError}\n`)
          return 1
        }
        return 0
      } finally {
        waitingForIdle = false
        process.off("SIGINT", shutdown)
        process.off("SIGTERM", shutdown)
        client?.close()
        if (localHandle !== null) await localHandle.stop()
      }
    }

    case "acp": {
      const f = parseCommandFlags(args, {
        valueFlags: [
          "--title",
          "--model",
          "--effort",
          "--temperature",
          "--max-window",
          "--auto-approve",
          "--on-question",
          "--timeout",
          "--max-retries",
          "--out",
          "--harness-bin",
        ],
        boolFlags: ["--local"],
      })
      requirePositionals(f, 0, 0, "acp takes no positional arguments")
      const local = f.booleans.has("--local")
      const harnessBinFlag = oneValue(f, "--harness-bin")
      if (harnessBinFlag !== undefined && !isAbsolute(harnessBinFlag)) {
        throw new UsageError("--harness-bin must be an absolute path")
      }
      const harnessBin = harnessBinFlag ?? inputs.cliHarnessBin
      const defaultSelection = buildSelectionPatch(f, {
        model: inputs.cliDefaultModel,
        title: inputs.cliDefaultTitle,
        maxCheckpointWindowSize: inputs.cliMaxCheckpointWindowSize,
      })
      const permissionPolicy = parseAcpPermissionPolicy(oneValue(f, "--auto-approve"))
      const questionPolicy = parseAcpQuestionPolicy(oneValue(f, "--on-question"))
      const turnTimeoutSec = parseIntFlag(f, "--timeout", { min: 1 }) ?? 3600
      const maxConsecutiveRetries = parseIntFlag(f, "--max-retries", { min: 0 }) ?? 4
      const outDir = oneValue(f, "--out")
      if (outDir !== undefined) mkdirSync(outDir, { recursive: true })

      let localHandle: Awaited<ReturnType<typeof startLocalHarnessServer>> | null = null
      let client: AsheClient | null = null
      let activeConnection: { close: () => void } | null = null
      const listenerSet = new Set<AcpHarnessListeners>()
      let primaryExportSessionId: string | null = null
      let shuttingDown = false
      const shutdown = () => {
        if (shuttingDown) return
        shuttingDown = true
        activeConnection?.close()
      }
      process.on("SIGINT", shutdown)
      process.on("SIGTERM", shutdown)

      try {
        let wsUrl: string
        let token: string
        if (local) {
          localHandle = await startLocalHarnessServer({
            harnessBin,
            home: inputs.home,
          })
          wsUrl = localHandle.wsUrl
          token = localHandle.token
        } else {
          wsUrl = requireServerUrl(inputs)
          token = await resolveAuthToken(inputs, wsUrl)
        }
        if (shuttingDown) return 0

        client = new AsheClient(wsUrl, {
          onEvent: (ev) => {
            for (const listener of listenerSet) listener.onEvent(ev)
          },
          onAction: (action) => {
            for (const listener of listenerSet) listener.onAction(action)
          },
          onActionCancel: (notice) => {
            for (const listener of listenerSet) listener.onActionCancel(notice)
          },
          onClose: (code, reason) => {
            for (const listener of listenerSet) listener.onClose(code, reason)
          },
        })
        await client.connect(token, [PERMISSION_ACTION, QUESTIONS_ACTION])
        if (shuttingDown) return 0

        const activeClient = client
        const port: AcpHarnessPort = {
          get connected() {
            return activeClient.connected
          },
          rpc: (method, params, timeoutMs) => activeClient.rpc(method, params, timeoutMs),
          uploadAttachment: (draftId, attachment) => uploadAttachmentBytes(activeClient, draftId, attachment),
          subscribeListeners(listeners) {
            listenerSet.add(listeners)
            return () => {
              listenerSet.delete(listeners)
            }
          },
          ...(outDir === undefined
            ? {}
            : {
                async exportSessionArtifacts(sessionId, events, meta) {
                  if (primaryExportSessionId === null) primaryExportSessionId = sessionId
                  const targetDir = primaryExportSessionId === sessionId ? outDir : join(outDir, sessionId)
                  mkdirSync(targetDir, { recursive: true })
                  writeFileSync(
                    join(targetDir, "events.jsonl"),
                    events.length === 0 ? "" : `${events.map((ev) => JSON.stringify(ev)).join("\n")}\n`,
                  )
                  if (activeClient.connected) {
                    const [observe, timelines, windows, snapUsage] = await Promise.all([
                      activeClient.rpc("session.observe", { sessionId }).catch(() => null),
                      activeClient.rpc("session.timelines.get", { sessionId }).catch(() => null),
                      activeClient.rpc("session.checkpointWindows.list", { sessionId }).catch(() => null),
                      fetchSnapshotsAndUsage(activeClient, sessionId, { includeSamples: true }).catch(() => null),
                    ])
                    if (observe !== null) writeFileSync(join(targetDir, "observe.json"), `${JSON.stringify(observe, null, 2)}\n`)
                    if (timelines !== null) writeFileSync(join(targetDir, "timelines.json"), `${JSON.stringify(timelines, null, 2)}\n`)
                    if (windows !== null) writeFileSync(join(targetDir, "windows.json"), `${JSON.stringify(windows, null, 2)}\n`)
                    if (snapUsage !== null) {
                      writeFileSync(join(targetDir, "snapshots.json"), `${JSON.stringify(snapUsage.snapshots, null, 2)}\n`)
                      writeFileSync(join(targetDir, "usage.json"), `${JSON.stringify(snapUsage.usageByCallId, null, 2)}\n`)
                      writeFileSync(
                        join(targetDir, "sampled-snapshots.json"),
                        `${JSON.stringify(snapUsage.sampledSnapshots, null, 2)}\n`,
                      )
                    }
                  }
                  writeFileSync(join(targetDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`)
                },
              }),
        }

        const runtime = createAcpAgent({
          port,
          version: revision,
          ...(defaultSelection === undefined ? {} : { defaultSelection }),
          permissionPolicy,
          questionPolicy,
          turnTimeoutSec,
          retry: { maxConsecutiveRetries },
          onDiagnostic: (msg) => process.stderr.write(`aa acp: ${msg}\n`),
        })

        const inputStream = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>
        const outputStream = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>
        const connection = runtime.app.connect(ndJsonStream(outputStream, inputStream))
        activeConnection = connection
        if (shuttingDown) connection.close()

        try {
          await connection.closed
        } finally {
          activeConnection = null
          await runtime.dispose()
        }
        return 0
      } finally {
        process.off("SIGINT", shutdown)
        process.off("SIGTERM", shutdown)
        client?.close()
        if (localHandle !== null) await localHandle.stop()
      }
    }

    case "rpc": {
      const f = parseCommandFlags(args, {})
      requirePositionals(f, 1, 2, "rpc requires <method> [jsonParams]")
      const [method, paramsJson] = f.positionals as [string, string | undefined]
      if (!(methodNames as ReadonlyArray<string>).includes(method)) {
        throw new UsageError(`unknown protocol method ${JSON.stringify(method)}`)
      }
      let params: unknown = {}
      if (paramsJson !== undefined) {
        try {
          params = JSON.parse(paramsJson)
        } catch {
          throw new UsageError("rpc params must be valid JSON")
        }
      }
      const client = await openRemoteClient(inputs)
      try {
        const res = await client.rawRpc(method as MethodName, params)
        outJson(res)
        return 0
      } finally {
        client.close()
      }
    }

    default:
      throw new UsageError(`unknown command ${JSON.stringify(cmd)}`)
  }
}

export const main = async (argv: ReadonlyArray<string> = process.argv.slice(2)): Promise<number> => {
  try {
    return await runCommand(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`aa: ${error.message}\n\n${USAGE}`)
      return error.code
    }
    if (error instanceof InputValidationError) {
      process.stderr.write(`aa: ${error.message}\n`)
      return error.code
    }
    process.stderr.write(`aa: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (import.meta.main) {
  process.exit(await main())
}
