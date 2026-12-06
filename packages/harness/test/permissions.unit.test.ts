import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Permission } from "../src/inputs/shapes.ts"
import { resolvePath, type PathLookup } from "../src/permissions/paths.ts"
import { compileRules, decide, evaluate, resolveEffectiveRules, wildcard } from "../src/permissions/rules.ts"

const home = "/home/owner"

describe("permission matching", () => {
  test("`*` matches any characters, `?` one, and everything else is literal", () => {
    expect(wildcard("git *", "git status --short")).toBe(true)
    expect(wildcard("git *", "git")).toBe(false)
    expect(wildcard("*", "")).toBe(true)
    expect(wildcard("a?c", "abc")).toBe(true)
    expect(wildcard("a?c", "ac")).toBe(false)
    expect(wildcard("*.env", "/p/.env")).toBe(true)
    expect(wildcard("(a).[b]+$", "(a).[b]+$")).toBe(true)
    expect(wildcard("a.c", "abc")).toBe(false)
    expect(wildcard("rm *", "rm -rf /\nls")).toBe(true)
  })

  test("`~` and `$HOME` at a pattern's start expand to the home directory", () => {
    const rules = compileRules({ read: { "~/secrets/*": "deny", "$HOME": "ask", "a~/*": "deny" } }, home)
    expect(rules.map((rule) => rule.pattern)).toEqual(["/home/owner/secrets/*", "/home/owner", "a~/*"])
    expect(evaluate(rules, "read", "/home/owner/secrets/key")).toBe("deny")
    expect(evaluate(rules, "read", "/home/owner")).toBe("ask")
    expect(compileRules({ read: { "~user/*": "deny" } }, home)[0]!.pattern).toBe("~user/*")
  })

  test("the last matching rule decides, and a call no rule matches is allowed", () => {
    const rules = compileRules({ "*": "ask", shell: { "*": "deny", "git *": "allow" } }, home)
    expect(evaluate(rules, "shell", "git log")).toBe("allow")
    expect(evaluate(rules, "shell", "rm x")).toBe("deny")
    expect(evaluate(rules, "read", "/x")).toBe("ask")
    expect(evaluate(compileRules({}, home), "shell", "rm x")).toBe("allow")
    expect(evaluate(compileRules({ shell: { "git *": "deny" } }, home), "shell", "ls")).toBe("allow")
    expect(evaluate(compileRules("deny", home), "anything", "x")).toBe("deny")
  })

  test("malformed permission values are refused", () => {
    const decode = Schema.decodeUnknownExit(Permission)
    for (const value of ["allowed", 1, null, ["allow"], { shell: "maybe" }, { shell: { "*": "yes" } }, { shell: { "*": { x: "allow" } } }]) {
      expect(decode(value)._tag).toBe("Failure")
    }
    for (const value of ["ask", {}, { shell: "deny" }, { shell: { "git *": "allow" } }]) expect(decode(value)._tag).toBe("Success")
  })
})

