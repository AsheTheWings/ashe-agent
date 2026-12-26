import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import {
  CheckpointWindowSnapshot,
  Measurement,
  ModelCallDiscarded,
  OwnerIdentity,
  PROTOCOL_VERSION,
  PROTOCOL_VERSIONS,
  SelectionPatch,
  Sender,
  SessionProviderUsage,
  SessionSummary,
  ToolItem,
  UploadStatus,
  methods,
  renderProtocolJsonSchema,
} from "../src/index.ts"

const decodes = <S extends Schema.Top>(schema: S, value: unknown) =>
  Schema.decodeUnknownExit(schema as unknown as Schema.Codec<unknown, unknown>)(value, {
    onExcessProperty: "error",
  })._tag === "Success"

describe("selection contracts", () => {
  test("omission inherits while null clears the selected value", () => {
    expect(decodes(SelectionPatch, {})).toBe(true)
    expect(
      decodes(SelectionPatch, {
        title: "writer",
        model: { id: null, temperature: null, reasoningEffort: null },
        maxCheckpointWindowSize: null,
      }),
    ).toBe(true)
    expect(decodes(SelectionPatch, { model: { id: "p/m", temperature: 0.2, reasoningEffort: "high" }, maxCheckpointWindowSize: 200_000 })).toBe(true)
    expect(decodes(SelectionPatch, { model: {} })).toBe(true)
  })

  test("the selection patch rejects unknown fields and misplaced model settings", () => {
    expect(decodes(SelectionPatch, { temperature: 0.2 })).toBe(false)
    expect(decodes(SelectionPatch, { model: { maxCheckpointWindowSize: 200_000 } })).toBe(false)
    expect(decodes(SelectionPatch, { agentTitle: "writer" })).toBe(false)
    expect(decodes(SelectionPatch, { modelSettings: { modelId: "p/m" } })).toBe(false)
  })

  test("generated protocol schemas close request and params objects", () => {
    const schema = JSON.parse(renderProtocolJsonSchema()) as {
      readonly $defs: Record<string, {
        readonly additionalProperties?: boolean
        readonly properties?: Record<string, any>
      }>
    }
    const input = schema.$defs["session.input.params"]!
    expect(input.additionalProperties).toBe(false)
    expect(input.properties?.selection.additionalProperties).toBe(false)
    expect(input.properties?.selection.properties.model.additionalProperties).toBe(false)
    expect(input.properties?.selection.properties).toHaveProperty("maxCheckpointWindowSize")
    expect(input.properties?.selection.properties).not.toHaveProperty("temperature")
    expect(input.properties?.selection.properties.model.properties).toHaveProperty("id")
    expect(input.properties?.selection.properties.model.properties).toHaveProperty("temperature")
    expect(input.properties?.selection.properties.model.properties).toHaveProperty("reasoningEffort")
    expect(input.properties?.selection.properties.model.properties).not.toHaveProperty("maxCheckpointWindowSize")
    expect(schema.$defs["session.items.list.params"]?.additionalProperties).toBe(false)
    expect(schema.$defs["session.items.list.result"]?.additionalProperties).toBe(false)
    expect(schema.$defs["session.items.get.params"]?.additionalProperties).toBe(false)
    expect(schema.$defs["session.turns.list.params"]?.additionalProperties).toBe(false)
    expect(schema.$defs["diagnostics.checkpointWindows.list.params"]?.additionalProperties).toBe(false)
    expect(schema.$defs["session.semantics.params"]).toBeUndefined()
  })

  test("an unconfigured model stays null in summaries and agent identity", () => {
    const summary = {
      id: "s1",
      sessionDir: "/sessions/s1",
      title: null,
      titleSource: "auto" as const,
      agent: { sessionId: "s1", title: "untitled", model: { id: null, temperature: null, reasoningEffort: null } },
      selection: {
        title: "untitled",
        model: { id: null, temperature: null, reasoningEffort: null },
        maxCheckpointWindowSize: null,
      },
      activeSelection: null,
      titleSettings: {},
      activity: "idle",
      createdAt: 1,
      lastSeq: 2,
    }
    expect(decodes(SessionSummary, summary)).toBe(true)
    const { id: _, ...withoutModelId } = summary.agent.model
    expect(decodes(SessionSummary, { ...summary, agent: { ...summary.agent, model: withoutModelId } })).toBe(false)
  })
})

