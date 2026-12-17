import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDeterministicZip, formatSha256Sums } from "../scripts/release-utils.ts"

const root = join(import.meta.dir, "..")
const installSh = join(root, "install.sh")
const installPs1 = join(root, "install.ps1")

const currentPosixTarget = (): string => {
  const os = process.platform === "darwin" ? "darwin" : "linux"
  const arch = process.arch === "arm64" ? "arm64" : "x64"
  return `${os}-${arch}`
}

const makeSyntheticTarGz = (dir: string, versionText: string): Buffer => {
  const staging = join(dir, "staging")
  mkdirSync(join(staging, "bin"), { recursive: true })
  const harnessScript = `#!/bin/sh\necho "AsheAgent ${versionText}"\n`
  const cliScript = `#!/bin/sh\necho "aa ${versionText}"\n`
  writeFileSync(join(staging, "bin/ashe-agent"), harnessScript, { mode: 0o755 })
  writeFileSync(join(staging, "bin/aa"), cliScript, { mode: 0o755 })
  chmodSync(join(staging, "bin/ashe-agent"), 0o755)
  chmodSync(join(staging, "bin/aa"), 0o755)
  const out = join(dir, "archive.tar.gz")
  const packed = Bun.spawnSync(["tar", "-czf", out, "-C", staging, "bin"], { stdout: "pipe", stderr: "pipe" })
  if (packed.exitCode !== 0) throw new Error(`tar failed: ${packed.stderr.toString()}`)
  return readFileSync(out)
}

describe("cross-OS installers", () => {
  test("install.sh verifies SHA-256 before extracting and installs ashe-agent and aa", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "ashe-agent-installer-int-"))
    const target = currentPosixTarget()
    const archiveName = `ashe-agent-${target}.tar.gz`
    const validBytes = makeSyntheticTarGz(runDir, "1.2.3+deadbeef")
    const validSha = new Bun.CryptoHasher("sha256").update(validBytes).digest("hex")
    const tamperedBytes = Buffer.concat([validBytes, Buffer.from("tampered")])

    let mode: "valid" | "tampered" | "missing-sum" = "valid"
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === "/SHA256SUMS.txt") {
          const content =
            mode === "missing-sum"
              ? formatSha256Sums([{ file: "ashe-agent-windows-x64.zip", sha256: "0".repeat(64) }])
              : formatSha256Sums([{ file: archiveName, sha256: validSha }])
          return new Response(content, { headers: { "content-type": "text/plain" } })
        }
        if (path === `/${archiveName}`) {
          return new Response(mode === "tampered" ? tamperedBytes : validBytes, {
            headers: { "content-type": "application/gzip" },
          })
        }
        return new Response("not found", { status: 404 })
      },
    })

    const runInstaller = async (args: ReadonlyArray<string>) => {
      const proc = Bun.spawn(["sh", installSh, ...args], {
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: runDir, TMPDIR: runDir },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { exitCode, stdout, stderr }
    }

    try {
      const baseUrl = `http://127.0.0.1:${server.port}`

      // 1. Valid archive + matching SHA256SUMS.txt succeeds and installs executables.
      const okDir = join(runDir, "install-ok")
      const ok = await runInstaller(["--base-url", baseUrl, "--install-dir", okDir])
      expect({ code: ok.exitCode, stderr: ok.stderr }).toEqual({ code: 0, stderr: "" })
      expect(ok.stdout).toContain("ashe-agent up")
      const installedHarness = join(okDir, "ashe-agent")
      const installedCli = join(okDir, "aa")
      expect(existsSync(installedHarness)).toBe(true)
      expect(existsSync(installedCli)).toBe(true)
      expect(statSync(installedHarness).mode & 0o777).toBe(0o755)
      expect(Bun.spawnSync([installedHarness, "--version"]).stdout.toString().trim()).toBe("AsheAgent 1.2.3+deadbeef")
      expect(Bun.spawnSync([installedCli, "--version"]).stdout.toString().trim()).toBe("aa 1.2.3+deadbeef")

      // 2. Tampered archive fails closed before extracting anything.
      mode = "tampered"
      const badDir = join(runDir, "install-bad")
      const bad = await runInstaller(["--base-url", baseUrl, "--install-dir", badDir])
      expect(bad.exitCode).not.toBe(0)
      expect(bad.stderr).toContain("SHA-256 mismatch")
      expect(existsSync(join(badDir, "ashe-agent"))).toBe(false)

      // 3. Missing SHA256SUMS.txt entry fails closed.
      mode = "missing-sum"
      const missingDir = join(runDir, "install-missing")
      const missing = await runInstaller(["--base-url", baseUrl, "--install-dir", missingDir])
      expect(missing.exitCode).not.toBe(0)
      expect(missing.stderr).toContain("SHA256SUMS.txt")
      expect(existsSync(join(missingDir, "ashe-agent"))).toBe(false)
    } finally {
      server.stop(true)
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  test("deterministic Windows ZIP archive extracts cleanly and install.ps1 enforces SHA-256 before Expand-Archive", () => {
    const runDir = mkdtempSync(join(tmpdir(), "ashe-agent-zip-int-"))
    try {
      const zipBytes = createDeterministicZip(
        [
          { name: "bin/ashe-agent.exe", data: Buffer.from("synthetic-win-harness", "utf8"), mode: 0o755 },
          { name: "bin/aa.exe", data: Buffer.from("synthetic-win-cli", "utf8"), mode: 0o755 },
          { name: "LICENSE-shell", data: Buffer.from("Apache-2.0\n", "utf8"), mode: 0o644 },
        ],
        1_765_000_000,
      )
      const zipPath = join(runDir, "ashe-agent-windows-x64.zip")
      writeFileSync(zipPath, zipBytes)

      const extractDir = join(runDir, "extracted")
      mkdirSync(extractDir)
      const unzip = Bun.spawnSync(["unzip", "-q", zipPath, "-d", extractDir], { stdout: "pipe", stderr: "pipe" })
      expect({ code: unzip.exitCode, stderr: unzip.stderr.toString() }).toEqual({ code: 0, stderr: "" })
      expect(readFileSync(join(extractDir, "bin/ashe-agent.exe"), "utf8")).toBe("synthetic-win-harness")
      expect(readFileSync(join(extractDir, "bin/aa.exe"), "utf8")).toBe("synthetic-win-cli")
      expect(readFileSync(join(extractDir, "LICENSE-shell"), "utf8")).toBe("Apache-2.0\n")

      const ps1 = readFileSync(installPs1, "utf8")
      expect(ps1).toContain("https://github.com/AsheTheWings/ashe-agent")
      expect(ps1).toContain("ashe-agent-windows-x64.zip")
      expect(ps1).toContain("SHA256SUMS.txt")
      const hashPos = ps1.indexOf("Get-FileHash")
      const expandPos = ps1.indexOf("Expand-Archive")
      expect(hashPos).toBeGreaterThan(-1)
      expect(expandPos).toBeGreaterThan(hashPos)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})
