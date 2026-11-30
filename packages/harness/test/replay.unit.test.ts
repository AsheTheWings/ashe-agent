import { describe, expect, test } from "bun:test"
import type { SessionEvent, SessionEventBody } from "@ashe-agent/protocol"
import { compactReplayEvents } from "../src/sessions/replay.ts"

const ev = (seq: number, event: SessionEventBody): SessionEvent => ({
  sessionId: "s1",
  seq,
  timestamp: 1_000 + seq,
  event,
})

describe("compactReplayEvents", () => {
  test("returns empty array for empty input", () => {
    expect(compactReplayEvents([])).toEqual([])
  })

  test("coalesces consecutive and interleaved text, reasoning, and tool-args deltas in ascending seq order", () => {
    const raw: Array<SessionEvent> = [
      ev(1, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc1", ordinal: 1 }),
      ev(2, { type: "REASONING_MESSAGE_START", modelCallId: "mc1", messageId: "th1", role: "reasoning" }),
      ev(3, { type: "REASONING_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "th1", delta: "Think " }),
      ev(4, { type: "REASONING_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "th1", delta: "step 1" }),
      ev(5, { type: "TEXT_MESSAGE_START", modelCallId: "mc1", messageId: "m1", role: "assistant" }),
      ev(6, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "Hel" }),
      ev(7, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "lo " }),
      ev(8, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "world" }),
      ev(9, { type: "TOOL_CALL_START", modelCallId: "mc1", toolCallId: "tc1", toolCallName: "read" }),
      ev(10, { type: "TOOL_CALL_START", modelCallId: "mc1", toolCallId: "tc2", toolCallName: "ls" }),
      ev(11, { type: "TOOL_CALL_ARGS", modelCallId: "mc1", toolCallId: "tc1", delta: '{"p":' }),
      ev(12, { type: "TOOL_CALL_ARGS", modelCallId: "mc1", toolCallId: "tc2", delta: '{"d":' }),
      ev(13, { type: "TOOL_CALL_ARGS", modelCallId: "mc1", toolCallId: "tc1", delta: '"a.ts"}' }),
      ev(14, { type: "TOOL_CALL_ARGS", modelCallId: "mc1", toolCallId: "tc2", delta: '"."}' }),
      ev(15, { type: "MODEL_CALL_COMMITTED", runId: "r1", modelCallId: "mc1", inputBoundaryId: "b1" }),
    ]

    const compacted = compactReplayEvents(raw)
    expect(compacted.map((e) => e.seq)).toEqual([1, 2, 4, 5, 8, 9, 10, 13, 14, 15])
    expect(compacted.find((e) => e.event.type === "REASONING_MESSAGE_CONTENT")?.event).toMatchObject({
      delta: "Think step 1",
    })
    expect(compacted.find((e) => e.event.type === "TEXT_MESSAGE_CONTENT")?.event).toMatchObject({
      delta: "Hello world",
    })
    const toolArgs = compacted.filter((e) => e.event.type === "TOOL_CALL_ARGS")
    expect(toolArgs).toHaveLength(2)
    expect(toolArgs[0]!.event).toMatchObject({ toolCallId: "tc1", delta: '{"p":"a.ts"}' })
    expect(toolArgs[1]!.event).toMatchObject({ toolCallId: "tc2", delta: '{"d":"."}' })
  })

  test("drops wholly-discarded model calls while preserving final seq and cross-slice discards", () => {
    const whollyDiscarded: Array<SessionEvent> = [
      ev(1, { type: "MODEL_CALL_STARTED", runId: "r1", modelCallId: "mc-bad", ordinal: 1 }),
      ev(2, { type: "TEXT_MESSAGE_START", modelCallId: "mc-bad", messageId: "m1", role: "assistant" }),
      ev(3, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc-bad", messageId: "m1", delta: "nope" }),
      ev(4, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "mc-bad", reason: "failed" }),
      ev(5, { type: "RUN_ERROR", runId: "r1", message: "boom" }),
    ]
    expect(compactReplayEvents(whollyDiscarded).map((e) => [e.seq, e.event.type])).toEqual([[5, "RUN_ERROR"]])

    // When MODEL_CALL_DISCARDED is the very last event, preserve it so lastSeq stays exact.
    const trailingDiscard = whollyDiscarded.slice(0, 4)
    expect(compactReplayEvents(trailingDiscard).map((e) => [e.seq, e.event.type])).toEqual([
      [4, "MODEL_CALL_DISCARDED"],
    ])

    // When MODEL_CALL_STARTED occurred before the slice, keep MODEL_CALL_DISCARDED so clients drop prior chunks.
    const crossSlice: Array<SessionEvent> = [
      ev(10, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc-prior", messageId: "m1", delta: "more" }),
      ev(11, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "mc-prior", reason: "cancelled" }),
    ]
    expect(compactReplayEvents(crossSlice).map((e) => [e.seq, e.event.type])).toEqual([
      [10, "TEXT_MESSAGE_CONTENT"],
      [11, "MODEL_CALL_DISCARDED"],
    ])
  })

  test("keeps rewind boundaries intact without merging deltas across a rewind", () => {
    const raw: Array<SessionEvent> = [
      ev(1, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "before" }),
      ev(2, { type: "SESSION_REWOUND", runId: "r1", firstRemovedSeq: 1, clearedInputIds: [] }),
      ev(3, { type: "TEXT_MESSAGE_CONTENT", modelCallId: "mc1", messageId: "m1", delta: "after" }),
    ]
    const compacted = compactReplayEvents(raw)
    expect(compacted.map((e) => [e.seq, e.event.type])).toEqual([
      [1, "TEXT_MESSAGE_CONTENT"],
      [2, "SESSION_REWOUND"],
      [3, "TEXT_MESSAGE_CONTENT"],
    ])
  })
})
