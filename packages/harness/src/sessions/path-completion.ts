/*
 * Fuzzy matching and basename-priority ranking ported from Codex CLI
 * (codex-rs/utils/fuzzy-match/src/lib.rs and codex-rs/file-search/src/snapshot.rs at b77175f92),
 * extended with path-prefix directory completion for absolute and `~/` host paths.
 */

import { lstat, readdir, readFile, stat } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import type { PathCompletionEntryKind, PathCompletionItem, PathCompletionResult } from "@ashe-agent/protocol"

const DEFAULT_LIMIT = 15
const MAX_LIMIT = 50
const MAX_WALK_ENTRIES = 10_000
const MAX_WALK_MS = 250
const WALK_CACHE_TTL_MS = 4_000
const MAX_CACHED_WORKSPACES = 16

export interface FuzzyMatchResult {
  readonly indices: ReadonlyArray<number>
  /** Lower is better (matches Codex's `fuzzy_match` convention). */
  readonly score: number
}

/**
 * Case-insensitive subsequence matcher ported from Codex CLI's `fuzzy_match`.
 * Returns matched character indices into the original `haystack` (Unicode code points)
 * and a score where smaller is better, strongly rewarding prefix and contiguous matches.
 */
export const fuzzyMatch = (haystack: string, needle: string): FuzzyMatchResult | null => {
  if (needle === "") return { indices: [], score: Number.MAX_SAFE_INTEGER }

  const origChars = Array.from(haystack)
  const loweredChars: Array<string> = []
  const loweredToOrig: Array<number> = []
  for (let origIdx = 0; origIdx < origChars.length; origIdx += 1) {
    for (const lc of Array.from(origChars[origIdx]!.toLowerCase())) {
      loweredChars.push(lc)
      loweredToOrig.push(origIdx)
    }
  }
  const loweredNeedle = Array.from(needle.toLowerCase())

  const matchedOrig: Array<number> = []
  let firstPos = -1
  let lastPos = -1
  let cur = 0
  for (const nc of loweredNeedle) {
    let foundAt = -1
    while (cur < loweredChars.length) {
      if (loweredChars[cur] === nc) {
        foundAt = cur
        cur += 1
        break
      }
      cur += 1
    }
    if (foundAt === -1) return null
    matchedOrig.push(loweredToOrig[foundAt]!)
    if (firstPos === -1) firstPos = foundAt
    lastPos = foundAt
  }

  const window = Math.max(0, lastPos - firstPos + 1 - loweredNeedle.length)
  let score = window
  if (firstPos === 0) score -= 100
  const indices = [...new Set(matchedOrig)].sort((a, b) => a - b)
  return { indices, score }
}

interface IndexedEntry {
  readonly path: string
  readonly name: string
  readonly kind: PathCompletionEntryKind
}

interface RankedCandidate {
  readonly item: PathCompletionItem
  /** Higher is better. */
  readonly rank: number
}

const NAME_TIER = 1_000_000

/**
 * Converts Codex's lower-is-better `fuzzyMatch` score into a bounded higher-is-better
 * sub-score so basename priority tiers compose cleanly like `codex-rs/file-search/src/snapshot.rs`.
 */
const invertScore = (score: number): number => Math.max(0, 100_000 - score)

/**
 * Ranks indexed entries against a query using Codex's basename-priority tiers:
 * exact file basename > single strongest exact folder > fuzzy file basename > full-path fuzzy,
 * tie-broken alphabetically by path.
 */
