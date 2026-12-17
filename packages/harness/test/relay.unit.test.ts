import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { computeRelayHttpChunkBytes, RELAY_HTTP_MAX_CHUNK_BYTES, RELAY_MIN_MAX_FRAME_BYTES } from "@ashe-agent/protocol"
import { parseConnectArgs } from "../src/cli-commands.ts"
import { deriveConnectionName } from "../src/relay/pair.ts"
import {
  computeReconnectDelayMs,
  isLoopbackHostname,
  validateRelayPairBaseUrl,
  validateRelayWebSocketUrl,
} from "../src/relay/url.ts"

describe("isLoopbackHostname", () => {
  test("recognizes IPv4 loopback, IPv6 loopback, and localhost", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true)
    expect(isLoopbackHostname("127.0.0.2")).toBe(true)
    expect(isLoopbackHostname("localhost")).toBe(true)
    expect(isLoopbackHostname("LOCALHOST")).toBe(true)
    expect(isLoopbackHostname("::1")).toBe(true)
    expect(isLoopbackHostname("[::1]")).toBe(true)
  })

  test("rejects non-loopback addresses and hostnames", () => {
    expect(isLoopbackHostname("0.0.0.0")).toBe(false)
    expect(isLoopbackHostname("192.0.2.1")).toBe(false)
    expect(isLoopbackHostname("example.com")).toBe(false)
    expect(isLoopbackHostname("127.0.0.256")).toBe(false)
  })
})

describe("validateRelayWebSocketUrl", () => {
  test("accepts wss:// in development and production", () => {
    expect(Result.isSuccess(validateRelayWebSocketUrl("wss://relay.example.com/v1/relay/connect", "development"))).toBe(true)
    expect(Result.isSuccess(validateRelayWebSocketUrl("wss://relay.example.com/v1/relay/connect", "production"))).toBe(true)
  })

  test("accepts loopback ws:// only in development", () => {
    for (const url of [
      "ws://127.0.0.1:8080/v1/relay/connect",
      "ws://localhost:8080/v1/relay/connect",
      "ws://[::1]:8080/v1/relay/connect",
    ]) {
      expect(Result.isSuccess(validateRelayWebSocketUrl(url, "development"))).toBe(true)
      expect(Result.isFailure(validateRelayWebSocketUrl(url, "production"))).toBe(true)
    }
  })

  test("rejects non-loopback ws://, non-WS schemes, credentials, and fragments", () => {
    expect(Result.isFailure(validateRelayWebSocketUrl("ws://relay.example.com/v1/relay/connect", "development"))).toBe(true)
    expect(Result.isFailure(validateRelayWebSocketUrl("ws://10.0.0.2:8080/v1/relay/connect", "development"))).toBe(true)
    expect(Result.isFailure(validateRelayWebSocketUrl("https://relay.example.com/v1/relay/connect", "production"))).toBe(true)
    expect(Result.isFailure(validateRelayWebSocketUrl("wss://user:pass@relay.example.com/v1/relay/connect", "production"))).toBe(true)
    expect(Result.isFailure(validateRelayWebSocketUrl("wss://relay.example.com/v1/relay/connect#frag", "production"))).toBe(true)
    expect(Result.isFailure(validateRelayWebSocketUrl("not-a-url", "development"))).toBe(true)
  })
})

