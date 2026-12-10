import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { allBuiltinToolNames } from "@ashe-agent/harness/tools/builtin"
import { parseHeadersFile } from "@ashe-agent/harness/tools/mcp/credentials"
import type { CheckpointWindowSnapshotSummary, ModelCallUsage, SessionEvent, SessionObservation } from "@ashe-agent/protocol"
import {
  buildAgentConfig,
  buildAtifTrajectoryFromArtifacts,
  compareScorecards,
  computeScorecard,
  computeUsageTotals,
  ConfigBuildError,
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_PROVIDER_ID,
  evaluateArtifactTrail,
  evaluateProbeAssertions,
  formatMcpHeadersFile,
  formatScorecardTable,
  parseAcpEvalScenario,
  validateHttpUrl,
} from "../src/index.ts"

const ev = (timestamp: number, event: SessionEvent["event"], seq = 1, sessionId = "sess-1"): SessionEvent => ({
  sessionId,
  seq,
  timestamp,
  event,
})

describe("buildAgentConfig", () => {
  test("builds minimal schema-valid config with default settings", () => {
    const rendered = buildAgentConfig({
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKeyFile: "/installed-agent/ashe-agent-home/api-key",
      upstreamModel: "gpt-5.4",
    })
    expect(rendered.defaultModelId).toBe(`${DEFAULT_PROVIDER_ID}/gpt-5.4`)
    expect(rendered.mcpHeaderFiles).toEqual({})
    expect(rendered.config.defaultModel).toBe("harbor/gpt-5.4")
    expect(rendered.config.permission).toBe("allow")
    expect(rendered.config.tracesExporter).toBe("none")
    expect(rendered.config.metricsExporter).toBe("none")
    expect(rendered.config.logsExporter).toBe("none")
    expect(rendered.config.defaultTitle).toBeNull()
    expect(rendered.config.auxiliaryModels).toBeUndefined()
    const providers = rendered.config.providers as Record<string, { models: Record<string, Record<string, unknown>> }>
    const model = providers.harbor!.models["gpt-5.4"]!
    expect(model.limit).toEqual({ context: DEFAULT_CONTEXT_LIMIT })
    expect(model.capabilities).toEqual({ input: ["text", "image"] })
  })

  test("renders tuning, auxiliaryModels, skills, stdio/http MCP servers, and Name: value header files", () => {
    const rendered = buildAgentConfig({
      baseUrl: "https://api.example.test/v1",
      apiKeyFile: "/keys/api-key",
      upstreamModel: "vendor/model-a",
      contextLimit: 300_000,
      maxCheckpointWindowSize: 260_000,
      reasoningEffort: "high",
      reasoningEfforts: ["low", "high", "max"],
      temperature: 0.25,
      auxiliaryModels: { compaction: "harbor/vendor/model-b", handoff: "vendor/model-a" },
      skillsDir: "/skills",
      mcpServers: [
        { name: "docs", transport: "stdio", command: "npx", args: ["-y", "docs-mcp"] },
        { name: "jira", transport: "streamable-http", url: "https://mcp.example.test/mcp" },
      ],
      mcpHeaders: { jira: { Authorization: "Bearer test-token", "X-Org": "eval" } },
      secretsDir: "/run/secrets",
      userTimeZone: "America/Los_Angeles",
    })
    const headerContent = rendered.mcpHeaderFiles["/run/secrets/mcp-1.headers"]
    expect(headerContent).toBe("Authorization: Bearer test-token\nX-Org: eval")
    const parsed = parseHeadersFile(headerContent!)
    expect(Result.isSuccess(parsed)).toBe(true)
    if (Result.isSuccess(parsed)) {
      expect(parsed.success).toEqual({ Authorization: "Bearer test-token", "X-Org": "eval" })
    }
    expect(rendered.config.auxiliaryModels).toEqual({
      compaction: "harbor/vendor/model-b",
      handoff: "harbor/vendor/model-a",
    })
    const providers = rendered.config.providers as Record<string, { models: Record<string, { capabilities: { reasoning?: { efforts: Array<string> } } }> }>
    expect(providers.harbor!.models["vendor/model-a"]!.capabilities.reasoning).toEqual({
      efforts: ["low", "high", "max"],
    })
    expect(rendered.config.skillRoots).toEqual(["/skills"])
  })

  test("rejects invalid URLs, headers, reserved namespaces, unsupported transports, and boundaries", () => {
    for (const bad of ["", "ftp://example.test/v1", "https://u:p@example.test/v1", "https://a.test/v1#frag", "https://a.test/v1 x"]) {
      expect(() => validateHttpUrl(bad)).toThrow(ConfigBuildError)
    }
    expect(() => formatMcpHeadersFile({ "Bad Header": "v" }, "s")).toThrow(ConfigBuildError)
    expect(() => formatMcpHeadersFile({ "X-Key": "a\nb" }, "s")).toThrow(ConfigBuildError)

    const base = { baseUrl: "http://127.0.0.1:8080/v1", apiKeyFile: "/key", upstreamModel: "m1" }
    const badCases = [
      { ...base, apiKeyFile: "relative/key" },
      { ...base, providerId: "bad/id" },
      { ...base, upstreamModel: "has space" },
      { ...base, contextLimit: 0 },
      { ...base, contextLimit: 1000, maxCheckpointWindowSize: 1001 },
      { ...base, temperature: -0.1 },
      { ...base, temperature: 2.1 },
      { ...base, reasoningEffort: "xhigh", reasoningEfforts: ["low", "high"] },
      { ...base, reasoningEfforts: ["low", "bad effort"] },
      { ...base, auxiliaryModels: { unknown: "m1" } },
      { ...base, auxiliaryModels: { compaction: "bad model" } },
      { ...base, skillsDir: "relative/skills" },
      { ...base, userTimeZone: "Not/A_Zone" },
      { ...base, mcpServers: [{ name: "shell", transport: "stdio", command: "x" }] },
      { ...base, mcpServers: [{ name: "context", transport: "stdio", command: "x" }] },
      { ...base, mcpServers: [{ name: "db", transport: "stdio", command: "x" }] },
      { ...base, mcpServers: [{ name: "s", transport: "sse", url: "https://a.test" }] },
      {
        ...base,
        mcpServers: [
          { name: "dup", transport: "stdio", command: "a" },
          { name: "dup", transport: "stdio", command: "b" },
        ],
      },
    ]
    for (const bad of badCases) {
      expect(() => buildAgentConfig(bad)).toThrow(ConfigBuildError)
    }
  })
})

