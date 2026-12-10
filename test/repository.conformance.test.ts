import { describe, expect, test } from "bun:test"
import { Glob } from "bun"
import { dirname, join } from "node:path"
import { generatedFiles } from "../scripts/generated-files.ts"
import { migrationFiles } from "../packages/harness/src/store/migration-files.ts"
import { chessMigrationFiles } from "../packages/web/chess/src/server/migration-files.ts"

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
  for (const pattern of ["packages/*/package.json", "packages/web/*/package.json"]) {
    for await (const path of new Glob(pattern).scan(root)) paths.push(path)
  }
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

  test("the web migration directory holds strictly ordered NNNN_name.sql files from 0001", async () => {
    const files: Array<string> = []
    for await (const path of new Glob("*").scan(join(root, "packages/web/backend/migrations"))) files.push(path)
    files.sort()
    expect(files.length).toBeGreaterThan(0)
    files.forEach((name, index) => {
      expect(name).toMatch(/^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/)
      expect(Number(name.slice(0, 4))).toBe(index + 1)
    })
  })

  test("the embedded chess migration list is the chess migration directory", async () => {
    const directory: Array<string> = []
    for await (const path of new Glob("*").scan(join(root, "packages/web/chess/migrations"))) directory.push(path)
    directory.sort()
    expect(directory.length).toBeGreaterThan(0)
    expect(chessMigrationFiles.map((file) => file.file)).toEqual(directory)
    for (const file of chessMigrationFiles) {
      expect(file.sql).toBe(await read(`packages/web/chess/migrations/${file.file}`))
    }
  })
})

