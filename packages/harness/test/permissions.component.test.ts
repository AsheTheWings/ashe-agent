import { mkdirSync, realpathSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import type { SessionEvent } from "@ashe-agent/protocol"
import { ErrorCode } from "@ashe-agent/protocol"
import { IntegrityFailure } from "../src/agent/failure.ts"
import { untitledTitle } from "../src/titles/registry.ts"
import { evaluate } from "../src/permissions/rules.ts"
import type { SessionSetup } from "../src/sessions/hub.ts"
import { ProtocolError } from "../src/server/websocket.ts"
import { waitFor } from "./support/cli.ts"
import { AgentHarness, callTools, developerItems, messageText, say, toolResults } from "./support/agent.ts"

const withHarness = async (options: ConstructorParameters<typeof AgentHarness>[0], body: (harness: AgentHarness) => Promise<void>) => {
  const harness = new AgentHarness(options)
  try {
    await body(harness)
  } finally {
    await harness.cleanup()
  }
}

const ofType = (events: ReadonlyArray<SessionEvent>, type: string) =>
  (events.map((event) => event.event) as Array<any>).filter((event) => event.type === type)
const requests = (h: AgentHarness, id: string) => ofType(h.events(id), "PERMISSION_REQUESTED")
const resolutions = (h: AgentHarness, id: string) => ofType(h.events(id), "PERMISSION_RESOLVED")
const results = (h: AgentHarness, id: string) => toolResults(h.events(id))
const waitRequests = (h: AgentHarness, id: string, count: number) =>
  waitFor(`${count} permission requests`, () => (requests(h, id).length >= count ? requests(h, id) : undefined), 10_000)
const lastRunId = (h: AgentHarness, id: string) => ofType(h.events(id), "TURN_STARTED").at(-1)!.runId as string

const expectProtocolError = (run: () => void, code: number) => {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolError)
    expect((error as ProtocolError).error.code).toBe(code)
    return
  }
  throw new Error("expected a protocol error")
}

