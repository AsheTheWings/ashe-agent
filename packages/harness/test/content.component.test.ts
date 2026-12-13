import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { AIMessage, HumanMessage } from "@langchain/core/messages"
import { convertMessagesToResponsesInput } from "@langchain/openai"
import { analyzeContributions, canonicalJson, estimateContributions, Measurement } from "@ashe-agent/protocol"
import { builtinTool } from "../src/agent/tools.ts"
import { contentDigest, measureCall, renderedMessageEvidence } from "../src/agent/measurement.ts"
import { renderToolResultMessage, renderWindow, type ToolContent } from "../src/agent/window.ts"
import type { ConversionPort, ImageOptimizationJob, PdfConversionJob } from "../src/content/conversion.ts"
import { AttachmentMedia } from "../src/content/media.ts"
import { boundedPreview, observeToolResult, type ContentPolicy } from "../src/content/retention.ts"
import type { Item } from "../src/sessions/conversation.ts"
import { fileReadTool } from "../src/tools/file/read-tool.ts"
import { AgentHarness, callTools, configuredModel, say } from "./support/agent.ts"

const policy: ContentPolicy = { collectionBytes: 1_024, previewLines: 2, previewBytes: 32 }

const upload = (h: AgentHarness, prefix: string, name: string, mimeType: string, bytes: Uint8Array) => {
  const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  const made = h.hub.attachments.create("token:component", prefix, name, mimeType, bytes.byteLength, Date.now())
  h.hub.attachments.append("token:component", made.uploadId, 0, Buffer.from(bytes).toString("base64"), Date.now())
  h.hub.attachments.finalize("token:component", made.uploadId, bytes.byteLength, digest, Date.now())
  const attachmentId = h.hub.store.db.query<{ attachment_id: string }, [string]>(
    "SELECT attachment_id FROM uploads WHERE owner_id = 'token:component' AND upload_id = ?",
  ).get(made.uploadId)!.attachment_id
  return { attachmentId, contentId: digest, representationId: digest, name, mediaType: mimeType, digest }
}

class FakeConverter implements ConversionPort {
  readonly calls: Array<PdfConversionJob> = []
  readonly imageCalls: Array<ImageOptimizationJob> = []
  constructor(private readonly pages = 9) {}
  async convert(job: PdfConversionJob) {
    this.calls.push(job)
    const bytes = await job.load()
    const firstPage = job.window.offset
    const lastPage = Math.min(this.pages, job.window.offset + job.window.limit - 1)
    if (job.mode === "pdf") {
      return {
        total: this.pages,
        firstPage,
        lastPage,
        pages: [],
        pdf: bytes,
      }
    }
    return {
      total: this.pages,
      firstPage,
      lastPage,
      pages: Array.from({ length: Math.max(0, lastPage - firstPage + 1) }, (_, index) => ({
        page: firstPage + index,
        total: this.pages,
        bytes: readFileSync("packages/harness/test/fixtures/documents/red.png"),
        mediaType: "image/png",
        width: 1,
        height: 1,
      })),
    }
  }
  async optimizeImage(job: ImageOptimizationJob) {
    this.imageCalls.push(job)
    const bytes = await job.load()
    if (bytes.byteLength <= job.policy.maxBytes) {
      return {
        bytes,
        mediaType: job.mediaType,
        width: 4,
        height: 4,
        originalWidth: 4,
        originalHeight: 4,
        quality: null,
        transformed: false,
      }
    }
    const shrunk = bytes.subarray(0, Math.min(bytes.byteLength, Math.max(16, Math.floor(job.policy.maxBytes / 2))))
    return {
      bytes: new Uint8Array(shrunk),
      mediaType: "image/webp",
      width: Math.min(400, job.policy.maxLongEdge),
      height: Math.min(300, job.policy.maxLongEdge),
      originalWidth: 3200,
      originalHeight: 2400,
      quality: 70,
      transformed: true,
    }
  }
}

