---
version: alpha
name: AsheAgent Web Client
description: Compact, accessible agent workspace with a two-bar session header, multi-theme palette library, and three synchronized views.
typography:
  brand-mark:
    fontFamily: Asimovian
    fontWeight: 400
  body:
    fontFamily: Geist Variable
    fontSize: 0.875rem
  input-minimum:
    fontSize: 0.8125rem
spacing:
  sidebar-width: 264px
  header-primary: 44px
  header-preview: 36px
  sidebar-breakpoint: 48rem
  scrollbar-compact: 0.25rem
rounded:
  favicon: 6px
  control: 6px
  card: 12px
  composer: 14px
  pill: 9999px
omitted:
  - section: colors
    reason: Exact stock tokens and the built-in multi-theme library are specified in Colors prose and packages/web/client/src/app/theme/palettes.ts.
  - section: components
    reason: Primitives come from shadcn/ui (Base UI, base-nova style) and AI Elements patterns documented in Components prose.
---

# AsheAgent Web Client Design System

## Overview

AsheAgent's built-in web client is an all-day agent workspace for running,
steering, and inspecting durable sessions. It favors compact, scannable
density, clear separation between conversation and inspection views, and
native `shadcn/ui` (`@base-ui/react`) primitives over hand-rolled HTML controls.

## Colors

### Stock Palette & Multi-Theme Architecture

The default stock palette (`System stock`) uses warm, low-glare surfaces
instead of stark pure white or pure black:

- **Light (`color-scheme: light`):** Paper background (`#f8f7f3`), warm
  sidebar (`#efeee8`), raised cards (`#fffefa`), secondary surface (`#efede6`),
  accent hover (`#eae6dc`), hairline borders (`#e1ddd3`), input borders
  (`#cfc9bc`), deep warm ink (`#292721`), muted ink (`#69665d`), terracotta
  accent (`#9c462e`, foreground `#fff9f5`, ring `#ad543b`, tint `#f2e4da`),
  and semantic status tokens (`--destructive`, `--destructive-foreground`,
  `--positive`, `--positive-background`, `--warning`, `--warning-background`,
  `--scrollbar-border`).
- **Dark (`color-scheme: dark`):** Charcoal background (`#211f1b`), sidebar
  (`#282622`), raised cards (`#2a2823`), secondary (`#35312a`), accent
  (`#403a31`), borders (`#423c33`), input borders (`#5a5144`), parchment text
  (`#eeeae2`), muted text (`#b9b1a3`), and lifted terracotta accent (`#e5a186`,
  foreground `#2c2019`, tint `#49342c`).

On top of the stock palette, AsheAgent provides a browser-stored theme library
(`Claude`, `T3 Chat`, `Grove`, `Ocean`, `Ember`, `Iris`, custom themes,
light/dark mix, and live preview editor) inside **Settings → Appearance**. Named
themes paint the same semantic CSS variables atomically (`.no-transitions`).
Never hardcode palette-specific Tailwind classes (`bg-red-50`, `text-red-900`,
`bg-black/20`) in workspace components.

Never rely on color alone for session or execution status: pair semantic color
with explicit labels or icons (`Working`, `Needs you`, `Filed`, `Unread`).

## Typography

- **UI & prose:** `Geist Variable` self-hosted via `@fontsource-variable/geist`.
- **Brand mark:** `Asimovian` self-hosted via `@fontsource/asimovian` for the
  standalone `AA` monogram across the sidebar header, empty workspace, and
  sign-in card; `"AsheAgent"` appears as the browser document `<title>`.
- **Inputs & textareas:** At least `0.8125rem` (`13px`) including placeholders.
- **Counters & metadata:** Use `tabular-nums` or monospace for token counts,
  byte lengths, timestamps, and identifiers so changing counts never shift
  adjacent controls.

## Layout

### Workspace Shell: Sidebar, Primary Window & Secondary Window

- **Desktop (`>= 48rem`):** A resizable conversation sidebar (`264px` default,
  clamped `220px`–`420px`, persisted in browser storage, `var(--sidebar)`, right
  border with a `12px` drag-resize hit strip and `2px` hover/drag highlight)
  toggles via the landscape left-rail pane icon between **docked** (shifts the
  workspace) and **floating** (overlays on left-edge or toggle hover). The
  sidebar separates sessions into **Working**, **Inbox**, and a collapsible
  **Filed** section (also a drag-and-drop filing target) above a sticky bottom
  tray holding **Settings** and **Sign out**.
