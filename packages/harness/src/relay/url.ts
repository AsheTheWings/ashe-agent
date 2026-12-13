import { Result } from "effect"
import type { Profile } from "@ashe-agent/platform/inputs"

const IPV4_LOOPBACK = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/

/** Whether a parsed URL's hostname points strictly to the local loopback interface. */
export const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase()
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    IPV4_LOOPBACK.test(normalized)
  )
}

/**
 * Validates a relay WebSocket endpoint URL (`wss://` everywhere; `ws://` only
 * for loopback hosts in the `development` profile). Never embeds credentials
 * or fragments.
 */
export const validateRelayWebSocketUrl = (raw: string, profile?: Profile): Result.Result<URL, string> => {
  if (!URL.canParse(raw)) return Result.fail("must be a valid ws:// or wss:// URL")
  const url = new URL(raw)
  if (url.protocol !== "ws:" && url.protocol !== "wss:") return Result.fail("must use ws:// or wss://")
  if (url.username || url.password || raw.includes("#")) return Result.fail("must have no credentials or fragment")
  if (url.protocol === "ws:") {
    if (profile !== "development") {
      return Result.fail(
        profile === "production"
          ? "must use wss:// in the production profile"
          : "must use wss:// outside the development profile",
      )
    }
    if (!isLoopbackHostname(url.hostname)) return Result.fail("must use wss:// for non-loopback hosts")
  }
  return Result.succeed(url)
}

/**
 * Validates the base HTTP(S) URL passed to `ashe-agent relay pair` (`https://`
 * everywhere; `http://` only for loopback hosts in the `development` profile).
 */
export const validateRelayPairBaseUrl = (raw: string, profile?: Profile): Result.Result<URL, string> => {
  if (!URL.canParse(raw)) return Result.fail("must be a valid http:// or https:// URL")
  const url = new URL(raw)
  if (url.protocol !== "http:" && url.protocol !== "https:") return Result.fail("must use http:// or https://")
  if (url.username || url.password || raw.includes("#") || url.search) {
    return Result.fail("must have no credentials, query, or fragment")
  }
  if (url.protocol === "http:") {
    if (profile !== "development") {
      return Result.fail(
        profile === "production"
          ? "must use https:// in the production profile"
          : "must use https:// outside the development profile",
      )
    }
    if (!isLoopbackHostname(url.hostname)) return Result.fail("must use https:// for non-loopback hosts")
  }
  return Result.succeed(url)
}

/**
 * Computes a bounded exponential backoff delay with equal jitter in `[1, maxMs]`.
 * Attempt 0 starts from `baseMs` (default 500 ms) and doubles until capped at `maxMs`.
 */
export const computeReconnectDelayMs = (
  attempt: number,
  maxMs: number,
  random: () => number = Math.random,
  baseMs = 500,
): number => {
  if (!Number.isFinite(maxMs) || maxMs < 1) throw new RangeError("maxMs must be >= 1")
  const safeAttempt = Math.max(0, Math.min(Math.floor(attempt), 30))
  const ceiling = Math.min(maxMs, baseMs * 2 ** safeAttempt)
  const unit = Math.max(0, Math.min(1, random()))
  return Math.max(1, Math.min(maxMs, Math.round(ceiling * (0.5 + 0.5 * unit))))
}
