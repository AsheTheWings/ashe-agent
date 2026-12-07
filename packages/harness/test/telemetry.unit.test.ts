import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { parseOtlpHeaders } from "@ashe-agent/platform/telemetry/headers"

describe("OTLP headers file", () => {
  test("parses name=value lines, percent-decoding values while skipping blanks and comments", () => {
    expect(
      parseOtlpHeaders("# keys\n\napi-key=a=b\nAuthorization=Basic%20dXNlcjpwYXNz%2B1%2F2%3D%3D\nX-Plain=Bearer x y\n"),
    ).toEqual(
      Result.succeed({
        "api-key": "a=b",
        Authorization: "Basic dXNlcjpwYXNz+1/2==",
        "X-Plain": "Bearer x y",
      }),
    )
  })

  test("rejects malformed lines, invalid percent-encoding, and control characters without leaking content", () => {
    const missingEquals = parseOtlpHeaders("api-key=ok\nsecret-without-equals\n")
    expect(missingEquals).toEqual(Result.fail("line 2 is not name=value"))
    expect(JSON.stringify(missingEquals)).not.toContain("secret-without-equals")

    const badPercent = parseOtlpHeaders("Authorization=Basic%ZZsecret-token\n")
    expect(badPercent).toEqual(Result.fail("line 1 has invalid percent-encoding"))
    expect(JSON.stringify(badPercent)).not.toContain("secret-token")

    const crlf = parseOtlpHeaders("Authorization=Basic%20tok%0D%0AX-Injected:1\n")
    expect(crlf).toEqual(Result.fail("line 1 has an invalid header value"))
    expect(JSON.stringify(crlf)).not.toContain("X-Injected")

    for (const [label, raw] of [
      ["vertical tab", "Authorization=Basic%20secret%0Btab\n"],
      ["DEL control", "Authorization=Basic%20secret%7Fdel\n"],
      ["non-Latin-1 Unicode", "Authorization=Basic%20secret%E2%80%94dash\n"],
    ] as const) {
      const invalid = parseOtlpHeaders(raw)
      expect(invalid, label).toEqual(Result.fail("line 1 has an invalid header value"))
      expect(JSON.stringify(invalid)).not.toContain("secret")
    }
  })
})