describe("owned canonical item content", () => {
  test("one tool identity owns structured arguments, lifecycle, and its structured result", () => {
    const tool = {
      id: "tool-1",
      modelCallId: "mc-1",
      providerCallId: "call_1",
      parentInvocationId: null,
      name: "shell_command",
      arguments: { id: "args-1", kind: "structured", value: { command: "printf hi" } },
      startedAt: 1,
      settledAt: 2,
      outcome: "success",
      result: {
        content: [{ id: "text-1", kind: "text", text: "hi" }],
        structured: { id: "result-1", kind: "structured", value: { exitCode: 0 } },
      },
      captures: [],
    }
    expect(decodes(ToolItem, tool)).toBe(true)
    expect(decodes(ToolItem, { ...tool, providerCallId: null })).toBe(true)
  })

  test("a successful checkpoint window snapshot retains ordered diagnostic items and offered definitions", () => {
    const snapshot = {
      id: "snapshot-1",
      modelCallId: "mc-1",
      turnId: "turn-1",
      checkpointWindowPosition: 1,
      committedAt: 3,
      tools: [
        {
          name: "file_read",
          description: "Read a file",
          parameters: { type: "object" },
        },
      ],
      items: [
        {
          kind: "system",
          sourceEntryId: "entry-sys",
          contentId: "content-sys",
          byteLength: 40,
        },
        {
          kind: "developer",
          sourceEntryIds: ["entry-dev"],
          parts: [{ kind: "entry", sourceEntryId: "entry-dev", byteLength: 80 }],
          byteLength: 80,
        },
        {
          kind: "user",
          sourceEntryId: "entry-user",
          byteLength: 12,
          attachments: [],
        },
      ],
      measurement: {
        method: "ashe-agent-estimator",
        methodVersion: 1,
        purpose: "execution",
        coverage: "complete",
        knownSubtotal: 1,
        contributions: [
          {
            contributionPosition: 0,
            basis: "ashe-agent-text-v1",
            methodVersion: 1,
            tokens: 1,
            representationIds: ["rep-1"],
          },
        ],
        unavailable: [],
      },
    }
    expect(decodes(CheckpointWindowSnapshot, snapshot)).toBe(true)
  })

  test("partial measurement identifies unavailable coverage instead of counting it as zero", () => {
    const measurement = {
      method: "ashe-agent-estimator",
      methodVersion: 1,
      purpose: "execution",
      coverage: "partial",
      knownSubtotal: 1_000,
      contributions: [
        {
          contributionPosition: 0,
          basis: "ashe-agent-text-v1",
          methodVersion: 1,
          tokens: 1_000,
          representationIds: ["text-1"],
        },
        {
          contributionPosition: 1,
          basis: "unavailable",
          methodVersion: 1,
          tokens: null,
          representationIds: ["pdf-1"],
          unavailableReason: "provider page expansion is unmeasured",
        },
      ],
      unavailable: [{ contributionPosition: 1, reason: "provider page expansion is unmeasured" }],
    }
    const [known, opaque] = measurement.contributions
    expect(decodes(Measurement, measurement)).toBe(true)
    expect(decodes(Measurement, { ...measurement, unavailable: [] })).toBe(false)
    expect(decodes(Measurement, { ...measurement, coverage: "complete" })).toBe(false)
    expect(decodes(Measurement, { ...measurement, contributions: [], knownSubtotal: 0, unavailable: [] })).toBe(false)
    expect(decodes(Measurement, { ...measurement, contributions: [known], knownSubtotal: 1_000, unavailable: [] })).toBe(false)
    expect(decodes(Measurement, { ...measurement, knownSubtotal: 2_000 })).toBe(false)
    expect(decodes(Measurement, { ...measurement, contributions: [known, { ...opaque, tokens: 0 }] })).toBe(false)
    expect(
      decodes(Measurement, {
        ...measurement,
        contributions: [known, { ...opaque, unavailableReason: undefined }],
      }),
    ).toBe(false)
    expect(
      decodes(Measurement, {
        ...measurement,
        unavailable: [{ contributionPosition: 0, reason: "provider page expansion is unmeasured" }],
      }),
    ).toBe(false)
  })

  test("a discarded model call names its request identity and reason", () => {
    expect(decodes(ModelCallDiscarded, { type: "MODEL_CALL_DISCARDED", runId: "r1", modelCallId: "mc1", reason: "cancelled" })).toBe(true)
    expect(decodes(ModelCallDiscarded, { type: "MODEL_CALL_DISCARDED", runId: "r1", reason: "cancelled" })).toBe(false)
  })
})

