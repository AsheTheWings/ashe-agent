# Interactive artifacts

Interactive artifacts let the agent author, persist, control, and interact with
live UI widgets displayed beside the conversation in the Secondary Window.
`packages/web/backend` owns the artifact catalog, bounded TSX compilation,
compiled bundle delivery, and per-session Secondary Window state in
`web.sqlite`, registering the eight `artifact_*` tools on the harness over its
persistent Harness Client connection. Artifacts are owner-scoped, live across
sessions, and unify custom TSX apps (`kind: "app"`), first-party built-in React
apps (`kind: "builtin"`), and session-retained documents (`kind: "document"`,
such as PDFs) under one Secondary Window contract.

## Model and lifecycle

Every interactive app artifact stored in `web.sqlite` has:

- an immutable owner-scoped `id`, `kind: "app"`, `title`, and `description`;
- immutable compiled revisions (`currentRevision` starting at `1`) referencing
  content-addressed TSX source (`text/typescript`) and compiled browser ESM
  bytes (`text/javascript`) in `artifact_contents`;
- durable JSON `state` with a monotonic optimistic-concurrency `stateVersion`;
- declared client commands (`commands`) that the agent can invoke when a
  browser tab has the artifact mounted;
- an explicit `networkAllowlist` of canonical public `https://<host>[:<port>]`
  origins allowed for iframe network access (empty by default).