export const rankWorkspaceEntries = (
  entries: ReadonlyArray<IndexedEntry>,
  query: string,
  limit: number,
): ReadonlyArray<PathCompletionItem> => {
  const rankByName = query !== "" && !query.includes("/")
  const queryLen = Array.from(query).length
  const candidates: Array<RankedCandidate> = []

  if (query === "") {
    return entries
      .slice()
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1
        return a.path.localeCompare(b.path)
      })
      .slice(0, limit)
      .map((entry) => ({
        path: entry.kind === "directory" ? `${entry.path}/` : entry.path,
        name: entry.name,
        kind: entry.kind,
        indices: [],
      }))
  }

  let bestExactFolder: { readonly path: string; readonly score: number } | null = null
  if (rankByName) {
    for (const entry of entries) {
      if (entry.kind !== "directory" || Array.from(entry.name).length !== queryLen) continue
      const fullMatch = fuzzyMatch(entry.path, query)
      if (fullMatch === null) continue
      if (fuzzyMatch(entry.name, query) === null) continue
      if (
        bestExactFolder === null ||
        fullMatch.score < bestExactFolder.score ||
        (fullMatch.score === bestExactFolder.score && entry.path.localeCompare(bestExactFolder.path) < 0)
      ) {
        bestExactFolder = { path: entry.path, score: fullMatch.score }
      }
    }
  }

  for (const entry of entries) {
    const displayPath = entry.kind === "directory" ? `${entry.path}/` : entry.path
    const fullMatch = fuzzyMatch(entry.path, query)
    if (fullMatch === null) continue

    let rank = invertScore(fullMatch.score)
    let indices = fullMatch.indices

    if (rankByName) {
      const nameMatch = fuzzyMatch(entry.name, query)
      const exactLength = Array.from(entry.name).length === queryLen
      if (nameMatch !== null) {
        const prefixOffset = Array.from(entry.path).length - Array.from(entry.name).length
        const shiftedIndices = nameMatch.indices.map((idx) => idx + prefixOffset)
        if (entry.kind === "file") {
          rank = (exactLength ? 3 * NAME_TIER : NAME_TIER) + invertScore(nameMatch.score)
          indices = shiftedIndices
        } else if (exactLength && bestExactFolder?.path === entry.path) {
          rank = 2 * NAME_TIER + invertScore(fullMatch.score)
          indices = shiftedIndices
        }
      }
    }

    candidates.push({
      rank,
      item: { path: displayPath, name: entry.name, kind: entry.kind, indices },
    })
  }

  candidates.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank
    return a.item.path.localeCompare(b.item.path)
  })
  return candidates.slice(0, limit).map((candidate) => candidate.item)
}

interface IgnoreRule {
  readonly basePrefix: string
  readonly regex: RegExp
  readonly negated: boolean
  readonly dirOnly: boolean
}

const globToRegex = (pattern: string, anchored: boolean): RegExp => {
  let out = anchored ? "^" : "(?:^|/)"
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?"
          i += 2
        } else {
          out += ".*"
          i += 1
        }
      } else {
        out += "[^/]*"
      }
    } else if (ch === "?") {
      out += "[^/]"
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  out += "(?:/.*)?$"
  return new RegExp(out)
}

const parseGitignore = (text: string, basePrefix: string): ReadonlyArray<IgnoreRule> => {
  const rules: Array<IgnoreRule> = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#")) continue
    const negated = line.startsWith("!")
    let body = negated ? line.slice(1) : line
    if (body === "") continue
    const dirOnly = body.endsWith("/")
    if (dirOnly) body = body.slice(0, -1)
    const anchored = body.startsWith("/") || body.includes("/")
    if (body.startsWith("/")) body = body.slice(1)
    if (body === "") continue
    rules.push({ basePrefix, regex: globToRegex(body, anchored), negated, dirOnly })
  }
  return rules
}

const isIgnored = (relPath: string, isDir: boolean, rules: ReadonlyArray<IgnoreRule>): boolean => {
  let ignored = false
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue
    let candidate = relPath
    if (rule.basePrefix !== "") {
      if (!relPath.startsWith(`${rule.basePrefix}/`)) continue
      candidate = relPath.slice(rule.basePrefix.length + 1)
    }
    if (rule.regex.test(candidate)) ignored = !rule.negated
  }
  return ignored
}

interface CachedWalk {
  readonly createdAt: number
  readonly entries: ReadonlyArray<IndexedEntry>
  readonly truncated: boolean
}

const walkCache = new Map<string, CachedWalk>()

const rememberWalk = (root: string, entry: CachedWalk) => {
  if (walkCache.has(root)) walkCache.delete(root)
  walkCache.set(root, entry)
  if (walkCache.size > MAX_CACHED_WORKSPACES) {
    const oldest = walkCache.keys().next().value
    if (oldest !== undefined) walkCache.delete(oldest)
  }
}

/** Clears the in-memory workspace walk cache (used by tests). */
export const clearPathCompletionCache = () => {
  walkCache.clear()
}

