import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { dirname, join } from "node:path"

export interface AutostartCommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface AutostartEnv {
  readonly platform: NodeJS.Platform
  readonly homeDir: string
  readonly uid: number
  readonly execPath: string
  readonly execArgs: ReadonlyArray<string>
  readonly fileExists: (path: string) => boolean
  readonly writeFile: (path: string, content: string) => void
  readonly removeFile: (path: string) => void
  readonly run: (argv: ReadonlyArray<string>) => AutostartCommandResult
}

export interface AutostartStatus {
  readonly platform: NodeJS.Platform
  readonly installed: boolean
  readonly active: boolean
  readonly target: string
  readonly detail: string
}

export const SYSTEMD_SERVICE_NAME = "ashe-agent.service"
export const LAUNCHD_LABEL = "com.asheagent.daemon"
export const WINDOWS_TASK_NAME = "AsheAgentDaemon"

const defaultRun = (argv: ReadonlyArray<string>): AutostartCommandResult => {
  const proc = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "pipe" })
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  }
}

export const defaultAutostartEnv = (): AutostartEnv => ({
  platform: process.platform,
  homeDir: homedir(),
  uid: process.getuid?.() ?? userInfo().uid,
  execPath: process.execPath,
  execArgs: Bun.isStandaloneExecutable ? ["serve"] : [Bun.main, "serve"],
  fileExists: (path) => existsSync(path),
  writeFile: (path, content) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, "utf8")
  },
  removeFile: (path) => {
    rmSync(path, { force: true })
  },
  run: defaultRun,
})

