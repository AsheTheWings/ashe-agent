import { readFileSync, statSync } from "node:fs"
import type { FileRead, InputsOf, ResolutionOf, Sources } from "./resolve.ts"
import type { Profile } from "./shapes.ts"
import type { Dirs, InputCatalog } from "./types.ts"

/** Reads a file with its permission bits, as protected files need. */
export const readDiskFile = (path: string): FileRead => {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return { kind: "error", message: "not a regular file" }
    return { kind: "ok", text: readFileSync(path, "utf8"), mode: stat.mode & 0o777 }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { kind: "absent" }
    return { kind: "error", message: code ?? "read failed" }
  }
}

const absoluteOr = (value: string | undefined, fallback: string) =>
  value !== undefined && value.startsWith("/") ? value : fallback

/** The XDG base directories, with their fallbacks under the home directory. */
export const platformDirs = (env: Readonly<Record<string, string | undefined>>): Dirs => {
  const home = env.HOME ?? "/"
  return {
    home,
    configHome: absoluteOr(env.XDG_CONFIG_HOME, `${home}/.config`),
    stateHome: absoluteOr(env.XDG_STATE_HOME, `${home}/.local/state`),
    cacheHome: absoluteOr(env.XDG_CACHE_HOME, `${home}/.cache`),
  }
}

export const processSources = (): Sources => ({
  env: process.env,
  dirs: platformDirs(process.env),
  readFile: readDiskFile,
})

/**
 * Resolves and validates one process's inputs through its resolver, or prints
 * every problem and exits before any other work.
 */
export const loadInputsOrExitWith = <P extends string, C extends InputCatalog<P>, Pr extends P>(
  resolve: (name: Pr, sources: Sources) => ResolutionOf<C, Pr>,
  name: Pr,
  sources: Sources = processSources(),
  binaryLabel = "ashe-agent",
): { readonly profile: Profile; readonly inputs: InputsOf<C, Pr> } => {
  const resolution = resolve(name, sources)
  if (resolution.ok) return resolution
  const lines = resolution.issues.map((issue) => `  ${issue.input}: ${issue.problem}`)
  process.stderr.write(`${binaryLabel}: invalid inputs\n${lines.join("\n")}\n`)
  process.exit(2)
}
