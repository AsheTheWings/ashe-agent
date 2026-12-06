import { mkdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"

export const ARTIFACT_RUNTIME_FILES = [
  "react.mjs",
  "react-jsx-runtime.mjs",
  "react-dom-client.mjs",
  "lucide-react.mjs",
] as const

export type ArtifactRuntimeFile = (typeof ARTIFACT_RUNTIME_FILES)[number]

const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/

const namedExportsOf = (mod: Record<string, unknown>): ReadonlyArray<string> =>
  Object.keys(mod)
    .filter((key) => key !== "default" && IDENTIFIER_RE.test(key))
    .sort()

/**
 * Pre-bundles the curated browser-supplied runtime libraries (`react`,
 * `react/jsx-runtime`, `react-dom/client`, `lucide-react`) as pure ESM modules
 * whose shared `"react"` dependency stays external so custom app iframes load
 * exactly one React instance through their nonced import map.
 */
export const compileArtifactRuntimeModules = async (
  webRootDir: string,
): Promise<Readonly<Record<ArtifactRuntimeFile, string>>> => {
  const require = createRequire(join(webRootDir, "package.json"))
  const reactNames = namedExportsOf(require("react") as Record<string, unknown>)
  const jsxNames = namedExportsOf(require("react/jsx-runtime") as Record<string, unknown>)
  const domNames = namedExportsOf(require("react-dom/client") as Record<string, unknown>)

  const externalExactReact = {
    name: "ashe-agent-external-exact-react",
    setup(build: { onResolve: (opts: { filter: RegExp }, cb: () => { path: string; external: boolean }) => void }) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: "react", external: true }))
    },
  }

  const bundleOne = async (
    virtualName: string,
    code: string,
    externalizeReact: boolean,
  ): Promise<string> => {
    const entry = join(webRootDir, `__artifact_runtime_${virtualName}.ts`)
    const result = await Bun.build({
      entrypoints: [entry],
      files: { [entry]: code },
      target: "browser",
      format: "esm",
      minify: true,
      plugins: externalizeReact ? [externalExactReact] : [],
      define: { "process.env.NODE_ENV": '"production"' },
    })
    if (!result.success) {
      const messages = result.logs.map((log) => log.message).join("; ")
      throw new Error(`Failed to build artifact runtime module ${virtualName}: ${messages}`)
    }
    const output = result.outputs[0]
    if (output === undefined) {
      throw new Error(`Artifact runtime build for ${virtualName} produced no output`)
    }
    return await output.text()
  }

  const [reactJs, jsxJs, domJs, lucideJs] = await Promise.all([
    bundleOne(
      "react",
      `import R from "react"; export default R; export const { ${reactNames.join(", ")} } = R;`,
      false,
    ),
    bundleOne(
      "react_jsx_runtime",
      `import J from "react/jsx-runtime"; export default J; export const { ${jsxNames.join(", ")} } = J;`,
      true,
    ),
    bundleOne(
      "react_dom_client",
      `import D from "react-dom/client"; export default D; export const { ${domNames.join(", ")} } = D;`,
      true,
    ),
    bundleOne("lucide_react", `export * from "lucide-react";`, true),
  ])

  return {
    "react.mjs": reactJs,
    "react-jsx-runtime.mjs": jsxJs,
    "react-dom-client.mjs": domJs,
    "lucide-react.mjs": lucideJs,
  }
}

export const writeArtifactRuntimeBundle = async (webRootDir: string, outDir: string): Promise<void> => {
  const modules = await compileArtifactRuntimeModules(webRootDir)
  const targetDir = join(outDir, "artifact-runtime")
  mkdirSync(targetDir, { recursive: true })
  for (const name of ARTIFACT_RUNTIME_FILES) {
    writeFileSync(join(targetDir, name), modules[name], "utf8")
  }
}