describe("permission paths", () => {
  test("a title change at the next UserTurn applies that title's loaded policy", async () => {
    const policies: Record<string, { edit: "ask" | "deny" }> = {
      writer: { edit: "deny" },
      reviewer: { edit: "ask" },
    }
    const setup: SessionSetup = {
      resolve: (title) =>
        title === null
          ? untitledTitle
          : { ...untitledTitle, key: title, permission: policies[title] ?? null },
      userInstructions: () => null,
      catalogs: () => ({ skills: null, codeMode: null }),
      titles: () => ({
        titles: Object.keys(policies).map((key) => ({
          key,
          title: key,
          description: null,
          preferredSettings: null,
          titleFile: { state: "absent" as const },
          builtin: true,
          providerId: null,
          toolsets: [],
        })),
        defaultTitle: null,
      }),
    }
    await withHarness({ setup }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("writer"))
      h.hub.input(id, "writer", "steer", h.sender, { selection: { title: "writer" } })
      await h.turnsEnded(id, 1)
      expect(results(h, id)[0]).toMatchObject({ outcome: "failed", content: expect.stringContaining("not offered in this request") })

      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("reviewer"))
      h.hub.input(id, "reviewer", "steer", h.sender, { selection: { title: "reviewer" } })
      const request = (await waitRequests(h, id, 1))[0]!
      h.hub.cancel(id)
      await h.turnsEnded(id, 2)
      expect(request).toMatchObject({ permission: "edit" })
    })
  })

  test("admission catalogs use the effective title's grants in both directions", async () => {
    const setup: SessionSetup = {
      resolve: (title) => (title === null ? untitledTitle : { ...untitledTitle, key: title }),
      userInstructions: () => null,
      catalogs: (rules) => ({
        skills: [
          evaluate(rules, "skill", "writer-skill") === "deny" ? null : "catalog: writer",
          evaluate(rules, "skill", "reviewer-skill") === "deny" ? null : "catalog: reviewer",
        ].filter((value): value is string => value !== null).join("\n") || null,
        codeMode: null,
      }),
      titles: () => ({
        titles: ["writer", "reviewer"].map((key) => ({
          key,
          title: key,
          description: null,
          preferredSettings: null,
          titleFile: { state: "absent" as const },
          builtin: true,
          providerId: null,
          toolsets: [],
        })),
        defaultTitle: null,
      }),
    }
    await withHarness({ setup, permission: { skill: "deny" } }, async (h) => {
      const id = h.create()
      h.hub.store.addGrants(id, "writer", "skill", ["writer-skill"])
      h.hub.store.addGrants(id, "reviewer", "skill", ["reviewer-skill"])
      h.model.next(say("writer"))
      h.hub.input(id, "writer", "steer", h.sender, { selection: { title: "writer" } })
      await h.turnsEnded(id, 1)
      const writerTurn = lastRunId(h, id)
      const writer = developerItems(h.events(id))
        .filter((item) => item.turnId === writerTurn)
        .flatMap((item) => item.components.map((component) => component.text))
        .join("\n")
      expect(writer).toContain("catalog: writer")
      expect(writer).not.toContain("catalog: reviewer")

      h.model.next(say("reviewer"))
      h.hub.input(id, "reviewer", "steer", h.sender, { selection: { title: "reviewer" } })
      await h.turnsEnded(id, 2)
      const reviewerTurn = lastRunId(h, id)
      const reviewer = developerItems(h.events(id))
        .filter((item) => item.turnId === reviewerTurn)
        .flatMap((item) => item.components.map((component) => component.text))
        .join("\n")
      expect(reviewer).toContain("catalog: reviewer")
      expect(reviewer).not.toContain("catalog: writer")
    })
  })

  test("relative, symlinked, `..` after a symlink, absent, and dangling paths are decided by their resolved paths", async () => {
    await withHarness({ permission: { edit: { "~/sessions/*/real/*": "deny", "~/sessions/*/outside/*": "deny" } } }, async (h) => {
      const id = h.create()
      const dir = h.sessionDir(id)
      mkdirSync(join(dir, "real"))
      mkdirSync(join(dir, "work"))
      mkdirSync(join(dir, "outside", "inner"), { recursive: true })
      symlinkSync(join(dir, "real"), join(dir, "link"))
      symlinkSync(join(dir, "outside", "inner"), join(dir, "work", "deep"), "dir")
      symlinkSync("../real/target", join(dir, "work", "dangling"))
      h.model.next(
        callTools([
          { name: "touch", args: { paths: ["real/a"] } },
          { name: "touch", args: { paths: [join(dir, "link", "a")] } },
          { name: "touch", args: { paths: ["link/new/deeper/file"] } },
          { name: "touch", args: { paths: ["other/../link/b"] } },
          { name: "touch", args: { paths: ["work/deep/../a"] } },
          { name: "touch", args: { paths: ["work/dangling"] } },
          { name: "touch", args: { paths: ["other/a"] } },
        ]),
        say("done"),
      )
      h.input(id, "go")
      await h.turnsEnded(id, 1)
      const contents = results(h, id).map((result) => result.content as string)
      expect(contents.slice(0, 6).every((content) => content.includes("denied by configuration"))).toBe(true)
      expect(contents[6]).toBe("touched other/a")
      expect(ofType(h.events(id), "TOOL_EXECUTION_STARTED")).toHaveLength(1)
      expect(realpathSync(join(dir, "link"))).toBe(join(realpathSync(dir), "real"))
    })
  })
})

