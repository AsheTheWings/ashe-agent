import { describe, expect, test } from "bun:test"
import {
  binaryFilename,
  buildPlatformPackageJson,
  buildWrapperPackageJson,
  BUN_TARGETS,
  formatDisplayVersion,
  formatSha256Sums,
  isValidSemver,
  isValidVendorTelemetryEndpoint,
  NPM_WRAPPER_PACKAGE,
  npmPlatformPackageName,
  npmTarballFilename,
  parseBuildOptions,
  parseReleaseBundleOptions,
  RELEASE_TARGETS,
  renderWrapperShim,
} from "../scripts/release-utils.ts"

describe("release build utilities", () => {
  test("declares all five cross-OS release targets with expected binary and npm tarball names", () => {
    expect(RELEASE_TARGETS).toEqual(["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64"])
    for (const target of RELEASE_TARGETS) {
      expect(BUN_TARGETS[target]).toBe(`bun-${target}`)
    }
    expect(binaryFilename("linux-x64")).toBe("ashe-agent")
    expect(binaryFilename("darwin-arm64")).toBe("ashe-agent")
    expect(binaryFilename("windows-x64")).toBe("ashe-agent.exe")
    expect(npmPlatformPackageName("linux-x64")).toBe("ashe-agent-linux-x64")
    expect(npmTarballFilename(NPM_WRAPPER_PACKAGE, "1.2.3")).toBe("ashe-agent-1.2.3.tgz")
    expect(npmTarballFilename(npmPlatformPackageName("windows-x64"), "1.2.3-rc.1")).toBe("ashe-agent-windows-x64-1.2.3-rc.1.tgz")
  })

  test("builds zero-script platform and wrapper package.json manifests with pinned optionalDependencies", () => {
    const linuxPkg = buildPlatformPackageJson("linux-x64", "1.2.3", ["NOTICE-content"])
    expect(linuxPkg).toMatchObject({
      name: "ashe-agent-linux-x64",
      version: "1.2.3",
      os: ["linux"],
      cpu: ["x64"],
      libc: ["glibc"],
      files: ["bin", "NOTICE-content"],
    })
    expect(linuxPkg).not.toHaveProperty("scripts")

    const macPkg = buildPlatformPackageJson("darwin-arm64", "1.2.3", ["NOTICE-content"])
    expect(macPkg).toMatchObject({ os: ["darwin"], cpu: ["arm64"] })
    expect(macPkg).not.toHaveProperty("libc")
    expect(macPkg).not.toHaveProperty("scripts")

    const winPkg = buildPlatformPackageJson("windows-x64", "1.2.3", [])
    expect(winPkg).toMatchObject({ os: ["win32"], cpu: ["x64"] })
    expect(winPkg).not.toHaveProperty("libc")

    const wrapper = buildWrapperPackageJson("1.2.3")
    expect(wrapper).toMatchObject({
      name: "ashe-agent",
      version: "1.2.3",
      bin: { "ashe-agent": "bin/ashe-agent.js", aa: "bin/aa.js" },
      engines: { node: ">=18" },
      optionalDependencies: {
        "ashe-agent-linux-x64": "1.2.3",
        "ashe-agent-linux-arm64": "1.2.3",
        "ashe-agent-darwin-arm64": "1.2.3",
        "ashe-agent-darwin-x64": "1.2.3",
        "ashe-agent-windows-x64": "1.2.3",
      },
    })
    expect(wrapper).not.toHaveProperty("scripts")
  })

  test("renders zero-postinstall Node shims guarding process.execve with SIGXFSZ and spawn fallback", () => {
    const harnessShim = renderWrapperShim("harness")
    expect(harnessShim).toStartWith("#!/usr/bin/env node\n")
    expect(harnessShim).toContain('process.platform !== "win32" && typeof process.execve === "function"')
    expect(harnessShim).toContain('process.on("SIGXFSZ", () => {})')
    expect(harnessShim).toContain("const args = process.argv.slice(2)")

    const cliShim = renderWrapperShim("cli")
    expect(cliShim).toStartWith("#!/usr/bin/env node\n")
    expect(cliShim).toContain('const args = ["__cli", ...process.argv.slice(2)]')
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

  test("parses release-bundle options requiring --version and defaulting to all five targets", () => {
    expect(parseReleaseBundleOptions([]).ok).toBe(false)
    expect(parseReleaseBundleOptions(["--version", "0.0.1-test.1"])).toEqual({
      ok: true,
      value: {
        targets: [...RELEASE_TARGETS],
        version: "0.0.1-test.1",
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
        { file: "ashe-agent-windows-x64-1.2.3.tgz", sha256: "B".repeat(64) },
        { file: "ashe-agent-1.2.3.tgz", sha256: "A".repeat(64) },
      ]),
    ).toBe(`${"a".repeat(64)}  ashe-agent-1.2.3.tgz\n${"b".repeat(64)}  ashe-agent-windows-x64-1.2.3.tgz\n`)
  })
})