describe("package boundaries", () => {
  test("package source and scripts do not import across packages by relative path", async () => {
    const violations: Array<string> = []
    for (const pkg of await workspacePackages()) {
      for (const pattern of [`${pkg}/src/**/*.{ts,tsx}`, `${pkg}/scripts/**/*.ts`, `${pkg}/vite*.config.ts`]) {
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

  test("nested web, cli, platform, and harness packages keep strict dependency and runtime isolation", async () => {
    const platformDeps = manifestDependencies(await readJson("packages/platform/package.json"))
    const harnessDeps = manifestDependencies(await readJson("packages/harness/package.json"))
    const acpDeps = manifestDependencies(await readJson("packages/acp/package.json"))
    const cliDeps = manifestDependencies(await readJson("packages/cli/package.json"))
    const sharedDeps = manifestDependencies(await readJson("packages/web/shared/package.json"))
    const backendDeps = manifestDependencies(await readJson("packages/web/backend/package.json"))
    const clientDeps = manifestDependencies(await readJson("packages/web/client/package.json"))

    // packages/platform has zero dependency on any other workspace package
    for (const dep of platformDeps) {
      expect(dep.startsWith("@ashe-agent/")).toBe(false)
    }

    // packages/acp, packages/cli, and packages/web/* never depend on @ashe-agent/harness
    for (const deps of [acpDeps, cliDeps, sharedDeps, backendDeps, clientDeps]) {
      expect(deps).not.toContain("@ashe-agent/harness")
    }

    // packages/acp stays decoupled from CLI and web packages
    for (const forbidden of ["@ashe-agent/cli", "@ashe-agent/web-shared", "@ashe-agent/web-backend", "@ashe-agent/web-client"]) {
      expect(acpDeps).not.toContain(forbidden)
    }

    // packages/harness never depends on acp, cli, or web packages
    for (const forbidden of ["@ashe-agent/acp", "@ashe-agent/cli", "@ashe-agent/web-shared", "@ashe-agent/web-backend", "@ashe-agent/web-client"]) {
      expect(harnessDeps).not.toContain(forbidden)
    }

    const forbiddenUi = ["react", "react-dom", "vite", "@vitejs/plugin-react", "@tailwindcss/vite", "tailwindcss", "happy-dom", "@types/react", "@types/react-dom"]
    for (const name of [...forbiddenUi, "@ashe-agent/harness", "@ashe-agent/web-backend", "@ashe-agent/web-client"]) {
      expect(sharedDeps).not.toContain(name)
    }
    for (const name of [...forbiddenUi, "@ashe-agent/web-client"]) {
      expect(backendDeps).not.toContain(name)
    }
    for (const name of ["@ashe-agent/harness", "@ashe-agent/web-backend"]) {
      expect(clientDeps).not.toContain(name)
    }

    const clientForbiddenImports: Array<string> = []
    for (const pattern of [
      "packages/web/client/src/**/*.{ts,tsx}",
      "packages/web/client/scripts/**/*.ts",
      "packages/web/client/test/**/*.{ts,tsx}",
    ]) {
      for await (const path of new Glob(pattern).scan(root)) {
        const text = await read(path)
        if (/["'](?:bun:sqlite|@ashe-agent\/harness(?:\/[^"']*)?|@ashe-agent\/web-backend(?:\/[^"']*)?)["']/.test(text)) {
          clientForbiddenImports.push(path)
        }
      }
    }
    expect(clientForbiddenImports).toEqual([])

    const nonHarnessImportsOfHarness: Array<string> = []
    for (const pattern of [
      "packages/acp/src/**/*.ts",
      "packages/cli/src/**/*.ts",
      "packages/web/backend/src/**/*.ts",
      "packages/web/shared/src/**/*.ts",
    ]) {
      for await (const path of new Glob(pattern).scan(root)) {
        const text = await read(path)
        if (/["']@ashe-agent\/harness(?:\/[^"']*)?["']/.test(text)) nonHarnessImportsOfHarness.push(path)
      }
    }
    expect(nonHarnessImportsOfHarness).toEqual([])

    const sharedForbiddenImports: Array<string> = []
    for await (const path of new Glob("packages/web/shared/src/**/*.ts").scan(root)) {
      const text = await read(path)
      if (/["']bun:[^"']+["']/.test(text)) sharedForbiddenImports.push(path)
    }
    expect(sharedForbiddenImports).toEqual([])

    const harnessCatalogText = await read("packages/harness/src/inputs/catalog.ts")
    const harnessSignalsText = await read("packages/harness/src/telemetry/signals.ts")
    expect(harnessCatalogText).not.toMatch(/\b(?:devWeb|webServe|webMigrate|webDb|webStateDir|cliServerUrl|artifactBundleWallMs)\b/)
    expect(harnessSignalsText).not.toMatch(/["'](?:web\.|ashe_agent\.artifact\.)/)
  })

  test("packages/harness contains zero chess runtime code, dependencies, or imports", async () => {
    const harnessDeps = manifestDependencies(await readJson("packages/harness/package.json"))
    expect(harnessDeps).not.toContain("chess.js")
    expect(harnessDeps).not.toContain("@ashe-agent/web-chess")

    const violations: Array<string> = []
    for await (const path of new Glob("packages/harness/src/**/*.{ts,tsx}").scan(root)) {
      const text = await read(path)
      if (/["'](?:chess\.js|@ashe-agent\/web-chess(?:\/[^"']*)?)["']/.test(text) || /\bstockfish\b/i.test(text) || /\bchess[-_]mentor\b/i.test(text) || /\bchess\b/i.test(text)) {
        violations.push(path)
      }
    }
    expect(violations).toEqual([])
  })

  test("packages/web/chess keeps strict shared, server, and client subpath isolation and notices", async () => {
    const chessManifest = await readJson("packages/web/chess/package.json")
    const directDeps = Object.keys((chessManifest.dependencies ?? {}) as Record<string, string>)
    const peerDeps = Object.keys((chessManifest.peerDependencies ?? {}) as Record<string, string>)
    for (const uiDep of ["react", "react-dom", "lucide-react"]) {
      expect(directDeps).not.toContain(uiDep)
      expect(peerDeps).toContain(uiDep)
    }

    const sharedViolations: Array<string> = []
    for await (const path of new Glob("packages/web/chess/src/shared/**/*.ts").scan(root)) {
      const text = await read(path)
      if (/["'](?:bun:[^"']+|node:[^"']+|react|react-dom|lucide-react)["']/.test(text)) {
        sharedViolations.push(path)
      }
    }
    expect(sharedViolations).toEqual([])

    const serverViolations: Array<string> = []
    for await (const path of new Glob("packages/web/chess/src/server/**/*.ts").scan(root)) {
      const text = await read(path)
      if (/["'](?:react|react-dom|lucide-react)["']/.test(text)) {
        serverViolations.push(path)
      }
    }
    expect(serverViolations).toEqual([])

    const clientViolations: Array<string> = []
    for await (const path of new Glob("packages/web/chess/src/client/**/*.{ts,tsx}").scan(root)) {
      const text = await read(path)
      if (/["'](?:bun:[^"']+|node:[^"']+|@ashe-agent\/harness(?:\/[^"']*)?|@ashe-agent\/web-backend(?:\/[^"']*)?)["']/.test(text)) {
        clientViolations.push(path)
      }
    }
    expect(clientViolations).toEqual([])

    expect(await read("packages/web/chess/LICENSE-chess-js")).toContain("BSD")
    expect(await read("packages/web/chess/LICENSE-chess-pieces-burnett")).toContain("Colin M.L. Burnett")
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

  test("every Vite configuration turns off .env loading", async () => {
    const configs: Array<string> = []
    for (const pattern of ["vite*.config.ts", "packages/*/vite*.config.ts", "packages/web/*/vite*.config.ts"]) {
      for await (const path of new Glob(pattern).scan(root)) configs.push(path)
    }
    expect(configs.sort()).toEqual(["packages/web/client/vite.config.ts"])
    for (const path of configs) expect(await read(path)).toMatch(/^\s*envDir: false,$/m)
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
