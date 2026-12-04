import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, extname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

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

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfJsAssetsPlugin()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  // Production uses the page's origin; the development entry point supplies its endpoint.
  define: { __ASHE_AGENT_DEV_SERVER_URL__: "null" },
  envDir: false,
  envPrefix: [],
  server: { host: "127.0.0.1" },
})
