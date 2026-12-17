/**
 * Runs the repository's tasks under the pinned Bun, refusing any other
 * version, and runs tests with an explicit environment allowlist.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import {
  archiveFilename,
  binaryFilename,
  BUN_TARGETS,
  createDeterministicZip,
  formatSha256Sums,
  isValidSemver,
  parseBuildOptions,
  parseReleaseBundleOptions,
  type BuildOptions,
  type ReleaseTarget,
  type Sha256SumEntry,
} from "./release-utils.ts"

const root = join(import.meta.dir, "..")
const pinned = (await Bun.file(join(root, ".bun-version")).text()).trim()

if (Bun.version !== pinned) {
  process.stderr.write(`ashe-agent tasks need Bun ${pinned}; this is Bun ${Bun.version}.\n`)
  process.exit(1)
}

const testClasses = ["unit", "component", "integration", "conformance", "qualification"] as const
type TestClass = (typeof testClasses)[number]

const run = async (command: ReadonlyArray<string>, env?: Record<string, string>, cwd = root) => {
  const child = Bun.spawn([...command], {
    cwd,
    stdio: ["inherit", "inherit", "inherit"],
    ...(env === undefined ? {} : { env }),
  })
  return await child.exited
}

/** The only environment a test process receives: no developer or production inputs. */
const testEnvironment = (home: string): Record<string, string> => ({
  PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
  HOME: home,
  TMPDIR: tmpdir(),
  LANG: "C.UTF-8",
  TZ: "UTC",
})

/**
 * The seed of randomized tests: ASHE_AGENT_TEST_SEED when set, else a new
 * one. It reaches tests as a build-time constant, not as process input.
 */
const testSeed = (): string => {
  const given = process.env.ASHE_AGENT_TEST_SEED
  if (given !== undefined && !/^\d+$/.test(given)) {
    process.stderr.write("ASHE_AGENT_TEST_SEED must be a non-negative integer\n")
    process.exit(1)
  }
  return given ?? String(Math.floor(Math.random() * 2 ** 31))
}

