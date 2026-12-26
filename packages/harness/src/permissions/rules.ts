import type { Permission } from "../inputs/shapes.ts"

export type Action = "allow" | "ask" | "deny"

/** One rule: calls under a permission name whose subject matches a pattern get an action. */
export interface Rule {
  readonly permission: string
  readonly pattern: string
  readonly action: Action
}

/** What a tool call asks permission for: subjects under one name, and the patterns an `always` grants. */
export interface PermissionCheck {
  readonly permission: string
  readonly subjects: ReadonlyArray<string>
  readonly patterns: ReadonlyArray<string>
  /** When true, unmatched subjects default to `ask` and ignore catch-all wildcard permission names. */
  readonly explicitAsk?: boolean
}

/** `~` or `$HOME` at a pattern's start, followed by its end or a slash, becomes the home directory. */
export const expandHome = (pattern: string, home: string) =>
  pattern.replace(/^(~|\$HOME)(?=\/|$)/, home)

/** The rules of a `permission` value in opencode's shape, in the order it lists them. */
export const compileRules = (permission: Permission, home: string): ReadonlyArray<Rule> => {
  if (typeof permission === "string") return [{ permission: "*", pattern: "*", action: permission }]
  return Object.entries(permission).flatMap(([name, value]) =>
    typeof value === "string"
      ? [{ permission: name, pattern: "*", action: value }]
      : Object.entries(value).map(([pattern, action]) => ({ permission: name, pattern: expandHome(pattern, home), action })),
  )
}

/** Whether `value` matches `pattern`, where `*` matches any characters, `?` one character, and the rest is literal. */
export const wildcard = (pattern: string, value: string): boolean => {
  const p = [...pattern]
  const v = [...value]
  let pi = 0
  let vi = 0
  let starPi = -1
  let starVi = 0
  while (vi < v.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === v[vi])) {
      pi += 1
      vi += 1
    } else if (pi < p.length && p[pi] === "*") {
      starPi = pi
      starVi = vi
      pi += 1
    } else if (starPi !== -1) {
      pi = starPi + 1
      starVi += 1
      vi = starVi
    } else {
      return false
    }
  }
  while (pi < p.length && p[pi] === "*") pi += 1
  return pi === p.length
}

/** Whether two `*`/`?` wildcard patterns can match at least one common string. */
export const wildcardsIntersect = (left: string, right: string): boolean => {
  const a = [...left]
  const b = [...right]
  const m = a.length
  const n = b.length
  let next = new Uint8Array(n + 1)
  next[n] = 1
  for (let j = n - 1; j >= 0; j -= 1) {
    next[j] = b[j] === "*" && next[j + 1] === 1 ? 1 : 0
  }
  for (let i = m - 1; i >= 0; i -= 1) {
    const curr = new Uint8Array(n + 1)
    curr[n] = a[i] === "*" && next[n] === 1 ? 1 : 0
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === "*") {
        curr[j] = next[j] === 1 || curr[j + 1] === 1 ? 1 : 0
      } else if (b[j] === "*") {
        curr[j] = curr[j + 1] === 1 || next[j] === 1 ? 1 : 0
      } else if (a[i] === "?" || b[j] === "?" || a[i] === b[j]) {
        curr[j] = next[j + 1] === 1 ? 1 : 0
      }
    }
    next = curr
  }
  return next[0] === 1
}

/** Permissions whose unmatched default is `ask` and that ignore catch-all wildcard permission names. */
export const EXPLICIT_ASK_PERMISSIONS: ReadonlyArray<string> = []

const isExplicitAskPermission = (permission: string): boolean => EXPLICIT_ASK_PERMISSIONS.includes(permission)

/** The action the last rule matching the name and subject gives, or `ask` for explicit-ask permissions, else `allow`. */
export const evaluate = (
  rules: ReadonlyArray<Rule>,
  permission: string,
  subject: string,
  explicitAsk = false,
): Action => {
  const explicitOnly = explicitAsk || isExplicitAskPermission(permission)
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = rules[index]!
    const permissionMatches = explicitOnly ? rule.permission === permission : wildcard(rule.permission, permission)
    if (permissionMatches && wildcard(rule.pattern, subject)) return rule.action
  }
  return explicitOnly ? "ask" : "allow"
}

/**
 * Whether the rules deny every call under `permission`: the last rule
 * matching the name, whatever its pattern, is a `deny` for the pattern `*`.
 * A later narrower rule for the name keeps it allowed.
 */
