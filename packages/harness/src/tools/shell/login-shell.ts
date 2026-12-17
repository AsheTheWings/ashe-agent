import { existsSync } from "node:fs"
import { userInfo } from "node:os"

/** The shell a command runs in when the user database names none. */
export const FALLBACK_SHELL = "/bin/sh"
export const FALLBACK_DARWIN_SHELL = "/bin/zsh"
export const FALLBACK_WINDOWS_SHELL = "cmd.exe"

/** Basenames of non-login shells that refuse to run commands. */
const NON_LOGIN_SHELLS = new Set(["nologin", "false"])

/**
 * The login shell in a `passwd` entry, `name:password:uid:gid:gecos:home:shell`,
 * or null when the entry names no usable absolute path there.
 */
export const shellOfPasswdEntry = (entry: string): string | null => {
  const fields = entry.trim().split(":")
  if (fields.length !== 7) return null
  const shell = fields[6]!
  if (!shell.startsWith("/")) return null
  const name = shell.slice(shell.lastIndexOf("/") + 1)
  return name === "" || NON_LOGIN_SHELLS.has(name) ? null : shell
}

/** Parses `UserShell: /bin/zsh` output from macOS `dscl . -read /Users/<user> UserShell`. */
export const shellOfDsclOutput = (output: string): string | null => {
  const match = /UserShell:\s*(\S+)/.exec(output)
  if (match === null) return null
  const shell = match[1]!
  if (!shell.startsWith("/")) return null
  const name = shell.slice(shell.lastIndexOf("/") + 1)
  return name === "" || NON_LOGIN_SHELLS.has(name) ? null : shell
}

export interface LoginShellDeps {
  readonly platform?: NodeJS.Platform
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly which?: (cmd: string) => string | null
  readonly spawnSync?: (argv: Array<string>) => { readonly exitCode: number; readonly stdout: string }
  readonly fileExists?: (path: string) => boolean
  readonly userInfo?: () => { readonly username: string; readonly shell: string | null }
}

const defaultSpawn = (argv: Array<string>) => {
  const lookup = Bun.spawnSync(argv, { stdin: "ignore", stderr: "ignore" })
  return { exitCode: lookup.exitCode, stdout: lookup.stdout.toString() }
}

/**
 * Resolves the user's shell per OS:
 * - Linux: `getent passwd <uid>` -> `/bin/sh`.
 * - macOS: `dscl . -read /Users/<username> UserShell` -> `userInfo().shell` -> `/bin/zsh` or `/bin/sh`.
 * - Windows: `pwsh.exe` -> `powershell.exe` -> `COMSPEC` -> `cmd.exe`.
 */
export const loginShell = (uid: number, deps: LoginShellDeps = {}): string => {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const which = deps.which ?? ((cmd: string) => Bun.which(cmd))
  const run = deps.spawnSync ?? defaultSpawn
  const fileExists = deps.fileExists ?? existsSync
  const readUser = deps.userInfo ?? (() => userInfo())

  if (platform === "win32") {
    const pwsh = which("pwsh.exe") ?? which("pwsh")
    if (pwsh !== null) return pwsh
    const powershell = which("powershell.exe") ?? which("powershell")
    if (powershell !== null) return powershell
    const comspec = env.COMSPEC?.trim()
    return comspec && comspec.length > 0 ? comspec : FALLBACK_WINDOWS_SHELL
  }

  if (platform === "darwin") {
    try {
      const info = readUser()
      if (info.username) {
        const lookup = run(["dscl", ".", "-read", `/Users/${info.username}`, "UserShell"])
        if (lookup.exitCode === 0) {
          const dsclShell = shellOfDsclOutput(lookup.stdout)
          if (dsclShell !== null) return dsclShell
        }
      }
      if (info.shell && info.shell.startsWith("/")) {
        const name = info.shell.slice(info.shell.lastIndexOf("/") + 1)
        if (name !== "" && !NON_LOGIN_SHELLS.has(name)) return info.shell
      }
    } catch {}
    return fileExists(FALLBACK_DARWIN_SHELL) ? FALLBACK_DARWIN_SHELL : FALLBACK_SHELL
  }

  try {
    const lookup = run(["getent", "passwd", String(uid)])
    if (lookup.exitCode !== 0) return FALLBACK_SHELL
    return shellOfPasswdEntry(lookup.stdout.split("\n")[0] ?? "") ?? FALLBACK_SHELL
  } catch {
    return FALLBACK_SHELL
  }
}
