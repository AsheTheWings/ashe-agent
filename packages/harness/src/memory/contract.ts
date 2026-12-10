import { resolve } from "node:path"
import { ENTRY_FIELD_MAX_LENGTH } from "../context/constants.ts"
import { codePoints } from "../context/entries.ts"
import { permissionPath } from "../permissions/paths.ts"
import { parseFrontmatter } from "../titles/frontmatter.ts"

/** Built-in shared memory files that are auto-seeded and cannot be deleted. */
export const BUILTIN_MEMORY_FILES = ["user.md", "memory.md"] as const
export type BuiltinMemoryFile = (typeof BUILTIN_MEMORY_FILES)[number]

/** Valid flat shared memory filename: lowercase hyphen-separated slug ending in `.md`. */
export const MEMORY_FILE_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*\.md$/

/** Config-owned size and count limits for shared memory. */
export interface MemoryLimits {
  readonly maxFileChars: number
  readonly maxFiles: number
}

export const DEFAULT_MEMORY_LIMITS: MemoryLimits = {
  maxFileChars: 4_000,
  maxFiles: 32,
}

const DEFAULT_BUILTIN_DESCRIPTIONS: Readonly<Record<BuiltinMemoryFile, string>> = {
  "user.md": "Durable facts, preferences, and standing context about the user",
  "memory.md": "General cross-session facts, conventions, and standing memory",
}

export const isBuiltinMemoryFile = (name: string): name is BuiltinMemoryFile =>
  (BUILTIN_MEMORY_FILES as ReadonlyArray<string>).includes(name)

export const defaultBuiltinContent = (name: BuiltinMemoryFile): string =>
  `---\ndescription: ${DEFAULT_BUILTIN_DESCRIPTIONS[name]}\n---\n`

/** Validates a relative path under `memory/`: must be a flat lowercase `<slug>.md` file. */
export const validateMemoryFileName = (relPath: string): string | null => {
  if (relPath === "" || relPath.includes("/") || relPath.includes("\\")) {
    return `\`memory/${relPath}\` must be a flat Markdown file directly inside \`memory/\` (no subdirectories).`
  }
  if (codePoints(relPath) > ENTRY_FIELD_MAX_LENGTH) {
    return `\`memory/${relPath}\`: filename exceeds ${ENTRY_FIELD_MAX_LENGTH} characters.`
  }
  if (!MEMORY_FILE_NAME_PATTERN.test(relPath)) {
    return `\`memory/${relPath}\` is not a valid memory filename; use lowercase letters, digits, and single dashes ending in \`.md\` (such as \`user.md\`, \`memory.md\`, or \`project-notes.md\`).`
  }
  return null
}

/** Validates one shared memory file's length and required one-line YAML `description:` frontmatter. */
export const validateMemoryFileContent = (
  name: string,
  text: string,
  maxFileChars: number,
): { readonly ok: true; readonly description: string; readonly body: string } | { readonly ok: false; readonly error: string } => {
  const chars = codePoints(text)
  if (chars > maxFileChars) {
    return {
      ok: false,
      error: `\`memory/${name}\` holds ${chars} characters, over the ${maxFileChars}-character limit.`,
    }
  }
  const parsed = parseFrontmatter(text)
  if (!parsed.ok) {
    const hint = parsed.reason.startsWith("its frontmatter is not valid YAML")
      ? " (wrap values containing `: ` or `#` in double quotes)"
      : ""
    return { ok: false, error: `\`memory/${name}\`: ${parsed.reason}${hint}.` }
  }
  const description = parsed.data.description
  if (typeof description !== "string") {
    return {
      ok: false,
      error: `\`memory/${name}\` has no \`description:\` frontmatter of 1 to ${ENTRY_FIELD_MAX_LENGTH} characters.`,
    }
  }
  if (/[\r\n]/.test(description)) {
    return {
      ok: false,
      error: `\`memory/${name}\`'s \`description:\` frontmatter holds a line break; keep it on one line.`,
    }
  }
  const descLen = codePoints(description)
  if (descLen < 1 || descLen > ENTRY_FIELD_MAX_LENGTH) {
    return {
      ok: false,
      error: `\`memory/${name}\`'s \`description:\` frontmatter holds ${descLen} characters, not 1 to ${ENTRY_FIELD_MAX_LENGTH}.`,
    }
  }
  return { ok: true, description, body: parsed.body }
}

/** Extracts the trimmed body after frontmatter for `# Memory` seed rendering. */
export const memoryFileBody = (text: string): string => {
  const parsed = parseFrontmatter(text)
  return parsed.ok ? parsed.body.trim() : text.trim()
}

export type MemoryPathClassification =
  | { readonly kind: "memory_file"; readonly rel: string }
  | { readonly kind: "memory_dir" }
  | { readonly kind: "memory_view_direct"; readonly resolved: string }
  | { readonly kind: "host" }

/**
 * Classifies a tool path against the session's `<cwd>/memory` root and the
 * internal read-only views directory so `memory/...` paths are intercepted and
 * direct accesses to internal view paths cannot bypass `memory` permissions.
 */
export const classifyMemoryPath = (
  rawPath: string,
  cwd: string,
  sharedMemoryViewsDir?: string,
): MemoryPathClassification => {
  const memoryRoot = resolve(cwd, "memory")
  const lexical = resolve(cwd, rawPath)
  if (lexical === memoryRoot) return { kind: "memory_dir" }
  if (lexical.startsWith(`${memoryRoot}/`)) {
    return { kind: "memory_file", rel: lexical.slice(memoryRoot.length + 1) }
  }
  if (sharedMemoryViewsDir !== undefined) {
    const viewsRoot = permissionPath(sharedMemoryViewsDir, "/")
    const resolved = permissionPath(rawPath, cwd)
    if (resolved === viewsRoot || resolved.startsWith(`${viewsRoot}/`)) {
      return { kind: "memory_view_direct", resolved }
    }
  }
  return { kind: "host" }
}
