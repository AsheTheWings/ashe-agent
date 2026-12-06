import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import {
  ARTIFACT_BUNDLE_PATH,
  ARTIFACT_INTERACT_ACTION,
  ArtifactInteractActionArgs,
  ArtifactInteractActionResult,
  SessionEventBody,
  SessionWindowState,
  builtinActions,
  methods,
} from "@ashe-agent/protocol"
import { CURATED_ARTIFACT_MODULES, WORKER_STDOUT_ENVELOPE_BYTES } from "../src/artifacts/compiler.ts"

describe("artifact protocol schemas and compiler constants", () => {
  test("declares bundle path, curated runtime modules, and closed artifact.interact action", () => {
    expect(ARTIFACT_BUNDLE_PATH).toBe("/v1/artifacts")
    expect(CURATED_ARTIFACT_MODULES).toEqual([
      "react",
      "react/jsx-runtime",
      "react-dom/client",
      "lucide-react",
      "@ashe-agent/artifact-sdk",
    ])
    expect(WORKER_STDOUT_ENVELOPE_BYTES).toBeGreaterThanOrEqual(65_536)
    expect(builtinActions[ARTIFACT_INTERACT_ACTION]).toBeDefined()

    const decodeArgs = Schema.decodeUnknownSync(ArtifactInteractActionArgs)
    expect(decodeArgs({ artifactId: "art_1", command: "refresh", args: { city: "Paris" } })).toEqual({
      artifactId: "art_1",
      command: "refresh",
      args: { city: "Paris" },
    })

    const decodeResult = Schema.decodeUnknownSync(ArtifactInteractActionResult)
    expect(decodeResult({ ok: true, value: { tempC: 21 } })).toEqual({ ok: true, value: { tempC: 21 } })
    expect(
      decodeResult({ ok: false, code: "not_mounted", message: "artifact is not mounted" }),
    ).toEqual({ ok: false, code: "not_mounted", message: "artifact is not mounted" })
    expect(() =>
      decodeResult({ ok: false, code: "bogus_code", message: "bad" }),
    ).toThrow()
  })

  test("declares all artifact and session window RPC methods and events", () => {
    for (const name of [
      "artifact.list",
      "artifact.get",
      "artifact.state.set",
      "artifact.event.emit",
      "artifact.link",
      "artifact.unlink",
      "artifact.delete",
      "session.window.get",
      "session.window.set",
    ] as const) {
      expect(methods[name]).toBeDefined()
    }

    const decodeWindow = Schema.decodeUnknownSync(SessionWindowState)
    expect(
      decodeWindow({
        sessionId: "sess_1",
        isOpen: true,
        activeTarget: {
          kind: "document",
          contentId: "sha_1",
          referenceId: "ref_1",
          title: "spec.pdf",
          mediaType: "application/pdf",
        },
        revision: 2,
        updatedAt: 1_700_000_000_000,
      }),
    ).toMatchObject({ isOpen: true, revision: 2 })

    const decodeEvent = Schema.decodeUnknownSync(SessionEventBody)
    expect(
      decodeEvent({
        type: "SESSION_WINDOW_UPDATED",
        isOpen: true,
        activeTarget: { kind: "app", artifactId: "art_1" },
        revision: 3,
        updatedAt: 1_700_000_000_001,
      }),
    ).toMatchObject({ type: "SESSION_WINDOW_UPDATED", revision: 3 })
  })
})
