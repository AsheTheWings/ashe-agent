# Interactive artifacts

Interactive artifacts let the agent author, persist, control, and interact with
live UI widgets displayed beside the conversation in the Secondary Window.
Artifacts are owner-scoped, live across sessions, and unify custom apps
(`kind: "app"`, `source: "custom"`) with session-retained documents
(`kind: "document"`, such as PDFs) under one Secondary Window contract.

## Model and lifecycle

Every interactive app artifact has:

- an immutable owner-scoped `id`, `kind: "app"`, `source` (`"custom"`, with
  `"builtin"` and optional `builtinType` reserved in the schema), `title`, and
  `description`;
- immutable compiled revisions (`currentRevision` starting at `1`) referencing
  content-addressed TSX source (`text/typescript`) and compiled browser ESM
  bytes (`text/javascript`) in the `contents` store;
- durable JSON `state` with a monotonic optimistic-concurrency `stateVersion`;
- declared client commands (`commands`) that the agent can invoke when a
  browser tab has the artifact mounted;
- an explicit `networkAllowlist` of canonical public `https://<host>[:<port>]`
  origins allowed for iframe network access (empty by default).

Artifacts exist independently of any single session and attach to one or more
sessions via `session_artifacts`. Deleting an artifact removes its revisions
and links, clears any Secondary Window displaying it, and broadcasts
`ARTIFACT_UNLINKED` (`reason: "deleted"`) and `SESSION_WINDOW_UPDATED` to every
affected session. Forking a session copies its artifact links and Secondary
Window state referencing the same owner-scoped artifacts. Rewinding a session
leaves owner-scoped app artifacts untouched and clears
`session_window_state.active_target_json` only when the active target is a
`document` whose retained content was removed by the rewind. See
[storage](storage.md#interactive-artifacts).

## Bounded custom TSX compilation

Custom app source is compiled in an internal short-lived child process
(`artifact-bundle-worker`) launched exclusively through util-linux `prlimit`,
reusing the configured bounded-worker data, stack, CPU, active-worker, and
queue limits alongside dedicated source-byte, bundle-byte, wall-time, and
state-byte ceilings defined in the input schema ([configuration](configuration.md)).
The worker verifies its own OS resource limits before reading stdin and fails
closed with no in-process fallback when `prlimit` or limit verification fails.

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

Compiled module bytes are served to authenticated owners at
`GET /v1/artifacts/<artifactId>/revisions/<revision>/bundle` (with `OPTIONS`
CORS preflight for configured origins), `Authorization: Bearer` validation,
`Cache-Control: no-store`, `Vary: Origin, Authorization`,
`X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, and
`Content-Security-Policy: default-src 'none'; sandbox`.

## Sandboxed iframe host and bridge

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
  calling `artifact.state.set`, recover from optimistic `stateVersion`
  conflicts, and broadcast `ARTIFACT_STATE_UPDATED` to every linked session.
- **Wake-up events (`emitEvent`):** subject to both client-side per-mount and
  server-side per-session/per-artifact cooldown and burst rate limits before
  calling `artifact.event.emit`, which submits an attributed turn input via
  `SessionHub.input()` (`steer` or `queue` with idempotent `submissionId`)
  without bypassing permission rules or answering open permission requests.
- **Live client commands (`onCommand` / `registerCommand`):** a browser tab
  dynamically advertises `artifact.interact` in `client.setActions` only while
  an app iframe is mounted and ready. Incoming `action.execute` requests route
  to the newest capable subscriber and settle via `action.complete` with a
  closed `ArtifactInteractActionResult`.

## Synced Secondary Window

Each session persists its Secondary Window visibility (`isOpen`), active target
(`{ kind: "app", artifactId }`, `{ kind: "document", contentId, referenceId,
title, mediaType }`, or `null`), and strictly monotonic `revision` in
`session_window_state`. Clients (`session.window.set`) require referenced `app`
targets to be linked to the session, whereas the agent (`artifact_window`)
auto-links existing owner-scoped apps; both validate session ownership of
`document` targets and broadcast `SESSION_WINDOW_UPDATED` to all subscribers.
Closing the active viewer returns to the Artifacts picker
(`{ isOpen: true, activeTarget: null }`), distinct from closing the Secondary
Window (`{ isOpen: false }`).

Clients hydrate `session.window.get` and `artifact.list` on session open and
reconnect, ignore stale `SESSION_WINDOW_UPDATED` events whose revision is not
newer than the local revision, switch to the **Artifacts** tab when a non-null
target opens, and remount the iframe with a fresh nonce and `channelId` only
when `currentRevision` or `networkAllowlist` changes (applying title,
description, command, and durable state updates in place).

## Agent tools and permissions

The reserved `artifact` namespace exposes eight direct-only built-in tools
omitted from code mode: `artifact_create`, `artifact_update`, `artifact_get`,
`artifact_list`, `artifact_link`, `artifact_window`, `artifact_interact`, and
`artifact_delete`. `artifact_interact` handles both headless durable state
updates (`mode: "state"`, working with zero connected clients) and live mounted
browser commands (`mode: "client"`). See [tools](tools.md) and
[permissions](permissions.md) for subjects, pre-execution checks, and
wildcard-immune default-`ask` `artifact_network` authorization.
