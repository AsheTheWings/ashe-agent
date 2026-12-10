import { describe, expect, test } from "bun:test"
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SessionEvent } from "@ashe-agent/protocol"
import { SCRATCH_FORK_MAX_BYTES } from "../src/context/constants.ts"
import { removeTree, sha256 } from "../src/sessions/files.ts"
import { AgentHarness, callTools, gate, hold, messageText, say, type Reply } from "./support/agent.ts"
import { waitFor } from "./support/cli.ts"
import { contextHarness, windowModel } from "./support/context.ts"

/** A checkpoint window of 120,000 tokens: ContextManagement starts past 80,000. */
const mid = windowModel("test/mid", 120_000)

const blob = (tokens: number) => callTools([{ name: "blob", args: { tokens } }])

/** A harness whose sessions run on `mid`, with the `blob` tool and auxiliary calls answered by default. */
const withHarness = async (body: (h: AgentHarness) => Promise<void>) => {
  const { h } = contextHarness({ models: [mid] })
  try {
    await body(h)
  } finally {
    await h.cleanup()
  }
}

const ofType = (events: ReadonlyArray<SessionEvent>, type: string) =>
  (events.map((event) => event.event) as Array<any>).filter((event) => event.type === type)
const runIds = (h: AgentHarness, id: string) => ofType(h.events(id), "RUN_STARTED").map((event) => event.runId as string)
const lastText = (h: AgentHarness) => h.model.last().messages.map(messageText).join("\n")

/** A reply that runs `act` when the model call arrives, as the turn's own tool work would, then says `text`. */
const doing =
  (act: () => void, text = "done"): Reply =>
  (call, signal) => {
    act()
    return say(text)(call, signal)
  }

/** Runs one turn of `text` in `id`, doing `act` during it. */
const turn = async (h: AgentHarness, id: string, text: string, act: () => void = () => {}) => {
  const ended = ofType(h.events(id), "RUN_FINISHED").length + ofType(h.events(id), "RUN_ERROR").length
  h.model.next(doing(act))
  h.input(id, text)
  await h.turnsEnded(id, ended + 1)
}

const research = (h: AgentHarness, id: string) => join(h.sessionDir(id), "research")
const readResearch = (h: AgentHarness, id: string) =>
  Object.fromEntries(readdirSync(research(h, id)).map((name) => [name, readFileSync(join(research(h, id), name), "utf8")]))
const roots = (h: AgentHarness) => [h.files.sessionsDir, h.files.timelinesDir, h.files.scratchRoot, h.hub.sharedMemoryViews.rootDir]
const entries = (h: AgentHarness) => roots(h).map((root) => (existsSync(root) ? readdirSync(root).sort() : []))
const count = (h: AgentHarness, table: string) => h.db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n

/** Publishes `files` as the session's next timelines generation, as a workflow's passed validation does. */
const publishTimelines = (h: AgentHarness, id: string, files: Record<string, string>) => {
  const state = h.hub.store.files
  const stored = Object.entries(files).map(([name, text]) => {
    const data = Buffer.from(text)
    return { name, data, sha256: sha256(data) }
  })
  const next = state.generations(id).timelines + 1
  const recorded = h.files.writeGeneration(id, next, stored)
  h.db.transaction(() => {
    state.putFiles(stored)
    state.recordGeneration(id, next, recorded, Date.now())
  })()
  h.files.pointTimelines(id, next)
  h.files.removeOtherGenerations(id, next)
  return next
}

/**
 * Makes the session's timelines directory a file, so writing a timelines
 * generation fails; returns its repair.
 */
const breakTimelinesDir = (h: AgentHarness, id: string) => {
  const dir = join(h.files.timelinesDir, id)
  removeTree(dir)
  writeFileSync(dir, "not a directory")
  return () => {
    unlinkSync(dir)
    mkdirSync(dir, { mode: 0o700 })
  }
}

