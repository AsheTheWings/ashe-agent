# Web client

`packages/web` contains four nested workspace packages: `shared/`
(`@ashe-agent/web-shared`) for wire contracts, `chess/`
(`@ashe-agent/web-chess`) for the first-party Chess domain, Stockfish UCI
engine pool, PNG snapshot compositor, and React board UI, `backend/`
(`@ashe-agent/web-backend`) for the Bun Full BFF web server, and `client/`
(`@ashe-agent/web-client`) for the React browser application. Browser tabs
communicate exclusively with `web/backend` on their own origin: the web
backend serves the built client from one immutable asset root, serves
`/v1/web-state` (protocol version `3`) and `/v1/web/*` natively (including
Artifacts, compiled bundle downloads, Secondary Window state, and authenticated
`/v1/web/chess/*` game/analysis/asset endpoints), connects to
the harness as a persistent Harness Client (`providerId: "ashe-agent-web"`) to
observe sessions and register the `chess-mentor` title, the eight `artifact_*`
tools, and the six scoped `chess_*` tools, and proxies harness
HTTP (`/v1/auth/*`, `/v1/content/*`, `/v1/uploads/*`) and `/v1/ws` WebSocket
connections over loopback to the harness.

## Run, build, and package

```sh
bun run dev:web
```

serves the browser client through Vite on `127.0.0.1` via root
`scripts/dev-web.ts` and unconditionally proxies `/v1` HTTP and WebSocket
traffic to the configured development web backend URL (defaulting to
`http://127.0.0.1:7430`). The browser client resolves all `/v1/*` and
`/v1/ws` endpoints against `window.location.origin`.

`bun run build:web-client` builds only the browser client assets into
`packages/web/dist` (including the pre-bundled curated browser artifact
runtime modules under `/artifact-runtime/` and bundled BSD-3-Clause Chess
assets and notices under `chess-assets/`, `LICENSE-chess-js`, and
`LICENSE-chess-pieces-burnett`) without compiling the backend
binary or requiring a clean commit, so a source-mode web backend can serve
them directly. `web/backend` excludes `/chess-assets/` from unauthenticated
static file serving and serves the catalog and assets exclusively through
authenticated `/v1/web/chess/assets/*`.

`bun run build:web` builds from a clean commit and writes to
`packages/web/dist`: the Vite client at the root, the compiled backend at
`bin/ashe-agent-web`, ordered web migrations under `migrations/`, Chess assets
and notices, and
`revision.txt` at the root. `bun run bundle` packages that directory under
`web/` beside the harness binary and notices. The browser build cannot
import backend sources or server-only inputs.

The web image runs `/app/bin/ashe-agent-web serve` as UID 65532 with
`/app` read-only, native Stockfish 19 at `/usr/local/bin/stockfish` (with its
GPL-3.0 notice and `sf_19` source reference at `/app/LICENSE-stockfish`), and
durable state mounted at the configured state directory. It listens on port
8080 in the reference image and contains no harness, organization state, or
protected credential.

## Backend inputs and state

The web backend is a `webServe` entry point; migrations and dumps use
`webMigrate` and `webDb`. Their inputs come from the same machine-readable
schema and layers as the harness, with Chess and bounded Stockfish UCI inputs
owned by `packages/web/chess` and composed into `packages/web/backend`. The
state directory holds `web.sqlite` and `chess.sqlite`;
the assets and migration directories name the built files explicitly. The
observer credential is a protected file. [Configuration](configuration.md)
owns the layers and [storage](storage.md) owns the database contract.

The backend binds its SQLite file to the first online-validated harness
identity. A different `harnessId` fails closed rather than rebinding or
rewriting state. [Authentication](authentication.md) owns credential
validation, expiry, and renewal.

## Three views

The base URL `/` renders the centered starter composer without creating a
session yet; sending the first message creates the session on the harness and
moves the browser URL to `/sessions/<sessionId>`. Each existing session lives
at `/sessions/<sessionId>`, supporting direct navigation, page reloads, and
browser Back/Forward history (with the backend serving the revalidated SPA
shell for `/` and valid `/sessions/<sessionId>` paths while returning `404`
for unknown paths).

