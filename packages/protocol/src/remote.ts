import { Schema } from "effect"
import { Count, HarnessCapabilities, Id, PositiveInt, ProtocolVersion, Timestamp } from "./shared.ts"

export const REMOTE_PROTOCOL_VERSION = 2 as const
export const REMOTE_CONNECT_PATH = "/v1/remote/connect"
export const REMOTE_PAIR_PATH = "/v1/remote/pair"
export const REMOTE_MIN_MAX_FRAME_BYTES = 65_536
export const REMOTE_HTTP_MAX_CHUNK_BYTES = 512 * 1024
export const REMOTE_HTTP_ENVELOPE_RESERVE_BYTES = 4_096
export const REMOTE_MAX_CONCURRENT_HTTP = 16
export const REMOTE_WS_MAX_CHUNK_BYTES = 256 * 1024
export const REMOTE_WS_ENVELOPE_RESERVE_BYTES = 4_096
export const REMOTE_MAX_CONCURRENT_WS = 4
export const REMOTE_MAX_TUNNEL_OUTBOUND_BYTES = 16 * 1024 * 1024

/** Computes the bounded raw byte size of one virtual HTTP chunk for a negotiated frame ceiling. */
export const computeRemoteHttpChunkBytes = (effectiveMaxFrameBytes: number): number => {
  if (!Number.isInteger(effectiveMaxFrameBytes) || effectiveMaxFrameBytes < REMOTE_MIN_MAX_FRAME_BYTES) {
    throw new RangeError(`effectiveMaxFrameBytes must be an integer >= ${REMOTE_MIN_MAX_FRAME_BYTES}`)
  }
  return Math.min(
    REMOTE_HTTP_MAX_CHUNK_BYTES,
    Math.floor(((effectiveMaxFrameBytes - REMOTE_HTTP_ENVELOPE_RESERVE_BYTES) * 3) / 4),
  )
}

/** Computes the bounded raw byte size of one tunneled WebSocket data chunk for a negotiated frame ceiling. */
export const computeRemoteWsChunkBytes = (effectiveMaxFrameBytes: number): number => {
  if (!Number.isInteger(effectiveMaxFrameBytes) || effectiveMaxFrameBytes < REMOTE_MIN_MAX_FRAME_BYTES) {
    throw new RangeError(`effectiveMaxFrameBytes must be an integer >= ${REMOTE_MIN_MAX_FRAME_BYTES}`)
  }
  return Math.min(
    REMOTE_WS_MAX_CHUNK_BYTES,
    Math.floor(((effectiveMaxFrameBytes - REMOTE_WS_ENVELOPE_RESERVE_BYTES) * 3) / 4),
  )
}

/** Permanent rejection codes returned by a remote client server during handshake. */
export const RemoteRejectionCode = Schema.Literals([
  "unauthorized",
  "revoked",
  "harness_mismatch",
  "unsupported_version",
])

export type RemoteRejectionCode = typeof RemoteRejectionCode.Type