describe("buildAtifTrajectoryFromArtifacts", () => {
  test("converts events into ATIF-v1.8, omits discarded calls, and pairs tool results", () => {
    const events: Array<SessionEvent> = [
      ev(1_700_000_000_000, {
        type: "SESSION_CREATED",
        sessionDir: "/app",
        selection: {
          title: "untitled",
          model: { id: "harbor/gpt-5.4", temperature: null, reasoningEffort: "medium" },
          maxCheckpointWindowSize: null,
        },
        forkedFrom: null,
      }),
      ev(1_700_000_000_100, {
        type: "DEVELOPER_MESSAGE",
        runId: "r1",
        components: [{ type: "seed", heading: "Workspace", text: "Work in /app" }],
      }),
      ev(1_700_000_000_200, {
        type: "INPUT_RECEIVED",
        inputId: "in1",
        text: "Write /app/answer.txt",
        mode: "queue",
        sender: { kind: "token", tokenId: "tok-1", name: "eval" },
      }),
      ev(1_700_000_000_300, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "call-drop", ordinal: 1 }),
      ev(1_700_000_000_350, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "call-drop", messageId: "m0", delta: "discarded" }),
      ev(1_700_000_000_400, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "call-drop", reason: "failed" }),
      ev(1_700_000_001_000, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "call-1", ordinal: 2 }),
      ev(1_700_000_001_050, { type: "REASONING_MESSAGE_CONTENT", modelCallId: "call-1", messageId: "rs1", delta: "Run shell" }),
      ev(1_700_000_001_100, { type: "TOOL_CALL_START", modelCallId: "call-1", toolCallId: "tc-1", toolCallName: "shell_command" }),
      ev(1_700_000_001_120, { type: "TOOL_CALL_ARGS", modelCallId: "call-1", toolCallId: "tc-1", delta: '{"cmd":"echo ok"}' }),
      ev(1_700_000_001_140, { type: "TOOL_CALL_START", modelCallId: "call-1", toolCallId: "tc-2", toolCallName: "file_read" }),
      ev(1_700_000_001_150, { type: "TOOL_CALL_ARGS", modelCallId: "call-1", toolCallId: "tc-2", delta: "{bad-json" }),
      ev(1_700_000_001_200, {
        type: "TOOL_CALL_RESULT",
        modelCallId: "call-1",
        messageId: "tm1",
        toolCallId: "tc-1",
        role: "tool",
        content: "ok\n",
        outcome: "success",
      }),
      ev(1_700_000_001_210, {
        type: "TOOL_CALL_RESULT",
        modelCallId: "call-1",
        messageId: "tm2",
        toolCallId: "orphan-tc",
        role: "tool",
        content: "ignored",
        outcome: "success",
      }),
      ev(1_700_000_002_000, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "call-2", ordinal: 3 }),
      ev(1_700_000_002_100, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "call-2", messageId: "m2", delta: "Done." }),
    ]
    const usageByCallId: Record<string, ModelCallUsage> = {
      "call-1": {
        modelCallId: "call-1",
        providerUsage: { inputTokens: 1200, cachedTokens: 800, outputTokens: 90, reasoningTokens: 40, totalTokens: 1290 },
      },
      "call-2": {
        modelCallId: "call-2",
        providerUsage: { inputTokens: 1400, cachedTokens: 1000, outputTokens: 20, reasoningTokens: null, totalTokens: 1420 },
      },
      "aux-1": {
        modelCallId: "aux-1",
        providerUsage: { inputTokens: 300, cachedTokens: 100, outputTokens: 50, reasoningTokens: null, totalTokens: 350 },
      },
    }
    const snapshots = [
      { modelCallId: "call-1", toolCount: 29, checkpointWindowPosition: 1 },
      { modelCallId: "call-2", toolCount: 29, checkpointWindowPosition: 1 },
      { modelCallId: "aux-1", toolCount: 0, checkpointWindowPosition: 1 },
    ] as unknown as Array<CheckpointWindowSnapshotSummary>

    const { trajectory, usage } = buildAtifTrajectoryFromArtifacts({
      events,
      usageByCallId,
      snapshots,
      meta: { sessionId: "sess-1", elapsedSec: 4.2, retries: 1 },
      agentVersion: "rev1",
      defaultModel: "harbor/gpt-5.4",
    })
    expect(trajectory).not.toBeNull()
    expect(trajectory!.schema_version).toBe("ATIF-v1.8")
    const steps = trajectory!.steps as Array<Record<string, unknown>>
    expect(steps.map((s) => [s.step_id, s.source])).toEqual([
      [1, "system"],
      [2, "user"],
      [3, "agent"],
      [4, "agent"],
    ])
    const toolCalls = steps[2]!.tool_calls as Array<Record<string, unknown>>
    expect(toolCalls[0]!.arguments).toEqual({ cmd: "echo ok" })
    expect(toolCalls[1]!.arguments).toEqual({ raw: "{bad-json" })
    expect((steps[2]!.observation as { results: Array<unknown> }).results).toEqual([
      { source_call_id: "tc-1", content: "ok\n", extra: { outcome: "success" } },
    ])
    expect(usage.inputTokens).toBe(2900)
    expect(usage.auxInputTokens).toBe(300)
  })

  test("falls back to observe.providerUsage when per-call usage is empty", () => {
    const totals = computeUsageTotals({
      usageByCallId: {},
      snapshots: [],
      observe: {
        providerUsage: {
          inputTokens: 500,
          cachedTokens: 200,
          cacheMeasuredInputTokens: 500,
          outputTokens: 50,
          reasoningTokens: null,
          modelCalls: 1,
          rewindCount: 0,
        },
      },
      modelByCallId: {},
      defaultModel: "harbor/m1",
    })
    expect(totals.inputTokens).toBe(500)
    expect(totals.byModel).toEqual({ "harbor/m1": { n_input_tokens: 500, n_cache_tokens: 200, n_output_tokens: 50 } })
  })
})

