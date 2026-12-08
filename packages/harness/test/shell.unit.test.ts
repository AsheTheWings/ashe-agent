import { describe, expect, test } from "bun:test"
import { shellOfPasswdEntry } from "../src/tools/shell/login-shell.ts"
import { HeadTailBuffer, truncateToTokens } from "../src/tools/shell/output.ts"
import { resolveExecYieldMs, resolveWriteYieldMs } from "../src/tools/shell/processes.ts"

const bytes = (text: string) => new TextEncoder().encode(text)

describe("shell output", () => {
  test("a head-tail buffer keeps the first and last halves of its budget and counts what fell between", () => {
    const buffer = new HeadTailBuffer(10)
    buffer.push(bytes("abc"))
    expect(buffer.text()).toBe("abc")
    buffer.push(bytes("defghijklmnop"))
    expect(buffer.omitted).toBe(6)
    expect(buffer.text()).toBe("abcde\n... 6 bytes omitted ...\nlmnop")
    const into = new HeadTailBuffer(10)
    into.push(bytes("12"))
    into.take(buffer)
    expect(buffer.empty).toBe(true)
    expect(into.retained).toBe(10)
    expect(into.text()).toMatch(/^12abc\n\.\.\. \d+ bytes omitted \.\.\.\nlmnop$/)
  })

  test("output over its token budget keeps head and tail at character boundaries around a marker", () => {
    expect(truncateToTokens("short", 10)).toEqual({ text: "short", originalTokens: null })
    const long = `${"é".repeat(30)}${"x".repeat(100)}${"ü".repeat(30)}`
    const cut = truncateToTokens(long, 10)
    expect(cut.originalTokens).toBe(Math.ceil(bytes(long).length / 4))
    const body = cut.text.slice(cut.text.indexOf("\n\n") + 2)
    expect(body).toMatch(/^é+…\d+ tokens truncated…ü+$/)
    expect(body.includes("\uFFFD")).toBe(false)
    expect(bytes(body.replace(/…\d+ tokens truncated…/, "")).length).toBeLessThanOrEqual(40)
    expect(cut.text).toStartWith(`Warning: truncated output (original token count: ${cut.originalTokens})\nTotal output lines: 1\n\n`)
  })
})

describe("login shell", () => {
  test("a passwd entry gives its last field when it is a usable absolute path", () => {
    expect(shellOfPasswdEntry("ashe:x:1000:1000:Ashe,,,:/home/ashe:/usr/bin/zsh\n")).toBe("/usr/bin/zsh")
    expect(shellOfPasswdEntry("svc:x:999:999::/var/lib/svc:")).toBeNull()
    expect(shellOfPasswdEntry("svc:x:999:999::/var/lib/svc:nologin")).toBeNull()
    expect(shellOfPasswdEntry("svc:x:999:999::/var/lib/svc:/usr/sbin/nologin")).toBeNull()
    expect(shellOfPasswdEntry("svc:x:999:999::/var/lib/svc:/sbin/nologin")).toBeNull()
    expect(shellOfPasswdEntry("svc:x:999:999::/var/lib/svc:/bin/false")).toBeNull()
    expect(shellOfPasswdEntry("svc:x:999:999::/var/lib/svc:/usr/bin/false")).toBeNull()
    expect(shellOfPasswdEntry("svc:x:999:999::/var/lib/svc:/")).toBeNull()
    expect(shellOfPasswdEntry("not an entry")).toBeNull()
  })
})

describe("shell yield bounds", () => {
  test("exec yield defaults to configured pipe wait, caps omitted TTY waits at 10 s, and clamps 250..240000 ms", () => {
    expect(resolveExecYieldMs(undefined, 30_000, false)).toBe(30_000)
    expect(resolveExecYieldMs(undefined, 60_000, false)).toBe(60_000)
    expect(resolveExecYieldMs(undefined, 30_000, true)).toBe(10_000)
    expect(resolveExecYieldMs(undefined, 2_000, true)).toBe(2_000)
    expect(resolveExecYieldMs(120_000, 30_000, true)).toBe(120_000)
    expect(resolveExecYieldMs(249, 30_000, false)).toBe(250)
    expect(resolveExecYieldMs(250, 30_000, false)).toBe(250)
    expect(resolveExecYieldMs(240_000, 30_000, false)).toBe(240_000)
    expect(resolveExecYieldMs(240_001, 30_000, false)).toBe(240_000)
    expect(resolveExecYieldMs(Number.NaN, 30_000, false)).toBe(30_000)
    expect(resolveExecYieldMs(Number.NaN, 30_000, true)).toBe(10_000)
  })

  test("write_stdin defaults empty polls to 30 s on pipes or 5 s on TTY (5..240 s), and writes to 250 ms (250..30000 ms)", () => {
    expect(resolveWriteYieldMs(undefined, "", false)).toBe(30_000)
    expect(resolveWriteYieldMs(undefined, "", true)).toBe(5_000)
    expect(resolveWriteYieldMs(0, "", false)).toBe(5_000)
    expect(resolveWriteYieldMs(4_999, "", false)).toBe(5_000)
    expect(resolveWriteYieldMs(5_000, "", false)).toBe(5_000)
    expect(resolveWriteYieldMs(120_000, "", false)).toBe(120_000)
    expect(resolveWriteYieldMs(240_000, "", false)).toBe(240_000)
    expect(resolveWriteYieldMs(300_000, "", false)).toBe(240_000)
    expect(resolveWriteYieldMs(Number.NaN, "", false)).toBe(30_000)
    expect(resolveWriteYieldMs(Number.NaN, "", true)).toBe(5_000)

    expect(resolveWriteYieldMs(undefined, "abc\n", true)).toBe(250)
    expect(resolveWriteYieldMs(undefined, "\u0003", false)).toBe(250)
    expect(resolveWriteYieldMs(0, "abc\n", true)).toBe(250)
    expect(resolveWriteYieldMs(249, "\u0003", false)).toBe(250)
    expect(resolveWriteYieldMs(30_000, "abc\n", true)).toBe(30_000)
    expect(resolveWriteYieldMs(30_001, "abc\n", true)).toBe(30_000)
    expect(resolveWriteYieldMs(Number.NaN, "abc\n", true)).toBe(250)
  })
})