- **Primary & Secondary Windows:** To the right of the sidebar, the workspace
  splits into a **Primary Window** (hosting the active session header, view, and
  composer) and an optional right-hand **Secondary Window** (`36%` default,
  clamped `24%`–`60%`, persisted in browser storage, separated by the same
  vertical drag-resize handle). The mirrored right-rail toggle icon (`Alt+S`)
  appears whenever a session is open: Chat and Session share the **Session inspector** Secondary Window (placing
**Title**, **Timelines**, and **Artifacts** tabs directly in its `44px` header bar in Chat,
plus **Insights** and **Display** in Session, defaulting to **Title** and preloaded on
session open; **Title** renders configured instructions as compact Markdown inside a
bounded scroll area (`max-h-64`) with plain uppercase section headings (`Instructions`,
`Permissions`); **Display** hosts Session view UI preferences including per-block-type
`Show` / `Collapse` / `Hide` controls persisted in browser storage (with `SYSTEM-MESSAGE`
and developer `Seed` blocks collapsed by default, and nested `Seed`, `Notification`, and
`State` controls under a bulk `Developer` row); when an artifact is open, **Artifacts** replaces the Secondary
Window's `44px` header bar with a single unified Claude-style artifact header
(middle-truncated filename, Zoom menu, Download, Close to return to the
Artifacts picker and normal tabs header, Expand to modal, and the Secondary
Window toggle) above edge-to-edge PDF pages, and displays a thumbnail-card
artifact picker when none is selected), while **Window snapshots** displays the snapshot breakdown
and checkpoint window/snapshot switcher; clicking the Session or Window
snapshots `ViewPanel` toggles the Secondary Window. When open on desktop, the toggle button moves into the
  Secondary Window's `44px` header while the Primary Window header keeps a
  fixed slot reserved so adjacent controls never shift horizontally.
- **Mobile (`< 48rem`):** The sidebar opens as a left `Sheet` drawer and the
  Secondary Window opens as a right `Sheet` drawer so the primary view uses the
  full viewport width.

### Primary Workspace Header, `ViewPanel` & `NotificationBar`

Every active session keeps a `44px` primary header bar on desktop (`>= 48rem`)
hosting the sidebar toggle (when floating or on mobile), the session title (plus
a compact background-less, text-only `fork` link immediately after the title on forked
sessions in Chat and Session views that jumps to the Session fork-point block),
a centered inset **`ViewPanel`** slot owned by the active view, the **View**
selector dropdown (`Chat` and `Session`, displaying `Window snapshots` as the
active label when inspecting a snapshot), and the reserved Secondary Window
toggle slot. On narrow mobile viewports (`< 48rem`), `ViewPanel` drops to a
compact `36px` strip below the primary bar.

- **`NotificationBar` secondary bar:** Whenever actionable alerts, errors,
  or user-action items exist across sessions (including connection/app errors,
  abnormal stops, pending permissions/questions, execution failures, and
  recoverable/unsupported drafts), `NotificationBar` renders as a `36px`
  secondary bar directly below the primary bar showing the latest entry,
  aligning its primary action column and dismiss/bell trailing slot vertically
  with the header's View selector and Secondary Window toggle slot; clicking
  anywhere on the bar outside its action or dismiss buttons expands a 5-row
  scrollable list (`max-h-[185px]`) with per-entry actions and dismiss (`X`)
  controls. App errors always appear in this bar and never overlay the page.
  When no notifications are active, the bar is omitted.
- **Token formatting & tooltips:** Token counts render as compact unitless
  numbers below `1,000` (`754`, `~120`) and `K`/`M` at or above `1,000` (`4.7K`,
  `79.1K`, `1.2M`), paired with first-class themed `Tooltip` overlays
  (`bg-popover`, `text-popover-foreground`, subtle hairline border, no arrow)
  giving exact counts and descriptions across the workspace.
