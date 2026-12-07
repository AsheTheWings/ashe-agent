# Titles, instructions, and skills

A session's user instructions, its title, and the skills its model can
load all come from the server user's configuration, never from the session's
directory: the server reads no `AGENTS.md`, `CLAUDE.md`, or skill
directory there or in its ancestors.

## Titles

A title is an instructions and permissions template applied to a session,
with optional preferred model and checkpoint-window settings. The `titles`
input maps each title key to its entry; the
[config schema](../schemas/config.schema.json) and the generated
[`.env`](../.env) own each input's name, shape, and default. An entry's
fields are optional:

| Field | Meaning |
| --- | --- |
| `preferredSettings` | Optional `{ model?: { id, temperature?, reasoningEffort? }, maxCheckpointWindowSize? }` applied when selecting the title for the first time in a session. |
| `permission` | Rules in the [permissions](permissions.md) shape, layered after the global rules. |

```json
{
  "titles": {
    "code-reviewer": {
      "preferredSettings": {
        "model": { "id": "main/thinker", "reasoningEffort": "high" },
        "maxCheckpointWindowSize": 320000
      },
      "permission": { "edit": "deny", "shell": { "*": "ask", "git diff*": "allow" } }
    }
  },
  "defaultTitle": "code-reviewer"
}
```

A title key is 1 to 64 characters of `a-z` and `0-9` words joined by single
dashes, the rule skill names follow. Clients show a title by its display
title, the words capitalized and joined by spaces, such as `Code Reviewer`
for `code-reviewer`. The key `untitled` is reserved for the synthetic
implicit title and is refused as a configured title key or `defaultTitle`.

A session created without an explicit title starts on `defaultTitle`, which
must be a configured title key. Without `defaultTitle`, it starts on
`untitled`, which has no title file, no `preferredSettings`, and only the
global permission rules. The harness accepts any valid combination of title,
model (`id`, `temperature`, `reasoningEffort`), and
`maxCheckpointWindowSize`.

When creating a session, an omitted model takes `preferredSettings.model`
(and `preferredSettings.maxCheckpointWindowSize`) if configured, falling
back to `defaultModel` and model defaults. An explicit `model` or
`maxCheckpointWindowSize` overrides the preference. During a session, each
title remembers its last applied `{ model, maxCheckpointWindowSize }` in
`session_title_settings`: switching back to a previously used title
restores its remembered settings, while switching to an unvisited title
applies its `preferredSettings` when present or preserves the current
settings otherwise. Manually changing `model.id` resets `temperature`,
`reasoningEffort`, and `maxCheckpointWindowSize` to `null` unless the same
selection patch sets them explicitly.

The immutable session selection keeps the applied `title`, `model` (`id`,
`temperature`, `reasoningEffort`), and `maxCheckpointWindowSize`. A fork
starts with its source's applied selection and remembered per-title
settings. Permission policy remains a startup configuration fact: each later
UserTurn resolves it from the startup-loaded title entry, so changing
configuration takes a restart and affects the next UserTurn. A removed title
keeps the session and its selection, admits input, and fails that turn
explicitly instead of falling back to another title.

`titles.list` always includes the synthetic `untitled` title followed by
each configured title and each live Harness-Client registered title with its
display title, `builtin` flag, `providerId`, `toolsets`, title-file state and
description, and `preferredSettings`, plus `defaultTitle`. An explicit
`untitled` selection creates an implicit-title session even when another
`defaultTitle` is configured.

## Harness-Client registered titles

An authenticated owner Harness Client can register dynamic titles over `/v1/ws`
via `client.registerTitles` (`providerId`, `titles` with `key`, `title`,
`description`, `instructions`, and `toolsets`). Reconnecting with the same
`providerId` supersedes its prior live titles; colliding with another active
`providerId` or `untitled` is refused. Disconnecting removes the provider's
live entries from `titles.list`.

Permissions remain strictly server-owned. When `titles[key]` is configured on
the harness, its `permission` and `preferredSettings` merge onto the
client-registered title while preserving client `title`, `description`,
`instructions`, and `toolsets`. When `<titlesDir>/<key>.md` exists on the
harness, its frontmatter `description` and body `instructions` override the
client-supplied ones.

When a session uses a client-registered title, the harness persists an
immutable snapshot in `session_title_snapshots` (display title, description,
provider ID, `toolsets`, and content-addressed instructions blob, copied on
`session.fork`). If the provider disconnects later, existing sessions on that
title fall back to their durable snapshot during instruction reconciliation and
`session.title.get` without emitting spurious instruction-switch components.

## Title files and user instructions

A title's instructions file is `<title>.md` in the configured titles
directory. It holds YAML frontmatter with only a `description` of 1 to
1,024 characters, then a Markdown body that is the title's user
instructions:

```markdown
---
description: Reviews changes without editing them
---
You review the working tree and report findings.
```

The server reads a title file as a regular file and never through a
symlink. A file that is a symlink, is unreadable, or holds any other
frontmatter key is refused, and `titles.list` reports it as refused with
the reason; a file named for no configured title is ignored.

A session's user instructions are its title file body while the title file
exists, in every session on that title. Otherwise they are the content of
the configured global instructions file, and when that file is absent the
session has none. A refused title file or an unreadable global instructions
file fails the session's creation, naming the file and the reason. The
session's checkpoint window opens with its user instructions as they stood
at creation, and each later delivery brings the model their changes, the
title file's creation or deletion included, as
[model context](model-context.md) describes. A file that cannot be read
then leaves the known instructions in place.

Instruction reconciliation is a UserTurn-boundary operation. Admission
applies the selected title and then delivers any changed title or global
instructions before that UserTurn's user content. An AgentTurn already
running keeps the title policy and instruction state it started with; a
later requested title change cannot switch its policy or splice new
instructions into its current model response.

## Skills

Skills follow the [Agent Skills specification](https://agentskills.io/specification).
When a session is created, and at each delivery into a turn, the server looks for
`<root>/<name>/SKILL.md` under each configured skill root, in order. A
skill is skipped when its `name` is
not 1 to 64 characters of `a-z`, `0-9`, and single inner `-`, or differs
from its directory's name, or when its `description` is empty or longer
than 1,024 characters. When two roots hold a skill of the same name, the
earlier root's is used.

The skill catalog component lists each skill's name,
description, and directory, never its body, leaving out each skill the
session's rules deny under the `skill` permission. The `skill` tool returns a
skill's body and directory by name, decided under the `skill`
permission by that name. A skill's `allowed-tools` field changes no
permission decision.
