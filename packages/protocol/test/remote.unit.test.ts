import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import {
  REMOTE_HTTP_MAX_CHUNK_BYTES,
  REMOTE_MIN_MAX_FRAME_BYTES,
  REMOTE_PROTOCOL_VERSION,
  computeRemoteHttpChunkBytes,
  decodeRemoteFrame,
  decodeRemotePairRequest,
  decodeRemotePairResponse,
} from "../src/index.ts"

describe("remote wire schemas", () => {
  test("accepts every valid remote frame and rejects excess properties", () => {
    const frames = [
      {
        type: "remote.hello",
        remoteVersion: REMOTE_PROTOCOL_VERSION,
        protocolVersion: 3,
        supportedVersions: [3],
        harnessId: "h-1",
        serverRevision: "abc1234",
        capabilities: {
          clientPrimitives: true,
          agentDbs: true,
          sharedMemory: true,
          stagePath: true,
          fsComplete: true,
        },
      },
      {
        type: "remote.welcome",
        harnessRecordId: "hr-1",
        heartbeatIntervalMs: 30_000,
        maxFrameBytes: 2_097_152,
      },
      { type: "remote.rejected", code: "revoked", message: "connector revoked" },
      { type: "remote.ping", id: "p-1", sentAt: 1_700_000_000_000 },
      { type: "remote.pong", id: "p-1", sentAt: 1_700_000_000_005 },
      { type: "remote.rpc", payload: { jsonrpc: "2.0", id: 1, method: "session.list" } },
      { type: "remote.http.request", requestId: "r-1", method: "GET", path: "/v1/auth/identity" },
      { type: "remote.http.response", requestId: "r-1", status: 200, headers: { "content-type": "application/json" } },
      { type: "remote.http.chunk", requestId: "r-1", seq: 0, dataBase64: "", eof: true },
      { type: "remote.http.cancel", requestId: "r-1", reason: "client disconnected" },
    ] as const

    for (const frame of frames) {
      expect(Result.isSuccess(decodeRemoteFrame(frame))).toBe(true)
      expect(Result.isFailure(decodeRemoteFrame({ ...frame, extra: true }))).toBe(true)
    }

    // Legacy stream multiplexing frames are rejected.
    expect(
      Result.isFailure(
        decodeRemoteFrame({ type: "relay.stream.open", streamId: "s-1", principalLabel: "user@example.com" }),
      ),
    ).toBe(true)
  })

  test("rejects query or fragment in remote.http.request path and non-GET methods", () => {
    expect(
      Result.isFailure(
        decodeRemoteFrame({ type: "remote.http.request", requestId: "r-1", method: "GET", path: "/v1/auth/identity?x=1" }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRemoteFrame({ type: "remote.http.request", requestId: "r-1", method: "GET", path: "/v1/auth/identity#frag" }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRemoteFrame({ type: "remote.http.request", requestId: "r-1", method: "POST", path: "/v1/auth/identity" }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRemoteFrame({ type: "remote.http.request", requestId: "r-1", method: "GET", path: "v1/auth/identity" }),
      ),
    ).toBe(true)
  })

  test("validates pairing request/response schemas and rejects unknown fields or non-WS remoteUrl", () => {
    expect(
      Result.isSuccess(
        decodeRemotePairRequest({ pairToken: "pt-123", harnessId: "h-1", serverRevision: "rev-1" }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRemotePairRequest({ pairToken: "pt-123", harnessId: "h-1", serverRevision: "rev-1", extra: 1 }),
      ),
    ).toBe(true)
    expect(
      Result.isSuccess(
        decodeRemotePairResponse({
          connectorToken: "ct-123",
          harnessRecordId: "hr-1",
          remoteUrl: "wss://runanagent.com/v1/remote/connect",
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRemotePairResponse({
          connectorToken: "ct-123",
          harnessRecordId: "hr-1",
          remoteUrl: "https://runanagent.com/v1/remote/connect",
        }),
      ),
    ).toBe(true)
  })

  test("derives virtual HTTP chunk bytes from negotiated maxFrameBytes and enforces the 64 KiB floor", () => {
    expect(computeRemoteHttpChunkBytes(2_097_152)).toBe(REMOTE_HTTP_MAX_CHUNK_BYTES)
    expect(computeRemoteHttpChunkBytes(REMOTE_MIN_MAX_FRAME_BYTES)).toBe(Math.floor(((65_536 - 4_096) * 3) / 4))
    expect(computeRemoteHttpChunkBytes(131_072)).toBe(Math.floor(((131_072 - 4_096) * 3) / 4))
    expect(() => computeRemoteHttpChunkBytes(REMOTE_MIN_MAX_FRAME_BYTES - 1)).toThrow(RangeError)
    expect(() => computeRemoteHttpChunkBytes(0)).toThrow(RangeError)
  })
})
