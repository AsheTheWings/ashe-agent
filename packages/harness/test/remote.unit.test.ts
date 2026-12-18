import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { computeRemoteHttpChunkBytes, REMOTE_HTTP_MAX_CHUNK_BYTES, REMOTE_MIN_MAX_FRAME_BYTES } from "@ashe-agent/protocol"
import { parseConnectArgs } from "../src/cli-commands.ts"
import { deriveConnectionName } from "../src/remote/pair.ts"
import {
  computeReconnectDelayMs,
  isLoopbackHostname,
  validateRemotePairBaseUrl,
  validateRemoteWebSocketUrl,
} from "../src/remote/url.ts"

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

describe("validateRemoteWebSocketUrl", () => {
  test("accepts wss:// in development and production", () => {
    expect(Result.isSuccess(validateRemoteWebSocketUrl("wss://remote.example.com/v1/remote/connect", "development"))).toBe(true)
    expect(Result.isSuccess(validateRemoteWebSocketUrl("wss://remote.example.com/v1/remote/connect", "production"))).toBe(true)
  })

  test("accepts loopback ws:// only in development", () => {
    for (const url of [
      "ws://127.0.0.1:8080/v1/remote/connect",
      "ws://localhost:8080/v1/remote/connect",
      "ws://[::1]:8080/v1/remote/connect",
    ]) {
      expect(Result.isSuccess(validateRemoteWebSocketUrl(url, "development"))).toBe(true)
      expect(Result.isFailure(validateRemoteWebSocketUrl(url, "production"))).toBe(true)
    }
  })

  test("rejects non-loopback ws://, non-WS schemes, credentials, and fragments", () => {
    expect(Result.isFailure(validateRemoteWebSocketUrl("ws://remote.example.com/v1/remote/connect", "development"))).toBe(true)
    expect(Result.isFailure(validateRemoteWebSocketUrl("ws://10.0.0.2:8080/v1/remote/connect", "development"))).toBe(true)
    expect(Result.isFailure(validateRemoteWebSocketUrl("https://remote.example.com/v1/remote/connect", "production"))).toBe(true)
    expect(Result.isFailure(validateRemoteWebSocketUrl("wss://user:pass@remote.example.com/v1/remote/connect", "production"))).toBe(true)
    expect(Result.isFailure(validateRemoteWebSocketUrl("wss://remote.example.com/v1/remote/connect#frag", "production"))).toBe(true)
    expect(Result.isFailure(validateRemoteWebSocketUrl("not-a-url", "development"))).toBe(true)
  })
})

describe("validateRemotePairBaseUrl", () => {
  test("accepts https:// in development and production", () => {
    expect(Result.isSuccess(validateRemotePairBaseUrl("https://remote.example.com", "development"))).toBe(true)
    expect(Result.isSuccess(validateRemotePairBaseUrl("https://remote.example.com", "production"))).toBe(true)
  })

  test("accepts loopback http:// only in development", () => {
    for (const url of ["http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080"]) {
      expect(Result.isSuccess(validateRemotePairBaseUrl(url, "development"))).toBe(true)
      expect(Result.isFailure(validateRemotePairBaseUrl(url, "production"))).toBe(true)
    }
  })

  test("rejects non-loopback http://, ws://, credentials, query, and fragments", () => {
    expect(Result.isFailure(validateRemotePairBaseUrl("http://remote.example.com", "development"))).toBe(true)
    expect(Result.isFailure(validateRemotePairBaseUrl("wss://remote.example.com", "production"))).toBe(true)
    expect(Result.isFailure(validateRemotePairBaseUrl("https://user:pass@remote.example.com", "production"))).toBe(true)
    expect(Result.isFailure(validateRemotePairBaseUrl("https://remote.example.com?a=1", "production"))).toBe(true)
    expect(Result.isFailure(validateRemotePairBaseUrl("https://remote.example.com#x", "production"))).toBe(true)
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
    expect(computeRemoteHttpChunkBytes(REMOTE_MIN_MAX_FRAME_BYTES)).toBe(46_080)
    expect(computeRemoteHttpChunkBytes(2 * 1024 * 1024)).toBe(REMOTE_HTTP_MAX_CHUNK_BYTES)
    expect(() => computeRemoteHttpChunkBytes(REMOTE_MIN_MAX_FRAME_BYTES - 1)).toThrow(RangeError)
  })
})

describe("parseConnectArgs and deriveConnectionName", () => {
  test("parses positional URL and optional flags in any order", () => {
    const minimal = parseConnectArgs(["https://remote.example.com"])
    expect(Result.isSuccess(minimal) && minimal.success).toEqual({
      url: "https://remote.example.com",
    })
    const full = parseConnectArgs([
      "--name",
      "studio",
      "--pair-token-file",
      "/run/pair",
      "https://remote.example.com",
    ])
    expect(Result.isSuccess(full) && full.success).toEqual({
      url: "https://remote.example.com",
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
