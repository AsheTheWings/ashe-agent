import { Schema } from "effect"
import { QuestionsActionResult, type SelectionPatch } from "@ashe-agent/protocol"

export class UsageError extends Error {
  readonly code = 64
  constructor(message: string) {
    super(message)
  }
}

export interface GlobalOptions {
  readonly home?: string
  readonly config?: string
  readonly server?: string
  readonly origin?: string
  readonly tokenFile?: string
  readonly json: boolean
}

export interface ParsedInvocation {
  readonly global: GlobalOptions
  readonly command: string | null
  readonly args: ReadonlyArray<string>
  readonly help: boolean
  readonly version: boolean
}

const GLOBAL_VALUE_FLAGS = new Map<string, keyof Omit<GlobalOptions, "json">>([
  ["--home", "home"],
  ["--config", "config"],
  ["--server", "server"],
  ["--origin", "origin"],
  ["--token-file", "tokenFile"],
])

/**
 * Normalizes a server URL passed via `--server` into the canonical `/v1/ws`
 * WebSocket endpoint: `http(s)://host[:port]` becomes `ws(s)://host[:port]/v1/ws`,
 * and `ws(s)://host[:port]` without a path gains `/v1/ws`.
 */
export const normalizeServerUrl = (raw: string): string => {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UsageError(`invalid server URL: ${raw}`)
  }
  if (url.protocol === "http:") url.protocol = "ws:"
  else if (url.protocol === "https:") url.protocol = "wss:"
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new UsageError(`unsupported server URL scheme: ${url.protocol}`)
  }
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/v1/ws"
  return url.toString()
}

/**
 * Splits argv into global options, the subcommand name, and remaining
 * command-specific tokens. Stops scanning global flags after `--`.
 */
export const parseGlobalArgv = (argv: ReadonlyArray<string>): ParsedInvocation => {
  const global: {
    home?: string
    config?: string
    server?: string
    origin?: string
    tokenFile?: string
    json: boolean
  } = { json: false }
  const rest: Array<string> = []
  let passthrough = false
  let help = false
  let version = false

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (passthrough) {
      rest.push(token)
      continue
    }
    if (token === "--") {
      passthrough = true
      rest.push(token)
      continue
    }
    if (token === "--json") {
      global.json = true
      continue
    }
    if (token === "-h" || token === "--help") {
      help = true
      continue
    }
    if ((token === "--version" || token === "-V") && rest.length === 0) {
      version = true
      continue
    }
    const key = GLOBAL_VALUE_FLAGS.get(token)
    if (key !== undefined) {
      const value = argv[i + 1]
      if (value === undefined) throw new UsageError(`${token} requires a value`)
      global[key] = value
      i += 1
      continue
    }
    let matchedEquals = false
    for (const [flag, field] of GLOBAL_VALUE_FLAGS) {
      if (token.startsWith(`${flag}=`)) {
        global[field] = token.slice(flag.length + 1)
        matchedEquals = true
        break
      }
    }
    if (matchedEquals) continue
    rest.push(token)
  }

  const [first, ...tail] = rest
  if (first === "help") {
    return { global, command: tail[0] ?? null, args: tail.slice(1), help: true, version: false }
  }
  if (first === "version" && !help) {
    return { global, command: null, args: [], help: false, version: true }
  }
  return {
    global,
    command: first ?? null,
    args: tail,
    help,
    version,
  }
}

export interface ParsedFlags {
  readonly positionals: ReadonlyArray<string>
  readonly values: ReadonlyMap<string, ReadonlyArray<string>>
  readonly booleans: ReadonlySet<string>
}

export interface FlagSpec {
  readonly valueFlags?: ReadonlyArray<string>
  readonly boolFlags?: ReadonlyArray<string>
}

/** Parses subcommand-specific flags and positional arguments, rejecting unknown flags. */
export const parseCommandFlags = (args: ReadonlyArray<string>, spec: FlagSpec): ParsedFlags => {
  const valueSet = new Set(spec.valueFlags ?? [])
  const boolSet = new Set(spec.boolFlags ?? [])
  const positionals: Array<string> = []
  const values = new Map<string, Array<string>>()
  const booleans = new Set<string>()
  let passthrough = false

  const recordValue = (flag: string, value: string) => {
    const list = values.get(flag) ?? []
    list.push(value)
    values.set(flag, list)
  }

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (passthrough) {
      positionals.push(token)
      continue
    }
    if (token === "--") {
      passthrough = true
      continue
    }
    if (boolSet.has(token)) {
      booleans.add(token)
      continue
    }
    if (valueSet.has(token)) {
      const value = args[i + 1]
      if (value === undefined) throw new UsageError(`${token} requires a value`)
      recordValue(token, value)
      i += 1
      continue
    }
    if (token.startsWith("--") && token.includes("=")) {
      const eq = token.indexOf("=")
      const flag = token.slice(0, eq)
      if (valueSet.has(flag)) {
        recordValue(flag, token.slice(eq + 1))
        continue
      }
    }
    if (token.startsWith("-")) {
      throw new UsageError(`unknown option: ${token}`)
    }
    positionals.push(token)
  }

  return { positionals, values, booleans }
}