describe("permission requests", () => {
  test("deny refuses a call; ask waits until once lets it run; a second answer is an error", async () => {
    await withHarness({ permission: { edit: { "*": "ask", "*secret*": "deny" } } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["secret"] } }, { name: "touch", args: { paths: ["a", "b"] } }]), say("done"))
      h.input(id, "go")
      const [request] = await waitRequests(h, id, 1)
      const root = realpathSync(h.sessionDir(id))
      expect(request).toMatchObject({ permission: "edit", subjects: [join(root, "a"), join(root, "b")], patterns: [join(root, "a"), join(root, "b")] })
      expect(results(h, id)).toHaveLength(1)
      expect(results(h, id)[0]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
      expect(h.hub.isRunning(id)).toBe(true)
      expect(h.model.calls).toHaveLength(1)
      h.answer(id, request.requestId, "once")
      await h.turnsEnded(id, 1)
      expect(results(h, id)[1]).toMatchObject({ outcome: "success", content: "touched a b" })
      expect(resolutions(h, id)).toEqual([{ type: "PERMISSION_RESOLVED", requestId: request.requestId, answer: "once", sender: h.sender }])
      expect(h.hub.store.grants(id)).toEqual([])
      expectProtocolError(() => h.answer(id, request.requestId, "always"), ErrorCode.alreadyResolved)
      expectProtocolError(() => h.answer(id, crypto.randomUUID(), "once"), ErrorCode.notFound)
    })
  })

  test("always runs the call, adds a session grant, and approves the session's other asks it covers", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "pair", args: { a: "x", b: "x" } }]), say("done"))
      h.input(id, "go")
      const [first, second] = await waitRequests(h, id, 2)
      h.answer(id, first.requestId, "always")
      await h.turnsEnded(id, 1)
      expect(results(h, id)[0]).toMatchObject({ outcome: "success", content: "x: allowed, x: allowed" })
      expect(resolutions(h, id)).toEqual([
        { type: "PERMISSION_RESOLVED", requestId: first.requestId, answer: "always", sender: h.sender },
        { type: "PERMISSION_RESOLVED", requestId: second.requestId, answer: "always" },
      ])
      expect(h.hub.store.grants(id)).toEqual([{ permission: "edit", pattern: "x", action: "allow" }])
      // The grant now allows `x` without an ask, while `y` still asks.
      h.model.next(callTools([{ name: "pair", args: { a: "x", b: "y" } }]), say("done"))
      h.input(id, "again")
      const asked = await waitRequests(h, id, 3)
      expect(asked[2]).toMatchObject({ subjects: ["y"] })
      h.answer(id, asked[2].requestId, "once")
      await h.turnsEnded(id, 2)
      expect(results(h, id)[1]).toMatchObject({ content: "x: allowed, y: allowed" })
    })
  })

  test("a grant persistence failure withdraws the ask and stops the turn as an integrity failure", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]))
      h.input(id, "go")
      const [request] = await waitRequests(h, id, 1)
      ;(h.hub.store as any).addGrants = () => {
        throw new IntegrityFailure("injected grant failure")
      }
      h.answer(id, request.requestId, "always")
      await h.turnsEnded(id, 1)
      expect(ofType(h.events(id), "PERMISSION_WITHDRAWN")).toHaveLength(1)
      expect(ofType(h.events(id), "TURN_ERROR")).toMatchObject([{ code: "state_integrity_failed" }])
      expect(results(h, id)).toMatchObject([{ outcome: "failed" }])
      expect(ofType(h.events(id), "TOOL_EXECUTION_STARTED")).toEqual([])
    })
  })

  test("an action settlement write failure rejects the permission wait and stops the turn", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]))
      h.input(id, "go")
      const [request] = await waitRequests(h, id, 1)
      const append = h.hub.store.appendEvent.bind(h.hub.store)
      h.hub.store.appendEvent = (sessionId, body, timestamp) => {
        if (body.type === "ACTION_SETTLED") throw new Error("injected action settlement failure")
        return append(sessionId, body, timestamp)
      }
      expect(() => h.answer(id, request.requestId, "always")).toThrow("injected action settlement failure")
      await h.turnsEnded(id, 1)
      expect(ofType(h.events(id), "TURN_ERROR")).toMatchObject([{ code: "state_integrity_failed" }])
      expect(ofType(h.events(id), "PERMISSION_WITHDRAWN")).toHaveLength(1)
      expect(results(h, id)).toMatchObject([{ outcome: "failed" }])
      expect(ofType(h.events(id), "TOOL_EXECUTION_STARTED")).toEqual([])
    })
  })

  test("an attention-clear write failure during settlement still detaches and stops the turn", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]))
      h.input(id, "go")
      const [request] = await waitRequests(h, id, 1)
      const append = h.hub.store.appendEvent.bind(h.hub.store)
      h.hub.store.appendEvent = (sessionId, body, timestamp) => {
        if (body.type === "ACTION_ATTENTION" && !body.needsHumanInput) {
          throw new Error("injected attention clear failure")
        }
        return append(sessionId, body, timestamp)
      }
      expect(() => h.answer(id, request.requestId, "once")).toThrow("injected attention clear failure")
      await h.turnsEnded(id, 1)
      expect(h.hub.observe(id).pendingActions).toEqual([])
      expect(ofType(h.events(id), "TURN_ERROR")).toMatchObject([{ code: "state_integrity_failed" }])
      expect(ofType(h.events(id), "PERMISSION_WITHDRAWN")).toHaveLength(1)
      expect(ofType(h.events(id), "TOOL_EXECUTION_STARTED")).toEqual([])
    })
  })

  test("an invalid completion is refused without closing the request, and a withdrawal write failure stops the turn", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]))
      h.input(id, "go")
      const [request] = await waitRequests(h, id, 1)
      const assignment = h.permissionAssignment(id, request.requestId)
      expect(() =>
        h.hub.actions.complete(assignment.connectionId, assignment.principal, id, assignment.actionId, { answer: "not-a-decision" }),
      ).toThrow("invalid result")
      expect(h.hub.observe(id).pendingActions).toHaveLength(1)

      const append = h.hub.store.appendEvent.bind(h.hub.store)
      let failed = false
      h.hub.store.appendEvent = (sessionId, body, timestamp) => {
        if (body.type === "PERMISSION_WITHDRAWN" && !failed) {
          failed = true
          throw new Error("injected withdrawal failure")
        }
        return append(sessionId, body, timestamp)
      }
      h.hub.actions.cancel(assignment.actionId, "canceled")
      await h.turnsEnded(id, 1)
      expect(ofType(h.events(id), "TURN_ERROR")).toMatchObject([{ code: "state_integrity_failed" }])
      expect(ofType(h.events(id), "PERMISSION_WITHDRAWN")).toHaveLength(1)
      expect(results(h, id)).toMatchObject([{ outcome: "failed" }])
      expect(ofType(h.events(id), "TOOL_EXECUTION_STARTED")).toEqual([])
    })
  })

  test("a plain reject declines the call and ends the turn; later model calls include the declined result", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }, { name: "echo", args: { text: "later" } }]))
      h.input(id, "go")
      const [request] = await waitRequests(h, id, 1)
      h.answer(id, request.requestId, "reject")
      await h.turnsEnded(id, 1)
      expect(h.model.calls).toHaveLength(1)
      expect(results(h, id).map((result) => result.outcome)).toEqual(["declined", "canceled"])
      expect(ofType(h.events(id), "TOOL_EXECUTION_STARTED")).toHaveLength(0)
      expect(results(h, id)[1]!.content).toContain("before it started")
      expect(ofType(h.events(id), "TURN_FINISHED").at(-1)).toMatchObject({ outcome: { type: "cancelled" } })
      expect(h.hub.store.turns(id)[0]!.status).toBe("cancelled")
      h.model.next(say("ok"))
      h.input(id, "next")
      await h.turnsEnded(id, 2)
      expect(h.model.last().messages.map(messageText).join("\n")).toContain("The user declined this tool call.")
    })
  })

  test("a reject with a message fails the call with it, rejects the session's other asks, and the turn goes on", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "pair", args: { a: "x", b: "y" } }, { name: "touch", args: { paths: ["a"] } }]), say("done"))
      h.input(id, "go")
      const [first, second] = await waitRequests(h, id, 2)
      h.answer(id, second.requestId, "reject", "use z")
      const [, , third] = await waitRequests(h, id, 3)
      expect(resolutions(h, id)).toEqual([
        { type: "PERMISSION_RESOLVED", requestId: second.requestId, answer: "reject", message: "use z", sender: h.sender },
        { type: "PERMISSION_RESOLVED", requestId: first.requestId, answer: "reject", message: "use z" },
      ])
      expect(results(h, id)[0]).toMatchObject({ content: "x: use z, y: use z" })
      h.answer(id, third.requestId, "reject", "not a")
      await h.turnsEnded(id, 1)
      expect(results(h, id)[1]).toMatchObject({ outcome: "failed", content: "The user rejected this tool call: not a" })
      // Only `pair` ran; the rejected `touch` never started.
      expect(ofType(h.events(id), "TOOL_EXECUTION_STARTED").map((event) => event.toolCallId)).toEqual([results(h, id)[0]!.toolCallId])
      expect(h.model.calls).toHaveLength(2)
    })
  })

  test("canceling a turn withdraws its ask", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]))
      h.input(id, "go")
      const [request] = await waitRequests(h, id, 1)
      h.hub.cancel(id)
      await h.turnsEnded(id, 1)
      expect(ofType(h.events(id), "PERMISSION_WITHDRAWN")).toEqual([{ type: "PERMISSION_WITHDRAWN", requestId: request.requestId, reason: "canceled" }])
      expectProtocolError(() => h.answer(id, request.requestId, "once"), ErrorCode.alreadyResolved)
    })
  })
})