const test = async (testClass: TestClass, inputs: Record<string, string> = {}, only?: string) => {
  const seed = testSeed()
  process.stdout.write(`\n== ${testClass} tests (seed ${seed}) ==\n`)
  const home = mkdtempSync(join(tmpdir(), "ashe-agent-test-home-"))
  try {
    const selection = only === undefined ? [`.${testClass}.test.ts`] : [only]
    const timeout =
      testClass === "integration"
        ? ["--timeout", "15000"]
        : testClass === "component" || testClass === "conformance"
          ? ["--timeout", "10000"]
          : []
    const parallel =
      only === undefined && (testClass === "unit" || testClass === "component" || testClass === "conformance")
        ? ["--parallel=2"]
        : []
    return await run(
      [process.execPath, "test", ...parallel, ...timeout, "--define", `ASHE_AGENT_TEST_SEED=${JSON.stringify(seed)}`, ...selection],
      { ...testEnvironment(home), ...inputs },
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

/** Checks the workspace TypeScript configuration. */
const typecheck = async () => {
  process.stdout.write("\n== typecheck ==\n")
  const tsc = join(root, "node_modules/.bin/tsc")
  return await run([tsc, "-p", "tsconfig.json"])
}

const git = (...args: Array<string>) => Bun.spawnSync(["git", ...args], { cwd: root }).stdout.toString().trim()

/**
 * The checked-out commit, which builds stamp into what they build; a
 * worktree with changes would build something no commit holds, so it is
 * refused.
 */
const cleanRevision = (): string | null => {
  if (git("status", "--porcelain") !== "") {
    process.stderr.write("builds stamp the commit they are built from; commit or set aside the changes first\n")
    return null
  }
  return git("rev-parse", "HEAD")
}

const dist = join(root, "dist")
const bundleName = "ashe-agent-linux-x64.tar"
const releaseBundleName = "ashe-agent-release.tar"

const NOTICE_FILES: ReadonlyArray<readonly [string, string]> = [
  ["packages/harness/src/content/NOTICE", "NOTICE-content"],
  ["packages/harness/src/content/PDFIUM_LICENSE", "PDFIUM_LICENSE"],
  ["packages/harness/src/content/PDFIUM_THIRD_PARTY_NOTICES", "PDFIUM_THIRD_PARTY_NOTICES"],
  ["packages/harness/src/content/LICENSE-pngjs", "LICENSE-pngjs"],
  ["packages/harness/src/content/LICENSE-pdfium-wrapper", "LICENSE-pdfium-wrapper"],
  ["packages/harness/src/tools/shell/NOTICE", "NOTICE-shell"],
  ["packages/harness/src/tools/shell/LICENSE", "LICENSE-shell"],
  ["packages/codemode/LICENSE", "LICENSE-codemode"],
]

const buildDefines = (revision: string, options: Pick<BuildOptions, "version" | "vendorTelemetryEndpoint">): Array<string> => [
  "--define",
  `ASHE_AGENT_REVISION=${JSON.stringify(revision)}`,
  "--define",
  `ASHE_AGENT_VERSION=${options.version === null ? "undefined" : JSON.stringify(options.version)}`,
  "--define",
  `ASHE_AGENT_VENDOR_TELEMETRY_ENDPOINT=${JSON.stringify(options.vendorTelemetryEndpoint)}`,
]

const copyNotices = (stagingDir: string) => {
  for (const [src, dest] of NOTICE_FILES) {
    cpSync(join(root, src), join(stagingDir, dest))
  }
}

const sha256File = (path: string): string =>
  new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex")

const compileBinaryForTarget = async (
  revision: string,
  options: BuildOptions,
  entry: string,
  outfile: string,
): Promise<number> =>
  await run([
    process.execPath,
    "build",
    "--compile",
    `--target=${BUN_TARGETS[options.target]}`,
    ...buildDefines(revision, options),
    entry,
    "--outfile",
    outfile,
  ])

/** Compiles the server and its commands into one target executable under `dist/bundle/bin/`. */
const buildBinary = async (override?: BuildOptions) => {
  const parsed = override === undefined ? parseBuildOptions(process.argv.slice(3)) : { ok: true as const, value: override }
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`)
    return 1
  }
  const options = parsed.value
  process.stdout.write(`\n== binary build (${options.target}) ==\n`)
  const revision = cleanRevision()
  if (revision === null) return 1
  return await compileBinaryForTarget(
    revision,
    options,
    join(root, "packages/harness/src/main.ts"),
    join(dist, "bundle/bin", binaryFilename("ashe-agent", options.target)),
  )
}

/** Compiles the stateless `aa` CLI client into one target executable under `dist/bundle/bin/`. */
const buildCli = async (override?: BuildOptions) => {
  const parsed = override === undefined ? parseBuildOptions(process.argv.slice(3)) : { ok: true as const, value: override }
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`)
    return 1
  }
  const options = parsed.value
  process.stdout.write(`\n== cli build (${options.target}) ==\n`)
  const revision = cleanRevision()
  if (revision === null) return 1
  return await compileBinaryForTarget(
    revision,
    options,
    join(root, "packages/cli/src/main.ts"),
    join(dist, "bundle/bin", binaryFilename("aa", options.target)),
  )
}

/**
 * Builds the server binary and the `aa` CLI binary for the selected target
 * (default `linux-x64`) and packages them with third-party notices into
 * `dist/ashe-agent-<target>.tar`, with entries in name order, owned by root,
 * and dated at the commit.
 */
const bundle = async () => {
  const parsed = parseBuildOptions(process.argv.slice(3))
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`)
    return 1
  }
  const options = parsed.value
  rmSync(dist, { recursive: true, force: true })
  const built = await steps([() => buildBinary(options), () => buildCli(options)])
  if (built !== 0) return built
  process.stdout.write(`\n== bundle (${options.target}) ==\n`)
  const staging = join(dist, "bundle")
  copyNotices(staging)
  const committed = git("log", "-1", "--format=%ct")
  const tar = ["tar", "--sort=name", "--owner=0", "--group=0", "--numeric-owner", `--mtime=@${committed}`]
  return await run([
    ...tar,
    "-C",
    staging,
    "-cf",
    join(dist, `ashe-agent-${options.target}.tar`),
    "bin",
    ...NOTICE_FILES.map(([, dest]) => dest),
  ])
}

const packageTargetArchive = async (
  target: ReleaseTarget,
  staging: string,
  releaseDir: string,
  committed: string,
): Promise<number> => {
  const outPath = join(releaseDir, archiveFilename(target))
  const mtimeSec = Number(committed)
  if (target === "windows-x64") {
    const entries = [
      {
        name: `bin/${binaryFilename("ashe-agent", target)}`,
        data: readFileSync(join(staging, "bin", binaryFilename("ashe-agent", target))),
        mode: 0o755,
      },
      {
        name: `bin/${binaryFilename("aa", target)}`,
        data: readFileSync(join(staging, "bin", binaryFilename("aa", target))),
        mode: 0o755,
      },
      ...NOTICE_FILES.map(([, dest]) => ({
        name: dest,
        data: readFileSync(join(staging, dest)),
        mode: 0o644,
      })),
    ]
    writeFileSync(outPath, createDeterministicZip(entries, Number.isFinite(mtimeSec) ? mtimeSec : 0))
    return 0
  }

  const tmpTar = join(dist, `ashe-agent-${target}.raw.tar`)
  const tarCode = await run([
    "tar",
    "--sort=name",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    `--mtime=@${committed}`,
    "-C",
    staging,
    "-cf",
    tmpTar,
    "bin",
    ...NOTICE_FILES.map(([, dest]) => dest),
  ])
  if (tarCode !== 0) return tarCode
  try {
    const gz = Bun.spawnSync(["gzip", "-n", "-c", tmpTar], { stdout: "pipe", stderr: "pipe" })
    if (gz.exitCode !== 0) {
      process.stderr.write(`gzip failed for ${target}: ${gz.stderr.toString()}\n`)
      return 1
    }
    writeFileSync(outPath, gz.stdout)
    return 0
  } finally {
    rmSync(tmpTar, { force: true })
  }
}

/**
 * Builds all five platform archives (`linux-x64`, `linux-arm64`, `darwin-arm64`,
 * `darwin-x64`, `windows-x64`, or explicit `--target` selections), emits
 * `dist/release/SHA256SUMS.txt`, and packs the deterministic release bundle
 * `dist/ashe-agent-release.tar` for artifact registry publication.
 */
const releaseBundle = async () => {
  const parsed = parseReleaseBundleOptions(process.argv.slice(3))
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`)
    return 1
  }
  const options = parsed.value
  const revision = cleanRevision()
  if (revision === null) return 1

  const releaseDir = join(dist, "release")
  rmSync(releaseDir, { recursive: true, force: true })
  mkdirSync(releaseDir, { recursive: true })
  const committed = git("log", "-1", "--format=%ct")
  const checksums: Array<Sha256SumEntry> = []

  for (const target of options.targets) {
    const staging = join(dist, `staging-${target}`)
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(join(staging, "bin"), { recursive: true })
    const targetOpts: BuildOptions = {
      target,
      version: options.version,
      vendorTelemetryEndpoint: options.vendorTelemetryEndpoint,
    }
    process.stdout.write(`\n== release target (${target}) ==\n`)
    const harnessPath = join(staging, "bin", binaryFilename("ashe-agent", target))
    const cliPath = join(staging, "bin", binaryFilename("aa", target))
    const built = await steps([
      () => compileBinaryForTarget(revision, targetOpts, join(root, "packages/harness/src/main.ts"), harnessPath),
      () => compileBinaryForTarget(revision, targetOpts, join(root, "packages/cli/src/main.ts"), cliPath),
    ])
    if (built !== 0) return built
    if (target !== "windows-x64") {
      chmodSync(harnessPath, 0o755)
      chmodSync(cliPath, 0o755)
    }
    copyNotices(staging)
    const packed = await packageTargetArchive(target, staging, releaseDir, committed)
    rmSync(staging, { recursive: true, force: true })
    if (packed !== 0) return packed
    const file = archiveFilename(target)
    checksums.push({ file, sha256: sha256File(join(releaseDir, file)) })
  }

  writeFileSync(join(releaseDir, "SHA256SUMS.txt"), formatSha256Sums(checksums), "utf8")

  process.stdout.write("\n== release bundle tar ==\n")
  const archiveNames = [...checksums.map((entry) => entry.file), "SHA256SUMS.txt"].sort((a, b) => a.localeCompare(b))
  return await run([
    "tar",
    "--sort=name",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    `--mtime=@${committed}`,
    "-C",
    releaseDir,
    "-cf",
    join(dist, releaseBundleName),
    ...archiveNames,
  ])
}