describe("validateRelayPairBaseUrl", () => {
  test("accepts https:// in development and production", () => {
    expect(Result.isSuccess(validateRelayPairBaseUrl("https://relay.example.com", "development"))).toBe(true)
    expect(Result.isSuccess(validateRelayPairBaseUrl("https://relay.example.com", "production"))).toBe(true)
  })

  test("accepts loopback http:// only in development", () => {
    for (const url of ["http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080"]) {
      expect(Result.isSuccess(validateRelayPairBaseUrl(url, "development"))).toBe(true)
      expect(Result.isFailure(validateRelayPairBaseUrl(url, "production"))).toBe(true)
    }
  })

  test("rejects non-loopback http://, ws://, credentials, query, and fragments", () => {
    expect(Result.isFailure(validateRelayPairBaseUrl("http://relay.example.com", "development"))).toBe(true)
    expect(Result.isFailure(validateRelayPairBaseUrl("wss://relay.example.com", "production"))).toBe(true)
    expect(Result.isFailure(validateRelayPairBaseUrl("https://user:pass@relay.example.com", "production"))).toBe(true)
    expect(Result.isFailure(validateRelayPairBaseUrl("https://relay.example.com?a=1", "production"))).toBe(true)
    expect(Result.isFailure(validateRelayPairBaseUrl("https://relay.example.com#x", "production"))).toBe(true)
  })
})

describe("computeReconnectDelayMs", () => {
  test("grows exponentially with jitter and caps at maxMs", () => {
    expect(computeReconnectDelayMs(0, 30_000, () => 0, 500)).toBe(250)
    expect(computeReconnectDelayMs(0, 30_000, () => 1, 500)).toBe(500)
    expect(computeReconnectDelayMs(1, 30_000, () => 1, 500)).toBe(1_000)
    expect(computeReconnectDelayMs(2, 30_000, () => 0.5, 500)).toBe(1_500)
    expect(computeReconnectDelayMs(10, 30_000, () => 1, 500)).toBe(30_000)
    expect(computeReconnectDelayMs(10, 30_000, () => 0, 500)).toBe(15_000)
    expect(computeReconnectDelayMs(0, 100, () => 1, 500)).toBe(100)
  })

  test("rejects non-positive maxMs", () => {
    expect(() => computeReconnectDelayMs(0, 0)).toThrow(RangeError)
    expect(() => computeReconnectDelayMs(0, -10)).toThrow(RangeError)
  })
})

describe("maxFrameBytes floor and chunk derivation", () => {
  test("derives raw HTTP chunk ceiling from negotiated effectiveMaxFrameBytes", () => {
    expect(computeRelayHttpChunkBytes(RELAY_MIN_MAX_FRAME_BYTES)).toBe(46_080)
    expect(computeRelayHttpChunkBytes(2 * 1024 * 1024)).toBe(RELAY_HTTP_MAX_CHUNK_BYTES)
    expect(() => computeRelayHttpChunkBytes(RELAY_MIN_MAX_FRAME_BYTES - 1)).toThrow(RangeError)
  })
})

describe("parseConnectArgs and deriveConnectionName", () => {
  test("parses positional URL and optional flags in any order", () => {
    const minimal = parseConnectArgs(["https://relay.example.com"])
    expect(Result.isSuccess(minimal) && minimal.success).toEqual({
      url: "https://relay.example.com",
    })
    const full = parseConnectArgs([
      "--name",
      "studio",
      "--pair-token-file",
      "/run/pair",
      "https://relay.example.com",
    ])
    expect(Result.isSuccess(full) && full.success).toEqual({
      url: "https://relay.example.com",
      name: "studio",
      pairTokenFile: "/run/pair",
    })
    expect(deriveConnectionName("https://RunAnAgent.com:443/app")).toBe("runanagent.com")
    expect(deriveConnectionName("http://127.0.0.1:8080")).toBe("127.0.0.1")
  })

  test("rejects missing, duplicate, invalid, or unknown arguments", () => {
    expect(Result.isFailure(parseConnectArgs([]))).toBe(true)
    expect(Result.isFailure(parseConnectArgs(["https://a.example", "--name"])).valueOf()).toBe(true)
    expect(Result.isFailure(parseConnectArgs(["https://a.example", "--name", "bad/name"]))).toBe(true)
    expect(
      Result.isFailure(parseConnectArgs(["https://a.example", "--name", "one", "--name", "two"])),
    ).toBe(true)
    expect(Result.isFailure(parseConnectArgs(["https://a.example", "--extra"]))).toBe(true)
  })
})
