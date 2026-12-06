import { describe, expect, test } from "bun:test"
import { validateArtifactNetworkAllowlist, validateArtifactNetworkOrigin } from "../src/artifacts/network.ts"
import { ArtifactRateLimiter } from "../src/artifacts/rate-limit.ts"

describe("artifact networkAllowlist origin validation and rate limiter", () => {
  test("accepts canonical public HTTPS origins and deduplicates them", () => {
    expect(validateArtifactNetworkOrigin("https://api.open-meteo.com")).toEqual({
      ok: true,
      origin: "https://api.open-meteo.com",
    })
    expect(validateArtifactNetworkOrigin("https://api.example.com:8443")).toEqual({
      ok: true,
      origin: "https://api.example.com:8443",
    })
    expect(validateArtifactNetworkOrigin("https://8.8.8.8")).toEqual({
      ok: true,
      origin: "https://8.8.8.8",
    })
    expect(validateArtifactNetworkOrigin("https://[2606:4700:4700::1111]")).toEqual({
      ok: true,
      origin: "https://[2606:4700:4700::1111]",
    })
    expect(
      validateArtifactNetworkAllowlist([
        "https://api.open-meteo.com",
        "https://api.open-meteo.com",
        "https://geocoding-api.open-meteo.com",
      ]),
    ).toEqual({
      ok: true,
      origins: ["https://api.open-meteo.com", "https://geocoding-api.open-meteo.com"],
    })
  })

  test("refuses non-HTTPS, non-canonical, credential-bearing, localhost, private, link-local, unspecified, and IPv4-mapped IPv6 origins", () => {
    const disallowed = [
      "",
      " https://api.open-meteo.com ",
      "http://api.open-meteo.com",
      "ftp://api.open-meteo.com",
      "https://user:pass@api.open-meteo.com",
      "https://api.open-meteo.com/",
      "https://api.open-meteo.com/v1/forecast",
      "https://api.open-meteo.com?x=1",
      "https://api.open-meteo.com#frag",
      "https://api.open-meteo.com:443",
      "https://localhost",
      "https://localhost:8443",
      "https://sub.localhost",
      "https://localhost.",
      "https://localhost..",
      "https://sub.localhost..",
      "https://example.com.",
      "https://a..example.com",
      "https://0.0.0.0",
      "https://127.0.0.1",
      "https://127.1.2.3",
      "https://10.0.0.1",
      "https://172.16.0.1",
      "https://172.31.255.254",
      "https://192.168.1.10",
      "https://169.254.169.254",
      "https://100.64.0.1",
      "https://[::]",
      "https://[::1]",
      "https://[fc00::1]",
      "https://[fd12:3456::1]",
      "https://[fe80::1]",
      "https://[::ffff:127.0.0.1]",
      "https://[::ffff:7f00:1]",
      "https://[::ffff:10.0.0.1]",
      "https://[::ffff:8.8.8.8]",
      "https://224.0.0.1",
      "https://255.255.255.255",
      "https://[ff02::1]",
      "https://[64:ff9b::1.2.3.4]",
      "https://[64:ff9b::102:304]",
    ]
    for (const candidate of disallowed) {
      expect(validateArtifactNetworkOrigin(candidate).ok).toBe(false)
    }
  })

  test("enforces minimum interval and sliding window burst limits deterministically", () => {
    let now = 1_000
    const limiter = new ArtifactRateLimiter({
      minIntervalMs: 500,
      windowMs: 5_000,
      maxInWindow: 3,
      now: () => now,
    })
    expect(limiter.check("k")).toEqual({ allowed: true })
    now += 200
    const tooSoon = limiter.check("k")
    expect(tooSoon.allowed).toBe(false)
    if (!tooSoon.allowed) expect(tooSoon.retryAfterMs).toBe(300)

    now += 400 // 1600
    expect(limiter.check("k")).toEqual({ allowed: true })
    now += 600 // 2200
    expect(limiter.check("k")).toEqual({ allowed: true })
    now += 600 // 2800 - 4th call within 5000ms window
    const burst = limiter.check("k")
    expect(burst.allowed).toBe(false)

    now = 6_001 // first timestamp 1000 expired
    expect(limiter.check("k")).toEqual({ allowed: true })
  })
})