describe("owner contracts", () => {
  test("API credentials have an explicit null expiry", () => {
    const principal = { kind: "token", tokenId: "t1", name: "client" } as const
    expect(decodes(OwnerIdentity, { principal, credentialExpiresAt: null, harnessId: "h1" })).toBe(true)
    expect(decodes(OwnerIdentity, { principal, credentialExpiresAt: 10, harnessId: "h1" })).toBe(true)
  })

  test("protocol v3 narrows Sender to token and remote and returns handshake capabilities", () => {
    expect(PROTOCOL_VERSION).toBe(3)
    expect(PROTOCOL_VERSIONS).toEqual([3])
    expect("auth.exchange" in methods).toBe(false)
    expect("auth.refresh" in methods).toBe(false)
    expect(decodes(Sender, { kind: "token", tokenId: "t1", name: "cli" })).toBe(true)
    expect(decodes(Sender, { kind: "remote", remoteId: "r1", label: "web" })).toBe(true)
    expect(decodes(Sender, { kind: "relay", relayId: "r1", label: "web" })).toBe(false)
    expect(decodes(Sender, { kind: "login", loginId: "l1" })).toBe(false)
    expect(
      decodes(methods["auth.authenticate"].result, {
        principal: { kind: "token", tokenId: "t1", name: "cli" },
        protocolVersion: 3,
        supportedVersions: [3],
        harnessId: "h-1",
        serverRevision: "rev-1",
        capabilities: {
          clientPrimitives: true,
          agentDbs: true,
          sharedMemory: true,
          stagePath: true,
          fsComplete: true,
        },
      }),
    ).toBe(true)
    expect(
      decodes(methods["auth.authenticate"].result, {
        principal: { kind: "token", tokenId: "t1", name: "cli" },
        protocolVersion: 3,
        supportedVersions: [3],
        harnessId: "h-1",
        serverRevision: "rev-1",
        capabilities: {
          clientPrimitives: true,
          agentDbs: true,
          sharedMemory: true,
          stagePath: true,
          fsComplete: true,
          extra: true,
        },
      }),
    ).toBe(false)
  })

  test("resumable upload identity is stable across offset and finalization states", () => {
    const upload = {
      uploadId: "u1",
      draftId: "d1",
      filename: "report.pdf",
      mediaType: "application/pdf",
      offset: 1_048_576,
      size: 2_000_000,
      digest: null,
      createdAt: 1,
      expiresAt: 2,
      claimed: false,
    }
    expect(decodes(UploadStatus, upload)).toBe(true)
    expect(decodes(UploadStatus, { ...upload, offset: 2_000_000, digest: "sha256:x", claimed: true })).toBe(true)
  })
})

describe("method contracts", () => {
  test("selection changes travel with input and rewind rather than a picker mutation", () => {
    expect("session.setModel" in methods).toBe(false)
    expect(decodes(methods["session.input"].params, {
      sessionId: "s1",
      text: "continue",
      selection: { title: "writer", model: { reasoningEffort: null } },
    })).toBe(true)
    expect(decodes(methods["session.rewind"].params, {
      sessionId: "s1",
      runId: "r1",
      historyScope: "scope",
      operationId: "operation",
      selection: { model: { id: null } },
    })).toBe(true)
  })

  test("owner grants, title inspection, and uploads are owner-client methods outside the session tool namespace", () => {
    expect(methods["titles.list"]).toBeDefined()
    expect(methods["session.title.get"]).toBeDefined()
    expect(methods["session.grants.list"]).toBeDefined()
    expect(methods["session.grants.revoke"]).toBeDefined()
    expect(methods["session.grants.clear"]).toBeDefined()
    expect(methods["session.access.get"]).toBeDefined()
    expect(methods["session.permission.set"]).toBeDefined()
    expect(methods["session.permission.reset"]).toBeDefined()
    expect(methods["upload.create"]).toBeDefined()
    expect(methods["upload.append"]).toBeDefined()
    expect(methods["upload.finalize"]).toBeDefined()
  })

  test("SessionProviderUsage validates lifetime usage and rejects invalid counts", () => {
    expect(
      decodes(SessionProviderUsage, {
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        cachedTokens: null,
        cacheMeasuredInputTokens: null,
        modelCalls: 0,
        rewindCount: 0,
      }),
    ).toBe(true)
    expect(
      decodes(SessionProviderUsage, {
        inputTokens: 12_400,
        outputTokens: 3_200,
        reasoningTokens: 420,
        cachedTokens: 6_000,
        cacheMeasuredInputTokens: 10_000,
        modelCalls: 5,
        rewindCount: 2,
      }),
    ).toBe(true)
    expect(
      decodes(SessionProviderUsage, {
        inputTokens: 100,
        outputTokens: 10,
        reasoningTokens: null,
        cachedTokens: null,
      }),
    ).toBe(false)
    expect(
      decodes(SessionProviderUsage, {
        inputTokens: 100,
        outputTokens: 10,
        reasoningTokens: null,
        cachedTokens: null,
        cacheMeasuredInputTokens: null,
        modelCalls: -1,
        rewindCount: 0,
      }),
    ).toBe(false)
  })
})
