/** Fixed-window + burst sliding-window rate limiter for untrusted artifact calls. */
export class ArtifactRateLimiter {
  private readonly timestamps = new Map<string, Array<number>>()

  constructor(
    private readonly options: {
      readonly minIntervalMs: number
      readonly windowMs: number
      readonly maxInWindow: number
      readonly now?: () => number
    },
  ) {}

  /** Attempts to consume one slot for `key`; returns retry delay in ms when rate-limited, or allowed. */
  check(
    key: string,
    at: number = (this.options.now ?? Date.now)(),
  ): { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number } {
    const cutoff = at - this.options.windowMs
    const recent = (this.timestamps.get(key) ?? []).filter((ts) => ts > cutoff)
    const last = recent.at(-1)
    if (last !== undefined && at - last < this.options.minIntervalMs) {
      this.timestamps.set(key, recent)
      return { allowed: false, retryAfterMs: this.options.minIntervalMs - (at - last) }
    }
    if (recent.length >= this.options.maxInWindow) {
      const oldest = recent[0]!
      this.timestamps.set(key, recent)
      return { allowed: false, retryAfterMs: Math.max(1, oldest + this.options.windowMs - at) }
    }
    recent.push(at)
    this.timestamps.set(key, recent)
    return { allowed: true }
  }

  deleteMatching(predicate: (key: string) => boolean) {
    for (const key of this.timestamps.keys()) {
      if (predicate(key)) this.timestamps.delete(key)
    }
  }
}
