# Model context

This page explains what each model call of a turn carries, how a
session's conversation reaches the model, and when the turn loop records
it.

Canonical semantic history is independent of every request projection.
Matching title/model ownership can replay compatible native provider
state; other ownership renders as attributed developer transcripts.
Clearing, compaction, checkpoint seeds, transcripts, placeholders, and
media lowering are transformations over retained content. They never
rewrite the canonical entries or create a second conversation authority.

## Checkpoint windows

A session's model context is its current checkpoint window: the harness
instructions and a list of items. An item is a developer component, a
user message, an assistant message, or a tool result. A session's first
checkpoint window is built when the session is created: its harness
instructions, from `packages/harness/src/context/prompts/harness.md`, and its
seed, the developer components that open it. Each checkpoint window also
retains its harness instructions as a canonical `system-message` semantic
entry, referenced by each snapshot's leading `system-message`
item.
Every model call of a turn sends the whole window, rendered for the
turn's model. A context management workflow builds each later checkpoint window, as
[later checkpoint windows](#later-checkpoint-windows) explains.

Creation fails, naming what is too large, its estimated tokens, and its
allowance, when the harness instructions, a seed component, or the tool
definitions the session is offered exceed their allowance. The shared
`ashe-agent-estimator` counts text at four characters per token and
structured input as canonical JSON; [content](content.md#measurements)
owns media allowances and partial coverage. Configured image and PDF
allowances flow through item, boundary, clearing, and pre-call estimates, and
the same structured estimator measures tool definitions. The allowances live
in `packages/harness/src/context/constants.ts`. Creation also fails, naming
the file and the reason, when the session's chosen user instructions
file exists but cannot be read.

## The turn loop

A turn runs as a loop in its own Effect fiber, with no step limit. Each
step is a model call, then the tool calls it made, one after another in
the order the model made them. A step boundary comes after the results
of a step's tool calls and after a reply without tool calls. At a complete
step, a waiting steering UserMessage or independently triggering
notification ends that AgentTurn and is admitted as the next UserTurn;
[sessions](sessions.md#input) owns the lane rules. After a reply without
tool calls, the turn ends when nothing is eligible; a plain reject also
ends it.

The loop records the conversation as it goes. An assistant message is
committed as an item in one transaction with the events that end its
model call's streams, each tool result with its `TOOL_CALL_RESULT` event,
and each user message with its `INPUT_RECEIVED` event. A model call that
the provider fails as exceeding the context window reaches the
[context limit](#the-context-limit).

Before each model call, the loop checks the definitions of the tools
offered now against their allowance; over it, such as after an MCP
server's tools arrive, the call is not sent, and the turn fails with an
error event naming the tool definitions, their estimated tokens, and the
allowance.

The loop receives the fiber's `AbortSignal`. A cancel interrupts the
fiber, which aborts the running model call and tool call, ends the open
text, reasoning, and tool call streams, and gives every tool call of the
turn without a result a canceled result saying whether it had started.
A turn that fails gives each of its tool calls without a result a failed
result the same way. At server start, each tool call of a turn left
running without a result gets an interrupted result, in one transaction
with the turn's `RUN_INTERRUPTED` event. A result is recorded as an item
for each call a committed assistant message holds; a call that a model
call streamed before it failed or was canceled gets its result event
only, since the model never receives that call.

## Model calls

Model calls use the OpenAI Responses API at the base URL of the turn's
model's provider, with that provider's API key and its own id of the
model, through LangChain's `ChatOpenAI`. Each call asks the provider not to store it, so it carries
its whole input, and requests reasoning with its encrypted content, so
later calls of the same model can send that reasoning back. Every call
sets `instructions` to the fixed line `You're a helpful assistant.`.

A call to a model that lists reasoning efforts sends the `reasoning`
field with `summary: "auto"` and, when one resolves, the `effort`: the
turn's selected `model.reasoningEffort`, else the model entry's configured
effort. A call to a model without reasoning efforts sends no `reasoning`
field. A call sends a temperature only to a model that accepts one: the
turn's selected `model.temperature`, else the model entry's setting.

[Configuration](configuration.md) explains the model entries.

Current user attachments are projected for the selected model's declared
image and native PDF capabilities: native-PDF models receive at most the
first configured PDF page window, vision-only models receive bounded page images
only for that window, and text-only models reject PDFs. Each projected user
message with attachments is followed by a synthesized `# User Attachments`
developer component; foreign-owner turns keep `<Transcript>` verbatim and
append a synthesized `# Retained Attachments` developer component outside it
describing what was loaded or omitted for the active model.
[Content](content.md) owns the routing, derived representations, and failure
behavior.

Each model call records its request payload and semantic
`CheckpointWindowSnapshot` (ordered `system-message`, `developer-message`,
`user-message`, `agent-thought`, `agent-message`, and `agent-tool` items plus
offered tool definitions). Adjoining developer components that form one
`<developer>` block appear as one `developer-message` item holding its ordered
`parts` (persisted `entry` references and synthesized `component` parts for
foreign-owner `transcript` and call-time `attachments` briefs), while the fixed
one-line provider `instructions` field and auxiliary calls stay internal to
harness wire storage.
Only a successfully committed session call's snapshot is exposed to clients; a
failed, cancelled, or interrupted attempt cannot replace the last successful
snapshot. Every completed session model call must report provider input and
output token usage; a response that omits token usage is discarded uncommitted
and fails the turn with `missing_usage`. A measurement names its purpose,
execution or analysis, and the representation identities of its instructions,
messages, attachments, and tool definitions. Opaque encrypted or signed
provider reasoning replay state contributes unavailable coverage, while
plaintext-only reasoning items are measured directly. Provider input, output,
total, reasoning, and cached token usage are persisted separately on the model
call.

When adjoining developer components or user messages become one provider
message, that message's measurement names every source representation. The
measurement also names the digest of the complete rendered provider message,
the harness system block, and every projected attachment, page, or result
representation. Current and same-model result media names its raw content
representations as well. Internal media metadata is known coverage rather than
opaque provider state. The instruction representation is attached to the
initial system input. This keeps the measured message aligned with the recorded
model-facing groups rather than the order in which those groups were assembled.

The server does not pass dependency-library environment variables into the
turn loop: `serve` removes them after resolving its own inputs, so the
libraries cannot take configuration or tracing settings from them.

## Blocks

The conversation reaches the model in tagged blocks inside user inputs,
each standing for an identity:

- `<system>` holds the checkpoint window's harness instructions, which
  nothing in a session changes.
- `<developer>` holds a developer message: one or more adjoining
  developer components, each under its own `#` heading.
- `<user>` holds one user message.

The first user input of every call opens with the `<system>` block. Each
run of consecutive items that are developer components or user messages
forms one user input, in which adjoining components form one
`<developer>` block. Assistant messages, tool calls, and their results use
the Responses API's message, function call, and function call output
items, never blocks.

The server escapes each literal `<system>`, `</system>`, `<developer>`,
`</developer>`, `<user>`, and `</user>` in the text it places in a
`<developer>` or `<user>` block as `&lt;…>`, so only the server opens and closes blocks. Headings
inside user instructions and catalogs are lowered one level, so they sit
below their component's heading.

A tool result's images reach the model as images only when the turn's
model takes image input; otherwise each becomes `[image: <path>]`.

## Developer components

A developer component is typed by how it is injected:

- A seed component is rendered when a checkpoint window is built: the
  user instructions, the skill catalog, the code mode catalog, the shared
  memory snapshot (`# Memory`), and the session facts, in that order, each left
  out when it has no content. `# Memory` is omitted when the `memory`
  permission is wholly denied; otherwise it is filtered per file against the
  session's `memory` rules (omitting any file whose `read:<name>` evaluates to
  `deny` and inlining `memory/user.md` and `memory/memory.md` bodies only when
  their `read:<name>` evaluates to `allow`) and frozen at checkpoint window open
  (preserving prompt cache stability across turns in the window) with full
  allowed non-empty `memory/user.md` and `memory/memory.md` bodies plus a
  one-line catalog of non-denied custom `memory/<domain>.md` files. Shared
  memory writes validate that the unfiltered `# Memory` seed stays within its
  5,000-token allowance before committing. The session facts give the
  session id, the agent's display title, the server's date in its own time zone
  and the user's date in the configured user time zone, UTC by default, and no
  path.
- A state component rides on a delivery of user messages or notification
  components, and never starts a turn.
- A notification component, such as the one a rewind queues, starts the
  next UserTurn at a complete step, or starts a turn in an idle session.
  Scratch lost and timelines restored components report a lost
  scratch target and a republished timelines generation; a rewind or fork
  whose kept history predates such a report queues it again, without the
  timelines paths.

Each delivery reconciles the sources the components describe: for each
of the user instructions, the skill catalog, the code mode catalog, the
session identity, and the dates whose current state differs from the
state the checkpoint window knows, it yields one state component. The
known state is the one the window's latest kept component of that source
established. A delivery keeps its notification components and user
messages in arrival order and places its state components before its
first user message. [Sessions](sessions.md) explains how deliveries
reach a turn.

- User instructions are compared by file metadata first and by SHA-256
  only when the metadata differs. A change within the same file arrives
  as one unified diff; a switch between the title file and the global
  file, either way, arrives as the new source's full text. A chosen file
  that exists but cannot be read yields a `SESSION_ERROR` event naming
  it, and the known instructions stay.
- A changed catalog arrives as it stands now. A catalog over its
  allowance yields a `SESSION_ERROR` event instead, and the known catalog
  stays.
- Changed dates arrive as the server's and the user's dates with their
  time zones.
- The session facts also establish the session's scratch and timelines
  restore generations, and each scratch lost or timelines restored component
  the generation it reports.
- A different session id, as in a fork, arrives as the fork component,
  which names the source and the new session.

The server keeps each version of the user instructions a component
establishes in its content store, by SHA-256, so the next diff has the
text it starts from.

## Other models' turns

Each turn runs every model call with the model selected when it started.
A call sends the items that model's turns made, and those of no turn,
such as the seed, as ordinary messages and items. Each run of consecutive items other models' turns made becomes one
transcript component in the surrounding developer block: it holds each user
message as a `<user>` block, each reply as an
`<agent model_id="…"[ model_reasoning_effort="…"]>` block (omitting
`model_reasoning_effort` when null and omitting temperature), each tool
call and result as `<tool_call>` and `<tool_result>` blocks, and each
developer component as a nested `<developer>` block. A transcript leaves
out the other model's reasoning and shows each image a tool result
carried as `[image: <path>]`. Switching back to a model sends its items
as ordinary messages again.
Seed components, the session checkpoint included, are never part of a
transcript component.

## Sizes

Each turn has a max checkpoint window size (`maxCheckpointWindowSize`),
which [configuration](configuration.md) explains with the working margin
it must leave. The harness seed has allowances in
estimated tokens: 4,000 for the harness instructions, 12,000 for the user
instructions, 4,000 each for the skill and code mode catalogs, 5,000 for the
shared memory snapshot, 1,000 for the session facts, and 76,000 for the session
checkpoint, of which 60,000 are its timelines allowance and 16,000 its recent
transcript allowance. The tool definitions a model call offers, names,
descriptions, and parameter schemas, have an allowance of 10,000. The reserve,
40,000, is the part of `maxCheckpointWindowSize` whose shortfall starts the
context management workflow. Each image in a call's input is estimated at 1,500
tokens by default; a native PDF is estimated at 2,000 with provider page
expansion recorded as unavailable coverage.

Before each model call, the harness computes the current `checkpointWindowSize`
by anchoring on the latest trusted committed same-model call in the active
checkpoint window (`providerInputTokens + providerOutputTokens +
round(estimatedDeltaItems * calibrationRatio)`). Isolated single-call provider
input spikes that jump past the prior anchor's usage plus added items are
ignored until confirmed by a consecutive call. After clearing, the harness
scales `knownSubtotal` by the window's median observed
`providerInput / estimatedInput` calibration ratio (clamped to `1..2`), falling
back to unscaled `knownSubtotal` when no same-model anchor exists.

## Timelines

A session's primary timeline is its entries, numbered from 1 in one
sequence across their kinds. The agent appends `open`, `done`,
`decision`, and `problem` entries; the harness writes `compaction`,
`research`, `answer`, and `handoff` entries. Secondary timelines are the
files in `timelines/` that hold entries trimmed from the primary timeline;
the timelines are both.

An entry renders as one block: its header line, such as `[OPEN #3]`,
then each field as `<Field>: <value>` on its own line, or for a
compaction or handoff entry its text. A line of an entry's text that
reads as a header gets a leading backslash, so only header lines start
entries. A `done` entry restates each entry it resolves on a line such
as `Resolves: #3 [OPEN] Write the parser`.

`context_append` appends 1 to 16 entries. Each text field holds 1 to 280
Unicode code points on one line, and a `done` entry's optional
`resolves` lists 1 to 16 open or problem entries of the session that no
kept `done` entry resolves and no other `resolves` of the call names. A
call with an invalid entry appends none and names every problem; its
result is otherwise the entries as recorded. An open item is an `open`
or `problem` entry no `done` entry resolves, so a rewind that removes a
`done` entry reopens what it resolved. `context_get_open_items` lists
the open items oldest first, each marked as in the primary timeline or
trimmed. Neither tool is permission-checked.

Each entry emits a `TIMELINE_ENTRY` event. Entries reach the model in
tool results, in a session checkpoint, and in a timelines trimmed
component.

## Questions

`context_ask_question` shows the user 1 to 3 questions, each with an
`id`, a `header` of at most 20 characters, a `question` of at most 240,
and 2 or 3 options of a `label` of 1 to 60 characters and a
`description` of 1 to 120. A call may carry `feedback` of 1 to 2,000
characters, the agent's response to the answers of its previous call;
a session that has asked no questions refuses it. The call is decided
under the `context_ask_question` permission and emits `QUESTIONS_ASKED`.
It then waits through the session-owned `questions.answer` action, whose
result carries each question's answer: an option's label, a note of 1 to
2,000 characters, both, or neither, which skips it. The server surfaces the
pending action in `session.observe().pendingActions`, sends `action.execute`
to every capable session subscriber (including late subscribers), keeps it
alive across client disconnects, and accepts one valid completion via
`action.complete` from any authenticated owner connection. The wait counts
toward the shared elapsed tool budget; no separate question timeout applies.

The first valid completion settles the question set with a tool-side
`QUESTIONS_ANSWERED` observation. Each answered question becomes an `answer`
entry holding `Question`, `Selection` as the label and its description
joined by `: `, and `UserNote`. The call's result holds those entries and
a `Skipped:` line naming each skipped question.

Any authenticated owner client may complete a waiting call with the
`repliedByMessage` result when the user sends a steering message. That
message remains ordinary input and joins the next UserTurn; the server
does not infer completion from steering, and queued input leaves the
action open. A cancel, timeout, or server stop cancels the
action and ends the call without entries. Context management refuses the
call. The broker itself does not validate question semantics; the tool
validates the argument and answer domains before writing timeline state.

## Compaction entries

A compaction entry summarizes the dialogue of a checkpoint window: its human
user messages, direct and final subscribed external agent messages, and this
session's agent messages in order, leaving out seed components, other developer
components, tool calls and results, intermediate messages, and items of the
window's context management workflow.

When a context management workflow starts, the server inspects the current
checkpoint window's dialogue:

- A window with no dialogue writes no compaction entry and makes no
  compaction model call.
- A window whose only dialogue item is one incoming message (from the user or
  an external agent session) of at most 6,000 Unicode code points writes
  `<user>...</user>` or `<agent session_id="...">...</agent>` directly as a
  compaction entry with no model call and no prompt revision.
- Any other dialogue runs one compaction call in the background on the
  `compaction` auxiliary model with the versioned prompt
  `packages/harness/src/context/prompts/compaction.md`, asking for at most
  32,000 output tokens. The call receives the primary timeline and the
  window's dialogue (tagging human user messages with `<user>`, this session's
  agent messages with `<agent>`, and external agent messages with their
  `<session-id>`), and returns either `<none/>` (writing no entry) or a
  transcript of `<user>`, `<agent>`, and known peer `<session-id>` blocks. The
  server normalizes peer blocks to `<agent session_id="...">` and verifies the
  rendered transcript is at most 24,000 characters before writing one
  compaction entry recording the prompt's revision, the first 12 hex digits of
  its SHA-256.

The workflow's first trim, or its first validation when no trim comes
first, waits for the window's compaction call and retries it once on error,
truncation, malformed XML, or oversized output. When the retry fails too,
the turn ends with a `compaction_failed` error, and the session keeps its
checkpoint window. A rewind or fork that commits while a compaction call
runs discards its output.

## Research entries

Each checkpoint window has a research baseline: the research files when
context management built it, empty for the first window, and after each idle
that appends research entries, the files those entries saw. When a
context management workflow starts, the server starts
a research call for each valid file created or changed against the baseline,
on the `research` auxiliary model with the versioned prompt
`packages/harness/src/context/prompts/research.md`. A call receives the
file's name, change, and description, its diff from the baseline or its
content when created, each cut to 16,000 characters from each end, and
the names of the other files created and deleted. A deleted or invalid file
gets no call.

At each idle with no `research/` violations (or on fallback and handoff for
valid files), the server starts calls for valid files changed since, waits for
them, and retries each failed call once; when the retry fails, the turn
ends with a `research_failed` error. It then appends one `research` entry
per file, in file name order, holding `FileName`, `Change` as `created`
or `changed`, and `Summary`, the output on one line cut at a word
boundary to 240 code points with `…`.

## Context management workflow

A session tracks its `activeWorkflow` (`"none"` or `"context_management"`).
Before a model call whose `checkpointWindowSize` leaves less than the reserve
within `maxCheckpointWindowSize` while `activeWorkflow` is `"none"`, the server
ends the current AgentTurn and admits the context management component as a new
UserTurn, starting the multi-turn `context_management` workflow and emitting
`WORKFLOW_STARTED`. The server writes `timelines-draft/` as a copy of the current
timelines generation, and the component tells the agent to stop working on the
user's task until the next checkpoint window begins, lists unresolved open
and problem items, asks the agent to record its state with `context_append`
and file entries in `timelines-draft/`, and lists any research and timelines
problems found at start. Research (for valid files) and compaction calls
start with it.

User messages and unrelated notification components that arrive while
`activeWorkflow` is `"context_management"` wait for its continuation turn,
except the workflow's own components and timelines restored components. The
continuation joins held steering input before held queued input, or becomes a
developer-only turn.

A reply without tool calls is an idle. When `research/` has no violations
(or on the third check fallback), the idle appends research entries for valid
files first, then settles compaction. Otherwise it defers research entries so
invalid research files fail validation without writing partial entries. Then,
when the primary timeline is over its allowance,
the server trims its oldest entries until the timelines part of a
session checkpoint fits 60,000 tokens: the checkpoint's heading and
introduction, the secondary timelines section, the primary timeline
section's heading and explanation, the line counting trimmed open items
when the trim leaves any, and the remaining entries. A trim delivers a
timelines trimmed component naming the trimmed range, with the stored
text of each trimmed compaction or research entry written in the current
checkpoint window, and the workflow continues.

An idle that trims nothing validates `research/` and `timelines-draft/`:

- Both hold only regular Markdown files directly inside them.
- Each research file's YAML frontmatter has a `description` string of 1
  to 280 characters on one line.
- Each secondary timeline has such a description and a path of at most
  280 characters, holds only entries identical to their stored rendering
  in number order, separated by blank lines, and every trimmed entry is
  in exactly one of them.
- `timelines-draft/` holds at most 64 files.

When validation passes, the draft becomes the next timelines generation and
the server builds the next checkpoint window. When it fails, a context
check failed component lists each violation, `VALIDATION_FAILED`
records them, and the workflow continues. After the third failure,
the server falls back: a draft whose secondary timelines pass is
published; otherwise, when the workflow trimmed entries, the current
generation is published with them added as
`unsorted-<first>-<last>.md`; otherwise timelines keeps its current
generation. When the timelines it publishes or keeps list secondary
timelines the draft did not, the workflow first trims further, into
the unsorted file, until the primary timeline fits beside them. The next
checkpoint window is built either way.

A context management workflow that ends without building the next checkpoint
window, by cancel, failure, or server stop, settles its draft as the fallback
does, without trimming further, since no checkpoint window follows. It
discards its research calls, and its held input starts a turn as queued
input does, after recovery when the server restarted.

## The context limit

A turn reaches the context limit when `checkpointWindowSize` reaches
`maxCheckpointWindowSize`, or when the provider fails the call as exceeding the
context window. When `activeWorkflow` is `"none"`, it transitions to
`"context_management"` at the limit after a first clearing.

A clearing replaces the oldest tool results of the checkpoint window,
other than `context` tool results, with
`[Result cleared to free context. Run the call again if you need it.]`,
keeping their calls, until 25%, then 50%, then all of the clearable
results' tokens before the first clearing are freed. Each clearing emits
`TOOL_RESULTS_CLEARED`, and the model call is retried. Clearing and item
estimates count media after the active turn model's capability projection:
a native PDF window counts as one PDF, a PDF lowered to page images counts
the configured page-window images, and a compatible image counts as an
image. From its first
model call, the context management workflow offers only `context_append`,
`context_get_open_items`, `shell_command`, `shell_write_stdin`,
`file_read`, and `file_patch`, as far as the session offers them. All
other tools are withheld, including before a first clearing. A call to a
tool its model call did not offer gets a failed result naming the tools
it offered.

Reaching the limit after the third clearing runs a handoff call on the
`handoff` auxiliary model with the versioned prompt
`packages/harness/src/context/prompts/handoff.md`. It receives the
primary timeline and a transcript of the checkpoint window without its
seed, rendered as a transcript component renders it. A transcript over
its budget, the handoff model's `maxCheckpointWindowSize` less the prompt,
the primary timeline, and 32,000 output tokens, is shortened oldest
exchange first: tool outputs cut to 2,000 characters from each end, then
left out, then user text only. Its output, requested at up to 32,000
output tokens and capped at 24,000 visible characters, becomes a `handoff`
entry; a failed, truncated, empty, or over-length handoff call is retried
once. The workflow then ends as an idle does, without a timelines trimmed
component: research entries for valid files, a trim, one validation, and the
fallback when it fails. A handoff call whose retry also fails, stops at its
output limit, exceeds the visible character cap, or has no transcript that
fits ends the turn with a `handoff_failed` error, and the session keeps its
checkpoint window.

Each auxiliary model is the configured one for its task, else the model
of the session's latest turn. An auxiliary call always uses the model's
lowest auxiliary reasoning effort (`low` when listed, else the lowest
non-`none` effort) rather than inheriting the model entry's or main
turn's effort. When no dedicated auxiliary model is configured, the call
keeps the latest turn's temperature.

## Later checkpoint windows

Building the next checkpoint window renders a fresh seed from the
current harness instructions, user instructions, catalogs, shared memory
snapshot, and session facts, with the session checkpoint last, and refreshes
the session's `memory/` view and compare-and-swap baseline. When the outgoing
checkpoint window patched shared memory, construction also triggers the
background memory coherence runner. An instructions file that
cannot be read keeps the instructions the current window knows, with a
`SESSION_ERROR` event. A component over its allowance fails the
construction with `CHECKPOINT_WINDOW_FAILED` and a
`checkpoint_window_failed` error, and the session keeps its checkpoint
window. A built window belongs to the workflow turn, records its research
baseline, and emits `CHECKPOINT_WINDOW_SEEDED`.

The session checkpoint holds the secondary timelines with their
descriptions, the valid `research/` files catalog with their descriptions
when non-empty, the untrimmed primary timeline entries with the count of
trimmed open items, and the recent transcript. The recent transcript is
the items after the old window's last user message and before its
context management workflow, whole items newest first within its allowance, in
their order; it is left out when the last of those items other than a
developer component is a user message. The section explanations are
the files in `packages/harness/src/context/prompts/checkpoint/`.

The continuation turn starts the new window with the continuation
component, which forms one developer message with the seed, followed by
one selected steering batch, else one queued batch; its start event's
cause is `continuation`. The workflow's draft, validation and clearing
counts, research work, and construction state persist across every
participating turn and settle once on cancellation, failure, or restart
interruption. An ordinary turn handoff does not settle them.
The continuation component names the handoff entry after a handoff and
the unsorted file after a fallback. A rewind to a continuation turn
reruns it in its checkpoint window with its continuation component, and
an edit replaces all its user messages with the edit. A rewind that removes a context management workflow removes the window it
built, and the next delivery reconciles every source against the window before
it.

## Background memory coherence

A serialized background coherence runner (`MemoryCoherenceRunner`, prompt
`packages/harness/src/context/prompts/memory-coherence.md`) semantically
verifies cross-session shared `memory/` without creating a visible user
session:

- **Triggers:** Runs after a context management workflow builds the next
  checkpoint window when the outgoing window patched shared memory, or after
  the configured idle delay following a turn in a dirty window (cancelled and
  reset if the session receives new input, starts a turn, or rewinds).
- **Serialization and no-op skip:** One global mutex serializes runs across the
  server (coalescing concurrent triggers). When
  `head_revision <= last_verified_revision`, triggers skip immediately with
  zero model calls.
- **Execution:** Uses the configured coherence model when set, else the
  triggering session's model (falling back to `defaultModel`), at its lowest
  auxiliary reasoning effort. The run is capped at 8 tool-calling steps,
  receives the current `memory/` files and ordered diffs from
  `shared_memory_revisions` since `last_verified_revision`, and is offered only
  `memory/`-scoped `file_read` and `file_patch` over the canonical
  compare-and-swap store (`actor_kind = 'coherence'`).
- **Verification cursor:** On clean completion without hitting the step cap,
  advances `last_verified_revision` through the revisions verified (including
  coherence edits, while stopping before any concurrent non-coherence edit so
  live session edits are never skipped). Server stop cancels pending idle
  timers and aborts any in-flight run cleanly.