export const whollyDenied = (
  rules: ReadonlyArray<Rule>,
  permission: string,
  explicitAsk = false,
): boolean => {
  const explicitOnly = explicitAsk || isExplicitAskPermission(permission)
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = rules[index]!
    const permissionMatches = explicitOnly ? rule.permission === permission : wildcard(rule.permission, permission)
    if (permissionMatches) return rule.pattern === "*" && rule.action === "deny"
  }
  return false
}

export type Decision =
  | { readonly action: "allow" }
  | { readonly action: "deny"; readonly denied: ReadonlyArray<string> }
  | { readonly action: "ask"; readonly asked: ReadonlyArray<string> }

/**
 * Decides a call per subject, then as a whole: any denied subject refuses
 * the call, else any asked subject raises one request naming them, else it
 * runs. A call with no subject is decided for `*`.
 */
export const decide = (rules: ReadonlyArray<Rule>, check: Omit<PermissionCheck, "patterns">): Decision => {
  const subjects = check.subjects.length === 0 ? ["*"] : check.subjects
  const explicitAsk = check.explicitAsk === true
  const actions = subjects.map((subject) => ({
    subject,
    action: evaluate(rules, check.permission, subject, explicitAsk),
  }))
  const denied = actions.filter((entry) => entry.action === "deny").map((entry) => entry.subject)
  if (denied.length > 0) return { action: "deny", denied }
  const asked = actions.filter((entry) => entry.action === "ask").map((entry) => entry.subject)
  if (asked.length > 0) return { action: "ask", asked }
  return { action: "allow" }
}

/** One resolved effective rule after base rules and persisted grants are merged. */
export interface EffectiveRule {
  readonly permission: string
  readonly pattern: string
  readonly action: Action
  readonly granted: boolean
}

/**
 * Resolves base permission rules with persisted session grants so grants
 * update matching `(permission, pattern)` base rules in place rather than
 * appearing as a separate layer. If a later rule would shadow an in-place
 * grant update, the granted rule moves to the end so evaluation order stays
 * exact. An empty effective policy defaults to allowing `*` / `*`.
 */
export const resolveEffectiveRules = (
  baseRules: ReadonlyArray<Rule>,
  grants: ReadonlyArray<{ readonly permission: string; readonly pattern: string; readonly action?: Action }>,
  extraExplicitAskPermissions: ReadonlyArray<string> = [],
): ReadonlyArray<EffectiveRule> => {
  const effective: Array<EffectiveRule> = []
  for (const rule of baseRules) {
    const existing = effective.findIndex(
      (entry) => entry.permission === rule.permission && entry.pattern === rule.pattern,
    )
    if (existing !== -1) effective.splice(existing, 1)
    effective.push({ permission: rule.permission, pattern: rule.pattern, action: rule.action, granted: false })
  }
  for (const grant of grants) {
    const grantAction: Action = grant.action ?? "allow"
    const existing = effective.findIndex(
      (entry) => entry.permission === grant.permission && entry.pattern === grant.pattern,
    )
    if (existing !== -1) {
      const shadowedByLater = effective
        .slice(existing + 1)
        .some(
          (later) =>
            later.action !== grantAction &&
            wildcardsIntersect(later.permission, grant.permission) &&
            wildcardsIntersect(later.pattern, grant.pattern),
        )
      if (!shadowedByLater) {
        effective[existing] = {
          permission: grant.permission,
          pattern: grant.pattern,
          action: grantAction,
          granted: true,
        }
        continue
      }
      effective.splice(existing, 1)
    }
    effective.push({ permission: grant.permission, pattern: grant.pattern, action: grantAction, granted: true })
  }
  if (effective.length === 0) {
    effective.push({ permission: "*", pattern: "*", action: "allow", granted: false })
  }
  const explicitAskPermissions = [...new Set([...EXPLICIT_ASK_PERMISSIONS, ...extraExplicitAskPermissions])]
  for (const permission of explicitAskPermissions) {
    const hasWildcardRule = effective.some((entry) => entry.permission === permission && entry.pattern === "*")
    if (!hasWildcardRule) {
      const firstSpecific = effective.findIndex((entry) => entry.permission === permission)
      const defaultEntry: EffectiveRule = { permission, pattern: "*", action: "ask", granted: false }
      if (firstSpecific === -1) effective.push(defaultEntry)
      else effective.splice(firstSpecific, 0, defaultEntry)
    }
  }
  return effective
}

/** A call the rules deny; the model is told so, and the call never runs. */
export class PermissionDenied extends Error {
  constructor(readonly subjects: ReadonlyArray<string>) {
    super("denied by configuration")
  }
}

/** A call the owner rejected: without a message the turn ends, with one the model gets it and goes on. */
export class PermissionRejected extends Error {
  constructor(readonly reason: string | undefined) {
    super(reason ?? "rejected")
  }
}
