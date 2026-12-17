import { readFileSync, statSync } from "node:fs"
import { posix, win32 } from "node:path"
import { verifyOwnerOnlyDacl } from "../win32/index.ts"
import type { FileRead, InputsOf, ResolutionOf, Sources } from "./resolve.ts"
import { isAbsolutePath, type Profile } from "./shapes.ts"
import type { Dirs, InputCatalog } from "./types.ts"

/** Reads a file with its permission bits (and Windows NTFS DACL check), as protected files need. */
export const readDiskFile = (path: string): FileRead => {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return { kind: "error", message: "not a regular file" }
    const text = readFileSync(path, "utf8")
    if (process.platform === "win32") {
      return { kind: "ok", text, mode: stat.mode & 0o777, aclProtected: verifyOwnerOnlyDacl(path) }
    }
    return { kind: "ok", text, mode: stat.mode & 0o777 }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { kind: "absent" }
    return { kind: "error", message: code ?? "read failed" }
  }
}

const absoluteOr = (value: string | undefined, fallback: string, platform: NodeJS.Platform): string => {
  if (value === undefined) return fallback
  if (platform === "win32") return win32.isAbsolute(value) && isAbsolutePath(value) ? value : fallback
  return posix.isAbsolute(value) ? value : fallback
}

/**
 * App-scoped platform directories for `ashe-agent`:
 * - Linux: `<XDG_CONFIG_HOME|~/.config>/ashe-agent`, `<XDG_STATE_HOME|~/.local/state>/ashe-agent`, `<XDG_CACHE_HOME|~/.cache>/ashe-agent`
 * - macOS: `~/Library/Application Support/ashe-agent` and `~/Library/Caches/ashe-agent` (honoring explicit `XDG_*` overrides)
 * - Windows: `%APPDATA%\ashe-agent`, `%LOCALAPPDATA%\ashe-agent\state`, `%LOCALAPPDATA%\ashe-agent\cache`
 */
export const platformDirs = (
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Dirs => {
  if (platform === "win32") {
    const home = absoluteOr(env.USERPROFILE ?? env.HOME, "C:\\", "win32")
    const appData = absoluteOr(env.APPDATA, win32.join(home, "AppData", "Roaming"), "win32")
    const localAppData = absoluteOr(env.LOCALAPPDATA, win32.join(home, "AppData", "Local"), "win32")
    return {
      home,
      configHome: win32.join(appData, "ashe-agent"),
      stateHome: win32.join(localAppData, "ashe-agent", "state"),
      cacheHome: win32.join(localAppData, "ashe-agent", "cache"),
    }
  }
  const home = env.HOME ?? "/"
  if (platform === "darwin") {
    const appSupport = posix.join(home, "Library", "Application Support")
    const caches = posix.join(home, "Library", "Caches")
    return {
      home,
      configHome: posix.join(absoluteOr(env.XDG_CONFIG_HOME, appSupport, "darwin"), "ashe-agent"),
      stateHome: posix.join(absoluteOr(env.XDG_STATE_HOME, appSupport, "darwin"), "ashe-agent"),
      cacheHome: posix.join(absoluteOr(env.XDG_CACHE_HOME, caches, "darwin"), "ashe-agent"),
    }
  }
  return {
    home,
    configHome: posix.join(absoluteOr(env.XDG_CONFIG_HOME, posix.join(home, ".config"), platform), "ashe-agent"),
    stateHome: posix.join(absoluteOr(env.XDG_STATE_HOME, posix.join(home, ".local", "state"), platform), "ashe-agent"),
    cacheHome: posix.join(absoluteOr(env.XDG_CACHE_HOME, posix.join(home, ".cache"), platform), "ashe-agent"),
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
