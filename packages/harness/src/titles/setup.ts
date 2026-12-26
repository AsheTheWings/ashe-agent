import { createHash } from "node:crypto"
import { join } from "node:path"
import { ErrorCode } from "@ashe-agent/protocol"
import { evaluate, type Rule } from "../permissions/rules.ts"
import { ProtocolError } from "../server/websocket.ts"
import type { SessionSetup, UserInstructions } from "../sessions/hub.ts"
import type { SessionTitle, TitleRegistry } from "./registry.ts"
import { diskFiles, type ConfigFiles } from "./files.ts"
import { discoverSkills, skillCatalog } from "./skills.ts"
import { readFileText, type FileMetadata } from "./titles.ts"

export interface FileSetupOptions {
  readonly titles: TitleRegistry
  readonly instructionsFile: string
  readonly skillRoots: ReadonlyArray<string>
  /** The code mode catalog of the tools the rules leave offered, or null without one. */
  readonly codeMode?: (rules: ReadonlyArray<Rule>) => string | null
  readonly files?: ConfigFiles
}

const invalid = (message: string) => new ProtocolError({ code: ErrorCode.invalidInput, message })

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/** Deterministic synthetic path for client-registered title instructions (both live and snapshotted). */
export const clientTitleInstructionsPath = (key: string) => `client-title:${key}`

/** Deterministic synthetic metadata for client-registered title instructions. */
export const clientTitleMetadata = (text: string): FileMetadata => ({
  dev: 0,
  ino: 0,
  size: Buffer.byteLength(text, "utf8"),
  mtimeMs: 0,
  ctimeMs: 0,
})

/** Why the user instructions cannot be read: the file and the reason. */
export class InstructionsUnreadable extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`the user instructions file ${path} is refused: ${reason}`)
  }
}

/** The file a known version of the user instructions was read from, with its metadata then. */
export interface KnownInstructions {
  readonly path: string
  readonly metadata: FileMetadata
}

/**
 * The user instructions of a session using `title`, read now:
 * 1. `<titlesDir>/<key>.md` when present (overrides client-registered instructions too);
 * 2. client-registered instructions (`title.instructions`, live or snapshotted) when `<titlesDir>/<key>.md` is absent;
 * 3. the global instructions file when neither exists;
 * null when none exist, and "unchanged", unread, when a chosen disk file matches `known`.
 * A title file that exists but is refused, or a chosen file that cannot be read, throws `InstructionsUnreadable`.
 */
export const readUserInstructions = (
  title: SessionTitle,
  registry: TitleRegistry,
  globalFile: string,
  known?: KnownInstructions,
): UserInstructions | null | "unchanged" => {
  const gate = (path: string) => (known !== undefined && known.path === path ? known.metadata : undefined)
  if (title.key !== null) {
    const file = registry.titleFile(title.key, gate(join(registry.titlesDir, `${title.key}.md`)))
    if (file.state === "unchanged") return "unchanged"
    if (file.state === "refused") throw new InstructionsUnreadable(file.path, file.reason)
    if (file.state === "present") {
      return { source: "title", path: file.path, text: file.body, sha256: sha256(file.body), metadata: file.metadata }
    }
    if (title.instructions !== undefined && title.instructions !== null) {
      const path = clientTitleInstructionsPath(title.key)
      return {
        source: "title",
        path,
        text: title.instructions,
        sha256: sha256(title.instructions),
        metadata: clientTitleMetadata(title.instructions),
      }
    }
  }
  const unchangedFrom = gate(globalFile)
  const global = readFileText(globalFile, unchangedFrom === undefined ? {} : { unchangedFrom })
  if (global.kind === "unchanged") return "unchanged"
  if (global.kind === "absent") return null
  if (global.kind === "error") throw new InstructionsUnreadable(globalFile, global.reason)
  return { source: "global", path: globalFile, text: global.text, sha256: sha256(global.text), metadata: global.metadata }
}

/**
 * Session setup from the configured and dynamically registered titles, their title files,
 * the global instructions file, and the skill roots, all read when they are needed.
 * Nothing is read from a session's directory.
 */
export const fileSetup = (options: FileSetupOptions): SessionSetup => {
  const files = options.files ?? diskFiles
  return {
    resolve: (key) => {
      const title = options.titles.resolve(key)
      if (title === null) throw invalid(`no title ${key}`)
      return title
    },
    userInstructions: (title, known) => readUserInstructions(title, options.titles, options.instructionsFile, known),
    catalogs: (rules) => ({
      skills: skillCatalog(discoverSkills(options.skillRoots, files).filter((skill) => evaluate(rules, "skill", skill.name) !== "deny")),
      codeMode: options.codeMode?.(rules) ?? null,
    }),
    skills: () =>
      discoverSkills(options.skillRoots, files).map((skill) => ({
        name: skill.name,
        description: skill.description.replace(/\s+/g, " ").trim(),
      })),
    titles: () => ({ titles: options.titles.list(), defaultTitle: options.titles.defaultTitle }),
    titleRegistry: options.titles,
  }
}