Chat is the default view when opening a session from the sidebar or with
no saved choice; direct URL navigation and cross-session links restore the
session's saved view. When a session has no messages yet, Chat centers a tall starter composer
card with the attach, title, model/effort, and send controls inside its
bottom toolbar. Once messages exist, Chat shows user messages in bubbles,
grouping messages admitted by one turn (with peer-agent messages styled on
a distinct secondary-accent surface with the `AA` mark, sending session ID,
and title header, showing a pointer cursor while `Ctrl` (or `Cmd` on macOS)
is held and navigating to the sending session on `Ctrl+click`/`Cmd+click`,
scrolled to the nearest upward user message in Chat or the exact tool block
in Session and Window snapshots),
and agent output inline with safe GitHub Flavored Markdown
rendering (including inline raster images snapshotted from local or workspace
Markdown `![alt](path)` references and session-scoped `![alt](content://<storedContentId>)`
images with lightbox inspection, where images carrying `metadata.windowTarget`
open that target in the Secondary Window on click alongside a secondary lightbox
zoom button, and an explicit unavailable badge when an image was not
snapshotted), keeping thoughts, tools, developer blocks, continuation marks,
timeline entries, errors, and answered question cards out of the
conversation stream.
Chat messages reveal friendly relative timestamps (`Just now`, `5 mins ago`,
`2 hours ago`, `Yesterday`) on hover/focus with exact date/time tooltips.
Session displays full-width, horizontally padded canonical
semantic blocks (`SYSTEM-MESSAGE`, `DEVELOPER-MESSAGE`—grouping adjoining
components of the same type into labeled `Seed`, `Notification`, and `State`
blocks—`USER-MESSAGE`, `AGENT-MESSAGE` with the `AA`
monogram, `AGENT-THOUGHT`, `AGENT-TOOL`, plus a compact `FORK-POINT` boundary
block on forked sessions separating inherited history from local turns with a
clickable immediate-parent session link that opens the parent session at the
forked turn) separated by horizontal dividers—rendering safe GFM Markdown in
`SYSTEM-MESSAGE`, `DEVELOPER-MESSAGE` (with syntax-highlighted TypeScript code
blocks for Code Mode Catalog signatures and visible harness block delimiters),
`AGENT-THOUGHT`, and `AGENT-MESSAGE` (local and external-agent) while keeping
human `USER-MESSAGE` as plain text, supporting per-block collapse and
per-block-type `Show` / `Collapse` / `Hide` display rules (with independent
`Seed`, `Notification`, and `State` controls under `Developer`, and grouping
external-agent blocks under `Agent`), omitting
empty text-less agent carrier entries, grouping each block's header metadata (including human-readable full date/time and
compact estimated token count with exact tooltips) inline on the left, showing
agent/model identity on agent blocks and on external-agent `AGENT-MESSAGE` blocks
(with the `AA` monogram, user-block title color, and link to the sender session), rendering `AGENT-TOOL` input and result in
equal-height scrollable panes with formatted syntax-colored JSON (expanding
slightly when a payload nearly fits to avoid tiny scrollbars) and semantic
outcome badges, streaming active-turn developer, user, peer-agent, thought,
message, and tool blocks live before commitment, and automatically hydrating
large retained bodies as they enter the viewport. Both Chat and Session open
tail-first from bounded backward semantic pages plus tail event subscription
so large sessions open immediately at the bottom and prepend older history on
scroll-up without jumping. Window snapshots displays the selected
`CheckpointWindowSnapshot` request-input snapshot with the same padded layout,
grouped inline headers (without per-block timestamps or fork/parent indicators),
a single collapsible
`TOOL-DEFINITIONS` block first (collapsed by default), formatted payloads, and
automatic hydration.

Switching from Chat to Session keeps the bottom when Chat is stuck to the
bottom, or anchors Session's scroll position instantly to the focused user
message when Chat is scrolled up, without moving Chat's saved scroll position on
return. Selection-safe `Ctrl+click` (`Cmd+click` on macOS) on an agent message
in Chat or an agent message, thought, or tool block in Session opens the Window
snapshots view at the snapshot that generated it.

