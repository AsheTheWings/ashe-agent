import { describe, expect, test } from "bun:test"
import {
  validateArtifactNetworkAllowlist,
  validateArtifactNetworkOrigin,
} from "@ashe-agent/web-shared/artifact-network"
import { parseArtifactCommandResult, parseSessionWindowTarget } from "@ashe-agent/web-shared/artifacts"
import { truncateUtf8 } from "../src/observer.ts"

describe("artifact network origin allowlist validation", () => {
  test("accepts canonical public https origins and rejects non-canonical, non-https, credentials, paths, or trailing dots", () => {
    expect(validateArtifactNetworkOrigin("https://api.open-meteo.com")).toEqual({
      ok: true,
      origin: "https://api.open-meteo.com",
    })
    expect(validateArtifactNetworkOrigin("https://api.example.com:8443")).toEqual({
      ok: true,
      origin: "https://api.example.com:8443",
    })

    for (const bad of [
      "",
      "https://API.Open-Meteo.com",
      "http://api.open-meteo.com",
      "https://api.open-meteo.com/v1",
      "https://api.open-meteo.com?a=1",
      "https://api.open-meteo.com#frag",
      "https://user:pass@api.open-meteo.com",
      "https://api.open-meteo.com.",
      "not-a-url",
    ]) {
      expect(validateArtifactNetworkOrigin(bad).ok).toBe(false)
    }
  })

  test("rejects localhost, loopback, link-local, RFC1918, CGNAT, unspecified, and IPv6 local literals", () => {
    for (const privateOrigin of [
      "https://localhost",
      "https://sub.localhost",
      "https://127.0.0.1",
      "https://10.0.0.1",
      "https://172.16.0.5",
      "https://192.168.1.1",
      "https://169.254.169.254",
      "https://100.64.0.1",
      "https://0.0.0.0",
      "https://[::1]",
      "https://[fc00::1]",
      "https://[fe80::1]",
      "https://[::ffff:127.0.0.1]",
    ]) {
      expect(validateArtifactNetworkOrigin(privateOrigin).ok).toBe(false)
    }
  })

  test("deduplicates valid origins and reports invalid entries", () => {
    const deduped = validateArtifactNetworkAllowlist([
      "https://api.example.com",
      "https://api.example.com",
      "https://data.example.org",
    ])
    expect(deduped).toEqual({
      ok: true,
      origins: ["https://api.example.com", "https://data.example.org"],
    })

    const bad = validateArtifactNetworkAllowlist(["https://api.example.com", "https://127.0.0.1"])
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.invalidOrigin).toBe("https://127.0.0.1")
  })
})

describe("shared web artifact target and command result parsers", () => {
  test("parseSessionWindowTarget validates app, document, and builtin targets strictly", () => {
    expect(parseSessionWindowTarget({ kind: "app", artifactId: "art-1" })).toEqual({
      kind: "app",
      artifactId: "art-1",
    })
    expect(
      parseSessionWindowTarget({
        kind: "document",
        contentId: "c1",
        referenceId: "r1",
        title: "Report.pdf",
        mediaType: "application/pdf",
      }),
    ).toEqual({
      kind: "document",
      contentId: "c1",
      referenceId: "r1",
      title: "Report.pdf",
      mediaType: "application/pdf",
    })
    expect(
      parseSessionWindowTarget({
        kind: "builtin",
        app: "viewer",
        ref: "item-42",
        title: "Built-in Panel",
        focus: { section: "overview" },
      }),
    ).toEqual({
      kind: "builtin",
      app: "viewer",
      ref: "item-42",
      title: "Built-in Panel",
      focus: { section: "overview" },
    })

    for (const invalid of [
      null,
      {},
      { kind: "app", artifactId: "" },
      { kind: "app", artifactId: "art-1", extra: true },
      { kind: "document", contentId: "c1", referenceId: "", title: "x", mediaType: "application/pdf" },
      { kind: "builtin", app: "viewer", ref: "item-1", title: "x", focus: "bad" },
      { kind: "builtin", app: "", ref: "item-1", title: "x" },
      { kind: "unknown" },
    ]) {
      expect(parseSessionWindowTarget(invalid)).toBeNull()
    }
  })

  test("parseArtifactCommandResult validates success and structured failure shapes", () => {
    expect(parseArtifactCommandResult({ ok: true, value: { moved: "e4" } })).toEqual({
      ok: true,
      value: { moved: "e4" },
    })
    expect(parseArtifactCommandResult({ ok: true })).toEqual({ ok: true, value: null })
    expect(parseArtifactCommandResult({ ok: false, code: "not_mounted", message: "no open host" })).toEqual({
      ok: false,
      code: "not_mounted",
      message: "no open host",
    })
    expect(parseArtifactCommandResult({ ok: false, code: "other", message: "nope" })).toBeNull()
    expect(parseArtifactCommandResult({ ok: false, code: "timeout" })).toBeNull()
  })
})

describe("truncateUtf8", () => {
  test("never exceeds maxBytes or emits replacement characters when cutting multi-byte UTF-8 boundaries", () => {
    const suffix = "\n… [truncated]"
    const suffixBytes = Buffer.byteLength(suffix, "utf8")
    // 2-byte ('é'), 3-byte ('中'), and 4-byte ('😀') sequences positioned across every byte offset around the cut
    for (const sample of ["a".repeat(20) + "é".repeat(20), "a".repeat(20) + "中".repeat(20), "a".repeat(20) + "😀".repeat(20)]) {
      for (let maxBytes = suffixBytes + 18; maxBytes <= suffixBytes + 32; maxBytes++) {
        const truncated = truncateUtf8(sample, maxBytes)
        expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(maxBytes)
        expect(truncated).not.toContain("\uFFFD")
        expect(truncated.endsWith(suffix)).toBe(true)
      }
    }
    // Exact 1 MiB limit with 2-byte characters spanning the boundary
    const oneMiB = 1024 * 1024
    const big = "é".repeat(600_000)
    const clamped = truncateUtf8(big, oneMiB)
    expect(Buffer.byteLength(clamped, "utf8")).toBeLessThanOrEqual(oneMiB)
    expect(clamped).not.toContain("\uFFFD")
  })
})
