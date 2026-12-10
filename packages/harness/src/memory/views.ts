import { randomUUID } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync, type Stats } from "node:fs"
import { join } from "node:path"
import { removeTree } from "../sessions/files.ts"

const SESSION_ID = /^[a-z0-9]{12}$/
const VIEW_DIR_MODE = 0o555
const VIEW_FILE_MODE = 0o444

const lstat = (path: string): Stats | null => {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export interface MemoryViewFile {
  readonly name: string
  readonly data: Uint8Array
}

/**
 * Publishes per-session read-only (`0555`/`0444`) materializations of each
 * session's shared-memory view under `<rootDir>/<sessionId>/<gen>/` and
 * atomically points `<sessionDir>/memory` at the active generation.
 */
export class SharedMemoryViews {
  private readonly nextGen = new Map<string, number>()

  constructor(readonly rootDir: string) {}

  sessionRoot(sessionId: string) {
    return join(this.rootDir, sessionId)
  }

  generationDir(sessionId: string, generation: number) {
    return join(this.rootDir, sessionId, String(generation))
  }

  private allocateGeneration(sessionId: string): number {
    let next = this.nextGen.get(sessionId)
    if (next === undefined) {
      let max = 0
      const root = this.sessionRoot(sessionId)
      if (lstat(root)?.isDirectory()) {
        for (const entry of readdirSync(root)) {
          if (/^[1-9][0-9]*$/.test(entry)) max = Math.max(max, Number(entry))
        }
      }
      next = max + 1
    }
    this.nextGen.set(sessionId, next + 1)
    return next
  }

  /**
   * Publishes `files` as the session's next read-only shared-memory view
   * generation, atomically swaps `<sessionDir>/memory` to it, and removes
   * older generations.
   */
  publish(sessionId: string, sessionDir: string, files: ReadonlyArray<MemoryViewFile>): number {
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 })
    const sessionRoot = this.sessionRoot(sessionId)
    mkdirSync(sessionRoot, { recursive: true, mode: 0o700 })
    const generation = this.allocateGeneration(sessionId)
    const dir = this.generationDir(sessionId, generation)
    removeTree(dir)
    mkdirSync(dir, { mode: 0o700 })
    for (const file of files) {
      const path = join(dir, file.name)
      writeFileSync(path, file.data, { mode: 0o600, flag: "wx" })
      chmodSync(path, VIEW_FILE_MODE)
    }
    chmodSync(dir, VIEW_DIR_MODE)

    const link = join(sessionDir, "memory")
    const temporary = join(sessionDir, `.memory-${randomUUID()}`)
    symlinkSync(dir, temporary)
    try {
      if (lstat(link)?.isDirectory()) removeTree(link)
      renameSync(temporary, link)
    } catch (error) {
      removeTree(temporary)
      throw error
    }

    for (const entry of readdirSync(sessionRoot)) {
      if (entry !== String(generation)) removeTree(join(sessionRoot, entry))
    }
    return generation
  }

  /** Whether `<sessionDir>/memory` currently points into this session's published view root. */
  hasValidLink(sessionId: string, sessionDir: string): boolean {
    const link = join(sessionDir, "memory")
    const stat = lstat(link)
    if (stat === null || !stat.isSymbolicLink()) return false
    const target = readlinkSync(link)
    const prefix = `${this.sessionRoot(sessionId)}/`
    return target.startsWith(prefix) && lstat(target)?.isDirectory() === true
  }

  /** Removes a session's shared-memory view directories. */
  removeSession(sessionId: string) {
    this.nextGen.delete(sessionId)
    removeTree(this.sessionRoot(sessionId))
  }

  /** Removes unrecorded session view directories matching the session-id shape. */
  sweep(recorded: (id: string) => boolean) {
    if (!lstat(this.rootDir)?.isDirectory()) return
    for (const entry of readdirSync(this.rootDir)) {
      if (SESSION_ID.test(entry) && !recorded(entry)) {
        this.nextGen.delete(entry)
        removeTree(join(this.rootDir, entry))
      }
    }
  }
}
