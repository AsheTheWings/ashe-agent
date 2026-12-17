import { describe, expect, test } from "bun:test"
import {
  buildSchtasksCreateArgv,
  controlEndpointFor,
  installAutostart,
  queryAutostartStatus,
  removeAutostart,
  renderLaunchdPlist,
  renderSystemdUnit,
  type AutostartEnv,
} from "../src/daemon/index.ts"

describe("daemon control endpoint naming", () => {
  test("computes POSIX Unix socket and Windows named pipe endpoints", () => {
    expect(controlEndpointFor("/var/state/ashe", "linux")).toBe("/var/state/ashe/control.sock")
    expect(controlEndpointFor("/Users/a/state", "darwin")).toBe("/Users/a/state/control.sock")
    const winPipe = controlEndpointFor("C:\\Users\\a\\AppData\\Local\\ashe-agent\\state", "win32")
    expect(winPipe).toMatch(/^\\\\\.\\pipe\\ashe-agent-[0-9a-f]{16}$/)
  })
})

describe("cross-OS autostart management", () => {
  const makeMockEnv = (platform: NodeJS.Platform, responses: Record<string, { exitCode: number; stdout: string; stderr?: string }> = {}) => {
    const files = new Map<string, string>()
    const calls: Array<ReadonlyArray<string>> = []
    const env: AutostartEnv = {
      platform,
      homeDir: platform === "win32" ? "C:\\Users\\alice" : "/home/alice",
      uid: 501,
      execPath: platform === "win32" ? "C:\\Program Files\\AsheAgent\\ashe-agent.exe" : "/usr/local/bin/ashe-agent",
      execArgs: ["serve"],
      fileExists: (p) => files.has(p),
      writeFile: (p, content) => {
        files.set(p, content)
      },
      removeFile: (p) => {
        files.delete(p)
      },
      run: (argv) => {
        calls.push(argv)
        const key = argv.slice(0, 3).join(" ")
        const matched = responses[key] ?? responses[argv.join(" ")]
        return {
          exitCode: matched?.exitCode ?? 0,
          stdout: matched?.stdout ?? "",
          stderr: matched?.stderr ?? "",
        }
      },
    }
    return { env, files, calls }
  }

  test("generates, installs, queries, and removes Linux systemd user service", () => {
    const unit = renderSystemdUnit("/usr/local/bin/ashe-agent", ["serve"])
    expect(unit).toContain("ExecStart=/usr/local/bin/ashe-agent serve")
    expect(unit).toContain("WantedBy=default.target")

    const mock = makeMockEnv("linux", {
      "systemctl --user is-enabled": { exitCode: 0, stdout: "enabled\n" },
      "systemctl --user is-active": { exitCode: 0, stdout: "active\n" },
    })
    const installed = installAutostart(mock.env)
    expect(installed.target).toBe("/home/alice/.config/systemd/user/ashe-agent.service")
    expect(mock.files.get(installed.target)).toContain("ExecStart=/usr/local/bin/ashe-agent serve")
    const status = queryAutostartStatus(mock.env)
    expect(status.installed).toBe(true)
    expect(status.active).toBe(true)
    removeAutostart(mock.env)
    expect(mock.files.has(installed.target)).toBe(false)
    expect(queryAutostartStatus(mock.env).installed).toBe(false)
  })

  test("generates, installs, queries, and removes macOS LaunchAgent plist", () => {
    const plist = renderLaunchdPlist("/usr/local/bin/ashe-agent", ["serve"])
    expect(plist).toContain("<string>com.asheagent.daemon</string>")
    expect(plist).toContain("<key>RunAtLoad</key>")

    const mock = makeMockEnv("darwin", {
      "launchctl print gui/501/com.asheagent.daemon": { exitCode: 0, stdout: "state = running\n" },
    })
    const installed = installAutostart(mock.env)
    expect(installed.target).toBe("/home/alice/Library/LaunchAgents/com.asheagent.daemon.plist")
    expect(mock.calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap")).toBe(true)
    const status = queryAutostartStatus(mock.env)
    expect(status.installed).toBe(true)
    expect(status.active).toBe(true)
    removeAutostart(mock.env)
    expect(mock.files.has(installed.target)).toBe(false)
  })

  test("generates, installs, queries, and removes Windows Scheduled Task", () => {
    const createArgv = buildSchtasksCreateArgv("C:\\Program Files\\AsheAgent\\ashe-agent.exe", ["serve"])
    expect(createArgv).toEqual([
      "schtasks.exe",
      "/Create",
      "/TN",
      "AsheAgentDaemon",
      "/SC",
      "ONLOGON",
      "/TR",
      '"C:\\Program Files\\AsheAgent\\ashe-agent.exe" serve',
      "/F",
    ])

    const mock = makeMockEnv("win32", {
      "schtasks.exe /Query /TN": { exitCode: 0, stdout: "TaskName: \\AsheAgentDaemon\nStatus:   Running\n" },
    })
    installAutostart(mock.env)
    expect(mock.calls[0]?.[0]).toBe("schtasks.exe")
    const status = queryAutostartStatus(mock.env)
    expect(status.installed).toBe(true)
    expect(status.active).toBe(true)
    removeAutostart(mock.env)
    expect(mock.calls.some((c) => c[1] === "/Delete")).toBe(true)
  })
})