/** An absolute HTTP path starting with `/` without fragment (`#`); only `/v1/browser/:sessionId/live` may include `?stream=focused|grid`. */
export const RemoteHttpPath = Schema.String.check(
  Schema.isPattern(/^\/(?:[^?#]*|v1\/browser\/[^/?#]+\/live\?stream=(?:focused|grid))$/u),
)

/** A WebSocket tunnel path strictly matching `/v1/browser/:sessionId/vnc` without query or fragment. */
export const RemoteWsPath = Schema.String.check(
  Schema.isPattern(/^\/v1\/browser\/[^/?#]+\/vnc$/u),
)

/** A full WebSocket endpoint URL (`ws://` or `wss://`). */
export const RemoteUrl = Schema.String.check(Schema.isPattern(/^wss?:\/\/\S+$/u))

export const RemoteHelloFrame = Schema.Struct({
  type: Schema.Literal("remote.hello"),
  remoteVersion: Schema.Literal(REMOTE_PROTOCOL_VERSION),
  protocolVersion: ProtocolVersion,
  supportedVersions: Schema.Array(ProtocolVersion).check(Schema.isMinLength(1)),
  harnessId: Id,
  serverRevision: Schema.NonEmptyString,
  capabilities: HarnessCapabilities,
})

export type RemoteHelloFrame = typeof RemoteHelloFrame.Type

export const RemoteWelcomeFrame = Schema.Struct({
  type: Schema.Literal("remote.welcome"),
  harnessRecordId: Id,
  heartbeatIntervalMs: PositiveInt,
  maxFrameBytes: PositiveInt,
})

export type RemoteWelcomeFrame = typeof RemoteWelcomeFrame.Type

export const RemoteRejectedFrame = Schema.Struct({
  type: Schema.Literal("remote.rejected"),
  code: RemoteRejectionCode,
  message: Schema.String,
})

export type RemoteRejectedFrame = typeof RemoteRejectedFrame.Type

export const RemotePingFrame = Schema.Struct({
  type: Schema.Literal("remote.ping"),
  id: Id,
  sentAt: Timestamp,
})

export type RemotePingFrame = typeof RemotePingFrame.Type

export const RemotePongFrame = Schema.Struct({
  type: Schema.Literal("remote.pong"),
  id: Id,
  sentAt: Timestamp,
})

export type RemotePongFrame = typeof RemotePongFrame.Type

/** Single-client JSON-RPC 2.0 request, response, or notification frame. */
export const RemoteRpcFrame = Schema.Struct({
  type: Schema.Literal("remote.rpc"),
  payload: Schema.Unknown,
})

export type RemoteRpcFrame = typeof RemoteRpcFrame.Type

export const RemoteHttpRequestFrame = Schema.Struct({
  type: Schema.Literal("remote.http.request"),
  requestId: Id,
  method: Schema.Literal("GET"),
  path: RemoteHttpPath,
})

export type RemoteHttpRequestFrame = typeof RemoteHttpRequestFrame.Type

export const RemoteHttpResponseFrame = Schema.Struct({
  type: Schema.Literal("remote.http.response"),
  requestId: Id,
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  headers: Schema.Record(Schema.String, Schema.String),
})

export type RemoteHttpResponseFrame = typeof RemoteHttpResponseFrame.Type

export const RemoteHttpChunkFrame = Schema.Struct({
  type: Schema.Literal("remote.http.chunk"),
  requestId: Id,
  seq: Count,
  dataBase64: Schema.String,
  eof: Schema.Boolean,
})

export type RemoteHttpChunkFrame = typeof RemoteHttpChunkFrame.Type

export const RemoteHttpCancelFrame = Schema.Struct({
  type: Schema.Literal("remote.http.cancel"),
  requestId: Id,
  reason: Schema.String,
})

export type RemoteHttpCancelFrame = typeof RemoteHttpCancelFrame.Type

export const RemoteWsOpenFrame = Schema.Struct({
  type: Schema.Literal("remote.ws.open"),
  id: Id,
  path: RemoteWsPath,
})

export type RemoteWsOpenFrame = typeof RemoteWsOpenFrame.Type

export const RemoteWsOpenedFrame = Schema.Struct({
  type: Schema.Literal("remote.ws.opened"),
  id: Id,
})

export type RemoteWsOpenedFrame = typeof RemoteWsOpenedFrame.Type

export const RemoteWsDataFrame = Schema.Struct({
  type: Schema.Literal("remote.ws.data"),
  id: Id,
  data: Schema.String,
  binary: Schema.Boolean,
})

export type RemoteWsDataFrame = typeof RemoteWsDataFrame.Type

export const RemoteWsCloseFrame = Schema.Struct({
  type: Schema.Literal("remote.ws.close"),
  id: Id,
  code: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 4999 }))),
  reason: Schema.optionalKey(Schema.String),
})

export type RemoteWsCloseFrame = typeof RemoteWsCloseFrame.Type

/** Every frame carried over an outbound single-client remote WebSocket connection. */
export const RemoteFrame = Schema.Union([
  RemoteHelloFrame,
  RemoteWelcomeFrame,
  RemoteRejectedFrame,
  RemotePingFrame,
  RemotePongFrame,
  RemoteRpcFrame,
  RemoteHttpRequestFrame,
  RemoteHttpResponseFrame,
  RemoteHttpChunkFrame,
  RemoteHttpCancelFrame,
  RemoteWsOpenFrame,
  RemoteWsOpenedFrame,
  RemoteWsDataFrame,
  RemoteWsCloseFrame,
])

export type RemoteFrame = typeof RemoteFrame.Type

/** Decodes one remote frame rejecting unknown properties. */
export const decodeRemoteFrame = Schema.decodeUnknownResult(RemoteFrame, { onExcessProperty: "error" })

/** Request body for `POST /v1/remote/pair`. */
export const RemotePairRequest = Schema.Struct({
  pairToken: Schema.NonEmptyString,
  harnessId: Id,
  serverRevision: Schema.NonEmptyString,
})

export type RemotePairRequest = typeof RemotePairRequest.Type

/** Response body for `POST /v1/remote/pair`. */
export const RemotePairResponse = Schema.Struct({
  connectorToken: Schema.NonEmptyString,
  harnessRecordId: Id,
  remoteUrl: RemoteUrl,
})

export type RemotePairResponse = typeof RemotePairResponse.Type

export const decodeRemotePairRequest = Schema.decodeUnknownResult(RemotePairRequest, { onExcessProperty: "error" })
export const decodeRemotePairResponse = Schema.decodeUnknownResult(RemotePairResponse, { onExcessProperty: "error" })