describe("layered and multi-subject decisions", () => {
  test("session grants come after agent rules, which come after global rules", () => {
    const global = compileRules({ edit: { "*": "deny" } }, home)
    const agent = compileRules({ edit: { "/p/*": "ask" } }, home)
    const grants = [{ permission: "edit", pattern: "/p/a", action: "allow" as const }]
    expect(evaluate([...global, ...agent, ...grants], "edit", "/p/a")).toBe("allow")
    expect(evaluate([...global, ...agent, ...grants], "edit", "/p/b")).toBe("ask")
    expect(evaluate([...global, ...agent, ...grants], "edit", "/q")).toBe("deny")
    expect(evaluate([...agent, ...global], "edit", "/p/b")).toBe("deny")
  })

  test("given paths are normalized against the working directory, following links before `..`", () => {
    // An in-memory filesystem: `/w`, `/w/b`, `/o`, `/o/t`, a link `/w/l` to `/o/t`, and a dangling link `/w/d` to `../n`.
    const lookup: PathLookup = (path) => {
      if (path === "/w/l") return { kind: "real", path: "/o/t" }
      if (path === "/w/d") return { kind: "dangling", target: "../n" }
      return ["/w", "/w/b", "/o", "/o/t"].includes(path) ? { kind: "real", path } : { kind: "absent" }
    }
    expect(resolvePath("a/../b/./c", "/w", lookup)).toBe("/w/b/c")
    expect(resolvePath("/w//b/", "/x", lookup)).toBe("/w/b")
    expect(resolvePath("..", "/w/b", lookup)).toBe("/w")
    expect(resolvePath("l/../a", "/w", lookup)).toBe("/o/a")
    expect(resolvePath("new/../l/x", "/w", lookup)).toBe("/o/t/x")
    expect(resolvePath("d/x", "/w", lookup)).toBe("/n/x")
  })

  test("any denied subject refuses the call, else asked subjects raise one request, else it runs", () => {
    const rules = compileRules({ read: { "*.env": "deny", "/p/private/*": "ask" }, web: { "https://ask.test/*": "ask" } }, home)
    expect(decide(rules, { permission: "read", subjects: ["/p/a", "/p/b"] })).toEqual({ action: "allow" })
    expect(decide(rules, { permission: "read", subjects: ["/p/a", "/p/private/x", "/p/private/y"] })).toEqual({
      action: "ask",
      asked: ["/p/private/x", "/p/private/y"],
    })
    expect(decide(rules, { permission: "read", subjects: ["/p/private/x", "/p/.env", "/p/a"] })).toEqual({ action: "deny", denied: ["/p/.env"] })
    expect(decide(rules, { permission: "web", subjects: ["https://ok.test/", "https://ask.test/a"] })).toEqual({
      action: "ask",
      asked: ["https://ask.test/a"],
    })
    expect(decide(compileRules({ execute: "ask" }, home), { permission: "execute", subjects: [] })).toEqual({ action: "ask", asked: ["*"] })
  })

  test("resolved effective rules merge grants into matching base rules in place", () => {
    const base = compileRules({ "*": "ask", read: { "*": "allow" }, shell: { "git status": "ask" } }, home)
    const resolved = resolveEffectiveRules(base, [
      { permission: "shell", pattern: "git status" },
      { permission: "web", pattern: "https://example.com/*" },
    ])
    expect(resolved).toEqual([
      { permission: "*", pattern: "*", action: "ask", granted: false },
      { permission: "read", pattern: "*", action: "allow", granted: false },
      { permission: "shell", pattern: "git status", action: "allow", granted: true },
      { permission: "web", pattern: "https://example.com/*", action: "allow", granted: true },
      { permission: "artifact_network", pattern: "*", action: "ask", granted: false },
    ])
    expect(resolveEffectiveRules([], [])).toEqual([
      { permission: "*", pattern: "*", action: "allow", granted: false },
      { permission: "artifact_network", pattern: "*", action: "ask", granted: false },
    ])
  })

  test("artifact_network defaults to ask even under wildcard allow rules and only honors explicit artifact_network rules", () => {
    const allowAll = compileRules({ "*": "allow" }, home)
    expect(evaluate(allowAll, "artifact", "create")).toBe("allow")
    expect(evaluate(allowAll, "artifact_network", "https://api.open-meteo.com")).toBe("ask")
    expect(evaluate([], "artifact_network", "https://api.open-meteo.com")).toBe("ask")

    const explicitAllow = compileRules(
      { "*": "allow", artifact_network: { "https://api.open-meteo.com": "allow" } },
      home,
    )
    expect(evaluate(explicitAllow, "artifact_network", "https://api.open-meteo.com")).toBe("allow")
    expect(evaluate(explicitAllow, "artifact_network", "https://other.example")).toBe("ask")

    const explicitDeny = compileRules({ artifact_network: "deny" }, home)
    expect(evaluate(explicitDeny, "artifact_network", "https://api.open-meteo.com")).toBe("deny")
    expect(resolveEffectiveRules(explicitDeny, [])).toEqual([
      { permission: "artifact_network", pattern: "*", action: "deny", granted: false },
    ])
    expect(
      resolveEffectiveRules(allowAll, [{ permission: "artifact_network", pattern: "https://api.open-meteo.com" }]),
    ).toEqual([
      { permission: "*", pattern: "*", action: "allow", granted: false },
      { permission: "artifact_network", pattern: "*", action: "ask", granted: false },
      { permission: "artifact_network", pattern: "https://api.open-meteo.com", action: "allow", granted: true },
    ])
  })

  test("resolved effective rules move a granted rule to the end when a later non-allow rule overlaps it", () => {
    const baseNarrower = compileRules({ shell: { "*": "ask", "rm *": "deny" } }, home)
    const grantsBroad = [{ permission: "shell", pattern: "*" }]
    const resolvedBroad = resolveEffectiveRules(baseNarrower, grantsBroad)
    expect(resolvedBroad).toEqual([
      { permission: "shell", pattern: "rm *", action: "deny", granted: false },
      { permission: "shell", pattern: "*", action: "allow", granted: true },
      { permission: "artifact_network", pattern: "*", action: "ask", granted: false },
    ])
    const layeredBroad = [...baseNarrower, ...grantsBroad.map((grant) => ({ ...grant, action: "allow" as const }))]
    for (const subject of ["rm -rf /", "git status", "ls"]) {
      expect(evaluate(resolvedBroad, "shell", subject)).toBe(evaluate(layeredBroad, "shell", subject))
    }

    const basePartial = compileRules({ shell: { "git *": "ask", "* --force": "deny", "ls *": "ask" } }, home)
    const grantsPartial = [{ permission: "shell", pattern: "git *" }]
    const resolvedPartial = resolveEffectiveRules(basePartial, grantsPartial)
    expect(resolvedPartial).toEqual([
      { permission: "shell", pattern: "* --force", action: "deny", granted: false },
      { permission: "shell", pattern: "ls *", action: "ask", granted: false },
      { permission: "shell", pattern: "git *", action: "allow", granted: true },
      { permission: "artifact_network", pattern: "*", action: "ask", granted: false },
    ])
    const layeredPartial = [...basePartial, ...grantsPartial.map((grant) => ({ ...grant, action: "allow" as const }))]
    for (const subject of ["git push --force", "git status", "rm --force", "ls -la"]) {
      expect(evaluate(resolvedPartial, "shell", subject)).toBe(evaluate(layeredPartial, "shell", subject))
    }

    // A later allow rule or a non-overlapping later deny rule does not move the grant out of place.
    const baseNonShadowed = compileRules({ shell: { "git *": "ask", "git status": "allow", "rm *": "deny" } }, home)
    const resolvedNonShadowed = resolveEffectiveRules(baseNonShadowed, [{ permission: "shell", pattern: "git *" }])
    expect(resolvedNonShadowed).toEqual([
      { permission: "shell", pattern: "git *", action: "allow", granted: true },
      { permission: "shell", pattern: "git status", action: "allow", granted: false },
      { permission: "shell", pattern: "rm *", action: "deny", granted: false },
      { permission: "artifact_network", pattern: "*", action: "ask", granted: false },
    ])
  })

  test("wildcard matches newlines, code points, and repeated stars without backtracking stalls", () => {
    expect(wildcard("a?c", "a😀c")).toBe(true)
    expect(wildcard("a*c", "a\nb\nc")).toBe(true)
    const pattern = "*a".repeat(30) + "b"
    const value = "a".repeat(60)
    const start = performance.now()
    expect(wildcard(pattern, value)).toBe(false)
    expect(performance.now() - start).toBeLessThan(100)
  })
})
