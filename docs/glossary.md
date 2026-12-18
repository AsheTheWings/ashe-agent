# Glossary

The terms these docs use, with the meaning they have in AsheAgent.

- **Harness**: the part of AsheAgent that runs the turn loop, the tools,
  the model's context, and permissions.
- **Server**: the `ashe-agent serve` process. It hosts the harness, keeps
  sessions alive between turns and across client connections, and speaks
  the [protocol](protocol.md).
- **Client**: any process that speaks Protocol v3 over `/v1/ws` or an outbound
  single-client remote connection, such as the `aa` CLI or a remote client
  server. A client can disconnect at any time without affecting a session.
- **Owner**: the one person a server serves, acting through API tokens or a
  paired outbound remote connection.
- **Remote connection**: an optional outbound WSS connection opened by
  `ashe-agent serve` to a configured remote client server, binding directly to
  one `SessionHub` connection for `remote.rpc` Protocol v3 JSON-RPC messages and
  bounded virtual HTTP `GET` requests without inbound ports; see
  [protocol](protocol.md#outbound-remote-protocol).
- **Session**: a durable conversation: its canonical history, applied
  selection, remembered per-title settings, session directory, shell
  processes, and permission grants.
- **Session selection**: a session's applied `title`, `model` (`id`,
  `temperature`, `reasoningEffort`), and `maxCheckpointWindowSize`.
- **Agent**: an identity across three aspects: `sessionId`, `title`
  (instructions and permissions template), and `model` (`id`, `temperature`,
  `reasoningEffort`). Used to attribute work and address peers. In `<agent>`
  tags, `model_id` and optional `model_reasoning_effort` are emitted while
  `temperature` is omitted.
- **Applied selection revision**: an immutable stored session selection,
  written only when its `title`, `model`, or `maxCheckpointWindowSize`
  changes. A UserTurn and its AgentTurn can share one revision.
- **UserTurn**: one immutable, admitted, ordered input bundle.
- **AgentTurn**: the model and tool activity following a UserTurn until the
  next admitted UserTurn or settlement to idle.
