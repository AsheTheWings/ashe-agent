import { describe, expect, test } from "bun:test"
import {
  computeRetryDelayMs,
  createRetryBudget,
  INITIAL_RETRY_DELAY_MS,
  MAX_RETRY_DELAY_MS,
} from "../src/retry.ts"

describe("computeRetryDelayMs", () => {
  test("doubles delay from 2s up to 30s cap at midpoint jitter", () => {
    const mid = () => 0.5
    expect(computeRetryDelayMs(1, 120_000, mid)).toBe(INITIAL_RETRY_DELAY_MS)
    expect(computeRetryDelayMs(2, 120_000, mid)).toBe(4_000)
    expect(computeRetryDelayMs(3, 120_000, mid)).toBe(8_000)
    expect(computeRetryDelayMs(4, 120_000, mid)).toBe(16_000)
    expect(computeRetryDelayMs(5, 120_000, mid)).toBe(MAX_RETRY_DELAY_MS)
    expect(computeRetryDelayMs(8, 120_000, mid)).toBe(MAX_RETRY_DELAY_MS)
  })

  test("applies bounded ±20% jitter without exceeding MAX_RETRY_DELAY_MS", () => {
    expect(computeRetryDelayMs(1, 120_000, () => 0)).toBe(1_600)
    expect(computeRetryDelayMs(1, 120_000, () => 1)).toBe(2_400)
    expect(computeRetryDelayMs(5, 120_000, () => 0)).toBe(24_000)
    expect(computeRetryDelayMs(5, 120_000, () => 1)).toBe(MAX_RETRY_DELAY_MS)
  })

  test("refuses to retry when remaining deadline cannot fit the backoff delay", () => {
    expect(computeRetryDelayMs(1, 0, () => 0.5)).toBeNull()
    expect(computeRetryDelayMs(1, 2_000, () => 0.5)).toBeNull()
    expect(computeRetryDelayMs(1, 2_001, () => 0.5)).toBe(2_000)
    expect(computeRetryDelayMs(0, 60_000, () => 0.5)).toBeNull()
  })
})

describe("createRetryBudget", () => {
  test("never plans retries when maxConsecutiveRetries is 0", () => {
    const budget = createRetryBudget(0)
    expect(budget.planDelayMs(60_000, () => 0.5)).toBeNull()
    expect(budget.total()).toBe(0)
  })

  test("resets consecutive backoff after progress while enforcing a bounded total cap", () => {
    const budget = createRetryBudget(2, 3)
    const mid = () => 0.5

    // Two consecutive failures exhaust the consecutive cap (2s, then 4s).
    expect(budget.planDelayMs(120_000, mid)).toBe(2_000)
    budget.recordRetry()
    expect(budget.planDelayMs(120_000, mid)).toBe(4_000)
    budget.recordRetry()
    expect(budget.planDelayMs(120_000, mid)).toBeNull()
    expect(budget.total()).toBe(2)

    // Forward progress resets consecutive count and backoff back to 2s.
    budget.noteProgress()
    expect(budget.planDelayMs(120_000, mid)).toBe(2_000)
    budget.recordRetry()
    budget.noteProgress()
    expect(budget.planDelayMs(120_000, mid)).toBe(2_000)
    budget.recordRetry()
    budget.noteProgress()
    expect(budget.planDelayMs(120_000, mid)).toBe(2_000)
    budget.recordRetry()
    budget.noteProgress()
    expect(budget.planDelayMs(120_000, mid)).toBe(2_000)
    budget.recordRetry()

    // Total cap (2 * 3 = 6) stops further retries even after progress.
    budget.noteProgress()
    expect(budget.total()).toBe(6)
    expect(budget.planDelayMs(120_000, mid)).toBeNull()
  })

  test("planning a delay without recording a retry leaves counters untouched", () => {
    const budget = createRetryBudget(1)
    expect(budget.planDelayMs(60_000, () => 0.5)).toBe(2_000)
    expect(budget.total()).toBe(0)
    expect(budget.planDelayMs(60_000, () => 0.5)).toBe(2_000)
  })
})