const quoteSystemdArg = (arg: string): string =>
  /[\s"'\\]/.test(arg) ? `"${arg.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : arg

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")

/** Renders `~/.config/systemd/user/ashe-agent.service` for Linux user autostart. */
export const renderSystemdUnit = (execPath: string, execArgs: ReadonlyArray<string>): string => {
  const execStart = [execPath, ...execArgs].map(quoteSystemdArg).join(" ")
  return [
    "[Unit]",
    "Description=AsheAgent personal harness daemon",
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")
}

/** Renders `~/Library/LaunchAgents/com.asheagent.daemon.plist` for macOS login autostart. */
export const renderLaunchdPlist = (execPath: string, execArgs: ReadonlyArray<string>): string => {
  const argsXml = [execPath, ...execArgs].map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LAUNCHD_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argsXml,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}

/** Builds the `schtasks.exe /Create` command line for Windows current-user logon persistence. */
export const buildSchtasksCreateArgv = (execPath: string, execArgs: ReadonlyArray<string>): Array<string> => {
  const quoteWin = (s: string) => (/\s/.test(s) ? `"${s.replaceAll('"', '\\"')}"` : s)
  const taskRun = [execPath, ...execArgs].map(quoteWin).join(" ")
  return ["schtasks.exe", "/Create", "/TN", WINDOWS_TASK_NAME, "/SC", "ONLOGON", "/TR", taskRun, "/F"]
}

export const autostartTargetPath = (env: Pick<AutostartEnv, "platform" | "homeDir">): string => {
  if (env.platform === "darwin") {
    return join(env.homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)
  }
  if (env.platform === "win32") {
    return WINDOWS_TASK_NAME
  }
  return join(env.homeDir, ".config", "systemd", "user", SYSTEMD_SERVICE_NAME)
}

/** Parses `schtasks.exe /Query /FO LIST` output into an installed/active boolean pair. */
export const parseSchtasksQuery = (result: AutostartCommandResult): { readonly installed: boolean; readonly active: boolean; readonly detail: string } => {
  if (result.exitCode !== 0) {
    return { installed: false, active: false, detail: "not installed" }
  }
  const statusMatch = /^Status:\s*(.+)$/im.exec(result.stdout)
  const statusText = statusMatch?.[1]?.trim() ?? "Ready"
  return {
    installed: true,
    active: /running|ready/i.test(statusText),
    detail: statusText.toLowerCase(),
  }
}

/** Installs OS-native boot/login autostart for `ashe-agent serve`. */
export const installAutostart = (env: AutostartEnv = defaultAutostartEnv()): { readonly target: string } => {
  const target = autostartTargetPath(env)
  if (env.platform === "linux") {
    env.writeFile(target, renderSystemdUnit(env.execPath, env.execArgs))
    const reload = env.run(["systemctl", "--user", "daemon-reload"])
    if (reload.exitCode !== 0) throw new Error(`systemctl daemon-reload failed: ${reload.stderr.trim() || reload.stdout.trim()}`)
    const enable = env.run(["systemctl", "--user", "enable", "--now", SYSTEMD_SERVICE_NAME])
    if (enable.exitCode !== 0) throw new Error(`systemctl enable failed: ${enable.stderr.trim() || enable.stdout.trim()}`)
    return { target }
  }
  if (env.platform === "darwin") {
    env.writeFile(target, renderLaunchdPlist(env.execPath, env.execArgs))
    const domain = `gui/${env.uid}`
    env.run(["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`])
    const boot = env.run(["launchctl", "bootstrap", domain, target])
    if (boot.exitCode !== 0) throw new Error(`launchctl bootstrap failed: ${boot.stderr.trim() || boot.stdout.trim()}`)
    return { target }
  }
  if (env.platform === "win32") {
    const create = env.run(buildSchtasksCreateArgv(env.execPath, env.execArgs))
    if (create.exitCode !== 0) throw new Error(`schtasks /Create failed: ${create.stderr.trim() || create.stdout.trim()}`)
    return { target }
  }
  throw new Error(`autostart is unsupported on platform ${env.platform}`)
}

/** Removes OS-native boot/login autostart for `ashe-agent serve`. */
export const removeAutostart = (env: AutostartEnv = defaultAutostartEnv()): { readonly target: string } => {
  const target = autostartTargetPath(env)
  if (env.platform === "linux") {
    env.run(["systemctl", "--user", "disable", "--now", SYSTEMD_SERVICE_NAME])
    env.removeFile(target)
    env.run(["systemctl", "--user", "daemon-reload"])
    return { target }
  }
  if (env.platform === "darwin") {
    env.run(["launchctl", "bootout", `gui/${env.uid}/${LAUNCHD_LABEL}`])
    env.removeFile(target)
    return { target }
  }
  if (env.platform === "win32") {
    const del = env.run(["schtasks.exe", "/Delete", "/TN", WINDOWS_TASK_NAME, "/F"])
    if (del.exitCode !== 0 && !/cannot find|does not exist/i.test(`${del.stderr}\n${del.stdout}`)) {
      throw new Error(`schtasks /Delete failed: ${del.stderr.trim() || del.stdout.trim()}`)
    }
    return { target }
  }
  throw new Error(`autostart is unsupported on platform ${env.platform}`)
}

/** Inspects OS-native boot/login autostart status. */
export const queryAutostartStatus = (env: AutostartEnv = defaultAutostartEnv()): AutostartStatus => {
  const target = autostartTargetPath(env)
  if (env.platform === "linux") {
    const present = env.fileExists(target)
    if (!present) {
      return { platform: env.platform, installed: false, active: false, target, detail: "not installed" }
    }
    const enabled = env.run(["systemctl", "--user", "is-enabled", SYSTEMD_SERVICE_NAME])
    const active = env.run(["systemctl", "--user", "is-active", SYSTEMD_SERVICE_NAME])
    const enabledText = enabled.stdout.trim() || "disabled"
    const activeText = active.stdout.trim() || "inactive"
    return {
      platform: env.platform,
      installed: true,
      active: active.exitCode === 0 && activeText === "active",
      target,
      detail: `${enabledText}, ${activeText}`,
    }
  }
  if (env.platform === "darwin") {
    const present = env.fileExists(target)
    if (!present) {
      return { platform: env.platform, installed: false, active: false, target, detail: "not installed" }
    }
    const print = env.run(["launchctl", "print", `gui/${env.uid}/${LAUNCHD_LABEL}`])
    const running = print.exitCode === 0 && /state\s*=\s*running/i.test(print.stdout)
    return {
      platform: env.platform,
      installed: true,
      active: running,
      target,
      detail: print.exitCode === 0 ? (running ? "loaded, running" : "loaded") : "not loaded",
    }
  }
  if (env.platform === "win32") {
    const query = env.run(["schtasks.exe", "/Query", "/TN", WINDOWS_TASK_NAME, "/FO", "LIST"])
    const parsed = parseSchtasksQuery(query)
    return {
      platform: env.platform,
      installed: parsed.installed,
      active: parsed.active,
      target,
      detail: parsed.detail,
    }
  }
  return { platform: env.platform, installed: false, active: false, target, detail: `unsupported platform ${env.platform}` }
}
