import { createHash } from "node:crypto"
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { systemToolClock, type ToolRun } from "../src/agent/tools.ts"
import { DEFAULT_UPLOAD_LIMITS } from "../src/content/attachments.ts"
import { resolveInputs } from "../src/inputs/resolve.ts"
import { RESERVED_NAMESPACES } from "../src/inputs/shapes.ts"
import type { PermissionCheck } from "../src/permissions/rules.ts"
import { allBuiltinToolNames, builtinTools } from "../src/tools/builtin.ts"
import {
  ImageGenError,
  MAX_IMAGE_BYTES,
  detectImageMime,
  formatOutputHint,
  imageGenClient,
  imageGenTool,
  readReferenceImage,
  resolveImageGenConfig,
  saveGeneratedImage,
} from "../src/tools/image-gen/index.ts"
import { ShellProcesses } from "../src/tools/shell/index.ts"

// Minimal valid 1x1 PNG magic-byte header + payload
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64")
const PNG_SHA = createHash("sha256").update(PNG_BYTES).digest("hex")

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00])

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ashe-image-gen-test-"))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

const makeRun = (overrides: Partial<ToolRun> & { checks?: Array<PermissionCheck> } = {}): ToolRun => {
  const checks = overrides.checks ?? []
  return {
    sessionId: "sess-1",
    runId: "run-1",
    toolCallId: "call-1",
    cwd: tempDir,
    imageInput: true,
    signal: new AbortController().signal,
    deadline: Number.POSITIVE_INFINITY,
    clock: systemToolClock,
    authorize: async (check) => {
      checks.push(check)
    },
    started: () => {},
    onCancel: () => {},
    note: () => undefined,
    programCall: () => {},
    offered: () => true,
    ...overrides,
  }
}

describe("image_gen model config resolution & validation", () => {
  test("accepts arbitrary model IDs verbatim without stripping provider prefixes", () => {
    expect(resolveImageGenConfig({ model: "xai/grok-imagine-image" })).toEqual({
      defaultModel: "xai/grok-imagine-image",
      models: { "xai/grok-imagine-image": {} },
      modelIds: ["xai/grok-imagine-image"],
    })
    expect(
      resolveImageGenConfig({
        models: {
          "xai/grok-imagine-image": { description: "Fast xAI model" },
          "flux-pro": {},
        },
      }),
    ).toEqual({
      defaultModel: "xai/grok-imagine-image",
      models: {
        "xai/grok-imagine-image": { description: "Fast xAI model" },
        "flux-pro": {},
      },
      modelIds: ["xai/grok-imagine-image", "flux-pro"],
    })
  })

  test("rejects missing model or default not in imageGenModels", () => {
    expect(() => resolveImageGenConfig({})).toThrow(ImageGenError)
    expect(() =>
      resolveImageGenConfig({
        model: "missing-model",
        models: { "model-a": {}, "model-b": {} },
      }),
    ).toThrow(ImageGenError)
  })

  test("validates imageGenModel and imageGenModels in resolveInputs when imageGenApiKeyFile is set", () => {
    const makeSources = (env: Record<string, string>) => ({
      env,
      dirs: {
        home: tempDir,
        configHome: join(tempDir, "config"),
        stateHome: join(tempDir, "state"),
        cacheHome: join(tempDir, "cache"),
      },
      readFile: (path: string) =>
        path === "/secret/image-gen.key"
          ? ({ kind: "ok" as const, text: "sk-test", mode: 0o600 })
          : ({ kind: "absent" as const }),
    })

    const missingModel = resolveInputs("serve", makeSources({
      ASHE_AGENT_IMAGE_GEN_API_KEY_FILE: "/secret/image-gen.key",
    }))
    expect(missingModel.ok).toBe(false)
    if (!missingModel.ok) {
      expect(missingModel.issues.some((i) => i.input === "ASHE_AGENT_IMAGE_GEN_MODEL")).toBe(true)
    }

    const badDefault = resolveInputs("serve", makeSources({
      ASHE_AGENT_IMAGE_GEN_API_KEY_FILE: "/secret/image-gen.key",
      ASHE_AGENT_IMAGE_GEN_MODEL: "nope",
      ASHE_AGENT_IMAGE_GEN_MODELS: JSON.stringify({ "xai/grok-imagine-image": {} }),
    }))
    expect(badDefault.ok).toBe(false)
    if (!badDefault.ok) {
      expect(badDefault.issues.some((i) => i.problem.includes("must be a key in imageGenModels"))).toBe(true)
    }

    const validCustom = resolveInputs("serve", makeSources({
      ASHE_AGENT_IMAGE_GEN_API_KEY_FILE: "/secret/image-gen.key",
      ASHE_AGENT_IMAGE_GEN_MODEL: "xai/grok-imagine-image",
    }))
    if (!validCustom.ok) {
      expect(validCustom.issues.some((i) => i.input === "ASHE_AGENT_IMAGE_GEN_MODEL")).toBe(false)
      expect(validCustom.issues.some((i) => i.input === "ASHE_AGENT_IMAGE_GEN_MODELS")).toBe(false)
    }
  })
})

