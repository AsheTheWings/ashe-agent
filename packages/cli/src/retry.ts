/** Initial delay before the first automatic retry after a failed turn. */
export const INITIAL_RETRY_DELAY_MS = 2_000

/** Upper bound on exponential backoff between consecutive automatic retries. */
export const MAX_RETRY_DELAY_MS = 30_000

/** Caps total retries across a single wait call relative to consecutive retries. */
export const TOTAL_RETRY_MULTIPLIER = 4

/**
 * Computes a bounded exponential backoff delay with ±20% jitter for a 1-based
 * consecutive retry attempt, or `null` when the remaining deadline cannot fit
 * the delay.
 */
export const computeRetryDelayMs = (
  consecutiveAttempt: number,
  remainingMs: number,
  random: () => number = Math.random,
): number | null => {
  if (consecutiveAttempt < 1 || remainingMs <= 0) return null
  const base = Math.min(MAX_RETRY_DELAY_MS, INITIAL_RETRY_DELAY_MS * 2 ** (consecutiveAttempt - 1))
  const unit = Math.min(1, Math.max(0, random()))
  const jittered = Math.round(base * (0.8 + 0.4 * unit))
  const delay = Math.min(MAX_RETRY_DELAY_MS, Math.max(1, jittered))
  if (delay >= remainingMs) return null
  return delay
}

export interface RetryBudget {
  /** Resets consecutive-failure backoff after forward progress (a committed model call). */
  noteProgress(): void
  /** Returns the delay in ms for the next retry without consuming it, or `null` if exhausted or out of time. */
  planDelayMs(remainingMs: number, random?: () => number): number | null
  /** Records that a retry attempt is being dispatched. */
  recordRetry(): void
  /** Total retries dispatched across this wait call. */
  total(): number
}

/**
 * Tracks consecutive-failure exponential backoff and a bounded total retry cap
 * for one `waitToIdle` invocation.
 */
export const createRetryBudget = (
  maxConsecutiveRetries: number,
  totalMultiplier: number = TOTAL_RETRY_MULTIPLIER,
): RetryBudget => {
  const maxConsecutive = Math.max(0, maxConsecutiveRetries)
  const maxTotal = maxConsecutive * Math.max(1, totalMultiplier)
  let consecutive = 0
  let total = 0

  return {
    noteProgress() {
      consecutive = 0
    },
    planDelayMs(remainingMs, random = Math.random) {
      if (maxConsecutive === 0 || consecutive >= maxConsecutive || total >= maxTotal) return null
      return computeRetryDelayMs(consecutive + 1, remainingMs, random)
    },
    recordRetry() {
      consecutive += 1
      total += 1
    },
    total() {
      return total
    },
  }
}