Every open session uses a `44px` primary header bar on desktop (`>= 48rem`)
hosting the sidebar toggle (when floating or on mobile), the session title (and
a compact background-less, text-only `fork` link immediately after the title on forked
sessions in Chat and Session views that jumps to the `FORK-POINT` block in
Session), a centered inset `ViewPanel` owned by the active view, the view selector dropdown
(`Chat` and `Session`, displaying `Window snapshots` as the active trigger label
when inspecting a snapshot), and a reserved right-hand slot for
the Secondary Window toggle button so adjacent controls never shift. In the docked composer footer immediately to the right of the title
dropdown, a compact **Window size** progress ring displays current
checkpoint window usage against the trigger budget
(`maxCheckpointWindowSize - reserve`) with the percentage and token ratio
in its tooltip; clicking it opens the latest snapshot in Window snapshots. On narrow
mobile viewports (`< 48rem`), `ViewPanel` drops to a `36px` strip beneath the
primary bar. Whenever actionable alerts, errors, or retryable stops exist
across sessions (including connection/app errors, active and cross-session
abnormal turn stops, execution failures, recoverable/unsupported drafts, and
composer status), `NotificationBar` renders as a conditional `36px` secondary
bar directly below the primary bar (and inside a `44px` primary-styled bar
beside the sidebar toggle on the home screen), aligning its primary action
column and dismiss/bell trailing slot vertically with the header's view
selector and Secondary Window toggle slot. Clicking anywhere on the bar except
its action or dismiss buttons expands a five-entry scrollable list. App errors
appear in `NotificationBar` and never overlay the page.

`ViewPanel` adapts to the active view:

- **Chat:** shows the latest thought summary and
  the latest tool call only when that tool call is newer than the latest
  thought (a new thought takes the full bar, and no `"Working…"` placeholder is
  shown); clicking a preview switches to Session and scrolls its matching block.
- **Session:** centers retained session activity—total, user, and agent
  message counts, tool call count with true `failed` count—and lifetime
  provider-reported input (`R <in>↑`) and output (`W <out>↓`) token counts
  (`754`, `4.7K`, `1.2M`, or `—` when unavailable) plus cache hit percentage
  (`CH <pct>%`) when measurable (with an exact comma-formatted tooltip showing
  input, cached, output, reasoning when reported, model call count, and rewind
  count when non-zero); clicking toggles the Secondary Window's **Insights** tab,
  which presents lifetime **Token usage**, retained **Activity** counts (user,
  agent, and developer messages, thoughts, and tool calls), and per-tool
  counts.
- **Window snapshots:** summarizes the selected snapshot's input token total,
  coverage, a spanning stacked horizontal distribution bar whose hover tooltip
  breaks down **Harness** (System message, Tool definitions, Developer messages,
  Tool results), **Agent output**, and **User messages**, and the snapshot label
  `Window <N> · <time>` (an inline window switcher dropdown when multiple
  checkpoint windows exist, plus a `Latest` reset control when viewing a
  historical snapshot); clicking toggles the **Window snapshots** Secondary
  Window showing **Window breakdown**, **Windows** tabs (when multiple
  checkpoint windows exist), and the timestamped **Snapshots** switcher within
  the selected checkpoint window.

In Chat and Session, the Secondary Window places its tabs directly inside its
`44px` header bar beside the close button (`Title`, `Timelines`, and `Artifacts`
in Chat; `Title`, `Timelines`, `Artifacts`, `Insights`, and `Display` in Session,
defaulting to `Title` with a pending-permission count badge). Opening a session preloads and caches
both **Title** and **Timelines** in client state so tabs render immediately
when opened and refresh in place as events arrive. **Title** displays the
active title's display name, description, preferred settings, configured
instructions rendered as compact Markdown inside a bounded scroll box (with
source badge), pending approval requests, session grants
with per-grant revocation (`session.grants.revoke`) and full reset
(`session.grants.clear`), and resolved effective permission rules.
**Display** (Session view only) hosts Session view UI preferences persisted in
browser storage, including per-block-type `Show` / `Collapse` / `Hide` controls
(`SYSTEM-MESSAGE` and developer `Seed` blocks start collapsed by default;
`Developer` provides a bulk control alongside nested `Seed`, `Notification`,
and `State` controls) and a reset action.
**Timelines** displays the exact agent-visible indexed secondary timelines
and untrimmed primary timeline entries (with a `Created in this window`
divider separating earlier-window entries from current-window entries, or a
centered empty message when none exist). **Artifacts** provides a full-bleed side-by-side viewer for linked
interactive app artifacts (`kind: "app"`), first-party built-in React apps
(`kind: "builtin"` via `BuiltinAppRegistry`), and session PDF documents
(`kind: "document"`), synchronized across every connected browser tab via
`/v1/web-state` and `session_window_state` in `web.sqlite`
([artifacts](artifacts.md)). When an item is open,
it uses the Secondary Window's single `44px` header bar: PDFs show the
middle-truncated filename, zoom controls (`Zoom to fit`, `25%`–`200%`, plus
`Zoom in`/`Zoom out`), download, close-to-picker (`{ isOpen: true,
activeTarget: null }`), expand-to-modal, and Secondary Window toggle
(`{ isOpen: false }`); interactive apps show the middle-truncated title, an
approved-origins badge when `networkAllowlist` is non-empty, reload,
close-to-picker, expand-to-modal, and Secondary Window toggle above an
opaque-origin sandboxed iframe (`sandbox="allow-scripts"`, per-mount CSP
nonce, and rate-limited `postMessage` bridge); built-in apps render directly
without iframe sandboxing. When no item is active, it
shows linked apps and session PDFs together in a picker grid with kind
badges and app unlink/delete actions. Opening a session hydrates linked
artifacts and window state over `/v1/web/*` on connect and reconnect, applies
live state and metadata updates in place without tearing down the iframe,
remounts only on revision or network-allowlist changes, and advertises
`web.artifact.mount` over `/v1/web-state` only while an app iframe is mounted
and ready.

