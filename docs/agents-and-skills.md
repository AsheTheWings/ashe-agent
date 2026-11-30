# Agents, instructions, and skills

A session's user instructions, its agent, and the skills its model can
load all come from the server user's configuration, never from the session's
directory: the server reads no `AGENTS.md`, `CLAUDE.md`, or skill
directory there or in its ancestors.

## Agents

An agent is the configuration a session runs as. The `agents` input maps
each agent's title to its entry; the
[config schema](../schemas/config.schema.json) and the generated
[`.env`](../.env) own each input's name, shape, and default. An entry's fields
are optional:

| Field | Meaning |
| --- | --- |
| `model` | The `<provider>/<model>` id the agent's sessions start with when a request names no model. |
| `models` | Overrides of each model's `maxCheckpointWindowSize`, `temperature`, and `reasoningEffort`, keyed by model id. |
| `permission` | Rules in the [permissions](permissions.md) shape, layered after the global rules. |

```json
{
  "agents": {
    "code-reviewer": {
      "model": "main/thinker",
      "models": { "main/thinker": { "reasoningEffort": "high" } },
      "permission": { "edit": "deny", "shell": { "*": "ask", "git diff*": "allow" } }
    }
  },
  "defaultAgent": "code-reviewer"
}
```

A title is 1 to 64 characters of `a-z` and `0-9` words joined by single
dashes, the rule skill names follow. Clients show an agent by its display
title, the title's words capitalized and joined by spaces, such as
`Code Reviewer` for `code-reviewer`. The key `untitled` is reserved for
the synthetic implicit agent and is refused as a configured agent key or
default agent.

A session created without an agent runs as `defaultAgent`, which must be
an agent's title. Without a default agent, it runs as the implicit agent,
which has no title, no model or overrides of its own, and only the
global rules. A request that names a model takes precedence over the
agent's starting model. Selecting a title resolves that title's model
default, then an explicit model, then applies the title's effort preset
for the resulting model, and finally an explicit effort. Selecting a
title again reapplies its preset.

The immutable session selection keeps the applied title, model, and
effort. A fork starts with its source's applied selection. Temperature,
checkpoint sizing, and permission policy remain configuration facts:
each later UserTurn resolves them from the startup-loaded title entry,
so changing configuration takes a restart and affects the next
UserTurn. A removed title keeps the session and its selection, admits
input, and fails that turn explicitly instead of falling back to another
title.

`agents.list` always includes the synthetic `untitled` title, using the
configured default model and no named-title policy, followed by each
configured agent with its display title, title-file state and description,
model, and reasoning-effort overrides. It also returns the default agent.
An explicit `untitled` selection creates an implicit-agent session even
when another default agent is configured.

## Title files and user instructions

An agent's title file is `<title>.md` in the configured titles directory.
It holds YAML frontmatter with only a
`description` of 1 to 1,024 characters, then a Markdown body that is the
agent's user instructions:

```markdown
---
description: Reviews changes without editing them
---
You review the working tree and report findings.
```

The server reads a title file as a regular file and never through a
symlink. A file that is a symlink, is unreadable, or holds any other
frontmatter key is refused, and `agents.list` reports it as refused with
the reason; a file named for no agent is ignored.

A session's user instructions are its agent's title file body while the
title file exists, in every session of that agent. Otherwise they are
the content of the configured global instructions file, and when that file
is absent the session has none. A refused title file or an unreadable
global instructions file fails the session's creation, naming the file and
the reason. The session's checkpoint window opens with its user instructions
as they stood at creation, and each later delivery brings the model their
changes, the title file's creation or deletion included, as
[model context](model-context.md) describes. A file that cannot be read
then leaves the known instructions in place.

Instruction reconciliation is a UserTurn-boundary operation. Admission
applies the selected title and then delivers any changed title or global
instructions before that UserTurn's user content. An AgentTurn already
running keeps the title profile and instruction state it started with; a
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
