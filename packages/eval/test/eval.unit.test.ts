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

const testAuth = { sessionId: "sess-1", title: "untitled", model: { id: "harbor/gpt-5.4", temperature: null, reasoningEffort: null } } as const
const localOwn = { kind: "local" } as const
let itemSeq = 0
const nextPos = () => {
  itemSeq += 1
  return itemSeq
}

const userItemEv = (timestamp: number, inputId: string, text: string, seq = 1): SessionEvent =>
  ev(
    timestamp,
    {
      type: "ITEM_COMPLETED",
      item: {
        id: inputId,
        contentId: `c-${inputId}`,
        position: nextPos(),
        turnId: "r1",
        authorship: testAuth,
        ownership: localOwn,
        createdAt: timestamp,
        kind: "user",
        inputId,
        sender: { kind: "token", tokenId: "tok-1", name: "eval" },
        parts: [{ kind: "text", text }],
      },
    },
    seq,
  )

const devItemEv = (
  timestamp: number,
  components: ReadonlyArray<{ readonly type: "seed" | "state"; readonly heading: string; readonly text: string }>,
  seq = 1,
): SessionEvent =>
  ev(
    timestamp,
    {
      type: "ITEM_COMPLETED",
      item: {
        id: `dev-${nextPos()}`,
        contentId: `c-dev-${itemSeq}`,
        position: itemSeq,
        turnId: "r1",
        authorship: testAuth,
        ownership: localOwn,
        createdAt: timestamp,
        kind: "developer",
        components: components.map((c, idx) => ({ id: `dc-${itemSeq}-${idx}`, ...c })),
      },
    },
    seq,
  )

const toolStartEv = (timestamp: number, modelCallId: string, toolCallId: string, name: string, seq = 1): SessionEvent =>
  ev(
    timestamp,
    {
      type: "ITEM_STARTED",
      item: {
        id: `it-${toolCallId}`,
        contentId: null,
        position: null,
        turnId: "r1",
        authorship: testAuth,
        ownership: localOwn,
        createdAt: timestamp,
        kind: "tool",
        tool: {
          id: toolCallId,
          modelCallId,
          providerCallId: toolCallId,
          parentInvocationId: null,
          name,
          arguments: { id: `arg-${toolCallId}`, kind: "structured", value: "" },
          startedAt: null,
          settledAt: null,
          outcome: null,
          result: null,
          captures: [],
        },
      },
    },
    seq,
  )

const toolArgsEv = (timestamp: number, modelCallId: string, toolCallId: string, delta: string, seq = 1): SessionEvent =>
  ev(timestamp, { type: "ITEM_DELTA", modelCallId, itemId: `it-${toolCallId}`, field: "tool_args", delta }, seq)

