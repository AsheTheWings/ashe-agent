import { describe, expect, test } from "bun:test"
import {
  archiveFilename,
  binaryFilename,
  BUN_TARGETS,
  crc32,
  createDeterministicZip,
  formatDisplayVersion,
  formatSha256Sums,
  isValidSemver,
  isValidVendorTelemetryEndpoint,
  parseBuildOptions,
  parseReleaseBundleOptions,
  RELEASE_TARGETS,
} from "../scripts/release-utils.ts"

describe("release build utilities", () => {
  test("declares all five cross-OS release targets with expected binary and archive names", () => {
    expect(RELEASE_TARGETS).toEqual(["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64"])
    for (const target of RELEASE_TARGETS) {
      expect(BUN_TARGETS[target]).toBe(`bun-${target}`)
    }
    expect(binaryFilename("ashe-agent", "linux-x64")).toBe("ashe-agent")
    expect(binaryFilename("aa", "darwin-arm64")).toBe("aa")
    expect(binaryFilename("ashe-agent", "windows-x64")).toBe("ashe-agent.exe")
    expect(binaryFilename("aa", "windows-x64")).toBe("aa.exe")
    expect(archiveFilename("linux-x64")).toBe("ashe-agent-linux-x64.tar.gz")
    expect(archiveFilename("darwin-arm64")).toBe("ashe-agent-darwin-arm64.tar.gz")
    expect(archiveFilename("windows-x64")).toBe("ashe-agent-windows-x64.zip")
  })

  test("validates SemVer 2.0.0 strictly without build metadata", () => {
    expect(isValidSemver("0.1.0")).toBe(true)
    expect(isValidSemver("1.2.3")).toBe(true)
    expect(isValidSemver("1.2.3-rc.1")).toBe(true)
    expect(isValidSemver("0.0.1-alpha.0")).toBe(true)
    expect(isValidSemver("v1.2.3")).toBe(false)
    expect(isValidSemver("01.2.3")).toBe(false)
    expect(isValidSemver("1.2")).toBe(false)
    expect(isValidSemver("1.2.3+abc123")).toBe(false)
    expect(isValidSemver("1.2.3-01")).toBe(false)
    expect(isValidSemver("")).toBe(false)
  })

  test("validates optional vendor telemetry endpoints", () => {
    expect(isValidVendorTelemetryEndpoint("https://telemetry.example.com/otlp")).toBe(true)
    expect(isValidVendorTelemetryEndpoint("http://127.0.0.1:4318")).toBe(true)
    expect(isValidVendorTelemetryEndpoint("ftp://telemetry.example.com")).toBe(false)
    expect(isValidVendorTelemetryEndpoint("https://user:pass@telemetry.example.com")).toBe(false)
    expect(isValidVendorTelemetryEndpoint("https://telemetry.example.com?key=secret")).toBe(false)
    expect(isValidVendorTelemetryEndpoint("not-a-url")).toBe(false)
  })

  test("parses build options and rejects invalid or duplicate flags", () => {
    expect(parseBuildOptions([])).toEqual({
      ok: true,
      value: { target: "linux-x64", version: null, vendorTelemetryEndpoint: null },
    })
    expect(
      parseBuildOptions([
        "--target",
        "bun-darwin-arm64",
        "--version=1.4.0-rc.2",
        "--vendor-telemetry-endpoint",
        "https://telemetry.example.com",
      ]),
    ).toEqual({
      ok: true,
      value: {
        target: "darwin-arm64",
        version: "1.4.0-rc.2",
        vendorTelemetryEndpoint: "https://telemetry.example.com",
      },
    })
    expect(parseBuildOptions(["--vendor-telemetry-endpoint=null"])).toEqual({
      ok: true,
      value: { target: "linux-x64", version: null, vendorTelemetryEndpoint: null },
    })
    expect(parseBuildOptions(["--target", "freebsd-x64"]).ok).toBe(false)
    expect(parseBuildOptions(["--version", "v1.0.0"]).ok).toBe(false)
    expect(parseBuildOptions(["--target", "linux-x64", "--target", "darwin-x64"]).ok).toBe(false)
    expect(parseBuildOptions(["--unknown"]).ok).toBe(false)
  })

  test("parses release-bundle options defaulting to all five targets", () => {
    expect(parseReleaseBundleOptions([])).toEqual({
      ok: true,
      value: {
        targets: [...RELEASE_TARGETS],
        version: null,
        vendorTelemetryEndpoint: null,
      },
    })
    expect(
      parseReleaseBundleOptions(["--target", "linux-x64", "--target", "windows-x64", "--version", "2.0.0"]),
    ).toEqual({
      ok: true,
      value: {
        targets: ["linux-x64", "windows-x64"],
        version: "2.0.0",
        vendorTelemetryEndpoint: null,
      },
    })
  })

  test("formats display version and sorted SHA256SUMS.txt", () => {
    const rev = "a".repeat(40)
    expect(formatDisplayVersion(null, rev)).toBe(rev)
    expect(formatDisplayVersion("1.2.3", rev)).toBe(`1.2.3+${rev}`)
    expect(
      formatSha256Sums([
        { file: "ashe-agent-windows-x64.zip", sha256: "B".repeat(64) },
        { file: "ashe-agent-darwin-arm64.tar.gz", sha256: "A".repeat(64) },
      ]),
    ).toBe(`${"a".repeat(64)}  ashe-agent-darwin-arm64.tar.gz\n${"b".repeat(64)}  ashe-agent-windows-x64.zip\n`)
  })

  test("computes standard CRC32 and produces byte-deterministic ZIP archives", () => {
    expect(crc32(Buffer.from("123456789", "utf8"))).toBe(0xcbf43926)
    const entries = [
      { name: "b.txt", data: Buffer.from("hello world ".repeat(50), "utf8"), mode: 0o644 },
      { name: "bin/ashe-agent.exe", data: Buffer.from("MZ-fake-binary", "utf8"), mode: 0o755 },
    ]
    const zipA = createDeterministicZip(entries, 1_765_000_000)
    const zipB = createDeterministicZip([...entries].reverse(), 1_765_000_000)
    expect(Buffer.compare(zipA, zipB)).toBe(0)
    // Local file header signature PK\x03\x04
    expect(zipA[0]).toBe(0x50)
    expect(zipA[1]).toBe(0x4b)
    expect(zipA[2]).toBe(0x03)
    expect(zipA[3]).toBe(0x04)
  })
})
