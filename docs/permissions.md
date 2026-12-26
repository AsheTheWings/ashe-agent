# Permissions

Permission rules decide whether a tool call runs, is refused, or waits for
an answer from a client. The agent is trusted at its owner's level: tools
run as the server's own OS user, without a sandbox, and the rules are the
owner's way to require a look before chosen calls.

## Rules

The permission input, in the config file or as JSON in process input,
follows opencode's shape. It is either one action for every call, or an
object mapping permission names to an action or to an object mapping
patterns to actions. An action is `allow`, `ask`, or `deny`.

```json
{
  "permission": {
    "edit": "ask",
    "shell": { "*": "ask", "git status*": "allow", "rm *": "deny" }
  }
}
```

A permission name or pattern matches by wildcards: `*` matches any
characters, `?` matches one character, and every other character matches
itself. `~` or `$HOME` at the start of a pattern, alone or before a `/`,
expands to the server user's home directory. A name mapped straight to an
action is that action for the pattern `*`.

A call is checked against the global rules, then the rules of the active
AgentTurn's title, then that session/title's grants, all in the order they
are written, and the last rule matching both its permission name and its
subject decides. A call that no rule matches is allowed by default, except
for explicit-ask permissions declared by Harness-Client tools (such as
`artifact_network`): an `explicitAsk` permission defaults to `ask` and ignores
catch-all wildcard permission names (such as `"*"`), matching only explicit
rules for that permission name or persisted exact grants. `session.title.get`
and the Title tab surface active `explicitAsk` defaults alongside configured
rules. Configuration is loaded at startup; the next UserTurn uses the loaded
title policy, while a running AgentTurn keeps the policy and grants it started
with.

## Withheld tools

A tool the session's rules wholly deny is not offered: the model never
sees it, and a code mode program cannot call it. A rule wholly denies a
tool when the last rule matching the tool's permission name (and every extra
permission it can run under, such as `memory` on `file_read` and `file_patch`)
is a deny for the pattern `*`, so a later, narrower allow keeps the tool
offered and its calls are decided one by one. A tool without a permission of
its own, such as `shell_write_stdin`, is matched by its own name.

An MCP server's tools ask under their own names, `<server>_<tool>`, so
`"docs_*": "deny"` withholds every tool of the server `docs`. Wholly
denying `execute` withholds code mode with its catalog, and the catalog
leaves out each tool the rules wholly deny. The developer message's Skills section leaves out each skill denied under the
`skill` permission. The `# Memory` seed component is omitted when `memory` is
wholly denied, omits any file whose `read:<name>` evaluates to `deny` from both
built-in bodies and the custom-file catalog, and inlines `user.md` and
`memory.md` bodies only when their `read:<name>` evaluates to `allow` (so
`ask` rules are not bypassed by seed inlining).

`context_append` and `context_get_open_items` are never
permission-checked, so they are offered under any rules, a deny for
everything included. `context_ask_question` asks under its own
permission, `context_ask_question`, so denying it keeps an agent from
asking the user questions.

## Subjects

Each tool names the permission it asks under and the subjects of a call,
such as paths, commands, or URLs, along with the patterns an `always`
answer grants; [tools](tools.md) lists them. A call with several subjects
is decided per subject, then
as a whole: any denied subject refuses the whole call, else any asked
subject raises one request naming the asked subjects, else the call runs.

Paths are decided as absolute paths against the session directory,
resolved one component at a time as the operating system
resolves them, so a relative or linked path is decided by the file it
reaches, and a `..` after a symlink leaves the symlink's target. A part of
the path that does not exist yet is kept as written, and a dangling
symlink is replaced by the path it points to.
A path a call removes or renames is decided as the directory entry it
names: every part but the last resolves this way, and the last is kept,
so a symlink is decided as the link itself.

## Denials and requests