describe("image_gen artifact guards", () => {
  test("MAX_IMAGE_BYTES matches default attachment maxImageBytes", () => {
    expect(MAX_IMAGE_BYTES).toBe(DEFAULT_UPLOAD_LIMITS.maxImageBytes)
  })

  test("detects png, jpeg, webp magic bytes and rejects gif", () => {
    expect(detectImageMime(PNG_BYTES)).toBe("image/png")
    expect(detectImageMime(JPEG_BYTES)).toBe("image/jpeg")
    expect(detectImageMime(WEBP_BYTES)).toBe("image/webp")
    expect(detectImageMime(GIF_BYTES)).toBeNull()
    expect(detectImageMime(new Uint8Array([1, 2, 3]))).toBeNull()
  })

  test("refuses overwrite, symlink, and hardlink targets", async () => {
    const first = await saveGeneratedImage({
      bytes: PNG_BYTES,
      saveRoot: tempDir,
      cwd: tempDir,
      sessionId: "s1",
      callId: "c1",
    })
    expect(first.contentId).toBe(PNG_SHA)
    expect(readFileSync(first.path)).toEqual(Buffer.from(PNG_BYTES))

    // Overwrite refused
    await expect(
      saveGeneratedImage({
        bytes: PNG_BYTES,
        saveRoot: tempDir,
        cwd: tempDir,
        sessionId: "s1",
        callId: "c1",
      }),
    ).rejects.toThrow(/overwrite/)

    // Symlink refused
    const dir = join(tempDir, "generated_images", "s1")
    const other = join(tempDir, "other.png")
    writeFileSync(other, PNG_BYTES)
    symlinkSync(other, join(dir, "sym.png"))
    await expect(
      saveGeneratedImage({
        bytes: PNG_BYTES,
        saveRoot: tempDir,
        cwd: tempDir,
        sessionId: "s1",
        callId: "sym",
      }),
    ).rejects.toThrow(/symlink/)

    // Hardlink refused
    linkSync(other, join(dir, "hard.png"))
    await expect(
      saveGeneratedImage({
        bytes: PNG_BYTES,
        saveRoot: tempDir,
        cwd: tempDir,
        sessionId: "s1",
        callId: "hard",
      }),
    ).rejects.toThrow(/hardlink/)
  })

  test("readReferenceImage rejects hardlinked and symlinked files", async () => {
    const orig = join(tempDir, "orig.png")
    const hard = join(tempDir, "ref-hard.png")
    const sym = join(tempDir, "ref-sym.png")
    writeFileSync(orig, PNG_BYTES)
    linkSync(orig, hard)
    symlinkSync(orig, sym)

    await expect(readReferenceImage(hard, tempDir)).rejects.toThrow(/hardlink/)
    await expect(readReferenceImage(sym, tempDir)).rejects.toThrow(/ELOOP|symlink/i)
  })

  test("saveGeneratedImage refuses symlinked generated_images parent directory", async () => {
    const realTarget = join(tempDir, "real-out")
    const saveRoot = join(tempDir, "save-root")
    const { mkdirSync } = await import("node:fs")
    mkdirSync(realTarget, { recursive: true })
    mkdirSync(saveRoot, { recursive: true })
    symlinkSync(realTarget, join(saveRoot, "generated_images"))

    await expect(
      saveGeneratedImage({
        bytes: PNG_BYTES,
        saveRoot,
        cwd: tempDir,
        sessionId: "s1",
        callId: "c1",
      }),
    ).rejects.toThrow(/symlink/)
  })
})

