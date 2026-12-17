import { describe, expect, test } from "bun:test"
import { loginShell, shellOfDsclOutput } from "../src/tools/shell/login-shell.ts"
import { parsePsMembers, psMembers } from "../src/tools/shell/groups.ts"
import { buildWindowsShellArgv, buildWindowsShellScript } from "../src/tools/shell/processes.ts"
import { verifyWorkerLimits } from "../src/worker/limits.ts"

describe("cross-OS loginShell and shell helpers", () => {
  test("resolves macOS shell via dscl then userInfo then /bin/zsh", () => {
    expect(shellOfDsclOutput("UserShell: /opt/homebrew/bin/fish\n")).toBe("/opt/homebrew/bin/fish")
    expect(shellOfDsclOutput("UserShell: /usr/bin/false\n")).toBeNull()
    expect(
      loginShell(501, {
        platform: "darwin",
        userInfo: () => ({ username: "alice", shell: "/bin/bash" }),
        spawnSync: () => ({ exitCode: 0, stdout: "UserShell: /bin/zsh\n" }),
      }),
    ).toBe("/bin/zsh")
    expect(
      loginShell(501, {
        platform: "darwin",
        userInfo: () => ({ username: "alice", shell: null }),
        spawnSync: () => ({ exitCode: 1, stdout: "" }),
        fileExists: (p) => p === "/bin/zsh",
      }),
    ).toBe("/bin/zsh")
  })

  test("resolves Windows shell preference pwsh -> powershell -> COMSPEC", () => {
    expect(
      loginShell(0, {
        platform: "win32",
        which: (cmd) => (cmd === "pwsh.exe" ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : null),
      }),
    ).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
    expect(
      loginShell(0, {
        platform: "win32",
        which: (cmd) => (cmd === "powershell.exe" ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" : null),
      }),
    ).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    expect(
      loginShell(0, {
        platform: "win32",
        which: () => null,
        env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
      }),
    ).toBe("C:\\Windows\\System32\\cmd.exe")
  })

  test("builds Windows shell argv, envFile wrappers, and queries macOS BSD ps -ax -o pid=,pgid=", () => {
    expect(buildWindowsShellArgv("C:\\pwsh.exe", "echo hi")).toEqual(["C:\\pwsh.exe", "-NoProfile", "-Command", "echo hi"])
    expect(buildWindowsShellArgv("C:\\Windows\\System32\\cmd.exe", "echo hi")).toEqual([
      "C:\\Windows\\System32\\cmd.exe",
      "/d",
      "/s",
      "/c",
      "echo hi",
    ])
    expect(buildWindowsShellScript("C:\\pwsh.exe", "echo hi", null)).toBe("echo hi")
    expect(buildWindowsShellScript("C:\\pwsh.exe", "echo hi", "C:\\env's.ps1")).toBe(
      ". 'C:\\env''s.ps1'; if (-not $?) { exit 126 }\necho hi",
    )
    expect(buildWindowsShellScript("C:\\Windows\\System32\\cmd.exe", "echo hi", "C:\\env.cmd")).toBe(
      '(call "C:\\env.cmd" || exit /b 126) && echo hi',
    )
    expect(parsePsMembers("  101 100\n  102 100\n  200 200\n", 100)).toEqual([
      { pid: 101, start: "" },
      { pid: 102, start: "" },
    ])

    const seenArgv: Array<ReadonlyArray<string>> = []
    const found = psMembers(100, (argv) => {
      seenArgv.push(argv)
      return { exitCode: 0, stdout: "  101 100\n  102 100\n  200 200\n" }
    })
    expect(seenArgv).toEqual([["ps", "-ax", "-o", "pid=,pgid="]])
    expect(found).toEqual([
      { pid: 101, start: "" },
      { pid: 102, start: "" },
    ])
    expect(psMembers(100, () => ({ exitCode: 1, stdout: "  101 100\n" }))).toEqual([])
  })

  test("verifyWorkerLimits validates spec on non-Linux without reading /proc/self/limits", async () => {
    await expect(
      verifyWorkerLimits({ dataBytes: 1024, stackBytes: 1024, cpuSeconds: 5 }, "darwin"),
    ).resolves.toBeUndefined()
    await expect(
      verifyWorkerLimits({ dataBytes: 0, stackBytes: 1024, cpuSeconds: 5 }, "win32"),
    ).rejects.toThrow("invalid resource limit specification")
  })
})