const walkWorkspace = async (
  root: string,
  options: { readonly maxEntries?: number; readonly maxMs?: number; readonly now?: () => number } = {},
): Promise<{ readonly entries: ReadonlyArray<IndexedEntry>; readonly truncated: boolean }> => {
  const now = options.now ?? Date.now
  const cached = walkCache.get(root)
  if (cached !== undefined && now() - cached.createdAt < WALK_CACHE_TTL_MS) {
    return { entries: cached.entries, truncated: cached.truncated }
  }

  const maxEntries = options.maxEntries ?? MAX_WALK_ENTRIES
  const deadline = performance.now() + (options.maxMs ?? MAX_WALK_MS)
  const entries: Array<IndexedEntry> = []
  let truncated = false
  const visitedDirs = new Set<string>()

  const registerDir = async (dirPath: string): Promise<boolean> => {
    try {
      const info = await stat(dirPath)
      if (!info.isDirectory()) return false
      const key = `${info.dev}:${info.ino}`
      if (visitedDirs.has(key)) return false
      visitedDirs.add(key)
      return true
    } catch {
      return false
    }
  }

  if (!(await registerDir(root))) {
    return { entries: [], truncated: false }
  }

  interface Frame {
    readonly dir: string
    readonly relPrefix: string
    readonly inGitRepo: boolean
    readonly gitRootPrefix: string
    readonly rules: ReadonlyArray<IgnoreRule>
  }

  const readGitignoreRules = async (dir: string, basePrefix: string): Promise<ReadonlyArray<IgnoreRule>> => {
    try {
      const text = await readFile(join(dir, ".gitignore"), "utf8")
      return parseGitignore(text, basePrefix)
    } catch {
      return []
    }
  }

  const hasGitDir = async (dir: string): Promise<boolean> => {
    try {
      await lstat(join(dir, ".git"))
      return true
    } catch {
      return false
    }
  }

  const rootIsGit = await hasGitDir(root)
  const queue: Array<Frame> = [
    {
      dir: root,
      relPrefix: "",
      inGitRepo: rootIsGit,
      gitRootPrefix: "",
      rules: rootIsGit ? await readGitignoreRules(root, "") : [],
    },
  ]

  while (queue.length > 0) {
    if (entries.length >= maxEntries || performance.now() >= deadline) {
      truncated = true
      break
    }
    const frame = queue.shift()!
    let dirents
    try {
      dirents = await readdir(frame.dir, { withFileTypes: true })
    } catch {
      continue
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name))

    for (const dirent of dirents) {
      if (entries.length >= maxEntries || performance.now() >= deadline) {
        truncated = true
        break
      }
      if (dirent.name === ".git") continue
      const fullPath = join(frame.dir, dirent.name)
      const relPath = frame.relPrefix === "" ? dirent.name : `${frame.relPrefix}/${dirent.name}`

      let isDir = dirent.isDirectory()
      let isFile = dirent.isFile()
      if (dirent.isSymbolicLink()) {
        try {
          const target = await stat(fullPath)
          isDir = target.isDirectory()
          isFile = target.isFile()
        } catch {
          continue
        }
      }
      if (!isDir && !isFile) continue

      if (frame.inGitRepo && frame.rules.length > 0) {
        const repoRel = frame.gitRootPrefix === "" ? relPath : relPath.slice(frame.gitRootPrefix.length + 1)
        if (isIgnored(repoRel, isDir, frame.rules)) continue
      }

      entries.push({
        path: relPath,
        name: dirent.name,
        kind: isDir ? "directory" : "file",
      })

      if (isDir && (await registerDir(fullPath))) {
        const nestedGit = await hasGitDir(fullPath)
        const inGitRepo = frame.inGitRepo || nestedGit
        const gitRootPrefix = nestedGit ? relPath : frame.gitRootPrefix
        const ruleBasePrefix = nestedGit
          ? ""
          : gitRootPrefix === ""
            ? relPath
            : relPath.slice(gitRootPrefix.length + 1)
        const extraRules = inGitRepo ? await readGitignoreRules(fullPath, ruleBasePrefix) : []
        const rules = nestedGit
          ? extraRules
          : extraRules.length === 0
            ? frame.rules
            : [...frame.rules, ...extraRules]
        queue.push({ dir: fullPath, relPrefix: relPath, inGitRepo, gitRootPrefix, rules })
      }
    }
  }

  rememberWalk(root, { createdAt: now(), entries, truncated })
  return { entries, truncated }
}

const isPathPrefixQuery = (query: string): boolean =>
  query.startsWith("/") ||
  query === "~" ||
  query.startsWith("~/") ||
  query === "." ||
  query.startsWith("./") ||
  query === ".." ||
  query.startsWith("../")