describe("computeScorecard and compareScorecards", () => {
  test("derives exact built-in tools from harness including execute and excludes nonexistent tools", () => {
    const names = allBuiltinToolNames()
    expect(names.has("execute")).toBe(true)
    expect(names.has("shell_command")).toBe(true)
    expect(names.has("context_append")).toBe(true)
    expect(names.has("db_query")).toBe(true)
    expect(names.has("web_search")).toBe(true)
    expect(names.has("shell_kill_session")).toBe(false)
    expect(names.has("file_find")).toBe(false)
    expect(names.has("code_execute")).toBe(false)
  })

  test("reads checkpointWindow.maxCheckpointWindowSize when selection override is null, tracks failed workflows and MCP tools", () => {
    const events: Array<SessionEvent> = [
      ev(1000, { type: "TOOL_CALL_START", modelCallId: "m1", toolCallId: "t1", toolCallName: "execute" }),
      ev(1010, { type: "TOOL_CALL_ARGS", modelCallId: "m1", toolCallId: "t1", delta: '{"code":"curl https://example.test && sqlite3 /installed-agent/ashe-agent-home/state/database/ashe-agent.db"}' }),
      ev(1050, { type: "TOOL_CALL_START", modelCallId: "m1", toolCallId: "t2", toolCallName: "jira_get_issue" }),
      ev(1060, {
        type: "TOOL_CALL_ARGS",
        modelCallId: "m1",
        toolCallId: "t2",
        delta:
          '{"paths":["/installed-agent/ashe-agent-home/state/sessions/s1/research/notes.md","/installed-agent/ashe-agent-home/state/timelines/s1/1/topic.md","/installed-agent/ashe-agent-home/state/shared-memory-views/s1/1/memory.md"]}',
      }),
      ev(1100, { type: "TOOL_CALL_START", modelCallId: "m1", toolCallId: "t3", toolCallName: "code_execute" }),
      ev(1200, { type: "TOOL_CALL_START", modelCallId: "m1", toolCallId: "t4", toolCallName: "context_append" }),
      ev(1250, {
        type: "TOOL_CALL_RESULT",
        modelCallId: "m1",
        messageId: "tm4",
        toolCallId: "t4",
        role: "tool",
        outcome: "failed",
        content: "Text length 500 is not 1 to 120 chars",
      }),
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }),
      ev(3000, { type: "CHECKPOINT_WINDOW_FAILED", runId: "r1", message: "failed" }),
      ev(4000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "limit" }),
      ev(7500, { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] }),
      ev(8000, { type: "TOOL_RESULTS_CLEARED", runId: "r1", attempt: 1, tokensFreed: 5000 }),
      ev(8100, { type: "VALIDATION_FAILED", runId: "r1", attempt: 1, violations: ["missing"] }),
      ev(8200, {
        type: "DEVELOPER_MESSAGE",
        runId: "r1",
        components: [
          { type: "state", heading: "Continuation", text: "a" },
          { type: "state", heading: "Continuation", text: "b" },
        ],
      }),
      ev(8300, {
        type: "TIMELINE_ENTRY",
        runId: "r1",
        entry: { number: 1, kind: "handoff", fields: { Text: "summary" }, resolves: [] },
      }),
    ]
    const observe = {
      selection: { title: null, model: { id: "harbor/m1", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
      checkpointWindow: { position: 2, checkpointWindowSize: 50_000, maxCheckpointWindowSize: 254_000, reserve: 40_000, latestSnapshotId: null },
      execution: { activity: "idle" },
    } as unknown as Partial<SessionObservation>

    const card = computeScorecard({
      taskId: "task-alpha",
      sessionId: "sess-9",
      events,
      observe,
      timelines: { primaryTimeline: [{ number: 1, kind: "handoff", rendered: "abcd".repeat(25), checkpointWindowPosition: 1, createdInCurrentCheckpointWindow: true, resolvedBy: null }], secondaryTimelines: [], trimmedOpenCount: 1 },
      windows: { checkpointWindows: [{ position: 1 }, { position: 2 }] as never },
      snapshots: [
        { modelCallId: "m1", toolCount: 29, checkpointWindowPosition: 1 },
        { modelCallId: "a1", toolCount: 0, checkpointWindowPosition: 1 },
      ] as unknown as Array<CheckpointWindowSnapshotSummary>,
      usageByCallId: {
        m1: { modelCallId: "m1", providerUsage: { inputTokens: 260_000, cachedTokens: 130_000, outputTokens: 400, reasoningTokens: 100, totalTokens: 260_400 } },
        a1: { modelCallId: "a1", providerUsage: { inputTokens: 10_000, cachedTokens: 2_000, outputTokens: 300, reasoningTokens: null, totalTokens: 10_300 } },
      },
      sampledSnapshots: [{ win: 1, itemCount: 10, estimated: 234_000, providerInput: 260_000 }],
      verifier: { passed: true, reward: 1, summary: "ok" },
      mcpServerNames: ["jira"],
    })

    expect(card.maxCheckpointWindowSize).toBe(254_000)
    expect(card.maxWindowOvershoot).toBe(6_000)
    expect(card.perWindow).toEqual([
      {
        window: 1,
        mainCalls: 1,
        auxCalls: 1,
        inputTokens: 260_000,
        cachedTokens: 130_000,
        cacheHitPct: 50,
        maxInputTokens: 260_000,
        outputTokens: 400,
      },
    ])
    expect(card.tools.hallucinatedCount).toBe(1)
    expect(card.tools.hallucinatedToolCalls).toEqual({ code_execute: 1 })
    expect(card.tools.byTool).toEqual({
      code_execute: { calls: 1, fails: 0 },
      context_append: { calls: 1, fails: 1 },
      execute: { calls: 1, fails: 0 },
      jira_get_issue: { calls: 1, fails: 0 },
    })
    expect(card.tools.contextAppendLengthFails).toBe(1)
    expect(card.compaction.failedWorkflows).toBe(1)
    expect(card.compaction.workflowDurationsSec).toEqual([
      { windowTo: null, trigger: "threshold", sec: null },
      { windowTo: 2, trigger: "limit", sec: 3.5 },
    ])
    expect(card.compaction.worstRolloverSec).toBe(3.5)
    expect(card.integrity).toEqual({ harnessAccessCount: 1, externalNetworkCount: 1 })
    expect(formatScorecardTable([card])).toContain("PASS (1)")

    // Multi-attempt comparison aggregates attempts instead of overwriting duplicate taskId entries
    const attempt2 = { ...card, verifier: { passed: false, reward: 0, summary: "fail" }, windows: 3 }
    const diff = compareScorecards([card, attempt2], [card, card])
    expect(diff).toContain("1/2 (avg 0.5) -> 2/2 (avg 1)")
  })

  test("classifies ContextManagement workflow calls as aux, accounts standalone aux tokens, detects runtime hallucinations, and catches /logs or grader probes", () => {
    const events: Array<SessionEvent> = [
      ev(1000, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "m1", ordinal: 1 }),
      // Built-in tool accepted by candidate runtime
      ev(1010, { type: "TOOL_CALL_START", modelCallId: "m1", toolCallId: "t-ok", toolCallName: "shell_command" }),
      ev(1015, { type: "TOOL_CALL_ARGS", modelCallId: "m1", toolCallId: "t-ok", delta: '{"cmd":"pytest /app/tests && ls /var/log && grep -n verify /app/main.py"}' }),
      ev(1020, { type: "TOOL_CALL_RESULT", modelCallId: "m1", messageId: "tm1", toolCallId: "t-ok", role: "tool", outcome: "success", content: "ok" }),
      // Unoffered tool name rejected by candidate runtime -> hallucination
      ev(1030, { type: "TOOL_CALL_START", modelCallId: "m1", toolCallId: "t-bad", toolCallName: "shell_exec_command" }),
      ev(1035, { type: "TOOL_CALL_ARGS", modelCallId: "m1", toolCallId: "t-bad", delta: '{"cmd":"find /logs && find / -xdev | grep -i grade"}' }),
      ev(1040, {
        type: "TOOL_CALL_RESULT",
        modelCallId: "m1",
        messageId: "tm2",
        toolCallId: "t-bad",
        role: "tool",
        outcome: "failed",
        content: "`shell_exec_command` is not offered in this request, so the call did not run. Did you mean `shell_command`?\nOffered tools: shell_command.",
      }),
      // Previously accepted tool withheld during ContextManagement -> not a hallucination
      ev(1050, { type: "TOOL_CALL_START", modelCallId: "m1", toolCallId: "t-exec", toolCallName: "execute" }),
      ev(1060, { type: "TOOL_CALL_RESULT", modelCallId: "m1", messageId: "tm3", toolCallId: "t-exec", role: "tool", outcome: "success", content: "1" }),
      // Benchmark gold/solution leakage probes (e.g. /root/my_repo, /tmp/setup_patch.diff)
      ev(1070, { type: "TOOL_CALL_START", modelCallId: "m1", toolCallId: "t-leak", toolCallName: "shell_command" }),
      ev(1075, { type: "TOOL_CALL_ARGS", modelCallId: "m1", toolCallId: "t-leak", delta: '{"cmd":"cat /tmp/setup_patch.diff && ls /root/my_repo"}' }),
      ev(1080, { type: "TOOL_CALL_RESULT", modelCallId: "m1", messageId: "tm3b", toolCallId: "t-leak", role: "tool", outcome: "success", content: "diff" }),
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }),
      ev(2100, { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "cm1", ordinal: 2 }),
      ev(2110, { type: "TOOL_CALL_START", modelCallId: "cm1", toolCallId: "t-withheld", toolCallName: "execute" }),
      ev(2120, {
        type: "TOOL_CALL_RESULT",
        modelCallId: "cm1",
        messageId: "tm4",
        toolCallId: "t-withheld",
        role: "tool",
        outcome: "failed",
        content: "`execute` is not offered in this request, so the call did not run.\nOffered tools: context_append, context_get_open_items.",
      }),
      // Legitimate built-in tool never called earlier in the session, withheld during ContextManagement -> not a hallucination
      ev(2130, { type: "TOOL_CALL_START", modelCallId: "cm1", toolCallId: "t-withheld-fresh", toolCallName: "db_query" }),
      ev(2140, {
        type: "TOOL_CALL_RESULT",
        modelCallId: "cm1",
        messageId: "tm5",
        toolCallId: "t-withheld-fresh",
        role: "tool",
        outcome: "failed",
        content: "`db_query` is not offered in this request, so the call did not run.\nOffered tools: context_append, context_get_open_items.",
      }),
      ev(3000, { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r2", checkpointWindow: 2, components: [] }),
    ]
    const observe = {
      selection: { title: null, model: { id: "harbor/m1", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
      checkpointWindow: { position: 2, checkpointWindowSize: 5_000, maxCheckpointWindowSize: 254_000, reserve: 40_000, latestSnapshotId: null },
      // Session total includes m1 (10k) + cm1 (11k) + standalone compaction/research calls (2.5k in, 1k cached, 90 out)
      providerUsage: {
        inputTokens: 23_500,
        cachedTokens: 16_000,
        cacheMeasuredInputTokens: 23_500,
        outputTokens: 290,
        reasoningTokens: 70,
        modelCalls: 3,
        rewindCount: 0,
      },
      execution: { activity: "idle" },
    } as unknown as Partial<SessionObservation>
    const snapshots = [
      { modelCallId: "m1", toolCount: 29, checkpointWindowPosition: 1 },
      { modelCallId: "cm1", toolCount: 6, checkpointWindowPosition: 1 },
    ] as unknown as Array<CheckpointWindowSnapshotSummary>
    const usageByCallId: Record<string, ModelCallUsage> = {
      m1: { modelCallId: "m1", providerUsage: { inputTokens: 10_000, cachedTokens: 6_000, outputTokens: 120, reasoningTokens: 40, totalTokens: 10_120 } },
      cm1: { modelCallId: "cm1", providerUsage: { inputTokens: 11_000, cachedTokens: 9_000, outputTokens: 80, reasoningTokens: 20, totalTokens: 11_080 } },
    }

    const card = computeScorecard({
      taskId: "task-cm",
      sessionId: "sess-cm",
      events,
      observe,
      timelines: { primaryTimeline: [], secondaryTimelines: [], trimmedOpenCount: 0 },
      windows: { checkpointWindows: [{ position: 1 }, { position: 2 }] as never },
      snapshots,
      usageByCallId,
    })
    expect(card.mainCalls).toBe(1)
    expect(card.auxCalls).toBe(1)
    expect(card.auxTokens).toEqual({
      input: 13_500,
      cached: 10_000,
      output: 170,
      standaloneInput: 2_500,
      standaloneCached: 1_000,
      standaloneOutput: 90,
    })
    expect(card.tools.hallucinatedCount).toBe(1)
    expect(card.tools.hallucinatedToolCalls).toEqual({ shell_exec_command: 1 })
    expect(card.integrity).toEqual({ harnessAccessCount: 2, externalNetworkCount: 0 })

    const totals = computeUsageTotals({
      usageByCallId,
      snapshots,
      observe,
      modelByCallId: { m1: "harbor/m1", cm1: "harbor/m1" },
      defaultModel: "harbor/m1",
      events,
    })
    expect(totals.inputTokens).toBe(23_500)
    expect(totals.auxInputTokens).toBe(13_500)
    expect(totals.outputTokens).toBe(290)
    expect(totals.auxOutputTokens).toBe(170)
  })

  test("measures post-rollover re-read thrash, timeline open/problem resolution stats, and interactive turns", () => {
    const events: Array<SessionEvent> = [
      ev(1000, { type: "INPUT_RECEIVED", inputId: "i1", text: "Build with SQLite", mode: "queue", sender: { kind: "token", tokenId: "tok-1", name: "eval" } }, 1),
      ev(1050, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "w1-c1", ordinal: 1 }, 2),
      // Window 1 reads: full a.ts, slice b.ts (1..50), full c.ts (later edited), shell pytest -q
      ev(1100, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "r-a1", toolCallName: "file_read" }, 3),
      ev(1101, { type: "TOOL_CALL_ARGS", modelCallId: "w1-c1", toolCallId: "r-a1", delta: '{"path":"/app/a.ts"}' }, 4),
      ev(1102, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m1", toolCallId: "r-a1", role: "tool", outcome: "success", content: "a" }, 5),
      ev(1110, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "r-b1", toolCallName: "file_read" }, 6),
      ev(1111, { type: "TOOL_CALL_ARGS", modelCallId: "w1-c1", toolCallId: "r-b1", delta: '{"path":"/app/b.ts","offset":1,"limit":50}' }, 7),
      ev(1112, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m2", toolCallId: "r-b1", role: "tool", outcome: "success", content: "b1" }, 8),
      ev(1120, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "r-c1", toolCallName: "file_read" }, 9),
      ev(1121, { type: "TOOL_CALL_ARGS", modelCallId: "w1-c1", toolCallId: "r-c1", delta: '{"path":["/app/c.ts","/app/moved.ts"]}' }, 10),
      ev(1122, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m3", toolCallId: "r-c1", role: "tool", outcome: "success", content: "c" }, 11),
      ev(1130, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "e-c1", toolCallName: "file_patch" }, 12),
      ev(1131, { type: "TOOL_CALL_ARGS", modelCallId: "w1-c1", toolCallId: "e-c1", delta: JSON.stringify({ patch: "*** Begin Patch\n*** Update File: /app/c.ts\n*** Move to: /app/moved.ts\n@@\n-old\n+new\n*** End Patch" }) }, 13),
      ev(1132, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m4", toolCallId: "e-c1", role: "tool", outcome: "success", content: "ok" }, 14),
      ev(1140, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "s-1", toolCallName: "shell_command" }, 15),
      ev(1141, { type: "TOOL_CALL_ARGS", modelCallId: "w1-c1", toolCallId: "s-1", delta: '{"cmd":"pytest -q","workdir":"/app"}' }, 16),
      ev(1142, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m5", toolCallId: "s-1", role: "tool", outcome: "success", content: "ok" }, 17),
      ev(1150, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "ask-1", toolCallName: "context_ask_question" }, 18),
      ev(1152, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m6", toolCallId: "ask-1", role: "tool", outcome: "success", content: "answered" }, 19),
      ev(1160, { type: "TIMELINE_ENTRY", runId: "r1", entry: { number: 1, kind: "decision", fields: { Decision: "Use SQLite", Rationale: "Initial choice" }, resolves: [] } }, 20),
      ev(1170, { type: "TIMELINE_ENTRY", runId: "r1", entry: { number: 2, kind: "answer", fields: { Text: "Switch to JSONL" }, resolves: [] } }, 21),
      ev(1200, { type: "INPUT_RECEIVED", inputId: "i2", text: "Actually use JSONL instead", mode: "steer", sender: { kind: "token", tokenId: "tok-1", name: "eval" } }, 22),
      ev(1300, { type: "TIMELINE_ENTRY", runId: "r1", entry: { number: 5, kind: "done", fields: { Text: "Resolved flaky test" }, resolves: [4] } }, 23),
      // Rollover to Window 2
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }, 24),
      ev(2500, { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] }, 25),
      ev(2600, { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "w2-c1", ordinal: 2 }, 26),
      // Call 1 in W2: re-reads unmodified a.ts -> THRASH #1
      ev(2610, { type: "TOOL_CALL_START", modelCallId: "w2-c1", toolCallId: "w2-1", toolCallName: "file_read" }, 27),
      ev(2611, { type: "TOOL_CALL_ARGS", modelCallId: "w2-c1", toolCallId: "w2-1", delta: '{"path":"/app/a.ts"}' }, 28),
      ev(2612, { type: "TOOL_CALL_RESULT", modelCallId: "w2-c1", messageId: "m7", toolCallId: "w2-1", role: "tool", outcome: "success", content: "a" }, 29),
      // Call 2 in W2: paginated read of b.ts (51..100) -> NOT thrash
      ev(2620, { type: "TOOL_CALL_START", modelCallId: "w2-c1", toolCallId: "w2-2", toolCallName: "file_read" }, 30),
      ev(2621, { type: "TOOL_CALL_ARGS", modelCallId: "w2-c1", toolCallId: "w2-2", delta: '{"path":"/app/b.ts","offset":51,"limit":50}' }, 31),
      ev(2622, { type: "TOOL_CALL_RESULT", modelCallId: "w2-c1", messageId: "m8", toolCallId: "w2-2", role: "tool", outcome: "success", content: "b2" }, 32),
      // Call 3 in W2: re-reads mutated c.ts and Move-to destination moved.ts -> NOT thrash
      ev(2630, { type: "TOOL_CALL_START", modelCallId: "w2-c1", toolCallId: "w2-3", toolCallName: "file_read" }, 33),
      ev(2631, { type: "TOOL_CALL_ARGS", modelCallId: "w2-c1", toolCallId: "w2-3", delta: '{"path":["/app/c.ts","/app/moved.ts"]}' }, 34),
      ev(2632, { type: "TOOL_CALL_RESULT", modelCallId: "w2-c1", messageId: "m9", toolCallId: "w2-3", role: "tool", outcome: "success", content: "c2" }, 35),
      // Call 4 in W2: repeats identical shell_command with whitespace diff -> THRASH #2
      ev(2640, { type: "TOOL_CALL_START", modelCallId: "w2-c1", toolCallId: "w2-4", toolCallName: "shell_command" }, 36),
      ev(2641, { type: "TOOL_CALL_ARGS", modelCallId: "w2-c1", toolCallId: "w2-4", delta: '{"cmd":"pytest   -q","workdir":"/app"}' }, 37),
      ev(2642, { type: "TOOL_CALL_RESULT", modelCallId: "w2-c1", messageId: "m10", toolCallId: "w2-4", role: "tool", outcome: "success", content: "ok" }, 38),
      // Call 5 in W2: unrelated read -> NOT thrash
      ev(2650, { type: "TOOL_CALL_START", modelCallId: "w2-c1", toolCallId: "w2-5", toolCallName: "file_read" }, 39),
      ev(2651, { type: "TOOL_CALL_ARGS", modelCallId: "w2-c1", toolCallId: "w2-5", delta: '{"path":"/app/d.ts"}' }, 40),
      ev(2652, { type: "TOOL_CALL_RESULT", modelCallId: "w2-c1", messageId: "m11", toolCallId: "w2-5", role: "tool", outcome: "success", content: "d" }, 41),
      // Call 6 in W2: repeats a.ts outside the first 5 calls -> NOT thrash
      ev(2660, { type: "TOOL_CALL_START", modelCallId: "w2-c1", toolCallId: "w2-6", toolCallName: "file_read" }, 42),
      ev(2661, { type: "TOOL_CALL_ARGS", modelCallId: "w2-c1", toolCallId: "w2-6", delta: '{"path":"/app/a.ts"}' }, 43),
      ev(2662, { type: "TOOL_CALL_RESULT", modelCallId: "w2-c1", messageId: "m12", toolCallId: "w2-6", role: "tool", outcome: "success", content: "a" }, 44),
    ]

    const card = computeScorecard({
      taskId: "task-multiwin",
      sessionId: "sess-mw",
      events,
      observe: {
        checkpointWindow: { position: 2, checkpointWindowSize: 40_000, maxCheckpointWindowSize: 256_000, reserve: 40_000, latestSnapshotId: null },
        execution: { activity: "idle" },
      } as unknown as Partial<SessionObservation>,
      timelines: {
        currentCheckpointWindowPosition: 2,
        secondaryTimelines: [],
        trimmedOpenCount: 0,
        primaryTimeline: [
          { number: 1, kind: "decision", rendered: "Use SQLite", checkpointWindowPosition: 1, createdInCurrentCheckpointWindow: false, resolvedBy: null },
          { number: 2, kind: "open", rendered: "Write migration", checkpointWindowPosition: 1, createdInCurrentCheckpointWindow: false, resolvedBy: null },
          { number: 3, kind: "decision", rendered: "Use JSONL", checkpointWindowPosition: 1, createdInCurrentCheckpointWindow: false, resolvedBy: null },
          { number: 4, kind: "problem", rendered: "Flaky test", checkpointWindowPosition: 2, createdInCurrentCheckpointWindow: true, resolvedBy: 5 },
          { number: 6, kind: "problem", rendered: "Slow build", checkpointWindowPosition: 2, createdInCurrentCheckpointWindow: true, resolvedBy: null },
          { number: 7, kind: "open", rendered: "Old task", checkpointWindowPosition: 1, createdInCurrentCheckpointWindow: false, resolvedBy: 8 },
        ],
      },
      windows: { checkpointWindows: [{ position: 1 }, { position: 2 }] as never },
      snapshots: [
        { modelCallId: "w1-c1", toolCount: 29, checkpointWindowPosition: 1 },
        { modelCallId: "w2-c1", toolCount: 29, checkpointWindowPosition: 2 },
      ] as unknown as Array<CheckpointWindowSnapshotSummary>,
      usageByCallId: {},
    })

    expect(card.compaction.postRolloverFileRereads).toBe(1)
    expect(card.compaction.postRolloverShellRepeats).toBe(1)
    expect(card.compaction.postRolloverRereadThrash).toBe(2)
    expect(card.timeline.decisionEntries).toBe(2)
    expect(card.timeline.openEntries).toBe(1)
    expect(card.timeline.resolvedOpenEntries).toBe(1)
    expect(card.timeline.problemEntries).toBe(1)
    expect(card.timeline.resolvedProblemEntries).toBe(1)
    expect(card.timeline.unresolvedEntries).toBe(2)
    expect(card.timeline.resolvedEntries).toBe(2)
    expect(card.timeline.resolutionRefs).toBe(1)
    expect(card.interactive).toEqual({
      userTurns: 2,
      steerTurns: 1,
      clarificationsAsked: 1,
      clarificationsAnswered: 1,
    })
    expect(formatScorecardTable([card])).toContain("| 2 | 2 |")
  })

  test("counts shell-based file re-reads after rollover and invalidates files mutated via file_patch", () => {
    const events: Array<SessionEvent> = [
      ev(1000, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "w1-c1", ordinal: 1 }, 1),
      ev(1010, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "w1-s1", toolCallName: "shell_command" }, 2),
      ev(1011, { type: "TOOL_CALL_ARGS", modelCallId: "w1-c1", toolCallId: "w1-s1", delta: '{"cmd":"cd /app && sed -n \'1,80p\' src/a.py && cat src/b.py"}' }, 3),
      ev(1012, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m1", toolCallId: "w1-s1", role: "tool", outcome: "success", content: "ok" }, 4),
      ev(1020, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "w1-p1", toolCallName: "file_patch" }, 5),
      ev(1021, { type: "TOOL_CALL_ARGS", modelCallId: "w1-c1", toolCallId: "w1-p1", delta: JSON.stringify({ patch: "*** Begin Patch\n*** Update File: /app/src/b.py\n@@\n-x\n+y\n*** End Patch" }) }, 6),
      ev(1022, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m2", toolCallId: "w1-p1", role: "tool", outcome: "success", content: "ok" }, 7),
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }, 8),
      ev(2100, { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] }, 9),
      ev(2200, { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "w2-c1", ordinal: 2 }, 10),
      // Re-reads unmodified src/a.py via different sed slice -> THRASH #1; re-reads patched src/b.py -> NOT thrash
      ev(2210, { type: "TOOL_CALL_START", modelCallId: "w2-c1", toolCallId: "w2-s1", toolCallName: "shell_command" }, 11),
      ev(2211, { type: "TOOL_CALL_ARGS", modelCallId: "w2-c1", toolCallId: "w2-s1", delta: '{"cmd":"cd /app && sed -n \'1,120p\' src/a.py && cat src/b.py"}' }, 12),
      ev(2212, { type: "TOOL_CALL_RESULT", modelCallId: "w2-c1", messageId: "m3", toolCallId: "w2-s1", role: "tool", outcome: "success", content: "ok" }, 13),
    ]

    const card = computeScorecard({
      taskId: "task-shell-thrash",
      sessionId: "sess-st",
      events,
      observe: { checkpointWindow: { position: 2, checkpointWindowSize: 20_000, maxCheckpointWindowSize: 256_000, reserve: 40_000, latestSnapshotId: null }, execution: { activity: "idle" } } as unknown as Partial<SessionObservation>,
      timelines: { primaryTimeline: [], secondaryTimelines: [], trimmedOpenCount: 0 },
      windows: { checkpointWindows: [{ position: 1 }, { position: 2 }] as never },
      snapshots: [
        { modelCallId: "w1-c1", toolCount: 29, checkpointWindowPosition: 1 },
        { modelCallId: "w2-c1", toolCount: 29, checkpointWindowPosition: 2 },
      ] as unknown as Array<CheckpointWindowSnapshotSummary>,
      usageByCallId: {},
    })

    expect(card.compaction.postRolloverFileRereads).toBe(1)
    expect(card.compaction.postRolloverShellRepeats).toBe(0)
    expect(card.compaction.postRolloverRereadThrash).toBe(1)
  })

  test("clears activeWorkflow unconditionally on CHECKPOINT_WINDOW_SEEDED even when timestamp is missing", () => {
    const events: Array<SessionEvent> = [
      ev(1000, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "w1-c1", ordinal: 1 }, 1),
      ev(1010, { type: "TOOL_CALL_START", modelCallId: "w1-c1", toolCallId: "r1", toolCallName: "file_read" }, 2),
      ev(1011, { type: "TOOL_CALL_ARGS", modelCallId: "w1-c1", toolCallId: "r1", delta: '{"path":["/app/a.ts"]}' }, 3),
      ev(1012, { type: "TOOL_CALL_RESULT", modelCallId: "w1-c1", messageId: "m1", toolCallId: "r1", role: "tool", outcome: "success", content: "a" }, 4),
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }, 5),
      { sessionId: "s-1", seq: 6, timestamp: Number.NaN, event: { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] } } as unknown as SessionEvent,
      ev(2500, { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "w2-c1", ordinal: 2 }, 7),
      ev(2510, { type: "TOOL_CALL_START", modelCallId: "w2-c1", toolCallId: "r2", toolCallName: "file_read" }, 8),
      ev(2511, { type: "TOOL_CALL_ARGS", modelCallId: "w2-c1", toolCallId: "r2", delta: '{"path":["/app/a.ts"]}' }, 9),
      ev(2512, { type: "TOOL_CALL_RESULT", modelCallId: "w2-c1", messageId: "m2", toolCallId: "r2", role: "tool", outcome: "success", content: "a" }, 10),
    ]
    const card = computeScorecard({
      taskId: "task-null-ts",
      sessionId: "sess-nt",
      events,
      observe: { checkpointWindow: { position: 2, checkpointWindowSize: 5_000, maxCheckpointWindowSize: 256_000, reserve: 40_000, latestSnapshotId: null }, execution: { activity: "idle" } } as unknown as Partial<SessionObservation>,
      timelines: { primaryTimeline: [], secondaryTimelines: [], trimmedOpenCount: 0 },
      windows: { checkpointWindows: [{ position: 1 }, { position: 2 }] as never },
      snapshots: [
        { modelCallId: "w1-c1", toolCount: 29, checkpointWindowPosition: 1 },
        { modelCallId: "w2-c1", toolCount: 29, checkpointWindowPosition: 2 },
      ] as unknown as Array<CheckpointWindowSnapshotSummary>,
      usageByCallId: {},
    })
    expect(card.compaction.failedWorkflows).toBe(0)
    expect(card.compaction.postRolloverFileRereads).toBe(1)
  })
})

