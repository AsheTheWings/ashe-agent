import { describe, expect, test } from "bun:test"
import type { SemanticPageEntry } from "@ashe-agent/protocol"
import {
  SCROLL_BUTTON_THRESHOLD_PX,
  STICK_REENGAGE_PX,
  STICK_THRESHOLD_PX,
  captureScrollState,
  computePinElasticRoom,
  evaluateUserScroll,
} from "../src/hooks/use-session-scroll.ts"
import {
  applyPendingRewindOverlay,
  buildChatProjection,
  buildSessionEntries,
  createPendingRewindOverlay,
  findLatestActivity,
  formatDeveloperMessageText,
} from "../src/session/live-views.ts"
import { shouldDelayPendingQueueReveal } from "../src/client/InputComposer.tsx"
import { splitMarkdownBlocks } from "../src/client/markdown.tsx"
import { applyEvent, applyEvents, emptyProjection, seedProjectionFromSummary } from "../src/session/projection.ts"

const selection = {
  title: "untitled",
  model: { id: "m1", temperature: null, reasoningEffort: null },
  maxCheckpointWindowSize: null,
}
const humanSender = { kind: "login" as const, loginId: "alice" }
const peerSender = {
  kind: "session" as const,
  sessionId: "peer-9",
  title: "reviewer",
  model: { id: "m2", temperature: null, reasoningEffort: null },
}

describe("session scroll state machine", () => {
  test("captureScrollState records bottom mode when stuck or within threshold and offset when scrolled up", () => {
    expect(captureScrollState({ scrollTop: 940, scrollHeight: 1600, clientHeight: 600 }, false)).toEqual({
      mode: "bottom",
    })
    expect(captureScrollState({ scrollTop: 500, scrollHeight: 1600, clientHeight: 600 }, true)).toEqual({
      mode: "bottom",
    })
    expect(
      captureScrollState(
        { scrollTop: 1000 - STICK_THRESHOLD_PX - 20, scrollHeight: 1600, clientHeight: 600 },
        false,
      ),
    ).toEqual({ mode: "offset", scrollTop: 1000 - STICK_THRESHOLD_PX - 20 })
  })

  test("evaluateUserScroll immediately disarms stickiness on upward scroll and preserves it on pure content growth", () => {
    // Pure content growth: scrollHeight increases while scrollTop stays at 1000 -> keep stuck = true.
    expect(
      evaluateUserScroll(
        { stuck: true, lastScrollTop: 1000 },
        { scrollTop: 1000, scrollHeight: 2000, clientHeight: 600 },
      ),
    ).toEqual({ stuck: true, showScrollBottom: false })

    // User nudges upward by even 10px while stuck -> immediately disarms stickiness.
    expect(
      evaluateUserScroll(
        { stuck: true, lastScrollTop: 1000 },
        { scrollTop: 990, scrollHeight: 1600, clientHeight: 600 },
      ),
    ).toEqual({ stuck: false, showScrollBottom: false })

    // User scrolls far up -> shows floating scroll-to-bottom button.
    expect(
      evaluateUserScroll(
        { stuck: false, lastScrollTop: 990 },
        { scrollTop: 1000 - SCROLL_BUTTON_THRESHOLD_PX - 10, scrollHeight: 1600, clientHeight: 600 },
      ),
    ).toEqual({ stuck: false, showScrollBottom: true })

    // User scrolls back down within STICK_REENGAGE_PX -> re-engages stick-to-bottom and hides button.
    expect(
      evaluateUserScroll(
        { stuck: false, lastScrollTop: 600 },
        { scrollTop: 1000 - STICK_REENGAGE_PX, scrollHeight: 1600, clientHeight: 600 },
      ),
    ).toEqual({ stuck: true, showScrollBottom: false })
  })

  test("computePinElasticRoom allocates room to pin a new block and shrinks to zero as the reply fills the viewport", () => {
    const initial = computePinElasticRoom({
      targetTopInContent: 2000,
      headerHeight: 44,
      topGap: 24,
      spacerTopInContent: 2080,
      bottomChromeHeight: 140,
      clientHeight: 800,
    })
    expect(initial.neededScrollTop).toBe(1932)
    expect(initial.elasticRoomPx).toBe(512)

    const filled = computePinElasticRoom({
      targetTopInContent: 2000,
      headerHeight: 44,
      topGap: 24,
      spacerTopInContent: 2700,
      bottomChromeHeight: 140,
      clientHeight: 800,
    })
    expect(filled.elasticRoomPx).toBe(0)

    const fitsOnFirstScreen = computePinElasticRoom({
      targetTopInContent: 70,
      headerHeight: 44,
      topGap: 24,
      spacerTopInContent: 140,
      bottomChromeHeight: 140,
      clientHeight: 800,
    })
    expect(fitsOnFirstScreen.elasticRoomPx).toBe(0)
  })
})