`Alt+I` toggles between Chat and Session (or returns from Window snapshots to
the last non-snapshot view) even when the composer has focus, `Alt+S` toggles the
Secondary Window when the active view provides secondary content, `Ctrl+,` (`Cmd+,` on macOS)
toggles Settings, `Alt+N` opens a new session, and `Escape` closes dialogs, the
Secondary Window, or returns to Chat. Each session remembers its last view in
browser storage and each view's scroll state for the current browser instance:
first visits and direct URL loads open at the bottom, near-bottom positions
re-anchor to the newest bottom on return (including during live streaming),
manual upward scroll immediately disarms auto-scroll, and scrolled-up reading
positions stay fixed while incoming content arrives.

The desktop workspace splits into a resizable sidebar (`264px` default,
clamped `220px`–`420px`, persisted in browser storage, toggling between docked
and hover-floating modes), a **Primary Window**, and an optional right-hand
**Secondary Window** (`36%` default, clamped `24%`–`60%`, persisted in browser
storage, drag-resized with a vertical handle). Mobile uses slide-over drawers
for both the sidebar and the Secondary Window. Non-empty recoverable drafts
from other tabs appear as entries in `NotificationBar`.

## Settings and themes

The sidebar footer opens the Settings dialog, which organizes workspace
configuration into tabs:

- **Appearance:** Light, Dark, or System mode, the warm stock palette,
  six built-in palettes (including **Claude**), custom themes stored in
  browser storage, light/dark half-mixing, JSON import/export, and the
  live custom theme editor. Using a theme paints it immediately and
  remembers the choice in browser storage. New custom themes start from
  canvas and accent seeds that generate a full palette with every color
  role editable, and preview live while restoring the stored theme on
  cancel. Theme choices live only in the browser: blocked storage keeps
  the stock palette for the page, a malformed stored library reads as
  empty, and a missing selected theme falls back to stock.
- **Shortcuts & Input:** While-running `Enter` / `Ctrl+Enter` delivery mapping
  (`Steer` on `Enter` with `Queue` on `Ctrl+Enter`, or swapped), the
  type-to-compose switch, and the fixed workspace keyboard shortcut reference.
- **Session:** Active session metadata (copyable session ID, applied title
  and model, workspace path, fork provenance).

## Composer and recovery

