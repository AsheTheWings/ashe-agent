export const RELEASE_TARGETS = [
  "linux-x64",
  "linux-arm64",
  "darwin-arm64",
  "darwin-x64",
  "windows-x64",
] as const

export type ReleaseTarget = (typeof RELEASE_TARGETS)[number]

export const BUN_TARGETS: Readonly<Record<ReleaseTarget, string>> = {
  "linux-x64": "bun-linux-x64",
  "linux-arm64": "bun-linux-arm64",
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64",
  "windows-x64": "bun-windows-x64",
}

export const NPM_WRAPPER_PACKAGE = "ashe-agent"
export const NPM_REPOSITORY_URL = "git+https://github.com/AsheTheWings/ashe-agent.git"

export const NPM_PLATFORM_META: Readonly<
  Record<
    ReleaseTarget,
    {
      readonly os: ReadonlyArray<string>
      readonly cpu: ReadonlyArray<string>
      readonly libc?: ReadonlyArray<string>
    }
  >
> = {
  "linux-x64": { os: ["linux"], cpu: ["x64"], libc: ["glibc"] },
  "linux-arm64": { os: ["linux"], cpu: ["arm64"], libc: ["glibc"] },
  "darwin-arm64": { os: ["darwin"], cpu: ["arm64"] },
  "darwin-x64": { os: ["darwin"], cpu: ["x64"] },
  "windows-x64": { os: ["win32"], cpu: ["x64"] },
}

/** Strict SemVer 2.0.0 without build metadata (build metadata carries `+<revision>`). */
export const SEMVER_2_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/

export const isReleaseTarget = (value: string): value is ReleaseTarget =>
  (RELEASE_TARGETS as ReadonlyArray<string>).includes(value)

export const isValidSemver = (value: string): boolean => SEMVER_2_PATTERN.test(value)

export const isValidVendorTelemetryEndpoint = (value: string): boolean => {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    if (parsed.hostname.length === 0) return false
    if (parsed.username !== "" || parsed.password !== "") return false
    if (parsed.search !== "" || parsed.hash !== "") return false
    return true
  } catch {
    return false
  }
}

export const binaryFilename = (target: ReleaseTarget): string =>
  target === "windows-x64" ? "ashe-agent.exe" : "ashe-agent"

export const npmPlatformPackageName = (target: ReleaseTarget): string => `${NPM_WRAPPER_PACKAGE}-${target}`

export const npmTarballFilename = (pkgName: string, version: string): string => `${pkgName}-${version}.tgz`

export const formatDisplayVersion = (version: string | null, revision: string): string =>
  version === null ? revision : `${version}+${revision}`

export const buildPlatformPackageJson = (
  target: ReleaseTarget,
  version: string,
  noticeFiles: ReadonlyArray<string>,
): Record<string, unknown> => {
  const meta = NPM_PLATFORM_META[target]
  return {
    name: npmPlatformPackageName(target),
    version,
    description: `AsheAgent native binary for ${target}`,
    license: "MIT",
    repository: { type: "git", url: NPM_REPOSITORY_URL },
    os: [...meta.os],
    cpu: [...meta.cpu],
    ...(meta.libc === undefined ? {} : { libc: [...meta.libc] }),
    preferUnplugged: true,
    files: ["bin", ...noticeFiles],
  }
}

export const buildWrapperPackageJson = (version: string): Record<string, unknown> => ({
  name: NPM_WRAPPER_PACKAGE,
  version,
  description: "Personal AI coding harness and aa CLI",
  license: "MIT",
  type: "module",
  repository: { type: "git", url: NPM_REPOSITORY_URL },
  bin: {
    "ashe-agent": "bin/ashe-agent.js",
    aa: "bin/aa.js",
  },
  engines: {
    node: ">=18",
  },
  files: ["bin", "README.md"],
  optionalDependencies: Object.fromEntries(
    RELEASE_TARGETS.map((target) => [npmPlatformPackageName(target), version]),
  ),
})

/**
 * Generates a zero-postinstall Node `>=18` shim for `ashe-agent` or `aa`.
 * Resolves the optional platform binary via `createRequire`, uses
 * `process.execve` on POSIX when available (after installing a `SIGXFSZ`
 * handler), and falls back to `spawn` with signal/exit forwarding on older
 * Node runtimes and Windows.
 */
