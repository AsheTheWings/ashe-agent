import { describe, expect, test } from "bun:test"
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { SessionEvent } from "@ashe-agent/protocol"
import { fileTools } from "../src/tools/file/index.ts"
import { ShellProcesses, shellTools } from "../src/tools/shell/index.ts"
import { AgentHarness, callTools, messageText, say, toolResults as settledToolResults } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"
import { contextHarness, blobTool, windowModel } from "./support/context.ts"

const ofType = (events: ReadonlyArray<SessionEvent>, type: string) =>
  (events.map((event) => event.event) as Array<any>).filter((event) => event.type === type)

const toolResults = (h: AgentHarness, id: string) => settledToolResults(h.events(id))

const USER_DESC = " description: Durable facts, preferences, and standing context about the user"

const patchTool = (patch: string) => callTools([{ name: "file_patch", args: { patch } }])
const readTool = (path: string | ReadonlyArray<string>) => callTools([{ name: "file_read", args: { path } }])

const withMemoryHarness = async (
  options: ConstructorParameters<typeof AgentHarness>[0],
  body: (h: AgentHarness) => Promise<void>,
) => {
  const shell = new ShellProcesses({ shell: "/bin/sh", envFile: null, env: {}, maxProcesses: 4 })
  const tools = [...fileTools(), ...shellTools(shell, { yieldMs: 5_000, maxOutputTokens: 2_000 })]
  const h = new AgentHarness({ tools, ...options })
  try {
    await body(h)
  } finally {
    await h.cleanup()
    shell.stopAll()
  }
}

