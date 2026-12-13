import { Schema } from "effect"
import { Count, HarnessCapabilities, Id, PositiveInt, ProtocolVersion, Timestamp } from "./shared.ts"

export const RELAY_VERSION = 1 as const
export const RELAY_CONNECT_PATH = "/v1/relay/connect"
export const RELAY_PAIR_PATH = "/v1/relay/pair"
export const RELAY_MIN_MAX_FRAME_BYTES = 65_536
export const RELAY_HTTP_MAX_CHUNK_BYTES = 512 * 1024
export const RELAY_HTTP_ENVELOPE_RESERVE_BYTES = 4_096
export const RELAY_MAX_CONCURRENT_HTTP = 16
export const RELAY_MAX_STREAM_OUTBOUND_FRAMES = 256
export const RELAY_MAX_TUNNEL_OUTBOUND_BYTES = 16 * 1024 * 1024

/** Computes the bounded raw byte size of one virtual HTTP chunk for a negotiated frame ceiling. */
export const computeRelayHttpChunkBytes = (effectiveMaxFrameBytes: number): number => {
  if (!Number.isInteger(effectiveMaxFrameBytes) || effectiveMaxFrameBytes < RELAY_MIN_MAX_FRAME_BYTES) {
    throw new RangeError(`effectiveMaxFrameBytes must be an integer >= ${RELAY_MIN_MAX_FRAME_BYTES}`)
  }
  return Math.min(
    RELAY_HTTP_MAX_CHUNK_BYTES,
    Math.floor(((effectiveMaxFrameBytes - RELAY_HTTP_ENVELOPE_RESERVE_BYTES) * 3) / 4),
  )
}

/** Permanent rejection codes returned by a relay hub during tunnel handshake. */
export const RelayRejectionCode = Schema.Literals([
  "unauthorized",
  "revoked",
  "harness_mismatch",
  "unsupported_version",
])

export type RelayRejectionCode = typeof RelayRejectionCode.Type

/** An absolute HTTP path starting with `/` without query (`?`) or fragment (`#`). */
export const RelayHttpPath = Schema.String.check(Schema.isPattern(/^\/[^?#]*$/u))

/** A full WebSocket endpoint URL (`ws://` or `wss://`). */
export const RelayUrl = Schema.String.check(Schema.isPattern(/^wss?:\/\/\S+$/u))

export const RelayHelloFrame = Schema.Struct({
  type: Schema.Literal("relay.hello"),
  relayVersion: Schema.Literal(RELAY_VERSION),
  protocolVersion: ProtocolVersion,
  supportedVersions: Schema.Array(ProtocolVersion).check(Schema.isMinLength(1)),
  harnessId: Id,
  serverRevision: Schema.NonEmptyString,
  capabilities: HarnessCapabilities,
})

export type RelayHelloFrame = typeof RelayHelloFrame.Type

export const RelayWelcomeFrame = Schema.Struct({
  type: Schema.Literal("relay.welcome"),
  harnessRecordId: Id,
  heartbeatIntervalMs: PositiveInt,
  maxFrameBytes: PositiveInt,
  maxConcurrentStreams: PositiveInt,
})

export type RelayWelcomeFrame = typeof RelayWelcomeFrame.Type

export const RelayRejectedFrame = Schema.Struct({
  type: Schema.Literal("relay.rejected"),
  code: RelayRejectionCode,
  message: Schema.String,
})

export type RelayRejectedFrame = typeof RelayRejectedFrame.Type

export const RelayPingFrame = Schema.Struct({
  type: Schema.Literal("relay.ping"),
  id: Id,
  sentAt: Timestamp,
})

export type RelayPingFrame = typeof RelayPingFrame.Type

export const RelayPongFrame = Schema.Struct({
  type: Schema.Literal("relay.pong"),
  id: Id,
  sentAt: Timestamp,
})

export type RelayPongFrame = typeof RelayPongFrame.Type

export const RelayStreamOpenFrame = Schema.Struct({
  type: Schema.Literal("relay.stream.open"),
  streamId: Id,
  principalLabel: Schema.NonEmptyString,
})

export type RelayStreamOpenFrame = typeof RelayStreamOpenFrame.Type

export const RelayStreamDataFrame = Schema.Struct({
  type: Schema.Literal("relay.stream.data"),
  streamId: Id,
  payload: Schema.Unknown,
})

export type RelayStreamDataFrame = typeof RelayStreamDataFrame.Type

export const RelayStreamCloseFrame = Schema.Struct({
  type: Schema.Literal("relay.stream.close"),
  streamId: Id,
  code: Schema.NonEmptyString,
  reason: Schema.String,
})

export type RelayStreamCloseFrame = typeof RelayStreamCloseFrame.Type

export const RelayHttpRequestFrame = Schema.Struct({
  type: Schema.Literal("relay.http.request"),
  requestId: Id,
  method: Schema.Literal("GET"),
  path: RelayHttpPath,
})

export type RelayHttpRequestFrame = typeof RelayHttpRequestFrame.Type

export const RelayHttpResponseFrame = Schema.Struct({
  type: Schema.Literal("relay.http.response"),
  requestId: Id,
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  headers: Schema.Record(Schema.String, Schema.String),
})

export type RelayHttpResponseFrame = typeof RelayHttpResponseFrame.Type

export const RelayHttpChunkFrame = Schema.Struct({
  type: Schema.Literal("relay.http.chunk"),
  requestId: Id,
  seq: Count,
  dataBase64: Schema.String,
  eof: Schema.Boolean,
})

export type RelayHttpChunkFrame = typeof RelayHttpChunkFrame.Type

export const RelayHttpCancelFrame = Schema.Struct({
  type: Schema.Literal("relay.http.cancel"),
  requestId: Id,
  reason: Schema.String,
})

export type RelayHttpCancelFrame = typeof RelayHttpCancelFrame.Type

/** Every frame carried over the multiplexed WSS relay tunnel. */
export const RelayFrame = Schema.Union([
  RelayHelloFrame,
  RelayWelcomeFrame,
  RelayRejectedFrame,
  RelayPingFrame,
  RelayPongFrame,
  RelayStreamOpenFrame,
  RelayStreamDataFrame,
  RelayStreamCloseFrame,
  RelayHttpRequestFrame,
  RelayHttpResponseFrame,
  RelayHttpChunkFrame,
  RelayHttpCancelFrame,
])

export type RelayFrame = typeof RelayFrame.Type

/** Decodes one relay frame rejecting unknown properties. */
export const decodeRelayFrame = Schema.decodeUnknownResult(RelayFrame, { onExcessProperty: "error" })

/** Request body for `POST /v1/relay/pair`. */
export const RelayPairRequest = Schema.Struct({
  pairToken: Schema.NonEmptyString,
  harnessId: Id,
  serverRevision: Schema.NonEmptyString,
})

export type RelayPairRequest = typeof RelayPairRequest.Type

/** Response body for `POST /v1/relay/pair`. */
export const RelayPairResponse = Schema.Struct({
  connectorToken: Schema.NonEmptyString,
  harnessRecordId: Id,
  relayUrl: RelayUrl,
})

export type RelayPairResponse = typeof RelayPairResponse.Type

export const decodeRelayPairRequest = Schema.decodeUnknownResult(RelayPairRequest, { onExcessProperty: "error" })
export const decodeRelayPairResponse = Schema.decodeUnknownResult(RelayPairResponse, { onExcessProperty: "error" })