describe("content measurement and retention", () => {
  test("bounded previews count a trailing newline once and empty output as zero lines", () => {
    expect(boundedPreview("a\n", { previewLines: 10, previewBytes: 100 })).toMatchObject({
      text: "a",
      includedLines: 1,
      totalLines: 1,
    })
    expect(boundedPreview("", { previewLines: 10, previewBytes: 100 })).toMatchObject({
      text: "",
      includedLines: 0,
      totalLines: 0,
    })
  })

  test("the shared estimator measures text, structured definitions, media allowances, and unknown coverage", () => {
    const first = estimateContributions([
      { position: 0, kind: "text", text: "abcd" },
      { position: 1, kind: "structured", value: { b: 2, a: 1 } },
      { position: 2, kind: "image", count: 2 },
      { position: 3, kind: "native-pdf" },
      { position: 4, kind: "unavailable", reason: "opaque replay" },
    ])
    const second = estimateContributions([
      { position: 0, kind: "text", text: "abcd" },
      { position: 1, kind: "structured", value: { a: 1, b: 2 } },
      { position: 2, kind: "image", count: 2 },
      { position: 3, kind: "native-pdf" },
      { position: 4, kind: "unavailable", reason: "opaque replay" },
    ])
    expect(first).toEqual(second)
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}')
    expect(first).toMatchObject({ method: "ashe-agent-estimator", methodVersion: 1, coverage: "partial" })
    expect(first.contributions).toContainEqual(expect.objectContaining({ basis: "configured-image-allowance", tokens: 3_000 }))
    expect(first.contributions).toContainEqual(expect.objectContaining({ basis: "configured-pdf-allowance", tokens: 2_000 }))
    expect(first.unavailable).toEqual(expect.arrayContaining([
      { contributionPosition: 3, reason: "provider page expansion is not measured" },
      { contributionPosition: 4, reason: "opaque replay" },
    ]))
    expect(first.knownSubtotal).toBeGreaterThan(5_000)
    const measured = measureCall("instructions", [], [{ name: "z", description: "d", parameters: { type: "object" } }])
    expect(measured).toMatchObject({ methodVersion: 1, coverage: "complete" })
    expect(Schema.decodeUnknownExit(Measurement)(measured)._tag).toBe("Success")
  })

  test("alternative analysis is labelled separately from the execution estimate", () => {
    const contributions = [
      { position: 0, kind: "text" as const, text: "abcd" },
      { position: 1, kind: "image" as const, count: 2 },
    ]
    const execution = estimateContributions(contributions)
    const analysis = analyzeContributions(contributions, { imageTokens: 10 })
    expect(execution.purpose).toBe("execution")
    expect(analysis).toMatchObject({ purpose: "analysis", knownSubtotal: 21 })
    expect(analysis.knownSubtotal).not.toBe(execution.knownSubtotal)
  })

  test("measurement names recorded representations and marks opaque provider state unavailable", () => {
    const opaque = new AIMessage({
      content: "visible",
      additional_kwargs: { reasoning: { encrypted_content: "provider-opaque" } },
    })
    const measurement = measureCall(
      "instructions",
      [opaque],
      [{ name: "tool", description: "d", parameters: { type: "object" } }],
      {},
      { instruction: "instruction-ref", messages: [["message-ref"]], tools: ["tool-ref"] },
    )
    expect(measurement.coverage).toBe("partial")
    expect(measurement.contributions).toContainEqual(expect.objectContaining({
      representationIds: ["instruction-ref"],
    }))
    expect(measurement.contributions).toContainEqual(expect.objectContaining({
      basis: "ashe-agent-text-v1",
      representationIds: ["message-ref"],
    }))
    expect(measurement.contributions).toContainEqual(expect.objectContaining({
      basis: "unavailable",
      representationIds: ["message-ref"],
      unavailableReason: "opaque provider replay state is not measured",
    }))
    expect(measurement.contributions).toContainEqual(expect.objectContaining({
      representationIds: ["tool-ref"],
    }))
  })

  test("rendered coalesced messages and projected pages supply the measurement identities", () => {
    const base = (entryId: string, position: number, representationId: string) => ({
      entryId,
      position,
      runId: "run",
      model: "model",
      temperature: null,
      reasoningEffort: null,
      title: "untitled",
      contentId: representationId,
      modelCallId: null,
      authorshipSessionId: "session",
      ownershipKind: "local" as const,
      sourceSessionId: null,
      contentFormat: "text/plain",
      representationId,
    })
    const first = {
      ...base("user-one", 1, "user-one-ref"),
      kind: "user" as const,
      inputId: "input-one",
      text: "one",
      sender: { kind: "token" as const, tokenId: "owner", name: "owner" },
    }
    const second = {
      ...base("user-two", 2, "user-two-ref"),
      kind: "user" as const,
      inputId: "input-two",
      text: "two",
      sender: { kind: "token" as const, tokenId: "owner", name: "owner" },
    }
    const resultItem = {
      ...base("result-page", 3, "result-ref"),
      kind: "result" as const,
      callId: "call",
      name: "file_read",
      outcome: "success" as const,
      content: [{
        type: "image" as const,
        path: "report.pdf#page=1",
        mimeType: "image/png",
        data: "AAAA",
        representation: {
          representationId: "page-ref",
          contentId: "page-content",
          mediaType: "image/png",
          digest: "page-content",
          transformation: "pdf-page-image",
        },
      }],
    }
    const items: Array<Item> = [first, second, resultItem]
    const results: ReadonlyMap<string, ToolContent> = new Map([["result-page", resultItem.content]])
    const rendered: Array<{ sourceEntryIds: ReadonlyArray<string> }> = []
    const messages = renderWindow(
      "harness body",
      items,
      "model",
      true,
      "untitled",
      undefined,
      undefined,
      false,
      results,
      (sourceEntryIds) => rendered.push({ sourceEntryIds: [...sourceEntryIds] }),
    )
    expect(rendered).toHaveLength(2)
    expect(JSON.stringify(messages[0])).toContain("one")
    expect(JSON.stringify(messages[0])).toContain("two")
    const evidence = renderedMessageEvidence({
      harness: "harness body",
      messages,
      rendered,
      items,
      results,
    })
    const measurement = measureCall("instructions", messages, [], {}, {
      instruction: contentDigest("instructions"),
      messages: evidence,
    })
    const ids = measurement.contributions.flatMap((contribution) => contribution.representationIds ?? [])
    expect(ids).toContain(contentDigest(JSON.stringify(messages[0])))
    expect(ids).toContain(contentDigest("harness body"))
    expect(ids).toEqual(expect.arrayContaining(["user-one-ref", "user-two-ref", "page-ref"]))
    expect(measurement.contributions.find((contribution) => contribution.basis === "configured-image-allowance"))
      .toMatchObject({ representationIds: expect.arrayContaining(["result-ref", "page-ref"]) })
  })

  test("a current result's media identity is measured without false opaque coverage", async () => {
    const tool = builtinTool({
      name: "picture",
      permission: null,
      description: "Return an image.",
      args: Schema.Record(Schema.String, Schema.Never),
      run: async () => ({
        outcome: "success",
        content: [{
          type: "image" as const,
          path: "page.png",
          mimeType: "image/png",
          data: "AAAA",
          representation: {
            representationId: "current-page-ref",
            contentId: "current-page",
            mediaType: "image/png",
            digest: "current-page",
            transformation: "image-original",
          },
        }],
      }),
    })
    const h = new AgentHarness({
      tools: [tool],
      models: [configuredModel("test/vision", { imageInput: true })],
    })
    try {
      const session = h.create()
      h.model.next(callTools([{ name: "picture", args: {} }]), say("seen"))
      h.input(session, "look")
      await h.turnsEnded(session, 1)
      const manifest = h.hub.store.conversation.successfulManifests(session).at(-1)!.manifest as any
      expect(manifest.measurement.coverage).toBe("complete")
      expect(manifest.measurement.unavailable).toEqual([])
      expect(
        manifest.measurement.contributions.flatMap((part: any) => part.representationIds ?? []),
      ).toContain("current-page-ref")
    } finally {
      await h.cleanup()
    }
  })

  test("cleared and unsupported current results do not measure absent media", () => {
    const resultItem = (cleared: boolean): Item => ({
      kind: "result",
      entryId: "result",
      position: 1,
      runId: "run",
      model: "model",
      temperature: null,
      reasoningEffort: null,
      title: "untitled",
      contentId: "result-ref",
      modelCallId: null,
      authorshipSessionId: "session",
      ownershipKind: "local",
      sourceSessionId: null,
      contentFormat: "application/json",
      representationId: "result-ref",
      callId: "call",
      name: "picture",
      outcome: "success",
      ...(cleared ? { cleared: true } : {}),
      content: [{
        type: "image",
        path: "page.png",
        mimeType: "image/png",
        data: "AAAA",
        representation: {
          representationId: "page-ref",
          contentId: "page-content",
          mediaType: "image/png",
          digest: "page-content",
          transformation: "image-original",
        },
      }],
    })
    for (const { cleared, imageInput } of [
      { cleared: true, imageInput: true },
      { cleared: false, imageInput: false },
    ]) {
      const item = resultItem(cleared)
      const rendered: Array<{ sourceEntryIds: ReadonlyArray<string> }> = []
      const messages = renderWindow(
        "harness",
        [item],
        "model",
        imageInput,
        "untitled",
        undefined,
        undefined,
        false,
        undefined,
        (sourceEntryIds) => rendered.push({ sourceEntryIds: [...sourceEntryIds] }),
      )
      const evidence = renderedMessageEvidence({
        harness: "harness",
        messages,
        rendered,
        items: [item],
        imageInput,
      })
      const measurement = measureCall("instructions", messages, [], {}, { messages: evidence })
      const ids = measurement.contributions.flatMap((contribution) => contribution.representationIds ?? [])
      expect(ids).not.toContain("page-ref")
      expect(measurement.contributions.some((contribution) => contribution.basis === "configured-image-allowance")).toBe(false)
    }
  })

  test("a native PDF contribution lowers through the Responses adapter to a sanitized input_file", () => {
    const converted = convertMessagesToResponsesInput({
      messages: [new HumanMessage({
        content: [{
          type: "file",
          source_type: "base64",
          mime_type: "application/pdf",
          data: "JVBERi0=",
          metadata: { filename: "report.pdf" },
        }] as never,
      })],
      zdrEnabled: true,
      model: "m",
    })
    expect(converted).toEqual([{
      type: "message",
      role: "user",
      content: [{
        type: "input_file",
        file_data: "data:application/pdf;base64,JVBERi0=",
        filename: "report.pdf",
      }],
    }])
  })

  test("a native PDF tool result measures its input_file allowance and representation", () => {
    const message = renderToolResultMessage({
      kind: "result",
      entryId: "result",
      position: 1,
      runId: "run",
      model: "model",
      temperature: null,
      reasoningEffort: null,
      title: "untitled",
      contentId: "result-ref",
      modelCallId: null,
      authorshipSessionId: "session",
      ownershipKind: "local",
      sourceSessionId: null,
      contentFormat: "application/json",
      representationId: "result-ref",
      callId: "call",
      name: "file_read",
      outcome: "success",
      content: [
        { type: "text", text: "report" },
        {
          type: "pdf",
          path: "report.pdf",
          mimeType: "application/pdf",
          filename: "report.pdf",
          data: "JVBERi0=",
          representation: {
            representationId: "pdf-ref",
            contentId: "pdf-content",
            mediaType: "application/pdf",
            digest: "pdf-content",
            transformation: "file-native-pdf",
          },
        },
      ],
    }, false, true)
    const measurement = measureCall("instructions", [message], [], { pdfTokens: 7_000 }, {
      messages: [["pdf-ref"]],
    })
    expect(measurement.contributions).toContainEqual(expect.objectContaining({
      basis: "configured-pdf-allowance",
      tokens: 7_000,
      representationIds: ["pdf-ref"],
    }))
    expect(measurement.contributions).toContainEqual(expect.objectContaining({
      basis: "ashe-agent-text-v1",
      representationIds: ["pdf-ref"],
    }))
    expect(measurement.coverage).toBe("partial")
  })

  test("the collection cap bounds retained bytes and reports its loss without emptying a long line", () => {
    const source = "x".repeat(256)
    const observed = observeToolResult(
      { outcome: "success", content: "bounded", capturedText: source },
      { collectionBytes: 64, previewLines: 1, previewBytes: 32 },
      "collection-cap",
    )
    expect(observed.retention).toBeDefined()
    expect(Buffer.byteLength(observed.retention!.text)).toBeLessThanOrEqual(64)
    expect(observed.retention!.captureLossBytes).toBeGreaterThan(0)
    expect(String(observed.content)).toContain("x".repeat(16))
    expect(String(observed.content)).toContain("Capture loss:")
  })

  test("multi-part text is bounded while image parts stay intact", () => {
    const image = { type: "image" as const, path: "image.png", mimeType: "image/png", data: "AAAA" }
    const observed = observeToolResult({
      outcome: "success",
      content: [{ type: "text", text: "x".repeat(100) }, image],
      captureLossBytes: 3,
    }, { collectionBytes: 1_000, previewLines: 1, previewBytes: 10 }, "multi")
    expect(typeof observed.content).not.toBe("string")
    if (typeof observed.content === "string") throw new Error("expected parts")
    expect(observed.content).toContainEqual(image)
    const text = observed.content.filter((part) => part.type === "text").map((part) => part.text).join("")
    expect(new TextEncoder().encode(text).length).toBeLessThan(300)
    expect(text).toContain("Full captured text is retained at references/")
    expect(observed.retention?.text).toBe("x".repeat(100))
    expect(observed.retention?.captureLossBytes).toBe(3)
  })

  test("a multipart result retains its distinct captured text and file_read retrieves it", async () => {
    const captured = `bounded preview\n${"y".repeat(2_000)}\nTAIL-RETAINED`
    const image = { type: "image" as const, path: "image.png", mimeType: "image/png", data: "AAAA" }
    const tool = builtinTool({
      name: "multi-capture",
      permission: null,
      description: "Return a bounded observation with captured text.",
      args: Schema.Record(Schema.String, Schema.Never),
      run: async () => ({
        outcome: "success",
        content: [{ type: "text", text: "bounded observation" }, image],
        capturedText: captured,
      }),
    })
    const h = new AgentHarness({
      tools: [tool, fileReadTool()],
      contentPolicy: { collectionBytes: 10_000, previewLines: 1, previewBytes: 20 },
      models: [configuredModel("test/vision", { imageInput: true })],
    })
    try {
      const session = h.create()
      h.model.next(callTools([{ name: "multi-capture", args: {} }]), say("first"))
      h.input(session, "capture")
      await h.turnsEnded(session, 1)
      const rendered = JSON.stringify(h.model.last().messages)
      expect(rendered).toContain("Full captured text is retained at references/")
      expect(rendered).not.toContain("TAIL-RETAINED")
      const reference = h.db.query<{ name: string }, [string]>(
        "SELECT name FROM content_references WHERE session_id = ?",
      ).get(session)!
      expect(readFileSync(join(h.sessionDir(session), "references", reference.name), "utf8")).toBe(captured)
      h.model.next(
        callTools([{ name: "file_read", args: { path: `references/${reference.name}` } }]),
        say("retrieved"),
      )
      h.input(session, "read it")
      await h.turnsEnded(session, 2)
      const result = h.events(session)
        .map((event) => event.event)
        .filter((event) => event.type === "TOOL_CALL_RESULT")
        .at(-1)
      expect(String(result?.content)).toContain("TAIL-RETAINED")
    } finally {
      await h.cleanup()
    }
  })

  test("an already-windowed shell observation retains its captured source", () => {
    const result = {
      outcome: "success" as const,
      content: `Wall time: 1.0000 seconds\nProcess exited with code 0\nOriginal token count: 999\nOutput:\ntruncated`,
      capturedText: "x".repeat(10_000),
      alreadyBounded: true,
      projectionTruncated: true,
    }
    const observed = observeToolResult(result, { collectionBytes: 100_000, previewLines: 1, previewBytes: 10 }, "shell")
    expect(observed.content).toContain("Original token count: 999")
    expect(observed.content).toContain("Full captured text is available at references/")
    expect(observed.retention).toMatchObject({ text: "x".repeat(10_000), captureLossBytes: 0 })
  })

  test("an already-windowed result without omitted captured text is unchanged", () => {
    const result = {
      outcome: "success" as const,
      content: "small",
      capturedText: "small",
      alreadyBounded: true,
    }
    expect(observeToolResult(result, policy, "small")).toBe(result)
  })

  test("a tool result with text and an image reaches the next model bounded without losing the image", async () => {
    const image = { type: "image" as const, path: "image.png", mimeType: "image/png", data: "AAAA" }
    const tool = builtinTool({
      name: "multi",
      permission: null,
      description: "Return text and an image.",
      args: Schema.Record(Schema.String, Schema.Never),
      run: async () => ({ outcome: "success", content: [{ type: "text", text: "x".repeat(100) }, image] }),
    })
    const h = new AgentHarness({
      tools: [tool],
      models: [configuredModel("test/vision", { imageInput: true })],
      contentPolicy: { collectionBytes: 80, previewLines: 1, previewBytes: 10 },
    })
    try {
      const id = h.create({ model: "test/vision" })
      h.model.next(callTools([{ name: "multi", args: {} }]), say("done"))
      h.input(id, "multi")
      await h.turnsEnded(id, 1)
      const content = JSON.stringify(h.model.last().messages)
      expect(content).toContain("Full captured text is retained at references/")
      expect(content).toContain('"type":"image"')
      expect(content).not.toContain("x".repeat(100))
    } finally {
      await h.cleanup()
    }
  })

  test("a bounded model observation retains oversized captured output and file_read can retrieve it", async () => {
    const captured = Array.from({ length: 20 }, (_, index) => `line-${index}`).join("\n")
    const tool = builtinTool({
      name: "oversized",
      permission: null,
      description: "Return oversized captured output.",
      args: Schema.Record(Schema.String, Schema.Never),
      run: async () => ({ outcome: "success", content: "bounded", capturedText: captured }),
    })
    const h = new AgentHarness({ tools: [tool], contentPolicy: policy })
    try {
      const session = h.create()
      h.model.next(callTools([{ name: "oversized", args: {} }]), say("done"))
      h.input(session, "retain")
      await h.turnsEnded(session, 1)
      const result = h.events(session).find(({ event }) => event.type === "TOOL_CALL_RESULT")!.event as {
        content: unknown
        outcome: string
      }
      expect(result).toMatchObject({ outcome: "success" })
      expect(String(result.content)).toContain("Full captured text is retained at references/")
      const reference = h.db.query<{ name: string; content_sha256: string }, [string]>(
        "SELECT name, content_sha256 FROM content_references WHERE session_id = ?",
      ).get(session)!
      expect(readFileSync(join(h.sessionDir(session), "references", reference.name), "utf8")).toBe(captured)
      expect(h.hub.store.conversation.content(reference.content_sha256)).toBe(captured)
    } finally {
      await h.cleanup()
    }
  })

  test("a fork keeps retained output readable after source rewind reclaims it", async () => {
    const text = "retained fork output " + "x".repeat(200)
    const tool = builtinTool({
      name: "write",
      permission: null,
      description: "Write output.",
      args: Schema.Record(Schema.String, Schema.Never),
      run: async () => ({ outcome: "success", content: "bounded", capturedText: text }),
    })
    const h = new AgentHarness({ tools: [tool], contentPolicy: policy })
    try {
      const session = h.create()
      h.model.next(callTools([{ name: "write", args: {} }]), say("done"))
      h.input(session, "produce retained output")
      await h.turnsEnded(session, 1)
      const run = h.events(session).flatMap((event) => event.event.type === "RUN_STARTED" ? [event.event.runId] : [])[0]!
      const row = h.db.query<{ entry_id: string; name: string }, [string]>(
        "SELECT entry_id, name FROM content_references WHERE session_id = ?",
      ).get(session)!
      const fork = h.hub.fork(session, run).id
      expect(existsSync(join(h.sessionDir(fork), "references", row.name))).toBe(true)
      await h.hub.rewind(session, run, undefined, h.sender)
      expect(h.db.query("SELECT 1 FROM content_references WHERE session_id = ?").get(session)).toBeNull()
      const sourceReferences = join(h.sessionDir(session), "references")
      expect(existsSync(sourceReferences) ? readdirSync(sourceReferences) : []).toEqual([])
      expect(h.db.query<{ name: string }, [string]>(
        "SELECT name FROM content_references WHERE session_id = ?",
      ).get(fork)).toMatchObject({ name: row.name })
      expect(readFileSync(join(h.sessionDir(fork), "references", row.name), "utf8")).toBe(text)
    } finally {
      await h.cleanup()
    }
  })

  test("rewinding a turn with attachments preserves attachments on INPUT_WAITING", async () => {
    const h = new AgentHarness({ models: [configuredModel("test/vision", { imageInput: true })] })
    try {
      const session = h.create()
      const ref = upload(h, "image", "diagram.png", "image/png", readFileSync("packages/harness/test/fixtures/documents/red.png"))
      h.model.next(say("first"), say("second"))
      h.hub.input(session, "inspect diagram", "steer", h.sender, { attachments: [ref] })
      await h.turnsEnded(session, 1)
      const firstRun = h.events(session).flatMap((event) => (event.event.type === "RUN_STARTED" ? [event.event.runId] : []))[0]!
      await h.hub.rewind(session, firstRun, undefined, h.sender)
      await h.turnsEnded(session, 1)
      const waitingAfterRewind = h
        .events(session)
        .filter((event) => event.event.type === "INPUT_WAITING")
        .at(-1)
      expect(waitingAfterRewind?.event).toMatchObject({
        type: "INPUT_WAITING",
        text: "inspect diagram",
        attachments: [{ contentId: ref.contentId, mediaType: "image/png", name: "diagram.png" }],
      })
    } finally {
      await h.cleanup()
    }
  })

  test("a PDF attachment is lowered to page images only for an image model with a developer attachment brief", async () => {
    const converter = new FakeConverter()
    const h = new AgentHarness({
      models: [configuredModel("test/vision", { imageInput: true })],
      conversion: converter,
      contentMediaOptions: { dpi: 144, maxLongEdge: 2_048, maxPixelsPerPage: 4_194_304, pagesPerWindow: 8, previewBytes: 1_024 },
    })
    try {
      const session = h.create()
      const ref = upload(h, "pdf", "report.pdf", "application/pdf", readFileSync("packages/harness/test/fixtures/documents/orchard.pdf"))
      h.model.next(say("read it"))
      const inputId = h.hub.input(session, "inspect", "steer", h.sender, { attachments: [ref] }).inputId
      await h.turnsEnded(session, 1)
      expect(converter.calls).toHaveLength(1)
      expect(converter.calls[0]!.mode).toBe("images")
      const content = h.model.last().messages.flatMap((message) => typeof message.content === "string" ? [] : message.content)
      expect(content.filter((part) => typeof part === "object" && part.type === "input_image")).toHaveLength(8)
      const renderedText = JSON.stringify(h.model.last().messages)
      expect(renderedText).toContain("# User Attachments")
      expect(renderedText).toContain("pages 1-8 of 9 loaded as page images")
      expect(renderedText).toContain(`attachmentId=\\"${ref.attachmentId}\\"`)
      expect(renderedText).not.toContain("Continue with")
      const transformations = h.db.query<{ transformation: string }, [string]>(
        "SELECT transformation FROM attachment_representations WHERE attachment_id = ? ORDER BY transformation",
      ).all(ref.attachmentId).map((row) => row.transformation)
      expect([...new Set(transformations)]).toEqual(["pdf-page-image"])
      const ids = h.db.query<{ representation_id: string }, [string]>(
        "SELECT representation_id FROM attachment_representations WHERE attachment_id = ?",
      ).all(ref.attachmentId).map((row) => row.representation_id)
      expect(new Set(ids).size).toBe(8)
      expect(ids.some((id) => id.startsWith("pdf-page-image:8:"))).toBe(true)

      const original = h.hub.store.conversation.retainedContent(session, ref.contentId, inputId)!
      expect(original.representations[0]).toMatchObject({
        representationId: ref.contentId,
        kind: "original",
        filename: "report.pdf",
        transformation: null,
      })
      const page = h.db.query<{
        content_sha256: string
        representation_id: string
        metadata: string
      }, [string]>(
        `SELECT content_sha256, representation_id, metadata FROM attachment_representations
          WHERE attachment_id = ? AND transformation = 'pdf-page-image' ORDER BY representation_id LIMIT 1`,
      ).get(ref.attachmentId)!
      const pageContent = h.hub.store.conversation.retainedContent(session, page.content_sha256, inputId)!
      const pageMetadata = JSON.parse(page.metadata)
      expect(pageContent.representations[0]).toMatchObject({
        representationId: page.representation_id,
        kind: "pdf-page",
        mediaType: "image/png",
        filename: "report.pdf",
        page: pageMetadata.page,
        transformation: "pdf-page-image",
        metadata: { renderer: "pdfium-wasm" },
      })

      const snapshot = h.hub.semantics(session).snapshots[0]!
      expect(
        snapshot.items.some(
          (item) =>
            item.kind === "developer-message" &&
            item.parts.some((part) => part.kind === "component" && part.component.type === "attachments"),
        ),
      ).toBe(true)
      const manifest = h.hub.store.conversation.successfulManifests(session)[0]!.manifest as {
        readonly providerInput?: { readonly contentId: string; readonly representationId: string }
      }
      expect(manifest.providerInput).toBeDefined()
      const providerContent = h.hub.store.conversation.retainedContent(
        session,
        manifest.providerInput!.contentId,
        snapshot.id,
      )!
      expect(providerContent.representations[0]).toMatchObject({
        representationId: manifest.providerInput!.representationId,
        kind: "text",
        filename: null,
        transformation: "provider-message",
        metadata: { renderer: "ashe-agent/window@1" },
      })
    } finally {
      await h.cleanup()
    }
  })

  test("unsupported historical media reports via a retained attachments brief without reconversion", async () => {
    const converter = new FakeConverter(2)
    const h = new AgentHarness({
      models: [configuredModel("test/vision", { imageInput: true }), configuredModel("test/text")],
      conversion: converter,
      contentMediaOptions: { dpi: 144, maxLongEdge: 2_048, maxPixelsPerPage: 4_194_304, pagesPerWindow: 8, previewBytes: 1_024 },
    })
    try {
      const session = h.create()
      const ref = upload(h, "old-scan", "old-scan.pdf", "application/pdf", readFileSync("packages/harness/test/fixtures/documents/scan.pdf"))
      h.model.next(say("image model"))
      h.hub.input(session, "inspect", "steer", h.sender, { attachments: [ref] })
      await h.turnsEnded(session, 1)
      h.model.next(say("text history"))
      h.hub.input(session, "switch", "steer", h.sender, { selection: { model: { id: "test/text" } } })
      await h.turnsEnded(session, 2)
      expect(converter.calls).toHaveLength(1)
      const messages = JSON.stringify(h.model.last().messages)
      expect(messages).toContain("# Retained Attachments")
      expect(messages).toContain("not loaded; the model does not accept PDF input")
      expect(messages).not.toContain('"type":"input_image"')
      expect(h.hub.attachments.attachment(ref.attachmentId)).not.toBeNull()
    } finally {
      await h.cleanup()
    }
  })

  test("historical media stays available when the next model declares the same capability", async () => {
    const h = new AgentHarness({
      models: [configuredModel("test/vision-a", { imageInput: true }), configuredModel("test/vision-b", { imageInput: true })],
    })
    try {
      const session = h.create({ model: "test/vision-a" })
      const ref = upload(h, "historical-image", "red.png", "image/png", readFileSync("packages/harness/test/fixtures/documents/red.png"))
      h.model.next(say("first"))
      h.hub.input(session, "inspect", "steer", h.sender, { attachments: [ref] })
      await h.turnsEnded(session, 1)
      h.model.next(say("second"))
      h.hub.input(session, "switch", "steer", h.sender, { selection: { model: { id: "test/vision-b" } } })
      await h.turnsEnded(session, 2)
      const messages = JSON.stringify(h.model.last().messages)
      expect(messages).toContain('"type":"input_image"')
      expect(messages).toContain("# Retained Attachments")
      expect(messages).toContain("loaded as an image")
      expect(messages).not.toContain("not loaded;")
    } finally {
      await h.cleanup()
    }
  })

  test("historical text attachments follow the transcript with a retained attachments brief", async () => {
    const h = new AgentHarness({
      models: [configuredModel("test/text-a"), configuredModel("test/text-b")],
    })
    try {
      const session = h.create({ model: "test/text-a" })
      const ref = upload(h, "historical-text", "notes.txt", "text/plain", Buffer.from("readable historical text"))
      h.model.next(say("first"))
      h.hub.input(session, "inspect", "steer", h.sender, { attachments: [ref] })
      await h.turnsEnded(session, 1)
      h.model.next(say("second"))
      h.hub.input(session, "switch", "steer", h.sender, { selection: { model: { id: "test/text-b" } } })
      await h.turnsEnded(session, 2)
      const messages = JSON.stringify(h.model.last().messages)
      expect(messages).toContain("readable historical text")
      expect(messages).toContain("# Retained Attachments")
      expect(messages).toContain("loaded as text")
      expect(messages).not.toContain("not loaded;")
    } finally {
      await h.cleanup()
    }
  })

  test("switching between vision and native-PDF models keeps Transcript verbatim and emits an accurate Retained Attachments brief", async () => {
    const converter = new FakeConverter(12)
    const h = new AgentHarness({
      models: [
        configuredModel("test/vision", { imageInput: true }),
        configuredModel("test/native", { pdfInput: true }),
      ],
      conversion: converter,
      contentMediaOptions: { dpi: 144, maxLongEdge: 2_048, maxPixelsPerPage: 4_194_304, pagesPerWindow: 8, previewBytes: 1_024 },
    })
    try {
      const session = h.create({ model: "test/vision" })
      const ref = upload(h, "switch-pdf", "manual.pdf", "application/pdf", readFileSync("packages/harness/test/fixtures/documents/orchard.pdf"))
      h.model.next(say("ok"))
      h.hub.input(session, "respond with ok only", "steer", h.sender, { attachments: [ref] })
      await h.turnsEnded(session, 1)
      expect(converter.calls.map((call) => call.mode)).toEqual(["images"])

      h.model.next(say("native answer"))
      h.hub.input(session, "summarize", "steer", h.sender, { selection: { model: { id: "test/native" } } })
      await h.turnsEnded(session, 2)
      expect(converter.calls.map((call) => call.mode)).toEqual(["images", "pdf"])
      const secondMessages = JSON.stringify(h.model.last().messages)
      expect(secondMessages).toContain("[Attachment manual.pdf (application/pdf)]")
      expect(secondMessages).toContain("# Retained Attachments")
      expect(secondMessages).toContain("pages 1-8 of 12 loaded as a PDF")
      expect(secondMessages).toContain(`attachmentId=\\"${ref.attachmentId}\\"`)
      expect(secondMessages).not.toContain("pages 1-8 of 12 loaded as page images")
      expect(secondMessages).toContain('"type":"file"')
    } finally {
      await h.cleanup()
    }
  })

  test("unsupported current PDF input fails explicitly and preserves the original", async () => {
    const h = new AgentHarness({ models: [configuredModel("test/text")], conversion: null })
    try {
      const session = h.create()
      const ref = upload(h, "pdf-unsupported", "scan.pdf", "application/pdf", readFileSync("packages/harness/test/fixtures/documents/scan.pdf"))
      h.model.next(say("must not run"))
      h.hub.input(session, "inspect", "steer", h.sender, { attachments: [ref] })
      await h.turnsEnded(session, 1)
      expect(h.events(session).some(({ event }) => event.type === "RUN_ERROR")).toBe(true)
      expect(h.db.query<{ n: number }, [string]>( "SELECT count(*) AS n FROM attachment_references WHERE session_id = ?" ).get(session)).toEqual({ n: 1 })
      expect(h.hub.attachments.attachment(ref.attachmentId)).not.toBeNull()
    } finally {
      await h.cleanup()
    }
  })

  test("AttachmentMedia.project handles pagesPerWindow changes for native-PDF and vision-only models", async () => {
    const h = new AgentHarness({ models: [configuredModel("test/native", { pdfInput: true })] })
    try {
      const ref = upload(h, "window-change", "manual.pdf", "application/pdf", readFileSync("packages/harness/test/fixtures/documents/orchard.pdf"))
      const item = {
        kind: "user" as const,
        entryId: "u1",
        position: 1,
        runId: null,
        model: "test/native",
        temperature: null,
        reasoningEffort: null,
        title: "untitled",
        contentId: "c1",
        modelCallId: null,
        authorshipSessionId: "s1",
        ownershipKind: "local" as const,
        sourceSessionId: null,
        contentFormat: "text/plain",
        representationId: "r1",
        inputId: "in1",
        sender: h.sender,
        text: "inspect",
        attachments: [ref],
      }
      const shortConverter = new FakeConverter(2)
      const mediaShort8 = new AttachmentMedia(h.db, shortConverter, {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewLines: 10,
        previewBytes: 1_024,
        now: () => 1,
      })
      const firstNative = await mediaShort8.project(item, { text: true, image: false, pdf: true }, true, new AbortController().signal)
      expect(firstNative.parts.filter((part) => part.type === "pdf")).toHaveLength(1)

      const mediaShort16 = new AttachmentMedia(h.db, shortConverter, {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 16,
        previewLines: 10,
        previewBytes: 1_024,
        now: () => 2,
      })
      const secondNative = await mediaShort16.project(item, { text: true, image: false, pdf: true }, true, new AbortController().signal)
      expect(secondNative.parts.filter((part) => part.type === "pdf")).toHaveLength(1)

      const longRef = upload(h, "window-change-long", "long.pdf", "application/pdf", Buffer.from("%PDF-1.4\nlong-doc"))
      const longItem = { ...item, attachments: [longRef] }
      const longConverter = new FakeConverter(10)
      const mediaVision4 = new AttachmentMedia(h.db, longConverter, {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 4,
        previewLines: 10,
        previewBytes: 1_024,
        now: () => 3,
      })
      const vision4 = await mediaVision4.project(longItem, { text: true, image: true, pdf: false }, true, new AbortController().signal)
      expect(vision4.parts.filter((part) => part.type === "image")).toHaveLength(4)

      const mediaVision8 = new AttachmentMedia(h.db, longConverter, {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewLines: 10,
        previewBytes: 1_024,
        now: () => 4,
      })
      const vision8 = await mediaVision8.project(longItem, { text: true, image: true, pdf: false }, true, new AbortController().signal)
      const pages8 = vision8.parts.filter((part) => part.type === "image").map((part) => part.metadata?.page)
      expect(pages8).toEqual([1, 2, 3, 4, 5, 6, 7, 8])

      const mediaVision2 = new AttachmentMedia(h.db, longConverter, {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 2,
        previewLines: 10,
        previewBytes: 1_024,
        now: () => 5,
      })
      const vision2 = await mediaVision2.project(longItem, { text: true, image: true, pdf: false }, true, new AbortController().signal)
      const pages2 = vision2.parts.filter((part) => part.type === "image").map((part) => part.metadata?.page)
      expect(pages2).toEqual([1, 2])
    } finally {
      await h.cleanup()
    }
  })

  test("AttachmentMedia.projectPdf preserves original page numbers and total for sliced PDF results", async () => {
    const h = new AgentHarness({ models: [configuredModel("test/vision", { imageInput: true })] })
    try {
      const converter = new FakeConverter(4)
      const media = new AttachmentMedia(h.db, converter, {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewLines: 10,
        previewBytes: 1_024,
        now: () => 1,
      })
      const parts = await media.projectPdf({
        filename: "manual.pdf",
        path: "manual.pdf",
        data: Buffer.from("%PDF-1.4\nslice").toString("base64"),
        metadata: { firstPage: 9, lastPage: 12, total: 20, sliced: true },
      }, { text: true, image: true, pdf: false }, new AbortController().signal)
      const heading = parts.find((part) => part.type === "text")
      expect(heading?.type === "text" ? heading.text : "").toContain("PDF pages 9-12 of 20 loaded as page images.")
      expect(heading?.type === "text" ? heading.text : "").toContain("Other pages of this 20-page PDF are not loaded.")
      const images = parts.filter((part) => part.type === "image")
      expect(images.map((part) => part.metadata?.page)).toEqual([9, 10, 11, 12])
      expect(images.every((part) => part.metadata?.total === 20)).toBe(true)
    } finally {
      await h.cleanup()
    }
  })

  test("single-file disk PDF read enforces MAX_TOTAL_MEDIA_BYTES", async () => {
    const oversizedConverter: ConversionPort = {
      convert: async () => ({
        total: 1,
        firstPage: 1,
        lastPage: 1,
        pdf: new Uint8Array(7 * 1024 * 1024),
        pages: [],
      }),
      optimizeImage: async (job) => {
        const bytes = await job.load()
        return {
          bytes,
          mediaType: job.mediaType,
          width: 4,
          height: 4,
          originalWidth: 4,
          originalHeight: 4,
          quality: null,
          transformed: false,
        }
      },
    }
    const h = new AgentHarness({
      models: [configuredModel("test/native", { pdfInput: true })],
      tools: [fileReadTool({ conversion: oversizedConverter, pdfPagesPerWindow: 8 })],
    })
    try {
      const session = h.create({ model: "test/native" })
      h.model.next(callTools([{ id: "call-1", name: "file_read", args: { path: join(import.meta.dir, "fixtures/documents/orchard.pdf") } }]))
      h.model.next(say("done"))
      h.hub.input(session, "read orchard", "steer", h.sender)
      await h.turnsEnded(session, 1)
      const resultEvent = h.events(session).find(({ event }) => event.type === "TOOL_CALL_RESULT")
      expect(JSON.stringify(resultEvent)).toContain("base64-byte media limit")
    } finally {
      await h.cleanup()
    }
  })

  test("bounded image representations cache per policy, tighten under Pass 1, and handle same-digest re-optimization", async () => {
    const converter = new FakeConverter()
    const bigBytes = new Uint8Array(120 * 1024).fill(0xab)
    const toolBigBytes = new Uint8Array(120 * 1024).fill(0xcd)
    const shotTool = builtinTool({
      name: "take_shot",
      permission: null,
      description: "Returns a large screenshot.",
      args: Schema.Record(Schema.String, Schema.Never),
      run: async () => ({
        outcome: "success",
        content: [
          { type: "text", text: "captured screenshot" },
          {
            type: "image",
            path: "screen.png",
            mimeType: "image/png",
            data: Buffer.from(toolBigBytes).toString("base64"),
          },
        ],
      }),
    })
    const h = new AgentHarness({
      models: [configuredModel("test/vision", { imageInput: true })],
      tools: [shotTool],
      conversion: converter,
      contentMediaOptions: {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewBytes: 50 * 1024,
        imagePolicy: { maxLongEdge: 1_568, maxPixels: 4_194_304, maxBytes: 96 * 1024 },
      },
      maxRequestMediaBytes: 128 * 1024,
    })
    try {
      const session = h.create({ model: "test/vision" })
      const img1 = upload(h, "big-1", "big-1.png", "image/png", bigBytes)
      // Turn 1: user image (48 KiB after base policy) + tool image (48 KiB) = 96 KiB <= 128 KiB.
      h.model.next(callTools([{ id: "shot-1", name: "take_shot", args: {} }]), say("saw both"))
      h.hub.input(session, "inspect", "steer", h.sender, { attachments: [img1] })
      await h.turnsEnded(session, 1)

      // Original remains immutable; derived image-bounded representation is cached in DB.
      expect(h.hub.attachmentMedia.original(img1.attachmentId).bytes.byteLength).toBe(bigBytes.byteLength)
      const cachedRows = h.db.query<{ transformation: string; media_type: string }, [string]>(
        "SELECT transformation, media_type FROM attachment_representations WHERE attachment_id = ?",
      ).all(img1.attachmentId)
      expect(cachedRows).toContainEqual({ transformation: "image-bounded", media_type: "image/webp" })
      const callCountAfterTurn1 = converter.imageCalls.length
      expect(callCountAfterTurn1).toBe(2)

      // Turn 2: follow-up text reuses cached bounded representations without re-invoking worker.
      h.model.next(say("reused cache"))
      h.hub.input(session, "follow up", "steer", h.sender)
      await h.turnsEnded(session, 2)
      expect(converter.imageCalls.length).toBe(callCountAfterTurn1)

      // Turn 3: attach a third large image so combined media (3 * 48 KiB = 144 KiB) exceeds 128 KiB;
      // Pass 1 computes tightPolicy (42 KiB < 96 KiB) and re-compresses all 3 images (~21 KiB each = 63 KiB) without omission.
      const img2 = upload(h, "big-2", "big-2.png", "image/png", new Uint8Array(120 * 1024).fill(0x22))
      h.model.next(say("tightened without omission"))
      h.hub.input(session, "third screenshot", "steer", h.sender, { attachments: [img2] })
      await h.turnsEnded(session, 3)
      expect(h.events(session).filter(({ event }) => event.type === "RUN_FINISHED")).toHaveLength(3)
      expect(converter.imageCalls.some((call) => call.policy.maxBytes < 96 * 1024)).toBe(true)
      expect(JSON.stringify(h.model.last().messages)).not.toContain("omitted to stay within the request media byte budget")

      // Re-optimizing a transformed attachment under a second policy yielding identical bytes succeeds cleanly.
      const sameBytesConverter: ConversionPort = {
        convert: async () => ({ total: 1, firstPage: 1, lastPage: 1, pages: [] }),
        optimizeImage: async () => ({
          bytes: new Uint8Array([1, 2, 3, 4]),
          mediaType: "image/webp",
          width: 200,
          height: 150,
          originalWidth: 800,
          originalHeight: 600,
          quality: 82,
          transformed: true,
        }),
      }
      const media = new AttachmentMedia(h.db, sameBytesConverter, {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewLines: 2_000,
        previewBytes: 50 * 1024,
        imagePolicy: { maxLongEdge: 1_568, maxPixels: 4_194_304, maxBytes: 100 * 1024 },
        now: Date.now,
      })
      const sameDigestImg = upload(h, "same-digest", "same.png", "image/png", new Uint8Array(200).fill(0x55))
      const fakeUserItem = {
        kind: "user" as const,
        entryId: "e-same",
        position: 1,
        runId: "r-same",
        model: "test/vision",
        temperature: null,
        reasoningEffort: null,
        title: "untitled",
        contentId: "c-same",
        modelCallId: null,
        authorshipSessionId: session,
        ownershipKind: "local" as const,
        sourceSessionId: null,
        contentFormat: "text/plain",
        representationId: "rep-same",
        inputId: "in-same",
        text: "same",
        sender: { kind: "token" as const, tokenId: "owner", name: "owner" },
        attachments: [sameDigestImg],
      }
      const firstProj = await media.project(fakeUserItem, { text: true, image: true, pdf: false }, true, new AbortController().signal)
      const secondProj = await media.project(
        fakeUserItem,
        { text: true, image: true, pdf: false },
        true,
        new AbortController().signal,
        { maxLongEdge: 1_024, maxPixels: 1_048_576, maxBytes: 50 * 1024 },
      )
      expect(firstProj.parts[0]?.type).toBe("image")
      expect(secondProj.parts[0]?.type).toBe("image")

      // projectImage handles non-vision models and conversion failures cleanly.
      const noVisionPart = await media.projectImage(
        { path: "a.png", mimeType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") },
        { text: true, image: false, pdf: false },
        new AbortController().signal,
      )
      expect(noVisionPart.type).toBe("text")
      expect(noVisionPart.type === "text" ? noVisionPart.text : "").toContain("does not accept image input")
      const failingMedia = new AttachmentMedia(h.db, {
        convert: async () => ({ total: 1, firstPage: 1, lastPage: 1, pages: [] }),
        optimizeImage: async () => { throw new Error("decode failed") },
      }, {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewLines: 2_000,
        previewBytes: 50 * 1024,
        now: Date.now,
      })
      const failedPart = await failingMedia.projectImage(
        { path: "corrupt.png", mimeType: "image/png", data: Buffer.from([9, 9]).toString("base64") },
        { text: true, image: true, pdf: false },
        new AbortController().signal,
      )
      expect(failedPart.type).toBe("text")
      expect(failedPart.type === "text" ? failedPart.text : "").toContain("decode failed")
    } finally {
      await h.cleanup()
    }
  })

  test("request media budget omits historical media before Phase 3 tightening, keeps contents uncorrupted, and preserves tool image pairing", async () => {
    const imgABytes = new Uint8Array(100 * 1024).fill(0xaa)
    const imgBBytes = new Uint8Array(100 * 1024).fill(0xbb)
    const imgBDigest = new Bun.CryptoHasher("sha256").update(imgBBytes).digest("hex")
    let failImgA = true
    const smartConverter: ConversionPort = {
      convert: async (job) => {
        const bytes = await job.load()
        return { total: 1, firstPage: 1, lastPage: 1, pages: [], pdf: bytes }
      },
      optimizeImage: async (job) => {
        const bytes = await job.load()
        if (failImgA && bytes[0] === 0xaa) throw new Error("imgA decode error")
        if (job.policy.maxBytes < 40 * 1024) throw new Error("too tight")
        const outLen = Math.min(bytes.byteLength, Math.max(40 * 1024, Math.floor(job.policy.maxBytes * 0.75)))
        return {
          bytes: new Uint8Array(outLen).fill(bytes[0]!),
          mediaType: "image/webp",
          width: 400,
          height: 300,
          originalWidth: 1600,
          originalHeight: 1200,
          quality: 60,
          transformed: true,
        }
      },
    }
    const twoImagesTool = builtinTool({
      name: "two_images",
      permission: null,
      description: "Returns two screenshots where the first fails initial decode.",
      args: Schema.Record(Schema.String, Schema.Never),
      run: async () => ({
        outcome: "success",
        content: [
          { type: "image", path: "a.png", mimeType: "image/png", data: Buffer.from(imgABytes).toString("base64") },
          {
            type: "image",
            path: "b.png",
            mimeType: "image/png",
            data: Buffer.from(imgBBytes).toString("base64"),
            representation: { representationId: imgBDigest, contentId: imgBDigest, mediaType: "image/png", digest: imgBDigest, transformation: "image-original" },
          },
        ],
      }),
    })
    const h = new AgentHarness({
      models: [configuredModel("test/vision-pdf", { imageInput: true, pdfInput: true })],
      tools: [twoImagesTool],
      conversion: smartConverter,
      contentMediaOptions: {
        dpi: 144,
        maxLongEdge: 2_048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewBytes: 50 * 1024,
        imagePolicy: { maxLongEdge: 1_568, maxPixels: 4_194_304, maxBytes: 80 * 1024 },
      },
      maxRequestMediaBytes: 90 * 1024,
    })
    try {
      const session = h.create({ model: "test/vision-pdf" })
      // Turn 1: attach an 85 KiB historical PDF (<= 90 KiB budget).
      const histPdf = upload(h, "hist-pdf", "hist.pdf", "application/pdf", new Uint8Array(85 * 1024).fill(0x25))
      h.model.next(say("turn 1"))
      h.hub.input(session, "turn 1", "steer", h.sender, { attachments: [histPdf] })
      await h.turnsEnded(session, 1)

      // Turn 2: call two_images (imgA fails decode, imgB compresses to 60 KiB).
      // Combined with Turn 1's 85 KiB PDF = 145 KiB > 90 KiB; Pass 1 sees remainingForImages=5 KiB (too tight),
      // must NOT drop imgB; Pass 2 omits Turn 1's historical PDF so Turn 2 succeeds with imgB intact (never swapped with imgA).
      h.model.next(callTools([{ id: "pair-1", name: "two_images", args: {} }]), say("turn 2"))
      h.hub.input(session, "turn 2", "steer", h.sender)
      await h.turnsEnded(session, 2)
      expect(h.events(session).filter(({ event }) => event.type === "RUN_FINISHED")).toHaveLength(2)

      // Turn 3: attach a 100 KiB current image (compresses to 60 KiB); combined with Turn 2's historical tool image (60 KiB) = 120 KiB > 90 KiB.
      // Pass 1 tightens or Pass 2 omits Turn 2's historical tool image with a text/plain image-omitted ref (never corrupting contents[imgBDigest]).
      failImgA = false
      const currImg = upload(h, "curr", "curr.png", "image/png", new Uint8Array(100 * 1024).fill(0xee))
      h.model.next(say("turn 3 succeeded"))
      h.hub.input(session, "turn 3", "steer", h.sender, { attachments: [currImg] })
      await h.turnsEnded(session, 3)
      expect(h.events(session).filter(({ event }) => event.type === "RUN_FINISHED")).toHaveLength(3)
      const turn3Payload = JSON.stringify(h.model.last().messages)
      expect(turn3Payload).toContain("omitted to stay within the request media byte budget")
      // Verify imgB's original digest in contents was never overwritten with text/plain placeholder bytes.
      const imgBRow = h.db.query<{ format: string; data: Uint8Array }, [string]>(
        "SELECT format, data FROM contents WHERE sha256 = ?",
      ).get(imgBDigest)
      if (imgBRow !== null) {
        expect(imgBRow.format).toBe("image/png")
        expect(new TextDecoder().decode(imgBRow.data.subarray(0, 7))).not.toBe("[Image ")
      }

      // Turn 4: attach three 100 KiB images in the current turn alone (cannot compress below 40 KiB each -> 120 KiB > 90 KiB): fails closed.
      const c1 = upload(h, "c1", "c1.png", "image/png", new Uint8Array(100 * 1024).fill(0x31))
      const c2 = upload(h, "c2", "c2.png", "image/png", new Uint8Array(100 * 1024).fill(0x32))
      const c3 = upload(h, "c3", "c3.png", "image/png", new Uint8Array(100 * 1024).fill(0x33))
      h.model.next(say("must not run"))
      h.hub.input(session, "too large alone", "steer", h.sender, { attachments: [c1, c2, c3] })
      await h.turnsEnded(session, 4)
      const errorEvent = h.events(session).find(({ event }) => event.type === "RUN_ERROR")?.event as { message: string } | undefined
      expect(errorEvent?.message).toContain("request media limit")
    } finally {
      await h.cleanup()
    }
  })

  test("request media budget tightening re-compresses, caches, and exposes retained metadata for PDF page images", async () => {
    let optimizeCalls = 0
    const conversion: ConversionPort = {
      async convert(job) {
        await job.load()
        return {
          total: 2,
          firstPage: 1,
          lastPage: 2,
          pages: [
            { page: 1, total: 2, bytes: new Uint8Array(70 * 1024).fill(0x41), mediaType: "image/png", width: 1200, height: 900 },
            { page: 2, total: 2, bytes: new Uint8Array(70 * 1024).fill(0x42), mediaType: "image/png", width: 1200, height: 900 },
          ],
        }
      },
      async optimizeImage(job) {
        optimizeCalls += 1
        const bytes = await job.load()
        const target = Math.min(bytes.byteLength, job.policy.maxBytes)
        return {
          bytes: new Uint8Array(target).fill(0x77 + optimizeCalls),
          mediaType: "image/webp",
          width: 600,
          height: 450,
          originalWidth: 1200,
          originalHeight: 900,
          quality: 68,
          transformed: true,
        }
      },
    }
    const h = new AgentHarness({
      models: [configuredModel("test/vision", { imageInput: true })],
      conversion,
      maxRequestMediaBytes: 100 * 1024,
      contentMediaOptions: {
        dpi: 144,
        maxLongEdge: 2048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewBytes: 50 * 1024,
        imagePolicy: { maxLongEdge: 1568, maxPixels: 4_194_304, maxBytes: 80 * 1024 },
      },
    })
    try {
      const session = h.create({ model: "test/vision" })
      const pdfRef = upload(h, "illustrated", "illustrated.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%%EOF\n"))
      h.model.next(say("read tightened pdf pages"))
      h.hub.input(session, "inspect pages", "steer", h.sender, { attachments: [pdfRef] })
      await h.turnsEnded(session, 1)
      expect(h.events(session).filter(({ event }) => event.type === "RUN_FINISHED")).toHaveLength(1)
      expect(optimizeCalls).toBe(2)
      const payload = JSON.stringify(h.model.last().messages)
      expect(payload).toContain("image/webp")

      const tightenedRows = h.db.query<{
        representation_id: string
        content_sha256: string
        media_type: string
        transformation: string
        metadata: string
      }, [string]>(
        `SELECT representation_id, content_sha256, media_type, transformation, metadata
          FROM attachment_representations
          WHERE attachment_id = ? AND transformation = 'pdf-page-image-bounded'
          ORDER BY representation_id`,
      ).all(pdfRef.attachmentId)
      expect(tightenedRows).toHaveLength(2)
      const firstTightened = tightenedRows[0]!
      const firstMeta = JSON.parse(firstTightened.metadata) as Record<string, unknown>
      expect(firstMeta.renderer).toBe("bun-image")
      expect(firstMeta.rendererVersion).toBeUndefined()

      const inputId = (h.events(session).find(({ event }) => event.type === "INPUT_RECEIVED")!.event as { inputId: string }).inputId
      const retained = h.hub.store.conversation.retainedContent(session, firstTightened.content_sha256, inputId)!
      expect(retained.representations[0]).toMatchObject({
        representationId: firstTightened.representation_id,
        kind: "pdf-page",
        mediaType: "image/webp",
        filename: "illustrated.pdf",
        page: firstMeta.page,
        transformation: "pdf-page-image-bounded",
        metadata: { renderer: "bun-image" },
      })
      expect((retained.representations[0]!.metadata as Record<string, unknown>).rendererVersion).toBeUndefined()

      // Second turn with the same PDF in history reuses cached tightened PDF page rows without calling optimizeImage again.
      h.model.next(say("still tightened"))
      h.hub.input(session, "follow up", "steer", h.sender)
      await h.turnsEnded(session, 2)
      expect(optimizeCalls).toBe(2)
    } finally {
      await h.cleanup()
    }
  })

  test("PDF page tightening falls back on non-abort optimizeImage failure and propagates cancellation", async () => {
    let failMode: "error" | "abort" = "error"
    const controller = new AbortController()
    const conversion: ConversionPort = {
      async convert(job) {
        await job.load()
        return {
          total: 1,
          firstPage: 1,
          lastPage: 1,
          pages: [
            { page: 1, total: 1, bytes: new Uint8Array(70 * 1024).fill(0x55), mediaType: "image/png", width: 1200, height: 900 },
          ],
        }
      },
      async optimizeImage(job) {
        if (failMode === "abort") {
          controller.abort(new DOMException("aborted", "AbortError"))
          throw job.signal.reason
        }
        throw new Error("cannot compress below policy")
      },
    }
    const h = new AgentHarness({
      models: [configuredModel("test/vision", { imageInput: true })],
      conversion,
    })
    try {
      const session = h.create({ model: "test/vision" })
      const pdfRef = upload(h, "fallback", "fallback.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%%EOF\n"))
      h.model.next(say("initial"))
      h.hub.input(session, "inspect", "steer", h.sender, { attachments: [pdfRef] })
      await h.turnsEnded(session, 1)
      const userItem = h.hub.store.conversation.items(session, 1).find(
        (item): item is Extract<Item, { kind: "user" }> => item.kind === "user",
      )!
      const media = new AttachmentMedia(h.db, conversion, {
        dpi: 144,
        maxLongEdge: 2048,
        maxPixelsPerPage: 4_194_304,
        pagesPerWindow: 8,
        previewLines: 20,
        previewBytes: 50 * 1024,
        imagePolicy: { maxLongEdge: 1568, maxPixels: 4_194_304, maxBytes: 80 * 1024 },
        now: () => Date.now(),
      })

      // Narrower policy triggers tightening; non-abort error falls back to the cached page image.
      const narrow = { maxLongEdge: 800, maxPixels: 640_000, maxBytes: 40 * 1024 }
      const fallback = await media.project(userItem, { text: true, image: true, pdf: false }, true, new AbortController().signal, narrow)
      expect(fallback.parts[0]).toMatchObject({ type: "image", mimeType: "image/png" })
      expect(fallback.contributions[0]?.transformation).toBe("pdf-page-image")

      // Abort during tightening must re-throw instead of falling back.
      failMode = "abort"
      await expect(media.project(userItem, { text: true, image: true, pdf: false }, true, controller.signal, narrow)).rejects.toThrow("aborted")
    } finally {
      await h.cleanup()
    }
  })

  test("file_read forwards configured imagePolicy to PDF page rendering for paths and retained attachments", async () => {
    const converter = new FakeConverter(2)
    const customPolicy = { maxLongEdge: 1024, maxPixels: 1_000_000, maxBytes: 256 * 1024 }
    const read = fileReadTool({
      conversion: converter,
      pdfGeometry: { dpi: 144, maxLongEdge: 2048, maxPixelsPerPage: 4_194_304 },
      pdfPagesPerWindow: 2,
      imagePolicy: customPolicy,
    })
    const h = new AgentHarness({
      models: [configuredModel("test/vision", { imageInput: true })],
      conversion: converter,
      tools: [read],
    })
    try {
      const session = h.create({ model: "test/vision" })
      const pdfBytes = Buffer.from("%PDF-1.4\n%%EOF\n")
      const pdfPath = join(h.sessionDir(session), "sample.pdf")
      await Bun.write(pdfPath, pdfBytes)
      const pdfRef = upload(h, "attached", "attached.pdf", "application/pdf", pdfBytes)
      h.model.next(
        callTools([
          { name: "file_read", args: { path: "sample.pdf", pageOffset: 1, pageLimit: 1 } },
          { name: "file_read", args: { attachmentId: pdfRef.attachmentId, pageOffset: 1, pageLimit: 1 } },
        ]),
        say("done"),
      )
      h.hub.input(session, "read both pdfs", "steer", h.sender, { attachments: [pdfRef] })
      await h.turnsEnded(session, 1)
      const fileReadCalls = converter.calls.filter((call) => call.mode === "images" && call.window.limit === 1)
      expect(fileReadCalls).toHaveLength(2)
      expect(fileReadCalls[0]!.imagePolicy).toEqual(customPolicy)
      expect(fileReadCalls[1]!.imagePolicy).toEqual(customPolicy)
    } finally {
      await h.cleanup()
    }
  })
})