/** Qualifies the bundle at the given path, by default the one `bundle` wrote. */
const qualification = async () => {
  const args = process.argv.slice(3)
  let given: string | undefined
  let expectedVersion: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") continue
    if (arg === "--version" || arg.startsWith("--version=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i]
      if (value === undefined || !isValidSemver(value)) {
        process.stderr.write(`invalid --version ${JSON.stringify(value)}; expected SemVer 2.0.0 without build metadata\n`)
        return 1
      }
      expectedVersion = value
    } else if (arg.startsWith("--")) {
      process.stderr.write(`unknown qualification option ${JSON.stringify(arg)}\n`)
      return 1
    } else if (given === undefined) {
      given = arg
    } else {
      process.stderr.write(`unexpected argument ${JSON.stringify(arg)}\n`)
      return 1
    }
  }
  const resolvedGiven = given ?? join(dist, bundleName)
  const path = isAbsolute(resolvedGiven) ? resolvedGiven : join(process.cwd(), resolvedGiven)
  if (!existsSync(path)) {
    process.stderr.write(`no bundle at ${path}; run bun run bundle first\n`)
    return 1
  }
  return await test("qualification", {
    ASHE_AGENT_QUALIFICATION_BUNDLE: path,
    ...(expectedVersion === undefined ? {} : { ASHE_AGENT_QUALIFICATION_VERSION: expectedVersion }),
  })
}