const listDirectoryDirect = async (
  resolvedDir: string,
  displayPrefix: string,
  fragment: string,
  limit: number,
): Promise<PathCompletionResult> => {
  let dirents
  try {
    dirents = await readdir(resolvedDir, { withFileTypes: true })
  } catch {
    return { query: `${displayPrefix}${fragment}`, items: [], truncated: false }
  }

  const showHidden = fragment.startsWith(".")
  const entries: Array<IndexedEntry> = []
  for (const dirent of dirents) {
    if (!showHidden && dirent.name.startsWith(".")) continue
    let isDir = dirent.isDirectory()
    let isFile = dirent.isFile()
    if (dirent.isSymbolicLink()) {
      try {
        const target = await stat(join(resolvedDir, dirent.name))
        isDir = target.isDirectory()
        isFile = target.isFile()
      } catch {
        continue
      }
    }
    if (!isDir && !isFile) continue
    entries.push({ path: dirent.name, name: dirent.name, kind: isDir ? "directory" : "file" })
  }

  const prefixLen = Array.from(displayPrefix).length
  const fullQuery = `${displayPrefix}${fragment}`

  if (fragment === "") {
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    const sliced = entries.slice(0, limit)
    return {
      query: fullQuery,
      truncated: entries.length > limit,
      items: sliced.map((entry) => ({
        path: `${displayPrefix}${entry.name}${entry.kind === "directory" ? "/" : ""}`,
        name: entry.name,
        kind: entry.kind,
        indices: [],
      })),
    }
  }

  const matched: Array<{ readonly score: number; readonly item: PathCompletionItem }> = []
  for (const entry of entries) {
    const match = fuzzyMatch(entry.name, fragment)
    if (match === null) continue
    matched.push({
      score: match.score - (entry.kind === "directory" ? 1 : 0),
      item: {
        path: `${displayPrefix}${entry.name}${entry.kind === "directory" ? "/" : ""}`,
        name: entry.name,
        kind: entry.kind,
        indices: match.indices.map((idx) => idx + prefixLen),
      },
    })
  }
  matched.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score
    return a.item.path.localeCompare(b.item.path)
  })
  return {
    query: fullQuery,
    truncated: matched.length > limit,
    items: matched.slice(0, limit).map((entry) => entry.item),
  }
}

/**
 * Completes host and workspace file/directory paths for composer `@` autocomplete:
 * - Absolute (`/`, `~/`) and explicit relative (`./`, `../`) queries list and fuzzy-filter
 *   immediate directory children without walking the whole filesystem.
 * - Workspace-relative queries run a bounded, cached recursive walk of `sessionDir`
 *   ranked with Codex's basename-priority fuzzy matcher.
 */
export const completeHostPaths = async (options: {
  readonly query: string
  readonly sessionDir: string | null
  readonly home: string
  readonly limit?: number
  readonly maxWalkEntries?: number
  readonly maxWalkMs?: number
  readonly now?: () => number
}): Promise<PathCompletionResult> => {
  const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_LIMIT), MAX_LIMIT)
  const rawQuery = options.query
  const cleanHome = options.home.replace(/\/+$/, "") || "/"

  if (isPathPrefixQuery(rawQuery)) {
    if (rawQuery === "~") {
      return {
        query: rawQuery,
        truncated: false,
        items: [{ path: "~/", name: basename(cleanHome) || "~", kind: "directory", indices: [0] }],
      }
    }
    if (rawQuery === "." || rawQuery === "..") {
      if (options.sessionDir === null) return { query: rawQuery, items: [], truncated: false }
      const result = await listDirectoryDirect(resolve(options.sessionDir, rawQuery), `${rawQuery}/`, "", limit)
      return { ...result, query: rawQuery }
    }

    const slash = rawQuery.lastIndexOf("/")
    const dirPart = rawQuery.slice(0, slash + 1)
    const fragment = rawQuery.slice(slash + 1)

    let resolvedDir: string
    if (dirPart.startsWith("~/")) {
      resolvedDir = resolve(cleanHome, dirPart.slice(2))
    } else if (dirPart.startsWith("/")) {
      resolvedDir = resolve("/", dirPart)
    } else {
      if (options.sessionDir === null) return { query: rawQuery, items: [], truncated: false }
      resolvedDir = resolve(options.sessionDir, dirPart)
    }

    const result = await listDirectoryDirect(resolvedDir, dirPart, fragment, limit)
    return { ...result, query: rawQuery }
  }

  if (options.sessionDir === null) {
    return { query: rawQuery, items: [], truncated: false }
  }

  const walked = await walkWorkspace(options.sessionDir, {
    ...(options.maxWalkEntries === undefined ? {} : { maxEntries: options.maxWalkEntries }),
    ...(options.maxWalkMs === undefined ? {} : { maxMs: options.maxWalkMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const items = rankWorkspaceEntries(walked.entries, rawQuery, limit)
  return { query: rawQuery, items, truncated: walked.truncated }
}
