import { deflateRawSync } from "node:zlib"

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

export const ARCHIVE_EXTENSIONS: Readonly<Record<ReleaseTarget, ".tar.gz" | ".zip">> = {
  "linux-x64": ".tar.gz",
  "linux-arm64": ".tar.gz",
  "darwin-arm64": ".tar.gz",
  "darwin-x64": ".tar.gz",
  "windows-x64": ".zip",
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

export const binaryFilename = (base: "ashe-agent" | "aa", target: ReleaseTarget): string =>
  target === "windows-x64" ? `${base}.exe` : base

export const archiveFilename = (target: ReleaseTarget): string => `ashe-agent-${target}${ARCHIVE_EXTENSIONS[target]}`

export const formatDisplayVersion = (version: string | null, revision: string): string =>
  version === null ? revision : `${version}+${revision}`

export interface BuildOptions {
  readonly target: ReleaseTarget
  readonly version: string | null
  readonly vendorTelemetryEndpoint: string | null
}

export interface ReleaseBundleOptions {
  readonly targets: ReadonlyArray<ReleaseTarget>
  readonly version: string | null
  readonly vendorTelemetryEndpoint: string | null
}

type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

const takeFlagValue = (
  argv: ReadonlyArray<string>,
  index: number,
  flag: string,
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

/** Parses optional repeatable `--target`, `--version`, and `--vendor-telemetry-endpoint` for `release-bundle`. */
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

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export const crc32 = (data: Uint8Array): number => {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

export interface ZipInputEntry {
  readonly name: string
  readonly data: Uint8Array
  readonly mode?: number
}

const toDosDateTime = (mtimeSeconds: number): { readonly dosTime: number; readonly dosDate: number } => {
  const dt = new Date(mtimeSeconds * 1000)
  const year = Math.max(1980, Math.min(2107, dt.getUTCFullYear()))
  const dosDate = ((year - 1980) << 9) | ((dt.getUTCMonth() + 1) << 5) | dt.getUTCDate()
  const dosTime = (dt.getUTCHours() << 11) | (dt.getUTCMinutes() << 5) | (dt.getUTCSeconds() >> 1)
  return { dosTime, dosDate }
}

/** Creates a deterministic PKZIP 2.0 archive sorted by entry name at a fixed commit timestamp. */
export const createDeterministicZip = (entries: ReadonlyArray<ZipInputEntry>, mtimeSeconds: number): Uint8Array => {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  const { dosTime, dosDate } = toDosDateTime(mtimeSeconds)
  const localParts: Array<Uint8Array> = []
  const centralParts: Array<Uint8Array> = []
  let offset = 0

  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.name.replaceAll("\\", "/"), "utf8")
    const raw = entry.data
    const deflated = deflateRawSync(raw, { level: 6 })
    const useDeflate = deflated.byteLength < raw.byteLength
    const payload = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    const checksum = crc32(raw)
    const mode = entry.mode ?? 0o644

    if (offset > 0xffffffff || raw.byteLength > 0xffffffff || payload.byteLength > 0xffffffff) {
      throw new Error(`ZIP archive exceeded 32-bit size limit at entry ${entry.name}`)
    }

    const local = Buffer.alloc(30 + nameBytes.byteLength)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(payload.byteLength, 18)
    local.writeUInt32LE(raw.byteLength, 22)
    local.writeUInt16LE(nameBytes.byteLength, 26)
    local.writeUInt16LE(0, 28)
    nameBytes.copy(local, 30)

    localParts.push(local, payload)

    const central = Buffer.alloc(46 + nameBytes.byteLength)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(payload.byteLength, 20)
    central.writeUInt32LE(raw.byteLength, 24)
    central.writeUInt16LE(nameBytes.byteLength, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(((0o100000 | (mode & 0o777)) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    nameBytes.copy(central, 46)

    centralParts.push(central)
    offset += local.byteLength + payload.byteLength
  }

  const centralBuffer = Buffer.concat(centralParts)
  if (offset > 0xffffffff || centralBuffer.byteLength > 0xffffffff || sorted.length > 0xffff) {
    throw new Error("ZIP central directory exceeded 32-bit bounds")
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(sorted.length, 8)
  eocd.writeUInt16LE(sorted.length, 10)
  eocd.writeUInt32LE(centralBuffer.byteLength, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuffer, eocd])
}