describe("snapshots and restores", () => {
  test("active rewind validates before interrupting, refuses late input, and clears its queued input", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      const running = gate()
      h.model.next(hold(running.promise, say("first")), say("rerun"))
      h.input(id, "first")
      await h.calls(1)
      const firstRun = (h.events(id).find(({ event }) => event.type === "RUN_STARTED")!.event as any).runId
      await expect(h.hub.rewind(id, "missing-run", undefined, h.sender)).rejects.toThrow("no turn missing-run")
      expect(h.hub.isRunning(id)).toBe(true)

      h.input(id, "queued", "queue")
      const rewinding = h.hub.rewind(id, firstRun, "edited", h.sender)
      expect(() => h.input(id, "late", "queue")).toThrow("history is being changed")
      running.open()
      await rewinding
      await h.turnsEnded(id, 1)
      const rewound = h.events(id).find(({ event }) => event.type === "SESSION_REWOUND")!.event as any
      expect(rewound.clearedInputIds).toHaveLength(1)
      expect(h.events(id).some(({ event }) => event.type === "INPUT_RECEIVED" && event.text === "queued")).toBe(false)
      expect(h.events(id).some(({ event }) => event.type === "INPUT_RECEIVED" && event.text === "late")).toBe(false)
    })
  })

  test("a snapshot failure on an active rewind leaves its turn running, and a steering turn restores its own snapshot", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      const running = gate()
      h.model.next(hold(running.promise, say("first")))
      h.input(id, "first")
      await h.calls(1)
      const firstRun = (h.events(id).find(({ event }) => event.type === "RUN_STARTED")!.event as any).runId
      const files = h.hub.store.files as any
      const snapshot = files.snapshot
      files.snapshot = () => {
        throw new Error("injected snapshot failure")
      }
      await expect(h.hub.rewind(id, firstRun, undefined, h.sender)).rejects.toThrow("injected snapshot failure")
      expect(h.hub.isRunning(id)).toBe(true)
      files.snapshot = snapshot
      running.open()
      await h.turnsEnded(id, 1)

      const steering = h.create()
      const first = gate()
      h.model.next(
        (_call, signal) => {
          writeFileSync(join(research(h, steering), "a.md"), "A1")
          return hold(first.promise, say("first"))(_call, signal)
        },
        doing(() => writeFileSync(join(research(h, steering), "a.md"), "A2"), "steering"),
        say("rerun"),
      )
      const callsBefore = h.model.calls.length
      h.input(steering, "first")
      await h.calls(callsBefore + 1)
      h.input(steering, "steer")
      first.open()
      await h.turnsEnded(steering, 2)
      const steeringRun = (h.events(steering).filter(({ event }) => event.type === "RUN_STARTED")[1]!.event as any).runId
      expect(readResearch(h, steering)).toEqual({ "a.md": "A2" })
      h.hub.rewind(steering, steeringRun, undefined, h.sender)
      await waitFor("the steering rerun", () =>
        h.events(steering).some(({ event }) => event.type === "RUN_STARTED" && event.runId !== steeringRun) &&
        !h.hub.isRunning(steering)
          ? true
          : undefined,
      )
      expect(readResearch(h, steering)).toEqual({ "a.md": "A1" })
    })
  })

  test("a rewind restores research, replacing a symlink without following it, publishes memory, and leaves scratch", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      const outside = mkdtempSync(join(tmpdir(), "ashe-agent-outside-"))
      try {
        await turn(h, id, "t1", () => writeFileSync(join(research(h, id), "a.md"), "A1"))
        publishTimelines(h, id, { "timeline.md": "T1" })
        await turn(h, id, "t2", () => {
          writeFileSync(join(research(h, id), "a.md"), "A2")
          writeFileSync(join(research(h, id), "b.md"), "B2")
          writeFileSync(join(h.sessionDir(id), "scratch", "work.txt"), "kept")
        })
        publishTimelines(h, id, { "timeline.md": "T2", "other.md": "O2" })
        unlinkSync(join(research(h, id), "a.md"))
        writeFileSync(join(outside, "target.md"), "OUTSIDE")
        symlinkSync(join(outside, "target.md"), join(research(h, id), "a.md"))
        const generation = h.hub.store.files.generations(id).timelines

        let seen: Record<string, string> = {}
        h.model.next(doing(() => (seen = readResearch(h, id)), "again"))
        h.hub.rewind(id, runIds(h, id)[1]!, undefined, h.sender)
        await h.turnsEnded(id, 2)
        expect(seen).toEqual({ "a.md": "A1" })
        expect(lstatSync(join(research(h, id), "a.md")).isFile()).toBe(true)
        expect(readFileSync(join(outside, "target.md"), "utf8")).toBe("OUTSIDE")
        expect(readFileSync(join(h.sessionDir(id), "scratch", "work.txt"), "utf8")).toBe("kept")
        expect(h.hub.store.files.generations(id).timelines).toBe(generation + 1)
        expect(readdirSync(join(h.sessionDir(id), "timelines"))).toEqual(["timeline.md"])
        expect(readFileSync(join(h.sessionDir(id), "timelines", "timeline.md"), "utf8")).toBe("T1")
        expect(readdirSync(join(h.files.timelinesDir, id))).toEqual([String(generation + 1)])
        expect(h.hub.store.files.pendingRestore(id)).toBeNull()
        // Contents only the removed turn's snapshot and the replaced generation held are gone.
        expect(h.hub.store.conversation.contentBytes(sha256(Buffer.from("O2")))).toBeNull()
        expect(h.hub.store.conversation.contentBytes(sha256(Buffer.from("A1")))).not.toBeNull()
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    })
  })

  test("hidden Markdown files are research files, and a restore whose publish fails after its commit stays pending", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      // Entries named like research files that are not regular files are skipped, not opened.
      const socket = Bun.listen({ unix: join(research(h, id), "socket.md"), socket: { data() {} } })
      mkdirSync(join(research(h, id), "locked.md"), { mode: 0o000 })
      try {
        await turn(h, id, "t0")
      } finally {
        socket.stop(true)
      }
      expect(ofType(h.events(id), "RUN_FINISHED")).toHaveLength(1)
      expect(h.hub.store.files.snapshot(id, runIds(h, id)[0]!)).toEqual([])
      removeTree(join(research(h, id), "locked.md"))
      rmSync(join(research(h, id), "socket.md"), { force: true })
      await turn(h, id, "t1", () => writeFileSync(join(research(h, id), ".notes.md"), "N1"))
      await turn(h, id, "t2", () => {
        writeFileSync(join(research(h, id), ".notes.md"), "N2")
        writeFileSync(join(research(h, id), ".later.md"), "L2")
      })
      // An unwritable session directory fails the `memory` rename after the generation is recorded.
      chmodSync(h.sessionDir(id), 0o500)
      try {
        h.hub.rewind(id, runIds(h, id)[2]!, undefined, h.sender)
        expect(ofType(h.events(id), "SESSION_ERROR").at(-1)).toMatchObject({ code: "restore_failed" })
        expect(h.hub.store.files.pendingRestore(id)).not.toBeNull()
      } finally {
        chmodSync(h.sessionDir(id), 0o700)
      }
      let seen: Record<string, string> = {}
      h.model.next(doing(() => (seen = readResearch(h, id)), "rerun"))
      h.input(id, "go on", "queue")
      await h.turnsEnded(id, 3)
      expect(seen).toEqual({ ".notes.md": "N1" })
      expect(h.hub.store.files.pendingRestore(id)).toBeNull()
      expect(readlinkSync(join(h.sessionDir(id), "timelines"))).toBe(join(h.files.timelinesDir, id, String(h.hub.store.files.generations(id).timelines)))
    })
  })

  test("a fork writes its point's next-turn files, while the latest settled point with no next turn writes the current files", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      await turn(h, id, "t1", () => writeFileSync(join(research(h, id), "a.md"), "A1"))
      publishTimelines(h, id, { "timeline.md": "T1" })
      // A turn started by a notification alone changes research after the fork point.
      h.hub.store.conversation.addWaiting(
        id,
        {
          kind: "notification",
          inputId: "n1",
          component: { type: "notification", name: "test", heading: "Test", text: "# Test\n\nnote", sources: {} },
          trigger: "notification",
        },
        Date.now(),
      )
      h.model.next(doing(() => writeFileSync(join(research(h, id), "a.md"), "A-later")))
      h.hub.resumeWaiting()
      await h.turnsEnded(id, 2)
      publishTimelines(h, id, { "timeline.md": "T-later" })

      const atPoint = h.hub.fork(id, runIds(h, id)[0]!).id
      expect(readResearch(h, atPoint)).toEqual({ "a.md": "A1" })
      expect(readFileSync(join(h.sessionDir(atPoint), "timelines", "timeline.md"), "utf8")).toBe("T1")
      expect(readlinkSync(join(h.sessionDir(atPoint), "timelines"))).toBe(join(h.files.timelinesDir, atPoint, "1"))

      const whole = h.hub.fork(id, undefined).id
      expect(readResearch(h, whole)).toEqual({ "a.md": "A1" })
      expect(readFileSync(join(h.sessionDir(whole), "timelines", "timeline.md"), "utf8")).toBe("T1")
      expect(readResearch(h, id)).toEqual({ "a.md": "A-later" })

      const current = h.create()
      await turn(h, current, "only")
      writeFileSync(join(research(h, current), "a.md"), "A-current")
      publishTimelines(h, current, { "timeline.md": "T-current" })
      const latest = h.hub.fork(current, undefined).id
      expect(readResearch(h, latest)).toEqual({ "a.md": "A-current" })
      expect(readFileSync(join(h.sessionDir(latest), "timelines", "timeline.md"), "utf8")).toBe("T-current")
    })
  })

  test("a failed restore stays pending, holding the rerun and an edit, refusing fork and rewind, until a request completes it", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      await turn(h, id, "t1", () => writeFileSync(join(research(h, id), "a.md"), "A1"))
      await turn(h, id, "t2", () => writeFileSync(join(research(h, id), "a.md"), "A2"))
      const repair = breakTimelinesDir(h, id)
      h.hub.rewind(id, runIds(h, id)[1]!, "t2 edited", h.sender)
      expect(ofType(h.events(id), "SESSION_ERROR").at(-1)).toMatchObject({ code: "restore_failed" })
      expect(ofType(h.events(id), "SESSION_ERROR").at(-1).runId).toBeUndefined()
      h.input(id, "meanwhile", "queue")
      expect(h.hub.isRunning(id)).toBe(false)
      expect(h.hub.store.conversation.waiting(id).filter((entry) => entry.kind === "user").map((entry) => entry.kind === "user" && entry.text)).toEqual([
        "t2 edited",
        "meanwhile",
      ])
      expect(() => h.hub.fork(id, undefined)).toThrow("being restored")
      expect(() => h.hub.rewind(id, runIds(h, id)[0]!, undefined, h.sender)).toThrow("being restored")

      repair()
      let seen: Record<string, string> = {}
      h.model.next(doing(() => (seen = readResearch(h, id)), "rerun"), say("meanwhile"), say("later"))
      h.input(id, "later", "queue")
      await h.turnsEnded(id, 4)
      expect(seen).toEqual({ "a.md": "A1" })
      expect(ofType(h.events(id), "INPUT_RECEIVED").map((event) => event.text)).toEqual(["t1", "t2 edited", "meanwhile", "later"])
    })
  })

  test("a restore a crash interrupted completes at server start before its rerun turn starts", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      await turn(h, id, "t1", () => writeFileSync(join(research(h, id), "a.md"), "A1"))
      await turn(h, id, "t2", () => writeFileSync(join(research(h, id), "a.md"), "A2"))
      const repair = breakTimelinesDir(h, id)
      h.hub.rewind(id, runIds(h, id)[1]!, undefined, h.sender)
      await h.hub.stop()
      repair()
      let seen: Record<string, string> = {}
      h.model.next(doing(() => (seen = readResearch(h, id)), "rerun"))
      await h.restart()
      await h.turnsEnded(id, 2)
      expect(seen).toEqual({ "a.md": "A1" })
      expect(h.hub.store.files.pendingRestore(id)).toBeNull()
    })
  })

  test("a restore failing at server start defers the timelines check and turns until a later input completes it", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      await turn(h, id, "t1")
      await turn(h, id, "t2")
      const repair = breakTimelinesDir(h, id)
      h.hub.rewind(id, runIds(h, id)[1]!, undefined, h.sender)
      const errors = ofType(h.events(id), "SESSION_ERROR").length
      await h.restart()
      expect(ofType(h.events(id), "SESSION_ERROR").slice(errors).map((event) => event.code)).toEqual(["timelines_publish_failed", "restore_failed"])
      expect(h.hub.isRunning(id)).toBe(false)
      expect(h.hub.store.files.generations(id).timelinesRestore).toBe(0)
      expect(h.hub.store.conversation.waiting(id).some((entry) => entry.kind === "user")).toBe(true)

      repair()
      h.model.next(say("rerun"), say("later"))
      h.input(id, "later", "queue")
      await h.turnsEnded(id, 3)
      expect(ofType(h.events(id), "INPUT_RECEIVED").map((event) => event.text)).toEqual(["t1", "t2", "later"])
      expect(h.model.calls.slice(-2).map(({ call }) => call.messages.map(messageText).join("\n")).join("\n")).not.toContain("Timelines Restored")
      expect(h.hub.store.files.generations(id).timelinesRestore).toBe(0)
    })
  })

  test("a server start settles a pending restore, interrupted results, and a timelines mismatch before any turn starts", async () => {
    await withHarness(async (h) => {
      const restoring = h.create()
      await turn(h, restoring, "t1")
      await turn(h, restoring, "t2")
      const running = h.create()
      h.model.next(blob(72_000), say("filled"))
      h.input(running, "fill")
      await h.turnsEnded(running, 1)
      const mismatched = h.create()
      await turn(h, mismatched, "m1")
      publishTimelines(h, mismatched, { "timeline.md": "T" })

      const repair = breakTimelinesDir(h, restoring)
      h.hub.rewind(restoring, runIds(h, restoring)[1]!, undefined, h.sender)
      repair()
      // A ContextManagement workflow whose draft holds a new secondary timeline is left running.
      const draft = join(h.sessionDir(running), "timelines-draft", "notes.md")
      h.model.next(blob(7_000), hold(new Promise(() => {})))
      h.input(running, "long")
      await waitFor("ContextManagement workflow", () => (ofType(h.events(running), "WORKFLOW_STARTED").length > 0 ? true : undefined))
      writeFileSync(draft, "---\ndescription: Notes\n---\n")
      expect(h.hub.isRunning(running)).toBe(true)
      h.input(running, "after restart", "queue")
      const generation = join(h.files.timelinesDir, mismatched, String(h.hub.store.files.generations(mismatched).timelines))
      chmodSync(generation, 0o755)
      writeFileSync(join(generation, "stray.md"), "stray")
      chmodSync(generation, 0o555)

      // The interrupted turn pauses automatic draining; sendNow runs the queued input through ContextManagement and continuation.
      h.model.next(say("rerun"), say("restored"), say("after"), say("continued"))
      await h.restart()
      expect(readFileSync(join(h.sessionDir(running), "timelines", "notes.md"), "utf8")).toBe("---\ndescription: Notes\n---\n")
      await h.turnsEnded(restoring, 2)
      await h.turnsEnded(mismatched, 2)
      const frozen = h.hub.observe(running)
      expect(frozen.execution.canRetry).toBe(true)
      expect(frozen.execution.retryReason).toBe("interrupted")
      const heldInput = frozen.pending.find((item) => item.kind === "user" && item.text === "after restart")!
      expect(heldInput).toBeDefined()
      h.hub.sendNowWaitingInput(running, heldInput.inputId)
      await h.turnsEnded(running, 3)
      const types = h.types(running)
      expect(types.indexOf("RUN_STARTED", types.indexOf("RUN_INTERRUPTED"))).toBeGreaterThan(types.indexOf("RUN_INTERRUPTED"))
      expect(h.hub.store.files.pendingRestore(restoring)).toBeNull()
      const restored = h.model.calls.map(({ call }) => call.messages.map(messageText).join("\n")).find((text) => text.includes("# Timelines Restored"))!
      expect(restored).toContain("These files in `timelines/` changed outside ContextManagement: `timelines/stray.md`.")
      expect(ofType(h.events(mismatched), "RUN_STARTED").at(-1)).toMatchObject({ cause: "notification", userMessageIds: [] })
      expect(readdirSync(join(h.sessionDir(mismatched), "timelines"))).toEqual(["timeline.md"])
    })
  })
})