One sticky `InputComposer` overlays the bottom of every view over a soft top
fade, keeping text, attachments (up to 20 per message, added via the file
picker, drag-and-drop, clipboard image/file paste, or pasting non-`@` valid
host or session-workspace paths to supported non-text inputs—staged directly
on the harness via `upload.stagePath`, consuming standalone pasted paths while
leaving `@`-prefixed references and non-attachable paths as text—and rendered as `120×120`
image, page-1 PDF thumbnail, and type-illustrated document cards in a horizontally scrollable
strip with type-based fallback artwork, shimmer pending overlays, and click-to-preview image lightbox / PDF
modal—hydrating the same previews and normal send button when editing a pending input; submitting an immediate idle message while uploads are in flight renders an optimistic user
message in Chat with pulsing local image previews and pulsing or shimmering PDF
tiles without an uploading banner above the composer, while queued or running-turn submissions stay out of Chat until admitted, and sent Chat attachments render
right-aligned above and outside the text bubble in aspect-preserving image and
PDF/file rows), `@` host and workspace path autocomplete (triggered by typing
`@` at input start or after whitespace, browsing absolute `/` and `~/` paths on
any screen and fuzzy-searching the session workspace with basename priority in
sessions, navigating with `↑`/`↓`, drilling into directories with `Tab`/click,
accepting with `Enter` while keeping the leading `@` as text and quoting
whitespace paths as `@"..."`, and dismissing with `Escape`), title (rendered with its
configured display title, e.g. `Untitled`, without an icon), configured
model (listing only configured models, tagging the title's preferred model
or server default with `default`, and treating `No model` strictly as a
client-only empty/unconfigured state that disables Send and Retry until a
configured model is selected), concrete resolved reasoning effort
(configured from each model entry's nested reasoning effort submenu, with a
subtle `default` tag on the model's default effort), and delivery mode while
views change. New sessions on `/` always initialize to `defaultTitle` (or
`untitled`) with that title's `preferredSettings` (falling back to
`defaultModel` and model defaults). Within a session, switching titles back
and forth restores each title's remembered `{ model,
maxCheckpointWindowSize }` settings; switching to an unvisited title applies
its `preferredSettings` when configured or keeps the current settings
otherwise. Manually selecting a different model resets `temperature`,
`reasoningEffort`, and `maxCheckpointWindowSize` to `null`. Send is always
Send; while a turn runs, Stop occupies the right-hand action slot targeting
the observed turn identity when the draft is empty, Send replaces it once a
submission is ready, and `Enter` vs `Ctrl+Enter` (`Cmd+Enter` on macOS) selects Steer or Queue
according to the **Shortcuts & Input** preference (with a split-button
delivery selector beside Send when a submission is ready). When a submission is
ready and no dialog, menu, listbox, or editable field owns focus, `Enter`
(outside interactive controls) and `Ctrl+Enter` / `Cmd+Enter` (outside links)
submit the composer even when the message box is not focused.

An attached `InputComposerBanner` emerges directly from the top edge of
`InputComposer` when open agent questions, pending permission requests, waiting
human inputs, or session notices exist, keeping the row below `InputComposer`
free of badges:
- `AgentQuestion` presents an open question set one question at a time with an
  `<n>/<n>` step indicator, previous/next stepping, toggleable option choices
  with descriptions, and a per-question note input.
- Pending permission requests render inline with **Allow once**, **Always
  allow**, and **Reject** actions.
- `PendingInputQueue` lists harness-backed waiting human inputs (with `Steer`
  pinned above `Queue`, drag/keyboard reordering, inline edit/delete controls,
  a collapsed editing bar while editing in the composer, a `Paused` indicator
  when the queue is frozen after an abnormal stop, and an icon-only `Send now`
  action on every eligible entry). Submitting while a turn is running or the
  queue is non-empty renders an immediate optimistic pending entry until the
  harness event arrives.
- When owner observation reports `canRetry`, the banner shows the abnormal
  stop (`Last turn failed` with `Retry`, or `Last turn cancelled` /
  `Last turn interrupted` with `Resume`), which calls `session.retry` with any
  pending draft selection.

Requests for title, model, or reasoning effort stay local until Send, Retry,
or a rewind. An omitted field inherits the applied selection, and a null
reasoning effort returns to the model default.

Send detaches an immutable snapshot and its submission identity before the
network call. The next draft is committed in the same browser storage
write. Unknown acceptance remains visible in `NotificationBar` and is
reconciled through the harness receipt under the same identity; it is never
replayed as a new submission. A definitely rejected submission can be
restored without overwriting newer active text. Offline Send is disabled,
and the client never builds a durable offline submission queue.

Drafts are partitioned by verified `harnessId`, principal, session, and a
fresh page-load writer identity. Another tab's saved record is an explicit
recovery candidate in `NotificationBar`, never a shared writer slot.
Unsupported saved formats remain in storage and can be exported; no record
is silently deleted. Blocked storage leaves the current in-memory draft
editable with a persistent Not saved locally notice in `NotificationBar`.

Abnormal stops (`failed`, `cancelled`, `interrupted`) also surface in
`NotificationBar` with direct `Retry`/`Resume` actions (and `Open` for other
sessions), alongside pending developer work counts when present. Full
developer content stays in Session.

## History and questions

Rewind, inline edit, and fork controls appear only in Chat and use the
harness-issued history scope. Rewind immediately removes the target turn and
later history and reruns the target turn's original input with any pending
selection. Clicking Edit transforms the user bubble in place with Cancel and
Save controls to edit and rerun. Long user messages fold at 300px
with a bottom fade and an inline Show more / Show less toggle. Sending a
message (or receiving a user-role block—developer, user, or external agent—while
near the bottom in Session) expands elastic room at the bottom so the new block
pins near the top while the response streams beneath it, then hands off to
bottom-tracking once the response fills the viewport. A stale scope
keeps the edit and does not retarget another boundary. A fork opens an
idle Chat view and copies neither the source draft nor synthetic input.

Open questions and permission requests appear in `InputComposerBanner` above the
composer. Every subscribed browser receives live pending actions and can answer
them; settling an action from any authenticated owner connection dismisses the
prompt in other clients. A steering message resolves an open question as
replied-by-message after input acceptance; Queue leaves it open. Plain message
text never approves a permission request.

Session permission grants are managed in the Secondary Window's **Title**
tab, which shows the active title's instructions, preferred settings,
effective rules, and session grants with individual revocation and
confirmed full reset. It does not edit configured permission rules.

## Attention and inbox

The sidebar separates **Working**, **Inbox**, and a collapsible **Filed**
section using authoritative harness activity, eligible pending input,
continuation, and live human-interaction attention. A needs-human
hint never forces a view switch by itself; its indicator opens Chat and
reveals the request. Any connected browser subscribed to the session—or a
stateless CLI invocation—can complete a pending interaction.

Organization supports pin, read/unread, snooze, filing/reopening, and
conditional undo. Drag a session onto the **Filed** section or use the
row menu; organization changes do not cancel input, answer a request, or
alter execution. Explicit mark-unread advances a read generation so
delayed visibility samples cannot clear it. Manual filing requires fresh
quiescence. Inactivity filing defaults to three days and protects pinned,
opted-out, working, attention, and currently snoozed sessions.

Shared state uses a separate authenticated WebSocket with semantic
commands, durable operation receipts, and ordered revisions. A revision gap
reconciles from a snapshot. While shared state is unavailable, cached
organization is labelled stale, new shared mutations are disabled, and an
already-open conversation socket and local drafts continue.

## Content and diagnostics

The client renders typed native content and never evaluates tool-provided
HTML, SVG, Markdown HTML, or code as application markup. Links are plain
text unless a native renderer validates their destination. External images
start as a destination/Load placeholder; only an explicit Load makes a
credential-free, referrer-free HTTP(S) image request, and refusal shows an
error or link.

Browser diagnostics go to the backend's bounded, origin-checked,
authenticated intake. The backend exports only catalogued, bounded records
through its OpenTelemetry pipeline; no message, draft, attachment, token,
or tool payload is accepted. [Telemetry](telemetry.md) owns signal names
and privacy rules.

## Signing in

When a browser already holds a stored refresh token or a pending sign-in
callback, startup keeps a neutral themed boot surface (revealing a
connecting indicator only if restoration takes longer) instead of mounting
the sign-in form; if restoration fails, the sign-in page opens with the
reason. Both interactive sign-in and restoration load the initial model, title, and
session lists before mounting the workspace so the configured default title
and preferred model appear on the first workspace paint.

The sign-in page queries `GET /v1/auth/methods` on its own origin
(proxied by the web backend to the harness)
and offers whichever sign-in methods the server accepts: **Continue with
GitHub**, a development password form, or both. For GitHub sign-in, the tab
keeps its verifier and endpoint in `sessionStorage`, removes the return
fragment before connecting, and exchanges the code once; password sign-in
keeps its verifier in memory and exchanges the returned code directly.
The access token stays in memory; the refresh token stays in this browser
under an endpoint-scoped key. Cross-tab refresh holds a bounded Web Lock.
When Web Locks are unavailable or cannot be acquired, no unlocked refresh
is attempted; recoverable drafts remain and the client asks for explicit
sign-in in a secure context. Revocation is shown as lost authorization,
not as ordinary expiry, and never switches principal automatically.
