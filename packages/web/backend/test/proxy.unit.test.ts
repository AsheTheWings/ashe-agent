import { describe, expect, test } from "bun:test"
import {
  MAX_WS_CLOSE_REASON_BYTES,
  clampWsCloseReason,
  filterRequestHeaders,
  filterResponseHeaders,
  harnessHttpTargetUrl,
  isHarnessHttpProxyPath,
  proxyOriginAllowed,
  sanitizeWsCloseCode,
} from "../src/proxy.ts"

describe("BFF proxy route and origin helpers", () => {
  test("matches only Harness HTTP proxy prefixes and excludes native web and WS routes", () => {
    for (const path of [
      "/v1/auth/methods",
      "/v1/auth/identity",
      "/v1/auth/password/exchange",
      "/v1/auth/github/start",
      "/v1/auth/github/callback",
      "/v1/content/sess-1/c-1",
      "/v1/uploads/u-1",
    ]) {
      expect(isHarnessHttpProxyPath(path)).toBe(true)
    }
    for (const path of [
      "/",
      "/sessions/abc",
      "/v1/ws",
      "/v1/web-state",
      "/v1/web/health",
      "/v1/web/identity",
      "/v1/web/diagnostics",
      "/v1/web/artifact-sandbox",
      "/v1/web/artifacts",
      "/v1/artifacts/art-1/revisions/1/bundle.js",
      "/v1/owner/identity",
      "/v1/auth",
      "/v1/content",
    ]) {
      expect(isHarnessHttpProxyPath(path)).toBe(false)
    }
  })

  test("allows absent Origin for non-browser clients and checks listed browser origins", () => {
    const allowed = ["https://app.example", "http://127.0.0.1:7430"]
    expect(proxyOriginAllowed(null, allowed)).toBe(true)
    expect(proxyOriginAllowed("https://app.example", allowed)).toBe(true)
    expect(proxyOriginAllowed("http://127.0.0.1:7430", allowed)).toBe(true)
    expect(proxyOriginAllowed("https://evil.example", allowed)).toBe(false)
    expect(proxyOriginAllowed("null", allowed)).toBe(false)
  })

  test("builds upstream HTTP URLs from ws/wss harness URLs preserving path and query", () => {
    expect(
      harnessHttpTargetUrl("ws://127.0.0.1:7420/v1/ws", "https://edge.example/v1/auth/github/callback?code=123&state=abc").href,
    ).toBe("http://127.0.0.1:7420/v1/auth/github/callback?code=123&state=abc")
    expect(
      harnessHttpTargetUrl("wss://internal.example:8443/v1/ws", "https://edge.example/v1/content/s1/c1?download=1").href,
    ).toBe("https://internal.example:8443/v1/content/s1/c1?download=1")
  })
})

describe("BFF proxy header sanitization", () => {
  test("forwards only allowlisted request headers", () => {
    const incoming = new Headers({
      Authorization: "Bearer tok-1",
      Origin: "https://app.example",
      Accept: "application/json",
      "Content-Type": "application/json",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "Content-Type",
      Cookie: "session=secret",
      "X-Forwarded-For": "203.0.113.10",
      Host: "app.example",
    })
    const out = filterRequestHeaders(incoming)
    expect(out.get("authorization")).toBe("Bearer tok-1")
    expect(out.get("origin")).toBe("https://app.example")
    expect(out.get("accept")).toBe("application/json")
    expect(out.get("content-type")).toBe("application/json")
    expect(out.get("access-control-request-method")).toBe("POST")
    expect(out.get("access-control-request-headers")).toBe("Content-Type")
    expect(out.get("cookie")).toBeNull()
    expect(out.get("x-forwarded-for")).toBeNull()
    expect(out.get("host")).toBeNull()
  })

  test("strips RFC 9110 hop-by-hop headers and Connection-nominated headers from responses", () => {
    const upstream = new Headers({
      "Content-Type": "application/json",
      Location: "https://github.com/login/oauth/authorize?client_id=abc",
      "Cache-Control": "no-store",
      Connection: "keep-alive, x-custom-hop",
      "Keep-Alive": "timeout=5",
      "Transfer-Encoding": "chunked",
      "X-Custom-Hop": "drop-me",
      "Access-Control-Allow-Origin": "https://app.example",
    })
    const out = filterResponseHeaders(upstream)
    expect(out.get("content-type")).toBe("application/json")
    expect(out.get("location")).toBe("https://github.com/login/oauth/authorize?client_id=abc")
    expect(out.get("cache-control")).toBe("no-store")
    expect(out.get("access-control-allow-origin")).toBe("https://app.example")
    expect(out.get("connection")).toBeNull()
    expect(out.get("keep-alive")).toBeNull()
    expect(out.get("transfer-encoding")).toBeNull()
    expect(out.get("x-custom-hop")).toBeNull()
  })
})

describe("RFC 6455 close code and reason sanitization", () => {
  test("preserves sendable close codes and maps non-sendable reserved or invalid codes to 1011", () => {
    for (const valid of [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 3000, 4001, 4999]) {
      expect(sanitizeWsCloseCode(valid)).toBe(valid)
    }
    for (const invalid of [undefined, Number.NaN, 0, 999, 1004, 1005, 1006, 1015, 1016, 2000, 2999, 5000, 1000.5]) {
      expect(sanitizeWsCloseCode(invalid)).toBe(1011)
    }
  })

  test("clamps close reasons to at most 123 UTF-8 bytes without splitting multi-byte code points", () => {
    expect(clampWsCloseReason(undefined)).toBe("")
    expect(clampWsCloseReason("")).toBe("")
    expect(clampWsCloseReason("normal shutdown")).toBe("normal shutdown")

    const longAscii = "a".repeat(200)
    const clampedAscii = clampWsCloseReason(longAscii)
    expect(Buffer.byteLength(clampedAscii, "utf8")).toBe(MAX_WS_CLOSE_REASON_BYTES)

    // 4-byte UTF-8 characters: 30 * 4 = 120 bytes fits, 31 * 4 = 124 > 123 does not.
    const emojis = "🚀".repeat(40)
    const clampedEmoji = clampWsCloseReason(emojis)
    expect(Buffer.byteLength(clampedEmoji, "utf8")).toBe(120)
    expect(clampedEmoji).toBe("🚀".repeat(30))
  })
})