describe("image_gen tool", () => {
  test("generates image via /images/generations and returns inline image + output_hint", async () => {
    let capturedUrl = ""
    let capturedAuth = ""
    let capturedBody: Record<string, unknown> = {}
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url)
      capturedAuth = new Headers(init?.headers).get("Authorization") ?? ""
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(
        JSON.stringify({ data: [{ b64_json: PNG_B64, revised_prompt: "a crisp lantern" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }) as typeof fetch

    const checks: Array<PermissionCheck> = []
    const tool = imageGenTool(
      imageGenClient({ baseUrl: "http://127.0.0.1:8317/v1", apiKey: "secret-key", model: "gpt-image-2.6-flare" }, fetchFn),
      { saveRoot: tempDir },
    )
    const result = await tool.run(
      { prompt: "a red lantern", transparent_background: true, size: "1024x1024" },
      makeRun({ checks }),
    )

    expect(capturedUrl).toBe("http://127.0.0.1:8317/v1/images/generations")
    expect(capturedAuth).toBe("Bearer secret-key")
    expect(capturedBody).toEqual({
      model: "gpt-image-2.6-flare",
      prompt: "a red lantern",
      size: "1024x1024",
      quality: "auto",
      background: "transparent",
    })
    expect(checks).toHaveLength(1)
    expect(checks[0]!.permission).toBe("image_gen")
    expect(result.outcome).toBe("success")
    expect(Array.isArray(result.content)).toBe(true)
    if (Array.isArray(result.content)) {
      const [textPart, imagePart] = result.content
      expect(textPart?.type).toBe("text")
      expect(imagePart?.type).toBe("image")
      const expectedPath = join(tempDir, "generated_images", "sess-1", "call-1.png")
      if (textPart?.type === "text") {
        expect(textPart.text).toContain(expectedPath)
        expect(textPart.text).toContain(`![generated image](${expectedPath})`)
        expect(textPart.text).toContain(`sha256:${PNG_SHA}`)
        expect(textPart.text).toContain("Revised prompt: a crisp lantern")
      }
      if (imagePart?.type === "image") {
        expect(imagePart.mimeType).toBe("image/png")
        expect(imagePart.data).toBe(PNG_B64)
        expect(imagePart.path).toBe(expectedPath)
      }
    }
  })

  test("edits image via /images/edits with referenced_image_paths and authorizes read permission", async () => {
    const refPath = join(tempDir, "ref.png")
    writeFileSync(refPath, PNG_BYTES)

    let capturedUrl = ""
    let capturedBody: Record<string, unknown> = {}
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url)
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    const checks: Array<PermissionCheck> = []
    const tool = imageGenTool(
      imageGenClient({ baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "xai/grok-imagine-image" }, fetchFn),
    )
    const result = await tool.run(
      { prompt: "make it blue", referenced_image_paths: ["ref.png"] },
      makeRun({ checks }),
    )

    expect(result.outcome).toBe("success")
    expect(capturedUrl).toBe("http://127.0.0.1:8317/v1/images/edits")
    expect(capturedBody.images).toEqual([{ image_url: `data:image/png;base64,${PNG_B64}` }])
    expect(checks.map((c) => c.permission)).toEqual(["image_gen", "read"])
    expect(checks[1]!.subjects).toEqual([refPath])
  })

  test("uses recentImages for num_last_images_to_include and fails when none exist", async () => {
    let capturedBody: Record<string, unknown> = {}
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    const tool = imageGenTool(
      imageGenClient({ baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "xai/grok-imagine-image" }, fetchFn),
    )
    const ok = await tool.run(
      { prompt: "remix", num_last_images_to_include: 1 },
      makeRun({
        toolCallId: "call-recent",
        recentImages: (n) => (n >= 1 ? [{ mimeType: "image/png", data: PNG_B64 }] : []),
      }),
    )
    expect(ok.outcome).toBe("success")
    expect(capturedBody.images).toEqual([{ image_url: `data:image/png;base64,${PNG_B64}` }])

    const empty = await tool.run(
      { prompt: "remix", num_last_images_to_include: 1 },
      makeRun({ toolCallId: "call-empty", recentImages: () => [] }),
    )
    expect(empty.outcome).toBe("failed")
    expect(String(empty.content)).toContain("No recent inline images")
  })

  test("rejects mutually exclusive arguments and unknown properties", async () => {
    const tool = imageGenTool(imageGenClient({ baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "xai/grok-imagine-image" }))
    const mutual = await tool.run(
      { prompt: "x", referenced_image_paths: ["a.png"], num_last_images_to_include: 1 },
      makeRun(),
    )
    expect(mutual.outcome).toBe("failed")
    expect(String(mutual.content)).toContain("mutually exclusive")

    const extra = await tool.run({ prompt: "x", unknown_field: true }, makeRun())
    expect(extra.outcome).toBe("failed")
  })

  test("falls back to text-only output_hint when imageInput is false", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch

    const tool = imageGenTool(imageGenClient({ baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "xai/grok-imagine-image" }, fetchFn))
    const result = await tool.run({ prompt: "a square" }, makeRun({ imageInput: false, toolCallId: "call-text" }))
    expect(result.outcome).toBe("success")
    expect(typeof result.content).toBe("string")
    expect(String(result.content)).toContain("![generated image](")
    expect(String(result.content)).toContain("does not accept inline image input")
  })

  test("single-model config omits model parameter and keeps description model-agnostic", () => {
    const tool = imageGenTool(
      imageGenClient({ baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "xai/grok-imagine-image" }),
      {
        defaultModel: "xai/grok-imagine-image",
        models: { "xai/grok-imagine-image": { description: "Single model" } },
      },
    )
    const params = tool.spec.parameters as { properties?: Record<string, unknown> }
    expect(params.properties?.model).toBeUndefined()
    expect(tool.spec.description.toLowerCase()).not.toContain("gpt-image-2.6")
    expect(tool.spec.description).not.toContain("Available models:")
  })

  test("multi-model config exposes model enum, updates description, uses default and forwards valid override", async () => {
    const sentModels: Array<unknown> = []
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      sentModels.push(body.model)
      return new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    const models = {
      "xai/grok-imagine-image": { description: "Default xAI model" },
      "vendor/alt-image": { description: "Alternate model" },
    }
    const tool = imageGenTool(
      imageGenClient({ baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "xai/grok-imagine-image", models }, fetchFn),
      { saveRoot: tempDir, defaultModel: "xai/grok-imagine-image", models },
    )

    const params = tool.spec.parameters as { properties?: { model?: { enum?: Array<string> } } }
    expect(params.properties?.model?.enum).toEqual(["xai/grok-imagine-image", "vendor/alt-image"])
    expect(tool.spec.description).toContain("Available models:")
    expect(tool.spec.description).toContain("`xai/grok-imagine-image` (default): Default xAI model")
    expect(tool.spec.description).toContain("`vendor/alt-image`: Alternate model")
    expect(tool.spec.description.toLowerCase()).not.toContain("gpt-image-2.6")

    const omitted = await tool.run({ prompt: "default run" }, makeRun({ toolCallId: "call-default" }))
    expect(omitted.outcome).toBe("success")
    const override = await tool.run(
      { prompt: "override run", model: "vendor/alt-image" },
      makeRun({ toolCallId: "call-override" }),
    )
    expect(override.outcome).toBe("success")
    expect(sentModels).toEqual(["xai/grok-imagine-image", "vendor/alt-image"])

    const invalid = await tool.run(
      { prompt: "bad run", model: "not-configured" },
      makeRun({ toolCallId: "call-bad" }),
    )
    expect(invalid.outcome).toBe("failed")
  })

  test("formatOutputHint wraps paths containing whitespace or parentheses in angle brackets", () => {
    const plain = formatOutputHint({
      path: "/tmp/out/call-1.png",
      mimeType: "image/png",
      bytesLength: 100,
      contentId: "abc",
      model: "xai/grok-imagine-image",
      imageInput: true,
    })
    expect(plain).toContain("![generated image](/tmp/out/call-1.png)")

    const spaced = formatOutputHint({
      path: "/tmp/my dir (1)/call-1.png",
      mimeType: "image/png",
      bytesLength: 100,
      contentId: "abc",
      model: "xai/grok-imagine-image",
      imageInput: true,
    })
    expect(spaced).toContain("![generated image](</tmp/my dir (1)/call-1.png>)")
    expect(plain).toContain("To show this image to the user after inspecting it, embed it in your reply with:")
    expect(plain).not.toContain("in Chat")
  })

  test("registers image_gen in RESERVED_NAMESPACES, allBuiltinToolNames, and gates builtinTools on key", () => {
    expect(RESERVED_NAMESPACES).toContain("image_gen")
    expect(allBuiltinToolNames().has("image_gen")).toBe(true)

    const processes = new ShellProcesses({ shell: "/bin/sh", envFile: null, env: {}, maxProcesses: 1 })
    try {
      const base = { shellYieldMs: 1_000, shellMaxOutputTokens: 1_000, exaBaseUrl: "http://127.0.0.1:9/", exaApiKey: null, skillRoots: [] }
      const without = builtinTools(base, processes).map((t) => t.spec.name)
      expect(without).not.toContain("image_gen")

      const withKey = builtinTools(
        { ...base, imageGenApiKey: Redacted.make("k"), imageGenModel: "xai/grok-imagine-image" },
        processes,
      ).map((t) => t.spec.name)
      expect(withKey).toContain("image_gen")
    } finally {
      processes.stopAll()
    }
  })
})