export const renderWrapperShim = (mode: "harness" | "cli"): string => {
  const argsExpr = mode === "cli" ? `["__cli", ...process.argv.slice(2)]` : `process.argv.slice(2)`
  return `#!/usr/bin/env node
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const PLATFORM_PACKAGES = {
  "linux:x64": { pkg: "ashe-agent-linux-x64", bin: "bin/ashe-agent" },
  "linux:arm64": { pkg: "ashe-agent-linux-arm64", bin: "bin/ashe-agent" },
  "darwin:arm64": { pkg: "ashe-agent-darwin-arm64", bin: "bin/ashe-agent" },
  "darwin:x64": { pkg: "ashe-agent-darwin-x64", bin: "bin/ashe-agent" },
  "win32:x64": { pkg: "ashe-agent-windows-x64", bin: "bin/ashe-agent.exe" },
}

const key = \`\${process.platform}:\${process.arch}\`
const target = PLATFORM_PACKAGES[key]
if (!target) {
  process.stderr.write(\`ashe-agent: unsupported platform \${process.platform}/\${process.arch}\\n\`)
  process.exit(1)
}

const require = createRequire(import.meta.url)
let binaryPath
try {
  const pkgJsonPath = require.resolve(\`\${target.pkg}/package.json\`)
  binaryPath = join(dirname(pkgJsonPath), target.bin)
} catch {
  process.stderr.write(
    \`ashe-agent: platform package \${target.pkg} is not installed (ensure optionalDependencies are enabled; Linux requires glibc).\\n\`,
  )
  process.exit(1)
}

const args = ${argsExpr}

if (process.platform !== "win32" && typeof process.execve === "function") {
  process.on("SIGXFSZ", () => {})
  try {
    process.execve(binaryPath, [binaryPath, ...args], process.env)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(\`ashe-agent: failed to exec \${binaryPath}: \${message}\\n\`)
    process.exit(1)
  }
}

const child = spawn(binaryPath, args, { stdio: "inherit" })
const forward = (signal) => {
  if (child.pid !== undefined) {
    try {
      process.kill(child.pid, signal)
    } catch {}
  }
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => forward(signal))
}
child.on("error", (error) => {
  process.stderr.write(\`ashe-agent: failed to launch \${binaryPath}: \${error.message}\\n\`)
  process.exit(1)
})
const SIGNAL_CODES = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 }
child.on("exit", (code, signal) => {
  if (signal) {
    const num = SIGNAL_CODES[signal]
    process.exit(num !== undefined ? 128 + num : 1)
  }
  process.exit(code ?? 1)
})
`
}

export interface BuildOptions {
  readonly target: ReleaseTarget
  readonly version: string | null
  readonly vendorTelemetryEndpoint: string | null
}

export interface ReleaseBundleOptions {
  readonly targets: ReadonlyArray<ReleaseTarget>
  readonly version: string
  readonly vendorTelemetryEndpoint: string | null
}

type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

const takeFlagValue = (
  argv: ReadonlyArray<string>,
  index: number,
  _flag: string,
): { readonly value: string; readonly nextIndex: number } | null => {
  const arg = argv[index]!
  const eq = arg.indexOf("=")
  if (eq !== -1) {
    const val = arg.slice(eq + 1)
    return val.length > 0 ? { value: val, nextIndex: index } : null
  }
  const next = argv[index + 1]
  if (next === undefined || next.startsWith("--")) return null
  return { value: next, nextIndex: index + 1 }
}

/** Parses `--target`, `--version`, and `--vendor-telemetry-endpoint` for single-target build/bundle tasks. */
export const parseBuildOptions = (argv: ReadonlyArray<string>): ParseResult<BuildOptions> => {
  let target: ReleaseTarget = "linux-x64"
  let targetSeen = false
  let version: string | null = null
  let versionSeen = false
  let vendorTelemetryEndpoint: string | null = null
  let endpointSeen = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--") continue
    if (arg === "--target" || arg.startsWith("--target=")) {
      if (targetSeen) return { ok: false, error: "--target may be passed only once" }
      const taken = takeFlagValue(argv, i, "--target")
      if (taken === null) return { ok: false, error: "--target requires a value" }
      const normalized = taken.value.startsWith("bun-") ? taken.value.slice(4) : taken.value
      if (!isReleaseTarget(normalized)) {
        return {
          ok: false,
          error: `unsupported target ${JSON.stringify(taken.value)}; expected one of ${RELEASE_TARGETS.join(", ")}`,
        }
      }
      target = normalized
      targetSeen = true
      i = taken.nextIndex
    } else if (arg === "--version" || arg.startsWith("--version=")) {
      if (versionSeen) return { ok: false, error: "--version may be passed only once" }
      const taken = takeFlagValue(argv, i, "--version")
      if (taken === null) return { ok: false, error: "--version requires a SemVer 2.0.0 value" }
      if (!isValidSemver(taken.value)) {
        return { ok: false, error: `invalid --version ${JSON.stringify(taken.value)}; expected SemVer 2.0.0 without build metadata` }
      }
      version = taken.value
      versionSeen = true
      i = taken.nextIndex
    } else if (arg === "--vendor-telemetry-endpoint" || arg.startsWith("--vendor-telemetry-endpoint=")) {
      if (endpointSeen) return { ok: false, error: "--vendor-telemetry-endpoint may be passed only once" }
      const taken = takeFlagValue(argv, i, "--vendor-telemetry-endpoint")
      if (taken === null) return { ok: false, error: "--vendor-telemetry-endpoint requires a URL or null" }
      if (taken.value === "null") {
        vendorTelemetryEndpoint = null
      } else if (!isValidVendorTelemetryEndpoint(taken.value)) {
        return {
          ok: false,
          error: `invalid --vendor-telemetry-endpoint ${JSON.stringify(taken.value)}; expected an http(s) URL without credentials, query, or fragment`,
        }
      } else {
        vendorTelemetryEndpoint = taken.value
      }
      endpointSeen = true
      i = taken.nextIndex
    } else {
      return { ok: false, error: `unexpected argument ${JSON.stringify(arg)}` }
    }
  }

  return { ok: true, value: { target, version, vendorTelemetryEndpoint } }
}

