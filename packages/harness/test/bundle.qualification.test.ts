import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Result } from "effect"
import {
  decodeRemoteFrame,
  decodeRemotePairRequest,
  PROTOCOL_VERSION,
  REMOTE_CONNECT_PATH,
  REMOTE_PAIR_PATH,
  type RemoteFrame,
} from "@ashe-agent/protocol"
import { removeTree } from "../src/sessions/files.ts"
import { CliRun, Client, waitFor } from "./support/cli.ts"
import { databaseGuide } from "../src/tools/session/index.ts"

/*
 * Qualifies the bundle `bun run test:qualification` names: the binary it
 * holds runs as the server, migrates, creates an API token, and serves a turn
 * that crosses a steering boundary, completes one session-owned permission action,
 * times out a shell call before continuing, and reads a docx, against a fake
 * Responses API.
 */

const bundle = process.env.ASHE_AGENT_QUALIFICATION_BUNDLE
const npmDir = process.env.ASHE_AGENT_QUALIFICATION_NPM_DIR
if (bundle === undefined && npmDir === undefined) {
  throw new Error("ASHE_AGENT_QUALIFICATION_BUNDLE or ASHE_AGENT_QUALIFICATION_NPM_DIR must be set; run bun run test:qualification")
}

const dir = mkdtempSync(join(tmpdir(), "ashe-agent-qualification-"))
afterAll(() => removeTree(dir))
const extracted = join(dir, "bundle")
const npmPrefix = join(dir, "npm-prefix")
let binary = join(extracted, "bin/ashe-agent")
let workerBinary = binary
let cliCmd: ReadonlyArray<string> = [binary, "__cli"]
let noticesDir = extracted
let npmInstalledVersion: string | null = null
const docx = join(import.meta.dir, "fixtures/documents/report.docx")

const findNpmTarballs = (releaseDir: string): { readonly version: string; readonly wrapper: string; readonly platform: string } => {
  const files = readdirSync(releaseDir)
  const platformFile = files.find((name) => /^ashe-agent-linux-x64-.+\.tgz$/.test(name))
  if (platformFile === undefined) {
    throw new Error(`no ashe-agent-linux-x64-*.tgz found in ${releaseDir}`)
  }
  const version = platformFile.slice("ashe-agent-linux-x64-".length, -".tgz".length)
  const wrapperFile = `ashe-agent-${version}.tgz`
  if (!files.includes(wrapperFile)) {
    throw new Error(`missing ${wrapperFile} in ${releaseDir}`)
  }
  return {
    version,
    wrapper: join(releaseDir, wrapperFile),
    platform: join(releaseDir, platformFile),
  }
}

beforeAll(() => {
  if (bundle !== undefined) {
    mkdirSync(extracted)
    const tar = Bun.spawnSync(["tar", "-xf", bundle, "-C", extracted])
    if (tar.exitCode !== 0) throw new Error(`tar could not extract ${bundle}: ${tar.stderr.toString()}`)
  }
  if (npmDir !== undefined) {
    const { version, wrapper, platform } = findNpmTarballs(npmDir)
    npmInstalledVersion = version
    mkdirSync(npmPrefix, { recursive: true })
    const installed = Bun.spawnSync(
      [
        "npm",
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--offline",
        "--omit=optional",
        "--prefix",
        npmPrefix,
        wrapper,
        platform,
      ],
      {
        cwd: npmPrefix,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: dir,
          TMPDIR: tmpdir(),
          npm_config_cache: join(dir, "npm-cache"),
          npm_config_update_notifier: "false",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    if (installed.exitCode !== 0) {
      throw new Error(`npm install failed: ${installed.stderr.toString() || installed.stdout.toString()}`)
    }
    if (bundle === undefined) {
      binary = join(npmPrefix, "node_modules/.bin/ashe-agent")
      workerBinary = join(npmPrefix, "node_modules/ashe-agent-linux-x64/bin/ashe-agent")
      cliCmd = [join(npmPrefix, "node_modules/.bin/aa")]
      noticesDir = join(npmPrefix, "node_modules/ashe-agent-linux-x64")
    }
  }
}, 60_000)

const sse = (events: ReadonlyArray<Record<string, unknown>>) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

const completed = (id: string) => ({
  id,
  object: "response",
  status: "completed",
  model: "m",
  output: [],
  usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
})

const callReply = (id: string, name: string, args: string) => [
  { type: "response.created", response: { ...completed(id), status: "in_progress" } },
  { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: "" } },
  { type: "response.function_call_arguments.delta", item_id: `fc_${id}`, output_index: 0, delta: args },
  { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: args, status: "completed" } },
  { type: "response.completed", response: completed(id) },
]

