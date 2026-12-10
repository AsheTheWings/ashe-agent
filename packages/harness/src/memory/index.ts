import type { ApplyMemoryPatchResult, MemoryPatchHunk } from "./store.ts"

export {
  BUILTIN_MEMORY_FILES,
  classifyMemoryPath,
  DEFAULT_MEMORY_LIMITS,
  defaultBuiltinContent,
  isBuiltinMemoryFile,
  MEMORY_FILE_NAME_PATTERN,
  memoryFileBody,
  validateMemoryFileContent,
  validateMemoryFileName,
  type BuiltinMemoryFile,
  type MemoryLimits,
  type MemoryPathClassification,
} from "./contract.ts"
export {
  buildMemorySeedSnapshot,
  SharedMemoryStore,
  type ApplyMemoryPatchResult,
  type MemoryActorKind,
  type MemoryOp,
  type MemoryPatchActor,
  type MemoryPatchHunk,
  type SharedMemoryFile,
  type SharedMemoryRevision,
  type SharedMemorySeedSnapshot,
  type SharedMemoryState,
} from "./store.ts"
export {
  buildCoherenceInput,
  DEFAULT_MEMORY_COHERENCE_IDLE_MS,
  MEMORY_COHERENCE_MAX_STEPS,
  MEMORY_COHERENCE_PROMPT,
  MemoryCoherenceRunner,
  type MemoryCoherenceDeps,
  type MemoryCoherenceOutcome,
  type MemoryCoherenceTrigger,
} from "./coherence.ts"
export { SharedMemoryViews, type MemoryViewFile } from "./views.ts"

/**
 * Session-scoped shared-memory port supplied on `ToolRun` so `file_read` and
 * `file_patch` route `<session-dir>/memory/...` through canonical CAS storage
 * and view refreshes.
 */
export interface SharedMemorySessionAccess {
  /** Root directory of read-only published views, used to block direct bypass paths. */
  readonly viewsDir?: string
  /** Current canonical memory filenames (sorted), used for `memory/*.md` globs. */
  readonly listNames: () => ReadonlyArray<string>
  /** Refreshes this session's baseline and read-only view for `name` to `HEAD`, returning the latest content. */
  readonly readFile: (name: string) => { readonly exists: boolean; readonly content: string | null }
  /** Applies validated `memory/` hunks atomically with CAS, view refresh, and dirty-window marking. */
  readonly applyPatch: (hunks: ReadonlyArray<MemoryPatchHunk>) => ApplyMemoryPatchResult
}