A denied call never runs; the model gets a result saying it was denied by
configuration, and the turn goes on. A call starts, with `TOOL_EXECUTION_STARTED`, only once every prepared
permission check (such as both `artifact` and each origin's `artifact_network`
check on `artifact_create` or `artifact_update`, or the `"db"` check with
subject `list`, `read:<name>`, `write:<name>`, or `delete:<name>` on `db_*`
tools) has been allowed by the rules or approved by a client. For
Harness-Client registered tools, derived primary and extra-permission subjects
that are non-string, empty, contain `*` or `?`, or fail an optional
`public_https_origin` check fail before authorization so `"always"` grants
never widen into wildcards. The `"db"` and `"memory"` permissions follow the standard unmatched-default
`allow` policy, so operators and titles can allow, ask, or deny per database or
shared-memory file and operation (for example, `"write:chess": "allow"`,
`"delete:*": "ask"`, or `"read:user.md": "allow"`). The `"memory"` permission
checks `read:<name>`, `write:<name>`, and `delete:<name>` independently of host
`read` and `edit` rules. For `artifact_network` (`format: "public_https_origin"`),
each requested origin must be a canonical public `https://<host>[:<port>]`
origin (refusing `localhost`, trailing-dot/empty-label hostnames, loopback,
private, link-local, unspecified, and IPv4-mapped IPv6 literals) and its
`always` grant pattern is always that exact canonical origin, never `*`.

A call that asks emits `PERMISSION_REQUESTED` to every subscriber and
waits inside the running turn. Like questions, the decision is a
session-owned owner action (`permission.decide`): the server exposes it in
`session.observe().pendingActions`, sends `action.execute` to every
subscribed connection advertising `permission.decide` (including late
subscribers), and keeps it open across client disconnects. Any authenticated
owner connection—subscribed or stateless, such as the web client or
`aa decide`—can complete it once with `action.complete`. The action result
is the `once`, `always`, or `reject` decision and its optional message. The
first valid completion resolves the request with `PERMISSION_RESOLVED` and
cancels the prompt on other subscribers; duplicate, cross-session, and
malformed completions cannot change the decision, and a malformed result
leaves the pending request open.

- `once` runs the call.
- `always` runs the call and adds a session grant: an allow rule for each
  pattern the request names, kept with the session. Every other pending
  request of the session that the grants now allow is approved with it.
- `reject` without a message declines the call. The model's next call
  sees the declined result, and the AgentTurn settles as cancelled without
  another model call; the turn's later tool calls get canceled results.
- `reject` with a message fails the call with the message as its result,
  and the turn goes on.

A `reject` rejects every other pending request of the session too, with
the same message if any.

A pending request lives only in the running turn. A turn that ends, by
cancel or otherwise, and a server restart cancel its pending action,
settle it as `canceled`, and withdraw its unanswered request
with `PERMISSION_WITHDRAWN`; late answers cannot create a grant or
authorize an effect. The elapsed tool budget, not a separate human-decision
timeout, bounds the wait ([tools](tools.md#execution-budget)).

## Session grants

A session's grants survive a server restart and a rewind, and a fork
starts with its source's grants. Grants and session-scoped permission
overrides are stored in the `session_grants` table with an `action` column
(`allow`, `ask`, or `deny`, defaulting to `allow`). Owner clients inspect the
active title's effective access matrix with `session.access.get`, upsert
session-scoped overrides with `session.permission.set` (replacing any prior
row for the same `(sessionId, title, permission, pattern)`), and clear
overrides for selected permissions or all permissions of the active title with
`session.permission.reset`. Owner clients also list grants across title scopes
with `session.grants.list`, inspect one title's instructions, grants, and
effective rules with `session.title.get`, revoke an individual grant with
`session.grants.revoke`, and clear all of one title's grants with
`session.grants.clear`; modifying one branch changes no other branch. Changes
to session grants or overrides emit `SESSION_PERMISSIONS_CHANGED`.
Each grant is scoped by session and title. Switching to another title uses
that title's grants, and switching back restores the first title's grants.
Starting with stricter configuration does not revoke persisted grants.

The built-in web client's Secondary Window **Title** tab shows the active
title's instructions, preferred settings, pending permission requests,
session grants (with individual revocation and full reset after
confirmation), and resolved effective permission rules. It does not edit
configured rules. Completing the session's live `permission.decide` action
via `action.complete`—from any subscribed client or statelessly via
`aa decide`—is the only way to answer a live permission request.
