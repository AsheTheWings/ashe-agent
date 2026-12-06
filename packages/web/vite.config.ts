import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, extname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"
import {
  ARTIFACT_RUNTIME_FILES,
  compileArtifactRuntimeModules,
  writeArtifactRuntimeBundle,
  type ArtifactRuntimeFile,
} from "./scripts/artifact-runtime.ts"
import {
  WEB_ARTIFACT_SANDBOX_PATH,
  buildArtifactSandboxCsp,
  buildArtifactSandboxShellHtml,
  randomSandboxNonce,
  validateArtifactSandboxAllowlist,
} from "./src/shared/artifact-sandbox-shell.ts"

const require = createRequire(import.meta.url)
const pdfJsPackageDir = dirname(require.resolve("pdfjs-dist/package.json"))

const PDFJS_ASSET_GROUPS: ReadonlyArray<{
  readonly dir: string
  readonly allow: (name: string) => boolean
}> = [
  {
    dir: "wasm",
    allow: (name) =>
      (name.endsWith(".wasm") || name.endsWith(".js")) && !name.startsWith("quickjs-eval"),
  },
  { dir: "cmaps", allow: (name) => name.endsWith(".bcmap") },
  { dir: "standard_fonts", allow: (name) => name.endsWith(".pfb") || name.endsWith(".ttf") },
  { dir: "iccs", allow: (name) => name.endsWith(".icc") },
]

const PDFJS_MIME_TYPES: Readonly<Record<string, string>> = {
  ".wasm": "application/wasm",
  ".js": "text/javascript; charset=utf-8",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
  ".icc": "application/vnd.iccprofile",
}

/** Ships and dev-serves pdfjs-dist runtime assets (JPX/JBIG2/QCMS wasm, CMaps, standard fonts, ICC profiles). */
const pdfJsAssetsPlugin = (): Plugin => {
  let outDir = "dist"
  let rootDir = fileURLToPath(new URL(".", import.meta.url))
  return {
    name: "ashe-agent-pdfjs-assets",
    configResolved(config) {
      rootDir = config.root
      outDir = config.build.outDir
    },
    configureServer(server) {
      server.middlewares.use("/pdfjs/", (req, res, next) => {
        const rawUrl = req.url?.split("?")[0] ?? ""
        let decoded: string
        try {
          decoded = decodeURIComponent(rawUrl).replace(/^\/+/, "")
        } catch {
          res.statusCode = 400
          res.end("bad request")
          return
        }
        const [groupDir, ...rest] = decoded.split("/")
        const group = PDFJS_ASSET_GROUPS.find((entry) => entry.dir === groupDir)
        if (group === undefined || rest.length !== 1 || !group.allow(rest[0]!)) {
          next()
          return
        }
        const groupRoot = resolve(pdfJsPackageDir, group.dir)
        const target = resolve(groupRoot, rest[0]!)
        if (!target.startsWith(`${groupRoot}${sep}`) || !existsSync(target) || !statSync(target).isFile()) {
          next()
          return
        }
        const mime = PDFJS_MIME_TYPES[extname(target).toLowerCase()]
        if (mime === undefined) {
          next()
          return
        }
        res.setHeader("Content-Type", mime)
        res.setHeader("Cache-Control", "no-cache")
        res.end(readFileSync(target))
      })
    },
    closeBundle() {
      const targetRoot = resolve(rootDir, outDir, "pdfjs")
      for (const group of PDFJS_ASSET_GROUPS) {
        const srcDir = join(pdfJsPackageDir, group.dir)
        if (!existsSync(srcDir)) continue
        const destDir = join(targetRoot, group.dir)
        mkdirSync(destDir, { recursive: true })
        for (const entry of readdirSync(srcDir)) {
          if (!group.allow(entry)) continue
          cpSync(join(srcDir, entry), join(destDir, entry))
        }
      }
    },
  }
}

/** Pre-bundles and dev-serves the curated browser runtime for sandboxed custom app artifacts. */
const artifactRuntimePlugin = (): Plugin => {
  let outDir = "dist"
  let rootDir = fileURLToPath(new URL(".", import.meta.url))
  let cachedDevModules: Promise<Readonly<Record<ArtifactRuntimeFile, string>>> | null = null
  return {
    name: "ashe-agent-artifact-runtime",
    configResolved(config) {
      rootDir = config.root
      outDir = config.build.outDir
    },
    configureServer(server) {
      server.middlewares.use(WEB_ARTIFACT_SANDBOX_PATH, (req, res, next) => {
        const method = (req.method ?? "GET").toUpperCase()
        if (method !== "GET" && method !== "HEAD") {
          res.statusCode = 405
          res.end("method not allowed")
          return
        }
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1")
        if (parsed.pathname !== "/" && parsed.pathname !== "") {
          next()
          return
        }
        const validated = validateArtifactSandboxAllowlist(parsed.searchParams.getAll("allow"))
        if (!validated.ok) {
          res.statusCode = 400
          res.setHeader("Content-Type", "text/plain; charset=utf-8")
          res.setHeader("Cache-Control", "no-store")
          res.end(validated.reason)
          return
        }
        const nonce = randomSandboxNonce()
        const html = buildArtifactSandboxShellHtml(nonce)
        res.statusCode = 200
        res.setHeader("Content-Type", "text/html; charset=utf-8")
        res.setHeader("Content-Security-Policy", buildArtifactSandboxCsp(nonce, validated.origins))
        res.setHeader("X-Content-Type-Options", "nosniff")
        res.setHeader("Referrer-Policy", "no-referrer")
        res.setHeader("X-Frame-Options", "SAMEORIGIN")
        res.setHeader("Cache-Control", "no-store")
        res.end(method === "HEAD" ? "" : html)
      })
      server.middlewares.use("/artifact-runtime/", (req, res, next) => {
        const raw = (req.url?.split("?")[0] ?? "").replace(/^\/+/, "")
        if (!(ARTIFACT_RUNTIME_FILES as ReadonlyArray<string>).includes(raw)) {
          next()
          return
        }
        cachedDevModules ??= compileArtifactRuntimeModules(rootDir)
        void cachedDevModules
          .then((modules) => {
            res.setHeader("Content-Type", "text/javascript; charset=utf-8")
            res.setHeader("Cache-Control", "no-cache")
            res.end(modules[raw as ArtifactRuntimeFile])
          })
          .catch((error) => {
            res.statusCode = 500
            res.end(error instanceof Error ? error.message : String(error))
          })
      })
    },
    async closeBundle() {
      await writeArtifactRuntimeBundle(rootDir, resolve(rootDir, outDir))
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfJsAssetsPlugin(), artifactRuntimePlugin()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  // Production uses the page's origin; the development entry point supplies its endpoint.
  define: { __ASHE_AGENT_DEV_SERVER_URL__: "null" },
  envDir: false,
  envPrefix: [],
  server: { host: "127.0.0.1" },
})
