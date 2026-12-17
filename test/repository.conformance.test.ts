import { describe, expect, test } from "bun:test"
import { Glob } from "bun"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { generatedFiles } from "../scripts/generated-files.ts"
import { migrationFiles } from "../packages/harness/src/store/migration-files.ts"

const root = join(import.meta.dir, "..")
const read = (path: string) => Bun.file(join(root, path)).text()
const readJson = async (path: string) => JSON.parse(await read(path)) as Record<string, unknown>

/** Workflows and the composite actions they run, which pin actions and Bun alike. */
const workflowFiles = async () => {
  const paths: Array<string> = []
  for (const pattern of [".github/workflows/*.yml", ".github/actions/*/action.yml"]) {
    for await (const path of new Glob(pattern).scan({ cwd: root, dot: true })) paths.push(path)
  }
  return paths.sort()
}

const manifests = async () => {
  const paths = ["package.json"]
  for await (const path of new Glob("packages/*/package.json").scan(root)) paths.push(path)
  return paths.sort()
}

const workspacePackages = async () =>
  (await manifests()).filter((path) => path !== "package.json").map((path) => dirname(path))

const manifestDependencies = (manifest: Record<string, unknown>): ReadonlyArray<string> => {
  const names: Array<string> = []
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    names.push(...Object.keys((manifest[field] ?? {}) as Record<string, string>))
  }
  return names
}

describe("generated files", () => {
  for (const file of generatedFiles()) {
    test(`${file.path} matches its source`, async () => {
      expect(await read(file.path)).toBe(file.content)
    })
  }
})

describe("migrations", () => {
  test("the embedded migration list is the migration directory", async () => {
    const directory: Array<string> = []
    for await (const path of new Glob("*").scan(join(root, "packages/harness/migrations"))) directory.push(path)
    expect(migrationFiles.map((file) => file.file)).toEqual(directory.sort())
    for (const file of migrationFiles) {
      expect(file.sql).toBe(await read(`packages/harness/migrations/${file.file}`))
    }
  })
})

