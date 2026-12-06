# Authentication

AsheAgent serves one owner, identified by a configured numeric GitHub user
ID. Browser clients sign in with GitHub, or with a development password;
programs use named API tokens.

## GitHub sign-in

The client generates a 256-bit verifier and keeps it and the server URL in
its tab's `sessionStorage`. It navigates to `GET /v1/auth/github/start`
with its origin and the verifier's base64url SHA-256 challenge. The server
accepts only a configured origin and a 43-character base64url challenge.
It redirects to GitHub with a fresh state and a separate server-held PKCE
verifier, the registered callback URL, `allow_signup=false`, and no scopes.

The server holds at most 64 pending sign-ins for ten minutes each. A new
one evicts the oldest; an evicted owner starts again. The first callback
consumes its state. An unknown, expired, or reused state receives 400.
GitHub denial returns `signInError=denied`; missing codes, malformed
answers, and failed or timed-out GitHub requests return
`signInError=github_failed`. Each GitHub request has a ten-second deadline.

The callback exchanges the GitHub code using the server verifier, fetches
`/user`, and accepts only the configured numeric user ID, never the login
name. Another user returns `signInError=not_owner`. The server revokes the
GitHub token after the lookup regardless of its outcome; failed revocation
emits a bounded log record and preserves the sign-in result.

For the owner, the callback redirects to the client's origin with
`#signIn=<code>`. The code has 256 random bits, lasts 60 seconds, and is bound
to the client's challenge. The client removes the fragment before connecting
and sends `auth.exchange` with the code, verifier, and protocol version.
The first exchange consumes the code even when authentication fails.
Pending sign-ins and codes live only in server memory and disappear on a
restart. GitHub credentials and codes are absent from persistence and
telemetry. Sign-in HTTP responses set `Cache-Control: no-store` and
`Referrer-Policy: no-referrer`.

## Development password sign-in

In the development profile only, the owner can sign in with a password read
from a protected file the development password file input names. Production
refuses that input, so the password route is absent there. `GET /v1/auth/methods`
reports `{"github": boolean, "password": boolean}` for configured browser
origins so the built web client shows only the sign-in methods the server
accepts. The GitHub button in development needs a configured OAuth app;
without one its start path answers 404.

The client posts its origin, the verifier's 43-character base64url SHA-256
challenge, and the password to `POST /v1/auth/password/exchange` as JSON.
The server accepts only a configured origin, answers a 60-second sign-in
code bound to the challenge, and the client exchanges it exactly like a
GitHub code. The password never reaches persistence or telemetry.

Ten wrong passwords in a minute throttle further attempts until the
window ends; a correct password resets the count. Wrong passwords answer
401, throttled ones 429, and an unconfigured route 404. The file must hold
a single line of 15 to 256 characters and be inaccessible to group and
others, like every protected file.

## Logins

A successful exchange creates a login tied to the owner's GitHub ID and
returns an access token valid for 15 minutes and a refresh token valid for
30 days. `auth.refresh` exchanges a refresh token for a new pair and
retires the one it used. Presenting a retired token again, even after it
expires, revokes the entire login and all its access tokens.

Changing the configured owner refuses every other login's access and
refresh tokens. Open connections of an inactive login close. The client
keeps access tokens in memory and refresh tokens in `localStorage`; see
[web client](web-client.md#signing-in).

## API tokens

`ashe-agent token create <name>` prints an API token once. Names are unique
among active tokens; a revoked token's name can be reused with a new
identity. Revocation closes its connections within about a second and
refuses all further authentication. API tokens are independent of logins
and the configured GitHub owner.

The `aa` CLI authenticates with an owner-only (`0600`) API token file
(delivered byte-for-byte), or in development via `aa login --password-file
<path>`, which runs the PKCE password exchange and stores tokens in an
owner-only state file under its CLI state directory. In the development
profile only, setting the `apiTokenOnly` loopback server input disables
browser sign-in routes (`GET /v1/auth/methods` reports both false) and
authenticates clients solely by API tokens without requiring a GitHub owner
ID or password file; `aa exec --local` enables this loopback mode, mints an
ephemeral API token, and revokes it on exit.

## Connections and storage

A connection authenticates with its first message within ten seconds, by
`auth.exchange`, `auth.refresh`, or `auth.authenticate` with an access or API
token. A failed authentication, unsupported version, other first message,
or silence closes it with WebSocket code 1008. An unlisted browser origin
is refused before upgrading. Every authenticated request checks that its
principal remains active.

`GET /v1/auth/identity` accepts either credential through
`Authorization: Bearer`. It returns the authenticated `principal` and
`credentialExpiresAt`: the access-token expiry, or null for a
non-expiring API token, and the durable opaque `harnessId` of the retained
database. The endpoint accepts no token in its URL, returns
`Cache-Control: no-store`, and applies the configured browser-origin
policy. Revoked credentials, expired access tokens, and logins issued for
a different configured owner receive 401.

The database stores AsheAgent tokens only as SHA-256 hashes, with each
login's GitHub user ID. [Setup](../README.md#use) explains the OAuth app;
the [input catalog](../schemas/config.schema.json) defines its inputs.

## Built-in web backend

The web backend has its own observer credential, delivered as a protected
file. It is an ordinary harness credential, not a read-only token; its
scope is exactly the public owner methods the observer calls. It is
validated online through `GET /v1/auth/identity` before shared state is
used and is never exposed to the browser.

The browser's web-state socket authenticates with its current harness
access credential and validates it online before every shared read
(`web.snapshot`, `web.operation`) and mutation (`web.command`); live push
updates reuse a short-lived validation window alongside periodic online
revalidation. A replacement
access token may arrive through `web.authenticate` on the same socket only
when its principal and `harnessId` match. A different principal, a revoked
credential, or a different harness binding closes shared access and
requires a new authenticated snapshot. The web backend proxies browser
`/v1/auth/*` and `/v1/ws` requests to the harness in memory as a Full BFF
without persisting refresh tokens, development passwords, or execution
credentials.

The browser keeps its cross-tab refresh coordinator and separate refresh
connection over `/v1/ws`, so ordinary renewal preserves the active
conversation socket. If Web Locks are unavailable or a bounded acquisition
fails, the browser performs no unlocked exchange. An uncertain rotation is
not treated as transparent success; recoverable work remains and the user
is asked to sign in again in a secure context.