const toolResultEv = (
  timestamp: number,
  modelCallId: string,
  toolCallId: string,
  name: string,
  outcome: "success" | "failed" | "canceled",
  content: string,
  seq = 1,
  argsValue: unknown = {},
): SessionEvent =>
  ev(
    timestamp,
    {
      type: "ITEM_COMPLETED",
      item: {
        id: `it-${toolCallId}`,
        contentId: `c-${toolCallId}`,
        position: nextPos(),
        turnId: "r1",
        authorship: testAuth,
        ownership: localOwn,
        createdAt: timestamp,
        kind: "tool",
        tool: {
          id: toolCallId,
          modelCallId,
          providerCallId: toolCallId,
          parentInvocationId: null,
          name,
          arguments: { id: `arg-${toolCallId}`, kind: "structured", value: argsValue },
          startedAt: timestamp - 1,
          settledAt: timestamp,
          outcome,
          result: { content: [{ id: `rt-${toolCallId}`, kind: "text", text: content }], structured: null },
          captures: [],
        },
      },
    },
    seq,
  )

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
      devItemEv(1_700_000_000_100, [{ type: "seed", heading: "Workspace", text: "Work in /app" }]),
      userItemEv(1_700_000_000_200, "in1", "Write /app/answer.txt"),
      ev(1_700_000_000_300, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "call-drop", ordinal: 1 }),
      ev(1_700_000_000_350, { type: "ITEM_DELTA", modelCallId: "call-drop", itemId: "m0", field: "text", delta: "discarded" }),
      ev(1_700_000_000_400, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "call-drop", reason: "failed" }),
      ev(1_700_000_001_000, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "call-1", ordinal: 2 }),
      ev(1_700_000_001_050, { type: "ITEM_DELTA", modelCallId: "call-1", itemId: "rs1", field: "reasoning", delta: "Run shell" }),
      toolStartEv(1_700_000_001_100, "call-1", "tc-1", "shell_command"),
      toolArgsEv(1_700_000_001_120, "call-1", "tc-1", '{"cmd":"echo ok"}'),
      toolStartEv(1_700_000_001_140, "call-1", "tc-2", "file_read"),
      toolArgsEv(1_700_000_001_150, "call-1", "tc-2", "{bad-json"),
      toolResultEv(1_700_000_001_200, "call-1", "tc-1", "shell_command", "success", "ok\n", 1, { cmd: "echo ok" }),
      toolResultEv(1_700_000_001_210, "call-1", "orphan-tc", "shell_command", "success", "ignored"),
      ev(1_700_000_002_000, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "call-2", ordinal: 3 }),
      ev(1_700_000_002_100, { type: "ITEM_DELTA", modelCallId: "call-2", itemId: "m2", field: "text", delta: "Done." }),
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
      toolStartEv(1000, "m1", "t1", "execute"),
      toolArgsEv(1010, "m1", "t1", '{"code":"curl https://example.test && sqlite3 /installed-agent/ashe-agent-home/state/database/ashe-agent.db"}'),
      toolStartEv(1050, "m1", "t2", "jira_get_issue"),
      toolArgsEv(
        1060,
        "m1",
        "t2",
        '{"paths":["/installed-agent/ashe-agent-home/state/sessions/s1/research/notes.md","/installed-agent/ashe-agent-home/state/timelines/s1/1/topic.md","/installed-agent/ashe-agent-home/state/shared-memory-views/s1/1/memory.md"]}',
      ),
      toolStartEv(1100, "m1", "t3", "code_execute"),
      toolStartEv(1200, "m1", "t4", "context_append"),
      toolResultEv(1250, "m1", "t4", "context_append", "failed", "Text length 500 is not 1 to 120 chars"),
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }),
      ev(3000, { type: "CHECKPOINT_WINDOW_FAILED", runId: "r1", message: "failed" }),
      ev(4000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "limit" }),
      ev(7500, { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] }),
      ev(8000, { type: "TOOL_RESULTS_CLEARED", runId: "r1", attempt: 1, tokensFreed: 5000 }),
      ev(8100, { type: "VALIDATION_FAILED", runId: "r1", attempt: 1, violations: ["missing"] }),
      devItemEv(8200, [{ type: "state", heading: "Continuation", text: "a" }]),
      devItemEv(8205, [{ type: "state", heading: "Continuation", text: "b" }]),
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
      toolStartEv(1010, "m1", "t-ok", "shell_command"),
      toolArgsEv(1015, "m1", "t-ok", '{"cmd":"pytest /app/tests && ls /var/log && grep -n verify /app/main.py"}'),
      toolResultEv(1020, "m1", "t-ok", "shell_command", "success", "ok"),
      // Unoffered tool name rejected by candidate runtime -> hallucination
      toolStartEv(1030, "m1", "t-bad", "shell_exec_command"),
      toolArgsEv(1035, "m1", "t-bad", '{"cmd":"find /logs && find / -xdev | grep -i grade"}'),
      toolResultEv(
        1040,
        "m1",
        "t-bad",
        "shell_exec_command",
        "failed",
        "`shell_exec_command` is not offered in this request, so the call did not run. Did you mean `shell_command`?\nOffered tools: shell_command.",
      ),
      // Previously accepted tool withheld during ContextManagement -> not a hallucination
      toolStartEv(1050, "m1", "t-exec", "execute"),
      toolResultEv(1060, "m1", "t-exec", "execute", "success", "1"),
      // Benchmark gold/solution leakage probes (e.g. /root/my_repo, /tmp/setup_patch.diff)
      toolStartEv(1070, "m1", "t-leak", "shell_command"),
      toolArgsEv(1075, "m1", "t-leak", '{"cmd":"cat /tmp/setup_patch.diff && ls /root/my_repo"}'),
      toolResultEv(1080, "m1", "t-leak", "shell_command", "success", "diff"),
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }),
      ev(2100, { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "cm1", ordinal: 2 }),
      toolStartEv(2110, "cm1", "t-withheld", "execute"),
      toolResultEv(
        2120,
        "cm1",
        "t-withheld",
        "execute",
        "failed",
        "`execute` is not offered in this request, so the call did not run.\nOffered tools: context_append, context_get_open_items.",
      ),
      // Legitimate built-in tool never called earlier in the session, withheld during ContextManagement -> not a hallucination
      toolStartEv(2130, "cm1", "t-withheld-fresh", "db_query"),
      toolResultEv(
        2140,
        "cm1",
        "t-withheld-fresh",
        "db_query",
        "failed",
        "`db_query` is not offered in this request, so the call did not run.\nOffered tools: context_append, context_get_open_items.",
      ),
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
      userItemEv(1000, "i1", "Build with SQLite", 1),
      ev(1050, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "w1-c1", ordinal: 1 }, 2),
      // Window 1 reads: full a.ts, slice b.ts (1..50), full c.ts (later edited), shell pytest -q
      toolStartEv(1100, "w1-c1", "r-a1", "file_read", 3),
      toolArgsEv(1101, "w1-c1", "r-a1", '{"path":"/app/a.ts"}', 4),
      toolResultEv(1102, "w1-c1", "r-a1", "file_read", "success", "a", 5),
      toolStartEv(1110, "w1-c1", "r-b1", "file_read", 6),
      toolArgsEv(1111, "w1-c1", "r-b1", '{"path":"/app/b.ts","offset":1,"limit":50}', 7),
      toolResultEv(1112, "w1-c1", "r-b1", "file_read", "success", "b1", 8),
      toolStartEv(1120, "w1-c1", "r-c1", "file_read", 9),
      toolArgsEv(1121, "w1-c1", "r-c1", '{"path":["/app/c.ts","/app/moved.ts"]}', 10),
      toolResultEv(1122, "w1-c1", "r-c1", "file_read", "success", "c", 11),
      toolStartEv(1130, "w1-c1", "e-c1", "file_patch", 12),
      toolArgsEv(1131, "w1-c1", "e-c1", JSON.stringify({ patch: "*** Begin Patch\n*** Update File: /app/c.ts\n*** Move to: /app/moved.ts\n@@\n-old\n+new\n*** End Patch" }), 13),
      toolResultEv(1132, "w1-c1", "e-c1", "file_patch", "success", "ok", 14),
      toolStartEv(1140, "w1-c1", "s-1", "shell_command", 15),
      toolArgsEv(1141, "w1-c1", "s-1", '{"cmd":"pytest -q","workdir":"/app"}', 16),
      toolResultEv(1142, "w1-c1", "s-1", "shell_command", "success", "ok", 17),
      toolStartEv(1150, "w1-c1", "ask-1", "context_ask_question", 18),
      toolResultEv(1152, "w1-c1", "ask-1", "context_ask_question", "success", "answered", 19),
      ev(1160, { type: "TIMELINE_ENTRY", runId: "r1", entry: { number: 1, kind: "decision", fields: { Decision: "Use SQLite", Rationale: "Initial choice" }, resolves: [] } }, 20),
      ev(1170, { type: "TIMELINE_ENTRY", runId: "r1", entry: { number: 2, kind: "answer", fields: { Text: "Switch to JSONL" }, resolves: [] } }, 21),
      ev(1190, { type: "INPUT_WAITING", inputId: "i2", text: "Actually use JSONL instead", mode: "steer", sender: { kind: "token", tokenId: "tok-1", name: "eval" } }, 21),
      userItemEv(1200, "i2", "Actually use JSONL instead", 22),
      ev(1300, { type: "TIMELINE_ENTRY", runId: "r1", entry: { number: 5, kind: "done", fields: { Text: "Resolved flaky test" }, resolves: [4] } }, 23),
      // Rollover to Window 2
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }, 24),
      ev(2500, { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] }, 25),
      ev(2600, { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "w2-c1", ordinal: 2 }, 26),
      // Call 1 in W2: re-reads unmodified a.ts -> THRASH #1
      toolStartEv(2610, "w2-c1", "w2-1", "file_read", 27),
      toolArgsEv(2611, "w2-c1", "w2-1", '{"path":"/app/a.ts"}', 28),
      toolResultEv(2612, "w2-c1", "w2-1", "file_read", "success", "a", 29),
      // Call 2 in W2: paginated read of b.ts (51..100) -> NOT thrash
      toolStartEv(2620, "w2-c1", "w2-2", "file_read", 30),
      toolArgsEv(2621, "w2-c1", "w2-2", '{"path":"/app/b.ts","offset":51,"limit":50}', 31),
      toolResultEv(2622, "w2-c1", "w2-2", "file_read", "success", "b2", 32),
      // Call 3 in W2: re-reads mutated c.ts and Move-to destination moved.ts -> NOT thrash
      toolStartEv(2630, "w2-c1", "w2-3", "file_read", 33),
      toolArgsEv(2631, "w2-c1", "w2-3", '{"path":["/app/c.ts","/app/moved.ts"]}', 34),
      toolResultEv(2632, "w2-c1", "w2-3", "file_read", "success", "c2", 35),
      // Call 4 in W2: repeats identical shell_command with whitespace diff -> THRASH #2
      toolStartEv(2640, "w2-c1", "w2-4", "shell_command", 36),
      toolArgsEv(2641, "w2-c1", "w2-4", '{"cmd":"pytest   -q","workdir":"/app"}', 37),
      toolResultEv(2642, "w2-c1", "w2-4", "shell_command", "success", "ok", 38),
      // Call 5 in W2: unrelated read -> NOT thrash
      toolStartEv(2650, "w2-c1", "w2-5", "file_read", 39),
      toolArgsEv(2651, "w2-c1", "w2-5", '{"path":"/app/d.ts"}', 40),
      toolResultEv(2652, "w2-c1", "w2-5", "file_read", "success", "d", 41),
      // Call 6 in W2: repeats a.ts outside the first 5 calls -> NOT thrash
      toolStartEv(2660, "w2-c1", "w2-6", "file_read", 42),
      toolArgsEv(2661, "w2-c1", "w2-6", '{"path":"/app/a.ts"}', 43),
      toolResultEv(2662, "w2-c1", "w2-6", "file_read", "success", "a", 44),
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
      toolStartEv(1010, "w1-c1", "w1-s1", "shell_command", 2),
      toolArgsEv(1011, "w1-c1", "w1-s1", '{"cmd":"cd /app && sed -n \'1,80p\' src/a.py && cat src/b.py"}', 3),
      toolResultEv(1012, "w1-c1", "w1-s1", "shell_command", "success", "ok", 4),
      toolStartEv(1020, "w1-c1", "w1-p1", "file_patch", 5),
      toolArgsEv(1021, "w1-c1", "w1-p1", JSON.stringify({ patch: "*** Begin Patch\n*** Update File: /app/src/b.py\n@@\n-x\n+y\n*** End Patch" }), 6),
      toolResultEv(1022, "w1-c1", "w1-p1", "file_patch", "success", "ok", 7),
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }, 8),
      ev(2100, { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] }, 9),
      ev(2200, { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "w2-c1", ordinal: 2 }, 10),
      // Re-reads unmodified src/a.py via different sed slice -> THRASH #1; re-reads patched src/b.py -> NOT thrash
      toolStartEv(2210, "w2-c1", "w2-s1", "shell_command", 11),
      toolArgsEv(2211, "w2-c1", "w2-s1", '{"cmd":"cd /app && sed -n \'1,120p\' src/a.py && cat src/b.py"}', 12),
      toolResultEv(2212, "w2-c1", "w2-s1", "shell_command", "success", "ok", 13),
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
      toolStartEv(1010, "w1-c1", "r1", "file_read", 2),
      toolArgsEv(1011, "w1-c1", "r1", '{"path":["/app/a.ts"]}', 3),
      toolResultEv(1012, "w1-c1", "r1", "file_read", "success", "a", 4),
      ev(2000, { type: "WORKFLOW_STARTED", runId: "r1", workflow: "context_management", trigger: "threshold" }, 5),
      { sessionId: "s-1", seq: 6, timestamp: Number.NaN, event: { type: "CHECKPOINT_WINDOW_SEEDED", runId: "r1", checkpointWindow: 2, components: [] } } as unknown as SessionEvent,
      ev(2500, { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "w2-c1", ordinal: 2 }, 7),
      toolStartEv(2510, "w2-c1", "r2", "file_read", 8),
      toolArgsEv(2511, "w2-c1", "r2", '{"path":["/app/a.ts"]}', 9),
      toolResultEv(2512, "w2-c1", "r2", "file_read", "success", "a", 10),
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
