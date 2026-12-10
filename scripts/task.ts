/**
 * Runs the repository's tasks under the pinned Bun, refusing any other
 * version, and runs tests with an explicit environment allowlist.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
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

/** Suites a test class leaves out because a task of their own runs them over what it fetches or builds. */
const ownTaskSuites = ["packages/web/backend/test/image.qualification.test.ts"]

const test = async (testClass: TestClass, inputs: Record<string, string> = {}, only?: string) => {
  const seed = testSeed()
  process.stdout.write(`\n== ${testClass} tests (seed ${seed}) ==\n`)
  const home = mkdtempSync(join(tmpdir(), "ashe-agent-test-home-"))
  try {
    const ignored = ownTaskSuites.map((suite) => `--path-ignore-patterns=${suite}`)
    const selection = only === undefined ? [...ignored, `.${testClass}.test.ts`] : [only]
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

/** Checks the workspace and separated web configs in parallel. */
const typecheck = async () => {
  process.stdout.write("\n== typecheck ==\n")
  const tsc = join(root, "node_modules/.bin/tsc")
  const codes = await Promise.all([
    run([tsc, "-p", "tsconfig.json"]),
    run([tsc, "-p", "packages/web/shared/tsconfig.json"]),
    run([tsc, "-p", "packages/web/chess/tsconfig.shared.json"]),
    run([tsc, "-p", "packages/web/chess/tsconfig.server.json"]),
    run([tsc, "-p", "packages/web/chess/tsconfig.client.json"]),
    run([tsc, "-p", "packages/web/backend/tsconfig.json"]),
    run([tsc, "-p", "packages/web/client/tsconfig.json"]),
    run([tsc, "-p", "packages/web/client/tsconfig.test.json"]),
  ])
  return codes.find((code) => code !== 0) ?? 0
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

/** Builds the browser client assets into `packages/web/dist` without compiling the backend. */
const buildWebClient = async () => {
  process.stdout.write("\n== web client build ==\n")
  const code = await run([process.execPath, join(root, "packages/web/client/scripts/build-client.ts")])
  if (code !== 0) return code
  const webDist = join(root, "packages/web/dist")
  cpSync(join(root, "packages/web/chess/assets"), join(webDist, "chess-assets"), { recursive: true })
  cpSync(join(root, "packages/web/chess/LICENSE-chess-js"), join(webDist, "LICENSE-chess-js"))
  cpSync(join(root, "packages/web/chess/LICENSE-chess-pieces-burnett"), join(webDist, "LICENSE-chess-pieces-burnett"))
  return 0
}

/** Builds the web client and compiled backend into `packages/web/dist`, stamping its revision. */
const buildWeb = async () => {
  process.stdout.write("\n== web build ==\n")
  const revision = cleanRevision()
  if (revision === null) return 1
  const clientCode = await run([process.execPath, join(root, "packages/web/client/scripts/build-client.ts"), revision])
  if (clientCode !== 0) return clientCode
  const webDist = join(root, "packages/web/dist")
  mkdirSync(join(webDist, "bin"), { recursive: true })
  cpSync(join(root, "packages/web/chess/assets"), join(webDist, "chess-assets"), { recursive: true })
  cpSync(join(root, "packages/web/backend/migrations"), join(webDist, "migrations"), { recursive: true })
  cpSync(join(root, "packages/web/client/NOTICE-t3"), join(webDist, "NOTICE-t3"))
  cpSync(join(root, "packages/web/chess/LICENSE-chess-js"), join(webDist, "LICENSE-chess-js"))
  cpSync(join(root, "packages/web/chess/LICENSE-chess-pieces-burnett"), join(webDist, "LICENSE-chess-pieces-burnett"))
  cpSync(join(root, "packages/harness/src/tools/shell/NOTICE"), join(webDist, "NOTICE-codex"))
  cpSync(join(root, "packages/harness/src/tools/shell/LICENSE"), join(webDist, "LICENSE-codex"))
  const compiled = await run([
    process.execPath,
    "build",
    "--compile",
    "--target=bun-linux-x64",
    "--define",
    `ASHE_AGENT_REVISION=${JSON.stringify(revision)}`,
    join(root, "packages/web/backend/src/main.ts"),
    "--outfile",
    join(webDist, "bin/ashe-agent-web"),
  ])
  if (compiled !== 0) rmSync(webDist, { recursive: true, force: true })
  return compiled
}

/** Serves the web client for development on 127.0.0.1, proxying `/v1` to `web/backend`. */
const devWeb = () => run([process.execPath, join(root, "scripts/dev-web.ts")])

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
 * Builds the server binary, the `aa` CLI binary, and the web client and packages
 * them, as `bin/ashe-agent`, `bin/aa`, and `web/`, into
 * `dist/ashe-agent-linux-x64.tar`, with entries in name order, owned by root,
 * and dated at the commit.
 */
const bundle = async () => {
  rmSync(dist, { recursive: true, force: true })
  const built = await steps([buildBinary, buildCli, buildWeb])
  if (built !== 0) return built
  process.stdout.write("\n== bundle ==\n")
  const staging = join(dist, "bundle")
  cpSync(join(root, "packages/web/dist"), join(staging, "web"), { recursive: true })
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
    "web",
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

/** The repository's container images and the qualification suite of each. */
const images = {
  web: "packages/web/backend/test/image.qualification.test.ts",
} as const
type Image = keyof typeof images

const qualifyImage = (image: Image, layout: string, revision: string) =>
  test(
    "qualification",
    { ASHE_AGENT_QUALIFICATION_IMAGE: layout, ASHE_AGENT_QUALIFICATION_REVISION: revision },
    images[image],
  )

/** Qualifies the image in the given OCI layout as the build of the given revision. */
const imageQualification = (image: Image) => async () => {
  const [given, revision] = process.argv.slice(3)
  if (given === undefined || revision === undefined || !/^[0-9a-f]{40}$/.test(revision)) {
    process.stderr.write(`usage: bun run test:${image}-image <oci-layout-dir> <40-character commit revision>\n`)
    return 1
  }
  return await qualifyImage(image, isAbsolute(given) ? given : join(process.cwd(), given), revision)
}

const imageLayout = (image: Image) => join(dist, `${image}-image`)

/**
 * Builds the image from the checked-out commit, the web client first for
 * the web image, and annotates it into the OCI layout `dist/<image>-image`,
 * as CI does; `ORAS` names the oras executable.
 */
const buildImage = (image: Image, buildWebFirst = true) => async () => {
  if (buildWebFirst) {
    const built = await buildWeb()
    if (built !== 0) return built
  }
  process.stdout.write(`\n== ${image} image ==\n`)
  if (process.env.ORAS === undefined) {
    process.stderr.write("ORAS must name the oras executable\n")
    return 1
  }
  const revision = git("rev-parse", "HEAD")
  const created = new Date(Number(git("log", "-1", "--format=%ct")) * 1000).toISOString().replace(".000Z", "Z")
  rmSync(imageLayout(image), { recursive: true, force: true })
  const build = join(dist, `${image}-image-build`)
  rmSync(build, { recursive: true, force: true })
  mkdirSync(dist, { recursive: true })
  const script = join(root, "scripts/image.sh")
  const code = await run([script, "build", image, build, revision, created])
  if (code !== 0) return code
  const source = "https://github.com/AsheTheWings/ashe-agent"
  return await run([script, "push", build, revision, created, source, "local", "--oci-layout", imageLayout(image)])
}

/** Builds the image and qualifies the built layout. */
const imageGate = (image: Image, buildWebFirst = true) => () =>
  steps([buildImage(image, buildWebFirst), () => qualifyImage(image, imageLayout(image), git("rev-parse", "HEAD"))])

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
  "dev:web": devWeb,
  "build:web-client": buildWebClient,
  "build:web": buildWeb,
  "build:binary": buildBinary,
  "build:cli": buildCli,
  bundle,
  "test:qualification": qualification,
  "test:web-image": imageQualification("web"),
  "web-image": buildImage("web"),
  generate: () => run([process.execPath, join(root, "scripts/generate.ts")]),
  gate,
  /** The gate a release needs: the fast gate, integration tests, then the bundle and the web image built and qualified. */
  "release-gate": () => steps([gate, () => test("integration"), bundle, qualification, imageGate("web", false)]),
}

const name = process.argv[2] ?? ""
const task = tasks[name]
if (task === undefined) {
  process.stderr.write(`unknown task ${JSON.stringify(name)}; tasks: ${Object.keys(tasks).join(", ")}\n`)
  process.exit(1)
}
process.exit(await task())
