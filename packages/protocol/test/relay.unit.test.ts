import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import {
  RELAY_HTTP_MAX_CHUNK_BYTES,
  RELAY_MIN_MAX_FRAME_BYTES,
  computeRelayHttpChunkBytes,
  decodeRelayFrame,
  decodeRelayPairRequest,
  decodeRelayPairResponse,
} from "../src/index.ts"

describe("relay wire schemas", () => {
  test("accepts every valid relay frame and rejects excess properties", () => {
    const frames = [
      {
        type: "relay.hello",
        relayVersion: 1,
        protocolVersion: 2,
        supportedVersions: [2],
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
        type: "relay.welcome",
        harnessRecordId: "hr-1",
        heartbeatIntervalMs: 30_000,
        maxFrameBytes: 2_097_152,
        maxConcurrentStreams: 64,
      },
      { type: "relay.rejected", code: "revoked", message: "connector revoked" },
      { type: "relay.ping", id: "p-1", sentAt: 1_700_000_000_000 },
      { type: "relay.pong", id: "p-1", sentAt: 1_700_000_000_005 },
      { type: "relay.stream.open", streamId: "s-1", principalLabel: "user@example.com" },
      { type: "relay.stream.data", streamId: "s-1", payload: { jsonrpc: "2.0", id: 1, method: "session.list" } },
      { type: "relay.stream.close", streamId: "s-1", code: "normal", reason: "closed" },
      { type: "relay.http.request", requestId: "r-1", method: "GET", path: "/v1/auth/identity" },
      { type: "relay.http.response", requestId: "r-1", status: 200, headers: { "content-type": "application/json" } },
      { type: "relay.http.chunk", requestId: "r-1", seq: 0, dataBase64: "", eof: true },
      { type: "relay.http.cancel", requestId: "r-1", reason: "client disconnected" },
    ] as const

    for (const frame of frames) {
      expect(Result.isSuccess(decodeRelayFrame(frame))).toBe(true)
      expect(Result.isFailure(decodeRelayFrame({ ...frame, extra: true }))).toBe(true)
    }
  })

  test("rejects query or fragment in relay.http.request path and non-GET methods", () => {
    expect(
      Result.isFailure(decodeRelayFrame({ type: "relay.http.request", requestId: "r-1", method: "GET", path: "/v1/auth/identity?x=1" })),
    ).toBe(true)
    expect(
      Result.isFailure(decodeRelayFrame({ type: "relay.http.request", requestId: "r-1", method: "GET", path: "/v1/auth/identity#frag" })),
    ).toBe(true)
    expect(
      Result.isFailure(decodeRelayFrame({ type: "relay.http.request", requestId: "r-1", method: "POST", path: "/v1/auth/identity" })),
    ).toBe(true)
    expect(
      Result.isFailure(decodeRelayFrame({ type: "relay.http.request", requestId: "r-1", method: "GET", path: "v1/auth/identity" })),
    ).toBe(true)
  })

  test("validates pairing request/response schemas and rejects unknown fields or non-WS relayUrl", () => {
    expect(
      Result.isSuccess(
        decodeRelayPairRequest({ pairToken: "pt-123", harnessId: "h-1", serverRevision: "rev-1" }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRelayPairRequest({ pairToken: "pt-123", harnessId: "h-1", serverRevision: "rev-1", extra: 1 }),
      ),
    ).toBe(true)
    expect(
      Result.isSuccess(
        decodeRelayPairResponse({
          connectorToken: "ct-123",
          harnessRecordId: "hr-1",
          relayUrl: "wss://runanagent.com/v1/relay/connect",
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeRelayPairResponse({
          connectorToken: "ct-123",
          harnessRecordId: "hr-1",
          relayUrl: "https://runanagent.com/v1/relay/connect",
        }),
      ),
    ).toBe(true)
  })

  test("derives virtual HTTP chunk bytes from negotiated maxFrameBytes and enforces the 64 KiB floor", () => {
    expect(computeRelayHttpChunkBytes(2_097_152)).toBe(RELAY_HTTP_MAX_CHUNK_BYTES)
    expect(computeRelayHttpChunkBytes(RELAY_MIN_MAX_FRAME_BYTES)).toBe(Math.floor(((65_536 - 4_096) * 3) / 4))
    expect(computeRelayHttpChunkBytes(131_072)).toBe(Math.floor(((131_072 - 4_096) * 3) / 4))
    expect(() => computeRelayHttpChunkBytes(RELAY_MIN_MAX_FRAME_BYTES - 1)).toThrow(RangeError)
    expect(() => computeRelayHttpChunkBytes(0)).toThrow(RangeError)
  })
})
