/**
 * Builds the browser client assets into `packages/web/dist`. When a 40-character
 * commit revision is given as the argument, emits `revision.txt` alongside them.
 */
import { join } from "node:path"
import { build, type Plugin } from "vite"

const revision = process.argv[2]
if (revision !== undefined && !/^[0-9a-f]{40}$/.test(revision)) {
  process.stderr.write("usage: build-client.ts [<40-character commit revision>]\n")
  process.exit(1)
}

const plugins: Array<Plugin> = revision === undefined
  ? []
  : [{
      name: "ashe-agent-revision",
      apply: "build",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "revision.txt", source: `${revision}\n` })
      },
    }]

const root = join(import.meta.dir, "..")
await build({ root, configFile: join(root, "vite.config.ts"), plugins, logLevel: "warn" })