/** Parses required `--version`, optional repeatable `--target`, and `--vendor-telemetry-endpoint` for `release-bundle`. */
export const parseReleaseBundleOptions = (argv: ReadonlyArray<string>): ParseResult<ReleaseBundleOptions> => {
  const targets: Array<ReleaseTarget> = []
  let version: string | null = null
  let versionSeen = false
  let vendorTelemetryEndpoint: string | null = null
  let endpointSeen = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--") continue
    if (arg === "--target" || arg.startsWith("--target=")) {
      const taken = takeFlagValue(argv, i, "--target")
      if (taken === null) return { ok: false, error: "--target requires a value" }
      const normalized = taken.value.startsWith("bun-") ? taken.value.slice(4) : taken.value
      if (!isReleaseTarget(normalized)) {
        return {
          ok: false,
          error: `unsupported target ${JSON.stringify(taken.value)}; expected one of ${RELEASE_TARGETS.join(", ")}`,
        }
      }
      if (!targets.includes(normalized)) targets.push(normalized)
      i = taken.nextIndex
    } else if (arg === "--version" || arg.startsWith("--version=")) {
      if (versionSeen) return { ok: false, error: "--version may be passed only once" }
      const taken = takeFlagValue(argv, i, "--version")
      if (taken === null) return { ok: false, error: "--version requires a SemVer 2.0.0 value" }
      if (!isValidSemver(taken.value)) {
        return { ok: false, error: `invalid --version ${JSON.stringify(taken.value)}; expected SemVer 2.0.0 without build metadata` }
      }
      version = taken.value
      versionSeen = true
      i = taken.nextIndex
    } else if (arg === "--vendor-telemetry-endpoint" || arg.startsWith("--vendor-telemetry-endpoint=")) {
      if (endpointSeen) return { ok: false, error: "--vendor-telemetry-endpoint may be passed only once" }
      const taken = takeFlagValue(argv, i, "--vendor-telemetry-endpoint")
      if (taken === null) return { ok: false, error: "--vendor-telemetry-endpoint requires a URL or null" }
      if (taken.value === "null") {
        vendorTelemetryEndpoint = null
      } else if (!isValidVendorTelemetryEndpoint(taken.value)) {
        return {
          ok: false,
          error: `invalid --vendor-telemetry-endpoint ${JSON.stringify(taken.value)}; expected an http(s) URL without credentials, query, or fragment`,
        }
      } else {
        vendorTelemetryEndpoint = taken.value
      }
      endpointSeen = true
      i = taken.nextIndex
    } else {
      return { ok: false, error: `unexpected argument ${JSON.stringify(arg)}` }
    }
  }

  if (version === null) {
    return { ok: false, error: "--version <semver> is required for release-bundle" }
  }

  return {
    ok: true,
    value: {
      targets: targets.length > 0 ? targets : [...RELEASE_TARGETS],
      version,
      vendorTelemetryEndpoint,
    },
  }
}

export interface Sha256SumEntry {
  readonly file: string
  readonly sha256: string
}

/** Formats sorted GNU/BSD-compatible `SHA256SUMS.txt` lines. */
export const formatSha256Sums = (entries: ReadonlyArray<Sha256SumEntry>): string =>
  [...entries]
    .sort((a, b) => a.file.localeCompare(b.file))
    .map((entry) => `${entry.sha256.toLowerCase()}  ${entry.file}\n`)
    .join("")
