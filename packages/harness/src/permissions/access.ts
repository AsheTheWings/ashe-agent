import type {
  AccessRuleEntry,
  CapabilityAccess,
  EffectiveAccessAction,
  NamespaceHealth,
  SessionAccessSnapshot,
  SkillAccessItem,
  SkillAccessSummary,
  ToolNamespaceAccess,
} from "@ashe-agent/protocol"
import { UNCHECKED_CONTEXT_TOOLS } from "../context/tools.ts"
import type { Tool } from "../agent/tools.ts"
import { evaluate, EXPLICIT_ASK_PERMISSIONS, wildcard, type Action, type Rule } from "./rules.ts"

export interface ExtraPermissionDescriptor {
  readonly permission: string
  readonly explicitAsk: boolean
}

export interface DiscoveredSkillSummary {
  readonly name: string
  readonly description?: string
}

export interface SessionAccessInput {
  readonly globalRules: ReadonlyArray<Rule>
  readonly titleRules: ReadonlyArray<Rule>
  readonly sessionRules: ReadonlyArray<Rule>
  readonly tools: ReadonlyArray<Tool>
  readonly extraPermissions?: ReadonlyArray<ExtraPermissionDescriptor>
  readonly explicitAskPermissions?: ReadonlyArray<string>
  readonly skills?: ReadonlyArray<DiscoveredSkillSummary>
  readonly mcpNamespaces?: ReadonlySet<string>
  readonly mcpHealth?: (namespace: string) => NamespaceHealth | undefined
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const ruleMatchesPermission = (rulePermission: string, permission: string, explicitOnly: boolean): boolean =>
  explicitOnly ? rulePermission === permission : wildcard(rulePermission, permission)

/** Deduplicates matching rules by `(permission, pattern)` keeping the last (winning) entry in precedence order. */
const relevantRulesFor = (
  taggedRules: ReadonlyArray<AccessRuleEntry>,
  permission: string,
  explicitOnly: boolean,
): ReadonlyArray<AccessRuleEntry> => {
  const deduped: Array<AccessRuleEntry> = []
  for (const entry of taggedRules) {
    if (!ruleMatchesPermission(entry.permission, permission, explicitOnly)) continue
    const existing = deduped.findIndex(
      (candidate) => candidate.permission === entry.permission && candidate.pattern === entry.pattern,
    )
    if (existing !== -1) deduped.splice(existing, 1)
    deduped.push(entry)
  }
  return deduped
}

interface EvaluatedPermission {
  readonly effectiveAction: EffectiveAccessAction
  readonly defaultAction: Action
  readonly isOverridden: boolean
  readonly subRules: ReadonlyArray<AccessRuleEntry>
}

const evaluatePermission = (
  allRules: ReadonlyArray<Rule>,
  taggedRules: ReadonlyArray<AccessRuleEntry>,
  sessionRules: ReadonlyArray<Rule>,
  permission: string,
  explicitOnly: boolean,
): EvaluatedPermission => {
  const defaultAction = evaluate(allRules, permission, "*", explicitOnly)
  const subRules = relevantRulesFor(taggedRules, permission, explicitOnly)
  const isOverridden = sessionRules.some((rule) => ruleMatchesPermission(rule.permission, permission, explicitOnly))

  let lastWildcardIndex = -1
  for (let i = subRules.length - 1; i >= 0; i -= 1) {
    if (subRules[i]!.pattern === "*") {
      lastWildcardIndex = i
      break
    }
  }
  const hasConflictingNarrow = subRules
    .slice(lastWildcardIndex + 1)
    .some((entry) => entry.pattern !== "*" && entry.action !== defaultAction)

  return {
    effectiveAction: hasConflictingNarrow ? "mixed" : defaultAction,
    defaultAction,
    isOverridden,
    subRules,
  }
}

const mergeSubRules = (
  permissions: ReadonlyArray<{ readonly permission: string; readonly evaluated: EvaluatedPermission }>,
  includeDefaultsWhenMixed: boolean,
): ReadonlyArray<AccessRuleEntry> => {
  const merged: Array<AccessRuleEntry> = []
  for (const { permission, evaluated } of permissions) {
    const entries =
      includeDefaultsWhenMixed && evaluated.subRules.length === 0
        ? [{ permission, pattern: "*", action: evaluated.defaultAction, source: "global" as const }]
        : evaluated.subRules
    for (const entry of entries) {
      const existing = merged.findIndex(
        (candidate) => candidate.permission === entry.permission && candidate.pattern === entry.pattern,
      )
      if (existing !== -1) merged.splice(existing, 1)
      merged.push(entry)
    }
  }
  return merged
}

/**
 * Computes the effective session access inventory across tool namespaces,
 * secondary capabilities (`extraPermissions`), and discovered skills.
 */
export const computeSessionAccessSnapshot = (input: SessionAccessInput): SessionAccessSnapshot => {
  const taggedRules: Array<AccessRuleEntry> = [
    ...input.globalRules.map((rule) => ({ ...rule, source: "global" as const })),
    ...input.titleRules.map((rule) => ({ ...rule, source: "title" as const })),
    ...input.sessionRules.map((rule) => ({ ...rule, source: "session" as const })),
  ]
  const allRules: ReadonlyArray<Rule> = [...input.globalRules, ...input.titleRules, ...input.sessionRules]

  const explicitAskSet = new Set<string>([
    ...EXPLICIT_ASK_PERMISSIONS,
    ...(input.explicitAskPermissions ?? []),
    ...(input.extraPermissions ?? []).filter((entry) => entry.explicitAsk).map((entry) => entry.permission),
  ])

  // Group all registered tools (excluding internal unchecked context tools) by namespace.
  const unchecked = new Set<string>(UNCHECKED_CONTEXT_TOOLS)
  const byNamespace = new Map<string, { tools: Array<Tool>; codemode: boolean }>()
  for (const tool of input.tools) {
    if (unchecked.has(tool.spec.name)) continue
    const namespace = tool.namespace ?? tool.spec.name
    let group = byNamespace.get(namespace)
    if (group === undefined) {
      group = { tools: [], codemode: false }
      byNamespace.set(namespace, group)
    }
    group.tools.push(tool)
    if (tool.codemode === true) group.codemode = true
  }

  // Surface configured MCP servers even when disconnected or failed to connect.
  if (input.mcpNamespaces !== undefined && input.mcpHealth !== undefined) {
    for (const namespace of input.mcpNamespaces) {
      if (byNamespace.has(namespace)) continue
      const health = input.mcpHealth(namespace)
      if (health === undefined) continue
      byNamespace.set(namespace, { tools: [], codemode: true })
    }
  }

  const primaryPermissions = new Set<string>()
  const namespaces: Array<ToolNamespaceAccess> = []

  for (const namespace of [...byNamespace.keys()].sort(byCodePoint)) {
    const group = byNamespace.get(namespace)!
    const explicitPerms = new Set<string>()
    for (const tool of group.tools) {
      if (tool.permission !== null) explicitPerms.add(tool.permission)
    }
    const permissions =
      explicitPerms.size > 0
        ? [...explicitPerms].sort(byCodePoint)
        : group.tools.length > 0
          ? [...new Set(group.tools.map((tool) => tool.spec.name))].sort(byCodePoint)
          : [namespace]

    for (const perm of permissions) primaryPermissions.add(perm)

    const evaluatedPerms = permissions.map((permission) => ({
      permission,
      evaluated: evaluatePermission(allRules, taggedRules, input.sessionRules, permission, explicitAskSet.has(permission)),
    }))
    const actions = new Set(evaluatedPerms.map((entry) => entry.evaluated.effectiveAction))
    const effectiveAction: EffectiveAccessAction =
      actions.size === 1 ? [...actions][0]! : "mixed"
    const isOverridden = evaluatedPerms.some((entry) => entry.evaluated.isOverridden)
    const hasNarrowRules = evaluatedPerms.some((entry) => entry.evaluated.subRules.some((r) => r.pattern !== "*"))
    const subRules =
      effectiveAction === "mixed" || hasNarrowRules
        ? mergeSubRules(evaluatedPerms, effectiveAction === "mixed")
        : undefined
    const health = input.mcpHealth?.(namespace)

    namespaces.push({
      namespace,
      mode: group.codemode ? "codemode" : "direct",
      permissions,
      effectiveAction,
      isOverridden,
      ...(subRules !== undefined && subRules.length > 0 ? { subRules: [...subRules] } : {}),
      ...(health !== undefined ? { health } : {}),
    })
  }

  // Collect secondary capabilities from tool extraPermissions and dynamic client-tool extraPermissions.
  const capabilityMap = new Map<string, boolean>()
  for (const tool of input.tools) {
    if (unchecked.has(tool.spec.name)) continue
    for (const perm of tool.extraPermissions ?? []) {
      if (primaryPermissions.has(perm)) continue
      const current = capabilityMap.get(perm) ?? false
      capabilityMap.set(perm, current || explicitAskSet.has(perm))
    }
  }
  for (const extra of input.extraPermissions ?? []) {
    if (primaryPermissions.has(extra.permission)) continue
    const current = capabilityMap.get(extra.permission) ?? false
    capabilityMap.set(extra.permission, current || extra.explicitAsk || explicitAskSet.has(extra.permission))
  }

  const capabilities: Array<CapabilityAccess> = []
  for (const permission of [...capabilityMap.keys()].sort(byCodePoint)) {
    const explicitAsk = capabilityMap.get(permission)!
    const evaluated = evaluatePermission(allRules, taggedRules, input.sessionRules, permission, explicitAsk)
    const hasNarrowRules = evaluated.subRules.some((r) => r.pattern !== "*")
    capabilities.push({
      permission,
      explicitAsk,
      effectiveAction: evaluated.effectiveAction,
      isOverridden: evaluated.isOverridden,
      ...(evaluated.effectiveAction === "mixed" || hasNarrowRules ? { subRules: [...evaluated.subRules] } : {}),
    })
  }

  // Evaluate discovered skills against `skill` permission.
  const skillEval = evaluatePermission(allRules, taggedRules, input.sessionRules, "skill", false)
  const sortedSkills = [...(input.skills ?? [])].sort((a, b) => byCodePoint(a.name, b.name))
  const items: Array<SkillAccessItem> = sortedSkills.map((skill) => ({
    name: skill.name,
    ...(skill.description !== undefined ? { description: skill.description } : {}),
    effectiveAction: evaluate(allRules, "skill", skill.name, false),
    isOverridden: input.sessionRules.some(
      (rule) => wildcard(rule.permission, "skill") && wildcard(rule.pattern, skill.name),
    ),
  }))

  const itemActions = new Set(items.map((item) => item.effectiveAction))
  const skillsEffectiveAction: EffectiveAccessAction =
    items.length === 0
      ? skillEval.effectiveAction
      : itemActions.size === 1
        ? [...itemActions][0]!
        : "mixed"
  const skills: SkillAccessSummary = {
    effectiveAction: skillsEffectiveAction,
    isOverridden: skillEval.isOverridden || items.some((item) => item.isOverridden),
    items,
  }

  return { namespaces, capabilities, skills }
}
