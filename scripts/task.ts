/**
 * Runs the repository's tasks under the pinned Bun, refusing any other
 * version, and runs tests with an explicit environment allowlist.
 */
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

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

/** Compiles the server and its commands into one linux-x64 executable at `dist/bundle/bin/ashe-agent`. */
const buildBinary = async () => {
  process.stdout.write("\n== binary build ==\n")
  const revision = cleanRevision()
  if (revision === null) return 1
  return await run([
    process.execPath,
    "build",
    "--compile",
    "--target=bun-linux-x64",
    "--define",
    `ASHE_AGENT_REVISION=${JSON.stringify(revision)}`,
    join(root, "packages/harness/src/main.ts"),
    "--outfile",
    join(dist, "bundle/bin/ashe-agent"),
  ])
}

/** Compiles the stateless `aa` CLI client into one linux-x64 executable at `dist/bundle/bin/aa`. */
const buildCli = async () => {
  process.stdout.write("\n== cli build ==\n")
  const revision = cleanRevision()
  if (revision === null) return 1
  return await run([
    process.execPath,
    "build",
    "--compile",
    "--target=bun-linux-x64",
    "--define",
    `ASHE_AGENT_REVISION=${JSON.stringify(revision)}`,
    join(root, "packages/cli/src/main.ts"),
    "--outfile",
    join(dist, "bundle/bin/aa"),
  ])
}

/**
 * Builds the server binary and the `aa` CLI binary and packages them, as
 * `bin/ashe-agent` and `bin/aa` with third-party notices, into
 * `dist/ashe-agent-linux-x64.tar`, with entries in name order, owned by root,
 * and dated at the commit.
 */
const bundle = async () => {
  rmSync(dist, { recursive: true, force: true })
  const built = await steps([buildBinary, buildCli])
  if (built !== 0) return built
  process.stdout.write("\n== bundle ==\n")
  const staging = join(dist, "bundle")
  cpSync(join(root, "packages/harness/src/content/NOTICE"), join(staging, "NOTICE-content"))
  cpSync(join(root, "packages/harness/src/content/PDFIUM_LICENSE"), join(staging, "PDFIUM_LICENSE"))
  cpSync(join(root, "packages/harness/src/content/PDFIUM_THIRD_PARTY_NOTICES"), join(staging, "PDFIUM_THIRD_PARTY_NOTICES"))
  cpSync(join(root, "packages/harness/src/content/LICENSE-pngjs"), join(staging, "LICENSE-pngjs"))
  cpSync(join(root, "packages/harness/src/content/LICENSE-pdfium-wrapper"), join(staging, "LICENSE-pdfium-wrapper"))
  cpSync(join(root, "packages/harness/src/tools/shell/NOTICE"), join(staging, "NOTICE-shell"))
  cpSync(join(root, "packages/harness/src/tools/shell/LICENSE"), join(staging, "LICENSE-shell"))
  cpSync(join(root, "packages/codemode/LICENSE"), join(staging, "LICENSE-codemode"))
  const committed = git("log", "-1", "--format=%ct")
  const tar = ["tar", "--sort=name", "--owner=0", "--group=0", "--numeric-owner", `--mtime=@${committed}`]
  return await run([
    ...tar,
    "-C",
    staging,
    "-cf",
    join(dist, bundleName),
    "bin",
    "NOTICE-content",
    "PDFIUM_LICENSE",
    "PDFIUM_THIRD_PARTY_NOTICES",
    "LICENSE-pngjs",
    "LICENSE-pdfium-wrapper",
    "NOTICE-shell",
    "LICENSE-shell",
    "LICENSE-codemode",
  ])
}

/** Qualifies the bundle at the given path, by default the one `bundle` wrote. */
const qualification = async () => {
  const given = process.argv[3] ?? join(dist, bundleName)
  const path = isAbsolute(given) ? given : join(process.cwd(), given)
  if (!existsSync(path)) {
    process.stderr.write(`no bundle at ${path}; run bun run bundle first\n`)
    return 1
  }
  return await test("qualification", { ASHE_AGENT_QUALIFICATION_BUNDLE: path })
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
  "build:binary": buildBinary,
  "build:cli": buildCli,
  bundle,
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
