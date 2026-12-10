import { describe, expect, test } from "bun:test"
import { act, createElement, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import type { CheckpointWindowSnapshot, SemanticEntry, SemanticPageEntry, SessionObservation } from "@ashe-agent/protocol"
import { ClientProvider } from "../src/app/client-context.tsx"
import { SessionClient } from "../src/session/client.ts"
import {
  App,
  applyLocalReadCommand,
  autoClearReadKey,
  ChatView,
  CheckpointWindowSizeRing,
  evaluateAutoClearRead,
  findParentMessageChatAnchor,
  findParentMessageSemanticEntry,
  hasUnknownWebSession,
  InputComposer,
  InputComposerBanner,
  isEmptyChatStage,
  NotificationBar,
  PendingInputQueue,
  SessionInsightsPanel,
  SessionInspectorBody,
  SessionInspectorHeaderTabs,
  SessionView,
  WindowSnapshotsInsightsPanel,
  WindowSnapshotsView,
} from "../src/client/App.tsx"
import { ArtifactsTab, ArtifactViewerHeader, type ArtifactItem } from "../src/client/ArtifactsPanel.tsx"
import { ImageLightbox } from "../src/client/blocks.tsx"
import {
  composerPrimaryAction,
  computeReorderedPendingIds,
  isActionableSubmissionState,
  MAX_MESSAGE_ATTACHMENTS,
} from "../src/client/InputComposer.tsx"
import {
  findForkPointIndex,
  FORK_POINT_ANCHOR,
  useAutoHydrateSemanticBodies,
  type PendingBodySpec,
} from "../src/client/SessionView.tsx"
import { buildSessionEntries, findLatestActivity } from "../src/session/live-views.ts"
import { WorkspaceHeader, type NotificationEntry } from "../src/client/Header.tsx"
import { Sidebar } from "../src/client/Sidebar.tsx"
import { isDegradedWebState, type WebStateView } from "../src/client/web-state-client.ts"
import { TooltipProvider } from "../src/components/ui/tooltip.tsx"
import { formatPayloadText, resolveScrollPaneHeight, TOOL_PANE_BASE_HEIGHT } from "../src/client/json-view.tsx"
import { DraftStore, type Draft } from "../src/client/drafts.ts"
import { computeCacheHitPercent, computeWindowSnapshotStats, computeSessionStats, formatTokens } from "../src/client/stats.ts"
import {
  DEFAULT_SESSION_DISPLAY_PREFERENCES,
  formatTitleLabel,
  formatFriendlyRelativeTime,
  formatRelativeTime,
  loadSessionDisplayPreferences,
  saveSessionDisplayPreferences,
  type SessionDisplayPreferences,
} from "../src/client/types.ts"
import { SessionSettingsPanel } from "../src/client/SettingsDialog.tsx"
import { applyEvents, emptyProjection, type PendingInput, type SessionProjection } from "../src/session/projection.ts"

const fakeClient = () =>
  new SessionClient({
    serverUrl: "ws://server.test/v1/ws",
    openSocket: () => ({ send: () => {}, close: () => {} }),
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    signIn: { storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, origin: "http://test", fragment: () => "", clearFragment: () => {}, navigate: () => {}, randomBytes: () => new Uint8Array() },
    withLock: async (_name, task) => await task(),
    now: () => 1,
    setTimer: () => 1,
    clearTimer: () => {},
  })

const render = (node: ReactNode) => renderToStaticMarkup(createElement(ClientProvider, { client: fakeClient(), children: node }))

const projection: SessionProjection = {
  sessionId: "s1",
  lastSeq: 4,
  events: [],
  sessionDir: "/tmp/s1",
  title: "untitled",
  model: "model-a",
  temperature: null,
  reasoningEffort: null,
  maxCheckpointWindowSize: null,
  forkedFrom: null,
  runId: "r1",
  activeSelection: { title: "untitled", model: { id: "model-a", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
  items: [
    { kind: "user", id: "r1", seq: 1, runId: "r1", messages: [{ id: "i1", text: "hello there", mode: "steer", sender: { kind: "login", loginId: "alice" } }] },
    { kind: "developer", id: "d1", seq: 2, runId: "r1", components: [{ type: "notification", heading: "Developer secret", text: "peer details stay in Session" }] },
    {
      kind: "agent",
      id: "r1:1",
      seq: 3,
      runId: "r1",
      status: "running",
      error: null,
      parts: [
        { type: "reasoning", id: "th1", modelCallId: "m1", text: "thinking about the task" },
        { type: "tool", id: "t1", modelCallId: "m1", name: "file_patch", argsText: "{\"path\":\"a.ts\"}", started: true, result: { content: "+ added line", outcome: "success" }, programCalls: [] },
        { type: "text", id: "x1", modelCallId: "m1", text: "**agent** reply with `inline` code" },
      ],
    },
  ],
  pending: [],
  permissions: [],
  segments: { r1: 1 },
  streams: {},
  settled: [],
}

const observation: SessionObservation = {
  sessionId: "s1",
  revision: "rev-1",
  cursor: 4,
  selection: { title: "untitled", model: { id: "model-a", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
  activeSelection: projection.activeSelection,
  titleSettings: {},
  pending: [],
  execution: { activeTurnId: "r1", activity: "working", canRetry: false, retryReason: null, canRewind: true, canFork: false, activeWorkflow: "none", restorePending: false },
  userTurnIds: ["r1"],
  checkpointWindow: { position: 1, checkpointWindowSize: 12_000, maxCheckpointWindowSize: 200_000, reserve: 40_000, latestSnapshotId: null },
  providerUsage: { inputTokens: null, outputTokens: null, reasoningTokens: null, cachedTokens: null, cacheMeasuredInputTokens: null, modelCalls: 0, rewindCount: 0 },
  attention: [],
  pendingActions: [],
}

const sampleEntries: ReadonlyArray<SemanticPageEntry> = [
  {
    body: null,
    entry: {
      id: "e1",
      contentId: "c1",
      position: 1,
      turnId: null,
      kind: "developer-message",
      authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
      ownership: { kind: "inherited", sourceSessionId: "source", sourceEntryId: "e0" },
      createdAt: 1,
      components: [
        { id: "dc1", type: "notification", heading: "Peer developer", text: "peer details stay in Session" },
        { id: "dc2", type: "state", heading: "Workspace state", text: "branch feat/web-ui-redesign is clean" },
      ],
    },
  },
  {
    body: null,
    entry: {
      id: "e2",
      contentId: "c2",
      position: 2,
      turnId: "r1",
      kind: "user-message",
      authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
      ownership: { kind: "local" },
      createdAt: 2,
      parts: [{ kind: "text", text: "hello there" }],
    },
  },
  {
    body: null,
    entry: {
      id: "e3",
      contentId: "c3",
      position: 3,
      turnId: "r1",
      kind: "agent-tool",
      authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
      ownership: { kind: "local" },
      createdAt: 3,
      tool: {
        id: "t1",
        kind: "agent-tool",
        modelCallId: "m1",
        providerCallId: "call-file-patch-1",
        parentInvocationId: null,
        name: "file_patch",
        arguments: {
          id: "a1",
          kind: "structured",
          value: { patch: "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch\n" },
        },
        startedAt: 2,
        settledAt: 3,
        outcome: "success",
        result: { structured: null, content: [{ id: "tc1", kind: "text", text: "+ added line" }] },
        captures: [],
      },
    },
  },
  {
    body: null,
    entry: {
      id: "e4",
      contentId: "c4",
      position: 4,
      turnId: "r1",
      kind: "agent-message",
      modelCallId: "m1",
      authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
      ownership: { kind: "local" },
      createdAt: 4,
      parts: [{ kind: "text", text: "All done!" }],
    },
  },
]

describe("owned three-view rendering", () => {
  test("ChatView groups admitted user messages, renders safe markdown, and keeps thoughts, tools, developer content, marks, entries, notices, and answered questions out", () => {
    const html = render(createElement(ChatView, { projection, observation, onRewind: () => {}, onFork: () => {} }))
    expect(html).toContain("hello there")
    expect(html).toContain("<strong>agent</strong>")
    expect(html).toContain("<code")
    expect(html).not.toContain("thinking about the task")
    expect(html).not.toContain("+ added line")
    expect(html).not.toContain("peer details stay in Session")
    expect(html).toContain("Rewind")
    expect(html).toContain("Edit")
    expect(html).toContain("Fork")
    expect(html).toContain("Copy")
    expect(html).toContain('data-slot="chat-extra-space"')
    expect(html).toContain('data-slot="agent-message-actions"')

    const strictProjection: SessionProjection = {
      ...projection,
      items: [
        ...projection.items,
        { kind: "mark", id: "mk1", seq: 5, runId: "r1", mark: "continuation" },
        { kind: "mark", id: "mk2", seq: 6, runId: "r1", mark: "workflow", workflow: "context_management", trigger: "threshold" },
        { kind: "notice", id: "nt1", seq: 7, text: "internal notice" },
        { kind: "entry", id: "en1", seq: 8, runId: "r1", entry: { number: 1, kind: "open", fields: { Text: "timeline item" }, resolves: [] }, resolvedBy: null },
        {
          kind: "questions",
          id: "qs-closed",
          seq: 9,
          runId: "r1",
          toolCallId: "tq-closed",
          feedback: null,
          questions: [{ id: "q1", header: "Closed", question: "Already answered?", options: [{ label: "Yes", description: "y" }, { label: "No", description: "n" }] }],
          open: false,
          answers: [{ id: "q1", selection: "Yes" }],
        },
        {
          kind: "questions",
          id: "qs-open",
          seq: 10,
          runId: "r1",
          toolCallId: "tq-open",
          feedback: null,
          questions: [{ id: "q2", header: "Open", question: "Still open?", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }],
          open: true,
          answers: null,
        },
      ],
    }
    const strictHtml = render(createElement(ChatView, { projection: strictProjection, observation, onRewind: () => {}, onFork: () => {} }))
    expect(strictHtml).not.toContain("continuation")
    expect(strictHtml).not.toContain("context turn")
    expect(strictHtml).not.toContain("internal notice")
    expect(strictHtml).not.toContain("timeline item")
    expect(strictHtml).not.toContain("Already answered?")
    expect(strictHtml).not.toContain("Still open?")

    const loadingHtml = render(createElement(ChatView, { projection: { ...projection, items: [] }, observation: undefined, onRewind: () => {}, onFork: () => {} }))
    expect(loadingHtml).not.toContain("Start a conversation")
    expect(loadingHtml).not.toContain("Send a message below")
  })

  test("Session stacks expanded blocks with role-appropriate headers, colored tool JSON, and header stats", () => {
    const peerEntry: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e5",
        contentId: "c5",
        position: 5,
        turnId: "r2",
        kind: "user-message",
        sender: { kind: "session", sessionId: "peer-1", title: "reviewer", model: { id: "peer-model", temperature: null, reasoningEffort: null } },
        authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 5,
        parts: [{ kind: "text", text: "hi from peer" }],
      },
    }
    const omittedEntry: SemanticPageEntry = {
      body: { contentId: "c6", referenceId: "e6", byteLength: 80_000 },
      entry: {
        id: "e6",
        contentId: "c6",
        position: 6,
        turnId: "r2",
        kind: "agent-message",
        modelCallId: "m2",
        authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 6,
        parts: [],
      },
    }
    const thoughtEntry: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-thought",
        contentId: "c-thought",
        position: 8,
        turnId: "r1",
        kind: "agent-thought",
        modelCallId: "m1",
        authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 8,
        text: "thinking about the task",
      },
    }
    const customToolEntry: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-custom-tool",
        contentId: "c-custom-tool",
        position: 9,
        turnId: "r1",
        kind: "agent-tool",
        authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 9,
        tool: {
          id: "t-custom",
          kind: "agent-tool",
          modelCallId: "m1",
          providerCallId: "call-custom-1",
          parentInvocationId: null,
          name: "custom_tool",
          arguments: { id: "a-custom", kind: "structured", value: { path: "a.ts" } },
          startedAt: 8,
          settledAt: 9,
          outcome: "success",
          result: { structured: null, content: [{ id: "tc-custom", kind: "text", text: '{"ok":true}' }] },
          captures: [],
        },
      },
    }
    const html = render(createElement(SessionView, { entries: [...sampleEntries, peerEntry, omittedEntry, thoughtEntry, customToolEntry] }))
    expect(html).toContain("DEVELOPER-MESSAGE")
    expect(html).toContain("USER-MESSAGE")
    expect(html).toContain("AGENT-TOOL")
    expect(html).toContain("AGENT-MESSAGE")
    expect(html).toContain("AGENT-THOUGHT")
    expect(html).toContain("peer details stay in Session")
    expect(html).not.toContain("inherited from")
    expect(html).toContain("hello there")
    expect(html).toContain('data-slot="codex-file-patch"')
    expect(html).toContain("Edited")
    expect(html).toContain("+1")
    expect(html).toContain("-1")
    expect(html).toContain('aria-label="Tool view: Rendered. Click to switch."')
    expect(html).toContain("custom_tool")
    expect(html).toContain('data-tool-id="call-file-patch-1"')
    expect(html).toContain('data-tool-id="call-custom-1"')
    expect(html).toContain('data-thought-id="m1"')
    expect(html).toContain('data-format="json"')
    expect(html).toContain("from peer-1")
    expect(html).toContain("/sessions/peer-1")
    expect(html).toContain("peer-model")
    expect(html).not.toContain("Load body")
    expect(html).not.toContain("omitted from page")
    expect(html).toContain("Loading content")
    expect(html.indexOf("peer details stay in Session")).toBeLessThan(html.indexOf("hello there"))

    // DEVELOPER-MESSAGE and human USER-MESSAGE omit agent/model identity; agent blocks display "Untitled" verbatim.
    expect(html).toContain(">Untitled<")
    expect(html).not.toContain("Default agent")
    const devOnly = render(createElement(SessionView, { entries: [sampleEntries[0]!] }))
    expect(devOnly).not.toContain("untitled")
    expect(devOnly).not.toContain("Untitled")
    const humanUserOnly = render(createElement(SessionView, { entries: [sampleEntries[1]!] }))
    expect(humanUserOnly).not.toContain("untitled")
    expect(humanUserOnly).not.toContain("Untitled")
    expect(humanUserOnly).toContain("USER-MESSAGE")
    expect(humanUserOnly).not.toContain("AGENT-MESSAGE")

    // External agent messages render as AGENT-MESSAGE blocks keeping user-block title color (text-brand),
    // and follow agent-message Display rules rather than user-message Display rules.
    const peerOnly = render(createElement(SessionView, { entries: [peerEntry] }))
    expect(peerOnly).toContain('data-kind="agent-message"')
    expect(peerOnly).toContain('data-sender-kind="session"')
    expect(peerOnly).toContain('aria-label="Collapse AGENT-MESSAGE"')
    expect(peerOnly).toContain("text-brand")
    expect(peerOnly).toContain("AGENT-MESSAGE")
    expect(peerOnly).not.toContain("USER-MESSAGE")
    expect(peerOnly).toContain("from peer-1")

    const peerHideUserHtml = render(
      createElement(SessionView, {
        entries: [sampleEntries[1]!, peerEntry],
        displayPreferences: {
          ...DEFAULT_SESSION_DISPLAY_PREFERENCES,
          blocks: {
            ...DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks,
            "user-message": "hide",
          },
        },
      }),
    )
    expect(peerHideUserHtml).not.toContain("hello there")
    expect(peerHideUserHtml).toContain("hi from peer")

    const peerHideAgentHtml = render(
      createElement(SessionView, {
        entries: [sampleEntries[1]!, peerEntry],
        displayPreferences: {
          ...DEFAULT_SESSION_DISPLAY_PREFERENCES,
          blocks: {
            ...DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks,
            "agent-message": "hide",
          },
        },
      }),
    )
    expect(peerHideAgentHtml).toContain("hello there")
    expect(peerHideAgentHtml).not.toContain("hi from peer")

    const peerCollapseAgentHtml = render(
      createElement(SessionView, {
        entries: [peerEntry],
        displayPreferences: {
          ...DEFAULT_SESSION_DISPLAY_PREFERENCES,
          blocks: {
            ...DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks,
            "agent-message": "collapse",
          },
        },
      }),
    )
    expect(peerCollapseAgentHtml).toContain('data-kind="agent-message" data-sender-kind="session" data-collapsed="true"')

    const insightsEmpty = render(createElement(SessionInsightsPanel, { entries: [...sampleEntries, thoughtEntry] }))
    expect(insightsEmpty).toContain("Token usage")
    expect(insightsEmpty).toContain("No token usage recorded yet")
    expect(insightsEmpty).not.toContain("Provider usage")
    expect(insightsEmpty).toContain("Activity")
    expect(insightsEmpty).toContain("User messages")
    expect(insightsEmpty).toContain("Agent messages")
    expect(insightsEmpty).toContain("Developer messages")
    expect(insightsEmpty).toContain("Thoughts")
    expect(insightsEmpty).not.toContain("Estimated by block type")

    const insightsPopulated = render(
      createElement(SessionInsightsPanel, {
        entries: [...sampleEntries, thoughtEntry],
        providerUsage: {
          inputTokens: 12_400,
          outputTokens: 3_200,
          reasoningTokens: 450,
          cachedTokens: 6_000,
          cacheMeasuredInputTokens: 10_000,
          modelCalls: 5,
          rewindCount: 2,
        },
      }),
    )
    expect(insightsPopulated).toContain("5 calls · 2 rewinds")
    expect(insightsPopulated).toContain("12,400")
    expect(insightsPopulated).toContain("6,000")
    expect(insightsPopulated).toContain("(60%)")
    expect(insightsPopulated).toContain("3,200")
    expect(insightsPopulated).toContain("Reasoning")
    expect(insightsPopulated).toContain("450")

    const insightsNoReasoningNoCache = render(
      createElement(SessionInsightsPanel, {
        entries: sampleEntries,
        providerUsage: {
          inputTokens: 800,
          outputTokens: 120,
          reasoningTokens: null,
          cachedTokens: null,
          cacheMeasuredInputTokens: null,
          modelCalls: 1,
          rewindCount: 0,
        },
      }),
    )
    expect(insightsNoReasoningNoCache).toContain("1 call")
    expect(insightsNoReasoningNoCache).not.toContain("rewinds")
    expect(insightsNoReasoningNoCache).not.toContain("Reasoning")
    expect(insightsNoReasoningNoCache).toContain("—")

    // Empty agent entries (tool/thought-only model calls with no text) are omitted from Session and stats.
    const emptyAgentEntry: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-empty-agent",
        contentId: "c-empty-agent",
        position: 7,
        turnId: "r2",
        kind: "agent-message",
        modelCallId: "m3",
        authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 7,
        parts: [{ kind: "text", text: "   " }],
      },
    }
    const emptyAgentHtml = render(createElement(SessionView, { entries: [emptyAgentEntry] }))
    expect(emptyAgentHtml).not.toContain("AGENT-MESSAGE")
    expect(emptyAgentHtml).toContain("No canonical history yet")
    expect(computeSessionStats([...sampleEntries, emptyAgentEntry]).agentMessages).toBe(1)

    expect(formatPayloadText('{"ok":true,"n":1}')).toEqual({
      isJson: true,
      text: '{\n  "ok": true,\n  "n": 1\n}',
    })
    expect(formatPayloadText("plain stdout")).toEqual({ isJson: false, text: "plain stdout" })

    // Paired tool panes keep baseline height for small or huge payloads, and expand within slack to avoid tiny scrollbars.
    expect(resolveScrollPaneHeight([48, 96])).toBe(TOOL_PANE_BASE_HEIGHT)
    expect(resolveScrollPaneHeight([217, 120])).toBe(217)
    expect(resolveScrollPaneHeight([260, 2_400])).toBe(260)
    expect(resolveScrollPaneHeight([600, 900])).toBe(TOOL_PANE_BASE_HEIGHT)

    const stats = computeSessionStats(sampleEntries)
    expect(stats.totalMessages).toBe(2)
    expect(stats.userMessages).toBe(1)
    expect(stats.agentMessages).toBe(1)
    expect(stats.developerMessages).toBe(1)
    expect(stats.toolCalls).toBe(1)
    expect(stats.mostUsedTool?.name).toBe("file_patch")

    expect(computeCacheHitPercent(undefined)).toBeNull()
    expect(
      computeCacheHitPercent({
        inputTokens: 1000,
        outputTokens: 100,
        reasoningTokens: null,
        cachedTokens: null,
        cacheMeasuredInputTokens: null,
        modelCalls: 1,
        rewindCount: 0,
      }),
    ).toBeNull()
    expect(
      computeCacheHitPercent({
        inputTokens: 1000,
        outputTokens: 100,
        reasoningTokens: null,
        cachedTokens: 0,
        cacheMeasuredInputTokens: 0,
        modelCalls: 1,
        rewindCount: 0,
      }),
    ).toBeNull()
    expect(
      computeCacheHitPercent({
        inputTokens: 1000,
        outputTokens: 100,
        reasoningTokens: null,
        cachedTokens: 0,
        cacheMeasuredInputTokens: 500,
        modelCalls: 1,
        rewindCount: 0,
      }),
    ).toBe(0)
    expect(
      computeCacheHitPercent({
        inputTokens: 15_000,
        outputTokens: 1_000,
        reasoningTokens: 50,
        cachedTokens: 5_000,
        cacheMeasuredInputTokens: 10_000,
        modelCalls: 2,
        rewindCount: 1,
      }),
    ).toBe(50)

    const barHtml = render(
      createElement(WorkspaceHeader, {
        title: "Session stats",
        currentView: "session",
        onViewChange: () => {},
        notifications: [],
        semanticEntries: sampleEntries,
        sessionProviderUsage: {
          inputTokens: 12_400,
          outputTokens: 3_200,
          reasoningTokens: 450,
          cachedTokens: 5_000,
          cacheMeasuredInputTokens: 10_000,
          modelCalls: 3,
          rewindCount: 1,
        },
        checkpointWindowSnapshot: null,
        checkpointWindowUsage: [],
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 0,
        needsHuman: false,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
      }),
    )
    expect(barHtml).toContain("justify-center")
    expect(barHtml).toContain("2 msgs")
    expect(barHtml).toContain("1 user")
    expect(barHtml).toContain("1 agent")
    expect(barHtml).toContain("1 tool")
    expect(barHtml).not.toContain("file_patch")
    expect(barHtml).not.toContain("lucide-message-square")
    expect(barHtml).not.toContain("lucide-wrench")
    expect(barHtml).toContain('data-slot="session-provider-usage"')
    expect(barHtml).toContain(">R<")
    expect(barHtml).toContain("12.4K")
    expect(barHtml).toContain(">W<")
    expect(barHtml).toContain("3.2K")
    expect(barHtml).toContain(">CH<")
    expect(barHtml).toContain("50%")
    expect(barHtml).toContain("lucide-arrow-up")
    expect(barHtml).toContain("lucide-arrow-down")
    expect(barHtml).not.toContain("token")
    const viewPanelMatch = barHtml.match(/data-slot="view-panel"[\s\S]*?<\/div>/)?.[0] ?? ""
    expect(viewPanelMatch).not.toContain("font-medium")
    expect(viewPanelMatch).not.toContain("font-semibold")

    // Canceled tools do not inflate the failed tool counter and ShellRenderer does not duplicate the outcome badge.
    const canceledShellEntry: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-canceled-shell",
        contentId: "c-canceled-shell",
        position: 99,
        turnId: "r2",
        kind: "agent-tool",
        authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 100,
        tool: {
          id: "t-cancel",
          kind: "agent-tool",
          modelCallId: "mc2",
          providerCallId: "call-cancel",
          parentInvocationId: null,
          name: "shell_command",
          outcome: "canceled",
          startedAt: 100,
          settledAt: 101,
          arguments: { id: "a-cancel", kind: "structured", value: { cmd: "sleep 30" } },
          result: {
            content: [{ id: "rc-1", kind: "text", text: "The tool call was canceled by the user after it started; it may have had effects." }],
            structured: null,
          },
          captures: [],
        },
      },
    }
    const canceledStats = computeSessionStats([...sampleEntries, canceledShellEntry])
    expect(canceledStats.toolCalls).toBe(2)
    expect(canceledStats.failedTools).toBe(0)
    const canceledHtml = render(createElement(SessionView, { entries: [canceledShellEntry] }))
    expect(canceledHtml.match(/>canceled</g)).toHaveLength(1)

    // SessionView marks user-role blocks (developer, human user, external peer) with data-pin-anchor and provides elastic bottom space.
    expect(html).toContain('data-slot="session-transcript"')
    expect(html).toContain('data-slot="session-extra-space"')
    expect(html).toContain('data-pin-anchor="entry:e1"')
    expect(html).toContain('data-pin-anchor="turn:r1:user"')
    expect(html).toContain('data-pin-anchor="turn:r2:user"')
    const liveHtml = render(
      createElement(SessionView, {
        entries: sampleEntries,
        liveEntries: [
          ...sampleEntries.map((item) => ({ item, live: false, pinAnchor: null })),
          {
            item: {
              body: null,
              entry: {
                id: "live:text:mc9:m9",
                contentId: "live:text:mc9:m9",
                position: 99,
                turnId: "r9",
                kind: "agent-message",
                modelCallId: "mc9",
                authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
                ownership: { kind: "local" },
                createdAt: 99,
                parts: [{ kind: "text", text: "Live streamed session text" }],
              },
            },
            live: true,
            pinAnchor: null,
          },
        ],
      }),
    )
    expect(liveHtml).toContain('data-live="true"')
    expect(liveHtml).toContain("Live streamed session text")
  })

  test("WindowSnapshotsView renders semantic snapshot items, transcripts, cleared tool results, and 3-group stacked stats", () => {
    const snapshot: CheckpointWindowSnapshot = {
      id: "ctx1",
      modelCallId: "m2",
      turnId: "r1",
      checkpointWindowPosition: 1,
      committedAt: 1,
      tools: [
        { name: "file_patch", description: "Apply a patch", parameters: { type: "object" } },
      ],
      items: [
        { kind: "system-message", sourceEntryId: "e0-sys", contentId: "c0-sys", byteLength: 400 },
        {
          kind: "developer-message",
          sourceEntryIds: ["e1", "e-foreign"],
          parts: [
            { kind: "entry", sourceEntryId: "e1", byteLength: 80 },
            {
              kind: "component",
              sourceEntryIds: ["e-foreign"],
              component: { id: "transcript:e-foreign", type: "transcript", heading: "Transcript", text: "# Transcript\n\nEarlier model turn." },
              byteLength: 120,
            },
          ],
          byteLength: 200,
        },
        { kind: "user-message", sourceEntryId: "e2", byteLength: 20, attachments: [] },
        { kind: "agent-thought", sourceEntryId: null, modelCallId: "m1", opaque: true, byteLength: 0 },
        { kind: "agent-message", sourceEntryId: "e4", modelCallId: "m1", byteLength: 36 },
        { kind: "agent-tool", sourceEntryId: "e3", modelCallId: "m1", resultCleared: true, inputByteLength: 60, resultByteLength: 66, resultMedia: [] },
      ],
      measurement: { method: "ashe-agent-estimator", methodVersion: 1, purpose: "analysis", coverage: "partial", knownSubtotal: 200, contributions: [{ contributionPosition: 0, basis: "ashe-agent-text-v1", methodVersion: 1, tokens: 200, representationIds: ["c0-sys"] }], unavailable: [{ contributionPosition: 4, reason: "opaque provider replay state is not measured" }] },
    }
    const systemEntry: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e0-sys",
        contentId: "c0-sys",
        position: 1,
        turnId: null,
        kind: "system-message",
        authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 1,
        content: { id: "e0-sys", kind: "text", text: "Harness rules for the session" },
      },
    }
    const html = render(createElement(WindowSnapshotsView, { snapshot, entries: [systemEntry, ...sampleEntries] }))
    expect(html).not.toContain("INSTRUCTION")
    expect(html).not.toContain("PROVIDER-MESSAGE")
    expect(html).toContain("TOOL-DEFINITIONS")
    expect(html.indexOf("TOOL-DEFINITIONS")).toBeLessThan(html.indexOf("SYSTEM-MESSAGE"))
    expect(html).not.toContain("<time")
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("1 tool")
    expect(html).toContain("SYSTEM-MESSAGE")
    expect(html).toContain("Harness instructions")
    expect(html).toContain("Harness rules for the session")
    expect(html).toContain("Peer developer")
    expect(html).toContain("Workspace state")
    expect(html).toContain("Transcript")
    expect(html).toContain("Earlier model turn.")
    expect(html.match(/DEVELOPER-MESSAGE/g)).toHaveLength(1)
    expect(html).toContain("Result cleared to free context")
    expect(html).toContain("AA")
    expect(html).toContain("~100")
    expect(html).not.toContain("inherited from")
    expect(html).not.toContain("FORK-POINT")

    // Provider inputTokens is the checkpoint window size; opaque thoughts are bounded by prior reasoningTokens and input gap.
    const usage = [
      { modelCallId: "m1", providerUsage: { inputTokens: 200, outputTokens: 525, totalTokens: 725, reasoningTokens: 500, cachedTokens: null } },
      { modelCallId: "m2", providerUsage: { inputTokens: 720, outputTokens: 30, totalTokens: 750, reasoningTokens: null, cachedTokens: null } },
    ]
    const stats = computeWindowSnapshotStats(snapshot, [systemEntry, ...sampleEntries], usage)
    expect(stats).not.toBeNull()
    expect(stats?.checkpointWindowTokens).toBe(720)
    expect(stats?.checkpointWindowTokensSource).toBe("provider")
    expect(stats?.groups.map((group) => group.label)).toEqual(["Harness", "Agent output", "User messages"])
    expect(stats?.groups[0]?.subgroups.map((sub) => sub.label)).toEqual([
      "System message",
      "Tool definitions",
      "Developer messages",
      "Tool results",
    ])
    const agentGroup = stats?.groups.find((group) => group.id === "agent-output")
    expect(agentGroup?.detail).toBe("includes opaque reasoning")
    expect(agentGroup?.tokens).toBeGreaterThan(400)
    expect(stats?.providerInputTokens).toBe(720)
    expect(stats?.providerOutputTokens).toBe(30)

    const barHtml = render(
      createElement(WorkspaceHeader, {
        title: "Window stats",
        currentView: "window-snapshots",
        onViewChange: () => {},
        notifications: [],
        semanticEntries: [systemEntry, ...sampleEntries],
        checkpointWindowSnapshot: snapshot,
        checkpointWindows: [
          { position: 1, createdAt: 1, snapshotCount: 1, latestSnapshotId: "ctx1", latestCommittedAt: 1 },
          { position: 2, createdAt: 2, snapshotCount: 1, latestSnapshotId: "ctx2", latestCommittedAt: 2 },
        ],
        onSelectCheckpointWindow: () => {},
        checkpointWindowUsage: usage,
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 0,
        needsHuman: false,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
      }),
    )
    expect(barHtml).toContain("720")
    expect(barHtml).not.toContain("tokens")
    expect(barHtml).not.toContain("30 out")
    expect(barHtml).toContain('data-slot="window-snapshots-bar"')
    expect(barHtml).not.toContain("max-w-44")
    expect(barHtml).not.toContain("Harness")
    expect(barHtml).not.toContain("Agent output")
    expect(barHtml).toContain("partial")
    expect(barHtml).toContain("Window 1")
    expect(barHtml).toContain('data-slot="window-snapshots-switcher"')

    expect(formatTokens(754)).toBe("754")
    expect(formatTokens(754, true)).toBe("~754")
    expect(formatTokens(1_000)).toBe("1K")
    expect(formatTokens(4_710)).toBe("4.7K")
    expect(formatTokens(79_124, true)).toBe("~79.1K")
    expect(formatTokens(999_950)).toBe("1M")
    expect(formatTokens(1_240_000)).toBe("1.2M")
  })

  test("external image destinations render as inert consent placeholders and raw HTML is never evaluated", () => {
    const mediaProjection: SessionProjection = {
      ...projection,
      items: [
        ...projection.items.slice(0, 1),
        { kind: "agent", id: "r1:2", seq: 4, runId: "r1", status: "running", error: null, parts: [{ type: "text", id: "x2", modelCallId: "m1", text: "look ![chart](https://example.test/chart.png) <script>alert(1)</script> [bad](javascript:alert(1))" }] },
      ],
    }
    const html = render(createElement(ChatView, { projection: mediaProjection, observation, onRewind: () => {}, onFork: () => {} }))
    expect(html).toContain("External image: chart")
    expect(html).toContain("https://example.test/chart.png")
    expect(html).toContain("Load")
    expect(html).not.toContain("<img src=\"https://example.test")
    expect(html).not.toContain("<script>")
    expect(html).not.toContain("javascript:alert")
  })

  test("WindowSnapshotsView has an explicit empty state and Chat ViewPanel activity persists when idle", () => {
    const renderChatHeader = (nextProjection: SessionProjection) =>
      render(
        createElement(WorkspaceHeader, {
          title: "Chat",
          currentView: "chat",
          onViewChange: () => {},
          projection: nextProjection,
          onReveal: () => {},
          notifications: [],
          semanticEntries: [],
          checkpointWindowSnapshot: null,
          checkpointWindowUsage: [],
          sidebarPinned: true,
          onToggleSidebar: () => {},
          attentionCount: 0,
          needsHuman: false,
          shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
        }),
      )
    expect(render(createElement(WindowSnapshotsView, { snapshot: null }))).toContain("No successful model request is retained")
    const activeHtml = renderChatHeader(projection)
    expect(activeHtml).toContain("thinking about the task")
    expect(activeHtml).toContain("file_patch")
    expect(activeHtml).toContain("a.ts")
    expect(activeHtml).toContain('data-slot="tooltip-trigger"')
    expect(activeHtml).not.toContain('title="thinking about the task')

    const idleProjection: SessionProjection = { ...projection, runId: null }
    const idleHtml = renderChatHeader(idleProjection)
    expect(idleHtml).toContain("thinking about the task")
    expect(idleHtml).toContain("file_patch")

    const emptyHtml = renderChatHeader({ ...idleProjection, items: [] })
    expect(emptyHtml).toContain("No agent activity yet")
    expect(emptyHtml).not.toContain("Working…")

    // Active empty projection never renders a Working… placeholder.
    const activeEmptyHtml = renderChatHeader({ ...projection, items: [] })
    expect(activeEmptyHtml).toContain("No agent activity yet")
    expect(activeEmptyHtml).not.toContain("Working…")

    // A newer thought after a tool call hides the older tool and takes the full bar.
    const thoughtAfterToolProjection: SessionProjection = {
      ...projection,
      items: [
        projection.items[0]!,
        {
          kind: "agent",
          id: "r1:1",
          seq: 3,
          runId: "r1",
          status: "running",
          error: null,
          parts: [
            { type: "reasoning", id: "th1", modelCallId: "m1", text: "first thought" },
            { type: "tool", id: "t1", modelCallId: "m1", name: "file_patch", argsText: "{\"path\":\"a.ts\"}", started: true, result: { content: "+ added", outcome: "success" }, programCalls: [] },
            { type: "reasoning", id: "th2", modelCallId: "m2", text: "newer thought takes full bar" },
          ],
        },
      ],
    }
    expect(findLatestActivity(thoughtAfterToolProjection)).toEqual({
      thought: { type: "reasoning", id: "th2", modelCallId: "m2", text: "newer thought takes full bar" },
      tool: null,
    })
    const thoughtFullHtml = renderChatHeader(thoughtAfterToolProjection)
    expect(thoughtFullHtml).toContain("newer thought takes full bar")
    expect(thoughtFullHtml).not.toContain("file_patch")
    expect(thoughtFullHtml).not.toContain("basis-1/2")
  })

  test("NotificationBar aligns its primary action and trailing slots with WorkspaceHeader and expands a 5-row scrollable list", () => {
    const entries: ReadonlyArray<NotificationEntry> = [
      { id: "n6", kind: "notice", tone: "destructive", timestamp: 600, message: "Latest alert on top", actionLabel: "Retry", onAction: () => {}, onDismiss: () => {} },
      { id: "n5", kind: "notice", tone: "warning", timestamp: 500, message: "Fifth entry", actionLabel: "Resume", onAction: () => {}, secondaryActionLabel: "Open", onSecondaryAction: () => {}, onDismiss: () => {} },
      { id: "n4", kind: "notice", tone: "info", timestamp: 400, message: "Fourth entry", onDismiss: () => {} },
      { id: "n3", kind: "notice", tone: "info", timestamp: 300, message: "Third entry", onDismiss: () => {} },
      { id: "n2", kind: "notice", tone: "info", timestamp: 200, message: "Second entry", onDismiss: () => {} },
      { id: "n1", kind: "notice", tone: "info", timestamp: 100, message: "First entry", onDismiss: () => {} },
    ]

    const collapsedHtml = render(createElement(NotificationBar, { entries }))
    expect(collapsedHtml).toContain("Latest alert on top")
    expect(collapsedHtml).not.toContain("Fifth entry")
    expect(collapsedHtml).not.toContain('data-slot="notification-bar-list"')
    expect(collapsedHtml).toContain(">6</span>")
    // Full collapsed bar carries the destructive tint seamlessly across the non-button bell indicator.
    expect(collapsedHtml).toMatch(/data-slot="notification-bar"[^>]*bg-destructive\/5/)
    expect(collapsedHtml).toContain('<span data-slot="notification-bar-indicator"')
    // Primary action slot and trailing slot share the fixed alignment widths (w-36 and w-12).
    expect(collapsedHtml).toMatch(/data-slot="notification-primary-action-slot"[^>]*w-36/)
    expect(collapsedHtml).toMatch(/data-slot="notification-trailing-slot"[^>]*w-12/)
    // Dismiss button sits immediately to the right of the primary action button.
    expect(collapsedHtml.indexOf(">Retry</button>")).toBeLessThan(collapsedHtml.indexOf('aria-label="Dismiss notification"'))

    const expandedHtml = render(createElement(NotificationBar, { entries, defaultExpanded: true }))
    expect(expandedHtml).toContain('data-slot="notification-bar-list"')
    expect(expandedHtml).toContain("Latest alert on top")
    expect(expandedHtml).toContain("Fifth entry")
    expect(expandedHtml).toContain(">Open</button>")
    expect(expandedHtml).toContain(">Resume</button>")
    expect(expandedHtml.indexOf("Latest alert on top")).toBeLessThan(expandedHtml.indexOf("Fifth entry"))
    expect(expandedHtml.match(/aria-label="Dismiss notification"/g)).toHaveLength(6)
    expect(expandedHtml.match(/data-slot="notification-primary-action-slot"/g)).toHaveLength(6)
    expect(expandedHtml.match(/data-slot="notification-trailing-slot"/g)).toHaveLength(6)
  })

  test("WorkspaceHeader omits any Working badge near the session title while keeping Needs you and aligned right-hand slots", () => {
    const idleHeader = render(
      createElement(WorkspaceHeader, {
        title: "Active run",
        currentView: "chat",
        onViewChange: () => {},
        notifications: [],
        semanticEntries: [],
        checkpointWindowSnapshot: null,
        checkpointWindowUsage: [],
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 0,
        needsHuman: false,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
      }),
    )
    expect(idleHeader).toContain("Active run")
    expect(idleHeader).not.toContain("Working")
    expect(idleHeader).not.toContain("Needs you")
    expect(idleHeader).toContain('aria-label="View"')
    expect(idleHeader).toMatch(/aria-label="View"[^>]*w-36/)
    expect(idleHeader).not.toContain("lucide-chevron-down")
    expect(idleHeader).toMatch(/data-slot="secondary-window-toggle-slot"[^>]*w-12/)
    expect(idleHeader).not.toContain('data-slot="secondary-window-toggle"')
    expect(idleHeader).not.toContain('data-slot="notification-bar"')

    const withNoticeHeader = render(
      createElement(WorkspaceHeader, {
        title: "Active run",
        currentView: "chat",
        onViewChange: () => {},
        notifications: [{ id: "err-1", kind: "notice", tone: "destructive", timestamp: 1, message: "Connection failed" }],
        semanticEntries: [],
        checkpointWindowSnapshot: null,
        checkpointWindowUsage: [],
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 0,
        needsHuman: false,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
      }),
    )
    expect(withNoticeHeader).toContain('data-slot="notification-bar"')
    expect(withNoticeHeader).toContain("Connection failed")

    const sessionHeader = render(
      createElement(WorkspaceHeader, {
        title: "Active run",
        currentView: "session",
        onViewChange: () => {},
        notifications: [],
        semanticEntries: sampleEntries,
        checkpointWindowSnapshot: null,
        checkpointWindowUsage: [],
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 0,
        needsHuman: false,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
        hasSecondaryContent: true,
        secondaryWindowOpen: false,
        onToggleSecondaryWindow: () => {},
      }),
    )
    expect(sessionHeader).toContain('data-slot="secondary-window-toggle-slot"')
    expect(sessionHeader).toContain('data-slot="secondary-window-toggle"')

    const attentionHeader = render(
      createElement(WorkspaceHeader, {
        title: "Active run",
        currentView: "chat",
        onViewChange: () => {},
        notifications: [],
        semanticEntries: [],
        checkpointWindowSnapshot: null,
        checkpointWindowUsage: [],
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 1,
        needsHuman: true,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
      }),
    )
    expect(attentionHeader).toContain("Needs you")
    expect(attentionHeader).not.toContain("Working")
    expect(attentionHeader).not.toContain('data-slot="header-fork-link"')

    const forkedChatHeader = render(
      createElement(WorkspaceHeader, {
        title: "Branch run",
        forkedFrom: { sessionId: "parent-1", runId: "r1" },
        onNavigateForkPoint: () => {},
        currentView: "chat",
        onViewChange: () => {},
        notifications: [],
        semanticEntries: [],
        checkpointWindowSnapshot: null,
        checkpointWindowUsage: [],
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 0,
        needsHuman: false,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
      }),
    )
    expect(forkedChatHeader).toContain('data-slot="header-fork-link"')
    expect(forkedChatHeader).toContain(">fork<")
    expect(forkedChatHeader).toContain("Forked from parent-1")
    expect(forkedChatHeader).not.toContain("lucide-git-fork")

    const forkedSessionHeader = render(
      createElement(WorkspaceHeader, {
        title: "Branch run",
        forkedFrom: { sessionId: "parent-1", runId: "r1" },
        onNavigateForkPoint: () => {},
        currentView: "session",
        onViewChange: () => {},
        notifications: [],
        semanticEntries: [],
        checkpointWindowSnapshot: null,
        checkpointWindowUsage: [],
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 0,
        needsHuman: false,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
      }),
    )
    expect(forkedSessionHeader).toContain('data-slot="header-fork-link"')

    const forkedWindowSnapshotHeader = render(
      createElement(WorkspaceHeader, {
        title: "Branch run",
        forkedFrom: { sessionId: "parent-1", runId: "r1" },
        onNavigateForkPoint: () => {},
        currentView: "window-snapshots",
        onViewChange: () => {},
        notifications: [],
        semanticEntries: [],
        checkpointWindowSnapshot: null,
        checkpointWindowUsage: [],
        sidebarPinned: true,
        onToggleSidebar: () => {},
        attentionCount: 0,
        needsHuman: false,
        shortcuts: { typeToFocus: true, sendWhileRunning: "steer-on-enter" },
      }),
    )
    expect(forkedWindowSnapshotHeader).not.toContain('data-slot="header-fork-link"')
  })

  test("SessionView places one FORK-POINT block at the inherited-to-local boundary with a clickable parent link and keeps inherited developer blocks separate", () => {
    const inheritedDev: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-inh-dev",
        contentId: "c-inh-dev",
        position: 1,
        turnId: null,
        kind: "developer-message",
        authorship: { sessionId: "grandparent-1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "inherited", sourceSessionId: "grandparent-1", sourceEntryId: "gp-1" },
        createdAt: 1,
        components: [{ id: "comp-inh", type: "state", heading: "Inherited context", text: "from grandparent" }],
      },
    }
    const inheritedUser: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-inh-user",
        contentId: "c-inh-user",
        position: 2,
        turnId: "r1",
        kind: "user-message",
        authorship: { sessionId: "parent-1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "inherited", sourceSessionId: "parent-1", sourceEntryId: "p-1" },
        createdAt: 2,
        inputId: "in-1",
        sender: { kind: "login", loginId: "owner" },
        parts: [{ kind: "text", text: "inherited question" }],
      },
    }
    const localDev: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-loc-dev",
        contentId: "c-loc-dev",
        position: 3,
        turnId: null,
        kind: "developer-message",
        authorship: { sessionId: "child-1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 3,
        components: [{ id: "comp-loc", type: "notification", heading: "Fork notice", text: "forked here" }],
      },
    }
    const localUser: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-loc-user",
        contentId: "c-loc-user",
        position: 4,
        turnId: "r2",
        kind: "user-message",
        authorship: { sessionId: "child-1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 4,
        inputId: "in-2",
        sender: { kind: "login", loginId: "owner" },
        parts: [{ kind: "text", text: "local follow-up" }],
      },
    }

    // Adjoining inherited and local developer messages never merge across the fork boundary.
    const separated = buildSessionEntries([inheritedDev, localDev], undefined)
    expect(separated).toHaveLength(2)
    expect(findForkPointIndex(separated, false)).toBe(1)

    // Fork-of-a-fork renders one FORK-POINT block for the immediate parent between inherited and local history.
    const mixedHtml = render(
      createElement(SessionView, {
        entries: [inheritedDev, inheritedUser, localDev, localUser],
        forkedFrom: { sessionId: "parent-1", runId: "r1" },
        forkCreatedAt: 1_700_000_000_000,
      }),
    )
    expect(mixedHtml.match(/data-slot="fork-point-block"/g)).toHaveLength(1)
    expect(mixedHtml).toContain("FORK-POINT")
    expect(mixedHtml).toContain('href="/sessions/parent-1"')
    expect(mixedHtml).not.toContain("inherited from")
    expect(mixedHtml).not.toContain("grandparent-1")
    expect(mixedHtml.indexOf("inherited question")).toBeLessThan(mixedHtml.indexOf('data-slot="fork-point-block"'))
    expect(mixedHtml.indexOf('data-slot="fork-point-block"')).toBeLessThan(mixedHtml.indexOf("local follow-up"))

    // Fresh fork (all entries inherited) places FORK-POINT at the bottom.
    const freshForkHtml = render(
      createElement(SessionView, {
        entries: [inheritedDev, inheritedUser],
        forkedFrom: { sessionId: "parent-1", runId: "r1" },
      }),
    )
    expect(freshForkHtml.indexOf("inherited question")).toBeLessThan(freshForkHtml.indexOf('data-slot="fork-point-block"'))

    // When all loaded entries are local and older history remains unloaded, wait before placing FORK-POINT.
    const unloadedHtml = render(
      createElement(SessionView, {
        entries: [localUser],
        forkedFrom: { sessionId: "parent-1", runId: "r1" },
        hasOlderHistory: true,
      }),
    )
    expect(unloadedHtml).not.toContain('data-slot="fork-point-block"')

    // When no inherited entries remain and no older history exists, place FORK-POINT at the top.
    const rewoundForkHtml = render(
      createElement(SessionView, {
        entries: [localUser],
        forkedFrom: { sessionId: "parent-1", runId: "r1" },
        hasOlderHistory: false,
      }),
    )
    expect(rewoundForkHtml.indexOf('data-slot="fork-point-block"')).toBeLessThan(rewoundForkHtml.indexOf("local follow-up"))

    // Settings → Session renders the parent session ID as a clickable link when navigation is provided.
    const settingsHtml = render(
      createElement(SessionSettingsPanel, {
        activeSessionId: "child-1",
        projection: { ...projection, forkedFrom: { sessionId: "parent-1", runId: "r1" } },
        onOpenForkParent: () => {},
      }),
    )
    expect(settingsHtml).toContain("Forked from")
    expect(settingsHtml).toContain('href="/sessions/parent-1"')
  })

  test("InputComposer swaps Stop and Send, shows concrete effort and Untitled without an agent icon, and moves status notices to InputComposerBanner", () => {
    expect(composerPrimaryAction({ isRunning: false, stopping: false, canSend: false })).toBe("send")
    expect(composerPrimaryAction({ isRunning: false, stopping: false, canSend: true })).toBe("send")
    expect(composerPrimaryAction({ isRunning: true, stopping: false, canSend: false })).toBe("stop")
    expect(composerPrimaryAction({ isRunning: true, stopping: false, canSend: true })).toBe("send")
    expect(composerPrimaryAction({ isRunning: true, stopping: true, canSend: true })).toBe("stop")

    const baseDraft: Draft = {
      version: 1,
      id: "d1",
      authority: "h1:login:alice",
      sessionId: "s1",
      writerId: "w1",
      text: "",
      mode: "steer",
      selection: {},
      attachments: [],
      updatedAt: 1,
      source: null,
    }

    const clientWithCatalog = fakeClient()
    clientWithCatalog.store.setState({
      status: "connected",
      models: [
        {
          id: "model-a",
          name: "Model A",
          contextLimit: 200_000,
          maxCheckpointWindowSize: 200_000,
          imageInput: false,
          pdfInput: false,
          temperatureCapable: true,
          temperature: 0.7,
          reasoningEfforts: ["low", "medium", "high"],
          reasoningEffort: "high",
        },
        {
          id: "model-b",
          name: "Model B",
          contextLimit: 400_000,
          maxCheckpointWindowSize: 400_000,
          imageInput: false,
          pdfInput: false,
          temperatureCapable: true,
          temperature: 0.5,
          reasoningEfforts: ["low", "high"],
          reasoningEffort: "low",
        },
      ],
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
          key: "reviewer",
          title: "Reviewer",
          description: "Code reviewer",
          preferredSettings: {
            model: { id: "model-b", temperature: 0.2, reasoningEffort: "high" },
            maxCheckpointWindowSize: 250_000,
          },
          titleFile: { state: "absent" },
          builtin: true,
          providerId: null,
          toolsets: [],
        },
      ],
      defaultModel: "model-a",
      defaultTitle: "untitled",
    })
    clientWithCatalog.store.getInitialState = clientWithCatalog.store.getState
    const renderWithCatalog = (node: ReactNode) =>
      renderToStaticMarkup(createElement(ClientProvider, { client: clientWithCatalog, children: node }))

    const emptyRunningHtml = renderWithCatalog(
      createElement(InputComposer, {
        sessionId: "s1",
        draftStore: null,
        authority: null,
        draft: baseDraft,
        onDraft: () => {},
        projection,
        observation,
        pending: [],
      }),
    )
    expect(emptyRunningHtml).toContain('aria-label="Stop"')
    expect(emptyRunningHtml).not.toContain(">Send<")
    // Concrete resolved reasoning effort ("High") is shown, never "Default", using the same text-xs size as the View menu.
    expect(emptyRunningHtml).toContain('aria-label="Model: Model A High"')
    expect(emptyRunningHtml).toMatch(/aria-label="Model: Model A High"[^>]*class="[^"]*\btext-xs\b/)
    expect(emptyRunningHtml).toContain(">High<")
    expect(emptyRunningHtml).not.toContain(">Default<")
    // Title picker shows "Untitled" verbatim with no agent icon and uses text-xs.
    expect(emptyRunningHtml).toContain(">Untitled<")
    expect(emptyRunningHtml).toMatch(/aria-label="Title"[^>]*class="[^"]*\btext-xs\b/)
    expect(emptyRunningHtml).not.toContain("Default agent")
    expect(emptyRunningHtml).not.toContain("lucide-bot")

    const idleObservation: SessionObservation = {
      ...observation,
      execution: { ...observation.execution, activeTurnId: null, activity: "idle" },
    }
    const idleHtml = renderWithCatalog(
      createElement(InputComposer, {
        sessionId: "s1",
        draftStore: null,
        authority: null,
        draft: { ...baseDraft, selection: { model: { id: "model-a", reasoningEffort: "low" } } },
        onDraft: () => {},
        projection: { ...projection, runId: null },
        observation: idleObservation,
        pending: [],
      }),
    )
    expect(idleHtml).toContain(">Send<")
    expect(idleHtml).not.toContain('aria-label="Stop"')
    expect(idleHtml).not.toContain('data-slot="input-composer-banner"')
    expect(idleHtml).not.toContain("Applies next turn")
    expect(idleHtml).not.toContain("Applies on send")

    const centeredHtml = renderWithCatalog(
      createElement(InputComposer, {
        variant: "centered",
        sessionId: "s1",
        draftStore: null,
        authority: null,
        draft: baseDraft,
        onDraft: () => {},
        projection: { ...projection, runId: null, items: [] },
        observation: idleObservation,
        pending: [],
      }),
    )
    expect(centeredHtml).toContain('data-slot="composer-centered-host"')
    expect(centeredHtml).toContain('data-variant="centered"')
    expect(centeredHtml).toContain('aria-label="Title"')
    expect(centeredHtml).toContain('aria-label="Model: Model A High"')
    expect(centeredHtml).toContain(">Send<")

    const baseRouteHtml = renderWithCatalog(
      createElement(InputComposer, {
        variant: "centered",
        sessionId: null,
        draftStore: null,
        authority: null,
        draft: baseDraft,
        onDraft: () => {},
        projection: undefined,
        observation: undefined,
        pending: [],
      }),
    )
    expect(baseRouteHtml).toContain('data-slot="composer-centered-host"')
    expect(baseRouteHtml).toContain('data-variant="centered"')
    expect(baseRouteHtml).not.toContain("Applies next turn")
    expect(baseRouteHtml).toContain(">Send<")

    // New sessions apply defaultTitle and its preferredSettings automatically.
    const defaultTitleClient = fakeClient()
    defaultTitleClient.store.setState({
      ...clientWithCatalog.store.getState(),
      defaultTitle: "reviewer",
    })
    defaultTitleClient.store.getInitialState = defaultTitleClient.store.getState
    const defaultTitleNewHtml = renderToStaticMarkup(
      createElement(ClientProvider, {
        client: defaultTitleClient,
        children: createElement(InputComposer, {
          variant: "centered",
          sessionId: null,
          draftStore: null,
          authority: null,
          draft: baseDraft,
          onDraft: () => {},
          projection: undefined,
          observation: undefined,
          pending: [],
        }),
      }),
    )
    expect(defaultTitleNewHtml).toContain(">Reviewer<")
    expect(defaultTitleNewHtml).toContain('aria-label="Model: Model B High"')

    // New sessions ignore unconfigured model preferences and fall back to the configured default model.
    const unconfiguredPrefHtml = renderWithCatalog(
      createElement(InputComposer, {
        variant: "centered",
        sessionId: null,
        draftStore: null,
        authority: null,
        draft: { ...baseDraft, text: "Hello", selection: { model: { id: "removed-model" } } },
        onDraft: () => {},
        projection: undefined,
        observation: undefined,
        pending: [],
      }),
    )
    expect(unconfiguredPrefHtml).toContain('aria-label="Model: Model A High"')
    expect(unconfiguredPrefHtml).not.toContain("No model")
    expect(unconfiguredPrefHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>.*?Send<\/span><\/button>/)

    // Without a configured model, "No model" is shown as a client-only state and Send/Retry remain disabled.
    const noModelClient = fakeClient()
    noModelClient.store.setState({ status: "connected", models: [], defaultModel: null, titles: [], defaultTitle: null })
    noModelClient.store.getInitialState = noModelClient.store.getState
    const noModelNewHtml = renderToStaticMarkup(
      createElement(ClientProvider, {
        client: noModelClient,
        children: createElement(InputComposer, {
          variant: "centered",
          sessionId: null,
          draftStore: null,
          authority: null,
          draft: { ...baseDraft, text: "Cannot submit without model" },
          onDraft: () => {},
          projection: undefined,
          observation: undefined,
          pending: [],
        }),
      }),
    )
    expect(noModelNewHtml).toContain('aria-label="Model: No model"')
    expect(noModelNewHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*?Send<\/span><\/button>/)

    const retryWithoutModelHtml = renderWithCatalog(
      createElement(InputComposer, {
        sessionId: "s1",
        draftStore: null,
        authority: null,
        draft: { ...baseDraft, text: "Still blocked" },
        onDraft: () => {},
        projection: { ...projection, runId: null, model: null },
        observation: {
          ...idleObservation,
          execution: { ...idleObservation.execution, canRetry: true, retryReason: "failed" },
        },
        pending: [],
        onRetry: () => {},
      }),
    )
    expect(retryWithoutModelHtml).toContain('aria-label="Model: No model"')
    expect(retryWithoutModelHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*?Send<\/span><\/button>/)
    expect(retryWithoutModelHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*?<span>Retry<\/span><\/button>/)
  })

  test("formats sub-minute times, Untitled labels, 2D Checkpoint Window tabs, Window size ring, and inspector header tabs", () => {
    const now = 1_700_000_000_000
    expect(formatFriendlyRelativeTime(now - 55_000, now)).toBe("Just now")
    expect(formatRelativeTime(now - 55_000, now)).toBe("Just now")
    expect(formatFriendlyRelativeTime(now - 60_000, now)).toBe("1 min ago")
    expect(formatRelativeTime(now - 60_000, now)).toBe("1m ago")

    expect(formatTitleLabel("untitled")).toBe("Untitled")
    expect(formatTitleLabel(null)).toBe("Untitled")
    expect(formatTitleLabel("reviewer")).toBe("reviewer")

    const insightsPanelHtml = render(
      createElement(WindowSnapshotsInsightsPanel, {
        snapshot: {
          id: "ctx2",
          modelCallId: "m2",
          turnId: "r2",
          checkpointWindowPosition: 2,
          committedAt: 2,
          tools: [{ name: "file_patch", description: "Patch", parameters: { type: "object" } }],
          items: [{ kind: "user-message", sourceEntryId: "e2", byteLength: 20, attachments: [] }],
          measurement: { method: "ashe-agent-estimator", methodVersion: 1, purpose: "analysis", coverage: "complete", knownSubtotal: 50, contributions: [], unavailable: [] },
        },
        checkpointWindows: [
          { position: 1, createdAt: 1, snapshotCount: 1, latestSnapshotId: "ctx1", latestCommittedAt: 1 },
          { position: 2, createdAt: 2, snapshotCount: 1, latestSnapshotId: "ctx2", latestCommittedAt: 2 },
        ],
        snapshots: [
          { id: "ctx1", modelCallId: "m1", turnId: "r1", checkpointWindowPosition: 1, committedAt: 1, itemCount: 3, toolCount: 1, body: { contentId: "c-ctx1", referenceId: "ctx1", byteLength: 120 } },
          { id: "ctx2", modelCallId: "m2", turnId: "r2", checkpointWindowPosition: 2, committedAt: 2, itemCount: 1, toolCount: 1, body: { contentId: "c-ctx2", referenceId: "ctx2", byteLength: 200 } },
        ],
        latestSnapshotId: "ctx2",
        onSelectCheckpointWindow: () => {},
        onSelectSnapshot: () => {},
        entries: sampleEntries,
        usage: [],
      }),
    )
    expect(insightsPanelHtml).toContain('data-slot="window-snapshots-insights-panel"')
    expect(insightsPanelHtml).toContain('data-slot="window-snapshots-tabs"')
    expect(insightsPanelHtml).toContain("Windows")
    expect(insightsPanelHtml).toContain("Window 2")
    expect(insightsPanelHtml).toContain("Window 1")
    expect(insightsPanelHtml).toContain('data-slot="window-snapshots-list"')
    expect(insightsPanelHtml).toContain("System message")
    expect(insightsPanelHtml).toContain("Tool definitions")
    expect(insightsPanelHtml).toContain(">1 offered tool<")
    expect(insightsPanelHtml).toContain("Developer messages")
    expect(insightsPanelHtml).toContain("Tool results")
    expect(insightsPanelHtml).toContain("Agent output")
    expect(insightsPanelHtml).toContain("User messages")
    expect(insightsPanelHtml).toContain("~4 chars/token")

    const ringHtml = render(
      createElement(
        TooltipProvider,
        null,
        createElement(CheckpointWindowSizeRing, {
          checkpointWindow: {
            position: 1,
            checkpointWindowSize: 80_000,
            maxCheckpointWindowSize: 200_000,
            reserve: 40_000,
            latestSnapshotId: "ctx2",
          },
          onClick: () => {},
        }),
      ),
    )
    expect(ringHtml).toContain('data-slot="checkpoint-window-size-ring"')
    expect(ringHtml).toContain("Window size 50%")
    expect(ringHtml).toContain(">50%<")
    expect(ringHtml).not.toContain("Max window size")

    const chatTabsHtml = render(
      createElement(SessionInspectorHeaderTabs, {
        mode: "chat",
        tab: "title",
        onTabChange: () => {},
        pendingPermissions: 2,
      }),
    )
    expect(chatTabsHtml).toContain('data-slot="secondary-window-tabs"')
    expect(chatTabsHtml).not.toContain("Insights")
    expect(chatTabsHtml).toContain("Title")
    expect(chatTabsHtml).toContain("Timelines")
    expect(chatTabsHtml).not.toContain("Permissions")
    expect(chatTabsHtml).toContain(">2<")
    expect(chatTabsHtml.indexOf("Title")).toBeLessThan(chatTabsHtml.indexOf("Timelines"))

    const sessionTabsHtml = render(
      createElement(SessionInspectorHeaderTabs, {
        mode: "session",
        tab: "insights",
        onTabChange: () => {},
        pendingPermissions: 0,
      }),
    )
    expect(sessionTabsHtml).toContain("Title")
    expect(sessionTabsHtml).toContain("Timelines")
    expect(sessionTabsHtml).toContain("Insights")
    expect(sessionTabsHtml).toContain("Display")
    expect(sessionTabsHtml.indexOf("Title")).toBeLessThan(sessionTabsHtml.indexOf("Timelines"))
    expect(sessionTabsHtml.indexOf("Timelines")).toBeLessThan(sessionTabsHtml.indexOf("Insights"))
    expect(sessionTabsHtml.indexOf("Insights")).toBeLessThan(sessionTabsHtml.indexOf("Display"))
    expect(chatTabsHtml).not.toContain("Display")

    const inspectorBodyHtml = render(
      createElement(SessionInspectorBody, {
        sessionId: "s1",
        mode: "session",
        tab: "insights",
        projection,
        semanticEntries: sampleEntries,
      }),
    )
    expect(inspectorBodyHtml).toContain('data-slot="session-insights-panel"')

    // Uncached timelines/title view omit instant loading text to avoid fast-RPC flashes.
    const uncachedTimelinesHtml = render(
      createElement(SessionInspectorBody, {
        sessionId: "s1",
        mode: "chat",
        tab: "timelines",
        projection,
        semanticEntries: sampleEntries,
      }),
    )
    expect(uncachedTimelinesHtml).toContain('data-slot="timelines-loading"')
    expect(uncachedTimelinesHtml).not.toContain("Loading timelines")
    expect(uncachedTimelinesHtml).not.toContain("No timelines yet.")

    // Preloaded/cached timelines and title view render immediately when the tab opens.
    const preloadedClient = fakeClient()
    preloadedClient.store.setState({
      timelines: {
        s1: {
          currentCheckpointWindowPosition: 1,
          secondaryTimelines: [],
          primaryTimeline: [],
          trimmedOpenCount: 0,
        },
      },
      titleViews: {
        s1: {
          title: "reviewer",
          displayTitle: "Reviewer",
          description: "Reviews changes",
          preferredSettings: {
            model: { id: "model-b", temperature: 0.2, reasoningEffort: "high" },
            maxCheckpointWindowSize: 250_000,
          },
          builtin: true,
          providerId: null,
          toolsets: [],
          instructions: { source: "title", text: "Check every diff carefully." },
          rules: [{ permission: "shell", pattern: "git status*", action: "allow", granted: true }],
          grants: [{ sessionId: "s1", title: "reviewer", position: 1, permission: "shell", pattern: "git status*" }],
          hasGrants: true,
        },
      },
    })
    preloadedClient.store.getInitialState = preloadedClient.store.getState
    const preloadedTimelinesHtml = renderToStaticMarkup(
      createElement(ClientProvider, {
        client: preloadedClient,
        children: createElement(SessionInspectorBody, {
          sessionId: "s1",
          mode: "chat",
          tab: "timelines",
          projection,
          semanticEntries: sampleEntries,
        }),
      }),
    )
    expect(preloadedTimelinesHtml).toContain('data-slot="timelines-empty"')
    expect(preloadedTimelinesHtml).toContain("No timelines yet.")
    expect(preloadedTimelinesHtml).not.toContain("Loading timelines")

    const preloadedTitleHtml = renderToStaticMarkup(
      createElement(ClientProvider, {
        client: preloadedClient,
        children: createElement(SessionInspectorBody, {
          sessionId: "s1",
          mode: "chat",
          tab: "title",
          projection,
          semanticEntries: sampleEntries,
        }),
      }),
    )
    expect(preloadedTitleHtml).toContain('data-slot="title-tab"')
    expect(preloadedTitleHtml).toContain("Reviewer")
    expect(preloadedTitleHtml).toContain("Reviews changes")
    expect(preloadedTitleHtml).toContain("Check every diff carefully.")
    expect(preloadedTitleHtml).toContain("git status*")
    expect(preloadedTitleHtml).toContain("Revoke")
    expect(preloadedTitleHtml).toContain("Reset grants")
    expect(preloadedTitleHtml).not.toContain("Loading title")
  })

  test("SettingsDialog Session tab shows Applied title without duplicating persisted grants management", () => {
    const html = render(
      createElement(SessionSettingsPanel, {
        activeSessionId: "s1",
        projection: { ...projection, title: "reviewer" },
        session: {
          id: "s1",
          sessionDir: "/tmp/s1",
          title: "Review run",
          titleSource: "auto",
          agent: { sessionId: "s1", title: "reviewer", model: { id: "model-a", temperature: null, reasoningEffort: null } },
          selection: { title: "reviewer", model: { id: "model-a", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
          activeSelection: null,
          titleSettings: {},
          activity: "idle",
          createdAt: 1,
          lastSeq: 1,
        },
      }),
    )
    expect(html).toContain("Applied title")
    expect(html).toContain("reviewer")
    expect(html).not.toContain("Applied agent")
    expect(html).not.toContain("Persisted grants")
    expect(html).not.toContain("Reset grants")
  })

  test("auto-clears unread on visible chat/session views while preserving local and cross-tab Mark unread", () => {
    // Opening an unread session in chat auto-clears it.
    const opened = evaluateAutoClearRead({
      activeSessionId: "s1",
      currentView: "chat",
      webLive: true,
      pageVisible: true,
      sessionState: { unread: true, readGeneration: 2 },
      cursor: null,
    })
    expect(opened.shouldClearRead).toBe(true)
    expect(opened.nextCursor).toEqual({ sessionId: "s1", generation: 2, suppressed: false })

    // Turn completion while session is active keeps readGeneration unchanged and auto-clears in session view too.
    const afterTurn = evaluateAutoClearRead({
      activeSessionId: "s1",
      currentView: "session",
      webLive: true,
      pageVisible: true,
      sessionState: { unread: true, readGeneration: 2 },
      cursor: opened.nextCursor,
    })
    expect(afterTurn.shouldClearRead).toBe(true)

    // Window snapshots view and hidden tabs do not auto-clear unread.
    expect(
      evaluateAutoClearRead({
        activeSessionId: "s1",
        currentView: "window-snapshots",
        webLive: true,
        pageVisible: true,
        sessionState: { unread: true, readGeneration: 2 },
        cursor: opened.nextCursor,
      }).shouldClearRead,
    ).toBe(false)
    expect(
      evaluateAutoClearRead({
        activeSessionId: "s1",
        currentView: "chat",
        webLive: true,
        pageVisible: false,
        sessionState: { unread: true, readGeneration: 2 },
        cursor: opened.nextCursor,
      }).shouldClearRead,
    ).toBe(false)
    expect(
      evaluateAutoClearRead({
        activeSessionId: "s1",
        currentView: "chat",
        webLive: false,
        pageVisible: true,
        sessionState: { unread: true, readGeneration: 2 },
        cursor: opened.nextCursor,
      }).shouldClearRead,
    ).toBe(false)

    // Cross-tab Mark unread advances readGeneration while the session is already active and suppresses auto-clear.
    const crossTabUnread = evaluateAutoClearRead({
      activeSessionId: "s1",
      currentView: "chat",
      webLive: true,
      pageVisible: true,
      sessionState: { unread: true, readGeneration: 3 },
      cursor: opened.nextCursor,
    })
    expect(crossTabUnread.shouldClearRead).toBe(false)
    expect(crossTabUnread.nextCursor).toEqual({ sessionId: "s1", generation: 3, suppressed: true })

    // Cross-tab Mark unread received while hidden stays suppressed once the tab becomes visible again.
    const hiddenCrossTab = evaluateAutoClearRead({
      activeSessionId: "s1",
      currentView: "chat",
      webLive: true,
      pageVisible: false,
      sessionState: { unread: true, readGeneration: 3 },
      cursor: opened.nextCursor,
    })
    expect(hiddenCrossTab.nextCursor?.suppressed).toBe(true)
    expect(
      evaluateAutoClearRead({
        activeSessionId: "s1",
        currentView: "chat",
        webLive: true,
        pageVisible: true,
        sessionState: { unread: true, readGeneration: 3 },
        cursor: hiddenCrossTab.nextCursor,
      }).shouldClearRead,
    ).toBe(false)

    // Explicit Mark read from another tab clears suppression so subsequent turn completions auto-clear again.
    const clearedElsewhere = evaluateAutoClearRead({
      activeSessionId: "s1",
      currentView: "chat",
      webLive: true,
      pageVisible: true,
      sessionState: { unread: false, readGeneration: 3 },
      cursor: crossTabUnread.nextCursor,
    })
    expect(clearedElsewhere.shouldClearRead).toBe(false)
    expect(clearedElsewhere.nextCursor).toEqual({ sessionId: "s1", generation: 3, suppressed: false })
    expect(
      evaluateAutoClearRead({
        activeSessionId: "s1",
        currentView: "chat",
        webLive: true,
        pageVisible: true,
        sessionState: { unread: true, readGeneration: 3 },
        cursor: clearedElsewhere.nextCursor,
      }).shouldClearRead,
    ).toBe(true)

    // Reopening or sending resets cursor to null, which re-enables auto-clear at the current readGeneration.
    const reopened = evaluateAutoClearRead({
      activeSessionId: "s1",
      currentView: "chat",
      webLive: true,
      pageVisible: true,
      sessionState: { unread: true, readGeneration: 3 },
      cursor: null,
    })
    expect(reopened.shouldClearRead).toBe(true)

    // Marking a non-active sidebar session unread leaves the active session's suppressed cursor untouched.
    const activeSuppressed = { sessionId: "s1", generation: 3, suppressed: true } as const
    expect(
      applyLocalReadCommand(activeSuppressed, "s1", { sessionId: "s2", unread: true, generation: 5 }, 5),
    ).toEqual(activeSuppressed)
    expect(
      applyLocalReadCommand(activeSuppressed, "s1", { sessionId: "s2", unread: false, generation: 5 }, 5),
    ).toEqual(activeSuppressed)
    expect(
      applyLocalReadCommand(opened.nextCursor, "s1", { sessionId: "s1", unread: true, generation: 2 }, 2),
    ).toEqual({ sessionId: "s1", generation: 2, suppressed: true })
    expect(
      applyLocalReadCommand(activeSuppressed, "s1", { sessionId: "s1", unread: false, generation: 3 }, 3),
    ).toBeNull()

    // In-flight auto-clear dedup keys depend only on (sessionId, readGeneration), not observer revision bumps.
    expect(autoClearReadKey("s1", 2)).toBe(autoClearReadKey("s1", 2))
    expect(autoClearReadKey("s1", 2)).not.toBe(autoClearReadKey("s1", 3))
    expect(autoClearReadKey("s1", 2)).not.toBe(autoClearReadKey("s2", 2))
  })

  test("App holds a neutral boot surface while restoring and Sidebar omits stale banners while gating refresh to degraded state", () => {
    const restoringClient = fakeClient()
    restoringClient.store.setState({ status: "connecting", restoring: true, principal: null })
    restoringClient.store.getInitialState = restoringClient.store.getState
    const restoringHtml = renderToStaticMarkup(
      createElement(ClientProvider, { client: restoringClient, children: createElement(App) }),
    )
    expect(restoringHtml).toContain('data-slot="session-restoring"')
    expect(restoringHtml).not.toContain("Checking sign-in methods")

    const signedOutClient = fakeClient()
    const signedOutHtml = renderToStaticMarkup(
      createElement(ClientProvider, { client: signedOutClient, children: createElement(App) }),
    )
    expect(signedOutHtml).toContain("Checking sign-in methods")
    expect(signedOutHtml).not.toContain('data-slot="session-restoring"')

    expect(isDegradedWebState("signedOut")).toBe(false)
    expect(isDegradedWebState("connecting")).toBe(false)
    expect(isDegradedWebState("live")).toBe(false)
    expect(isDegradedWebState("stale")).toBe(true)
    expect(isDegradedWebState("unauthorized")).toBe(true)
    expect(isDegradedWebState("incompatible")).toBe(true)

    const baseWeb: WebStateView = {
      status: "connecting",
      error: null,
      revision: 0,
      principal: null,
      harnessId: null,
      sessions: {},
      pending: {},
    }
    const renderSidebar = (web: WebStateView) =>
      render(
        createElement(TooltipProvider, {
          children: createElement(Sidebar, {
            web,
            active: null,
            onOpen: () => {},
            onCommand: () => {},
            onNew: () => {},
            onOpenSettings: () => {},
          }),
        }),
      )

    const connectingSidebar = renderSidebar(baseWeb)
    expect(connectingSidebar).not.toContain("sidebar-stale-banner")
    expect(connectingSidebar).not.toContain("Shared organization is stale")
    expect(connectingSidebar).not.toContain('aria-label="Refresh sessions"')

    const staleSidebar = renderSidebar({ ...baseWeb, status: "stale", error: "web organization is disconnected; cached state is stale" })
    expect(staleSidebar).not.toContain("sidebar-stale-banner")
    expect(staleSidebar).not.toContain("cached state is stale")
    expect(staleSidebar).toContain('aria-label="Refresh sessions"')

    const incompatibleSidebar = renderSidebar({ ...baseWeb, status: "incompatible", error: "Reload to update it." })
    expect(incompatibleSidebar).not.toContain("sidebar-stale-banner")
    expect(incompatibleSidebar).not.toContain("Reload to update it.")
    expect(incompatibleSidebar).toContain('aria-label="Refresh sessions"')

    expect(isActionableSubmissionState("sending")).toBe(false)
    expect(isActionableSubmissionState("accepted")).toBe(false)
    expect(isActionableSubmissionState("rejected")).toBe(true)
    expect(isActionableSubmissionState("unknown")).toBe(true)

    expect(
      isEmptyChatStage({
        activeSessionId: "s-new",
        currentView: "chat",
        viewCaughtUp: true,
        projection: { ...projection, runId: null, items: [], pending: [], permissions: [] },
        observation: undefined,
        pendingFirstMessageSessionId: "s-new",
      }),
    ).toBe(false)
    expect(
      isEmptyChatStage({
        activeSessionId: "s-new",
        currentView: "chat",
        viewCaughtUp: true,
        projection: { ...projection, runId: null, items: [], pending: [], permissions: [] },
        observation: undefined,
        pendingFirstMessageSessionId: null,
      }),
    ).toBe(true)

    // Peer-agent user messages render on a distinct secondary surface with sender agent title header.
    const peerChatProjection: SessionProjection = {
      ...projection,
      sessionId: "child-1",
      items: [
        {
          kind: "user",
          id: "r-peer",
          seq: 1,
          runId: "r-peer",
          messages: [
            {
              id: "inp-peer-1",
              text: "please check the diff",
              mode: "steer",
              sender: { kind: "session", sessionId: "parent-1", title: "reviewer", model: { id: "model-a", temperature: null, reasoningEffort: null } },
            },
          ],
        },
      ],
    }
    const peerChatHtml = render(
      createElement(ChatView, { projection: peerChatProjection, observation, onRewind: () => {}, onFork: () => {} }),
    )
    expect(peerChatHtml).toContain('data-sender-kind="session"')
    expect(peerChatHtml).toContain('data-sender-session-id="parent-1"')
    expect(peerChatHtml).toContain('data-slot="user-message-sender-header"')
    expect(peerChatHtml).toContain("bg-secondary-accent-surface")
    expect(peerChatHtml).toContain(">reviewer<")

    const humanChatHtml = render(createElement(ChatView, { projection, observation, onRewind: () => {}, onFork: () => {} }))
    expect(humanChatHtml).toContain('data-sender-kind="human"')
    expect(humanChatHtml).toContain("bg-tint")
    expect(humanChatHtml).not.toContain('data-slot="user-message-sender-header"')

    // Parent-session navigation helpers resolve nearest upward user anchor in Chat and exact tool block in Session/Model context.
    const parentProjection: SessionProjection = {
      ...projection,
      sessionId: "parent-1",
      items: [
        { kind: "user", id: "r1", seq: 1, runId: "r1", messages: [{ id: "u1", text: "first", mode: "steer", sender: { kind: "login", loginId: "alice" } }] },
        { kind: "agent", id: "r1:1", seq: 2, runId: "r1", status: "finished", error: null, parts: [{ type: "text", id: "x1", modelCallId: "m1", text: "ok" }] },
        { kind: "user", id: "r2", seq: 3, runId: "r2", messages: [{ id: "u2", text: "delegate", mode: "steer", sender: { kind: "login", loginId: "alice" } }] },
        {
          kind: "agent",
          id: "r2:1",
          seq: 4,
          runId: "r2",
          status: "finished",
          error: null,
          parts: [
            {
              type: "tool",
              id: "t-msg",
              modelCallId: "m2",
              name: "session_message",
              argsText: '{"text":"please check the diff"}',
              started: true,
              result: { content: JSON.stringify({ sessionId: "child-1", inputId: "inp-peer-1", created: true }), outcome: "success" },
              programCalls: [],
            },
          ],
        },
      ],
    }
    expect(findParentMessageChatAnchor(parentProjection, "child-1", "inp-peer-1")).toBe("r2")
    expect(findParentMessageChatAnchor(parentProjection, "child-1", "missing")).toBeNull()

    const parentSendEntry: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-send-1",
        contentId: "c-send-1",
        position: 5,
        turnId: "r2",
        kind: "agent-tool",
        authorship: { sessionId: "parent-1", title: "reviewer", model: { id: "model-a", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 5,
        tool: {
          id: "t-msg",
          kind: "agent-tool",
          modelCallId: "m2",
          providerCallId: "call-msg-1",
          parentInvocationId: null,
          name: "session_message",
          arguments: { id: "a-msg", kind: "structured", value: { text: "please check the diff" } },
          startedAt: 4,
          settledAt: 5,
          outcome: "success",
          result: {
            structured: null,
            content: [{ id: "tc-msg", kind: "text", text: JSON.stringify({ sessionId: "child-1", inputId: "inp-peer-1", created: true }) }],
          },
          captures: [],
        },
      },
    }
    expect(findParentMessageSemanticEntry([...sampleEntries, parentSendEntry], "child-1", "inp-peer-1")?.entry.id).toBe("e-send-1")
    expect(findParentMessageSemanticEntry(sampleEntries, "child-1", "inp-peer-1")).toBeNull()

    const parentSessionHtml = render(createElement(SessionView, { entries: [parentSendEntry] }))
    expect(parentSessionHtml).toContain('data-entry-id="e-send-1"')

    const parentSnapshotHtml = render(
      createElement(WindowSnapshotsView, {
        snapshot: {
          id: "ctx-parent",
          modelCallId: "m3",
          turnId: "r2",
          checkpointWindowPosition: 1,
          committedAt: 6,
          tools: [],
          items: [
            { kind: "agent-tool", sourceEntryId: "e-send-1", modelCallId: "m2", resultCleared: false, inputByteLength: 40, resultByteLength: 60, resultMedia: [] },
          ],
          measurement: { method: "ashe-agent-estimator", methodVersion: 1, purpose: "analysis", coverage: "complete", knownSubtotal: 50, contributions: [], unavailable: [] },
        },
        entries: [parentSendEntry],
      }),
    )
    expect(parentSnapshotHtml).toContain('data-source-entry-id="e-send-1"')

    expect(hasUnknownWebSession([{ id: "s1" }], { s1: {} })).toBe(false)
    expect(hasUnknownWebSession([{ id: "s1" }], { s1: {}, s2: {} })).toBe(true)
  })

  test("PendingInputQueue and InputComposerBanner render paused/send-now states, steer ordering, and stacked session notices", () => {
    const sender = { kind: "login" as const, loginId: "owner" }
    const projected = applyEvents(emptyProjection("s-q"), [
      { sessionId: "s-q", seq: 1, timestamp: 1, event: { type: "INPUT_WAITING", inputId: "q1", text: "first queued", mode: "queue", sender } },
      { sessionId: "s-q", seq: 2, timestamp: 2, event: { type: "INPUT_WAITING", inputId: "q2", text: "second queued", mode: "queue", sender } },
      { sessionId: "s-q", seq: 3, timestamp: 3, event: { type: "INPUT_WAITING", inputId: "st1", text: "urgent steer", mode: "steer", sender } },
      { sessionId: "s-q", seq: 4, timestamp: 4, event: { type: "INPUT_WAITING_UPDATED", inputId: "st1", text: "urgent steer\n\nmore steer", mode: "steer" } },
      { sessionId: "s-q", seq: 5, timestamp: 5, event: { type: "INPUT_WAITING_REMOVED", inputId: "q2" } },
    ])
    expect(projected.pending.map((entry) => [entry.inputId, entry.mode, entry.text])).toEqual([
      ["st1", "steer", "urgent steer\n\nmore steer"],
      ["q1", "queue", "first queued"],
    ])

    // While running with a steer input on top, Send now is not shown because steer is already prioritized.
    const collapsedRunningSteer = render(
      createElement(PendingInputQueue, {
        inputs: projected.pending,
        editingInputId: null,
        busyInputId: null,
        isRunning: true,
        paused: false,
        onSendNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
      }),
    )
    expect(collapsedRunningSteer).toContain('data-slot="pending-input-queue"')
    expect(collapsedRunningSteer).toContain('data-expanded="false"')
    expect(collapsedRunningSteer).toContain("Steer")
    expect(collapsedRunningSteer).toContain("urgent steer more steer")
    expect(collapsedRunningSteer).toContain(">2<")
    expect(collapsedRunningSteer).not.toContain("first queued")
    expect(collapsedRunningSteer).not.toContain('aria-label="Send now"')

    // While running with a queue input on top, icon-only Send now is offered to promote it to steer.
    const runningQueueHtml = render(
      createElement(PendingInputQueue, {
        inputs: [projected.pending[1]!],
        editingInputId: null,
        busyInputId: null,
        isRunning: true,
        paused: false,
        onSendNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
      }),
    )
    expect(runningQueueHtml).toContain('aria-label="Send now"')
    expect(runningQueueHtml).not.toContain(">Send now<")

    // Collapsed panel shows a dedicated editing style without previewing the top entry.
    const collapsedEditingHtml = render(
      createElement(PendingInputQueue, {
        inputs: projected.pending,
        editingInputId: "st1",
        busyInputId: null,
        isRunning: true,
        paused: false,
        onSendNow: () => {},
        onEdit: () => {},
        onCancelEdit: () => {},
        onDelete: () => {},
      }),
    )
    expect(collapsedEditingHtml).toContain('data-editing="true"')
    expect(collapsedEditingHtml).toContain("Editing")
    expect(collapsedEditingHtml).toContain("Cancel")
    expect(collapsedEditingHtml).not.toContain("urgent steer more steer")

    // Multiple queue entries show reorder handles and icon-only Send now on every queue row.
    const multiQueued = applyEvents(emptyProjection("s-q2"), [
      { sessionId: "s-q2", seq: 1, timestamp: 1, event: { type: "INPUT_WAITING", inputId: "q1", text: "first queued", mode: "queue", sender } },
      { sessionId: "s-q2", seq: 2, timestamp: 2, event: { type: "INPUT_WAITING", inputId: "q2", text: "second queued", mode: "queue", sender } },
      { sessionId: "s-q2", seq: 3, timestamp: 3, event: { type: "INPUT_WAITING_REORDERED", inputIds: ["q2", "q1"] } },
    ])
    expect(multiQueued.pending.map((entry) => entry.inputId)).toEqual(["q2", "q1"])
    const expandedMultiQueue = render(
      createElement(PendingInputQueue, {
        inputs: multiQueued.pending,
        editingInputId: null,
        busyInputId: null,
        isRunning: true,
        paused: false,
        onSendNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onReorder: () => {},
        defaultExpanded: true,
      }),
    )
    expect(expandedMultiQueue.match(/aria-label="Send now"/g)).toHaveLength(2)
    expect(expandedMultiQueue.match(/aria-label="Reorder queue input"/g)).toHaveLength(2)
    expect(expandedMultiQueue).not.toContain(">Send now<")
    // Reorder button sits in the right action cluster immediately to the left of Send now.
    const firstRowStart = expandedMultiQueue.indexOf('data-slot="pending-input-queue-row"')
    const firstQueueTag = expandedMultiQueue.indexOf(">Queue<", firstRowStart)
    const firstPreview = expandedMultiQueue.indexOf("second queued", firstRowStart)
    const firstReorder = expandedMultiQueue.indexOf('aria-label="Reorder queue input"', firstRowStart)
    const firstSendNow = expandedMultiQueue.indexOf('aria-label="Send now"', firstRowStart)
    const firstEdit = expandedMultiQueue.indexOf('aria-label="Edit queue input"', firstRowStart)
    expect(firstQueueTag).toBeGreaterThan(firstRowStart)
    expect(firstPreview).toBeGreaterThan(firstQueueTag)
    expect(firstReorder).toBeGreaterThan(firstPreview)
    expect(firstSendNow).toBeGreaterThan(firstReorder)
    expect(firstEdit).toBeGreaterThan(firstSendNow)

    // Before/after insertion index math preserves other modes and suppresses no-op seams.
    const mixedOrder = [
      { inputId: "st1", mode: "steer" as const },
      { inputId: "q1", mode: "queue" as const },
      { inputId: "q2", mode: "queue" as const },
      { inputId: "q3", mode: "queue" as const },
    ]
    expect(computeReorderedPendingIds(mixedOrder, "q1", "q2", "before")).toBeNull()
    expect(computeReorderedPendingIds(mixedOrder, "q2", "q1", "after")).toBeNull()
    expect(computeReorderedPendingIds(mixedOrder, "q1", "st1", "before")).toBeNull()
    expect(computeReorderedPendingIds(mixedOrder, "q1", "q2", "after")).toEqual(["st1", "q2", "q1", "q3"])
    expect(computeReorderedPendingIds(mixedOrder, "q1", "q3", "after")).toEqual(["st1", "q2", "q3", "q1"])
    expect(computeReorderedPendingIds(mixedOrder, "q3", "q1", "before")).toEqual(["st1", "q3", "q1", "q2"])
    expect(computeReorderedPendingIds(mixedOrder, "q3", "q2", "before")).toEqual(["st1", "q1", "q3", "q2"])

    const expanded = render(
      createElement(PendingInputQueue, {
        inputs: projected.pending,
        editingInputId: "q1",
        busyInputId: null,
        paused: true,
        onSendNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
        defaultExpanded: true,
      }),
    )
    expect(expanded).toContain('data-slot="pending-input-queue-list"')
    expect(expanded).toContain("max-h-[185px]")
    expect(expanded).toContain("Paused")
    expect(expanded).toContain("Steer")
    expect(expanded).toContain("Queue")
    expect(expanded).toContain("first queued")
    expect(expanded).toContain("Editing")
    expect(expanded).toContain('aria-label="Send now"')
    expect(expanded).toContain('aria-label="Edit steer input"')
    expect(expanded).toContain('aria-label="Delete queue input"')

    // InputComposerBanner stacks paused PendingInputQueue above the Retry notice on failed turns.
    const failedBanner = render(
      createElement(InputComposerBanner, {
        inputs: projected.pending,
        editingInputId: null,
        busyInputId: null,
        isRunning: false,
        canRetry: true,
        retryReason: "failed",
        onSendNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onRetry: () => {},
      }),
    )
    expect(failedBanner).toContain('data-slot="input-composer-banner"')
    expect(failedBanner).toContain('data-slot="pending-input-queue"')
    expect(failedBanner).toContain('data-paused="true"')
    expect(failedBanner).toContain("Paused")
    expect(failedBanner).toContain('aria-label="Send now"')
    expect(failedBanner).toContain('data-slot="input-composer-session-notice"')
    expect(failedBanner).toContain("Last turn failed")
    expect(failedBanner).not.toContain("Next turn:")
    expect(failedBanner).toContain(">Retry<")
    expect(failedBanner).toContain("lucide-rotate-ccw")

    const cancelledBanner = render(
      createElement(InputComposerBanner, {
        inputs: [],
        editingInputId: null,
        busyInputId: null,
        isRunning: false,
        canRetry: true,
        retryReason: "cancelled",
        onSendNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onRetry: () => {},
      }),
    )
    expect(cancelledBanner).toContain("Last turn cancelled")
    expect(cancelledBanner).toContain(">Resume<")
    expect(cancelledBanner).toContain("lucide-play")
    expect(cancelledBanner).not.toContain("lucide-rotate-ccw")

    // AgentQuestion renders inside InputComposerBanner showing one question at a time with <n>/<n> stepping.
    const questionClient = fakeClient()
    questionClient.store.setState({ owned: { questions: ["qs-multi"], permissions: [] } })
    questionClient.store.getInitialState = questionClient.store.getState
    const questionBanner = renderToStaticMarkup(
      createElement(ClientProvider, {
        client: questionClient,
        children: createElement(InputComposerBanner, {
          openQuestions: [
            {
              kind: "questions",
              id: "qs-multi",
              seq: 10,
              runId: "r1",
              toolCallId: "tc-q",
              feedback: null,
              open: true,
              answers: null,
              questions: [
                {
                  id: "q1",
                  header: "TEST FOCUS",
                  question: "Which interaction should this question test first?",
                  options: [
                    { label: "Pick an option (Recommended)", description: "Select an option row" },
                    { label: "Answer in a note", description: "Type a free-text note" },
                  ],
                },
                {
                  id: "q2",
                  header: "LAYOUT",
                  question: "How should these two questions appear?",
                  options: [
                    { label: "One at a time", description: "Step with 1/2" },
                    { label: "Stacked list", description: "Show both together" },
                  ],
                },
              ],
            },
          ],
          inputs: [],
          editingInputId: null,
          busyInputId: null,
          isRunning: false,
          canRetry: false,
          retryReason: null,
          onSendNow: () => {},
          onEdit: () => {},
          onDelete: () => {},
        }),
      }),
    )
    expect(questionBanner).toContain('data-slot="input-composer-banner"')
    expect(questionBanner).toContain("rounded-t-[12px]")
    expect(questionBanner).toContain("border-b-0")
    expect(questionBanner).toContain('data-slot="agent-question"')
    expect(questionBanner).toContain('data-slot="agent-question-progress"')
    expect(questionBanner).toContain(">1/2<")
    expect(questionBanner).toContain("Which interaction should this question test first?")
    expect(questionBanner).toContain("Select an option row")
    expect(questionBanner).toContain(">Next<")
    expect(questionBanner).not.toContain("How should these two questions appear?")
  })

  test("ChatView omits run errors and session errors from the chat transcript", () => {
    const errorProjection: SessionProjection = {
      ...emptyProjection("s-err"),
      items: [
        {
          kind: "user",
          id: "r1",
          seq: 1,
          runId: "r1",
          messages: [{ id: "u1", text: "hi there", mode: "steer", sender: { kind: "login", loginId: "owner" } }],
        },
        {
          kind: "agent",
          id: "r1:1",
          seq: 2,
          runId: "r1",
          status: "failed",
          error: "the model call failed: 400 You have insufficient credits",
          parts: [],
        },
        {
          kind: "error",
          id: "error:3",
          seq: 3,
          code: "turn_start_failed",
          text: "the turn could not start",
        },
      ],
    }
    const html = render(
      createElement(ChatView, {
        projection: errorProjection,
        observation: undefined,
        onRewind: () => {},
        onFork: () => {},
      }),
    )
    expect(html).toContain("hi there")
    expect(html).not.toContain("insufficient credits")
    expect(html).not.toContain("the turn could not start")
    expect(html).not.toContain('role="alert"')
  })

  test("useAutoHydrateSemanticBodies recovers after multi-body partial failure and retry without stalling", async () => {
    const globals = globalThis as unknown as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "HTMLElement",
      "Node",
      "IntersectionObserver",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { present: boolean; value: unknown }>()
    for (const key of priorKeys) {
      saved.set(key, { present: key in globals, value: globals[key] })
    }

    const dom = new Window({ url: "https://ashe.example" })
    globals.window = dom
    globals.document = dom.document
    globals.HTMLElement = dom.HTMLElement
    globals.Node = dom.Node
    delete globals.IntersectionObserver
    globals.IS_REACT_ACT_ENVIRONMENT = true

    const container = dom.document.createElement("div")
    dom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    try {
      const client = fakeClient()
      const calls: Array<string> = []
      let secondFails = true
      const fullFirst: SemanticEntry = {
        id: "e-dev-retry-1",
        contentId: "c-dev-retry-1",
        position: 1,
        turnId: "t1",
        authorship: { sessionId: "s-retry-hydrate", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 1_710_000_000_000,
        kind: "developer-message",
        components: [{ id: "dc-retry-1", type: "state", heading: "Environment", text: "first developer body" }],
      }
      const fullSecond: SemanticEntry = {
        id: "e-dev-retry-2",
        contentId: "c-dev-retry-2",
        position: 2,
        turnId: "t1",
        authorship: { sessionId: "s-retry-hydrate", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 1_710_000_000_000,
        kind: "developer-message",
        components: [{ id: "dc-retry-2", type: "title", heading: "Instructions", text: "second developer body" }],
      }
      client.semanticBody = async (_sessionId, entryId) => {
        calls.push(entryId)
        if (entryId === "e-dev-retry-1") return fullFirst
        if (entryId === "e-dev-retry-2") {
          if (secondFails) throw new Error("transient failure")
          return fullSecond
        }
        throw new Error(`unexpected entryId: ${entryId}`)
      }

      const specs: ReadonlyArray<PendingBodySpec> = [
        { entryId: "e-dev-retry-1", body: { contentId: "c-dev-retry-1", referenceId: "ref-1", byteLength: 2048 } },
        { entryId: "e-dev-retry-2", body: { contentId: "c-dev-retry-2", referenceId: "ref-2", byteLength: 4096 } },
      ]

      let latest: ReturnType<typeof useAutoHydrateSemanticBodies> | null = null
      const Probe = ({ probeSpecs }: { readonly probeSpecs: ReadonlyArray<PendingBodySpec> }) => {
        latest = useAutoHydrateSemanticBodies("s-retry-hydrate", probeSpecs)
        return createElement("div", { ref: latest.hostRef as unknown as React.Ref<HTMLDivElement> })
      }

      await act(async () => {
        root.render(
          createElement(ClientProvider, {
            client,
            children: createElement(Probe, { probeSpecs: specs }),
          }),
        )
      })

      expect(calls).toEqual(["e-dev-retry-1", "e-dev-retry-2"])
      expect(latest).not.toBeNull()
      expect(latest!.loading).toBe(false)
      expect(latest!.error).toBe("Could not load full content.")
      expect(latest!.hydratedById.get("e-dev-retry-1")).toEqual(fullFirst)
      expect(latest!.hydratedById.has("e-dev-retry-2")).toBe(false)

      secondFails = false
      await act(async () => {
        latest!.retry()
      })

      expect(calls).toEqual(["e-dev-retry-1", "e-dev-retry-2", "e-dev-retry-2"])
      expect(latest!.loading).toBe(false)
      expect(latest!.error).toBeNull()
      expect(latest!.hydratedById.get("e-dev-retry-1")).toEqual(fullFirst)
      expect(latest!.hydratedById.get("e-dev-retry-2")).toEqual(fullSecond)

      // Also verify that when another consumer has already populated the cache before retry,
      // missing.length === 0 still syncs all cached entries into state and clears error.
      const third: SemanticEntry = {
        id: "e-dev-retry-3",
        contentId: "c-dev-retry-3",
        position: 3,
        turnId: "t1",
        authorship: { sessionId: "s-retry-hydrate", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 1_710_000_000_000,
        kind: "developer-message",
        components: [{ id: "dc-retry-3", type: "global", heading: "Skills", text: "third developer body" }],
      }
      let thirdFails = true
      client.semanticBody = async (_sessionId, entryId) => {
        calls.push(entryId)
        if (entryId === "e-dev-retry-3") {
          if (thirdFails) throw new Error("transient failure 3")
          return third
        }
        throw new Error(`unexpected entryId: ${entryId}`)
      }
      const thirdSpecs: ReadonlyArray<PendingBodySpec> = [
        { entryId: "e-dev-retry-3", body: { contentId: "c-dev-retry-3", referenceId: "ref-3", byteLength: 1024 } },
      ]

      let consumerA: ReturnType<typeof useAutoHydrateSemanticBodies> | null = null
      let consumerB: ReturnType<typeof useAutoHydrateSemanticBodies> | null = null
      const DualProbe = ({ showB }: { readonly showB: boolean }) => {
        consumerA = useAutoHydrateSemanticBodies("s-retry-hydrate", thirdSpecs)
        return createElement(
          "div",
          null,
          createElement("div", { ref: consumerA.hostRef as unknown as React.Ref<HTMLDivElement> }),
          showB ? createElement(ProbeB) : null,
        )
      }
      const ProbeB = () => {
        consumerB = useAutoHydrateSemanticBodies("s-retry-hydrate", thirdSpecs)
        return createElement("div", { ref: consumerB.hostRef as unknown as React.Ref<HTMLDivElement> })
      }

      await act(async () => {
        root.render(
          createElement(ClientProvider, {
            client,
            children: createElement(DualProbe, { showB: false }),
          }),
        )
      })
      expect(consumerA!.error).toBe("Could not load full content.")
      expect(consumerA!.hydratedById.has("e-dev-retry-3")).toBe(false)

      thirdFails = false
      await act(async () => {
        root.render(
          createElement(ClientProvider, {
            client,
            children: createElement(DualProbe, { showB: true }),
          }),
        )
      })
      expect(consumerB!.hydratedById.get("e-dev-retry-3")).toEqual(third)

      const callsBeforeRetry = calls.length
      await act(async () => {
        consumerA!.retry()
      })
      expect(calls.length).toBe(callsBeforeRetry)
      expect(consumerA!.error).toBeNull()
      expect(consumerA!.hydratedById.get("e-dev-retry-3")).toEqual(third)
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.close()
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
    }
  })

  test("ChatView disables Fork on an actively running turn while keeping earlier settled turns forkable and renders attachment chips cleanly", () => {
    const runningProjection: SessionProjection = {
      ...emptyProjection("s-fork-live"),
      runId: "r2",
      items: [
        {
          kind: "user",
          id: "r1",
          seq: 1,
          runId: "r1",
          messages: [
            {
              id: "u1",
              text: "Read attached file",
              mode: "steer",
              sender: { kind: "login", loginId: "owner" },
              attachmentNames: ["attach-test.txt"],
            },
          ],
        },
        {
          kind: "agent",
          id: "r1:1",
          seq: 2,
          runId: "r1",
          status: "finished",
          error: null,
          parts: [{ type: "text", id: "m1", modelCallId: "mc1", text: "Done" }],
        },
        {
          kind: "user",
          id: "r2",
          seq: 3,
          runId: "r2",
          messages: [{ id: "u2", text: "Long running turn", mode: "steer", sender: { kind: "login", loginId: "owner" } }],
        },
      ],
    }
    const runningObservation: SessionObservation = {
      ...observation,
      sessionId: "s-fork-live",
      execution: {
        ...observation.execution,
        activeTurnId: "r2",
        activity: "working",
        canRewind: true,
        canFork: true,
      },
      userTurnIds: ["r1", "r2"],
    }
    const html = render(
      createElement(ChatView, {
        projection: runningProjection,
        observation: runningObservation,
        onRewind: () => {},
        onFork: () => {},
      }),
    )
    const r1Start = html.indexOf('data-run-id="r1"')
    const r2Start = html.indexOf('data-run-id="r2"')
    expect(r1Start).toBeGreaterThan(-1)
    expect(r2Start).toBeGreaterThan(r1Start)
    const r1Chunk = html.slice(r1Start, r2Start)
    const r2Chunk = html.slice(r2Start)
    expect(r1Chunk).toContain('aria-label="Fork"')
    expect(r1Chunk).not.toMatch(/<button[^>]*aria-label="Fork"[^>]*\sdisabled(?:=""|\s|>)/)
    expect(r2Chunk).toMatch(/<button[^>]*aria-label="Fork"[^>]*\sdisabled(?:=""|\s|>)/)
    expect(r1Chunk).toContain('data-slot="user-message-attachments"')
    expect(r1Chunk).toContain("attach-test.txt")
    expect(r1Chunk).not.toContain("[attach-test.txt]")
  })

  test("SessionView downloads user attachments by attachmentId and tool media by entry id instead of representationId", async () => {
    const globals = globalThis as unknown as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "Element",
      "HTMLElement",
      "Node",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { readonly present: boolean; readonly value: unknown }>()
    for (const key of priorKeys) saved.set(key, { present: key in globals, value: globals[key] })

    const dom = new Window({ url: "https://hq-wg.test/sessions/s-media-ref" })
    globals.window = dom
    globals.document = dom.document
    globals.Element = dom.Element
    globals.HTMLElement = dom.HTMLElement
    globals.Node = dom.Node
    globals.IS_REACT_ACT_ENVIRONMENT = true

    const downloads: Array<readonly [string, string, string]> = []
    const client = fakeClient()
    client.store.setState({ activeSessionId: "s-media-ref" })
    client.downloadContent = async (sessionId: string, contentId: string, referenceId: string) => {
      downloads.push([sessionId, contentId, referenceId])
      return new Blob(["ok"], { type: "text/plain" })
    }

    const entries: ReadonlyArray<SemanticPageEntry> = [
      {
        body: null,
        entry: {
          id: "entry-user-1",
          contentId: "c-user-1",
          position: 1,
          turnId: "r1",
          kind: "user-message",
          authorship: { sessionId: "s-media-ref", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
          ownership: { kind: "local" },
          createdAt: 100,
          inputId: "in-1",
          sender: { kind: "login", loginId: "owner" },
          parts: [
            { kind: "text", text: "Check file" },
            {
              kind: "attachment",
              attachmentId: "att-real-id",
              name: "attach-test.txt",
              content: {
                representationId: "sha-same-as-content",
                contentId: "sha-same-as-content",
                mediaType: "text/plain",
                digest: "sha-same-as-content",
                transformation: null,
              },
            },
          ],
        },
      },
      {
        body: null,
        entry: {
          id: "entry-tool-1",
          contentId: "c-tool-1",
          position: 2,
          turnId: "r1",
          kind: "agent-tool",
          authorship: { sessionId: "s-media-ref", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
          ownership: { kind: "local" },
          createdAt: 101,
          tool: {
            id: "tool-1",
            kind: "agent-tool",
            modelCallId: "mc-1",
            providerCallId: "tc-1",
            parentInvocationId: null,
            name: "file_read",
            arguments: { id: "a1", kind: "structured", value: { path: "img.png" } },
            startedAt: 101,
            settledAt: 102,
            outcome: "success",
            result: {
              content: [
                {
                  id: "media-part-1",
                  kind: "media",
                  name: "img.png",
                  content: {
                    representationId: "sha-tool-media",
                    contentId: "sha-tool-media",
                    mediaType: "image/png",
                    digest: "sha-tool-media",
                    transformation: null,
                  },
                },
              ],
              structured: null,
            },
            captures: [],
          },
        },
      },
    ]

    const container = dom.document.createElement("div")
    dom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(
          createElement(ClientProvider, {
            client,
            children: createElement(SessionView, {
              sessionId: "s-media-ref",
              entries,
            }),
          }),
        )
      })
      // Displayable image loads on mount by entry id; non-image waits for explicit download click.
      expect(downloads).toEqual([["s-media-ref", "sha-tool-media", "entry-tool-1"]])

      const downloadButton = Array.from(container.querySelectorAll("button")).find(
        (button) =>
          button.getAttribute("aria-label") === "Download attach-test.txt" ||
          button.textContent?.includes("attach-test.txt"),
      )
      expect(downloadButton).toBeDefined()
      await act(async () => {
        downloadButton!.click()
      })
      expect(downloads).toEqual([
        ["s-media-ref", "sha-tool-media", "entry-tool-1"],
        ["s-media-ref", "sha-same-as-content", "att-real-id"],
      ])
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.close()
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
    }
  })

  test("SessionView renders seeded multi-image grids on Frame 0 for user and tool media and opens lightbox", async () => {
    const globals = globalThis as unknown as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "Element",
      "HTMLElement",
      "Node",
      "KeyboardEvent",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { readonly present: boolean; readonly value: unknown }>()
    for (const key of priorKeys) saved.set(key, { present: key in globals, value: globals[key] })

    const dom = new Window({ url: "https://hq-wg.test/sessions/s-grid" })
    globals.window = dom
    globals.document = dom.document
    globals.Element = dom.Element
    globals.HTMLElement = dom.HTMLElement
    globals.Node = dom.Node
    globals.KeyboardEvent = dom.KeyboardEvent
    globals.IS_REACT_ACT_ENVIRONMENT = true

    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    let urlSeq = 0
    URL.createObjectURL = () => `blob:grid-img-${++urlSeq}`
    URL.revokeObjectURL = () => {}

    let downloadCalls = 0
    const client = fakeClient()
    client.store.setState({ activeSessionId: "s-grid" })
    client.downloadContent = async () => {
      downloadCalls += 1
      return new Blob(["unexpected"], { type: "image/png" })
    }
    const pngBlob = new Blob(["png"], { type: "image/png" })
    client.seedMediaBlob("s-grid", "sha-u1", "att-1", pngBlob)
    client.seedMediaBlob("s-grid", "sha-u2", "att-2", pngBlob)
    client.seedMediaBlob("s-grid", "sha-u3", "att-3", pngBlob)
    client.seedMediaBlob("s-grid", "sha-t1", "entry-tool-grid", pngBlob)
    client.seedMediaBlob("s-grid", "sha-t2", "entry-tool-grid", pngBlob)

    const entries: ReadonlyArray<SemanticPageEntry> = [
      {
        body: null,
        entry: {
          id: "entry-user-grid",
          contentId: "c-u",
          position: 1,
          turnId: "r1",
          kind: "user-message",
          authorship: { sessionId: "s-grid", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
          ownership: { kind: "local" },
          createdAt: 100,
          inputId: "in-1",
          sender: { kind: "login", loginId: "owner" },
          parts: [
            { kind: "text", text: "Compare these three" },
            ...([1, 2, 3] as const).map((n) => ({
              kind: "attachment" as const,
              attachmentId: `att-${n}`,
              name: `shot-${n}.png`,
              content: {
                representationId: `sha-u${n}`,
                contentId: `sha-u${n}`,
                mediaType: "image/png",
                digest: `sha-u${n}`,
                transformation: null,
              },
            })),
          ],
        },
      },
      {
        body: null,
        entry: {
          id: "entry-tool-grid",
          contentId: "c-t",
          position: 2,
          turnId: "r1",
          kind: "agent-tool",
          authorship: { sessionId: "s-grid", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
          ownership: { kind: "local" },
          createdAt: 101,
          tool: {
            id: "tool-grid",
            kind: "agent-tool",
            modelCallId: "mc-1",
            providerCallId: "tc-1",
            parentInvocationId: null,
            name: "capture_views",
            arguments: { id: "a1", kind: "structured", value: {} },
            startedAt: 101,
            settledAt: 102,
            outcome: "success",
            result: {
              content: ([1, 2] as const).map((n) => ({
                id: `tm-${n}`,
                kind: "media" as const,
                name: `tool-${n}.png`,
                content: {
                  representationId: `sha-t${n}`,
                  contentId: `sha-t${n}`,
                  mediaType: "image/png",
                  digest: `sha-t${n}`,
                  transformation: null,
                },
              })),
              structured: null,
            },
            captures: [],
          },
        },
      },
    ]

    const container = dom.document.createElement("div")
    dom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(
          createElement(ClientProvider, {
            client,
            children: createElement(SessionView, {
              sessionId: "s-grid",
              entries,
            }),
          }),
        )
      })
      const grids = container.querySelectorAll('[data-slot="media-grid"]')
      expect(grids).toHaveLength(2)
      expect(grids[0]!.querySelectorAll('[data-slot="media-grid-item"]')).toHaveLength(3)
      expect(grids[1]!.querySelectorAll('[data-slot="media-grid-item"]')).toHaveLength(2)
      expect(container.querySelectorAll("img")).toHaveLength(5)
      expect(container.textContent).not.toContain("Loading ")
      expect(downloadCalls).toBe(0)

      // Clicking a grid tile opens the lightbox; Escape closes it cleanly.
      const firstTile = grids[0]!.querySelector('[data-slot="media-grid-item"]') as unknown as HTMLElement
      await act(async () => {
        firstTile.click()
      })
      expect(dom.document.body.querySelector('[data-slot="image-lightbox"]')).not.toBeNull()
      await act(async () => {
        dom.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      })
      expect(dom.document.body.querySelector('[data-slot="image-lightbox"]')).toBeNull()
    } finally {
      await act(async () => {
        root.unmount()
      })
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      dom.close()
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
    }
  })

  test("ChatView renders compact image thumbnails and subtle non-image attachment count", async () => {
    const globals = globalThis as unknown as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "Element",
      "HTMLElement",
      "Node",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { readonly present: boolean; readonly value: unknown }>()
    for (const key of priorKeys) saved.set(key, { present: key in globals, value: globals[key] })

    const dom = new Window({ url: "https://hq-wg.test/sessions/s-chat-att" })
    globals.window = dom
    globals.document = dom.document
    globals.Element = dom.Element
    globals.HTMLElement = dom.HTMLElement
    globals.Node = dom.Node
    globals.IS_REACT_ACT_ENVIRONMENT = true

    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    let seq = 0
    URL.createObjectURL = () => `blob:chat-thumb-${++seq}`
    URL.revokeObjectURL = () => {}

    const container = dom.document.createElement("div")
    dom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    try {
      const client = fakeClient()
      client.store.setState({ activeSessionId: "s-chat-att" })
      client.seedMediaBlob("s-chat-att", "sha-img-1", "att-img-1", new Blob(["1"], { type: "image/png" }))
      client.seedMediaBlob("s-chat-att", "sha-img-2", "att-img-2", new Blob(["2"], { type: "image/jpeg" }))

      const chatProjection: SessionProjection = {
        ...emptyProjection("s-chat-att"),
        items: [
          {
            kind: "user",
            id: "r1",
            seq: 1,
            runId: "r1",
            messages: [
              {
                id: "u1",
                text: "Look at these",
                mode: "steer",
                sender: { kind: "login", loginId: "owner" },
                attachmentNames: ["one.png", "two.jpg", "spec.pdf"],
                attachments: [
                  { attachmentId: "att-img-1", contentId: "sha-img-1", representationId: "sha-img-1", name: "one.png", mediaType: "image/png" },
                  { attachmentId: "att-img-2", contentId: "sha-img-2", representationId: "sha-img-2", name: "two.jpg", mediaType: "image/jpeg" },
                  { attachmentId: "att-pdf-1", contentId: "sha-pdf-1", representationId: "sha-pdf-1", name: "spec.pdf", mediaType: "application/pdf" },
                ],
              },
            ],
          },
        ],
      }
      await act(async () => {
        root.render(
          createElement(TooltipProvider, {
            children: createElement(ClientProvider, {
              client,
              children: createElement(ChatView, {
                projection: chatProjection,
                observation,
                onRewind: () => {},
                onFork: () => {},
              }),
            }),
          }),
        )
      })
      const html = container.innerHTML
      expect(html).toContain('data-slot="chat-image-previews"')
      expect(html).toContain('src="blob:chat-thumb-1"')
      expect(html).toContain('src="blob:chat-thumb-2"')
      expect(html).toContain('data-slot="chat-file-attachments"')
      expect(html).toContain('data-slot="pdf-attachment-tile"')
      expect(html).toContain('title="spec.pdf"')
      // Attachments render above and outside the user text bubble.
      expect(html.indexOf('data-slot="user-message-attachments"')).toBeLessThan(
        html.indexOf('data-slot="user-message-bubble"'),
      )
    } finally {
      await act(async () => {
        root.unmount()
      })
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      dom.close()
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
    }
  })

  test("InputComposer sends immediately while an attachment upload is in flight and serializes follow-up submits", async () => {
    const globals = globalThis as unknown as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "Element",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "Node",
      "Event",
      "File",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { readonly present: boolean; readonly value: unknown }>()
    for (const key of priorKeys) saved.set(key, { present: key in globals, value: globals[key] })

    const dom = new Window({ url: "https://hq-wg.test/sessions/s-upload" })
    globals.window = dom
    globals.document = dom.document
    globals.Element = dom.Element
    globals.HTMLElement = dom.HTMLElement
    globals.HTMLInputElement = dom.HTMLInputElement
    globals.HTMLTextAreaElement = dom.HTMLTextAreaElement
    globals.Node = dom.Node
    globals.Event = dom.Event
    globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    }
    globals.IS_REACT_ACT_ENVIRONMENT = true

    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    let seq = 0
    URL.createObjectURL = () => `blob:upload-${++seq}`
    URL.revokeObjectURL = () => {}

    const client = fakeClient()
    client.store.setState({
      status: "connected",
      activeSessionId: "s-upload",
      models: [
        {
          id: "m1",
          name: "Model 1",
          contextLimit: 200_000,
          maxCheckpointWindowSize: 200_000,
          imageInput: true,
          pdfInput: true,
          temperatureCapable: false,
          temperature: null,
          reasoningEfforts: [],
          reasoningEffort: null,
        },
      ],
      defaultModel: "m1",
    })

    const idleObservation: SessionObservation = {
      ...observation,
      sessionId: "s-upload",
      execution: { ...observation.execution, activeTurnId: null, activity: "idle" },
    }

    let resolveUpload!: (ref: {
      readonly attachmentId: string
      readonly contentId: string
      readonly representationId: string
      readonly name: string
      readonly mediaType: string
      readonly digest: string
    }) => void
    client.uploadFile = async () =>
      new Promise((resolve) => {
        resolveUpload = resolve
      })

    const submitted: Array<{ readonly text: string; readonly attachmentIds: ReadonlyArray<string> }> = []
    client.submit = async (_sessionId, input) => {
      submitted.push({
        text: input.text,
        attachmentIds: (input.attachments ?? []).map((a) => a.attachmentId),
      })
      return {
        submissionId: input.submissionId,
        inputId: `in-${submitted.length}`,
        disposition: "pending",
        acceptedAt: Date.now(),
      }
    }

    const storage = dom.localStorage as unknown as Storage
    const draftStore = new DraftStore(storage, storage, () => 1)
    let currentDraft: Draft = draftStore.load("h1:login:owner", "s-upload").active!

    const container = dom.document.createElement("div")
    dom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const renderComposer = () =>
      createElement(TooltipProvider, {
        children: createElement(ClientProvider, {
          client,
          children: createElement(InputComposer, {
            sessionId: "s-upload",
            authority: "h1:login:owner",
            draftStore,
            draft: currentDraft,
            onDraft: (next) => {
              if (next !== null) currentDraft = next
              root.render(renderComposer())
            },
            projection: { ...emptyProjection("s-upload"), model: "m1" },
            observation: idleObservation,
            pending: [],
          }),
        }),
      })

    try {
      await act(async () => {
        root.render(renderComposer())
      })

      // Attach a PNG whose upload stays pending.
      const fileInput = container.querySelector('input[type="file"]') as unknown as HTMLInputElement
      const file = new File(["png-bytes"], "pending.png", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { configurable: true, value: [file] })
      await act(async () => {
        fileInput.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event)
      })
      expect(currentDraft.attachments).toHaveLength(1)
      expect(currentDraft.attachments[0]?.state).toBe("preparing")

      const findSendButton = () =>
        Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Send",
        ) as unknown as HTMLElement | undefined

      // Send button is enabled immediately even while uploading; clicking clears composer without blocking.
      const sendButton = findSendButton()
      expect(sendButton).toBeDefined()
      expect(sendButton!.hasAttribute("disabled")).toBe(false)
      await act(async () => {
        sendButton!.click()
      })
      expect(currentDraft.attachments).toEqual([])
      expect(currentDraft.text).toBe("")
      expect(submitted).toEqual([])

      // Send a follow-up text message while the first upload is still pending; it must wait behind the first.
      currentDraft = { ...currentDraft, text: "follow up" }
      await act(async () => {
        root.render(renderComposer())
      })
      const sendButton2 = findSendButton()
      expect(sendButton2).toBeDefined()
      await act(async () => {
        sendButton2!.click()
      })
      expect(currentDraft.text).toBe("")
      expect(submitted).toEqual([])

      // Resolving the upload flushes both submits in exact send order and seeds the media cache.
      const waitForCondition = async (predicate: () => boolean, timeoutMs = 1_000) => {
        const deadline = Date.now() + timeoutMs
        while (!predicate()) {
          if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for async submission flush")
          }
          await Promise.resolve()
        }
      }
      await act(async () => {
        resolveUpload({
          attachmentId: "att-pending-1",
          contentId: "sha-pending-1",
          representationId: "sha-pending-1",
          name: "pending.png",
          mediaType: "image/png",
          digest: "sha-pending-1",
        })
        await waitForCondition(() => submitted.length === 2)
      })
      expect(submitted).toEqual([
        { text: "", attachmentIds: ["att-pending-1"] },
        { text: "follow up", attachmentIds: [] },
      ])
      expect(client.cachedMediaUrl("s-upload", "sha-pending-1", "att-pending-1")).not.toBeNull()

      // A failing upload after immediate send marks the detached submission rejected without calling submit.
      let rejectUpload!: (error: Error) => void
      client.uploadFile = async () =>
        new Promise((_resolve, reject) => {
          rejectUpload = reject
        })
      const badFile = new File(["bad"], "broken.png", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { configurable: true, value: [badFile] })
      await act(async () => {
        fileInput.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event)
      })
      const sendButton3 = findSendButton()
      expect(sendButton3).toBeDefined()
      await act(async () => {
        sendButton3!.click()
      })
      await act(async () => {
        rejectUpload(new Error("upload timed out"))
        await waitForCondition(() =>
          draftStore.load("h1:login:owner", "s-upload").submissions.some((s) => s.state === "rejected"),
        )
      })
      expect(submitted).toHaveLength(2)
      expect(draftStore.load("h1:login:owner", "s-upload").submissions.some((s) => s.state === "rejected")).toBe(true)

      // Attachment cap enforcement: accepting 20 files succeeds, and exceeding 20 rejects the batch without adding.
      let uploadCount = 0
      client.uploadFile = async (file) => {
        uploadCount += 1
        return {
          attachmentId: `att-cap-${uploadCount}`,
          contentId: `sha-cap-${uploadCount}`,
          representationId: `sha-cap-${uploadCount}`,
          name: file.name,
          mediaType: file.type || "application/octet-stream",
          digest: `sha-cap-${uploadCount}`,
        }
      }
      const twentyOneFiles = Array.from(
        { length: MAX_MESSAGE_ATTACHMENTS + 1 },
        (_, idx) => new File(["x"], `bulk-${idx}.txt`, { type: "text/plain" }),
      )
      Object.defineProperty(fileInput, "files", { configurable: true, value: twentyOneFiles })
      await act(async () => {
        fileInput.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event)
      })
      expect(currentDraft.attachments).toHaveLength(0)
      expect(uploadCount).toBe(0)

      const twentyFiles = Array.from(
        { length: MAX_MESSAGE_ATTACHMENTS },
        (_, idx) => new File(["x"], `ok-${idx}.txt`, { type: "text/plain" }),
      )
      Object.defineProperty(fileInput, "files", { configurable: true, value: twentyFiles })
      await act(async () => {
        fileInput.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event)
        await waitForCondition(() => currentDraft.attachments.length === MAX_MESSAGE_ATTACHMENTS)
      })
      expect(currentDraft.attachments).toHaveLength(MAX_MESSAGE_ATTACHMENTS)

      const extraFile = [new File(["y"], "overflow.txt", { type: "text/plain" })]
      Object.defineProperty(fileInput, "files", { configurable: true, value: extraFile })
      await act(async () => {
        fileInput.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event)
      })
      expect(currentDraft.attachments).toHaveLength(MAX_MESSAGE_ATTACHMENTS)
      expect(uploadCount).toBe(MAX_MESSAGE_ATTACHMENTS)
    } finally {
      await act(async () => {
        root.unmount()
      })
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      dom.close()
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
    }
  })

  test("Artifacts tab, Claude-style lightbox, pending upload messages, and attachment cap work cleanly", () => {
    expect(MAX_MESSAGE_ATTACHMENTS).toBe(20)

    // Secondary Window tabs include Artifacts in both Chat and Session modes.
    const chatTabsHtml = render(
      createElement(SessionInspectorHeaderTabs, {
        mode: "chat",
        tab: "artifacts",
        onTabChange: () => {},
        pendingPermissions: 0,
        artifactCount: 2,
      }),
    )
    expect(chatTabsHtml).toContain("Title")
    expect(chatTabsHtml).toContain("Timelines")
    expect(chatTabsHtml).toContain("Artifacts")
    expect(chatTabsHtml).not.toContain("Insights")

    const sessionTabsHtml = render(
      createElement(SessionInspectorHeaderTabs, {
        mode: "session",
        tab: "artifacts",
        onTabChange: () => {},
        pendingPermissions: 0,
        artifactCount: 2,
      }),
    )
    expect(sessionTabsHtml).toContain("Artifacts")
    expect(sessionTabsHtml).toContain("Insights")

    // ArtifactsTab renders empty state, artifact picker cards, and edge-to-edge viewer without a duplicate header.
    const emptyArtifactsHtml = render(
      createElement(ArtifactsTab, {
        activeArtifact: null,
        sessionArtifacts: [],
        onSelectArtifact: () => {},
      }),
    )
    expect(emptyArtifactsHtml).toContain('data-slot="artifacts-empty"')

    const samplePdfArtifact: ArtifactItem = {
      id: "pdf:s1:sha-pdf:att-1",
      kind: "document",
      title: "short-stories-for-children-ingles-primaria-continuemos-estudiando.pdf",
      mediaType: "application/pdf",
      byteLength: 4096,
      source: { kind: "retained", sessionId: "s1", contentId: "sha-pdf", referenceId: "att-1" },
    }
    const listArtifactsHtml = render(
      createElement(ArtifactsTab, {
        activeArtifact: null,
        sessionArtifacts: [samplePdfArtifact],
        onSelectArtifact: () => {},
      }),
    )
    expect(listArtifactsHtml).toContain('data-slot="artifacts-list"')
    expect(listArtifactsHtml).toContain('data-slot="artifact-list-item"')
    expect(listArtifactsHtml).toContain("short-stories-for-children-ingles-primaria-continuemos-estudiando.pdf")

    const activeArtifactHtml = render(
      createElement(ArtifactsTab, {
        activeArtifact: samplePdfArtifact,
        sessionArtifacts: [samplePdfArtifact],
        onSelectArtifact: () => {},
      }),
    )
    expect(activeArtifactHtml).toContain('data-slot="artifacts-viewer"')
    expect(activeArtifactHtml).toContain('data-edge-to-edge="true"')
    expect(activeArtifactHtml).not.toContain('data-slot="artifact-viewer-header"')

    // Unified Secondary Window ArtifactViewerHeader renders Claude-style single-row controls.
    const headerHtml = render(
      createElement(TooltipProvider, {
        children: createElement(ArtifactViewerHeader, {
          artifact: samplePdfArtifact,
          zoomMode: "fit",
          effectiveScale: 0.98,
          onSelectZoom: () => {},
          downloading: false,
          onDownload: () => {},
          onCloseArtifact: () => {},
          onExpandArtifact: () => {},
        }),
      }),
    )
    expect(headerHtml).toContain('data-slot="artifact-viewer-header"')
    expect(headerHtml).toContain('data-slot="artifact-filename"')
    expect(headerHtml).toContain("ando.pdf")
    expect(headerHtml).toContain('data-slot="artifact-zoom-control"')
    expect(headerHtml).toContain("98%")
    expect(headerHtml).toContain('data-slot="artifact-download"')
    expect(headerHtml).toContain('data-slot="artifact-close"')
    expect(headerHtml).toContain('data-slot="artifact-expand"')

    // InputComposer never renders an "Uploading" status strip above the composer.
    const emptyDraft: Draft = {
      version: 1,
      id: "draft-uploading-test",
      authority: "h1:login:owner",
      sessionId: "s1",
      writerId: "tab-1",
      text: "",
      mode: "steer",
      selection: {},
      attachments: [],
      updatedAt: 1,
      source: null,
    }
    const composerHtml = render(
      createElement(TooltipProvider, {
        children: createElement(InputComposer, {
          sessionId: "s1",
          draftStore: null,
          authority: null,
          draft: emptyDraft,
          onDraft: () => {},
          projection,
          observation,
          pending: [],
        }),
      }),
    )
    expect(composerHtml).not.toContain("Uploading")

    // Claude-style ImageLightbox places Close + Download beside image and filename beneath.
    const lightboxHtml = render(
      createElement(ImageLightbox, {
        images: [{ key: "img-1", name: "photo.jpg", url: "blob:photo-1", downloadable: true }],
        index: 0,
        onIndexChange: () => {},
        onClose: () => {},
      }),
    )
    expect(lightboxHtml).toContain('data-slot="image-lightbox-close"')
    expect(lightboxHtml).toContain('data-slot="image-lightbox-download"')
    expect(lightboxHtml).toContain("photo.jpg")

    // ChatView renders optimistic pending-upload messages with pulsing image and shimmering PDF tiles.
    const pendingHtml = render(
      createElement(TooltipProvider, {
        children: createElement(ChatView, {
          projection: { ...projection, items: [] },
          observation: undefined,
          pendingUploads: [
            {
              id: "sub-1",
              sessionId: "s1",
              text: "uploading right now",
              createdAt: 1,
              attachments: [
                {
                  id: "up-1",
                  name: "hero.jpg",
                  mediaType: "image/jpeg",
                  isImage: true,
                  previewUrl: "blob:hero-1",
                  naturalWidth: 1600,
                  naturalHeight: 900,
                  pending: true,
                },
                {
                  id: "up-2",
                  name: "slides.pdf",
                  mediaType: "application/pdf",
                  isImage: false,
                  pending: true,
                },
              ],
            },
          ],
          onRewind: () => {},
          onFork: () => {},
        }),
      }),
    )
    expect(pendingHtml).toContain('data-slot="pending-upload-message"')
    expect(pendingHtml).toContain('data-pending="true"')
    expect(pendingHtml).toContain('data-slot="pdf-attachment-tile"')
    expect(pendingHtml).toContain('data-state="pending"')
    expect(pendingHtml).toContain('data-slot="attachment-fallback-artwork"')
    expect(pendingHtml).toContain('data-artwork-kind="pdf"')
    expect(pendingHtml).toContain("uploading right now")
  })

  test("InputComposer hydrates retained attachment previews on pending edit and skips optimistic Chat preview for queued uploads", async () => {
    const globals = globalThis as unknown as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "Element",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "Node",
      "Event",
      "requestAnimationFrame",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { readonly present: boolean; readonly value: unknown }>()
    for (const key of priorKeys) saved.set(key, { present: key in globals, value: globals[key] })

    const dom = new Window({ url: "http://127.0.0.1:4173/sessions/s-queue-edit" })
    globals.window = dom
    globals.document = dom.document
    globals.Element = dom.Element
    globals.HTMLElement = dom.HTMLElement
    globals.HTMLInputElement = dom.HTMLInputElement
    globals.HTMLTextAreaElement = dom.HTMLTextAreaElement
    globals.Node = dom.Node
    globals.Event = dom.Event
    globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    }
    globals.IS_REACT_ACT_ENVIRONMENT = true

    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    const revokedUrls: Array<string> = []
    let seq = 0
    URL.createObjectURL = () => `blob:local-queue-${++seq}`
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url)
    }

    const client = fakeClient()
    client.store.setState({
      status: "connected",
      activeSessionId: "s-queue-edit",
      models: [
        {
          id: "m1",
          name: "Model 1",
          contextLimit: 200_000,
          maxCheckpointWindowSize: 200_000,
          imageInput: true,
          pdfInput: true,
          temperatureCapable: false,
          temperature: null,
          reasoningEfforts: [],
          reasoningEffort: null,
        },
      ],
      defaultModel: "m1",
    })
    client.cachedMediaUrl = (_sid, contentId) => (contentId === "sha-img-1" ? "blob:client-owned-img-1" : null)
    client.loadMediaUrl = async (_sid, contentId) => `blob:client-owned-${contentId}`
    let resolvePendingUpload!: (ref: {
      readonly attachmentId: string
      readonly contentId: string
      readonly representationId: string
      readonly name: string
      readonly mediaType: string
      readonly digest: string
    }) => void
    client.uploadFile = async () =>
      new Promise((resolve) => {
        resolvePendingUpload = resolve
      })
    client.submit = async (_sid, input) => ({
      submissionId: input.submissionId,
      inputId: "in-queued-1",
      disposition: "pending",
      acceptedAt: Date.now(),
    })

    const runningObservation: SessionObservation = {
      ...observation,
      sessionId: "s-queue-edit",
      execution: { ...observation.execution, activeTurnId: "turn-running", activity: "working" },
    }
    const waitingEntry: PendingInput = {
      inputId: "in-edit-1",
      seq: 5,
      text: "I see",
      mode: "queue",
      sender: { kind: "login", loginId: "owner" },
      attachments: [
        {
          attachmentId: "att-img-1",
          contentId: "sha-img-1",
          representationId: "sha-img-1",
          name: "FLORA-Untitled-0815fe0b.jpeg",
          mediaType: "image/jpeg",
          digest: "sha-img-1",
        },
      ],
    }

    const optimisticStarts: Array<string> = []
    const storage = dom.localStorage as unknown as Storage
    const draftStore = new DraftStore(storage, storage, () => 1)
    let currentDraft: Draft = draftStore.load("h1:login:owner", "s-queue-edit").active!

    const container = dom.document.createElement("div")
    dom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const renderComposer = (pendingList: ReadonlyArray<PendingInput>) =>
      createElement(TooltipProvider, {
        children: createElement(ClientProvider, {
          client,
          children: createElement(InputComposer, {
            sessionId: "s-queue-edit",
            authority: "h1:login:owner",
            draftStore,
            draft: currentDraft,
            onDraft: (next) => {
              if (next !== null) currentDraft = next
              root.render(renderComposer(pendingList))
            },
            projection: { ...emptyProjection("s-queue-edit"), model: "m1", runId: "turn-running" },
            observation: runningObservation,
            pending: pendingList,
            onPendingUploadStart: (msg) => {
              optimisticStarts.push(msg.id)
            },
          }),
        }),
      })

    try {
      await act(async () => {
        root.render(renderComposer([waitingEntry]))
      })

      // Click Edit on the queued pending input.
      const editBtn = container.querySelector('button[aria-label="Edit queue input"]') as unknown as HTMLButtonElement | null
      expect(editBtn).not.toBeNull()
      await act(async () => {
        editBtn!.click()
      })

      // Retained image preview hydrates into the composer tile and uses the normal send glyph (not CheckIcon).
      const imgEl = container.querySelector('img[alt="FLORA-Untitled-0815fe0b.jpeg"]') as unknown as HTMLImageElement | null
      expect(imgEl).not.toBeNull()
      expect(imgEl!.getAttribute("src")).toBe("blob:client-owned-img-1")
      expect(container.innerHTML).toContain("M15.75 5.25v4.5a2 2 0 0 1-2 2H4.75")

      // Removing a client-owned retained attachment while editing must not revoke the SessionClient URL.
      const removeBtn = container.querySelector(
        'button[aria-label="Remove FLORA-Untitled-0815fe0b.jpeg"]',
      ) as unknown as HTMLButtonElement | null
      expect(removeBtn).not.toBeNull()
      await act(async () => {
        removeBtn!.click()
      })
      expect(revokedUrls).not.toContain("blob:client-owned-img-1")

      // Cancel edit and attach a new in-flight image, then send as queue while running -> no optimistic Chat message.
      const cancelBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Cancel",
      ) as unknown as HTMLButtonElement | undefined
      expect(cancelBtn).toBeDefined()
      await act(async () => {
        cancelBtn!.click()
      })

      const fileInput = container.querySelector('input[type="file"]') as unknown as HTMLInputElement
      const imgFile = new File([new Uint8Array([1, 2, 3])], "queued.png", { type: "image/png" })
      Object.defineProperty(fileInput, "files", { value: [imgFile], configurable: true })
      await act(async () => {
        fileInput.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event)
      })

      const textarea = container.querySelector('textarea[aria-label="Message"]') as unknown as HTMLTextAreaElement
      await act(async () => {
        textarea.dispatchEvent(
          new dom.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }) as unknown as Event,
        )
      })

      // Queued upload while running must NOT emit an optimistic Chat preview.
      expect(optimisticStarts).toHaveLength(0)

      resolvePendingUpload({
        attachmentId: "att-queued-1",
        contentId: "sha-queued-1",
        representationId: "sha-queued-1",
        name: "queued.png",
        mediaType: "image/png",
        digest: "sha-queued-1",
      })
    } finally {
      await act(async () => {
        root.unmount()
      })
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      dom.close()
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
    }
  })

  test("InputComposer renders an optimistic steer entry immediately on an empty queue while working", async () => {
    const dom = new Window({ url: "http://127.0.0.1:4173/" })
    const globals = globalThis as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "HTMLElement",
      "Element",
      "Node",
      "Event",
      "CustomEvent",
      "MouseEvent",
      "PointerEvent",
      "KeyboardEvent",
      "MutationObserver",
      "ResizeObserver",
      "navigator",
      "getComputedStyle",
      "requestAnimationFrame",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { readonly present: boolean; readonly value: unknown }>()
    for (const key of priorKeys) {
      saved.set(key, { present: key in globals, value: globals[key] })
    }
    globals.window = dom.window
    globals.document = dom.document
    globals.HTMLElement = dom.HTMLElement
    globals.Element = dom.Element
    globals.Node = dom.Node
    globals.Event = dom.Event
    globals.CustomEvent = dom.CustomEvent
    globals.MouseEvent = dom.MouseEvent
    globals.PointerEvent = dom.MouseEvent
    globals.KeyboardEvent = dom.KeyboardEvent
    globals.MutationObserver = dom.MutationObserver
    globals.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globals.navigator = dom.navigator
    globals.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
    globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }
    globals.IS_REACT_ACT_ENVIRONMENT = true

    const client = fakeClient()
    client.store.setState({
      status: "connected",
      activeSessionId: "s-steer-instant",
      models: [
        {
          id: "m1",
          name: "Model One",
          contextLimit: 200_000,
          maxCheckpointWindowSize: 200_000,
          imageInput: true,
          pdfInput: true,
          temperatureCapable: false,
          temperature: null,
          reasoningEfforts: [],
          reasoningEffort: null,
        },
      ],
      defaultModel: "m1",
    })
    let resolveSubmit!: (receipt: {
      readonly submissionId: string
      readonly inputId: string
      readonly disposition: "pending" | "admitted" | "removed"
      readonly acceptedAt: number
    }) => void
    let capturedSubmissionId = ""
    client.submit = async (_sid, input) => {
      capturedSubmissionId = input.submissionId
      return new Promise((resolve) => {
        resolveSubmit = resolve
      })
    }

    const runningObservation: SessionObservation = {
      ...observation,
      sessionId: "s-steer-instant",
      execution: { ...observation.execution, activeTurnId: "turn-running", activity: "working" },
    }
    const storage = dom.localStorage as unknown as Storage
    const draftStore = new DraftStore(storage, storage, () => 1)
    let currentDraft: Draft = {
      ...draftStore.load("h1:login:owner", "s-steer-instant").active!,
      text: "switch to plan B",
    }

    const container = dom.document.createElement("div")
    dom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    const renderComposer = (pendingList: ReadonlyArray<PendingInput>) =>
      createElement(TooltipProvider, {
        children: createElement(ClientProvider, {
          client,
          children: createElement(InputComposer, {
            sessionId: "s-steer-instant",
            authority: "h1:login:owner",
            draftStore,
            draft: currentDraft,
            onDraft: (next) => {
              if (next !== null) currentDraft = next
              root.render(renderComposer(pendingList))
            },
            projection: { ...emptyProjection("s-steer-instant"), model: "m1", runId: "turn-running" },
            observation: runningObservation,
            pending: pendingList,
          }),
        }),
      })

    try {
      await act(async () => {
        root.render(renderComposer([]))
      })
      expect(container.querySelector('[data-slot="pending-input-queue"]')).toBeNull()

      // Press Enter while agent is working and queue is empty -> steer renders immediately before RPC resolves.
      const textarea = container.querySelector('textarea[aria-label="Message"]') as unknown as HTMLTextAreaElement
      await act(async () => {
        textarea.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event)
      })

      const queueBanner = container.querySelector('[data-slot="pending-input-queue"]')
      expect(queueBanner).not.toBeNull()
      expect(queueBanner!.textContent).toContain("Steer")
      expect(queueBanner!.textContent).toContain("switch to plan B")
      const editBtnBeforeSettle = container.querySelector(
        'button[aria-label="Edit steer input"]',
      ) as unknown as HTMLButtonElement | null
      expect(editBtnBeforeSettle?.disabled).toBe(true)

      // Server INPUT_WAITING arrives and RPC resolves -> real entry replaces optimistic entry with enabled actions.
      const settledPending: ReadonlyArray<PendingInput> = [
        {
          inputId: "in-steer-real",
          submissionId: capturedSubmissionId,
          seq: 12,
          text: "switch to plan B",
          mode: "steer",
          sender: { kind: "login", loginId: "owner" },
        },
      ]
      await act(async () => {
        root.render(renderComposer(settledPending))
        resolveSubmit({
          submissionId: capturedSubmissionId,
          inputId: "in-steer-real",
          disposition: "pending",
          acceptedAt: Date.now(),
        })
      })

      const editBtnAfterSettle = container.querySelector(
        'button[aria-label="Edit steer input"]',
      ) as unknown as HTMLButtonElement | null
      expect(editBtnAfterSettle?.disabled).toBe(false)
    } finally {
      await act(async () => {
        root.unmount()
      })
      dom.close()
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
    }
  })

  test("Session renders markdown with Code Mode TypeScript fences, Title instructions render markdown without section icons, and Display tab collapses or hides blocks", async () => {
    const markdownEntries: ReadonlyArray<SemanticPageEntry> = [
      {
        body: null,
        entry: {
          id: "e-sys",
          contentId: "c-sys",
          position: 1,
          turnId: null,
          kind: "system-message",
          authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
          ownership: { kind: "local" },
          createdAt: 1,
          content: { id: "e-sys", kind: "text", text: "# Harness\n\nFollow **core** rules." },
        },
      },
      {
        body: null,
        entry: {
          id: "e-dev-cm",
          contentId: "c-dev-cm",
          position: 2,
          turnId: null,
          kind: "developer-message",
          authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
          ownership: { kind: "local" },
          createdAt: 2,
          components: [
            {
              id: "dc-cm",
              type: "seed",
              heading: "Code Mode Catalog",
              text: [
                "# Code Mode Catalog",
                "",
                "Tools a program passed to `execute` can call.",
                "",
                "```ts",
                "search(query: string | {",
                "  /** @integer @exclusiveMinimum 0 */",
                "  limit?: number,",
                "}): { items: Array<string> }",
                "```",
                "",
                "## Code Mode tools (call only inside `execute`)",
                "",
                "- demo (1 tool)",
                "  - tools.demo.ping(): Promise<string> // Health check",
              ].join("\n"),
            },
            {
              id: "dc-msg",
              type: "notification",
              heading: "Session Message",
              text: "# Session Message\n\n<user>\nhello <script>alert(1)</script>\n</user>",
            },
            {
              id: "dc-state",
              type: "state",
              heading: "Dates Changed",
              text: "# Dates Changed\n\n- Server date: 2026-12-09",
            },
          ],
        },
      },
      {
        body: null,
        entry: {
          id: "e-th",
          contentId: "c-th",
          position: 3,
          turnId: "r1",
          kind: "agent-thought",
          modelCallId: "mc-1",
          authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
          ownership: { kind: "local" },
          createdAt: 3,
          text: "Plan:\n- check **syntax**\n- run `tests`",
        },
      },
    ]

    // Default SessionView starts SYSTEM-MESSAGE and developer Seed blocks collapsed without changing spacing.
    const defaultSessionHtml = render(createElement(SessionView, { entries: markdownEntries }))
    expect(defaultSessionHtml).toContain('data-kind="system-message" data-collapsed="true"')
    expect(defaultSessionHtml).not.toContain("<strong>core</strong>")
    expect(defaultSessionHtml).toContain('data-kind="developer-message" data-developer-type="seed" data-collapsed="true"')
    expect(defaultSessionHtml).not.toContain("Code Mode Catalog")
    expect(defaultSessionHtml).toContain("&lt;user&gt;")
    expect(defaultSessionHtml).not.toContain("<script>")
    expect(defaultSessionHtml).toContain("<strong>syntax</strong>")

    const expandedSystemPrefs: SessionDisplayPreferences = {
      blocks: {
        ...DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks,
        "system-message": "show",
      },
      developerComponents: {
        ...DEFAULT_SESSION_DISPLAY_PREFERENCES.developerComponents,
        seed: "show",
      },
    }
    const sessionMdHtml = render(
      createElement(SessionView, { entries: markdownEntries, displayPreferences: expandedSystemPrefs }),
    )
    expect(sessionMdHtml).toContain("<h1")
    expect(sessionMdHtml).toContain("<strong>core</strong>")
    expect(sessionMdHtml).toContain('data-slot="code-fence"')
    expect(sessionMdHtml).toContain('data-language="ts"')
    expect(sessionMdHtml).toContain('data-highlighted="true"')
    expect(sessionMdHtml).toContain("@exclusiveMinimum")
    expect(sessionMdHtml).toContain("tools.demo.")
    expect(sessionMdHtml).toContain(">ping</span>")

    // Title tab omits section icons on Instructions and Permissions and renders Instructions as Markdown in its bounded scroll box.
    const mdClient = fakeClient()
    mdClient.store.setState({
      titleViews: {
        s1: {
          title: "dev",
          displayTitle: "Software Developer",
          description: "Writes code",
          preferredSettings: null,
          builtin: true,
          providerId: null,
          toolsets: [],
          instructions: { source: "title", text: "# Rules\n\n- Keep **diffs** small\n- Use `bun test`" },
          rules: [{ permission: "shell", pattern: "*", action: "ask", granted: false }],
          grants: [],
          hasGrants: false,
        },
      },
    })
    mdClient.store.getInitialState = mdClient.store.getState
    const titleHtml = renderToStaticMarkup(
      createElement(ClientProvider, {
        client: mdClient,
        children: createElement(SessionInspectorBody, {
          sessionId: "s1",
          mode: "session",
          tab: "title",
          projection,
          semanticEntries: markdownEntries,
        }),
      }),
    )
    expect(titleHtml).toContain('data-slot="title-instructions-body"')
    expect(titleHtml).toContain("max-h-64")
    expect(titleHtml).toContain("<strong>diffs</strong>")
    expect(titleHtml).toContain("<code")
    expect(titleHtml).not.toContain("lucide-book-open")
    expect(titleHtml).not.toContain("lucide-shield-check")

    // Display tab renders in Session mode with per-developer-component controls and falls back to Title in Chat mode.
    const customPrefs: SessionDisplayPreferences = {
      blocks: {
        ...DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks,
        "system-message": "show",
        "agent-thought": "hide",
      },
      developerComponents: {
        seed: "collapse",
        notification: "show",
        state: "hide",
      },
    }
    const activeTabsHtml = render(
      createElement(SessionInspectorHeaderTabs, {
        mode: "session",
        tab: "display",
        onTabChange: () => {},
        pendingPermissions: 0,
      }),
    )
    expect(activeTabsHtml).toContain("Display")
    expect(activeTabsHtml).not.toContain('data-slot="display-active-indicator"')

    const displayBodyHtml = render(
      createElement(SessionInspectorBody, {
        sessionId: "s1",
        mode: "session",
        tab: "display",
        projection,
        semanticEntries: markdownEntries,
        displayPreferences: customPrefs,
        onDisplayPreferencesChange: () => {},
      }),
    )
    expect(displayBodyHtml).toContain('data-slot="session-display-tab"')
    expect(displayBodyHtml).toContain('data-block-kind="developer-message" data-mixed="true"')
    expect(displayBodyHtml).toContain('data-slot="session-display-developer-row" data-developer-type="seed"')
    expect(displayBodyHtml).toContain('data-slot="session-display-developer-row" data-developer-type="notification"')
    expect(displayBodyHtml).toContain('data-slot="session-display-developer-row" data-developer-type="state"')
    expect(displayBodyHtml).toContain("Seed")
    expect(displayBodyHtml).toContain("Notification")
    expect(displayBodyHtml).toContain("State")
    expect(displayBodyHtml).toContain('data-block-kind="agent-thought"')
    expect(displayBodyHtml).toContain("Show")
    expect(displayBodyHtml).toContain("Collapse")
    expect(displayBodyHtml).toContain("Hide")
    expect(displayBodyHtml).toContain("Reset")

    const chatFallbackHtml = render(
      createElement(SessionInspectorBody, {
        sessionId: "s1",
        mode: "chat",
        tab: "display",
        projection,
        semanticEntries: markdownEntries,
        displayPreferences: customPrefs,
      }),
    )
    expect(chatFallbackHtml).not.toContain('data-slot="session-display-tab"')
    expect(chatFallbackHtml).toContain('data-slot="title-tab"')

    // SessionView applies per-developer-component collapse/show/hide modes, labels developer headers, and auto-expands targeted collapsed anchors.
    const filteredHtml = render(
      createElement(SessionView, {
        entries: markdownEntries,
        displayPreferences: customPrefs,
      }),
    )
    expect(filteredHtml).toContain("SYSTEM-MESSAGE")
    expect(filteredHtml).toContain("Follow")
    expect(filteredHtml).toContain('data-kind="developer-message" data-developer-type="seed" data-collapsed="true"')
    expect(filteredHtml).not.toContain("Code Mode Catalog")
    expect(filteredHtml).toContain('data-kind="developer-message" data-developer-type="notification"')
    expect(filteredHtml).toContain("Session Message")
    expect(filteredHtml).not.toContain('data-developer-type="state"')
    expect(filteredHtml).not.toContain("Dates Changed")
    expect(filteredHtml).not.toContain("AGENT-THOUGHT")

    const expandedAnchorHtml = render(
      createElement(SessionView, {
        entries: markdownEntries,
        displayPreferences: customPrefs,
        ensureAnchorVisible: "e-dev-cm",
      }),
    )
    expect(expandedAnchorHtml).toContain("Code Mode Catalog")

    // Jumping to FORK_POINT_ANCHOR keeps a collapsed SYSTEM-MESSAGE collapsed.
    const forkedEntries: ReadonlyArray<SemanticPageEntry> = [
      {
        ...markdownEntries[0]!,
        entry: {
          ...markdownEntries[0]!.entry,
          ownership: { kind: "inherited", sourceSessionId: "s-parent", sourceEntryId: "e-parent-sys" },
        },
      },
      markdownEntries[1]!,
      markdownEntries[2]!,
    ]
    const forkAnchorHtml = render(
      createElement(SessionView, {
        entries: forkedEntries,
        forkedFrom: { sessionId: "s-parent", runId: "r-parent" },
        ensureAnchorVisible: FORK_POINT_ANCHOR,
      }),
    )
    expect(forkAnchorHtml).toContain('data-slot="fork-point-block"')
    expect(forkAnchorHtml).toContain('data-kind="system-message" data-collapsed="true"')
    expect(forkAnchorHtml).not.toContain("<strong>core</strong>")

    const allHiddenPrefs: SessionDisplayPreferences = {
      blocks: {
        "system-message": "hide",
        "user-message": "hide",
        "agent-thought": "hide",
        "agent-tool": "hide",
        "agent-message": "hide",
      },
      developerComponents: {
        seed: "hide",
        notification: "hide",
        state: "hide",
      },
    }
    const allHiddenHtml = render(
      createElement(SessionView, {
        entries: markdownEntries,
        displayPreferences: allHiddenPrefs,
        onResetDisplayPreferences: () => {},
      }),
    )
    expect(allHiddenHtml).toContain('data-slot="session-all-hidden"')
    expect(allHiddenHtml).toContain("All blocks are hidden")
    expect(allHiddenHtml).toContain("Show all blocks")

    // Interactive toggle expands a collapsed block, Display tab updates individual & bulk developer modes, and localStorage round-trips safely.
    const globals = globalThis as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "Element",
      "HTMLElement",
      "Node",
      "Event",
      "MouseEvent",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { present: boolean; value: unknown }>()
    for (const key of priorKeys) saved.set(key, { present: key in globals, value: globals[key] })

    const domWindow = new Window({ url: "https://example.test/sessions/s-display" })
    globals.window = domWindow
    globals.document = domWindow.document
    globals.Element = domWindow.Element
    globals.HTMLElement = domWindow.HTMLElement
    globals.Node = domWindow.Node
    globals.Event = domWindow.Event
    globals.MouseEvent = domWindow.MouseEvent
    globals.IS_REACT_ACT_ENVIRONMENT = true
    try {
      saveSessionDisplayPreferences(customPrefs)
      expect(loadSessionDisplayPreferences()).toEqual(customPrefs)
      domWindow.localStorage.setItem(
        "ashe-agent.web.session-display.v1",
        '{"blocks":{"agent-thought":"bogus"},"developerComponents":{"seed":"bogus","state":"collapse"}}',
      )
      expect(loadSessionDisplayPreferences()).toEqual({
        ...DEFAULT_SESSION_DISPLAY_PREFERENCES,
        developerComponents: {
          ...DEFAULT_SESSION_DISPLAY_PREFERENCES.developerComponents,
          state: "collapse",
        },
      })
      domWindow.localStorage.setItem("ashe-agent.web.session-display.v1", "{bad-json")
      expect(loadSessionDisplayPreferences()).toEqual(DEFAULT_SESSION_DISPLAY_PREFERENCES)

      const host = domWindow.document.createElement("div")
      domWindow.document.body.appendChild(host)
      const root = createRoot(host as unknown as Element)
      await act(async () => {
        root.render(
          createElement(ClientProvider, {
            client: fakeClient(),
            children: createElement(TooltipProvider, {
              children: createElement(SessionView, {
                entries: markdownEntries,
                displayPreferences: customPrefs,
              }),
            }),
          }),
        )
      })
      const devBlock = host.querySelector('[data-kind="developer-message"][data-developer-type="seed"]')
      const collapsedClass = devBlock?.getAttribute("class")
      expect(devBlock?.getAttribute("data-collapsed")).toBe("true")
      expect(devBlock?.textContent).not.toContain("Code Mode Catalog")
      const toggleBtn = devBlock?.querySelector('[data-slot="session-block-toggle"]') as unknown as HTMLButtonElement | null
      expect(toggleBtn).not.toBeNull()
      await act(async () => {
        toggleBtn?.click()
      })
      expect(devBlock?.getAttribute("data-collapsed")).toBeNull()
      expect(devBlock?.getAttribute("class")).toBe(collapsedClass)
      expect(devBlock?.textContent).toContain("Code Mode Catalog")

      // Interactive Display tab: clicking Developer bulk Hide sets all three; clicking Seed Show switches Developer to mixed.
      const updates: Array<SessionDisplayPreferences> = []
      const renderDisplayTab = async (prefs: SessionDisplayPreferences) => {
        await act(async () => {
          root.render(
            createElement(ClientProvider, {
              client: fakeClient(),
              children: createElement(SessionInspectorBody, {
                sessionId: "s1",
                mode: "session",
                tab: "display",
                projection,
                semanticEntries: markdownEntries,
                displayPreferences: prefs,
                onDisplayPreferencesChange: (next) => updates.push(next),
              }),
            }),
          )
        })
      }
      await renderDisplayTab(customPrefs)
      const bulkHideTab = host.querySelector('[aria-label="Developer block display"] [role="tab"]:nth-child(3)') as unknown as HTMLButtonElement | null
      expect(bulkHideTab).not.toBeNull()
      await act(async () => {
        bulkHideTab?.click()
      })
      expect(updates.at(-1)?.developerComponents).toEqual({ seed: "hide", notification: "hide", state: "hide" })

      await renderDisplayTab(updates.at(-1)!)
      expect(host.querySelector('[data-block-kind="developer-message"]')?.getAttribute("data-mixed")).toBeNull()
      const seedShowTab = host.querySelector('[aria-label="Developer Seed display"] [role="tab"]:nth-child(1)') as unknown as HTMLButtonElement | null
      expect(seedShowTab).not.toBeNull()
      await act(async () => {
        seedShowTab?.click()
      })
      expect(updates.at(-1)?.developerComponents).toEqual({ seed: "show", notification: "hide", state: "hide" })

      await act(async () => {
        root.unmount()
      })
    } finally {
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
      await domWindow.happyDOM.close()
    }
  })

  test("InputComposer submits on Enter and Ctrl+Enter when focus is outside the textarea", async () => {
    const globals = globalThis as Record<string, unknown>
    const priorKeys = [
      "window",
      "document",
      "Element",
      "HTMLElement",
      "Node",
      "Event",
      "KeyboardEvent",
      "MouseEvent",
      "IS_REACT_ACT_ENVIRONMENT",
    ] as const
    const saved = new Map<string, { present: boolean; value: unknown }>()
    for (const key of priorKeys) saved.set(key, { present: key in globals, value: globals[key] })

    const domWindow = new Window({ url: "https://example.test/sessions/s-global-submit" })
    globals.window = domWindow
    globals.document = domWindow.document
    globals.Element = domWindow.Element
    globals.HTMLElement = domWindow.HTMLElement
    globals.Node = domWindow.Node
    globals.Event = domWindow.Event
    globals.KeyboardEvent = domWindow.KeyboardEvent
    globals.MouseEvent = domWindow.MouseEvent
    globals.IS_REACT_ACT_ENVIRONMENT = true
    try {
      const submitted: Array<{ readonly sessionId: string; readonly text: string; readonly mode: string }> = []
      const client = fakeClient()
      client.store.setState({
        status: "connected",
        models: [
          {
            id: "m1",
            name: "Model One",
            contextLimit: 100_000,
            maxCheckpointWindowSize: 50_000,
            imageInput: true,
            pdfInput: true,
            temperatureCapable: false,
            temperature: null,
            reasoningEfforts: [],
            reasoningEffort: null,
          },
        ],
        defaultModel: "m1",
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
        ],
        defaultTitle: "untitled",
      })
      client.store.getInitialState = client.store.getState
      client.submit = async (sessionId, input) => {
        submitted.push({ sessionId, text: input.text, mode: input.mode })
        return {
          submissionId: input.submissionId,
          inputId: `in-${submitted.length}`,
          disposition: "pending",
          acceptedAt: Date.now(),
        }
      }

      const storage = domWindow.localStorage as unknown as Storage
      const draftStore = new DraftStore(storage, storage, () => 1)
      const authority = "h-test:login:owner"
      const makeDraft = (text: string): Draft => ({
        version: 1,
        id: `d-${text}`,
        authority,
        sessionId: "s-global-submit",
        writerId: "w-1",
        text,
        mode: "steer",
        selection: {},
        attachments: [],
        updatedAt: 1,
        source: null,
      })
      const runningObs: SessionObservation = {
        ...observation,
        sessionId: "s-global-submit",
        execution: { ...observation.execution, activeTurnId: "turn-1", activity: "working" },
      }
      const idleObs: SessionObservation = {
        ...observation,
        sessionId: "s-global-submit",
        execution: { ...observation.execution, activeTurnId: null, activity: "idle" },
      }

      let currentDraft: Draft | null = makeDraft("hello from outside")
      const host = domWindow.document.createElement("div")
      domWindow.document.body.appendChild(host)
      const root = createRoot(host as unknown as Element)
      const renderComposer = async (draft: Draft | null, obs: SessionObservation = idleObs) => {
        currentDraft = draft
        await act(async () => {
          root.render(
            createElement(ClientProvider, {
              client,
              children: createElement(TooltipProvider, {
                children: createElement(InputComposer, {
                  sessionId: "s-global-submit",
                  draftStore,
                  authority,
                  draft: currentDraft,
                  onDraft: (next) => {
                    currentDraft = next
                  },
                  projection: { ...emptyProjection("s-global-submit"), model: "m1" },
                  observation: obs,
                  pending: [],
                  shortcuts: { sendWhileRunning: "steer-on-enter", typeToFocus: true },
                }),
              }),
            }),
          )
        })
      }

      // Plain Enter on document.body submits when draft is ready.
      await renderComposer(makeDraft("hello from body"))
      await act(async () => {
        domWindow.document.body.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
        await Promise.resolve()
      })
      expect(submitted).toEqual([{ sessionId: "s-global-submit", text: "hello from body", mode: "steer" }])

      // Plain Enter on a focused button does not hijack button activation; Ctrl+Enter submits while running as queue.
      const externalButton = domWindow.document.createElement("button")
      externalButton.textContent = "Other"
      domWindow.document.body.appendChild(externalButton)
      await renderComposer(makeDraft("queued from button"), runningObs)
      await act(async () => {
        externalButton.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
        await Promise.resolve()
      })
      expect(submitted).toHaveLength(1)
      await act(async () => {
        externalButton.dispatchEvent(
          new domWindow.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
        )
        await Promise.resolve()
      })
      expect(submitted).toEqual([
        { sessionId: "s-global-submit", text: "hello from body", mode: "steer" },
        { sessionId: "s-global-submit", text: "queued from button", mode: "queue" },
      ])

      // Open dialog blocks both Enter and Ctrl+Enter.
      const dialog = domWindow.document.createElement("div")
      dialog.setAttribute("role", "dialog")
      domWindow.document.body.appendChild(dialog)
      await renderComposer(makeDraft("blocked by dialog"), runningObs)
      await act(async () => {
        domWindow.document.body.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
        domWindow.document.body.dispatchEvent(
          new domWindow.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
        )
        await Promise.resolve()
      })
      expect(submitted).toHaveLength(2)

      await act(async () => {
        root.unmount()
      })
    } finally {
      for (const [key, entry] of saved) {
        if (entry.present) globals[key] = entry.value
        else delete globals[key]
      }
      await domWindow.happyDOM.close()
    }
  })
})