- **`ViewPanel` by view:**
  - **Chat:** Compact activity preview (latest thought summary, paired with the latest
    tool call only when the tool call is newer than the latest thought; a new
    thought takes the full bar, persistent when idle, with no `"Working…"`
    placeholder).
  - **Session:** Centered compact session insights (total/user/agent messages,
    tool call count with true `failed` count, lifetime provider-reported
    `R <in>↑` / `W <out>↓` token counts and `CH <pct>%` cache hit percentage
    when measurable, plus exact tooltip totals); clicking toggles the shared
    **Session inspector** Secondary Window (**Title**, **Timelines**,
    **Artifacts**, **Insights** with lifetime **Token usage**, retained
    **Activity**, and tool counts, and **Display** tabs).
  - **Window snapshots:** Input-only compact token count, a full-width stacked
    horizontal distribution bar with a hover tooltip summarizing **Harness**
    (System message, Tool definitions, Developer messages, Tool results), **Agent
    output**, and **User messages**, and the snapshot label `Window <N> ·
    <time>` (plus a `Latest` reset control when viewing a historical snapshot);
    clicking toggles the **Window snapshots** Secondary Window showing **Window
    breakdown** (`est. · ~4 chars/token`), **Windows** tabs when multiple
    windows exist, the stacked horizontal bar and 3-group breakdown, and the
    timestamped snapshot switcher.

### Inspection Views, Timestamps & Cross-View Navigation

