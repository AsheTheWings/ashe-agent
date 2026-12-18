# Authentication

AsheAgent serves one owner. Local loopback clients authenticate solely with
named API tokens, local daemon control commands authenticate through OS
owner-only IPC permissions, and remote clients connect through concurrent named
outbound WSS connections authenticated with per-connection connector tokens.

## API tokens

`ashe-agent token create <name>` prints an API token once. Names are unique
among active tokens; a revoked token's name can be reused with a new identity.
Revocation closes its active loopback connections within about a second and
refuses all further authentication.

The `aa` CLI authenticates with an owner-only API token file (`0600` on POSIX,
owner-only NTFS DACL on Windows) delivered byte-for-byte via `--token-file` or
`cli.json`, or in `--local` mode by minting an ephemeral API token against its
temporary loopback harness and revoking it on exit.

## Loopback connections and HTTP endpoints

The server listens on loopback (`/v1/ws` and authenticated HTTP `GET` routes)
and refuses any HTTP or WebSocket request carrying an `Origin` header with HTTP
`403` and `Cache-Control: no-store`.

A WebSocket connection to `/v1/ws` authenticates with its first message within
ten seconds using `auth.authenticate` with an active API token and
`protocolVersion: 3`. On success, `auth.authenticate` returns the authenticated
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

## Local daemon control endpoint

The background daemon exposes `daemon.status`, `daemon.stop`, and
`daemon.connections.reload` over an owner-only local control endpoint: a mode
`0600` Unix domain socket (`<stateDir>/control.sock`) on Linux and macOS, or a
user-scoped named pipe (`\\.\pipe\ashe-agent-<hash>`) on Windows.

## Outbound remote authentication

For each enabled entry in `connections`, `ashe-agent serve` opens one
independent outbound WebSocket connection sending
`Authorization: Bearer <connectorToken>` (never placing the token in URLs or
telemetry).

Users pair a remote client with `ashe-agent connect <url> [--name <name>] [--pair-token-file <path>]`,
which validates TLS on both `<url>` and the returned `remoteUrl` (permitting
`http://`/`ws://` strictly on loopback hosts), reads the one-time pairing token
from masked stdin or an owner-only file, exchanges `POST <url>/v1/remote/pair`
with the database's `harnessId` and build revision, stores the returned
connector token in `<stateDir>/secrets/connection-<name>` (`0600` on POSIX;
DPAPI-protected with an owner-only NTFS DACL on Windows), writes
`connections[name]` in `config.json`, and reloads active connections on the
daemon. `ashe-agent disconnect <name>` detaches the connection, removes
`connections[name]`, and deletes its app-managed secret file.

Once a remote client answers `remote.welcome`, the connection binds directly to
one `SessionHub` `Connection` and one principal
`{ kind: "remote", remoteId: welcome.harnessRecordId, label: connectionName, connectionName }`,
which handles both `remote.rpc` Protocol v3 JSON-RPC messages and bounded
virtual HTTP `GET` requests. Its upload owner is
`remote:<connectionName>:<harnessRecordId>`, scoping staged uploads per
connection so distinct remote clients never collide while matching virtual
`GET /v1/uploads/<uploadId>/content`. On permanent rejection
(`remote.rejected` with `unauthorized`, `revoked`, `harness_mismatch`, or
`unsupported_version`, or HTTP `401`/`403` upgrade refusal), that connection's
client stops reconnecting while other connections and local loopback serving
stay operational. See [protocol](protocol.md#outbound-remote-protocol) and
[configuration](configuration.md#remote-connections).