export const oneValue = (flags: ParsedFlags, name: string): string | undefined => {
  const list = flags.values.get(name)
  return list === undefined ? undefined : list.at(-1)
}

export const allValues = (flags: ParsedFlags, name: string): ReadonlyArray<string> => flags.values.get(name) ?? []

export const parseIntFlag = (flags: ParsedFlags, name: string, bounds?: { min?: number; max?: number }): number | undefined => {
  const raw = oneValue(flags, name)
  if (raw === undefined) return undefined
  if (!/^-?\d+$/.test(raw)) throw new UsageError(`${name} must be an integer, got ${JSON.stringify(raw)}`)
  const value = Number(raw)
  if (bounds?.min !== undefined && value < bounds.min) throw new UsageError(`${name} must be >= ${bounds.min}`)
  if (bounds?.max !== undefined && value > bounds.max) throw new UsageError(`${name} must be <= ${bounds.max}`)
  return value
}

export const parseNumberFlag = (flags: ParsedFlags, name: string): number | undefined => {
  const raw = oneValue(flags, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new UsageError(`${name} must be a number, got ${JSON.stringify(raw)}`)
  return value
}

export const buildSelectionPatch = (
  flags: ParsedFlags,
  defaults?: {
    readonly model?: string | null
    readonly title?: string | null
    readonly maxCheckpointWindowSize?: number | null
  },
): SelectionPatch | undefined => {
  const titleRaw = oneValue(flags, "--title")
  const modelRaw = oneValue(flags, "--model")
  const effortRaw = oneValue(flags, "--effort")
  const tempRaw = parseNumberFlag(flags, "--temperature")
  const maxWinRaw = parseIntFlag(flags, "--max-window", { min: 1 })

  const title = titleRaw !== undefined ? titleRaw : (defaults?.title ?? undefined)
  const modelId = modelRaw !== undefined ? (modelRaw === "null" ? null : modelRaw) : (defaults?.model ?? undefined)
  const effort = effortRaw !== undefined ? (effortRaw === "null" ? null : effortRaw) : undefined
  const maxWindow = maxWinRaw !== undefined ? maxWinRaw : (defaults?.maxCheckpointWindowSize ?? undefined)

  const modelPatch: {
    id?: string | null
    reasoningEffort?: string | null
    temperature?: number | null
  } = {}
  if (modelId !== undefined) modelPatch.id = modelId
  if (effort !== undefined) modelPatch.reasoningEffort = effort
  if (tempRaw !== undefined) modelPatch.temperature = tempRaw

  const patch: {
    title?: string
    model?: typeof modelPatch
    maxCheckpointWindowSize?: number | null
  } = {}
  if (title !== undefined) patch.title = title
  if (Object.keys(modelPatch).length > 0) patch.model = modelPatch
  if (maxWindow !== undefined) patch.maxCheckpointWindowSize = maxWindow

  return Object.keys(patch).length > 0 ? patch : undefined
}

/**
 * Parses question answers from `--answers-json`, `--reply-by-message`, or repeatable
 * `--answer <id>=<selection>`, `--note <id>=<text>`, and `--skip <id>` flags.
 */
export const parseQuestionResult = (flags: ParsedFlags): QuestionsActionResult => {
  const replyByMessage = flags.booleans.has("--reply-by-message")
  const jsonRaw = oneValue(flags, "--answers-json")
  const answerPairs = allValues(flags, "--answer")
  const notePairs = allValues(flags, "--note")
  const skips = allValues(flags, "--skip")

  if (replyByMessage) {
    if (jsonRaw !== undefined || answerPairs.length > 0 || notePairs.length > 0 || skips.length > 0) {
      throw new UsageError("--reply-by-message cannot be combined with --answers-json, --answer, --note, or --skip")
    }
    return { kind: "repliedByMessage" }
  }

  if (jsonRaw !== undefined) {
    if (answerPairs.length > 0 || notePairs.length > 0 || skips.length > 0) {
      throw new UsageError("--answers-json cannot be combined with --answer, --note, or --skip")
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonRaw)
    } catch {
      throw new UsageError("--answers-json must be valid JSON")
    }
    const candidate =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "kind" in parsed
        ? parsed
        : Array.isArray(parsed)
          ? { kind: "answered", answers: parsed }
          : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { answers?: unknown }).answers)
            ? { kind: "answered", answers: (parsed as { answers: unknown }).answers }
            : null
    if (candidate === null) {
      throw new UsageError("--answers-json must be an array of answers or a questions action result object")
    }
    try {
      return Schema.decodeUnknownSync(QuestionsActionResult)(candidate)
    } catch (error) {
      throw new UsageError(
        `--answers-json does not match the questions.answer schema: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  if (answerPairs.length === 0 && notePairs.length === 0 && skips.length === 0) {
    throw new UsageError("answer requires --answers-json, --reply-by-message, --answer <id>=<choice>, --note <id>=<text>, or --skip <id>")
  }

  const byId = new Map<string, { id: string; selection?: string; note?: string }>()
  const skippedIds = new Set<string>()
  const ensure = (id: string) => {
    let item = byId.get(id)
    if (item === undefined) {
      item = { id }
      byId.set(id, item)
    }
    return item
  }
  const splitPair = (pair: string, flag: string): readonly [string, string] => {
    const eq = pair.indexOf("=")
    if (eq <= 0) throw new UsageError(`${flag} expects <question-id>=<value>, got ${JSON.stringify(pair)}`)
    return [pair.slice(0, eq), pair.slice(eq + 1)]
  }

  for (const pair of answerPairs) {
    const [id, selection] = splitPair(pair, "--answer")
    ensure(id).selection = selection
  }
  for (const pair of notePairs) {
    const [id, note] = splitPair(pair, "--note")
    ensure(id).note = note
  }
  for (const id of skips) {
    if (id.trim() === "") throw new UsageError("--skip requires a non-empty question id")
    const existing = byId.get(id)
    if (existing !== undefined && (existing.selection !== undefined || existing.note !== undefined)) {
      throw new UsageError(`--skip ${id} cannot be combined with --answer or --note for the same question`)
    }
    skippedIds.add(id)
    ensure(id)
  }

  return {
    kind: "answered",
    answers: [...byId.values()].map((item) => {
      if (skippedIds.has(item.id)) return { id: item.id }
      return {
        id: item.id,
        ...(item.selection === undefined ? {} : { selection: item.selection }),
        ...(item.note === undefined ? {} : { note: item.note }),
      }
    }),
  }
}

export const USAGE = `aa — stateless CLI client for AsheAgent

usage: aa [global options] <command> [options]

global options:
  --home <dir>              Scope config, state, and local server under <dir> (ASHE_AGENT_HOME)
  --config <path>           CLI config file path (ASHE_AGENT_CLI_CONFIG_FILE)
  --server <url>            Harness WebSocket or HTTP URL (ASHE_AGENT_CLI_SERVER_URL)
  --origin <url>            Origin header for development-password sign-in (ASHE_AGENT_CLI_ORIGIN)
  --token-file <path>       Protected 0600 file holding an API token (ASHE_AGENT_CLI_TOKEN_FILE)
  --json                    Emit machine-readable JSON output
  --version                 Print aa and its build revision
  -h, --help                Show help

commands:
  exec [opts] [prompt...]   Run one prompt to completion (remote, or --local ephemeral server;
                            --session <sid> [--mode steer|queue] to continue an existing session,
                            --auto-approve once|always|reject [default: reject],
                            --on-question skip|fail [default: skip], --harness-bin <path>, --out <dir>)
  acp [opts]                Run a stable ACP v1 stdio JSON-RPC server (remote, or --local ephemeral server;
                            --auto-approve ask|once|always|reject [default: ask],
                            --on-question surface|skip|fail [default: surface], --out <dir>)
  login --password-file <p> Sign in to a development server via password exchange
  logout                    Remove saved development sign-in credentials
  check                     Validate CLI configuration and print resolved paths and server URL
  models                    List configured models and default model
  titles                    List configured titles and default title
  sessions                  List sessions
  create [opts]             Create a session
  observe <sid>             Show session state, checkpoint window, usage, and pending actions
  set-title <sid> <t|--clear> Set or clear a session title
  send <sid> [opts] [text]  Send text and/or --attach files (--wait to stream to idle)
  watch <sid> [opts]        Stream live session events and handle interactive actions
  wait <sid> [opts]         Block until idle, action, error, workflow, window_seeded, or any
  actions <sid>             List pending permissions and questions awaiting settlement
  decide <sid> <aid> <ans>  Complete a pending permission action (once|always|reject)
  answer <sid> <aid> [opts] Complete a pending question action
  fork <sid> [--turn <id>]  Fork a session at a user turn (or latest)
  rewind <sid> --turn <id>  Rewind to a user turn and rerun with optional replacement text
  cancel <sid> [--turn <id>] Cancel the active turn
  retry <sid> [opts]        Retry an idle session whose last turn ended abnormally
  history <sid> [opts]      Inspect semantic turns or entries (--revision <rev> --cursor <id>)
  timelines <sid>           Show primary and secondary timelines
  windows <sid>             List checkpoint windows and snapshots
  snapshot <sid> <snapId>   Fetch one full checkpoint window snapshot
  usage <sid>               Show per-call provider token usage
  log <sid> [opts]          Read session events from the server (--follow to stream)
  grants <sid> [subcmd]     List, revoke, or clear session approval grants
  rpc <method> [json]       Send one raw JSON-RPC method request
`