- **Turn**: one UserTurn and its following AgentTurn; see
  [session input](sessions.md#input).
- **Content identity**: the speaker a content block stands for: system,
  developer, user, or agent. It is independent of a message's provider
  role and a connection's authenticated sender.
- **Content ownership**: the original authorship and the local or inherited
  history ownership of canonical session content. Copying content or
  changing a session address does not by itself make inherited local work
  foreign or replace its original author.
- **User message**: the text of the user identity, in a `<user>` block.
- **User input**: a Responses user-role message, holding any blocks.
- **User turn**: a Turn whose UserTurn holds at least one user message,
  possibly with developer content.
- **Rewind point** and **fork point**: a turn whose starting input holds a
  user message; only these can be rewound or forked at.
- **Step boundary**: the complete-step admission point after a model call
  and its tool results, or after a reply without tool calls; see
  [sessions](sessions.md#input).
- **Steer**: a user message or notification component admitted as the
  next UserTurn at that boundary.
- **Queued input**: a user message held until the running turn ends,
  which then starts the next turn.
- **Checkpoint window**: one instance of a session's model context, from
  one checkpoint window construction to the next, the first starting at
  session creation: its harness instructions and its items, the developer
  components, user messages, assistant messages, and tool results every
  model call sends.
- **Max checkpoint window size** (`maxCheckpointWindowSize`): the selected,
  configured, or capped ceiling of tokens a model call of a checkpoint
  window may send.
- **Checkpoint window size** (`checkpointWindowSize`): the current token size of
  a session's active checkpoint window, anchored on provider-reported usage from
  the latest committed call plus estimated delta items added since.
- **Context window**: the model's own capacity, which its provider
  enforces.
- **Harness seed**: the harness instructions and the seed components that
  open a checkpoint window.
- **Working margin**: what `maxCheckpointWindowSize` leaves after the
  harness seed's allowance, the tool definitions allowance, and the
  reserve.
- **Checkpoint window construction**: building a checkpoint window's
  harness seed, at session creation or at the end of a context management
  workflow.
- **Active workflow**: the session-level workflow currently running
  (`none` or `context_management`). In `context_management`, the agent puts
  its timelines and research in order across one or more turns before
  the harness builds the next checkpoint window.
- **Continuation turn**: the turn that starts a checkpoint window after a
  context management workflow, with the continuation component and the input
  held for it.
- **Context limit**: `checkpointWindowSize` reaching
  `maxCheckpointWindowSize`, or the provider refusing a call as over the
  context window.
- **Clearing**: replacing the oldest tool results of a checkpoint window
  with a placeholder at the context limit.
- **Primary timeline**: a session's numbered entries not trimmed from it;
  **secondary timeline**: a file in `timelines/` holding entries trimmed
  from it; **timelines**: both.
- **Open item**: an `open` or `problem` entry no `done` entry resolves.
- **Compaction entry**, **research entry**, **answer entry**, and
  **handoff entry**: the entries the harness writes, holding a checkpoint
  window's compacted `<user>`/`<agent>` conversation, a research file's change,
  a user's answer to a question, and a checkpoint window that filled up.
- **Research baseline**: the research files a checkpoint window's
  research entries are measured against.
- **Checkpoint**: the session checkpoint component, the last seed
  component of a later checkpoint window, holding the timelines and the
  recent transcript.
- **Recent transcript**: the latest items before a context management workflow
  that a checkpoint carries verbatim.
- **Session directory**: a session's own directory, its starting working
  directory, holding `research/`, `timelines`, `memory`, `scratch`, and during
  a context management workflow `timelines-draft/`.
- **Shared memory**: canonical cross-session Markdown files stored in
  `ashe-agent.db` (built-ins `user.md` and `memory.md` plus custom
  `<domain>.md` files), exposed read-only at `<session-dir>/memory`, frozen
  into `# Memory` at checkpoint window open, and updated atomically via
  `file_patch` under the `memory` permission.
- **Timelines generation**: one read-only published version of a session's
  secondary timeline files, which `timelines` points to.
- **Timelines draft**: `timelines-draft/`, the writable copy of the timelines
  generation a context management workflow edits.
- **Scratch**: a session's disposable files, outside the state directory.
- **Developer component**: one unit of harness content under its own `#`
  heading, such as the user instructions or a catalog.
- **Developer message**: the `<developer>` block of adjoining developer
  components.
- **Seed**, **state**, **notification**, and **transcript** components:
  developer components typed by how they are injected. A seed component is
  rendered when a checkpoint window is built; a state component rides on a
  delivery; a notification component starts a UserTurn under the steering
  lane; a transcript component renders another model's items when a
  checkpoint window is rendered for the turn's model.
- **Reconciliation**: comparing each source's current state, such as the
  user instructions or the dates, with the state the checkpoint window
  knows, yielding one state component for each that differs, with each
  delivery.
- **Delivery order**: notification components and user messages in
  arrival order, a component a rewind or fork caused directly after that
  rewind's or fork's component, and state components before the first
  user message.
- **Fork**: copying a session, through one of its fork points or
  entirely, into a new session with its own id and session directory.
- **Rewind**: removing a rewind point's turn and every later turn from a
  session, then running its user messages, or an edited message, again.
  It reverts no effect of the removed turns.
- **Selected model**: the model a session's next turn runs on.
- **Harness instructions**: the content of the `<system>` block that
  opens the first user input of every model call.
- **User instructions**: the content of the global instructions file, or
  of the body of the title file of the session's title.
- **Title**: an instructions and permissions template applied to a session,
  keyed by 1 to 64 characters of `a-z` and `0-9` words joined by single
  dashes (displayed as capitalized words, e.g. `Code Reviewer`), with
  optional `preferredSettings` and `permission` rules; see
  [titles and skills](titles-and-skills.md).
- **Title file**: `<title>.md` in the titles directory, holding a title's
  description and user instructions.
- **Provider**: one OpenAI Responses endpoint with its API key file and
  the models it serves; see [configuration](configuration.md).
- **Model id**: `<provider>/<model>`, a provider's id followed by that
  provider's own id of the model.
- **Capabilities**: what a model entry says the model accepts: its input
  types, a temperature, and its reasoning efforts.
- **Model settings**: `model` (`id`, `temperature`, `reasoningEffort`) and
  `maxCheckpointWindowSize`, defaulted by the model entry and title
  `preferredSettings` and remembered per title within a session.
- **Skill**: an Agent Skills directory whose instructions the model loads
  when it needs them.
- **Tool namespace**: a group of tools, such as `file` or one MCP server's,
  whose tools reach the model as `<namespace>_<tool>`.
- **Shell process**: a process that one `shell_command` call started,
  addressed by its `process_id` while it runs.
- **MCP server**: a Model Context Protocol server the server connects to,
  over stdio or Streamable HTTP, whose tools join the harness.
- **Code mode**: running a program the model writes, which calls tools
  through a confined interpreter; see [code mode](code-mode.md).