describe("package boundaries", () => {
  test("repository contains no web workspace packages", () => {
    expect(existsSync(join(root, "packages/web"))).toBe(false)
  })

  test("package source and scripts do not import across packages by relative path", async () => {
    const violations: Array<string> = []
    for (const pkg of await workspacePackages()) {
      for (const pattern of [`${pkg}/src/**/*.ts`, `${pkg}/scripts/**/*.ts`]) {
        for await (const path of new Glob(pattern).scan(root)) {
          const text = await read(path)
          for (const match of text.matchAll(/(?:from|import)\s+["'](\.[^"']+)["']/g)) {
            const target = match[1]!
            const resolved = join(path, "..", target)
            if (!resolved.startsWith(`${pkg}/`)) violations.push(`${path} -> ${target}`)
          }
        }
      }
    }
    expect(violations).toEqual([])
  })

  test("cli, acp, platform, and harness packages keep strict dependency and runtime isolation", async () => {
    const platformDeps = manifestDependencies(await readJson("packages/platform/package.json"))
    const harnessDeps = manifestDependencies(await readJson("packages/harness/package.json"))
    const acpDeps = manifestDependencies(await readJson("packages/acp/package.json"))
    const cliDeps = manifestDependencies(await readJson("packages/cli/package.json"))

    // packages/platform has zero dependency on any other workspace package and exposes only inputs, win32, and secrets
    for (const dep of platformDeps) {
      expect(dep.startsWith("@ashe-agent/")).toBe(false)
    }
    const platformManifest = await readJson("packages/platform/package.json")
    expect(Object.keys((platformManifest.exports ?? {}) as Record<string, unknown>)).toEqual([
      "./inputs",
      "./win32",
      "./secrets",
    ])
    const platformFiles: Array<string> = []
    for await (const path of new Glob("packages/platform/src/**/*").scan(root)) platformFiles.push(path)
    expect(platformFiles.length).toBeGreaterThan(0)
    expect(
      platformFiles.every(
        (path) =>
          path.startsWith("packages/platform/src/inputs/") ||
          path.startsWith("packages/platform/src/win32/") ||
          path.startsWith("packages/platform/src/secrets/"),
      ),
    ).toBe(true)

    // bun:ffi imports are isolated to packages/platform/src/win32/
    const ffiViolations: Array<string> = []
    for await (const path of new Glob("packages/*/src/**/*.ts").scan(root)) {
      if (path.startsWith("packages/platform/src/win32/")) continue
      const text = await read(path)
      if (/["']bun:ffi["']/.test(text)) ffiViolations.push(path)
    }
    expect(ffiViolations).toEqual([])

    // packages/acp and packages/cli never depend on @ashe-agent/harness
    for (const deps of [acpDeps, cliDeps]) {
      expect(deps).not.toContain("@ashe-agent/harness")
    }

    // packages/acp stays decoupled from CLI
    expect(acpDeps).not.toContain("@ashe-agent/cli")

    // packages/harness never depends on acp or cli
    for (const forbidden of ["@ashe-agent/acp", "@ashe-agent/cli"]) {
      expect(harnessDeps).not.toContain(forbidden)
    }

    const nonHarnessImportsOfHarness: Array<string> = []
    for (const pattern of ["packages/acp/src/**/*.ts", "packages/cli/src/**/*.ts"]) {
      for await (const path of new Glob(pattern).scan(root)) {
        const text = await read(path)
        if (/["']@ashe-agent\/harness(?:\/[^"']*)?["']/.test(text)) nonHarnessImportsOfHarness.push(path)
      }
    }
    expect(nonHarnessImportsOfHarness).toEqual([])

    const harnessCatalogText = await read("packages/harness/src/inputs/catalog.ts")
    const harnessSignalsText = await read("packages/harness/src/telemetry/signals.ts")
    expect(harnessCatalogText).not.toMatch(/\b(?:devWeb|webServe|webMigrate|webDb|webStateDir|cliServerUrl|artifactBundleWallMs)\b/)
    expect(harnessSignalsText).not.toMatch(/["'](?:web\.|ashe_agent\.artifact\.)/)
  })
})

describe("Bun pin", () => {
  const pinned = "1.4.4"

  test(".bun-version pins Bun", async () => {
    expect((await read(".bun-version")).trim()).toBe(pinned)
  })

  test("the root manifest names the pinned Bun", async () => {
    const manifest = await readJson("package.json")
    expect(manifest.packageManager).toBe(`bun@${pinned}`)
    expect((manifest.devDependencies as Record<string, string>)["@types/bun"]).toBe(pinned)
  })

  test("every workflow and action takes Bun from .bun-version", async () => {
    const count = (text: string, needle: string) => text.split(needle).length - 1
    for (const path of await workflowFiles()) {
      const workflow = await read(path)
      expect(workflow).not.toMatch(/bun-version:/)
      expect(count(workflow, "bun-version-file:")).toBe(count(workflow, "bun-version-file: .bun-version"))
      expect(count(workflow, "oven-sh/setup-bun@")).toBe(count(workflow, "bun-version-file: .bun-version"))
    }
  })
})

describe("workflows", () => {
  test("every action is pinned to a full commit SHA", async () => {
    const unpinned: Array<string> = []
    for (const path of await workflowFiles()) {
      for (const use of (await read(path)).matchAll(/uses:\s*([^\s#]+)/g)) {
        const reference = use[1] ?? ""
        if (reference.startsWith("./")) continue
        if (!/@[0-9a-f]{40}$/.test(reference)) unpinned.push(`${path} ${reference}`)
      }
    }
    expect(unpinned).toEqual([])
  })
})

describe("images", () => {
  test("every Containerfile base image is pinned to a digest", async () => {
    const unpinned: Array<string> = []
    for await (const path of new Glob("**/Containerfile").scan({ cwd: root })) {
      if (path.includes("node_modules/")) continue
      for (const from of (await read(path)).matchAll(/^FROM\s+(\S+)/gm)) {
        if (!/@sha256:[0-9a-f]{64}$/.test(from[1] ?? "")) unpinned.push(`${path} ${from[1]}`)
      }
    }
    expect(unpinned).toEqual([])
  })
})

describe("dotenv", () => {
  test("bunfig.toml turns off .env autoloading", async () => {
    const lines = (await read("bunfig.toml")).split("\n")
    const firstTable = lines.findIndex((line) => line.trimStart().startsWith("["))
    const topLevel = firstTable === -1 ? lines : lines.slice(0, firstTable)
    expect(topLevel).toContain("env = false")
  })
})

describe("tasks", () => {
  test("every package script runs through the version-checking task runner", async () => {
    const direct: Array<string> = []
    for (const path of await manifests()) {
      const scripts = ((await readJson(path)).scripts ?? {}) as Record<string, string>
      for (const [name, command] of Object.entries(scripts)) {
        if (command !== `bun scripts/task.ts ${name}` || path !== "package.json") direct.push(`${path} ${name}`)
      }
    }
    expect(direct).toEqual([])
  })
})

describe("dependencies", () => {
  test("every dependency names an exact version", async () => {
    const loose: Array<string> = []
    for (const path of await manifests()) {
      const manifest = await readJson(path)
      for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        for (const [name, version] of Object.entries((manifest[field] ?? {}) as Record<string, string>)) {
          if (version.startsWith("workspace:")) continue
          if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) loose.push(`${path} ${field} ${name}@${version}`)
        }
      }
    }
    expect(loose).toEqual([])
  })

  test("packages/eval/harbor pins Harbor 0.28.0 and keeps the 0.0.0 placeholder", async () => {
    const pyproject = await read("packages/eval/harbor/pyproject.toml")
    expect(pyproject).toContain('name = "ashe-agent-harbor"')
    expect(pyproject).toContain('version = "0.0.0"')
    expect(pyproject).toContain('"harbor==0.28.0"')
    const lock = await read("packages/eval/harbor/uv.lock")
    expect(lock).toContain('name = "harbor"\nversion = "0.28.0"')
  })
})
