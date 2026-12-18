import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createAcpAgent,
  ndJsonStream,
  type AcpActionRequest,
  type AcpHarnessListeners,
  type AcpHarnessPort,
} from "@ashe-agent/acp"
import { QUESTIONS_ACTION, type SessionEvent } from "@ashe-agent/protocol"
import { runCli } from "../src/cli.ts"
import {
  buildAtifTrajectory,
  drainStream,
  loadRunDirScorecards,
  loadScorecardFromDir,
  readFirstWsUrl,
  runAcpEval,
} from "../src/index.ts"

const compAuth = (sessionId: string) =>
  ({ sessionId, title: "untitled", model: { id: "harbor/m1", temperature: null, reasoningEffort: null } }) as const

const writeTrial = (trialDir: string, opts: { readonly taskName: string; readonly reward: number; readonly sessionId: string }) => {
  const outDir = join(trialDir, "agent", "ashe-agent")
  mkdirSync(outDir, { recursive: true })
  writeFileSync(
    join(outDir, "events.jsonl"),
    [
      JSON.stringify({
        sessionId: opts.sessionId,
        seq: 1,
        timestamp: 1_700_000_000_000,
        event: {
          type: "ITEM_COMPLETED",
          item: {
            id: "i1",
            contentId: "c-i1",
            position: 1,
            turnId: "r1",
            authorship: compAuth(opts.sessionId),
            ownership: { kind: "local" },
            createdAt: 1_700_000_000_000,
            kind: "user",
            inputId: "i1",
            sender: { kind: "token", tokenId: "tok-1", name: "eval" },
            parts: [{ kind: "text", text: "solve" }],
          },
        },
      }),
      JSON.stringify({
        sessionId: opts.sessionId,
        seq: 2,
        timestamp: 1_700_000_001_000,
        event: { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "c1", ordinal: 1 },
      }),
      JSON.stringify({
        sessionId: opts.sessionId,
        seq: 3,
        timestamp: 1_700_000_001_100,
        event: { type: "ITEM_DELTA", modelCallId: "c1", itemId: "m1", field: "text", delta: "ok" },
      }),
    ].join("\n") + "\n",
  )
  writeFileSync(
    join(outDir, "observe.json"),
    JSON.stringify({
      sessionId: opts.sessionId,
      selection: { title: "untitled", model: { id: "harbor/m1", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
      checkpointWindow: { position: 1, checkpointWindowSize: 1000, maxCheckpointWindowSize: 254_000, reserve: 40_000, latestSnapshotId: null },
      execution: { activity: "idle" },
    }),
  )
  writeFileSync(join(outDir, "timelines.json"), JSON.stringify({ primaryTimeline: [], secondaryTimelines: [], trimmedOpenCount: 0 }))
  writeFileSync(join(outDir, "windows.json"), JSON.stringify({ checkpointWindows: [{ position: 1 }], latestSnapshotId: null }))
  writeFileSync(join(outDir, "snapshots.json"), JSON.stringify([{ modelCallId: "c1", toolCount: 29, checkpointWindowPosition: 1 }]))
  writeFileSync(
    join(outDir, "usage.json"),
    JSON.stringify({
      c1: { modelCallId: "c1", providerUsage: { inputTokens: 1000, cachedTokens: 500, outputTokens: 25, reasoningTokens: null, totalTokens: 1025 } },
    }),
  )
  writeFileSync(join(outDir, "meta.json"), JSON.stringify({ sessionId: opts.sessionId, elapsedSec: 3, retries: 0, error: null }))
  writeFileSync(join(trialDir, "result.json"), JSON.stringify({ task_name: opts.taskName, verifier_result: { rewards: { reward: opts.reward } } }))
}

describe("@ashe-agent/eval CLI and Harbor directory loaders", () => {
  test("render-config, export-atif, and scorecard subcommands work end-to-end", async () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-eval-component-"))
    try {
      const jobA = join(root, "job-a")
      const jobB = join(root, "job-b")
      writeTrial(join(jobA, "trial-1"), { taskName: "task-one", reward: 0, sessionId: "s-a1" })
      writeTrial(join(jobA, "trial-2"), { taskName: "task-one", reward: 1, sessionId: "s-a2" })
      writeTrial(join(jobB, "trial-1"), { taskName: "task-one", reward: 1, sessionId: "s-b1" })
      writeTrial(join(jobB, "trial-2"), { taskName: "task-one", reward: 1, sessionId: "s-b2" })

      let renderedOut = ""
      const rcRender = await runCli(["render-config"], {
        stdin: async () =>
          JSON.stringify({
            baseUrl: "http://127.0.0.1:8080/v1",
            apiKeyFile: "/key",
            upstreamModel: "m1",
            mcpServers: [{ name: "jira", transport: "http", url: "https://mcp.example.test" }],
            mcpHeaders: { jira: { Authorization: "Bearer tok" } },
          }),
        stdout: (text) => {
          renderedOut += text
        },
      })
      expect(rcRender).toBe(0)
      const rendered = JSON.parse(renderedOut) as { mcpHeaderFiles: Record<string, string> }
      expect(Object.values(rendered.mcpHeaderFiles)).toEqual(["Authorization: Bearer tok"])

      const { trajectory, usage } = buildAtifTrajectory(join(jobA, "trial-1", "agent", "ashe-agent"), { agentVersion: "rev1" })
      expect(trajectory?.session_id).toBe("s-a1")
      expect(usage.inputTokens).toBe(1000)

      let atifOut = ""
      const rcAtif = await runCli(["export-atif", "--dir", join(jobA, "trial-1", "agent", "ashe-agent"), "--agent-version", "rev1"], {
        stdout: (text) => {
          atifOut += text
        },
      })
      expect(rcAtif).toBe(0)
      expect(JSON.parse(atifOut).trajectory.schema_version).toBe("ATIF-v1.8")

      const card = loadScorecardFromDir(join(jobB, "trial-1"))
      expect(card.taskId).toBe("task-one")
      expect(card.maxCheckpointWindowSize).toBe(254_000)
      expect(loadRunDirScorecards(jobA)).toHaveLength(2)

      let dirOut = ""
      const rcWrite = await runCli(["scorecard", "--dir", join(jobB, "trial-1"), "--write", "--json"], {
        stdout: (text) => {
          dirOut += text
        },
      })
      expect(rcWrite).toBe(0)
      expect(existsSync(join(jobB, "trial-1", "agent", "ashe-agent", "scorecard.json"))).toBe(true)
      expect(JSON.parse(readFileSync(join(jobB, "trial-1", "agent", "ashe-agent", "scorecard.json"), "utf8")).sessionId).toBe("s-b1")
      expect(JSON.parse(dirOut).taskId).toBe("task-one")

      let compareOut = ""
      const rcCompare = await runCli(["scorecard", "--compare", jobA, jobB], {
        stdout: (text) => {
          compareOut += text
        },
      })
      expect(rcCompare).toBe(0)
      expect(compareOut).toContain("1/2 (avg 0.5) -> 2/2 (avg 1)")

      // --dir auto-detects a multi-trial Harbor job directory and rejects --write on it
      let jobDirOut = ""
      const rcJobDir = await runCli(["scorecard", "--dir", jobA], {
        stdout: (text) => {
          jobDirOut += text
        },
      })
      expect(rcJobDir).toBe(0)
      expect(jobDirOut).toContain("FAIL (0)")
      expect(jobDirOut).toContain("PASS (1)")

      let errOut = ""
      const rcJobDirWrite = await runCli(["scorecard", "--dir", jobA, "--write"], {
        stderr: (text) => {
          errOut += text
        },
      })
      expect(rcJobDirWrite).toBe(2)
      expect(errOut).toContain("single trial")

      // Harbor MultiStepTrial layout (<trial>/steps/<step>/agent/ashe-agent/) resolves latest step cleanly
      const multiJob = join(root, "job-multistep")
      const multiTrial = join(multiJob, "trial-multi")
      writeTrial(join(multiTrial, "steps", "turn1"), { taskName: "multi-task", reward: 0, sessionId: "s-m1" })
      writeTrial(join(multiTrial, "steps", "turn2"), { taskName: "multi-task", reward: 1, sessionId: "s-m2" })
      // Give turn2 a larger events.jsonl so it represents the cumulative resumed session
      writeFileSync(
        join(multiTrial, "steps", "turn2", "agent", "ashe-agent", "events.jsonl"),
        readFileSync(join(multiTrial, "steps", "turn2", "agent", "ashe-agent", "events.jsonl"), "utf8") +
          JSON.stringify({
            sessionId: "s-m2",
            seq: 4,
            timestamp: 1_700_000_002_000,
            event: {
              type: "ITEM_COMPLETED",
              item: {
                id: "i2",
                contentId: "c-i2",
                position: 2,
                turnId: "r2",
                authorship: compAuth("s-m2"),
                ownership: { kind: "local" },
                createdAt: 1_700_000_002_000,
                kind: "user",
                inputId: "i2",
                sender: { kind: "token", tokenId: "tok-1", name: "eval" },
                parts: [{ kind: "text", text: "turn 2" }],
              },
            },
          }) +
          "\n",
      )
      writeFileSync(join(multiTrial, "result.json"), JSON.stringify({ task_name: "multi-task", verifier_result: { rewards: { reward: 1 } } }))
      const multiCards = loadRunDirScorecards(multiJob)
      expect(multiCards).toHaveLength(1)
      expect(multiCards[0]?.taskId).toBe("multi-task")
      expect(multiCards[0]?.sessionId).toBe("s-m2")
      expect(multiCards[0]?.interactive.userTurns).toBe(2)
      const rcMultiWrite = await runCli(["scorecard", "--dir", multiTrial, "--write", "--json"], { stdout: () => {} })
      expect(rcMultiWrite).toBe(0)
      expect(existsSync(join(multiTrial, "steps", "turn2", "agent", "ashe-agent", "scorecard.json"))).toBe(true)

      // acp-run rejects missing required flags cleanly
      let acpErr = ""
      const rcAcpMissing = await runCli(["acp-run"], {
        stderr: (text) => {
          acpErr += text
        },
      })
      expect(rcAcpMissing).toBe(2)
      expect(acpErr).toContain("--scenario")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("runAcpEval drives multi-turn ACP over ndJsonStream, handles clarifications, checks artifact trail, and runs fork probes", async () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-acp-eval-comp-"))
    const outDir = join(root, "out")
    const workDir = join(root, "work")
    mkdirSync(workDir, { recursive: true })

    try {
      let listeners: AcpHarnessListeners | null = null
      let seq = 0
      let inputCount = 0
      let awaitingQuestionCompletion = false
      const sessionId = "sess-eval-1"
      const emit = (event: SessionEvent["event"]) => {
        seq += 1
        listeners?.onEvent({ sessionId, seq, timestamp: 1_700_000_000_000 + seq * 100, event })
      }

      const fakePort: AcpHarnessPort = {
        connected: true,
        subscribeListeners(l) {
          listeners = l
          return () => {
            if (listeners === l) listeners = null
          }
        },
        async exportSessionArtifacts(sid, events, meta) {
          mkdirSync(outDir, { recursive: true })
          writeFileSync(join(outDir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`)
          writeFileSync(
            join(outDir, "observe.json"),
            JSON.stringify({
              sessionId: sid,
              checkpointWindow: { position: 2, checkpointWindowSize: 2000, maxCheckpointWindowSize: 256_000, reserve: 40_000, latestSnapshotId: null },
              execution: { activity: "idle" },
            }),
          )
          writeFileSync(
            join(outDir, "timelines.json"),
            JSON.stringify({
              currentCheckpointWindowPosition: 2,
              primaryTimeline: [
                { number: 1, kind: "decision", rendered: "Switched format in src/format.ts to JSONL", checkpointWindowPosition: 1, createdInCurrentCheckpointWindow: false, resolvedBy: null },
              ],
              secondaryTimelines: [],
              trimmedOpenCount: 0,
            }),
          )
          writeFileSync(join(outDir, "windows.json"), JSON.stringify({ checkpointWindows: [{ position: 1 }, { position: 2 }] }))
          writeFileSync(join(outDir, "snapshots.json"), JSON.stringify([]))
          writeFileSync(join(outDir, "usage.json"), JSON.stringify({}))
          writeFileSync(join(outDir, "meta.json"), JSON.stringify(meta))
        },
        async rpc(method: string, params: Record<string, unknown>): Promise<any> {
          if (method === "session.create") return { session: { id: sessionId } }
          if (method === "session.subscribe") return { events: [] }
          if (method === "session.unsubscribe") return {}
          if (method === "session.observe") {
            return {
              sessionId,
              selection: { title: "untitled", model: { id: "harbor/m1", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: 256_000 },
              checkpointWindow: { position: 2, checkpointWindowSize: 2000, maxCheckpointWindowSize: 256_000, reserve: 40_000, latestSnapshotId: null },
              providerUsage: {
                inputTokens: 1000,
                cachedTokens: 400,
                cacheMeasuredInputTokens: 1000,
                outputTokens: 100,
                reasoningTokens: null,
                modelCalls: 2,
                rewindCount: 0,
              },
              execution: { activity: "idle", activeWorkflow: "none", activeTurnId: null, canRetry: false },
              pending: [],
              pendingActions: [],
            }
          }
          if (method === "session.input") {
            inputCount += 1
            const mode = (params.mode as "queue" | "steer") ?? "queue"
            if (mode === "steer") {
              emit({
                type: "INPUT_WAITING",
                inputId: `in-${inputCount}`,
                text: String(params.text ?? ""),
                mode: "steer",
                sender: { kind: "token", tokenId: "tok-1", name: "eval" },
              })
            }
            emit({
              type: "ITEM_COMPLETED",
              item: {
                id: `in-${inputCount}`,
                contentId: `c-in-${inputCount}`,
                position: inputCount,
                turnId: `r${inputCount}`,
                authorship: compAuth(sessionId),
                ownership: { kind: "local" },
                createdAt: 1_700_000_000_000 + inputCount,
                kind: "user",
                inputId: `in-${inputCount}`,
                sender: { kind: "token", tokenId: "tok-1", name: "eval" },
                parts: [{ kind: "text", text: String(params.text ?? "") }],
              },
            })
            if (inputCount === 1) {
              // Turn 1 asks a clarifying question via QUESTIONS_ACTION
              awaitingQuestionCompletion = true
              const action: AcpActionRequest = {
                actionId: "q-1",
                sessionId,
                name: QUESTIONS_ACTION,
                arguments: {
                  questions: [{ id: "fmt", header: "Format", question: "JSONL or CSV?", options: [{ label: "JSONL", description: "Line-delimited JSON" }] }],
                },
              }
              queueMicrotask(() => listeners?.onAction(action))
            } else if (inputCount === 2) {
              // Clarification answer triggers steered completion
              queueMicrotask(() => {
                emit({
                  type: "ITEM_STARTED",
                  item: {
                    id: "m1",
                    contentId: null,
                    position: null,
                    turnId: "r1",
                    authorship: compAuth(sessionId),
                    ownership: { kind: "local" },
                    createdAt: 1_700_000_001_000,
                    kind: "assistant",
                    modelCallId: "c1",
                    parts: [],
                  },
                })
                emit({ type: "ITEM_DELTA", modelCallId: "c1", itemId: "m1", field: "text", delta: "Implemented JSONL in src/format.ts." })
                emit({ type: "TURN_FINISHED", sessionId, runId: "r1", outcome: { type: "success" } })
              })
            } else {
              // Turn 2 runs a tool call and finishes
              queueMicrotask(() => {
                emit({
                  type: "ITEM_STARTED",
                  item: {
                    id: "it-tc1",
                    contentId: null,
                    position: null,
                    turnId: "r2",
                    authorship: compAuth(sessionId),
                    ownership: { kind: "local" },
                    createdAt: 1_700_000_002_000,
                    kind: "tool",
                    tool: {
                      id: "tc1",
                      modelCallId: "c2",
                      providerCallId: "tc1",
                      parentInvocationId: null,
                      name: "shell_command",
                      arguments: { id: "a-tc1", kind: "structured", value: "" },
                      startedAt: null,
                      settledAt: null,
                      outcome: null,
                      result: null,
                      captures: [],
                    },
                  },
                })
                emit({
                  type: "ITEM_COMPLETED",
                  item: {
                    id: "it-tc1",
                    contentId: "c-tc1",
                    position: 4,
                    turnId: "r2",
                    authorship: compAuth(sessionId),
                    ownership: { kind: "local" },
                    createdAt: 1_700_000_002_100,
                    kind: "tool",
                    tool: {
                      id: "tc1",
                      modelCallId: "c2",
                      providerCallId: "tc1",
                      parentInvocationId: null,
                      name: "shell_command",
                      arguments: { id: "a-tc1", kind: "structured", value: {} },
                      startedAt: 1_700_000_002_000,
                      settledAt: 1_700_000_002_100,
                      outcome: "success",
                      result: { content: [{ id: "rt-1", kind: "text", text: "ok" }], structured: null },
                      captures: [],
                    },
                  },
                })
                emit({
                  type: "ITEM_STARTED",
                  item: {
                    id: "m2",
                    contentId: null,
                    position: null,
                    turnId: "r2",
                    authorship: compAuth(sessionId),
                    ownership: { kind: "local" },
                    createdAt: 1_700_000_002_200,
                    kind: "assistant",
                    modelCallId: "c2",
                    parts: [],
                  },
                })
                emit({ type: "ITEM_DELTA", modelCallId: "c2", itemId: "m2", field: "text", delta: "Verified tests pass." })
                emit({ type: "TURN_FINISHED", sessionId, runId: "r2", outcome: { type: "success" } })
              })
            }
            return { inputId: `in-${inputCount}`, receipt: { disposition: "admitted" } }
          }
          if (method === "action.complete") {
            awaitingQuestionCompletion = false
            return { ok: true }
          }
          throw new Error(`unexpected rpc ${method}`)
        },
      }

      const runtime = createAcpAgent({ port: fakePort, version: "test", permissionPolicy: "always", questionPolicy: "surface" })
      const c2a = new TransformStream<Uint8Array, Uint8Array>()
      const a2c = new TransformStream<Uint8Array, Uint8Array>()
      const agentConn = runtime.app.connect(ndJsonStream(a2c.writable, c2a.readable))

      const report = await runAcpEval({
        scenario: {
          id: "scripted-clarify-and-probe",
          cwd: workDir,
          turns: [
            { id: "design", prompt: "Implement output formatter", clarificationReplies: ["Use JSONL"] },
            { id: "verify", prompt: "Run tests", expectMinWindow: 2 },
          ],
          verifyCommand: "true",
          checkArtifactTrail: true,
          forkProbes: [
            { id: "recall-format", prompt: "What format did we choose?", maxToolCalls: 0, mustInclude: ["JSONL"], mustExclude: ["CSV"] },
          ],
        },
        outDir,
        connectAcp: async () => ({
          stream: ndJsonStream(c2a.writable, a2c.readable),
          async close() {
            agentConn.close()
            await runtime.dispose()
            return 0
          },
        }),
        runVerifyCommand: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "" }),
        collectModifiedFiles: async () => ["src/format.ts"],
        runForkProbe: async ({ sessionId: sid, probe }) => ({
          forkedSessionId: `${sid}-fork-${probe.id}`,
          reply: "We selected JSONL for the formatter.",
          exitCode: 0,
          toolCalls: 0,
        }),
      })

      expect(awaitingQuestionCompletion).toBe(false)
      expect(report.passed).toBe(true)
      expect(report.sessionId).toBe(sessionId)
      expect(report.turns).toHaveLength(2)
      expect(report.turns[0]?.clarificationsAnswered).toBe(1)
      expect(report.turns[0]?.unresolvedClarification).toBe(false)
      expect(report.turns[0]?.reply).toContain("JSONL")
      expect(report.turns[1]?.toolCalls).toEqual(["shell_command"])
      expect(report.turns[1]?.minWindowMet).toBe(true)
      expect(report.verify?.passed).toBe(true)
      expect(report.artifactTrail?.passed).toBe(true)
      expect(report.probes).toHaveLength(1)
      expect(report.probes[0]?.passed).toBe(true)
      expect(report.scorecard?.interactive.userTurns).toBe(3)
      expect(report.scorecard?.interactive.steerTurns).toBe(1)
      expect(existsSync(join(outDir, "acp-eval-report.json"))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("runAcpEval fails and halts when a surfaced clarification has no remaining clarificationReplies", async () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-acp-eval-unanswered-"))
    const outDir = join(root, "out")
    const workDir = join(root, "work")
    mkdirSync(workDir, { recursive: true })
    try {
      let listeners: AcpHarnessListeners | null = null
      let inputsSeen = 0
      const sessionId = "sess-eval-unans"
      const fakePort: AcpHarnessPort = {
        connected: true,
        subscribeListeners(l) {
          listeners = l
          return () => {
            if (listeners === l) listeners = null
          }
        },
        async exportSessionArtifacts() {},
        async rpc(method: string): Promise<any> {
          if (method === "session.create") return { session: { id: sessionId } }
          if (method === "session.subscribe" || method === "session.unsubscribe") return { events: [] }
          if (method === "session.observe") {
            return {
              sessionId,
              selection: { title: "untitled", model: { id: "harbor/m1", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: 256_000 },
              checkpointWindow: { position: 1, checkpointWindowSize: 500, maxCheckpointWindowSize: 256_000, reserve: 40_000, latestSnapshotId: null },
              providerUsage: {
                inputTokens: 100,
                cachedTokens: 0,
                cacheMeasuredInputTokens: 100,
                outputTokens: 10,
                reasoningTokens: null,
                modelCalls: 1,
                rewindCount: 0,
              },
              execution: { activity: "idle", activeWorkflow: "none", activeTurnId: null, canRetry: false },
              pending: [],
              pendingActions: [],
            }
          }
          if (method === "session.input") {
            inputsSeen += 1
            queueMicrotask(() =>
              listeners?.onAction({
                actionId: "q-unans",
                sessionId,
                name: QUESTIONS_ACTION,
                arguments: { questions: [{ id: "q1", header: "Q", question: "Which?", options: [{ label: "A", description: "A" }] }] },
              }),
            )
            return { inputId: `in-${inputsSeen}`, receipt: { disposition: "admitted" } }
          }
          if (method === "session.cancel") return {}
          throw new Error(`unexpected rpc ${method}`)
        },
      }
      const runtime = createAcpAgent({ port: fakePort, version: "test", permissionPolicy: "always", questionPolicy: "surface" })
      const c2a = new TransformStream<Uint8Array, Uint8Array>()
      const a2c = new TransformStream<Uint8Array, Uint8Array>()
      const agentConn = runtime.app.connect(ndJsonStream(a2c.writable, c2a.readable))

      const report = await runAcpEval({
        scenario: {
          id: "unanswered-clarif",
          cwd: workDir,
          turns: [
            { id: "t1", prompt: "Build something" },
            { id: "t2", prompt: "Must not be sent as accidental steer reply" },
          ],
        },
        outDir,
        connectAcp: async () => ({
          stream: ndJsonStream(c2a.writable, a2c.readable),
          async close() {
            agentConn.close()
            await runtime.dispose()
            return 0
          },
        }),
      })
      expect(report.passed).toBe(false)
      expect(report.turns).toHaveLength(1)
      expect(report.turns[0]?.unresolvedClarification).toBe(true)
      expect(inputsSeen).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("readFirstWsUrl followed by drainStream drains immediate and delayed chunks without disturbing the stream", async () => {
    const encoder = new TextEncoder()
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
    let pullCount = 0
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller
        controller.enqueue(encoder.encode("booting...\nws://127.0.0.1:43210\n"))
      },
      pull() {
        pullCount += 1
      },
    })

    const wsUrl = await readFirstWsUrl(stream, 5_000)
    expect(wsUrl).toBe("ws://127.0.0.1:43210")

    const draining = drainStream(stream)
    // Enqueue delayed subsequent stdout lines after readFirstWsUrl released its lock, then close.
    await Promise.resolve()
    controllerRef!.enqueue(encoder.encode("session log line 1\n"))
    await Promise.resolve()
    controllerRef!.enqueue(encoder.encode("session log line 2\n"))
    controllerRef!.close()

    await draining
    expect(pullCount).toBeGreaterThanOrEqual(1)
    expect(stream.locked).toBe(false)
  })
})
