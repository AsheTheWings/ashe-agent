import { describe, expect, test } from "bun:test"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  RETAINED_CONTENT_PATH,
  STAGED_UPLOAD_CONTENT_PATH,
  type PathCompletionResult,
  type StagePathResult,
} from "@ashe-agent/protocol"
import { completeHostPaths, clearPathCompletionCache } from "../src/sessions/path-completion.ts"
import { AgentHarness, configuredModel, say } from "./support/agent.ts"
import { CliRun, Client } from "./support/cli.ts"

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures/documents", name))

const httpBase = (wsUrl: string) => wsUrl.replace(/^ws:/, "http:").replace(/\/v1\/ws$/, "")

const authenticateToken = async (run: CliRun, url: string, name: string) => {
  const token = (await run.run(["token", "create", name])).stdout.trim()
  const client = await Client.connect(url)
  const response = await client.request("auth.authenticate", { token, protocolVersion: 2 })
  expect(response.error).toBeUndefined()
  return { client, token }
}

describe("host-path staging, staged upload download, and fs.complete over server", () => {
  test("stages host/workspace non-text files, serves owner-only preview bytes, enforces cross-owner isolation, and passes sourcePath in input", async () => {
    const run = new CliRun()
    const externalDir = mkdtempSync(join(tmpdir(), "ashe-agent-host-paths-"))
    try {
      await run.prepare()
      const url = await run.serve()
      const base = httpBase(url)

      const ownerA = await authenticateToken(run, url, "owner-a")
      const ownerB = await authenticateToken(run, url, "owner-b")

      // Prepare host files: PNG, DOCX, plain text, and oversized PNG (>20 MiB).
      const hostPng = join(externalDir, "diagram.png")
      const hostDocx = join(externalDir, "report.docx")
      const hostTxt = join(externalDir, "notes.txt")
      const hostHuge = join(externalDir, "huge.png")
      writeFileSync(hostPng, fixture("red.png"))
      writeFileSync(hostDocx, fixture("report.docx"))
      writeFileSync(hostTxt, "plain text source file\n")
      const hugeBuf = Buffer.alloc(21 * 1024 * 1024)
      fixture("red.png").copy(hugeBuf, 0)
      writeFileSync(hostHuge, hugeBuf)

      // 1. Starter screen (sessionId: null): absolute PNG succeeds, relative path reports no_session_workspace.
      const stagedPngResp = await ownerA.client.request("upload.stagePath", {
        draftId: "draft-starter",
        sessionId: null,
        path: hostPng,
      })
      expect(stagedPngResp.error).toBeUndefined()
      const stagedPng = stagedPngResp.result as StagePathResult
      expect(stagedPng.kind).toBe("staged")
      if (stagedPng.kind !== "staged") throw new Error("expected staged PNG")
      expect(stagedPng.attachment.mediaType).toBe("image/png")
      expect(stagedPng.attachment.name).toBe("diagram.png")
      expect(stagedPng.attachment.sourcePath).toBe(hostPng)

      const relWithoutSession = (
        await ownerA.client.request("upload.stagePath", {
          draftId: "draft-starter",
          sessionId: null,
          path: "scratch/orchard.pdf",
        })
      ).result as StagePathResult
      expect(relWithoutSession).toEqual({ kind: "not_attachable", reason: "no_session_workspace" })

      // 2. Staged upload preview HTTP endpoint enforces auth, security headers, and cross-principal isolation.
      const uploadUrl = `${base}${STAGED_UPLOAD_CONTENT_PATH}/${encodeURIComponent(stagedPng.upload.uploadId)}/content`
      const unauthRes = await fetch(uploadUrl)
      expect(unauthRes.status).toBe(401)

      const otherOwnerRes = await fetch(uploadUrl, {
        headers: { Authorization: `Bearer ${ownerB.token}` },
      })
      expect(otherOwnerRes.status).toBe(404)

      const ownerRes = await fetch(uploadUrl, {
        headers: { Authorization: `Bearer ${ownerA.token}` },
      })
      expect(ownerRes.status).toBe(200)
      expect(ownerRes.headers.get("content-type")).toBe("image/png")
      expect(ownerRes.headers.get("cache-control")).toBe("no-store")
      expect(ownerRes.headers.get("x-content-type-options")).toBe("nosniff")
      expect(ownerRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
      expect(ownerRes.headers.get("content-disposition")).toContain("attachment;")
      expect(Buffer.from(await ownerRes.arrayBuffer())).toEqual(fixture("red.png"))

      // 3. DOCX, plain text, directory, missing, /dev/null, and oversized file classification.
      const stagedDocx = (
        await ownerA.client.request("upload.stagePath", {
          draftId: "draft-starter",
          sessionId: null,
          path: hostDocx,
        })
      ).result as StagePathResult
      expect(stagedDocx.kind).toBe("staged")
      if (stagedDocx.kind === "staged") {
        expect(stagedDocx.attachment.mediaType).toContain("wordprocessingml")
      }

      const txtRes = (
        await ownerA.client.request("upload.stagePath", {
          draftId: "draft-starter",
          sessionId: null,
          path: hostTxt,
        })
      ).result as StagePathResult
      expect(txtRes).toEqual({ kind: "not_attachable", reason: "unsupported_type" })

      const dirRes = (
        await ownerA.client.request("upload.stagePath", {
          draftId: "draft-starter",
          sessionId: null,
          path: externalDir,
        })
      ).result as StagePathResult
      expect(dirRes).toEqual({ kind: "not_attachable", reason: "not_file" })

      const missingRes = (
        await ownerA.client.request("upload.stagePath", {
          draftId: "draft-starter",
          sessionId: null,
          path: join(externalDir, "does-not-exist.png"),
        })
      ).result as StagePathResult
      expect(missingRes).toEqual({ kind: "not_attachable", reason: "not_found" })

      const devNullRes = (
        await ownerA.client.request("upload.stagePath", {
          draftId: "draft-starter",
          sessionId: null,
          path: "/dev/null",
        })
      ).result as StagePathResult
      expect(devNullRes).toEqual({ kind: "not_attachable", reason: "refused" })

      const hugeRes = (
        await ownerA.client.request("upload.stagePath", {
          draftId: "draft-starter",
          sessionId: null,
          path: hostHuge,
        })
      ).result as StagePathResult
      expect(hugeRes.kind).toBe("rejected")

      // 4. Create a session, place a PDF in its scratch/, stage via relative path, and test fs.complete.
      const createResp = await ownerA.client.request("session.create", {})
      expect(createResp.error).toBeUndefined()
      const created = createResp.result as { session: { id: string } }
      const sessionId = created.session.id
      const sessionDir = join(run.stateDir, "sessions", sessionId)
      const scratchPdf = join(sessionDir, "scratch", "orchard.pdf")
      writeFileSync(scratchPdf, fixture("orchard.pdf"))

      const relPdf = (
        await ownerA.client.request("upload.stagePath", {
          draftId: "draft-session",
          sessionId,
          path: "scratch/orchard.pdf",
        })
      ).result as StagePathResult
      expect(relPdf.kind).toBe("staged")
      if (relPdf.kind !== "staged") throw new Error("expected staged PDF")
      expect(relPdf.attachment.mediaType).toBe("application/pdf")
      expect(relPdf.attachment.sourcePath).toContain("orchard.pdf")

      // fs.complete works for absolute host paths even with sessionId: null, and for workspace-relative paths with sessionId.
      const absComplete = (
        await ownerA.client.request("fs.complete", {
          sessionId: null,
          query: `${externalDir}/dia`,
          limit: 10,
        })
      ).result as PathCompletionResult
      expect(absComplete.items.some((item) => item.path === hostPng)).toBe(true)

      const relComplete = (
        await ownerA.client.request("fs.complete", {
          sessionId,
          query: "orch",
          limit: 10,
        })
      ).result as PathCompletionResult
      expect(relComplete.items.some((item) => item.path === "scratch/orchard.pdf")).toBe(true)

      ownerA.client.close()
      ownerB.client.close()
    } finally {
      rmSync(externalDir, { recursive: true, force: true })
      await run.cleanup()
    }
  }, 30_000)

  test("completeHostPaths honors .gitignore inside a git repo and guards symlink cycles", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "ashe-agent-complete-"))
    const home = mkdtempSync(join(tmpdir(), "ashe-agent-home-"))
    try {
      clearPathCompletionCache()
      mkdirSync(join(workspace, ".git"))
      mkdirSync(join(workspace, "src", "build"), { recursive: true })
      mkdirSync(join(workspace, "src", "deep", "build"), { recursive: true })
      mkdirSync(join(workspace, "src", "sub"), { recursive: true })
      mkdirSync(join(workspace, "build"), { recursive: true })
      mkdirSync(join(workspace, "ignored-dir"), { recursive: true })
      writeFileSync(join(workspace, ".gitignore"), "ignored-dir/\n*.log\n")
      writeFileSync(join(workspace, "src", ".gitignore"), "/build/\nsub/*.png\n!sub/keep.png\n")
      writeFileSync(join(workspace, "src", "chart.png"), fixture("red.png"))
      writeFileSync(join(workspace, "src", "build", "generated.txt"), "skip")
      writeFileSync(join(workspace, "src", "deep", "build", "ok.txt"), "keep")
      writeFileSync(join(workspace, "src", "sub", "out.png"), fixture("red.png"))
      writeFileSync(join(workspace, "src", "sub", "keep.png"), fixture("red.png"))
      writeFileSync(join(workspace, "build", "root-ok.txt"), "keep")
      writeFileSync(join(workspace, "ignored-dir", "secret.png"), fixture("red.png"))
      writeFileSync(join(workspace, "debug.log"), "noisy")
      // Self-referential symlink cycle must not hang or blow up traversal.
      symlinkSync(workspace, join(workspace, "loop"))

      const rel = await completeHostPaths({ sessionDir: workspace, home, query: "", limit: 40 })
      const paths = rel.items.map((item) => item.path)
      expect(paths).toContain("src/chart.png")
      expect(paths).toContain("build/root-ok.txt")
      expect(paths).toContain("src/deep/build/ok.txt")
      expect(paths).toContain("src/sub/keep.png")
      expect(paths).not.toContain("src/build/generated.txt")
      expect(paths).not.toContain("src/sub/out.png")
      expect(paths).not.toContain("ignored-dir/secret.png")
      expect(paths).not.toContain("debug.log")

      // Explicit `.` query preserves rawQuery while listing `./` children.
      const dotRes = await completeHostPaths({ sessionDir: workspace, home, query: ".", limit: 20 })
      expect(dotRes.query).toBe(".")
      expect(dotRes.items.some((item) => item.path === "./src/")).toBe(true)

      // Home-relative `~/` completion expands against `home`.
      writeFileSync(join(home, "wallpaper.png"), fixture("red.png"))
      const homeRes = await completeHostPaths({ sessionDir: null, home, query: "~/wall", limit: 10 })
      expect(homeRes.items.map((item) => item.path)).toEqual(["~/wallpaper.png"])
    } finally {
      clearPathCompletionCache()
      rmSync(workspace, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("Agent inline Markdown local image snapshotting and lifecycle", () => {
  test("snapshots valid local raster images on commit, survives deletion and fork, enforces static read deny, and reclaims on rewind GC", async () => {
    const h = new AgentHarness({
      models: [configuredModel("test/vision", { imageInput: true })],
      permission: { read: { "*": "allow", "**/denied/**": "deny" } },
    })
    try {
      const sessionId = h.create()
      const scratchDir = join(h.sessionDir(sessionId), "scratch")
      const deniedDir = join(scratchDir, "denied")
      mkdirSync(deniedDir, { recursive: true })

      const chartPath = join(scratchDir, "chart.png")
      const deniedPath = join(deniedDir, "secret.png")
      const textPath = join(scratchDir, "not-an-image.txt")
      writeFileSync(chartPath, fixture("red.png"))
      writeFileSync(deniedPath, fixture("red.png"))
      writeFileSync(textPath, "hello text")

      // Also test staging a host-path attachment via hub.stagePath + claiming it in session.input.
      const staged = await h.hub.stagePath("token:component", "draft-1", sessionId, "scratch/chart.png")
      expect(staged.kind).toBe("staged")
      if (staged.kind !== "staged") throw new Error("expected staged attachment")

      const replyMarkdown = [
        "Here is the chart: ![Chart](scratch/chart.png)",
        "Denied image: ![Denied](scratch/denied/secret.png)",
        "Not an image: ![Txt](scratch/not-an-image.txt)",
        "```md\n![Fenced](scratch/chart.png)\n```",
      ].join("\n\n")

      h.model.next(say(replyMarkdown))
      h.hub.input(sessionId, "Render the chart", "steer", h.sender, { attachments: [staged.attachment] })
      await h.turnsEnded(sessionId, 1)

      // 1. User attachment brief carries sourcePath.
      const sentModelPrompt = JSON.stringify(h.model.last().messages)
      expect(sentModelPrompt).toContain("sourcePath=")
      expect(sentModelPrompt).toContain("chart.png")

      // 2. Committed agent-message semantic entry has ONLY the allowed raster image as a media part with `source`.
      const page = h.hub.semanticPage(sessionId, "entries", undefined, undefined, 20)
      const entries = page.object === "entries" ? page.items.map((item) => item.entry) : []
      const agentEntry = entries.find((entry) => entry.kind === "agent-message")
      expect(agentEntry).toBeDefined()
      if (agentEntry === undefined || agentEntry.kind !== "agent-message") throw new Error("expected agent-message")
      const mediaParts = agentEntry.parts.filter((part) => part.kind === "media")
      expect(mediaParts).toHaveLength(1)
      expect(mediaParts[0]).toMatchObject({
        kind: "media",
        content: { mediaType: "image/png" },
        name: "chart.png",
        source: "scratch/chart.png",
      })
      const contentId = mediaParts[0]!.content.contentId

      // 3. Deleting the file on disk does NOT affect the snapshotted content bytes.
      unlinkSync(chartPath)
      const retained = h.hub.store.conversation.retainedContent(sessionId, contentId, agentEntry.id)
      expect(retained?.available).toBe(true)
      const retainedBytes = h.hub.store.conversation.retainedContentBytes(sessionId, contentId, agentEntry.id)
      expect(retainedBytes).not.toBeNull()
      expect(Buffer.from(retainedBytes!)).toEqual(fixture("red.png"))

      // 4. Forking preserves the snapshotted agent image in the forked session, while unrelated sessions cannot read it.
      const forked = h.hub.fork(sessionId, agentEntry.turnId!)
      const forkedRetained = h.hub.store.conversation.retainedContent(forked.id, contentId, agentEntry.id)
      expect(forkedRetained?.available).toBe(true)
      const forkedBytes = h.hub.store.conversation.retainedContentBytes(forked.id, contentId, agentEntry.id)
      expect(forkedBytes).not.toBeNull()
      expect(Buffer.from(forkedBytes!)).toEqual(fixture("red.png"))

      const unrelatedSessionId = h.create()
      expect(h.hub.store.conversation.retainedContent(unrelatedSessionId, contentId, agentEntry.id)).toBeNull()

      // 5. Rewinding releases all references so GC reclaims the content row.
      // Create a second independent session with its own unique image bytes so the user attachment doesn't share the digest.
      const uniqueBytes = Buffer.concat([fixture("red.png"), Buffer.from("unique-gc-marker")])
      const s2 = h.create()
      const s2Img = join(h.sessionDir(s2), "scratch", "ephemeral.png")
      writeFileSync(s2Img, uniqueBytes)
      h.model.next(say("Turn 1"))
      h.input(s2, "first")
      await h.turnsEnded(s2, 1)

      h.model.next(say("Turn 2 ![Ephemeral](scratch/ephemeral.png)"))
      h.input(s2, "second")
      await h.turnsEnded(s2, 2)

      const s2Page = h.hub.semanticPage(s2, "entries", undefined, undefined, 20)
      const s2Entries = s2Page.object === "entries" ? s2Page.items.map((item) => item.entry) : []
      const s2Agent2 = s2Entries.filter((e) => e.kind === "agent-message")[1]!
      if (s2Agent2.kind !== "agent-message") throw new Error("expected agent-message")
      const s2Media = s2Agent2.parts.find((p) => p.kind === "media")
      expect(s2Media).toBeDefined()
      if (s2Media === undefined || s2Media.kind !== "media") throw new Error("expected media part")
      const uniqueContentId = s2Media.content.contentId

      // Running GC while referenced keeps the content row alive!
      h.hub.store.files.deleteUnreferencedContents()
      expect(
        h.db.query<{ sha256: string }, [string]>("SELECT sha256 FROM contents WHERE sha256 = ?").get(uniqueContentId),
      ).not.toBeNull()

      // Rewind to Turn 2 (removing Turn 2's agent reply) and verify GC reclaims the unreferenced snapshot.
      const turn2Id = s2Agent2.turnId!
      h.model.next(say("Turn 2 rewritten without image"))
      h.hub.rewind(s2, turn2Id, "second rewritten", h.sender)
      await h.turnsEnded(s2, 2)
      const rewrittenPage = h.hub.semanticPage(s2, "entries", undefined, undefined, 20)
      const rewrittenEntries = rewrittenPage.object === "entries" ? rewrittenPage.items.map((item) => item.entry) : []
      expect(JSON.stringify(rewrittenEntries)).toContain("Turn 2 rewritten without image")

      h.hub.store.files.deleteUnreferencedContents()
      expect(
        h.db.query<{ sha256: string }, [string]>("SELECT sha256 FROM contents WHERE sha256 = ?").get(uniqueContentId),
      ).toBeNull()

      // Sanity check the protocol constant path format matches what the web client uses.
      expect(RETAINED_CONTENT_PATH).toBe("/v1/content")
    } finally {
      await h.cleanup()
    }
  }, 30_000)
})