Session and Window snapshots render full-width, horizontally padded blocks
(`SYSTEM-MESSAGE`, `DEVELOPER-MESSAGE`, `USER-MESSAGE`, `AGENT-MESSAGE` with
the `AA` brand monogram icon, `AGENT-THOUGHT`, `AGENT-TOOL`, plus a compact
`FORK-POINT` boundary block in Session on forked sessions separating inherited
history from local turns with a clickable parent session link that navigates to
the parent session's forked turn) separated by horizontal hairline dividers
(`divide-y`) without card backgrounds. Session renders `SYSTEM-MESSAGE`,
`DEVELOPER-MESSAGE` (grouped by component type with `Seed`, `Notification`, or `State`
header subtitles, including fenced, syntax-highlighted TypeScript code blocks
for Code Mode Catalog signatures and visible harness block delimiters),
`AGENT-THOUGHT`, and `AGENT-MESSAGE` (local and external-agent) as safe compact
GFM Markdown while keeping human `USER-MESSAGE` as plain text; every Session
block is individually collapsible via `Collapsible` and honors per-block-type
`Show` / `Collapse` / `Hide` rules configured in **Secondary Window → Display**
(including independent `Seed`, `Notification`, and `State` rules under `Developer`,
and grouping external-agent blocks under `Agent`).
Window snapshots omits fork/parent
indicators and keeps raw text payloads so every block reflects the model-facing request payload. Every block
groups its header details together inline on the left (icon, kind label,
tool/component metadata, author/model identity where applicable, and compact
token estimate with exact tooltips) for single-glance lookup. Session blocks include a human-readable full
date and time in the header; Window snapshots blocks omit per-block timestamps
(snapshot timing lives in the Window snapshots header). Chat messages reveal
friendly relative timestamps (`Just now`, `5 mins ago`, `2 hours ago`,
`Yesterday`) on hover/focus alongside message actions, with full date/time on
tooltip. Switching from Chat to Session keeps the bottom when Chat is at the bottom, or
anchors Session's scroll position instantly to the focused user message in Chat
when scrolled up, without moving Chat's saved scroll position on return.
Session also streams active-turn developer, user, peer-agent, thought, message,
and tool blocks live before commitment, and pins new user-role blocks
(developer, human user, and external agent) near the top with elastic bottom
room when submitted or arriving near the bottom. Selection-safe `Ctrl+click` (`Cmd+click` on macOS) on an
agent message in Chat or an agent message, thought, or tool block in Session
jumps directly to the Window snapshots entry that generated it. In Window
snapshots, `TOOL-DEFINITIONS` is always the first block and the only collapsible
block (collapsed by default via `Collapsible`); every other block stays
expanded, maximizing scannable width for traces, developer components
(including foreign-owner transcripts), diffs, and cleared tool results while
omitting empty text-less agent carrier entries. `DEVELOPER-MESSAGE`,
`SYSTEM-MESSAGE`, and human `USER-MESSAGE` headers omit agent/model identity;
external-agent `AGENT-MESSAGE` headers use the user-block title color (`text-brand`)
with the `AA` brand monogram, sending agent's identity, and session link. `AGENT-TOOL` merges kind, tool name,
colored outcome badge (`success`, `failed`, `running`), and right-aligned agent
identity onto one header row above Codex-style rendered tool views with a
`Rendered` / `Raw` toggle (raw mode uses equal-height `208px` baseline panes,
expanding up to `288px` when content nearly fits, with formatted
theme-tokenized JSON). Large page-omitted bodies hydrate automatically as they
enter the viewport. Chat keeps a centered prose column (`max-w-3xl`) with
right-aligned user bubbles (using the secondary-accent surface with the `AA`
mark, sending session ID, and agent title header for peer-agent messages;
holding `Ctrl`/`Cmd` switches to a pointer cursor and `Ctrl+click`/`Cmd+click`
navigates to the sending session, scrolling to the nearest upward user message
in Chat or the exact tool block in Session and Window snapshots) and no inline
thought, tool, continuation, or error blocks.

### Settings Dialog

All workspace configuration lives in one extensible **Settings** dialog opened
from the sidebar footer (`Ctrl+,` / `Cmd+,`):

- **Appearance:** Light/Dark/System mode, built-in and custom theme library
  (including `--brand` and `--secondary-accent` tokens), light/dark
  half-mixing, import/export, and the live custom theme editor.
- **Shortcuts & Input:** While-running `Enter` / `Ctrl+Enter` delivery mapping
  (`Steer` vs `Queue`), type-to-compose behavior, and fixed workspace shortcut
  reference (`Alt+I`, `Alt+S`, `Ctrl+,`/`Cmd+,`, `Alt+N`, `Escape`).
- **Session:** Active session metadata (copyable session ID, applied title
  and model, workspace path, fork provenance).

### Scrollbars

Drive scrollbar tint from `--scrollbar-border` (`30 3.3% 11.8%` light;
`51 16.5% 84.5%` dark) using standard `scrollbar-width: thin` on both
`.scrollbar-main` (with `scrollbar-gutter: stable`, extending beneath the
overlaid two-bar workspace header) and `.scrollbar-compact` (inner scroll
regions such as the sidebar list, notifications drawer, edit box, and
multiline composer).

## Elevation & Depth

Use subtle borders and surface contrast (`background` vs. `sidebar` vs. `card`
vs. `muted`) rather than heavy drop shadows. Reserve shadows for floating
overlays (`Dialog`, `AlertDialog`, `DropdownMenu`, `Select`, `Popover`,
`Sheet`, `Toaster`).

## Shapes

- `6px`: browser tab favicon box (`32×32` viewBox), compact buttons, inputs,
  and navigation rows.
- `12px`: dialogs, alerts, tool cards, reasoning blocks, and metric cards.
- `14px`: unified composer card.
- `9999px`: status pills, attachment chips, and compact scrollbar thumbs.

## Motion & Micro-interaction

Use motion only to clarify state transitions (collapsible panels, live
thinking shimmer, spinner on running tools/sessions). Respect
`prefers-reduced-motion`. Keep scroll position stable across view switches and
incoming updates when the user has scrolled up.

## Voice & Content Strategy

- Use clear, user-facing labels: **Title** (for title selection),
  **Model**, **Reasoning effort**, **File** / **Reopen** (for session
  filing), **Send**, **Stop**, **Retry** / **Resume**.
- Show applied vs. requested selection differences only when the draft differs
  from the applied session state rather than printing raw internal IDs on every
  idle screen.
- Omit transient `"Sending…"` and `"Sent."` confirmations; surface only
  actionable errors, rejections, or waiting follow-up inputs with a recovery
  action where available.

## Components

- **Primitives:** Use `shadcn/ui` (`@base-ui/react`) components in
  `packages/web/client/src/components/ui/` (`Button`, `Select`, `Tabs`, `Dialog`,
  `AlertDialog`, `Sheet`, `DropdownMenu`, `Collapsible`, `Popover`, `Switch`,
  `Checkbox`, `Input`, `Textarea`, `Table`, `Badge`, `Tooltip`, `Kbd`, `Alert`,
  `Card`, `Separator`) and `lucide-react` icons. Never use `window.confirm()`,
  `window.alert()`, or unstyled `<select>` / `<details>` elements. Selected-option
  checkmarks across both `Select` and `DropdownMenu` use `--ring` (`text-ring!`)
  so active selections share one consistent indicator style.
- **Conversation & Markdown:** Render assistant text with GFM Markdown
  (`react-markdown` + `remark-gfm`) and user text as whitespace-preserving plain
  text without evaluating raw HTML or SVG; validate link schemes
  (`http:`/`https:`) and keep external images behind explicit consent
  placeholders. Fold long user messages past `300px` with a bottom fade and a
  `Show more` / `Show less` toggle. Reveal secondary user message actions
  (**Rewind**, **Edit**, **Fork**, **Copy**) cleanly on hover/focus; **Edit**
  switches the user bubble into an in-place editor with `Cancel` and `Save`.
  On send, expand elastic bottom space so the sent user bubble pins near the
  top of the viewport while the assistant response streams.
- **Composer (`InputComposer` & `InputComposerBanner`):** On `/` (before any
  session exists; created on first send) and on an empty session in Chat, a
  vertically centered starter card (`16px` radius, spacious multi-line input,
  internal bottom toolbar with `+` attach, title selector without an icon,
  Model + concrete Reasoning Effort menu, and primary Send arrow) sits
  beneath the `AA` mark and `"Start a conversation"` heading. Once conversation
  history exists (or on Session and Window snapshots views), a sticky bottom
  overlay card (`14px` radius, hairline ring and soft shadow with hover/focus
  elevation) rests over a 40px eased page fade. When open agent questions,
  pending permission requests, waiting human inputs, or abnormal-stop session
  notices (`Retry`/`Resume`) exist,
  `InputComposerBanner` (hosting `AgentQuestion`—shown one question at a time
  with `<n>/<n>` stepping—embedded permission rows, `PendingInputQueue`, and the
  notice row) emerges flush from the top edge of `InputComposer` inside its
  corner radius, keeping the row below `InputComposer` free of badges.
  `InputComposer` starts as a single `44px` row (`+` attach,
  input, ghost return-arrow Send; while a turn runs, a borderless
  rounded-square Stop occupies the action slot when empty and switches to a
  Send split-button when a submission is ready; `Enter` and `Ctrl+Enter`
  (`Cmd+Enter` on macOS) also submit a ready draft when focus is outside the
  composer, without interrupting open dialogs, menus, editable fields, or
  focused interactive controls) and transitions into a
  full-width scrollable multi-line editor with a bottom action row when lines
  wrap or attachments are added. Image, PDF, and document attachments render as
  `120×120px` cards in a horizontally scrollable strip (up to 20 per message)
  with edge fades, type-based fallback artwork, shimmer pending overlays, page-1 PDF thumbnails with a
  floating `PDF` badge, click-to-preview image lightbox and PDF modal, and
  hover remove buttons (editing a pending input reuses the same composer Send
  button and hydrated attachment previews). Submitting an immediate idle message
  while uploads are still in flight renders
  an optimistic user message in Chat (pulsing local images and pulsing or
  shimmering PDF tiles) with no uploading status banner above the composer,
  while queued or running-turn submissions wait in `PendingInputQueue` instead. Sent user attachments in Chat sit right-aligned above and outside
  the text bubble in separate wrapping rows for images (`480×320px` max when
  single, `min(240px, 50% - 4px) × 160px` max when multiple, `120×120px`
  minimum, preserving aspect ratio) and PDF/file cards (clicking a sent PDF
  opens it in **Secondary Window → Artifacts**). The centered image lightbox
  places Close and Download actions beside the image's top-right edge with the
  filename below. A quiet footer row below holds the title selector
  (no icon), the percentage-colored **Window size** ring (tooltip showing
  `Window size <pct>% · <current> / <triggerBudget>`; clicking jumps to the
  latest Window snapshot), and a combined Model + concrete Reasoning Effort menu
  that opens each model's reasoning effort choices in a nested hover submenu.
- **Data visualization:** Use a segmented horizontal semantic distribution bar
  (`--chart-1`–`--chart-5`, `--primary`) in the Window snapshots `ViewPanel`
  and Secondary Window to visualize token distribution across **Harness**,
  **Agent output**, and **User messages**, paired with compact unitless /
  `K` / `M` counters and exact tooltips throughout.

## Do's and Don'ts

- Keep the two-bar header clean and constant; put configuration in Settings.
- Use `AlertDialog` for destructive confirmations (clearing permission grants,
  deleting custom themes); rewind runs directly without a confirmation dialog.
- Preserve all security and recovery invariants: no untrusted HTML/SVG
  execution, consent-gated external images, local draft durability, and
  explicit multi-tab draft recovery.
