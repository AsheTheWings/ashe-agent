import { describe, expect, test } from "bun:test"
import type { SessionObservation } from "@ashe-agent/protocol"
import { formatObservation } from "../src/format.ts"

const baseObservation = (overrides: Partial<SessionObservation["providerUsage"]> = {}): SessionObservation => ({
  sessionId: "s-1",
  revision: "rev-1",
  cursor: 4,
  selection: { title: "untitled", model: { id: "test/alpha", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
  activeSelection: null,
  titleSettings: {},
  pending: [],
  execution: {
    activeTurnId: null,
    activity: "idle",
    canRetry: false,
    retryReason: null,
    canRewind: true,
    canFork: true,
    activeWorkflow: "none",
    restorePending: false,
  },
  userTurnIds: ["r1"],
  checkpointWindow: {
    position: 1,
    checkpointWindowSize: 1200,
    maxCheckpointWindowSize: 200000,
    reserve: 40000,
    latestSnapshotId: null,
  },
  providerUsage: {
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cachedTokens: null,
    cacheMeasuredInputTokens: null,
    modelCalls: 0,
    rewindCount: 0,
    ...overrides,
  },
  attention: [],
  pendingActions: [],
})

describe("formatObservation", () => {
  test("formats unreported provider usage without cache percentage or rewinds", () => {
    const out = formatObservation(baseObservation())
    expect(out).toContain("usage:    in=0  cached=0  out=0  reasoning=0  calls=0")
    expect(out).not.toContain("rewinds=")
  })

  test("formats lifetime provider usage with cache hit percentage, call count, and rewind count", () => {
    const withoutRewinds = formatObservation(
      baseObservation({
        inputTokens: 1200,
        cachedTokens: 500,
        outputTokens: 300,
        reasoningTokens: 45,
        cacheMeasuredInputTokens: 1000,
        modelCalls: 3,
        rewindCount: 0,
      }),
    )
    expect(withoutRewinds).toContain("usage:    in=1200  cached=500 (50%)  out=300  reasoning=45  calls=3")
    expect(withoutRewinds).not.toContain("rewinds=")

    const withRewinds = formatObservation(
      baseObservation({
        inputTokens: 1200,
        cachedTokens: 500,
        outputTokens: 300,
        reasoningTokens: 45,
        cacheMeasuredInputTokens: 1000,
        modelCalls: 3,
        rewindCount: 2,
      }),
    )
    expect(withRewinds).toContain("usage:    in=1200  cached=500 (50%)  out=300  reasoning=45  calls=3  rewinds=2")
  })
})
