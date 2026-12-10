import { Schema } from "effect"
import { builtinTool, type Tool } from "../../agent/tools.ts"
import {
  classifyMemoryPath,
  isBuiltinMemoryFile,
  validateMemoryFileName,
  type MemoryPatchHunk,
} from "../../memory/index.ts"
import { applyHunks, ApplyFailure, diskPaths, locate, locatedPaths, type Located, type PatchFiles } from "./apply.ts"
import { parse, PatchParseError, type Hunk } from "./patch.ts"
// The description keeps the words of Codex's function-style `apply_patch` tool (Apache-2.0, see
// test/fixtures/codex-apply-patch/LICENSE and NOTICE).
import description from "./patch-description.md" with { type: "text" }

const Args = Schema.Struct({
  patch: Schema.String.annotate({ description: "The entire contents of the patch, from `*** Begin Patch` to `*** End Patch`." }),
})

const parsed = (patch: string): ReadonlyArray<Hunk> | string => {
  try {
    const hunks = parse(patch)
    return hunks.length === 0 ? "No files were modified: the patch has no hunks." : hunks
  } catch (error) {
    if (error instanceof PatchParseError) return `The patch is invalid: ${error.message}`
    throw error
  }
}

type PatchPlan =
  | { readonly kind: "host"; readonly located: ReadonlyArray<Located> }
  | { readonly kind: "memory"; readonly hunks: ReadonlyArray<MemoryPatchHunk> }

const uniqueSubjects = (subjects: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(subjects)]

/**
 * `file_patch`: applies a patch in Codex's format. Hunks targeting
 * `<session-dir>/memory/...` are routed through canonical shared-memory CAS
 * under the `memory` permission (`write:<name>` / `delete:<name>`) and cannot
 * be mixed with non-memory paths. All other hunks resolve against the session
 * directory under the `edit` permission.
 */
export const filePatchTool = (files?: PatchFiles): Tool =>
  builtinTool<typeof Args, PatchPlan>({
    namespace: "file",
    name: "patch",
    permission: "edit",
    extraPermissions: ["memory"],
    description,
    args: Args,
    prepare: ({ patch }, run) => {
      const hunks = parsed(patch)
      if (typeof hunks === "string") return { outcome: "failed", content: hunks }

      if (run.sharedMemory !== undefined) {
        const viewsDir = run.sharedMemory.viewsDir
        let hasMemory = false
        let hasHost = false
        const memoryHunks: Array<MemoryPatchHunk> = []
        const memorySubjects: Array<string> = []

        for (const hunk of hunks) {
          const primary = classifyMemoryPath(hunk.path, run.cwd, viewsDir)
          if (primary.kind === "memory_view_direct") {
            return {
              outcome: "failed",
              content: "Patch shared memory through `memory/<name>.md` rather than internal view paths.",
            }
          }
          if (primary.kind === "memory_dir") {
            return {
              outcome: "failed",
              content: "A shared memory patch must target a file inside `memory/`, not the `memory/` directory itself.",
            }
          }
          const moved =
            hunk.type === "update" && hunk.movePath !== undefined
              ? classifyMemoryPath(hunk.movePath, run.cwd, viewsDir)
              : null
          if (moved !== null) {
            if (moved.kind === "memory_view_direct") {
              return {
                outcome: "failed",
                content: "Patch shared memory through `memory/<name>.md` rather than internal view paths.",
              }
            }
            if (moved.kind === "memory_dir") {
              return {
                outcome: "failed",
                content: "A shared memory patch must target a file inside `memory/`, not the `memory/` directory itself.",
              }
            }
          }

          if (primary.kind === "memory_file") hasMemory = true
          else hasHost = true
          if (moved !== null) {
            if (moved.kind === "memory_file") hasMemory = true
            else hasHost = true
          }

          if (hasMemory && hasHost) {
            return {
              outcome: "failed",
              content: "A patch cannot mix `memory/` files with non-memory paths. Apply `memory/` changes in a separate `file_patch` call.",
            }
          }

          if (primary.kind === "memory_file") {
            const problem = validateMemoryFileName(primary.rel)
            if (problem !== null) return { outcome: "failed", content: problem }
            if (hunk.type === "delete") {
              if (isBuiltinMemoryFile(primary.rel)) {
                return { outcome: "failed", content: `Built-in memory file \`memory/${primary.rel}\` cannot be deleted.` }
              }
              memorySubjects.push(`delete:${primary.rel}`)
              memoryHunks.push({ hunk, name: primary.rel })
            } else if (hunk.type === "add") {
              memorySubjects.push(`write:${primary.rel}`)
              memoryHunks.push({ hunk, name: primary.rel })
            } else if (moved !== null && moved.kind === "memory_file") {
              const destProblem = validateMemoryFileName(moved.rel)
              if (destProblem !== null) return { outcome: "failed", content: destProblem }
              if (moved.rel !== primary.rel) {
                if (isBuiltinMemoryFile(primary.rel)) {
                  return { outcome: "failed", content: `Built-in memory file \`memory/${primary.rel}\` cannot be deleted.` }
                }
                memorySubjects.push(`delete:${primary.rel}`, `write:${moved.rel}`)
              } else {
                memorySubjects.push(`write:${primary.rel}`)
              }
              memoryHunks.push({ hunk, name: primary.rel, moveName: moved.rel })
            } else {
              memorySubjects.push(`write:${primary.rel}`)
              memoryHunks.push({ hunk, name: primary.rel })
            }
          }
        }

        if (hasMemory) {
          const subjects = uniqueSubjects(memorySubjects)
          return {
            check: { permission: "memory", subjects, patterns: subjects },
            plan: { kind: "memory", hunks: memoryHunks },
          }
        }
      }

      const located = locate(hunks, diskPaths(run.cwd))
      const subjects = locatedPaths(located)
      return { check: { permission: "edit", subjects, patterns: subjects }, plan: { kind: "host", located } }
    },
    run: async ({ patch }, run, plan) => {
      const summary = (applied: ReadonlyArray<{ kind: string; path: string }>) => applied.map((item) => `${item.kind} ${item.path}`)
      if (plan.kind === "memory") {
        const result = run.sharedMemory!.applyPatch(plan.hunks)
        if (!result.ok) return { outcome: "failed", content: result.message }
        return { outcome: "success", content: ["Success. Updated the following files:", ...summary(result.applied)].join("\n") }
      }
      const { located } = plan
      const now = locatedPaths(locate(parsed(patch) as ReadonlyArray<Hunk>, diskPaths(run.cwd)))
      const authorized = locatedPaths(located)
      const moved = authorized.filter((path, index) => now[index] !== path)
      if (moved.length > 0 || now.length !== authorized.length) {
        return {
          outcome: "failed",
          content: `The patch was not applied: its paths resolve differently than when it was authorized (${moved.join(", ")}). Nothing was changed.`,
        }
      }
      try {
        const applied = await applyHunks(located, files)
        return { outcome: "success", content: ["Success. Updated the following files:", ...summary(applied)].join("\n") }
      } catch (error) {
        if (!(error instanceof ApplyFailure)) throw error
        const done = error.applied.length === 0 ? [] : ["The hunks before it were applied:", ...summary(error.applied)]
        return { outcome: "failed", content: [`The patch failed: ${error.message}`, ...done].join("\n") }
      }
    },
  })