const textReply = (id: string, text: string) => [
  { type: "response.created", response: { ...completed(id), status: "in_progress" } },
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: `msg_${id}`, role: "assistant", status: "in_progress", content: [] } },
  { type: "response.output_text.delta", item_id: `msg_${id}`, output_index: 0, content_index: 0, delta: text },
  { type: "response.output_item.done", output_index: 0, item: { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } },
  { type: "response.completed", response: completed(id) },
]

const VERSION_STAMP_PATTERN =
  /^(?:(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?\+)?[0-9a-f]{40}$/
const expectedVersion = process.env.ASHE_AGENT_QUALIFICATION_VERSION

describe("the bundle", () => {
  test("holds the unified multi-call binary and bundled notices of one revision without web assets", async () => {
    const version = Bun.spawnSync([binary, "--version"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } })
    expect(version.exitCode).toBe(0)
    const [product, revision = ""] = version.stdout.toString().trim().split(" ")
    expect(product).toBe("AsheAgent")
    expect(revision).toMatch(VERSION_STAMP_PATTERN)
    if (expectedVersion !== undefined && expectedVersion.length > 0) {
      expect(revision.startsWith(`${expectedVersion}+`)).toBe(true)
    }
    const cliVersion = Bun.spawnSync([...cliCmd, "--version"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } })
    expect(cliVersion.exitCode).toBe(0)
    expect(cliVersion.stdout.toString().trim()).toBe(`aa ${revision}`)
    if (bundle !== undefined) {
      expect(existsSync(join(extracted, "bin/aa"))).toBe(false)
      expect(existsSync(join(extracted, "web"))).toBe(false)
    }
    const notice = readFileSync(join(noticesDir, "NOTICE-content"), "utf8")
    expect(notice).toContain("@hyzyla/pdfium 3.0.0")
    expect(notice).toContain("SHA-256 beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c")
    expect(readFileSync(join(noticesDir, "PDFIUM_LICENSE"), "utf8")).toContain("Copyright 2014 The PDFium Authors")
    const thirdParty = readFileSync(join(noticesDir, "PDFIUM_THIRD_PARTY_NOTICES"), "utf8")
    expect(thirdParty).toContain("PDFium third-party notices")
    const inventory = thirdParty
      .split("Component inventory and mapping\n\n")[1]!
      .split("\n\nThe sections below")[0]!
      .split("\n")
      .filter((line) => line.startsWith("- "))
    const headings = thirdParty.split("\n").filter((line) => line.startsWith("===== "))
    expect(inventory.length).toBeGreaterThan(20)
    for (const component of inventory) {
      const match = component.match(/\(([^()]*?) section(?:s)?\)|:\s*([^:()]+?) section(?:s)?\.$/)
      const marker = match?.[1] ?? match?.[2]
      if (marker === undefined) {
        expect(component).toMatch(/excluded from the Wasm worker|test-only/)
        continue
      }
      expect(headings.some((heading) => heading.includes(marker))).toBe(true)
    }
    expect(thirdParty).not.toContain("FETCH FAILED")
    const shellNotice = readFileSync(join(noticesDir, "NOTICE-shell"), "utf8")
    expect(shellNotice).toContain("OpenAI Codex")
    expect(shellNotice).toContain("MIT License")
    expect(shellNotice).toContain("The Ratatui Developers")
    expect(readFileSync(join(noticesDir, "LICENSE-shell"), "utf8")).toContain("Apache License")
    expect(readFileSync(join(noticesDir, "LICENSE-codemode"), "utf8")).toContain("Copyright (c) 2025 opencode")
    expect(readFileSync(join(noticesDir, "LICENSE-pngjs"), "utf8")).toContain("Permission is hereby granted")
    expect(readFileSync(join(noticesDir, "LICENSE-pdfium-wrapper"), "utf8")).toContain("Permission is hereby granted")
  })

  test.skipIf(npmDir === undefined)("packed npm tarballs install cleanly with --ignore-scripts and execute both ashe-agent and aa", () => {
    const wrapperPkg = JSON.parse(readFileSync(join(npmPrefix, "node_modules/ashe-agent/package.json"), "utf8")) as Record<string, unknown>
    const platformPkg = JSON.parse(readFileSync(join(npmPrefix, "node_modules/ashe-agent-linux-x64/package.json"), "utf8")) as Record<string, unknown>
    expect(wrapperPkg.scripts).toBeUndefined()
    expect(platformPkg.scripts).toBeUndefined()
    expect(wrapperPkg.engines).toEqual({ node: ">=18" })
    expect(platformPkg.os).toEqual(["linux"])
    expect(platformPkg.cpu).toEqual(["x64"])
    expect(platformPkg.libc).toEqual(["glibc"])

    const npmHarness = join(npmPrefix, "node_modules/.bin/ashe-agent")
    const npmAa = join(npmPrefix, "node_modules/.bin/aa")
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir }

    const harnessVer = Bun.spawnSync([npmHarness, "--version"], { env, stdout: "pipe", stderr: "pipe" })
    expect({ code: harnessVer.exitCode, stderr: harnessVer.stderr.toString() }).toEqual({ code: 0, stderr: "" })
    const [product, stamped = ""] = harnessVer.stdout.toString().trim().split(" ")
    expect(product).toBe("AsheAgent")
    expect(stamped).toMatch(VERSION_STAMP_PATTERN)
    expect(stamped.startsWith(`${npmInstalledVersion!}+`)).toBe(true)

    const aaVer = Bun.spawnSync([npmAa, "--version"], { env, stdout: "pipe", stderr: "pipe" })
    expect({ code: aaVer.exitCode, stderr: aaVer.stderr.toString() }).toEqual({ code: 0, stderr: "" })
    expect(aaVer.stdout.toString().trim()).toBe(`aa ${stamped}`)

    const homeDir = join(dir, "npm-check-home")
    mkdirSync(homeDir, { recursive: true })
    const check = Bun.spawnSync([npmAa, "--home", homeDir, "--json", "check"], { env, stdout: "pipe", stderr: "pipe" })
    expect({ code: check.exitCode, stderr: check.stderr.toString() }).toEqual({ code: 0, stderr: "" })
    expect(JSON.parse(check.stdout.toString())).toMatchObject({ home: homeDir })
  })

  test("the exact artifact conversion worker renders bounded pages, optimizes images, and rejects an unbounded launch", async () => {
    const pdf = readFileSync(join(import.meta.dir, "fixtures/documents/orchard.pdf"))
    const request = JSON.stringify({
      kind: "pdf",
      pdf: pdf.toString("base64"),
      mode: "images",
      window: { offset: 1, limit: 1 },
      geometry: { dpi: 144, maxLongEdge: 200, maxPixelsPerPage: 40_000 },
    })
    const expected = JSON.stringify({ dataBytes: 4 * 1024 ** 3, stackBytes: 8 * 1024 ** 2, cpuSeconds: 20 })
    const unbounded = Bun.spawnSync([workerBinary, "conversion-worker", expected], { stdin: Buffer.from(request), stdout: "pipe", stderr: "pipe" })
    expect(unbounded.exitCode).not.toBe(0)
    expect(unbounded.stderr.toString()).toContain("RLIMIT_DATA")
    const bounded = Bun.spawnSync([
      "/usr/bin/prlimit",
      `--data=${4 * 1024 ** 3}`,
      `--stack=${8 * 1024 ** 2}`,
      "--cpu=20",
      "--core=0",
      "--",
      workerBinary,
      "conversion-worker",
      expected,
    ], { stdin: Buffer.from(request), stdout: "pipe", stderr: "pipe" })
    expect(bounded.stderr.toString()).toBe("")
    expect(bounded.exitCode).toBe(0)
    const result = JSON.parse(bounded.stdout.toString()) as { total: number; pages: Array<{ page: number; data: string; mediaType: string; width: number; height: number }> }
    expect(result.total).toBe(2)
    expect(result.pages).toHaveLength(1)
    expect(result.pages[0]).toMatchObject({ page: 1, mediaType: "image/png" })
    expect(result.pages[0]!.width * result.pages[0]!.height).toBeLessThanOrEqual(40_000)
    expect(Buffer.from(result.pages[0]!.data, "base64").subarray(1, 4).toString()).toBe("PNG")
    const imageRequest = JSON.stringify({
      kind: "image",
      image: result.pages[0]!.data,
      policy: { maxLongEdge: 64, maxPixels: 4_096, maxBytes: 16 * 1024 },
    })
    const boundedImage = Bun.spawnSync([
      "/usr/bin/prlimit",
      `--data=${4 * 1024 ** 3}`,
      `--stack=${8 * 1024 ** 2}`,
      "--cpu=20",
      "--core=0",
      "--",
      workerBinary,
      "conversion-worker",
      expected,
    ], { stdin: Buffer.from(imageRequest), stdout: "pipe", stderr: "pipe" })
    expect(boundedImage.stderr.toString()).toBe("")
    expect(boundedImage.exitCode).toBe(0)
    const imageResult = JSON.parse(boundedImage.stdout.toString()) as { mediaType: string; width: number; height: number; image?: string }
    expect(["image/png", "image/webp"]).toContain(imageResult.mediaType)
    expect(imageResult.width).toBeLessThanOrEqual(64)
    expect(imageResult.height).toBeLessThanOrEqual(64)
    expect(typeof imageResult.image).toBe("string")
    const constrained = Bun.spawnSync([
      "/usr/bin/prlimit",
      `--data=${16 * 1024 ** 2}`,
      `--stack=${8 * 1024 ** 2}`,
      "--cpu=20",
      "--core=0",
      "--",
      workerBinary,
      "conversion-worker",
      JSON.stringify({ dataBytes: 16 * 1024 ** 2, stackBytes: 8 * 1024 ** 2, cpuSeconds: 20 }),
    ], { stdin: Buffer.from(request), stdout: "pipe", stderr: "pipe" })
    expect(constrained.exitCode).not.toBe(0)
  }, 60_000)

  test("the exact artifact contains conversion deadline, output, and queue failures, reaps workers, and keeps serving", async () => {
    const pdf = readFileSync(join(import.meta.dir, "fixtures/documents/orchard.pdf"))
    let response = 0
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(sse(textReply(String(++response), "survived")), {
        headers: { "content-type": "text/event-stream" },
      }),
    })
    const runs: Array<{ run: CliRun; client: Client }> = []
    const connect = async (extraEnv: Record<string, string>) => {
      const run = new CliRun(extraEnv, [binary], `http://127.0.0.1:${api.port}/v1`)
      const providers = JSON.parse(run.env.ASHE_AGENT_PROVIDERS!) as {
        test: { models: { model: { capabilities: { input: Array<string> } } } }
      }
      providers.test.models.model.capabilities.input = ["text", "image"]
      run.env.ASHE_AGENT_PROVIDERS = JSON.stringify(providers)
      await run.prepare()
      const token = await run.run(["token", "create", "qualification"])
      expect(token.code).toBe(0)
      const url = await run.serve()
      const client = await Client.connect(url)
      const login = await client.request("auth.authenticate", { token: token.stdout.trim(), protocolVersion: PROTOCOL_VERSION })
      expect(login.error).toBeUndefined()
      return { run, client }
    }
    const uploadPdf = async (run: CliRun, client: Client, draftId: string) => {
      const digest = new Bun.CryptoHasher("sha256").update(pdf).digest("hex")
      const made = await client.request("upload.create", {
        draftId,
        name: "orchard.pdf",
        mediaType: "application/pdf",
        size: pdf.byteLength,
      })
      const uploadId = made.result.upload.uploadId
      await client.request("upload.append", { uploadId, offset: 0, data: pdf.toString("base64") })
      await client.request("upload.finalize", { uploadId, size: pdf.byteLength, digest })
      const db = new Database(run.databasePath, { readonly: true })
      try {
        const row = db.query<{ attachment_id: string }, [string]>(
          "SELECT attachment_id FROM uploads WHERE upload_id = ?",
        ).get(uploadId)!
        return {
          attachmentId: row.attachment_id,
          contentId: digest,
          representationId: digest,
          name: "orchard.pdf",
          mediaType: "application/pdf",
          digest,
        }
      } finally {
        db.close()
      }
    }
    const workers = (pid: number) => {
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim()
      if (children === "") return []
      return children.split(/\s+/).filter((child) => {
        try {
          return readFileSync(`/proc/${child}/cmdline`, "utf8").includes("conversion-worker")
        } catch {
          return false
        }
      })
    }
    try {
      for (const [env, expected] of [
        [{ ASHE_AGENT_CONVERSION_WALL_MS: "1" }, "wall deadline"],
        [{ ASHE_AGENT_CONVERSION_OUTPUT_BYTES: "1" }, "output exceeded"],
      ] as const) {
        const made = await connect(env)
        runs.push(made)
        const events: Array<any> = []
        made.client.onNotification = (message) => events.push(message.params.event)
        const created = await made.client.request("session.create", {})
        const sessionId = created.result.session.id
        await made.client.request("session.subscribe", { sessionId })
        const ref = await uploadPdf(made.run, made.client, "conversion-failure")
        await made.client.request("session.input", { sessionId, text: "convert", attachments: [ref] })
        const failure = await waitFor(
          `${expected} failure`,
          () => events.find((event) => event.type === "TURN_ERROR"),
          30_000,
        )
        expect(failure.message).toContain(expected)
        expect(failure.code).toBe("attachment_unsupported")
        await waitFor("the failed conversion worker to be reaped", () => {
          const pid = made.run.serverPids[0]!
          return workers(pid).length === 0 ? true : undefined
        }, 10_000)
        await made.client.request("session.input", { sessionId, text: "survive" })
        await waitFor("the harness to serve after a conversion failure", () =>
          events.some((event) => event.type === "TURN_FINISHED" && event.outcome?.type === "success") ? true : undefined,
        30_000)
        made.client.close()
      }

      const queued = await connect({ ASHE_AGENT_CONVERSION_ACTIVE_WORKERS: "1", ASHE_AGENT_CONVERSION_QUEUED_JOBS: "1" })
      runs.push(queued)
      const events: Array<any> = []
      queued.client.onNotification = (message) => events.push(message.params.event)
      const sessions: Array<{ id: string; ref: Awaited<ReturnType<typeof uploadPdf>> }> = []
      for (let index = 0; index < 12; index += 1) {
        const created = await queued.client.request("session.create", {})
        const id = created.result.session.id
        await queued.client.request("session.subscribe", { sessionId: id })
        sessions.push({ id, ref: await uploadPdf(queued.run, queued.client, `queue-${index}`) })
      }
      await Promise.all(sessions.map(({ id, ref }) =>
        queued.client.request("session.input", { sessionId: id, text: "convert", attachments: [ref] }),
      ))
      await waitFor("a full conversion queue to fail explicitly", () =>
        events.some((event) => event.type === "TURN_ERROR" && event.message.includes("queue is full")) ? true : undefined,
      30_000)
      await waitFor("every queued worker to be reaped", () => {
        const pid = queued.run.serverPids[0]!
        return workers(pid).length === 0 ? true : undefined
      }, 30_000)
      await queued.client.request("session.input", { sessionId: sessions[0]!.id, text: "survive" })
      await waitFor("the harness to serve after queue overflow", () =>
        events.some((event) => event.type === "TURN_FINISHED" && event.outcome?.type === "success") ? true : undefined,
      30_000)
      queued.client.close()
    } finally {
      for (const { run, client } of runs) {
        client.close()
        await run.cleanup()
      }
      api.stop(true)
    }
  }, 120_000)

  test("the exact artifact delivers cross-session submission, subscription, and wait activity", async () => {
    let response = 0
    const bodies: Array<Record<string, any>> = []
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, any>
        bodies.push(body)
        if (!Array.isArray(body.tools) || body.tools.length === 0) {
          return new Response(sse(textReply(String(++response), "Peer qualification")), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        const input = body.input as ReadonlyArray<Record<string, any>>
        const toolOutputs = input
          .filter((item) => item.type === "function_call_output")
          .map((item) => JSON.stringify(item.output))
        const reply = JSON.stringify(body.input).includes("peer answer")
          ? textReply(String(++response), "observed peer")
          : toolOutputs.some((output) => output.includes("sessionId"))
            ? textReply(String(++response), "waiting for peer")
            : JSON.stringify(body.input).includes("peer work") && !JSON.stringify(body.input).includes("qualify peer")
              ? textReply(String(++response), "peer answer")
              : callReply(String(++response), "session_message", JSON.stringify({
                  text: "peer work",
                  subscribe: {},
                }))
        return new Response(sse(reply), { headers: { "content-type": "text/event-stream" } })
      },
    })
    const run = new CliRun({}, [binary], `http://127.0.0.1:${api.port}/v1`)
    let client: Client | null = null
    try {
      await run.prepare()
      const token = await run.run(["token", "create", "qualification"])
      expect(token.code).toBe(0)
      const url = await run.serve()
      client = await Client.connect(url)
      const login = await client.request("auth.authenticate", { token: token.stdout.trim(), protocolVersion: PROTOCOL_VERSION })
      expect(login.error).toBeUndefined()
      const events: Array<any> = []
      client.onNotification = (message) => events.push(message.params.event)
      const caller = (await client.request("session.create", {})).result.session.id
      await client.request("session.subscribe", { sessionId: caller })
      await client.request("session.input", { sessionId: caller, text: "qualify peer" })
      const results = await waitFor("message and wait tool results", () => {
        const values = events
          .filter((event) => event.type === "ITEM_COMPLETED" && event.item?.kind === "tool" && event.item.tool.outcome !== null)
          .map((event) => {
            const text = (event.item.tool.result?.content ?? [])
              .map((p: any) => (p.kind === "text" ? p.text : ""))
              .join("\n")
            try {
              return { name: event.item.tool.name, value: JSON.parse(text) }
            } catch {
              return { name: event.item.tool.name, value: text }
            }
          })
        const message = values.find(({ name, value }) => name === "session_message" && value?.created === true)
        const observed = events.some(
          (event) => event.type === "ITEM_DELTA" && event.field === "text" && typeof event.delta === "string" && event.delta.includes("observed peer"),
        )
        return message !== undefined && observed ? { message } : undefined
      }, 15_000).catch((error) => {
        throw new Error(`${error.message}\nEvents: ${JSON.stringify(events).slice(0, 5_000)}\nRequests: ${JSON.stringify(bodies).slice(0, 5_000)}`)
      })
      expect(results.message.value.sessionId).not.toBe(caller)
      await waitFor("the peer and caller turns to settle", () =>
        events.some((event) => event.type === "TURN_FINISHED" && event.outcome?.type === "success") ? true : undefined,
      60_000,
      )
    } finally {
      client?.close()
      await run.cleanup()
      api.stop(true)
    }
  }, 120_000)

  const sqlite3 = Bun.which("sqlite3")
  test.skipIf(sqlite3 === null)("the official sqlite3 CLI reads the migrated bundle database through the documented bounded queries", async () => {
    const run = new CliRun({}, [binary])
    try {
      await run.prepare()
      const guide = databaseGuide(sqlite3!, run.databasePath)
      expect(guide.available).toBe(true)
      for (const query of guide.queries) {
        expect(query.sql).toContain("LIMIT 100")
        const result = Bun.spawnSync([sqlite3!, "-readonly", run.databasePath, query.sql])
        expect(result.exitCode).toBe(0)
        expect(result.stderr.toString()).toBe("")
      }
    } finally {
      await run.cleanup()
    }
  }, 30_000)

  test("its binary migrates, authenticates an API token, routes a permission action, crosses a steering boundary, times out a shell call, and reads a docx", async () => {
    const replies = [
      callReply("1", "shell_command", JSON.stringify({ cmd: "sleep 1; echo qualified-$((6*7))" })),
      callReply("2", "file_read", JSON.stringify({ path: docx, limit: 3 })),
      textReply("3", "steered done"),
    ]
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, any>
        if (!Array.isArray(body.tools) || body.tools.length === 0) {
          return new Response(sse(textReply("title", "Qualification session")), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        const reply = replies.shift()
        if (reply === undefined) return new Response("no reply scripted", { status: 500 })
        return new Response(sse(reply), { headers: { "content-type": "text/event-stream" } })
      },
    })
    const run = new CliRun(
      {
        ASHE_AGENT_PERMISSION: JSON.stringify({ shell: "ask" }),
        ASHE_AGENT_TOOL_TIMEOUT_OVERRIDES: JSON.stringify({ shell_command: 300 }),
      },
      [binary],
      `http://127.0.0.1:${api.port}/v1`,
    )
    try {
      await run.prepare()
      const token = await run.run(["token", "create", "qualification"])
      expect(token.code).toBe(0)
      const url = await run.serve()
      const client = await Client.connect(url)
      const events: Array<any> = []
      const actions: Array<any> = []
      client.onNotification = (message) => events.push(message.params.event)
      client.onActionExecute = (action) => actions.push(action)
      const login = await client.request("auth.authenticate", { token: token.stdout.trim(), protocolVersion: PROTOCOL_VERSION })
      expect(login.result.principal.kind).toBe("token")
      const { result } = await client.request("session.create", {})
      const sessionId = result.session.id
      await client.request("client.setActions", { actions: ["permission.decide"] })
      await client.request("session.subscribe", { sessionId })
      await client.request("session.input", { sessionId, text: "qualify" })
      const action = await waitFor("the permission action", () => actions[0], 60_000)
      expect(action.name).toBe("permission.decide")
      expect(
        (await client.request("action.complete", { sessionId, actionId: action.actionId, result: { answer: "once" } })).error,
      ).toBeUndefined()
      await waitFor("the shell call to start", () =>
        events.some((event) => event.type === "TOOL_EXECUTION_STARTED") ? true : undefined,
      )
      await client.request("session.input", { sessionId, text: "steer" })
      await waitFor(
        "both turns to end",
        () => (events.filter((event) => event.type === "TURN_FINISHED").length >= 2 ? true : undefined),
        60_000,
      )

      const results = events
        .filter((event) => event.type === "ITEM_COMPLETED" && event.item?.kind === "tool" && event.item.tool.outcome !== null)
        .map((event) => ({
          outcome: event.item.tool.outcome,
          content: (event.item.tool.result?.content ?? []).map((p: any) => (p.kind === "text" ? p.text : "")).join("\n"),
        }))
      expect(results.map((event) => event.outcome)).toEqual(["failed", "success"])
      expect(results[0]!.content).toContain("timed out")
      expect(results[1]!.content).toContain("Fixture Title")
      expect(events.filter((event) => event.type === "ACTION_ASSIGNED")).toHaveLength(1)
      expect(events.filter((event) => event.type === "ACTION_SETTLED")).toMatchObject([{ outcome: "completed" }])
      const starts = events.filter((event) => event.type === "TURN_STARTED")
      expect(starts.map((event) => event.cause)).toEqual(["user", "user"])
      expect(starts[1]!.userMessageIds).toHaveLength(1)
      for (const event of events.filter((candidate) => candidate.type === "TURN_FINISHED")) {
        expect(event.outcome).toMatchObject({ type: "success" })
      }
      client.close()
    } finally {
      await run.cleanup()
      api.stop(true)
    }
  }, 120_000)

  test("its aa binary scopes config under ASHE_AGENT_HOME and runs exec --local via sibling bin/ashe-agent", async () => {
    const replies = [
      callReply("cli1", "shell_command", JSON.stringify({ cmd: "echo aa-qualified-ok" })),
      textReply("cli2", "aa-local-complete"),
    ]
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, any>
        if (!Array.isArray(body.tools) || body.tools.length === 0) {
          return new Response(sse(textReply("clititle", "CLI Qualified")), {
            headers: { "content-type": "text/event-stream" },
          })
        }
        const reply = replies.shift()
        if (reply === undefined) return new Response("no reply scripted", { status: 500 })
        return new Response(sse(reply), { headers: { "content-type": "text/event-stream" } })
      },
    })
    const cliDir = mkdtempSync(join(tmpdir(), "ashe-agent-aa-qualification-"))
    const homeDir = join(cliDir, "home")
    const outDir = join(cliDir, "out")
    const keyFile = join(cliDir, "provider-key")
    mkdirSync(homeDir, { recursive: true })
    writeFileSync(keyFile, "sk-synthetic-aa-qual-key", { mode: 0o600 })
    chmodSync(keyFile, 0o600)
    writeFileSync(
      join(homeDir, "config.json"),
      JSON.stringify(
        {
          providers: {
            test: {
              baseURL: `http://127.0.0.1:${api.port}/v1`,
              apiKeyFile: keyFile,
              models: { model: { limit: { context: 400_000 }, capabilities: { input: ["text"] } } },
            },
          },
          defaultModel: "test/model",
          permission: { shell: "ask" },
        },
        null,
        2,
      ),
    )
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cliDir,
      TMPDIR: tmpdir(),
      LANG: "C.UTF-8",
      TZ: "UTC",
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
    }
    try {
      const check = Bun.spawnSync([...cliCmd, "--home", homeDir, "--json", "check"], { env, cwd: cliDir })
      expect(check.exitCode).toBe(0)
      const checked = JSON.parse(check.stdout.toString()) as Record<string, unknown>
      expect(checked).toMatchObject({
        home: homeDir,
        configFile: join(homeDir, "cli.json"),
      })
      expect(checked.cliStateDir).toBeUndefined()

      const execChild = Bun.spawn(
        [...cliCmd, "--home", homeDir, "exec", "--local", "--out", outDir, "--auto-approve", "once", "qualify cli"],
        { env, cwd: cliDir, stdout: "pipe", stderr: "pipe" },
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(execChild.stdout).text(),
        new Response(execChild.stderr).text(),
        execChild.exited,
      ])
      expect({ code, stderr }).toMatchObject({ code: 0 })
      expect(stdout).toContain("aa-local-complete")
      expect(existsSync(join(homeDir, "state", "database", "ashe-agent.db"))).toBe(true)
      expect(existsSync(join(outDir, "events.jsonl"))).toBe(true)
      expect(existsSync(join(outDir, "observe.json"))).toBe(true)

      // Qualified aa also serves ACP v1 initialize over stdio using the unified binary.
      const initReq = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`
      const acpChild = Bun.spawn([...cliCmd, "--home", homeDir, "acp", "--local"], {
        env,
        cwd: cliDir,
        stdin: new TextEncoder().encode(initReq),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [acpStdout, acpStderr, acpCode] = await Promise.all([
        new Response(acpChild.stdout).text(),
        new Response(acpChild.stderr).text(),
        acpChild.exited,
      ])
      expect({ acpCode, acpStderr }).toMatchObject({ acpCode: 0 })
      const initResp = JSON.parse(acpStdout.trim().split("\n")[0]!) as {
        id: number
        result: { protocolVersion: number; agentInfo?: { name?: string; version?: string } }
      }
      expect(initResp.id).toBe(1)
      expect(initResp.result.protocolVersion).toBe(1)
      expect(initResp.result.agentInfo?.name).toBe("ashe-agent")
      expect(initResp.result.agentInfo?.version).toMatch(VERSION_STAMP_PATTERN)

      const tokens = Bun.spawnSync([binary, "token", "list"], {
        env: { ...env, ASHE_AGENT_HOME: homeDir },
        cwd: cliDir,
      })
      expect(tokens.exitCode).toBe(0)
      expect(tokens.stdout.toString().trim()).toBe("")
    } finally {
      removeTree(cliDir)
      api.stop(true)
    }
  }, 120_000)

  test("the exact standalone binary runs db dump-agent-dbs consistently and prunes stale dumps", () => {
    const temp = mkdtempSync(join(tmpdir(), "ashe-agent-qual-agent-dbs-"))
    try {
      const stateDir = join(temp, "state")
      const agentDbsDir = join(stateDir, "agent-dbs")
      const dumpsDir = join(temp, "dumps/agent-dbs")
      mkdirSync(agentDbsDir, { recursive: true, mode: 0o700 })

      const db = new Database(join(agentDbsDir, "chess.db"), { create: true, readwrite: true })
      try {
        db.run("PRAGMA journal_mode = WAL")
        db.run("CREATE TABLE games (id INTEGER PRIMARY KEY, result TEXT NOT NULL)")
        db.run("INSERT INTO games (result) VALUES ('1-0')")
      } finally {
        db.close()
      }

      mkdirSync(dumpsDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(dumpsDir, "stale.db"), "stale")

      const result = Bun.spawnSync([binary, "db", "dump-agent-dbs", dumpsDir], {
        cwd: noticesDir,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASHE_AGENT_STATE_DIR: stateDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(result.stderr.toString()).toBe("")
      expect(result.exitCode).toBe(0)
      expect(result.stdout.toString()).toContain("dumped 1 agent database(s)")
      expect(existsSync(join(dumpsDir, "stale.db"))).toBe(false)
      expect(existsSync(join(dumpsDir, "chess.db"))).toBe(true)

      const dumped = new Database(join(dumpsDir, "chess.db"), { readonly: true })
      try {
        expect(dumped.query<{ result: string }, []>("SELECT result FROM games").all()).toEqual([{ result: "1-0" }])
      } finally {
        dumped.close()
      }
    } finally {
      removeTree(temp)
    }
  }, 60_000)

  test("the exact standalone binary runs connect and serves remote.rpc over outbound remote connection", async () => {
    const pairSecret = "qual-pair-token-secret"
    const connectorSecret = "qual-connector-token-secret"
    const frames: Array<RemoteFrame> = []
    let remoteSocket: { send(data: string): void } | null = null
    let closeCode: number | null = null

    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, server) {
        const url = new URL(request.url)
        if (url.pathname === REMOTE_PAIR_PATH && request.method === "POST") {
          const decoded = decodeRemotePairRequest(await request.json())
          if (Result.isFailure(decoded) || decoded.success.pairToken !== pairSecret) {
            return new Response("unauthorized", { status: 401 })
          }
          return Response.json({
            connectorToken: connectorSecret,
            harnessRecordId: "hrec-qual-1",
            remoteUrl: `ws://127.0.0.1:${server.port}${REMOTE_CONNECT_PATH}`,
          })
        }
        if (url.pathname === REMOTE_CONNECT_PATH) {
          if (request.headers.get("authorization") !== `Bearer ${connectorSecret}`) {
            return new Response("unauthorized", { status: 401 })
          }
          if (server.upgrade(request)) return undefined
          return new Response("upgrade required", { status: 426 })
        }
        return new Response("not found", { status: 404 })
      },
      websocket: {
        open(ws) {
          remoteSocket = ws
        },
        message(ws, raw) {
          const decoded = decodeRemoteFrame(JSON.parse(typeof raw === "string" ? raw : raw.toString()))
          if (Result.isFailure(decoded)) return
          frames.push(decoded.success)
          if (decoded.success.type === "remote.hello") {
            ws.send(
              JSON.stringify({
                type: "remote.welcome",
                harnessRecordId: "hrec-qual-1",
                heartbeatIntervalMs: 30_000,
                maxFrameBytes: 2 * 1024 * 1024,
              }),
            )
          }
        },
        close(_ws, code) {
          closeCode = code
        },
      },
    })

    const temp = mkdtempSync(join(tmpdir(), "ashe-agent-qual-remote-"))
    const pairFile = join(temp, "pair-token")
    writeFileSync(pairFile, pairSecret, { mode: 0o600 })
    chmodSync(pairFile, 0o600)
    const run = new CliRun({}, [binary])
    try {
      await run.prepare()
      const paired = await run.run([
        "connect",
        `http://127.0.0.1:${hub.port}`,
        "--name",
        "qual",
        "--pair-token-file",
        pairFile,
      ])
      expect(paired.code).toBe(0)
      expect(paired.stdout).not.toContain(pairSecret)
      expect(paired.stdout).not.toContain(connectorSecret)
      const tokenOut = join(run.stateDir, "secrets", "connection-qual")
      expect(readFileSync(tokenOut, "utf8")).toBe(connectorSecret)
      expect(statSync(tokenOut).mode & 0o777).toBe(0o600)

      await waitFor("qualified binary connects over remote protocol", () =>
        frames.find((frame) => frame.type === "remote.hello"),
      15_000)

      remoteSocket!.send(
        JSON.stringify({
          type: "remote.rpc",
          payload: { jsonrpc: "2.0", id: "qm1", method: "models.list", params: {} },
        }),
      )
      const reply = await waitFor("qualified remote models.list reply", () =>
        frames.find(
          (frame): frame is Extract<RemoteFrame, { type: "remote.rpc" }> =>
            frame.type === "remote.rpc" && (frame.payload as { id?: string })?.id === "qm1",
        ),
      15_000)
      expect((reply.payload as { id: string; result: { models: unknown[] } }).id).toBe("qm1")
      expect((reply.payload as { result: { models: unknown[] } }).result.models.length).toBeGreaterThan(0)

      await run.run(["down"])
      await waitFor("qualified binary closes remote connection with 1001", () => (closeCode === 1001 ? true : undefined), 10_000)
    } finally {
      await run.run(["down"])
      await run.cleanup()
      removeTree(temp)
      hub.stop(true)
    }
  }, 60_000)
})