describe("shared memory integration", () => {
  test("auto-seeds built-ins cleanly, enforces uniform file contract, and protects built-ins from deletion or rename", async () => {
    await withMemoryHarness({ memoryOptions: { maxFileChars: 256, maxFiles: 3 } }, async (h) => {
      expect(h.hub.sharedMemory.listNames()).toEqual(["memory.md", "user.md"])
      const initialState = h.hub.sharedMemory.state()
      expect(initialState.headRevision).toBe(2)
      expect(initialState.lastVerifiedRevision).toBe(2)

      const id = h.create()
      const memLink = join(h.sessionDir(id), "memory")
      expect(lstatSync(memLink).isSymbolicLink()).toBe(true)
      expect(lstatSync(readlinkSync(memLink)).mode & 0o777).toBe(0o555)
      expect(lstatSync(join(memLink, "user.md")).mode & 0o777).toBe(0o444)

      // Attempt invalid operations + valid create/update/move/delete through file_patch.
      h.model.next(
        // 1. Delete built-in user.md -> refused
        patchTool("*** Begin Patch\n*** Delete File: memory/user.md\n*** End Patch"),
        // 2. Rename built-in memory.md -> refused
        patchTool(
          [
            "*** Begin Patch",
            "*** Update File: memory/memory.md",
            "*** Move to: memory/renamed.md",
            "@@",
            " description: General cross-session facts, conventions, and standing memory",
            " ---",
            "+Moved",
            "*** End Patch",
          ].join("\n"),
        ),
        // 3. Invalid filename (uppercase / nested) -> refused
        patchTool("*** Begin Patch\n*** Add File: memory/UPPER.md\n+---\n+description: Bad\n+---\n*** End Patch"),
        patchTool("*** Begin Patch\n*** Add File: memory/sub/deep.md\n+---\n+description: Bad\n+---\n*** End Patch"),
        // 4. Missing description frontmatter -> refused
        patchTool("*** Begin Patch\n*** Add File: memory/ops.md\n+No frontmatter here\n*** End Patch"),
        // 5. Over maxFileChars (256) -> refused
        patchTool(`*** Begin Patch\n*** Add File: memory/ops.md\n+---\n+description: Ops\n+---\n+${"a".repeat(250)}\n*** End Patch`),
        // 6. Valid create ops.md -> succeeds (3/3 files)
        patchTool("*** Begin Patch\n*** Add File: memory/ops.md\n+---\n+description: Ops notes\n+---\n+Deploy on Mondays.\n*** End Patch"),
        // 7. Exceeding maxFiles (3) -> refused
        patchTool("*** Begin Patch\n*** Add File: memory/extra.md\n+---\n+description: Extra\n+---\n+Too many.\n*** End Patch"),
        // 8. Move custom file ops.md -> deploy.md -> succeeds
        patchTool(
          [
            "*** Begin Patch",
            "*** Update File: memory/ops.md",
            "*** Move to: memory/deploy.md",
            "@@",
            " description: Ops notes",
            " ---",
            "-Deploy on Mondays.",
            "+Deploy on Tuesdays.",
            "*** End Patch",
          ].join("\n"),
        ),
        // 9. Delete custom file deploy.md -> succeeds
        patchTool("*** Begin Patch\n*** Delete File: memory/deploy.md\n*** End Patch"),
        say("all checked"),
      )
      h.input(id, "exercise memory contract")
      await h.turnsEnded(id, 1)

      const results = toolResults(h, id)
      expect(results).toHaveLength(10)
      expect(results[0]).toMatchObject({ outcome: "failed", content: expect.stringContaining("Built-in memory file `memory/user.md` cannot be deleted") })
      expect(results[1]).toMatchObject({ outcome: "failed", content: expect.stringContaining("Built-in memory file `memory/memory.md` cannot be deleted") })
      expect(results[2]).toMatchObject({ outcome: "failed", content: expect.stringContaining("not a valid memory filename") })
      expect(results[3]).toMatchObject({ outcome: "failed", content: expect.stringContaining("flat Markdown file directly inside `memory/`") })
      expect(results[4]).toMatchObject({ outcome: "failed", content: expect.stringContaining("frontmatter") })
      expect(results[5]).toMatchObject({ outcome: "failed", content: expect.stringContaining("over the 256-character limit") })
      expect(results[6]).toMatchObject({ outcome: "success" })
      expect(results[7]).toMatchObject({ outcome: "failed", content: expect.stringContaining("at most 3 are allowed") })
      expect(results[8]).toMatchObject({ outcome: "success" })
      expect(results[9]).toMatchObject({ outcome: "success" })

      expect(h.hub.sharedMemory.listNames()).toEqual(["memory.md", "user.md"])
      expect(h.hub.sharedMemory.isWindowDirty(id, 1)).toBe(true)
      const revisions = h.hub.sharedMemory.revisionsSince(2)
      expect(revisions.map((r) => [r.op, r.name, r.actorKind, r.sessionId, r.windowId])).toEqual([
        ["create", "ops.md", "agent", id, 1],
        ["delete", "ops.md", "agent", id, 1],
        ["create", "deploy.md", "agent", id, 1],
        ["delete", "deploy.md", "agent", id, 1],
      ])
    })
  })

  test("shell_command can read memory/ but cannot mutate it, and file tools reject mixed patches and direct view paths", async () => {
    await withMemoryHarness({}, async (h) => {
      const id = h.create()
      const viewTarget = readlinkSync(join(h.sessionDir(id), "memory"))
      const directFile = join(viewTarget, "user.md")
      writeFileSync(join(h.sessionDir(id), "host.txt"), "host-before\n")

      h.model.next(
        // 1. shell_command reads memory/user.md -> succeeds
        callTools([{ name: "shell_command", args: { cmd: "cat memory/user.md" } }]),
        // 2. shell_command tries to write inside memory/ -> fails due to 0555/0444 permissions
        callTools([{ name: "shell_command", args: { cmd: "echo hacked >> memory/user.md" } }]),
        // 3. Mixed memory + host file_patch -> refused atomically (neither changed)
        patchTool(
          [
            "*** Begin Patch",
            "*** Update File: memory/user.md",
            "@@",
            " ---",
            "+Should not apply",
            "*** Update File: host.txt",
            "@@",
            "-host-before",
            "+host-after",
            "*** End Patch",
          ].join("\n"),
        ),
        // 4. Direct read against internal shared-memory-views path -> refused
        readTool(directFile),
        // 5. Direct patch against internal shared-memory-views path -> refused
        patchTool(`*** Begin Patch\n*** Update File: ${directFile}\n@@\n ---\n+Bypass\n*** End Patch`),
        say("done"),
      )
      h.input(id, "test protections")
      await h.turnsEnded(id, 1)

      const results = toolResults(h, id)
      expect(results[0]).toMatchObject({ outcome: "success", content: expect.stringContaining("description: Durable facts") })
      expect(results[1]!.content).toMatch(/Permission denied|Read-only|cannot create/i)
      expect(results[2]).toMatchObject({ outcome: "failed", content: expect.stringContaining("cannot mix `memory/` files with non-memory paths") })
      expect(results[3]).toMatchObject({ outcome: "failed", content: expect.stringContaining("internal view paths") })
      expect(results[4]).toMatchObject({ outcome: "failed", content: expect.stringContaining("internal view paths") })
      expect(readFileSync(join(h.sessionDir(id), "host.txt"), "utf8")).toBe("host-before\n")
      expect(h.hub.sharedMemory.getFile("user.md")!.content).not.toContain("Should not apply")
      expect(h.hub.sharedMemory.getFile("user.md")!.content).not.toContain("hacked")
    })
  })

  test("memory permission is independent of host read/edit, enforces per-subject rules, and omits # Memory seed when wholly denied", async () => {
    // 1. Host edit & read denied, memory allowed -> file_read/file_patch remain offered and work on memory/ only.
    await withMemoryHarness({ permission: { read: "deny", edit: "deny", memory: "allow" } }, async (h) => {
      const id = h.create()
      writeFileSync(join(h.sessionDir(id), "host.txt"), "secret\n")
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+Likes Bun.\n*** End Patch`),
        readTool("memory/user.md"),
        readTool("host.txt"),
        patchTool("*** Begin Patch\n*** Update File: host.txt\n@@\n-secret\n+changed\n*** End Patch"),
        say("checked"),
      )
      h.input(id, "check independence")
      await h.turnsEnded(id, 1)

      const offered = h.model.calls[0]!.call.tools.map((t) => t.name)
      expect(offered).toContain("file_read")
      expect(offered).toContain("file_patch")
      const results = toolResults(h, id)
      expect(results[0]).toMatchObject({ outcome: "success" })
      expect(results[1]).toMatchObject({ outcome: "success", content: expect.stringContaining("Likes Bun.") })
      expect(results[2]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
      expect(results[3]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
    })

    // 2. memory wholly denied -> # Memory seed omitted even when user.md has content; memory/ calls denied while host works.
    await withMemoryHarness({ permission: { memory: "deny" } }, async (h) => {
      // Seed content directly via store (as another session would have written earlier).
      const writer = h.create()
      const seedPatch = h.hub.sharedMemory.applyPatch(
        [
          {
            name: "user.md",
            hunk: {
              type: "add",
              path: "memory/user.md",
              contents: "---\ndescription: User facts\n---\nPrivate preference.\n",
            },
          },
        ],
        { kind: "agent", sessionId: writer, windowPosition: 1 },
      )
      expect(seedPatch.ok).toBe(true)

      const deniedSession = h.create()
      writeFileSync(join(h.sessionDir(deniedSession), "host.txt"), "ok\n")
      h.model.next(
        readTool("memory/user.md"),
        patchTool("*** Begin Patch\n*** Update File: memory/user.md\n@@\n+x\n*** End Patch"),
        readTool("host.txt"),
        say("done"),
      )
      h.input(deniedSession, "hi")
      await h.turnsEnded(deniedSession, 1)

      const firstSeed = messageText(h.model.calls[0]!.call.messages[0]!)
      expect(firstSeed).not.toContain("# Memory")
      expect(firstSeed).not.toContain("Private preference.")
      const results = toolResults(h, deniedSession)
      expect(results[0]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
      expect(results[1]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
      expect(results[2]).toMatchObject({ outcome: "success", content: expect.stringContaining("ok") })
    })

    // 3. Per-subject rules: read:user.md + write:notes.md allowed, everything else denied.
    await withMemoryHarness(
      {
        permission: {
          memory: {
            "*": "deny",
            "read:user.md": "allow",
            "write:notes.md": "allow",
          },
        },
      },
      async (h) => {
        const id = h.create()
        h.model.next(
          readTool("memory/user.md"),
          readTool("memory/memory.md"),
          patchTool("*** Begin Patch\n*** Add File: memory/notes.md\n+---\n+description: Notes\n+---\n+Allowed write.\n*** End Patch"),
          patchTool("*** Begin Patch\n*** Delete File: memory/notes.md\n*** End Patch"),
          patchTool("*** Begin Patch\n*** Update File: memory/user.md\n@@\n ---\n+Denied write.\n*** End Patch"),
          say("done"),
        )
        h.input(id, "check subjects")
        await h.turnsEnded(id, 1)

        const results = toolResults(h, id)
        expect(results[0]).toMatchObject({ outcome: "success" })
        expect(results[1]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
        expect(results[2]).toMatchObject({ outcome: "success" })
        expect(results[3]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
        expect(results[4]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
      },
    )
  })

  test("concurrent sessions hit CAS conflict on stale edits and recover via file_read", async () => {
    await withMemoryHarness({}, async (h) => {
      const sessionA = h.create()
      const sessionB = h.create()

      // Session B updates user.md first.
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+From session B.\n*** End Patch`),
        say("B updated"),
      )
      h.input(sessionB, "update user")
      await h.turnsEnded(sessionB, 1)

      // Session A tries to patch user.md from its stale baseline -> CAS conflict -> reads memory/user.md -> reapplies -> succeeds.
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+From session A.\n*** End Patch`),
        readTool("memory/user.md"),
        patchTool(
          [
            "*** Begin Patch",
            "*** Update File: memory/user.md",
            "@@",
            " From session B.",
            "+From session A.",
            "*** End Patch",
          ].join("\n"),
        ),
        say("A merged"),
      )
      h.input(sessionA, "update user too")
      await h.turnsEnded(sessionA, 1)

      const results = toolResults(h, sessionA)
      expect(results[0]!.outcome).toBe("failed")
      expect(results[0]!.content).toContain("Conflict patching `memory/user.md`")
      expect(results[0]!.content).toContain("Call `file_read` on `memory/user.md`")
      expect(results[1]!.outcome).toBe("success")
      expect(results[1]!.content).toContain("From session B.")
      expect(results[2]!.outcome).toBe("success")

      const final = h.hub.sharedMemory.getFile("user.md")!.content
      expect(final).toContain("From session B.")
      expect(final).toContain("From session A.")
      // Session A's read-only view symlink also reflects the latest content.
      expect(readFileSync(join(h.sessionDir(sessionA), "memory", "user.md"), "utf8")).toBe(final)
    })
  })

  test("keeps # Memory seed frozen during a window, updates file_read live, and refreshes # Memory on next checkpoint window", async () => {
    const mid = windowModel("test/mid", 120_000)
    const { h } = contextHarness({ models: [mid], tools: [...fileTools(), blobTool] })
    try {
      const sessionA = h.create()
      const sessionB = h.create()

      // Turn 1 in A: Window 1 seed has no # Memory (built-ins are empty).
      h.model.next(callTools([{ name: "blob", args: { tokens: 72_000 } }]), say("t1"))
      h.input(sessionA, "start")
      await h.turnsEnded(sessionA, 1)
      const seed1 = messageText(h.model.calls[0]!.call.messages[0]!)
      expect(seed1).not.toContain("# Memory")

      // Session B writes user.md and creates ops.md.
      h.model.next(
        patchTool(
          [
            "*** Begin Patch",
            "*** Update File: memory/user.md",
            "@@",
            USER_DESC,
            " ---",
            "+Timezone is UTC.",
            "*** Add File: memory/ops.md",
            "+---",
            "+description: Deployment checklist",
            "+---",
            "+Run db dump before upgrade.",
            "*** End Patch",
          ].join("\n"),
        ),
        say("B saved"),
      )
      h.input(sessionB, "save memory")
      await h.turnsEnded(sessionB, 1)
      expect(toolResults(h, sessionB)[0]).toMatchObject({ outcome: "success" })

      // Turn 2 in A (still Window 1): seed stays frozen (cache preserved!), while file_read("memory/*.md") sees live HEAD.
      const beforeCallCount = h.model.calls.length
      h.model.next(readTool("memory/*.md"), say("t2"))
      h.input(sessionA, "read live memory")
      await h.turnsEnded(sessionA, 2)
      const turn2Seed = messageText(h.model.calls[beforeCallCount]!.call.messages[0]!)
      expect(turn2Seed).toBe(seed1)
      const readRes = toolResults(h, sessionA).at(-1)!
      expect(readRes.outcome).toBe("success")
      expect(readRes.content).toContain("Timezone is UTC.")
      expect(readRes.content).toContain("Run db dump before upgrade.")

      // Trigger ContextManagement (Window 2) in Session A: Window 2 seed now includes updated # Memory!
      h.model.next(callTools([{ name: "blob", args: { tokens: 9_000 } }]), say("in order"), say("w2 ready"))
      h.input(sessionA, "trigger rollover")
      await h.turnsEnded(sessionA, 4)

      const seededEvents = ofType(h.events(sessionA), "CHECKPOINT_WINDOW_SEEDED")
      const window2Seed = seededEvents.find((event) => event.checkpointWindow === 2)
      expect(window2Seed).toBeDefined()
      const memComponent = (window2Seed.components as Array<{ heading: string; text: string }>).find((c) => c.heading === "Memory")
      expect(memComponent).toBeDefined()
      expect(memComponent!.text).toContain("Timezone is UTC.")
      expect(memComponent!.text).toContain("- `memory/ops.md`: Deployment checklist")
      expect(memComponent!.text).not.toContain("Run db dump before upgrade.")
    } finally {
      await h.cleanup()
    }
  })

  test("persists shared memory across rewind, inherits view baseline on fork, and protects blobs from content GC", async () => {
    await withMemoryHarness({}, async (h) => {
      const parent = h.create()
      h.model.next(
        patchTool(`*** Begin Patch\n*** Update File: memory/user.md\n@@\n${USER_DESC}\n ---\n+Remembered across rewind.\n*** End Patch`),
        say("saved"),
      )
      h.input(parent, "remember this")
      await h.turnsEnded(parent, 1)
      const runId = ofType(h.events(parent), "TURN_STARTED")[0]!.runId as string

      // Fork inherits parent's view baseline and gets its own read-only memory/ view.
      const forked = h.hub.fork(parent, undefined).id
      expect(readdirSync(join(h.sessionDir(forked), "memory")).sort()).toEqual(["memory.md", "user.md"])
      expect(readFileSync(join(h.sessionDir(forked), "memory", "user.md"), "utf8")).toContain("Remembered across rewind.")

      // Rewind parent to before the turn that wrote memory: shared memory stays intact!
      h.model.next(say("after rewind"))
      await h.hub.rewind(parent, runId, "different prompt", h.sender)
      await h.turnsEnded(parent, 1)
      expect(h.hub.sharedMemory.getFile("user.md")!.content).toContain("Remembered across rewind.")

      // Parent edits user.md -> forked session still holds the copied baseline and hits CAS conflict until file_read.
      h.model.next(
        patchTool("*** Begin Patch\n*** Update File: memory/user.md\n@@\n Remembered across rewind.\n+Parent second edit.\n*** End Patch"),
        say("parent edited"),
      )
      h.input(parent, "edit again")
      await h.turnsEnded(parent, 2)

      h.attachClient(forked)
      h.model.next(
        patchTool("*** Begin Patch\n*** Update File: memory/user.md\n@@\n Remembered across rewind.\n+Fork edit.\n*** End Patch"),
        say("fork saw conflict"),
      )
      h.input(forked, "fork edit")
      await h.turnsEnded(forked, 1)
      expect(toolResults(h, forked).at(-1)).toMatchObject({
        outcome: "failed",
        content: expect.stringContaining("Conflict patching `memory/user.md`"),
      })

      // Content GC must preserve every sha256 referenced by shared_memory_files, shared_memory_revisions, and session_memory_views.
      const referenced = h.db
        .query<{ sha: string }, []>(
          `SELECT content_sha256 AS sha FROM shared_memory_files
           UNION SELECT prev_sha256 AS sha FROM shared_memory_revisions WHERE prev_sha256 IS NOT NULL
           UNION SELECT next_sha256 AS sha FROM shared_memory_revisions WHERE next_sha256 IS NOT NULL
           UNION SELECT base_sha256 AS sha FROM session_memory_views WHERE base_sha256 IS NOT NULL`,
        )
        .all()
        .map((row) => row.sha)
      expect(referenced.length).toBeGreaterThan(0)
      h.hub.store.files.deleteUnreferencedContents()
      for (const sha of referenced) {
        expect(h.db.query<{ sha256: string }, [string]>("SELECT sha256 FROM contents WHERE sha256 = ?").get(sha)).toEqual({ sha256: sha })
      }
    })
  })

  test("filters # Memory seed per file against deny and ask rules without leaking denied bodies or descriptions", async () => {
    const seedFiles = (h: AgentHarness) => {
      const writer = h.create()
      const res = h.hub.sharedMemory.applyPatch(
        [
          { name: "user.md", hunk: { type: "add", path: "memory/user.md", contents: "---\ndescription: User\n---\nSECRET_USER_BODY\n" } },
          { name: "memory.md", hunk: { type: "add", path: "memory/memory.md", contents: "---\ndescription: Mem\n---\nSECRET_MEMORY_BODY\n" } },
          { name: "secret.md", hunk: { type: "add", path: "memory/secret.md", contents: "---\ndescription: SECRET_CUSTOM_DESC\n---\nBody\n" } },
          { name: "ops.md", hunk: { type: "add", path: "memory/ops.md", contents: "---\ndescription: Allowed ops\n---\nOps body\n" } },
        ],
        { kind: "agent", sessionId: writer, windowPosition: 1 },
      )
      expect(res.ok).toBe(true)
    }

    // 1. Narrow allowlist under wildcard deny: only ops.md catalog entry appears in # Memory.
    await withMemoryHarness({ permission: { memory: { "*": "deny", "read:ops.md": "allow" } } }, async (h) => {
      seedFiles(h)
      const s = h.create()
      h.model.next(say("ok"))
      h.input(s, "hi")
      await h.turnsEnded(s, 1)
      const seed = messageText(h.model.calls[0]!.call.messages[0]!)
      expect(seed).toContain("# Memory")
      expect(seed).toContain("- `memory/ops.md`: Allowed ops")
      expect(seed).not.toContain("SECRET_USER_BODY")
      expect(seed).not.toContain("SECRET_MEMORY_BODY")
      expect(seed).not.toContain("SECRET_CUSTOM_DESC")
      expect(seed).not.toContain("secret.md")
    })

    // 2. memory: "ask" must not inline user.md or memory.md bodies in # Memory, while still listing custom files.
    await withMemoryHarness({ permission: { memory: "ask" } }, async (h) => {
      seedFiles(h)
      const s = h.create()
      h.model.next(say("ok"))
      h.input(s, "hi")
      await h.turnsEnded(s, 1)
      const seed = messageText(h.model.calls[0]!.call.messages[0]!)
      expect(seed).toContain("# Memory")
      expect(seed).toContain("- `memory/ops.md`: Allowed ops")
      expect(seed).toContain("- `memory/secret.md`: SECRET_CUSTOM_DESC")
      expect(seed).not.toContain("SECRET_USER_BODY")
      expect(seed).not.toContain("SECRET_MEMORY_BODY")
    })

    // 3. Per-file deny on user.md omits only user.md while keeping memory.md and custom files.
    await withMemoryHarness({ permission: { memory: { "read:user.md": "deny" } } }, async (h) => {
      seedFiles(h)
      const s = h.create()
      h.model.next(say("ok"))
      h.input(s, "hi")
      await h.turnsEnded(s, 1)
      const seed = messageText(h.model.calls[0]!.call.messages[0]!)
      expect(seed).toContain("# Memory")
      expect(seed).not.toContain("SECRET_USER_BODY")
      expect(seed).toContain("SECRET_MEMORY_BODY")
      expect(seed).toContain("- `memory/ops.md`: Allowed ops")
    })
  })

  test("enforces memory authorization on mixed host+memory reads and never widens always grants to read:*", async () => {
    // 1. Mixed host + unmatched memory glob / memory directory must still be denied under memory: "deny".
    await withMemoryHarness({ permission: { read: "allow", memory: "deny" } }, async (h) => {
      const id = h.create()
      writeFileSync(join(h.sessionDir(id), "host.txt"), "hello\n")
      h.model.next(
        readTool(["host.txt", "memory/nonexistent*.md"]),
        readTool(["host.txt", "memory/user*.md"]),
        readTool(["host.txt", "memory"]),
        say("done"),
      )
      h.input(id, "mixed reads")
      await h.turnsEnded(id, 1)

      const results = toolResults(h, id)
      expect(results).toHaveLength(3)
      for (const r of results) {
        expect(r.outcome).toBe("failed")
        expect(r.content).toContain("denied by configuration")
      }
    })

    // 2. Answering "always" to reading the memory/ directory under memory: "ask" must persist no wildcard grant.
    await withMemoryHarness({ permission: { memory: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(readTool("memory"), readTool("memory/user.md"), say("done"))
      h.input(id, "read memory dir then user")

      const firstReq = await waitFor("first permission request", () => ofType(h.events(id), "PERMISSION_REQUESTED")[0])
      expect(firstReq.permission).toBe("memory")
      expect(firstReq.subjects).toEqual(["read:*"])
      expect(firstReq.patterns).toEqual([])
      h.answer(id, firstReq.requestId, "always")

      // No wildcard session grant was persisted, so reading memory/user.md must still ask!
      const secondReq = await waitFor("second permission request", () => ofType(h.events(id), "PERMISSION_REQUESTED")[1])
      expect(secondReq.permission).toBe("memory")
      expect(secondReq.subjects).toEqual(["read:user.md"])
      expect(secondReq.patterns).toEqual(["read:user.md"])
      expect(h.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM session_grants WHERE session_id = ?").get(id)!.n).toBe(0)
      h.answer(id, secondReq.requestId, "once")

      await h.turnsEnded(id, 1)
      const results = toolResults(h, id)
      expect(results[0]!.outcome).toBe("failed")
      expect(results[0]!.content).toContain("memory is a directory.")
      expect(results[1]!.outcome).toBe("success")
      expect(results[1]!.content).toContain("description: Durable facts")
    })
  })

  test("rejects shared memory writes that would exceed the 5000-token # Memory seed allowance", async () => {
    await withMemoryHarness({}, async (h) => {
      const id = h.create()
      const desc = "d".repeat(270)
      const bigBody = "w".repeat(3_900)
      const hunks = [
        { name: "user.md", hunk: { type: "add" as const, path: "memory/user.md", contents: `---\ndescription: User\n---\n${bigBody}\n` } },
        { name: "memory.md", hunk: { type: "add" as const, path: "memory/memory.md", contents: `---\ndescription: Mem\n---\n${bigBody}\n` } },
        ...Array.from({ length: 30 }, (_, i) => {
          const name = `domain-${String(i).padStart(2, "0")}-${"x".repeat(250)}.md`
          return {
            name,
            hunk: {
              type: "add" as const,
              path: `memory/${name}`,
              contents: `---\ndescription: ${desc}\n---\nBody\n`,
            },
          }
        }),
      ]
      const res = h.hub.sharedMemory.applyPatch(hunks, { kind: "agent", sessionId: id, windowPosition: 1 })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.message).toContain("over its 5000-token allowance")
      }
      // Subsequent session creation remains healthy because the oversized patch was rejected before commit.
      expect(() => h.create()).not.toThrow()
    })
  })

  test("fork aborts cleanly without committing SQLite rows or leaking files if shared memory view publish fails", async () => {
    await withMemoryHarness({}, async (h) => {
      const parent = h.create()
      h.model.next(say("hello"))
      h.input(parent, "hi")
      await h.turnsEnded(parent, 1)

      const sessionsBefore = h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM sessions").get()!.n
      const dirsBefore = readdirSync(h.hub.store.sessionsDir).sort()
      const viewsBefore = readdirSync(h.hub.sharedMemoryViews.rootDir).sort()
      const origPublish = h.hub.sharedMemoryViews.publish.bind(h.hub.sharedMemoryViews)
      h.hub.sharedMemoryViews.publish = () => {
        throw new Error("simulated disk full during memory view publish")
      }
      try {
        expect(() => h.hub.fork(parent, undefined)).toThrow("simulated disk full during memory view publish")
      } finally {
        h.hub.sharedMemoryViews.publish = origPublish
      }

      // Neither SQLite rows nor session/view directories leaked, and parent remains intact.
      expect(h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM sessions").get()!.n).toBe(sessionsBefore)
      expect(readdirSync(h.hub.store.sessionsDir).sort()).toEqual(dirsBefore)
      expect(readdirSync(h.hub.sharedMemoryViews.rootDir).sort()).toEqual(viewsBefore)
      expect(existsSync(join(h.sessionDir(parent), "memory", "user.md"))).toBe(true)
    })
  })
})