describe("live-views unified tail + streaming builders", () => {
  const committedEntries: ReadonlyArray<SemanticPageEntry> = [
    {
      body: null,
      entry: {
        id: "e1",
        contentId: "c1",
        position: 1,
        turnId: "r1",
        kind: "developer-message",
        authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 10,
        components: [{ id: "dc1", type: "state", heading: "Dates", text: "2026-11-29" }],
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
        sender: humanSender,
        authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 20,
        parts: [{ kind: "text", text: "Hello history" }],
      },
    },
    {
      body: null,
      entry: {
        id: "e3",
        contentId: "c3",
        position: 3,
        turnId: "r1",
        kind: "agent-thought",
        modelCallId: "mc1",
        authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 25,
        text: "Earlier reasoning",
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
        modelCallId: "mc1",
        authorship: { sessionId: "s1", title: "untitled", model: { id: "m1", temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 30,
        parts: [{ kind: "text", text: "Committed reply" }],
      },
    },
  ]

  test("buildChatProjection hydrates historical turns from semanticEntries and overlays live streaming turns without duplicates", () => {
    const liveProjection = applyEvents(emptyProjection("s1"), [
      {
        sessionId: "s1",
        seq: 50,
        timestamp: 40,
        event: { type: "INPUT_RECEIVED", inputId: "i2", text: "Live peer prompt", mode: "steer", sender: peerSender },
      },
      {
        sessionId: "s1",
        seq: 51,
        timestamp: 41,
        event: {
          type: "RUN_STARTED",
          threadId: "s1",
          runId: "r2",
          selection,
          selectionRevision: "s1",
          cause: "user",
          userMessageIds: ["i2"],
          membership: [{ kind: "user", inputId: "i2" }],
        },
      },
      { sessionId: "s1", seq: 52, timestamp: 42, event: { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "mc2", ordinal: 1 } },
      { sessionId: "s1", seq: 53, timestamp: 43, event: { type: "TEXT_MESSAGE_START", modelCallId: "mc2", messageId: "m2", role: "assistant" } },
      { sessionId: "s1", seq: 54, timestamp: 44, event: { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc2", messageId: "m2", delta: "Streaming..." } },
    ])

    const chat = buildChatProjection(committedEntries, liveProjection)
    expect(chat.items.map((item) => item.kind)).toEqual(["user", "agent", "user", "agent"])
    const firstUser = chat.items[0]!
    expect(firstUser.kind === "user" ? firstUser.messages[0]?.text : "").toBe("Hello history")
    const firstAgent = chat.items[1]!
    expect(firstAgent.kind === "agent" ? firstAgent.parts[0] : null).toMatchObject({ text: "Committed reply" })
    const liveUser = chat.items[2]!
    expect(liveUser.kind === "user" ? liveUser.messages[0]?.sender : null).toEqual(peerSender)
    const liveAgent = chat.items[3]!
    expect(liveAgent.kind === "agent" ? liveAgent.parts[0] : null).toMatchObject({ text: "Streaming..." })
  })

  test("buildSessionEntries streams developer, user, peer, thought, message, and tool blocks with pin anchors on user-role entries", () => {
    const liveProjection = applyEvents(emptyProjection("s1"), [
      {
        sessionId: "s1",
        seq: 50,
        timestamp: 40,
        event: {
          type: "DEVELOPER_MESSAGE",
          runId: "r2",
          components: [{ type: "notification", heading: "Peer update", text: "Sub-agent finished" }],
        },
      },
      {
        sessionId: "s1",
        seq: 51,
        timestamp: 41,
        event: { type: "INPUT_RECEIVED", inputId: "i2", text: "From peer", mode: "steer", sender: peerSender },
      },
      {
        sessionId: "s1",
        seq: 52,
        timestamp: 42,
        event: {
          type: "RUN_STARTED",
          threadId: "s1",
          runId: "r2",
          selection,
          selectionRevision: "s1",
          cause: "user",
          userMessageIds: ["i2"],
          membership: [{ kind: "user", inputId: "i2" }],
        },
      },
      { sessionId: "s1", seq: 53, timestamp: 43, event: { type: "MODEL_CALL_STARTED", runId: "r2", modelCallId: "mc2", ordinal: 1 } },
      { sessionId: "s1", seq: 54, timestamp: 44, event: { type: "REASONING_MESSAGE_START", modelCallId: "mc2", messageId: "th2", role: "reasoning" } },
      { sessionId: "s1", seq: 55, timestamp: 45, event: { type: "REASONING_MESSAGE_CONTENT", modelCallId: "mc2", messageId: "th2", delta: "Planning..." } },
      { sessionId: "s1", seq: 56, timestamp: 46, event: { type: "TOOL_CALL_START", modelCallId: "mc2", toolCallId: "tc2", toolCallName: "shell" } },
      { sessionId: "s1", seq: 57, timestamp: 47, event: { type: "TOOL_CALL_ARGS", modelCallId: "mc2", toolCallId: "tc2", delta: '{"cmd":"ls"}' } },
      { sessionId: "s1", seq: 58, timestamp: 48, event: { type: "TEXT_MESSAGE_START", modelCallId: "mc2", messageId: "m2", role: "assistant" } },
      { sessionId: "s1", seq: 59, timestamp: 49, event: { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc2", messageId: "m2", delta: "Live answer" } },
    ])

    const entries = buildSessionEntries(committedEntries, liveProjection)
    expect(entries.map((e) => [e.item.entry.kind, e.live, e.pinAnchor])).toEqual([
      ["developer-message", false, "turn:r1:developer"],
      ["user-message", false, "turn:r1:user"],
      ["agent-thought", false, null],
      ["agent-message", false, null],
      ["developer-message", true, "turn:r2:developer"],
      ["user-message", true, "turn:r2:user"],
      ["agent-thought", true, null],
      ["agent-tool", true, null],
      ["agent-message", true, null],
    ])
  })

  test("findLatestActivity falls back to tail semanticEntries when idle tail projection has no agent items", () => {
    const idleProjection = emptyProjection("s1")
    const activity = findLatestActivity(idleProjection, committedEntries)
    expect(activity.thought?.text).toBe("Earlier reasoning")
    expect(activity.tool).toBeNull()
  })

  test("buildSessionEntries groups adjoining developer-message components by component type and preserves separate turns", () => {
    const devEntry = (
      id: string,
      position: number,
      turnId: string | null,
      type: "seed" | "state" | "notification",
      heading: string,
      text: string,
    ): SemanticPageEntry => ({
      body: null,
      entry: {
        id,
        contentId: `c-${id}`,
        position,
        turnId,
        kind: "developer-message",
        authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: position * 10,
        components: [{ id: `dc-${id}`, type, heading, text }],
      },
    })
    const merged = buildSessionEntries(
      [
        devEntry("d1", 1, null, "seed", "User Instructions", "# User Instructions\n\nFollow rules."),
        devEntry("d2", 2, null, "seed", "Session Facts", "# Session Facts\n\n- Session id: `s1`"),
        devEntry("d3", 3, "r1", "state", "Dates Changed", "# Dates Changed\n\n- Server date: 2026-12-01"),
        devEntry("d4", 4, "r1", "state", "Subscribers", "# Subscribers\n\nNo subscribers."),
        devEntry("d5", 5, "r1", "notification", "Rewind", "# Rewind\n\nRewound."),
        devEntry("d6", 6, "r2", "notification", "Continuation", "# Continuation\n\nContinue."),
      ],
      undefined,
    )
    expect(merged).toHaveLength(4)
    expect(merged[0]!.mergedItems).toHaveLength(2)
    expect(merged[0]!.item.entry.kind).toBe("developer-message")
    if (merged[0]!.item.entry.kind === "developer-message") {
      expect(merged[0]!.item.entry.components.map((c) => c.type)).toEqual(["seed", "seed"])
      expect(formatDeveloperMessageText(merged[0]!.item.entry.components)).toBe(
        "# User Instructions\n\nFollow rules.\n\n# Session Facts\n\n- Session id: `s1`",
      )
    }
    expect(merged[1]!.mergedItems).toHaveLength(2)
    if (merged[1]!.item.entry.kind === "developer-message") {
      expect(merged[1]!.item.entry.components.map((c) => c.type)).toEqual(["state", "state"])
    }
    expect(merged[2]!.item.entry.id).toBe("d5")
    expect(merged[3]!.item.entry.id).toBe("d6")

    // A single entry with mixed component types splits into contiguous per-type blocks while keeping mergedItems.
    const mixedEntry: SemanticPageEntry = {
      body: null,
      entry: {
        id: "d-mixed",
        contentId: "c-mixed",
        position: 7,
        turnId: "r3",
        kind: "developer-message",
        authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 70,
        components: [
          { id: "c-seed", type: "seed", heading: "Session Facts", text: "# Session Facts\n\nFacts." },
          { id: "c-note", type: "notification", heading: "Rewind", text: "# Rewind\n\nRewound." },
          { id: "c-state", type: "state", heading: "Dates Changed", text: "# Dates Changed\n\nToday." },
        ],
      },
    }
    const split = buildSessionEntries([mixedEntry], undefined)
    expect(split).toHaveLength(3)
    expect(split.map((entry) => entry.item.entry.id)).toEqual(["d-mixed", "d-mixed:notification:1", "d-mixed:state:2"])
    expect(split.every((entry) => entry.mergedItems?.length === 1 && entry.mergedItems[0] === mixedEntry)).toBe(true)
  })

  test("shouldDelayPendingQueueReveal delays idle sends without delaying while-running steer or queue entries", () => {
    const steerInput = { inputId: "i1", seq: 1, text: "hi", mode: "steer" as const, sender: humanSender }
    const queueInput = { inputId: "i2", seq: 2, text: "next", mode: "queue" as const, sender: humanSender }

    expect(shouldDelayPendingQueueReveal({ wasVisible: false, inputs: [], isRunning: false })).toBe(false)
    expect(shouldDelayPendingQueueReveal({ wasVisible: false, inputs: [steerInput], isRunning: false })).toBe(true)
    expect(shouldDelayPendingQueueReveal({ wasVisible: false, inputs: [queueInput], isRunning: false })).toBe(true)
    expect(shouldDelayPendingQueueReveal({ wasVisible: false, inputs: [steerInput], isRunning: true })).toBe(false)
    expect(shouldDelayPendingQueueReveal({ wasVisible: false, inputs: [queueInput], isRunning: true })).toBe(false)
    expect(shouldDelayPendingQueueReveal({ wasVisible: true, inputs: [steerInput], isRunning: false })).toBe(false)
  })

  test("applyEvent on SESSION_REWOUND preserves seeded sessionDir, forkedFrom, and selection on tail-loaded projections", () => {
    const seeded = seedProjectionFromSummary(
      undefined,
      {
        id: "fork-1",
        sessionDir: "/state/sessions/fork-1",
        title: "Forked session",
        titleSource: "auto",
        agent: { sessionId: "fork-1", title: "software-developer", model: { id: "test/model", temperature: null, reasoningEffort: "high" } },
        selection: {
          title: "software-developer",
          model: { id: "test/model", temperature: null, reasoningEffort: "high" },
          maxCheckpointWindowSize: null,
        },
        activeSelection: null,
        titleSettings: {},
        activity: "idle",
        createdAt: 100,
        lastSeq: 20,
        forkedFrom: { sessionId: "src-1", runId: "r2" },
      },
      { advanceLastSeq: true },
    )
    const rewound = applyEvent(seeded, {
      sessionId: "fork-1",
      seq: 21,
      timestamp: 200,
      event: { type: "SESSION_REWOUND", runId: "r2", firstRemovedSeq: 12, clearedInputIds: [] },
    })
    expect(rewound.sessionDir).toBe("/state/sessions/fork-1")
    expect(rewound.forkedFrom).toEqual({ sessionId: "src-1", runId: "r2" })
    expect(rewound.title).toBe("software-developer")
    expect(rewound.model).toBe("test/model")
    expect(rewound.reasoningEffort).toBe("high")
    expect(rewound.lastSeq).toBe(21)
  })

  test("buildChatProjection keeps user message text separate from attachment names", () => {
    const entryWithAttachment: SemanticPageEntry = {
      body: null,
      entry: {
        id: "e-user-att",
        contentId: "c-user-att",
        position: 1,
        turnId: "r1",
        kind: "user-message",
        authorship: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
        ownership: { kind: "local" },
        createdAt: 10,
        inputId: "i1",
        sender: humanSender,
        parts: [
          { kind: "text", text: "Read the attached file." },
          {
            kind: "attachment",
            attachmentId: "att-1",
            name: "attach-test.txt",
            content: {
              representationId: "sha-att",
              contentId: "sha-att",
              mediaType: "text/plain",
              digest: "sha-att",
              transformation: null,
            },
          },
        ],
      },
    }
    const chat = buildChatProjection([entryWithAttachment], emptyProjection("s1"))
    expect(chat.items).toHaveLength(1)
    const userItem = chat.items[0]!
    expect(userItem.kind).toBe("user")
    if (userItem.kind === "user") {
      expect(userItem.messages[0]?.text).toBe("Read the attached file.")
      expect(userItem.messages[0]?.attachmentNames).toEqual(["attach-test.txt"])
    }
  })

  test("pending rewind overlay keeps the rewound user message visible until the rerun arrives", () => {
    const user1 = {
      kind: "user" as const,
      id: "r1",
      seq: 1,
      timestamp: 10,
      runId: "r1",
      messages: [{ id: "u1", text: "First message", mode: "steer" as const, sender: humanSender, timestamp: 10 }],
    }
    const agent1 = {
      kind: "agent" as const,
      id: "r1:1",
      seq: 2,
      timestamp: 11,
      runId: "r1",
      parts: [{ type: "text" as const, id: "p1", modelCallId: "mc1", text: "Reply 1" }],
      status: "finished" as const,
      error: null,
    }
    const user2 = {
      kind: "user" as const,
      id: "r2",
      seq: 3,
      timestamp: 20,
      runId: "r2",
      messages: [
        {
          id: "u2",
          text: "Second message",
          mode: "steer" as const,
          sender: humanSender,
          timestamp: 20,
          attachmentNames: ["notes.txt"],
        },
      ],
    }
    const agent2 = {
      kind: "agent" as const,
      id: "r2:1",
      seq: 4,
      timestamp: 21,
      runId: "r2",
      parts: [{ type: "text" as const, id: "p2", modelCallId: "mc2", text: "Reply 2" }],
      status: "finished" as const,
      error: null,
    }
    const beforeRewind = { ...emptyProjection("s1"), lastSeq: 4, items: [user1, agent1, user2, agent2] }
    const overlay = createPendingRewindOverlay("s1", beforeRewind, user2)
    expect(overlay).not.toBeNull()
    expect(overlay!.keptUserCount).toBe(1)

    // Immediately on click (before SESSION_REWOUND arrives), optimistically truncates from targetRunId
    // onward and mounts the continuity placeholder so Revert feels instant.
    const pre = applyPendingRewindOverlay(beforeRewind, overlay)
    expect(pre.placeholderActive).toBe(true)
    expect(pre.completed).toBe(false)
    expect(pre.projection.items).toHaveLength(3)
    const preHeld = pre.projection.items[2]!
    expect(preHeld.kind).toBe("user")
    if (preHeld.kind === "user") {
      expect(preHeld.runId).toBeNull()
      expect(preHeld.messages[0]?.id).toBe("u2")
      expect(preHeld.messages[0]?.text).toBe("Second message")
    }

    // After SESSION_REWOUND drops turn 2, the placeholder keeps User 2 mounted with its stable message id.
    const afterPrune = { ...beforeRewind, lastSeq: 5, items: [user1, agent1] }
    const mid = applyPendingRewindOverlay(afterPrune, overlay)
    expect(mid.placeholderActive).toBe(true)
    expect(mid.completed).toBe(false)
    expect(mid.projection.items).toHaveLength(3)
    const held = mid.projection.items[2]!
    expect(held.kind).toBe("user")
    if (held.kind === "user") {
      expect(held.runId).toBeNull()
      expect(held.messages[0]?.id).toBe("u2")
      expect(held.messages[0]?.text).toBe("Second message")
    }

    // Once rerun INPUT_RECEIVED arrives, the overlay hands off cleanly and marks completed.
    const user2Rerun = {
      kind: "user" as const,
      id: "u3",
      seq: 6,
      timestamp: 30,
      runId: null,
      messages: [{ id: "u3", text: "Second message", mode: "steer" as const, sender: humanSender, timestamp: 30 }],
    }
    const afterRerun = { ...beforeRewind, lastSeq: 6, items: [user1, agent1, user2Rerun] }
    const done = applyPendingRewindOverlay(afterRerun, overlay)
    expect(done.placeholderActive).toBe(false)
    expect(done.completed).toBe(true)
    expect(done.projection.items).toEqual([user1, agent1, user2Rerun])

    // Editing turn 2 carries the edited text and attachments in the continuity placeholder.
    const editOverlay = createPendingRewindOverlay("s1", beforeRewind, user2, "Edited second")
    const editMid = applyPendingRewindOverlay(afterPrune, editOverlay)
    expect(editMid.placeholderActive).toBe(true)
    const editedHeld = editMid.projection.items[2]!
    expect(editedHeld.kind).toBe("user")
    if (editedHeld.kind === "user") {
      expect(editedHeld.messages[0]?.id).toBe("u2")
      expect(editedHeld.messages[0]?.text).toBe("Edited second")
      expect(editedHeld.messages[0]?.attachmentNames).toEqual(["notes.txt"])
    }

    // Rewinding turn 1 keeps a placeholder so ChatView never flashes an empty stage.
    const firstOverlay = createPendingRewindOverlay("s1", beforeRewind, user1)
    expect(firstOverlay!.keptUserCount).toBe(0)
    const firstMid = applyPendingRewindOverlay({ ...beforeRewind, lastSeq: 5, items: [] }, firstOverlay)
    expect(firstMid.placeholderActive).toBe(true)
    expect(firstMid.projection.items).toHaveLength(1)
  })
})

describe("splitMarkdownBlocks", () => {
  test("splits independent paragraphs while preserving code fences, loose lists, quotes, and reference definitions", () => {
    const doc = [
      "First paragraph.",
      "",
      "```ts",
      "const a = 1",
      "",
      "const b = 2",
      "```",
      "",
      "1. Item one",
      "",
      "2. Item two",
      "",
      "> Quote line 1",
      "",
      "> Quote line 2",
      "",
      "Final trailing paragraph",
    ].join("\n")

    const blocks = splitMarkdownBlocks(doc)
    expect(blocks).toEqual([
      "First paragraph.",
      "```ts\nconst a = 1\n\nconst b = 2\n```",
      "1. Item one\n\n2. Item two",
      "> Quote line 1\n\n> Quote line 2",
      "Final trailing paragraph",
    ])

    // Unclosed streaming code fence remains intact in the trailing block.
    const openFence = "Intro\n\n```python\ndef f():\n\n    return 1"
    expect(splitMarkdownBlocks(openFence)).toEqual(["Intro", "```python\ndef f():\n\n    return 1"])

    // Reference-style link definitions fall back to a single block so references resolve.
    const withRefs = "See [docs][ref].\n\n[ref]: https://example.com"
    expect(splitMarkdownBlocks(withRefs)).toEqual([withRefs])
  })
})
