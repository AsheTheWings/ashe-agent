# Authentication

AsheAgent serves one owner. Local loopback clients authenticate solely with
named API tokens in both `development` and `production` profiles, and remote
hubs connect through an outbound WSS reverse tunnel authenticated with a
connector token.

## API tokens

`ashe-agent token create <name>` prints an API token once. Names are unique
among active tokens; a revoked token's name can be reused with a new identity.
Revocation closes its active loopback connections within about a second and
refuses all further authentication.

The `aa` CLI authenticates with an owner-only (`0600`) API token file delivered
byte-for-byte via `--token-file` or `cli.json`, or in `--local` mode by minting
an ephemeral API token against its temporary loopback harness and revoking it
on exit.

## Loopback connections and HTTP endpoints

The server listens on loopback (`/v1/ws` and authenticated HTTP `GET` routes)
and refuses any HTTP or WebSocket request carrying an `Origin` header with HTTP
`403` and `Cache-Control: no-store`.

A WebSocket connection to `/v1/ws` authenticates with its first message within
ten seconds using `auth.authenticate` with an active API token and
`protocolVersion: 2`. On success, `auth.authenticate` returns the authenticated
`principal` (`{ kind: "token", tokenId, name }`), `protocolVersion`,
`supportedVersions`, the database's durable opaque `harnessId`,
`serverRevision`, and declared `capabilities`. A failed authentication,
unsupported version, other first message, or timeout closes the socket with
WebSocket code `1008`. Every authenticated request checks that its API token
remains active.

`GET /v1/auth/identity`, `GET /v1/content/<sessionId>/<contentId>/<referenceId>`,
and `GET /v1/uploads/<uploadId>/content` require an active API token in an
`Authorization: Bearer` header. `GET /v1/auth/identity` returns
`{ principal, credentialExpiresAt: null, harnessId }`. Tokens in URLs are not
accepted, responses carry `Cache-Control: no-store`, and invalid or revoked
tokens receive `401`.

The database stores API tokens only as SHA-256 hashes in `api_tokens`.

## Outbound relay authentication

When configured with both a relay WebSocket URL and a protected connector token
file, `ashe-agent serve` opens an outbound WebSocket tunnel sending
`Authorization: Bearer <connectorToken>` (never placing the token in URLs or
telemetry).

Operators obtain a connector token through the one-shot command
`ashe-agent relay pair --url <base-url> --pair-token-file <path> [--token-file <output-path>]`,
which reads the one-time pairing token from an owner-only file, validates TLS
on both `<base-url>` and the returned `relayUrl`, exchanges `POST <base-url>/v1/relay/pair`
with the database's `harnessId` and build revision, and persists the returned
connector token atomically at mode `0600`.

Once the hub answers `relay.welcome`, every virtual JSON-RPC stream opened on
the tunnel binds principal `{ kind: "relay", relayId: welcome.harnessRecordId, label: principalLabel }`,
and every virtual HTTP `GET` request dispatches under
`{ kind: "relay", relayId: welcome.harnessRecordId, label: "relay" }`. Both
map to upload owner `relay:<harnessRecordId>`, so staged uploads created on a
virtual stream match relayed `GET /v1/uploads/<uploadId>/content`. On
permanent rejection (`relay.rejected` with `unauthorized`, `revoked`,
`harness_mismatch`, or `unsupported_version`, or HTTP `401`/`403` upgrade
refusal), the relay client stops reconnecting while local loopback serving
stays operational. See [protocol](protocol.md#outbound-relay-protocol) and
[configuration](configuration.md#outbound-relay).