describe("timelines generations", () => {
  test("a ContextManagement workflow whose validation passes publishes its draft as the next read-only generation", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      publishTimelines(h, id, { "old.md": "---\ndescription: Old\n---\n" })
      const before = h.hub.store.files.generations(id).timelines
      h.model.next(blob(72_000), say("filled"))
      h.input(id, "fill")
      await h.turnsEnded(id, 1)
      const draft = join(h.sessionDir(id), "timelines-draft")
      const edit = () => {
        expect(readdirSync(draft).sort()).toEqual(["old.md"])
        rmSync(join(draft, "old.md"))
        writeFileSync(join(draft, "new.md"), "---\ndescription: New\n---\n")
      }
      h.model.next(blob(7_000), doing(edit, "in order"), say("continued"))
      h.input(id, "go")
      await h.turnsEnded(id, 3)
      const generation = h.hub.store.files.generations(id).timelines
      expect(generation).toBe(before + 1)
      const timelines = join(h.sessionDir(id), "timelines")
      expect(readlinkSync(timelines)).toBe(join(h.files.timelinesDir, id, String(generation)))
      expect(readdirSync(timelines)).toEqual(["new.md"])
      expect(lstatSync(join(timelines, "new.md")).mode & 0o777).toBe(0o444)
      expect(existsSync(draft)).toBe(false)
      expect(readdirSync(join(h.files.timelinesDir, id))).toEqual([String(generation)])
      expect(lastText(h)).not.toContain("# Timelines Restored")
    })
  })

  test("timelines is read-only, and a changed, added, or relinked file is republished with a timelines restored component", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      publishTimelines(h, id, { "a.md": "A", "b.md": "B" })
      const timelines = join(h.sessionDir(id), "timelines")
      expect(() => writeFileSync(join(timelines, "new.md"), "x")).toThrow()
      expect(() => writeFileSync(join(timelines, "a.md"), "x")).toThrow()
      expect(lstatSync(timelines).isSymbolicLink()).toBe(true)

      const generation = () => join(h.files.timelinesDir, id, String(h.hub.store.files.generations(id).timelines))
      const restoredPaths = () => {
        const text = lastText(h)
        return text.slice(text.lastIndexOf("# Timelines Restored")).split("\n")[2]
      }
      chmodSync(join(generation(), "a.md"), 0o644)
      writeFileSync(join(generation(), "a.md"), "changed")
      await turn(h, id, "t1")
      expect(restoredPaths()).toStartWith("These files in `timelines/` changed outside ContextManagement: `timelines/a.md`.")
      expect(readFileSync(join(timelines, "a.md"), "utf8")).toBe("A")
      expect(lstatSync(join(timelines, "a.md")).mode & 0o777).toBe(0o444)

      chmodSync(generation(), 0o755)
      writeFileSync(join(generation(), "added.md"), "added")
      chmodSync(generation(), 0o555)
      await turn(h, id, "t2")
      expect(restoredPaths()).toStartWith("These files in `timelines/` changed outside ContextManagement: `timelines/added.md`.")
      expect(readdirSync(timelines).sort()).toEqual(["a.md", "b.md"])

      const elsewhere = mkdtempSync(join(tmpdir(), "ashe-agent-elsewhere-"))
      try {
        unlinkSync(timelines)
        symlinkSync(elsewhere, timelines)
        await turn(h, id, "t3")
        expect(restoredPaths()).toStartWith("These files in `timelines/` changed outside ContextManagement: `timelines`.")
        expect(readlinkSync(timelines)).toBe(generation())
        expect(readdirSync(elsewhere)).toEqual([])
      } finally {
        rmSync(elsewhere, { recursive: true, force: true })
      }
      expect(h.hub.store.files.generations(id).timelinesRestore).toBe(3)
      expect(readdirSync(join(h.files.timelinesDir, id))).toHaveLength(1)
    })
  })

  test("a missing timelines directory, an unlistable generation, and a directory at `timelines` are republished, and a touch is not", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      publishTimelines(h, id, { "a.md": "A" })
      const timelines = join(h.sessionDir(id), "timelines")
      const generation = () => join(h.files.timelinesDir, id, String(h.hub.store.files.generations(id).timelines))
      const restores = () => h.hub.store.files.generations(id).timelinesRestore

      // The timelines check at server start republishes into a recreated timelines directory.
      removeTree(join(h.files.timelinesDir, id))
      h.model.next(say("noted"))
      await h.restart()
      await h.turnsEnded(id, 1)
      expect(restores()).toBe(1)
      expect(readFileSync(join(timelines, "a.md"), "utf8")).toBe("A")

      chmodSync(generation(), 0o000)
      await turn(h, id, "t1")
      expect(restores()).toBe(2)
      expect(lastText(h)).toContain("changed outside ContextManagement: `timelines`.")

      unlinkSync(timelines)
      mkdirSync(join(timelines, "inner"), { recursive: true })
      await turn(h, id, "t2")
      expect(restores()).toBe(3)
      expect(lstatSync(timelines).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(timelines, "a.md"), "utf8")).toBe("A")

      // Changed metadata with the recorded bytes is no mismatch.
      utimesSync(join(generation(), "a.md"), new Date(0), new Date(0))
      await turn(h, id, "t3")
      expect(restores()).toBe(3)
    })
  })

  test("a session lacking timelines/ and its generation dir republishes on start and repairs its memory symlink", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      publishTimelines(h, id, { "history.md": "---\ndescription: History\n---\n" })
      const staleTarget = mkdtempSync(join(tmpdir(), "ashe-agent-stale-mem-"))
      try {
        unlinkSync(join(h.sessionDir(id), "timelines"))
        removeTree(join(h.files.timelinesDir, id))
        unlinkSync(join(h.sessionDir(id), "memory"))
        symlinkSync(staleTarget, join(h.sessionDir(id), "memory"))
        h.db.query("DELETE FROM session_memory_views WHERE session_id = ?").run(id)
        await h.restart()
        expect(h.hub.store.files.generations(id).timelinesRestore).toBe(0)
        expect(h.hub.store.conversation.waiting(id)).toEqual([])
        expect(lstatSync(join(h.sessionDir(id), "timelines")).isSymbolicLink()).toBe(true)
        expect(readFileSync(join(h.sessionDir(id), "timelines", "history.md"), "utf8")).toBe("---\ndescription: History\n---\n")
        expect(lstatSync(join(h.sessionDir(id), "memory")).isSymbolicLink()).toBe(true)
        expect(readlinkSync(join(h.sessionDir(id), "memory"))).toStartWith(join(h.hub.sharedMemoryViews.rootDir, id))
        expect(readdirSync(join(h.sessionDir(id), "memory")).sort()).toEqual(["memory.md", "user.md"])
      } finally {
        rmSync(staleTarget, { recursive: true, force: true })
      }
    })
  })

  test("a publish a crash interrupted is completed at server start, and a reader of the old generation reads it whole", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      publishTimelines(h, id, { "a.md": "A".repeat(100_000) })
      const reader = openSync(join(h.sessionDir(id), "timelines", "a.md"), "r")
      try {
        const state = h.hub.store.files
        const stored = [{ name: "a.md", data: Buffer.from("NEW"), sha256: sha256(Buffer.from("NEW")) }]
        const next = state.generations(id).timelines + 1
        const recorded = h.files.writeGeneration(id, next, stored)
        h.db.transaction(() => {
          state.putFiles(stored)
          state.recordGeneration(id, next, recorded, Date.now())
        })()
        // The server stops before the symlink is renamed into place.
        await h.restart()
        expect(readlinkSync(join(h.sessionDir(id), "timelines"))).toBe(join(h.files.timelinesDir, id, String(next)))
        expect(readdirSync(join(h.files.timelinesDir, id))).toEqual([String(next)])
        expect(readFileSync(join(h.sessionDir(id), "timelines", "a.md"), "utf8")).toBe("NEW")
        expect(h.hub.store.conversation.waiting(id)).toEqual([])
        const buffer = Buffer.alloc(200_000)
        expect(buffer.subarray(0, readSync(reader, buffer)).toString()).toBe("A".repeat(100_000))
      } finally {
        closeSync(reader)
      }
    })
  })
})

