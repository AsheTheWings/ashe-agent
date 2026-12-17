import { describe, expect, test } from "bun:test"
import { Redacted, Result } from "effect"
import { isAbsolutePath, platformDirs, readProtectedFile, type FileRead } from "../src/inputs/index.ts"
import { DPAPI_ENVELOPE_PREFIX } from "../src/secrets/index.ts"

describe("isAbsolutePath", () => {
  test("accepts POSIX, Windows drive, and Windows UNC paths while rejecting relative paths", () => {
    for (const valid of ["/", "/home/alice", "C:\\Users\\alice", "D:/data/file", "\\\\server\\share\\file"]) {
      expect(isAbsolutePath(valid)).toBe(true)
    }
    for (const invalid of ["", "relative/path", "./local", "../up", "C:relative", "\\single-slash"]) {
      expect(isAbsolutePath(invalid)).toBe(false)
    }
  })
})

describe("platformDirs", () => {
  test("returns app-scoped XDG directories on Linux", () => {
    const dirs = platformDirs({ HOME: "/home/alice" }, "linux")
    expect(dirs).toEqual({
      home: "/home/alice",
      configHome: "/home/alice/.config/ashe-agent",
      stateHome: "/home/alice/.local/state/ashe-agent",
      cacheHome: "/home/alice/.cache/ashe-agent",
    })
    const overridden = platformDirs(
      { HOME: "/home/alice", XDG_CONFIG_HOME: "/etc/xdg-custom", XDG_STATE_HOME: "/var/state", XDG_CACHE_HOME: "/var/cache" },
      "linux",
    )
    expect(overridden).toEqual({
      home: "/home/alice",
      configHome: "/etc/xdg-custom/ashe-agent",
      stateHome: "/var/state/ashe-agent",
      cacheHome: "/var/cache/ashe-agent",
    })
  })

  test("returns Library directories on macOS and honors XDG_* overrides", () => {
    const dirs = platformDirs({ HOME: "/Users/alice" }, "darwin")
    expect(dirs).toEqual({
      home: "/Users/alice",
      configHome: "/Users/alice/Library/Application Support/ashe-agent",
      stateHome: "/Users/alice/Library/Application Support/ashe-agent",
      cacheHome: "/Users/alice/Library/Caches/ashe-agent",
    })
    const overridden = platformDirs({ HOME: "/Users/alice", XDG_CONFIG_HOME: "/tmp/cfg" }, "darwin")
    expect(overridden.configHome).toBe("/tmp/cfg/ashe-agent")
    expect(overridden.cacheHome).toBe("/Users/alice/Library/Caches/ashe-agent")
  })

  test("returns APPDATA and LOCALAPPDATA directories on Windows", () => {
    const dirs = platformDirs(
      { USERPROFILE: "C:\\Users\\alice", APPDATA: "C:\\Users\\alice\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      "win32",
    )
    expect(dirs).toEqual({
      home: "C:\\Users\\alice",
      configHome: "C:\\Users\\alice\\AppData\\Roaming\\ashe-agent",
      stateHome: "C:\\Users\\alice\\AppData\\Local\\ashe-agent\\state",
      cacheHome: "C:\\Users\\alice\\AppData\\Local\\ashe-agent\\cache",
    })
  })
})

describe("readProtectedFile Windows ACL policy", () => {
  test("enforces Windows NTFS ACL flag and rejects unprotected files", () => {
    const good: FileRead = { kind: "ok", text: "plain-secret", mode: 0o666, aclProtected: true }
    const bad: FileRead = { kind: "ok", text: "plain-secret", mode: 0o666, aclProtected: false }
    const ok = readProtectedFile("C:\\secret", () => good, { platform: "win32" })
    expect(Result.isSuccess(ok) && Redacted.value(ok.success)).toBe("plain-secret")
    expect(Result.isFailure(readProtectedFile("C:\\secret", () => bad, { platform: "win32" }))).toBe(true)
    expect(DPAPI_ENVELOPE_PREFIX).toBe("ashe-agent-dpapi-v1:")
  })
})