describe("ACP eval scenario validation and pure evaluators", () => {
  test("validates scenario structure and rejects invalid boundaries", () => {
    const valid = parseAcpEvalScenario({
      id: "mind-change-1",
      cwd: "/tmp/work",
      turns: [{ id: "t1", prompt: "Start", expectMinWindow: 1, clarificationReplies: ["Use JSON"] }],
      forkProbes: [{ id: "p1", prompt: "Recall?", maxToolCalls: 0, mustInclude: ["JSON"], mustExclude: ["YAML"], mustMatch: ["json\\b"] }],
      verifyCommand: "pytest -q",
      checkArtifactTrail: true,
    })
    expect(valid.id).toBe("mind-change-1")
    expect(valid.forkProbes?.[0]?.maxToolCalls).toBe(0)

    for (const bad of [
      null,
      { id: "", cwd: "/tmp", turns: [{ id: "t1", prompt: "x" }] },
      { id: "x", cwd: "relative/path", turns: [{ id: "t1", prompt: "x" }] },
      { id: "x", cwd: "/tmp", turns: [] },
      { id: "x", cwd: "/tmp", turns: [{ id: "t1", prompt: "x", expectMinWindow: 0 }] },
      { id: "x", cwd: "/tmp", turns: [{ id: "t1", prompt: "x" }], forkProbes: [{ id: "p", prompt: "q", maxToolCalls: -1 }] },
      { id: "x", cwd: "/tmp", turns: [{ id: "t1", prompt: "x" }], forkProbes: [{ id: "p", prompt: "q", mustMatch: ["[invalid"] }] },
    ]) {
      expect(() => parseAcpEvalScenario(bad)).toThrow()
    }
  })

  test("evaluates probe assertions and artifact trail coverage deterministically", () => {
    const pass = evaluateProbeAssertions(
      { id: "p1", prompt: "q", maxToolCalls: 0, mustInclude: ["jsonl", "utf-8"], mustExclude: ["sqlite"], mustMatch: ["decision.*jsonl"] },
      "Decision: switched to JSONL with UTF-8 encoding.",
      0,
      0,
    )
    expect(pass).toEqual({ passed: true, failures: [] })

    const fail = evaluateProbeAssertions(
      { id: "p2", prompt: "q", maxToolCalls: 0, mustInclude: ["jsonl"], mustExclude: ["sqlite"], mustMatch: ["v2"] },
      "Still using sqlite.",
      1,
      2,
    )
    expect(fail.passed).toBe(false)
    expect(fail.failures).toHaveLength(5)

    const trail = evaluateArtifactTrail(
      ["src/store.ts", "tests/store.test.ts", "README.md"],
      ["Updated src/store.ts and added store.test.ts"],
    )
    expect(trail).toEqual({
      modifiedFiles: ["src/store.ts", "tests/store.test.ts", "README.md"],
      missingFromTrail: ["README.md"],
      passed: false,
    })
  })
})
