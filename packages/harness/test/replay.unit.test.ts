import { describe, expect, test } from "bun:test"
import type { ProvisionalSessionItem, SessionEvent, SessionEventBody } from "@ashe-agent/protocol"
import { compactReplayEvents } from "../src/sessions/replay.ts"

const ev = (seq: number, event: SessionEventBody): SessionEvent => ({
  sessionId: "s1",
  seq,
  timestamp: 1_000 + seq,
  event,
})

const auth = { sessionId: "s1", title: "untitled", model: { id: "m", temperature: null, reasoningEffort: null } } as const
const own = { kind: "local" } as const

const started = (seq: number, item: ProvisionalSessionItem): SessionEvent =>
  ev(seq, { type: "ITEM_STARTED", item })

const reasoningStart = (seq: number, modelCallId: string, id: string) =>
  started(seq, {
    id,
    contentId: null,
    position: null,
    turnId: "r1",
    authorship: auth,
    ownership: own,
    createdAt: 1_000 + seq,
    kind: "reasoning",
    modelCallId,
    text: "",
  })

const assistantStart = (seq: number, modelCallId: string, id: string) =>
  started(seq, {
    id,
    contentId: null,
    position: null,
    turnId: "r1",
    authorship: auth,
    ownership: own,
    createdAt: 1_000 + seq,
    kind: "assistant",
    modelCallId,
    parts: [],
  })

const toolStart = (seq: number, modelCallId: string, id: string, name: string) =>
  started(seq, {
    id,
    contentId: null,
    position: null,
    turnId: "r1",
    authorship: auth,
    ownership: own,
    createdAt: 1_000 + seq,
    kind: "tool",
    tool: {
      id,
      modelCallId,
      providerCallId: id,
      parentInvocationId: null,
      name,
      arguments: { id: `arg-${id}`, kind: "structured", value: "" },
      startedAt: null,
      settledAt: null,
      outcome: null,
      result: null,
      captures: [],
    },
  })

describe("compactReplayEvents", () => {
  test("returns empty array for empty input", () => {
    expect(compactReplayEvents([])).toEqual([])
  })

  test("coalesces consecutive and interleaved text, reasoning, and tool-args deltas in ascending seq order", () => {
    const raw: Array<SessionEvent> = [
      ev(1, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc1", ordinal: 1 }),
      reasoningStart(2, "mc1", "th1"),
      ev(3, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "th1", field: "reasoning", delta: "Think " }),
      ev(4, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "th1", field: "reasoning", delta: "step 1" }),
      assistantStart(5, "mc1", "m1"),
      ev(6, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "m1", field: "text", delta: "Hel" }),
      ev(7, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "m1", field: "text", delta: "lo " }),
      ev(8, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "m1", field: "text", delta: "world" }),
      toolStart(9, "mc1", "tc1", "read"),
      toolStart(10, "mc1", "tc2", "ls"),
      ev(11, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "tc1", field: "tool_args", delta: '{"p":' }),
      ev(12, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "tc2", field: "tool_args", delta: '{"d":' }),
      ev(13, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "tc1", field: "tool_args", delta: '"a.ts"}' }),
      ev(14, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "tc2", field: "tool_args", delta: '"."}' }),
      ev(15, { type: "MODEL_CALL_COMMITTED", runId: "r1", modelCallId: "mc1", snapshotId: "b1" }),
    ]

    const compacted = compactReplayEvents(raw)
    expect(compacted.map((e) => e.seq)).toEqual([1, 2, 4, 5, 8, 9, 10, 13, 14, 15])
    expect(compacted.find((e) => e.event.type === "ITEM_DELTA" && e.event.field === "reasoning")?.event).toMatchObject({
      delta: "Think step 1",
    })
    expect(compacted.find((e) => e.event.type === "ITEM_DELTA" && e.event.field === "text")?.event).toMatchObject({
      delta: "Hello world",
    })
    const toolArgs = compacted.filter((e) => e.event.type === "ITEM_DELTA" && e.event.field === "tool_args")
    expect(toolArgs).toHaveLength(2)
    expect(toolArgs[0]!.event).toMatchObject({ itemId: "tc1", delta: '{"p":"a.ts"}' })
    expect(toolArgs[1]!.event).toMatchObject({ itemId: "tc2", delta: '{"d":"."}' })
  })

  test("drops wholly-discarded model calls while preserving final seq and cross-slice discards", () => {
    const whollyDiscarded: Array<SessionEvent> = [
      ev(1, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc-bad", ordinal: 1 }),
      assistantStart(2, "mc-bad", "m1"),
      ev(3, { type: "ITEM_DELTA", modelCallId: "mc-bad", itemId: "m1", field: "text", delta: "nope" }),
      ev(4, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "mc-bad", reason: "failed" }),
      ev(5, { type: "TURN_ERROR", runId: "r1", message: "boom" }),
    ]
    expect(compactReplayEvents(whollyDiscarded).map((e) => [e.seq, e.event.type])).toEqual([[5, "TURN_ERROR"]])

    // When MODEL_CALL_DISCARDED is the very last event, preserve it so lastSeq stays exact.
    const trailingDiscard = whollyDiscarded.slice(0, 4)
    expect(compactReplayEvents(trailingDiscard).map((e) => [e.seq, e.event.type])).toEqual([
      [4, "MODEL_CALL_DISCARDED"],
    ])

    // When MODEL_CALL_STARTED occurred before the slice, keep MODEL_CALL_DISCARDED so clients drop prior chunks.
    const crossSlice: Array<SessionEvent> = [
      ev(10, { type: "ITEM_DELTA", modelCallId: "mc-prior", itemId: "m1", field: "text", delta: "more" }),
      ev(11, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "mc-prior", reason: "cancelled" }),
    ]
    expect(compactReplayEvents(crossSlice).map((e) => [e.seq, e.event.type])).toEqual([
      [10, "ITEM_DELTA"],
      [11, "MODEL_CALL_DISCARDED"],
    ])
  })

  test("keeps rewind boundaries intact without merging deltas across a rewind", () => {
    const raw: Array<SessionEvent> = [
      ev(1, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "m1", field: "text", delta: "before" }),
      ev(2, { type: "SESSION_REWOUND", runId: "r1", firstRemovedSeq: 1, clearedInputIds: [] }),
      ev(3, { type: "ITEM_DELTA", modelCallId: "mc1", itemId: "m1", field: "text", delta: "after" }),
    ]
    const compacted = compactReplayEvents(raw)
    expect(compacted.map((e) => [e.seq, e.event.type])).toEqual([
      [1, "ITEM_DELTA"],
      [2, "SESSION_REWOUND"],
      [3, "ITEM_DELTA"],
    ])
  })
})
