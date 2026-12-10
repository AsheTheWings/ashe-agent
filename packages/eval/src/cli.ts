#!/usr/bin/env bun
/**
 * Command-line interface for `@ashe-agent/eval`:
 *   render-config  Read an AgentConfigRequest JSON object on stdin and emit RenderedAgentConfig JSON.
 *   export-atif    Convert an `aa exec --out` directory into ATIF-v1.8 JSON and token usage totals.
 *   scorecard      Compute, write, or A/B-compare compaction/context scorecards.
 *   acp-run        Run a scripted multi-turn ACP scenario and optional post-rollover `aa fork` probes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseAcpEvalScenario, runAcpEval } from "./acp-eval.ts"
import { buildAgentConfig, ConfigBuildError, type AgentConfigRequest } from "./config.ts"
import {
  compareScorecards,
  formatScorecardTable,
  loadRunDirScorecards,
  loadScorecardFromDir,
  resolveTrialOutDir,
} from "./scorecard.ts"
import { buildAtifTrajectory } from "./trajectory.ts"

const USAGE = `Usage:
  bun packages/eval/src/cli.ts render-config < request.json
  bun packages/eval/src/cli.ts export-atif --dir <out-dir> [--agent-name <name>] [--agent-version <ver>] [--default-model <id>] [--out <file>]
  bun packages/eval/src/cli.ts scorecard --dir <dir> [--task-id <id>] [--write] [--json] [--out <file>] [--mcp-server <name>...]
  bun packages/eval/src/cli.ts scorecard --job <job-dir> [--json] [--out <file>]
  bun packages/eval/src/cli.ts scorecard --compare <baseline-dir> <candidate-dir> [--out <file>]
  bun packages/eval/src/cli.ts acp-run --scenario <file.json> --out-dir <dir> [--home <dir>] [--aa-bin <path>] [--harness-bin <path>] [--model <id>] [--effort <level>] [--temperature <n>] [--max-window <n>] [--timeout <sec>] [--max-retries <n>] [--probe-timeout <sec>] [--json]
`

const readStdin = async (): Promise<string> => {
  const chunks: Array<Uint8Array> = []
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

const parseFlags = (args: ReadonlyArray<string>) => {
  const values = new Map<string, Array<string>>()
  const flags = new Set<string>()
  const positionals: Array<string> = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === "--write" || arg === "--json" || arg === "-h" || arg === "--help") {
      flags.add(arg)
    } else if (arg === "--compare") {
      const a = args[i + 1]
      const b = args[i + 2]
      if (!a || !b) throw new Error("--compare requires two directory paths")
      values.set("--compare", [a, b])
      i += 2
    } else if (arg.startsWith("--")) {
      const next = args[i + 1]
      if (next === undefined) throw new Error(`${arg} requires a value`)
      const list = values.get(arg) ?? []
      list.push(next)
      values.set(arg, list)
      i += 1
    } else {
      positionals.push(arg)
    }
  }
  return { values, flags, positionals }
}

const one = (values: Map<string, Array<string>>, key: string): string | undefined => values.get(key)?.at(-1)

export const runCli = async (
  argv: ReadonlyArray<string>,
  io: {
    readonly stdin?: () => Promise<string>
    readonly stdout?: (text: string) => void | Promise<void>
    readonly stderr?: (text: string) => void | Promise<void>
  } = {},
): Promise<number> => {
  const stdout = io.stdout ?? (async (text: string) => { await Bun.write(Bun.stdout, text) })
  const stderr = io.stderr ?? (async (text: string) => { await Bun.write(Bun.stderr, text) })
  const stdin = io.stdin ?? readStdin

  const emitOutput = async (text: string, outPath?: string) => {
    if (outPath !== undefined) writeFileSync(outPath, text)
    else await stdout(text)
  }

  const [subcommand, ...rest] = argv
  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    await stdout(USAGE)
    return 0
  }

  try {
    if (subcommand === "render-config") {
      const raw = await stdin()
      let req: AgentConfigRequest
      try {
        req = JSON.parse(raw) as AgentConfigRequest
      } catch {
        await stderr("eval: render-config stdin must be valid JSON\n")
        return 2
      }
      const rendered = buildAgentConfig(req)
      await stdout(`${JSON.stringify(rendered, null, 2)}\n`)
      return 0
    }

    if (subcommand === "export-atif") {
      const { values, flags } = parseFlags(rest)
      if (flags.has("-h") || flags.has("--help")) {
        await stdout(USAGE)
        return 0
      }
      const dir = one(values, "--dir")
      if (!dir) {
        await stderr("eval: export-atif requires --dir <out-dir>\n")
        return 2
      }
      const agentName = one(values, "--agent-name")
      const agentVersion = one(values, "--agent-version")
      const defaultModel = one(values, "--default-model")
      const outPath = one(values, "--out")
      const result = buildAtifTrajectory(dir, {
        ...(agentName === undefined ? {} : { agentName }),
        ...(agentVersion === undefined ? {} : { agentVersion }),
        ...(defaultModel === undefined ? {} : { defaultModel }),
      })
      await emitOutput(`${JSON.stringify(result, null, 2)}\n`, outPath)
      return 0
    }

    if (subcommand === "scorecard") {
      const { values, flags } = parseFlags(rest)
      if (flags.has("-h") || flags.has("--help")) {
        await stdout(USAGE)
        return 0
      }
      const dir = one(values, "--dir")
      const job = one(values, "--job")
      const compare = values.get("--compare")
      const outPath = one(values, "--out")
      const modes = [dir !== undefined, job !== undefined, compare !== undefined].filter(Boolean).length
      if (modes !== 1) {
        await stderr("eval: scorecard requires exactly one of --dir, --job, or --compare\n")
        return 2
      }

      if (dir !== undefined) {
        const directTrial = resolveTrialOutDir(dir)
        const hasSingleTrial = directTrial !== null && existsSync(join(directTrial.outDir, "events.jsonl"))
        if (!hasSingleTrial) {
          const cards = loadRunDirScorecards(dir)
          if (cards.length > 0) {
            if (flags.has("--write")) {
              await stderr("eval: --write requires a single trial or aa exec --out directory, not a multi-trial job directory\n")
              return 2
            }
            await emitOutput(
              flags.has("--json") ? `${JSON.stringify(cards, null, 2)}\n` : `${formatScorecardTable(cards)}\n`,
              outPath,
            )
            return 0
          }
        }
        const mcpServers = values.get("--mcp-server")
        const taskId = one(values, "--task-id")
        const card = loadScorecardFromDir(dir, {
          ...(taskId === undefined ? {} : { taskId }),
          ...(mcpServers === undefined ? {} : { mcpServerNames: mcpServers }),
        })
        if (flags.has("--write")) {
          const outDir = directTrial?.outDir ?? dir
          writeFileSync(join(outDir, "scorecard.json"), `${JSON.stringify(card, null, 2)}\n`)
        }
        const rendered = flags.has("--json")
          ? `${JSON.stringify(card, null, 2)}\n`
          : `${formatScorecardTable([card])}\n\n${JSON.stringify(card, null, 2)}\n`
        await emitOutput(rendered, outPath)
        return 0
      }

      if (job !== undefined) {
        const cards = loadRunDirScorecards(job)
        if (cards.length === 0) {
          await stderr("eval: no trials with events.jsonl found\n")
          return 1
        }
        await emitOutput(flags.has("--json") ? `${JSON.stringify(cards, null, 2)}\n` : `${formatScorecardTable(cards)}\n`, outPath)
        return 0
      }

      const [baselineDir, candidateDir] = compare!
      const baseline = loadRunDirScorecards(baselineDir!)
      const candidate = loadRunDirScorecards(candidateDir!)
      if (baseline.length === 0 && candidate.length === 0) {
        await stderr("eval: no trials with events.jsonl found in either directory\n")
        return 1
      }
      await emitOutput(`${compareScorecards(baseline, candidate)}\n`, outPath)
      return 0
    }

    if (subcommand === "acp-run") {
      const { values, flags } = parseFlags(rest)
      if (flags.has("-h") || flags.has("--help")) {
        await stdout(USAGE)
        return 0
      }
      const scenarioPath = one(values, "--scenario")
      const outDir = one(values, "--out-dir")
      if (!scenarioPath || !outDir) {
        await stderr("eval: acp-run requires --scenario <file.json> and --out-dir <dir>\n")
        return 2
      }
      let rawScenario: unknown
      try {
        rawScenario = JSON.parse(readFileSync(scenarioPath, "utf8"))
      } catch (err) {
        await stderr(`eval: failed to read scenario JSON ${scenarioPath}: ${err instanceof Error ? err.message : String(err)}\n`)
        return 2
      }
      const scenario = parseAcpEvalScenario(rawScenario)
      const numFlag = (key: string, integer: boolean) => {
        const raw = one(values, key)
        if (raw === undefined) return undefined
        const parsed = Number(raw)
        if (!Number.isFinite(parsed) || (integer && !Number.isInteger(parsed))) {
          throw new Error(`${key} must be a valid ${integer ? "integer" : "number"}`)
        }
        return parsed
      }
      const homeDir = one(values, "--home")
      const aaBin = one(values, "--aa-bin")
      const harnessBin = one(values, "--harness-bin")
      const model = one(values, "--model")
      const effort = one(values, "--effort")
      const temperature = numFlag("--temperature", false)
      const maxWindow = numFlag("--max-window", true)
      const timeoutSec = numFlag("--timeout", true)
      const maxRetries = numFlag("--max-retries", true)
      const probeTimeoutSec = numFlag("--probe-timeout", true)

      const report = await runAcpEval({
        scenario,
        outDir,
        ...(homeDir === undefined ? {} : { homeDir }),
        ...(aaBin === undefined ? {} : { aaBin }),
        ...(harnessBin === undefined ? {} : { harnessBin }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(temperature === undefined ? {} : { temperature }),
        ...(maxWindow === undefined ? {} : { maxWindow }),
        ...(timeoutSec === undefined ? {} : { timeoutSec }),
        ...(maxRetries === undefined ? {} : { maxRetries }),
        ...(probeTimeoutSec === undefined ? {} : { probeTimeoutSec }),
      })
      if (flags.has("--json")) {
        await stdout(`${JSON.stringify(report, null, 2)}\n`)
      } else {
        const lines: Array<string> = [
          `Scenario: ${report.scenarioId} (${report.passed ? "PASS" : "FAIL"})  session=${report.sessionId}`,
          ...report.turns.map(
            (t) =>
              `  turn ${t.id}: stop=${t.stopReason} win=${t.windowAfterTurn ?? "-"} tools=${t.toolCalls.length} clarif=${t.clarificationsAnswered} (${t.elapsedSec}s)`,
          ),
        ]
        if (report.verify !== null) {
          lines.push(`  verify: ${report.verify.passed ? "PASS" : "FAIL"} (exit ${report.verify.exitCode})`)
        }
        if (report.artifactTrail !== null) {
          lines.push(
            `  artifact-trail: ${report.artifactTrail.passed ? "PASS" : "FAIL"} (modified=${report.artifactTrail.modifiedFiles.length}, missing=${report.artifactTrail.missingFromTrail.length})`,
          )
        }
        for (const p of report.probes) {
          lines.push(
            `  probe ${p.id}: ${p.passed ? "PASS" : "FAIL"} tools=${p.toolCalls}${p.failures.length > 0 ? ` [${p.failures.join("; ")}]` : ""}`,
          )
        }
        if (report.scorecard !== null) {
          lines.push("", formatScorecardTable([report.scorecard]))
        }
        await stdout(`${lines.join("\n")}\n`)
      }
      return report.passed ? 0 : 1
    }

    await stderr(`eval: unknown subcommand ${JSON.stringify(subcommand)}\n`)
    return 2
  } catch (error) {
    if (error instanceof ConfigBuildError || error instanceof Error) {
      await stderr(`eval: ${error.message}\n`)
      return 1
    }
    throw error
  }
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2))
}
