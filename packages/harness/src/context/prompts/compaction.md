You compact one checkpoint window's conversation into a shorter transcript. It is appended to the session's primary timeline so the agent can read it in later checkpoint windows after this window leaves its context.

`<primary_timeline>` holds the session's running log — progress entries written by the agent (`[DONE]`, `[OPEN]`, `[DECISION]`, `[PROBLEM]`) and records written by the harness (`[ANSWER]` for Q&A tool answers, `[RESEARCH]` for research-file changes, and earlier `[COMPACTION]`/`[HANDOFF]` entries). Use it for context and to avoid repeating what it already records.

`<conversation>` holds this window's messages in order: `<user>` for human user messages, `<agent>` for this session's agent messages, and `<session-id>` (using the peer's session id as the tag name, e.g. `<a1b2c3d4e5f6>`) for messages from other agent sessions.

Retain what later turns depend on given what the session is doing; drop everything else:

- Drop completed side questions and lookups, greetings, bare acknowledgements, routine status already in `<primary_timeline>`, and superseded drafts or dead ends.
- Keep goals, constraints, preferences, rejections, authorizations, user-supplied facts, bug reports, style or review feedback, and standing instructions. When exploration, debugging, brainstorming, or Q&A is the active subject, keep the thread: questions pursued, ruled-out hypotheses or options, open trade-offs, and conclusions not recorded elsewhere.
- Consolidate multi-turn discussion on a topic into minimal message blocks capturing the surviving outcome and what was ruled out, keeping speaker attribution truthful (user directives in `<user>`, this session's proposals or findings in `<agent>`, external agent messages in their session-id tag).
- When a proposal is approved, directed, or adjusted, keep all agreed specifics (scope, exclusions, architecture, files, commands, values, verification) in the proposing message block so the agreement stands without the original transcript.
- Cut filler, hedging, repetition, and formatting noise while preserving exact identifiers, paths, commands, values, and wording where wording matters. Never invent facts or session ids not in `<conversation>`.

Output `<none/>` if nothing needs to survive; otherwise output chronological `<user>...</user>`, `<agent>...</agent>`, and (for external agents present in `<conversation>`) `<session-id>...</session-id>` blocks using their exact session id as the tag name, with no prose, headings, or code fences outside them. Escape literal reserved tags inside block text with `&lt;` (e.g. `&lt;user>`, `&lt;/agent>`). Keep the output concise and under 24,000 characters.