describe("session grants", () => {
  test("grants are scoped to the active title and survive switching away and back", async () => {
    const setup: SessionSetup = {
      resolve: (title) => (title === null ? untitledTitle : { ...untitledTitle, key: title }),
      userInstructions: () => null,
      catalogs: () => ({ skills: null, codeMode: null }),
      titles: () => ({
        titles: ["writer", "reviewer"].map((key) => ({
          key,
          title: key,
          description: null,
          preferredSettings: null,
          titleFile: { state: "absent" as const },
          builtin: true,
          providerId: null,
          toolsets: [],
        })),
        defaultTitle: null,
      }),
    }
    await withHarness({ permission: { edit: "ask" }, setup }, async (h) => {
      const id = h.create()
      const path = join(realpathSync(h.sessionDir(id)), "shared")
      const call = () => callTools([{ name: "touch", args: { paths: ["shared"] } }])
      h.model.next(call(), say("writer"))
      h.hub.input(id, "writer", "steer", h.sender, { selection: { title: "writer" } })
      const [writerAsk] = await waitRequests(h, id, 1)
      h.answer(id, writerAsk.requestId, "always")
      await h.turnsEnded(id, 1)
      expect(h.hub.store.grants(id, "writer")).toEqual([{ permission: "edit", pattern: path, action: "allow" }])

      h.model.next(call(), say("reviewer"))
      h.hub.input(id, "reviewer", "steer", h.sender, { selection: { title: "reviewer" } })
      const reviewerAsk = (await waitRequests(h, id, 2)).at(-1)!
      h.answer(id, reviewerAsk.requestId, "once")
      await h.turnsEnded(id, 2)

      h.model.next(call(), say("writer again"))
      h.hub.input(id, "writer again", "steer", h.sender, { selection: { title: "writer" } })
      await h.turnsEnded(id, 3)
      expect(requests(h, id)).toHaveLength(2)
      expect(results(h, id).at(-1)).toMatchObject({ outcome: "success" })

      // Revoking a single grant removes only that grant.
      const listed = h.hub.store.grantsForTitle(id, "writer")
      expect(listed).toHaveLength(1)
      expect(h.hub.store.revokeGrant(id, "writer", listed[0]!.position)).toBe(true)
      expect(h.hub.store.grants(id, "writer")).toEqual([])
      expect(h.hub.store.revokeGrant(id, "writer", listed[0]!.position)).toBe(false)
    })
  })

  test("grants survive a restart and a rewind, and a fork starts with its source's grants", async () => {
    await withHarness({ permission: { edit: "ask" } }, async (h) => {
      const id = h.create()
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("done"))
      h.input(id, "go")
      const [request] = await waitRequests(h, id, 1)
      h.answer(id, request.requestId, "always")
      await h.turnsEnded(id, 1)
      const grant = [{ permission: "edit", pattern: join(realpathSync(h.sessionDir(id)), "a"), action: "allow" as const }]
      await h.restart()
      expect(h.hub.store.grants(id)).toEqual(grant)
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("done"))
      h.input(id, "second")
      await h.turnsEnded(id, 2)
      expect(requests(h, id)).toHaveLength(1)
      h.model.next(callTools([{ name: "touch", args: { paths: ["a"] } }]), say("done"))
      h.hub.rewind(id, lastRunId(h, id), "edited", h.sender)
      await waitFor("the rerun", () => (ofType(h.events(id), "TURN_FINISHED").length === 2 && !h.hub.isRunning(id) ? true : undefined))
      expect(h.hub.store.grants(id)).toEqual(grant)
      expect(requests(h, id)).toHaveLength(1)
      const fork = h.hub.fork(id, undefined).id
      expect(h.hub.store.grants(fork)).toEqual(grant)
      const [asked, finished] = [requests(h, fork).length, ofType(h.events(fork), "TURN_FINISHED").length]
      // The fork's relative paths resolve in its own directory, so it names the granted path in the source's.
      h.model.next(callTools([{ name: "touch", args: { paths: [join(h.sessionDir(id), "a")] } }]), say("done"))
      h.input(fork, "in the fork")
      await waitFor("the fork's turn", () => (ofType(h.events(fork), "TURN_FINISHED").length > finished && !h.hub.isRunning(fork) ? true : undefined))
      expect(requests(h, fork)).toHaveLength(asked)
      expect(results(h, fork).at(-1)).toMatchObject({ outcome: "success" })
    })
  })
})