describe("scratch", () => {
  test("scratch links to the run-owned scratch root, a fork copies it with symlinks and without a FIFO, and a lost target is recreated", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      const link = join(h.sessionDir(id), "scratch")
      expect(readlinkSync(link)).toBe(join(h.files.scratchRoot, id))
      expect(lstatSync(join(h.files.scratchRoot, id)).isDirectory()).toBe(true)
      mkdirSync(join(link, "dir"))
      writeFileSync(join(link, "dir", "file.txt"), "content")
      chmodSync(join(link, "dir"), 0o555)
      symlinkSync("dir/file.txt", join(link, "alias"))
      expect(Bun.spawnSync(["mkfifo", join(link, "pipe")]).exitCode).toBe(0)
      await turn(h, id, "t1")

      const fork = h.hub.fork(id, undefined).id
      const copied = join(h.files.scratchRoot, fork)
      expect(readFileSync(join(copied, "dir", "file.txt"), "utf8")).toBe("content")
      expect(lstatSync(join(copied, "dir")).mode & 0o777).toBe(0o555)
      expect(readlinkSync(join(copied, "alias"))).toBe("dir/file.txt")
      expect(existsSync(join(copied, "pipe"))).toBe(false)
      await turn(h, fork, "in fork")
      expect(lastText(h)).toContain("a copy of `scratch/`, without 1 sockets, FIFOs, and devices.")

      removeTree(join(h.files.scratchRoot, id))
      await turn(h, id, "t2")
      expect(lstatSync(join(h.files.scratchRoot, id)).isDirectory()).toBe(true)
      expect(lastText(h)).toContain("# Scratch Lost\n\nThe contents of `scratch/` were lost")
      expect(h.hub.store.files.generations(id).scratch).toBe(1)
    })
  })

  test("a fork over the scratch limit, a failed fork, and a failed create leave nothing behind", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      await turn(h, id, "t1", () => writeFileSync(join(research(h, id), "a.md"), "A1"))
      const before = entries(h)
      const rows = ["sessions", "checkpoint_windows", "window_items", "memory_generations", "session_memory_views", "contents"].map((table) => count(h, table))
      const big = join(h.files.scratchRoot, id, "big")
      writeFileSync(big, "")
      truncateSync(big, SCRATCH_FORK_MAX_BYTES + 1)
      expect(() => h.hub.fork(id, undefined)).toThrow(`holds ${SCRATCH_FORK_MAX_BYTES + 1} bytes, over the fork limit of ${SCRATCH_FORK_MAX_BYTES} bytes`)
      expect(entries(h)).toEqual(before)
      unlinkSync(big)

      h.db.run("CREATE TRIGGER fail_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'injected'); END")
      expect(() => h.hub.fork(id, undefined)).toThrow("injected")
      expect(() => h.create()).toThrow("injected")
      h.db.run("DROP TRIGGER fail_session")
      expect(entries(h)).toEqual(before)
      expect(["sessions", "checkpoint_windows", "window_items", "memory_generations", "session_memory_views", "contents"].map((table) => count(h, table))).toEqual(rows)
      expect(readResearch(h, id)).toEqual({ "a.md": "A1" })
    })
  })

  test("a server start removes the files of unrecorded sessions without following symlinks, and keeps every other entry", async () => {
    await withHarness(async (h) => {
      const id = h.create()
      const outside = mkdtempSync(join(tmpdir(), "ashe-agent-outside-"))
      try {
        writeFileSync(join(outside, "keep.txt"), "keep")
        // What a crashed create and a crashed fork left, without rows.
        for (const crashed of ["crashedcreat", "crashedfork1"]) {
          for (const root of roots(h)) {
            mkdirSync(join(root, crashed, "inner"), { recursive: true })
            symlinkSync(outside, join(root, crashed, "inner", "link"))
          }
          chmodSync(join(h.files.timelinesDir, crashed, "inner"), 0o555)
        }
        mkdirSync(join(h.files.sessionsDir, "not-a-session"))
        await h.restart()
        for (const root of roots(h)) {
          expect(readdirSync(root).sort()).toEqual(root === h.files.sessionsDir ? [id, "not-a-session"].sort() : [id])
        }
        expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep")
        expect(readdirSync(h.sessionDir(id)).sort()).toEqual(["memory", "research", "scratch", "timelines"])
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    })
  })
})