Artifacts exist independently of any single session and attach to one or more
sessions via `session_artifacts`. Deleting an artifact removes its revisions,
links, and unreferenced blobs in `artifact_contents`, clears any Secondary
Window displaying it, and broadcasts `web.artifact.unlinked`
(`reason: "deleted"`) and `web.window.updated` over `/v1/web-state`. Forked
sessions start with an empty Secondary Window and no auto-copied
`session_artifacts` links. Rewinding a session leaves owner-scoped app
artifacts untouched; when the Web Backend observes `SESSION_REWOUND`, it
re-validates any active `document` target against Harness
`GET /v1/content/...` and clears `active_target_json` if the retained document
is gone. See [storage](storage.md#web-database).

## Bounded custom TSX compilation

Custom app source is compiled in an internal short-lived child process of
`ashe-agent-web` (`artifact-bundle-worker`) launched exclusively through
util-linux `prlimit`, sharing the configured bounded-worker data, stack, CPU,
active-worker, and queue limits alongside dedicated source-byte, bundle-byte,
wall-time, and state-byte ceilings defined in the input schema
([configuration](configuration.md)). The worker verifies its own OS resource
limits via `@ashe-agent/platform/worker` before reading stdin and fails closed
with no in-process fallback when `prlimit` or limit verification fails.

Before invoking `Bun.build` (`jsx: { runtime: "automatic", development: false }`),
the worker statically scans imports, rejects compile-time macros via
`Bun.Transpiler({ macro: false })`, and admits only five curated external
modules:

- `react`
- `react/jsx-runtime`
- `react-dom/client`
- `lucide-react`
- `@ashe-agent/artifact-sdk`

Any relative path, absolute path, `node:*` or `bun:*` built-in, remote URL, or
unlisted package is refused with structured line/column compile diagnostics.
Source exceeding the source-byte ceiling is rejected before spawning a worker,
and compiled modules exceeding the bundle-byte ceiling are discarded without
changing the artifact's prior revision.

Compiled module bytes are served to authenticated owners by `web/backend` at
`GET /v1/web/artifacts/<artifactId>/revisions/<revision>/bundle.js` with
`Authorization: Bearer` validation, `Cache-Control: no-store`,
`X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, and
`Content-Security-Policy: default-src 'none'; sandbox`.

## Web Backend HTTP API and `/v1/web-state`

Browser clients read and mutate Artifacts and Secondary Window state exclusively
through authenticated `/v1/web/*` HTTP endpoints on `web/backend`:

- `GET /v1/web/artifacts` (`?sessionId=...&scope=session|all`)
- `GET /v1/web/artifacts/:id` (`?includeSource=true`)
- `GET /v1/web/artifacts/:id/revisions/:rev/bundle.js`
- `PUT /v1/web/artifacts/:id/state` (bounded to `artifactMaxStateBytes` + envelope margin, rate-limited per principal and artifact)
- `POST /v1/web/artifacts/:id/events` (bounded JSON payload forwarded to Harness `session.notify`)
- `DELETE /v1/web/artifacts/:id`
- `POST /v1/web/sessions/:sessionId/artifacts/:id/link` and `DELETE /v1/web/sessions/:sessionId/artifacts/:id/link`
- `GET /v1/web/sessions/:sessionId/window` and `PUT /v1/web/sessions/:sessionId/window`

`/v1/web-state` (protocol version `3`) carries live broadcasts
(`web.artifact.linked`, `web.artifact.unlinked`, `web.artifact.updated`,
`web.artifact.state`, `web.window.updated`, `web.chess.updated`), per-socket
`(sessionId, artifactId)` mount presence (`web.artifact.mount`,
`web.artifact.unmount`), and live `artifact_interact mode="client"` command
dispatch/settlement (`web.artifact.command`, `web.artifact.command.cancel`,
`web.artifact.command.result`).

First-party built-in apps (`kind: "builtin"`) render directly in the Secondary
Window and full-screen modal through `defaultBuiltinAppRegistry` without iframe
sandboxing. `packages/web/client` registers `"chess"` (`@ashe-agent/web-chess/client`)
for `{ kind: "builtin", app: "chess", ref: gameId, title, focus?: { ply } }`
alongside a Chess launcher card in the Secondary Window's Artifacts picker;
inline Chat board snapshot images carrying `metadata.windowTarget` jump directly
to that game and ply on click.

## Sandboxed iframe host and `BuiltinAppRegistry`

The [web client](web-client.md) pre-bundles the pinned curated browser runtime
modules (`react`, `react/jsx-runtime`, `react-dom/client`, `lucide-react`) under
`/artifact-runtime/` during `build:web-client` and `build:web`, keeping `"react"`
shared across every module through one import map so custom apps share a single
React instance. The web backend's response CSP includes `frame-src 'self'`
without weakening `script-src` or `frame-ancestors 'none'`.

Each mounted custom app renders inside
`<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">` pointing at the
same-origin `/v1/web/artifact-sandbox` shell route (omitting `allow-same-origin`
to yield an opaque `"null"` origin isolated from parent cookies, `localStorage`,
DOM, and credentials). The route validates any `?allow=<origin>` entries as
canonical public `https://` origins (returning `400` on invalid origins) and
sends a fresh per-request cryptographic CSP nonce via HTTP headers (plus
`X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, and
`Cache-Control: no-store`):

```text
default-src 'none';
script-src 'nonce-<nonce>' blob:;
style-src 'unsafe-inline';
img-src data: blob: <approved-origins>;
connect-src <approved-origins-or-'none'>;
object-src 'none';
base-uri 'none';
form-action 'none';
frame-ancestors 'self'
```

The sandbox shell contains zero artifact source or user data; the per-mount
`channelId` is passed solely in the URL fragment (`#channel=<channelId>`) and
compiled app bytes arrive over the authenticated `postMessage` handshake as
pure ASCII base64 (never interpolated as raw HTML or script source, preventing
`</script` and `<!--` breakout), then execute from an in-iframe `Blob` module
URL resolved against the nonced curated import map.

Inside the iframe, `window.asheArtifact` and `@ashe-agent/artifact-sdk`
(`useArtifact`, `useArtifactState`, `getArtifactSdk`) bind to a per-mount
cryptographic `channelId` validated alongside `event.source` and opaque
`"null"` origin on every `postMessage`:

- **Theme sync:** active `DESIGN.md` CSS custom properties and light/dark mode
  sync live into the iframe without remounting.
- **Durable state (`setState` / `patchState`):** rapid writes coalesce before
  calling `PUT /v1/web/artifacts/:id/state`, recover from optimistic
  `stateVersion` conflicts (`409`), and broadcast `web.artifact.state` to every
  connected browser tab.
- **Wake-up events (`emitEvent`):** subject to both client-side per-mount and
  server-side per-session/per-artifact cooldown and burst rate limits before
  calling `POST /v1/web/artifacts/:id/events`, which forwards an idempotent
  developer notification (`trigger: "notification"`) to Harness via
  `session.notify` without bypassing permission rules or answering open
  permission requests.
- **Live client commands (`onCommand` / `registerCommand`):** a browser tab
  advertises `web.artifact.mount` over `/v1/web-state` only while an app iframe
  is mounted and ready, re-advertising active mounts on reconnect. Incoming
  `web.artifact.command` messages route to the newest mounted tab and settle
  via `web.artifact.command.result` with a closed `ArtifactCommandResult`.

First-party built-in React apps targeting `{ kind: "builtin", app, ref, title,
focus? }` render directly inside the Secondary Window and expanded modal via
`BuiltinAppRegistry` without iframe sandboxing. Unregistered `app` names display
a clean fallback message naming the app.

## Synced Secondary Window

Each session persists its Secondary Window visibility (`isOpen`), active target
(`{ kind: "app", artifactId }`, `{ kind: "document", contentId, referenceId,
title, mediaType }`, `{ kind: "builtin", app, ref, title, focus? }`, or `null`),
and strictly monotonic `revision` in `session_window_state`. Browser clients
(`PUT /v1/web/sessions/:sessionId/window`) require referenced `app` targets to
be linked to the session, whereas the agent (`artifact_window`) auto-links
existing owner-scoped apps; both validate `document` targets against Harness
`GET /v1/content/...` and broadcast `web.window.updated` over `/v1/web-state`.
Closing the active viewer returns to the Artifacts picker (`{ isOpen: true,
activeTarget: null }`), distinct from closing the Secondary Window
(`{ isOpen: false }`).

Clients hydrate `GET /v1/web/sessions/:sessionId/window` and
`GET /v1/web/artifacts` on session open and reconnect, ignore stale
`web.window.updated` messages whose revision is not newer than the local
revision, switch to the **Artifacts** tab when a non-null target opens, and
remount the iframe with a fresh nonce and `channelId` only when
`currentRevision` or `networkAllowlist` changes (applying title, description,
command, and durable state updates in place).

## Agent tools and permissions

`packages/web/backend` connects to the harness as Harness Client provider
`"ashe-agent-web"` and registers eight direct-only tools via
`client.registerTools` under `namespace: "artifact"`, `permission: "artifact"`,
and `toolset: null`: `artifact_create`, `artifact_update`, `artifact_get`,
`artifact_list`, `artifact_link`, `artifact_window`, `artifact_interact`, and
`artifact_delete`. `artifact_interact` handles both headless durable state
updates (`mode: "state"`, working with zero connected clients) and live mounted
browser commands (`mode: "client"`). See [tools](tools.md) and
[permissions](permissions.md) for subjects, pre-execution checks, and
wildcard-immune default-`ask` `artifact_network` authorization.