const steps = async (all: ReadonlyArray<() => Promise<number>>) => {
  for (const step of all) {
    const code = await step()
    if (code !== 0) return code
  }
  return 0
}

/** Runs the Python Harbor adapter tests hermetically under `uv --frozen` with an explicit env allowlist. */
const testEvalHarbor = async () => {
  process.stdout.write("\n== eval harbor tests ==\n")
  const uv = Bun.which("uv")
  if (uv === null) {
    process.stderr.write("test:eval-harbor requires `uv` on PATH\n")
    return 1
  }
  const home = mkdtempSync(join(tmpdir(), "ashe-agent-eval-harbor-home-"))
  try {
    const base = testEnvironment(home)
    const uvDir = dirname(uv)
    const harborDir = join(root, "packages/eval/harbor")
    const env: Record<string, string> = {
      ...base,
      PATH: `${uvDir}:${base.PATH}`,
      PYTHONDONTWRITEBYTECODE: "1",
    }
    return await run(
      [uv, "run", "--frozen", "--project", harborDir, "python3", "-m", "unittest", "discover", "-s", join(harborDir, "tests"), "-t", harborDir, "-v"],
      env,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

/** The fast gate: typecheck, then the unit, component, and conformance tests. */
const gate = () => steps([typecheck, () => test("unit"), () => test("component"), () => test("conformance")])

const tasks: Record<string, () => Promise<number>> = {
  typecheck,
  "test:unit": () => test("unit"),
  "test:component": () => test("component"),
  "test:integration": () => test("integration"),
  "test:conformance": () => test("conformance"),
  "test:eval-harbor": testEvalHarbor,
  "build:binary": () => buildBinary(),
  "build:cli": () => buildCli(),
  bundle,
  "release-bundle": releaseBundle,
  "test:qualification": qualification,
  generate: () => run([process.execPath, join(root, "scripts/generate.ts")]),
  gate,
  /** The gate a release needs: the fast gate, integration tests, then the bundle built and qualified. */
  "release-gate": () => steps([gate, () => test("integration"), bundle, qualification]),
}

const name = process.argv[2] ?? ""
const task = tasks[name]
if (task === undefined) {
  process.stderr.write(`unknown task ${JSON.stringify(name)}; tasks: ${Object.keys(tasks).join(", ")}\n`)
  process.exit(1)
}
process.exit(await task())
