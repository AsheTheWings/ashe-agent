# Evaluation

`packages/eval` is a development-only workspace package excluded from shipped
bundles and container images. It owns the typed TypeScript config renderer,
ATIF-v1.8 trajectory exporter, and compaction/context scorecard (`src/`) plus
a thin Python [Harbor](https://github.com/laude-institute/harbor) (`0.28.0`)
custom agent adapter and offline Unix-socket LLM bridge (`harbor/`).

| Path | Responsibility |
| --- | --- |
| [`packages/eval/src/config.ts`](../packages/eval/src/config.ts) | Builds and validates isolated `config.json` and `Name: value` MCP header files directly against `@ashe-agent/harness` schemas |
| [`packages/eval/src/trajectory.ts`](../packages/eval/src/trajectory.ts) | Converts `aa exec --out` artifacts to ATIF-v1.8 trajectories and per-model usage totals |
| [`packages/eval/src/scorecard.ts`](../packages/eval/src/scorecard.ts) | Computes compaction, post-rollover thrash, timeline open/problem resolution, interactive turns, tool, and token scorecards plus multi-attempt A/B comparisons |
| [`packages/eval/src/acp-eval.ts`](../packages/eval/src/acp-eval.ts) | Runs direct-stdio scripted multi-turn ACP scenarios (`aa acp --local`), artifact-trail checks, and isolated post-rollover `aa fork` recall probes |
| [`packages/eval/src/cli.ts`](../packages/eval/src/cli.ts) | CLI entry point (`render-config`, `export-atif`, `scorecard`, `acp-run`) |
| [`packages/eval/harbor/`](../packages/eval/harbor/pyproject.toml) | Python package (`ashe-agent-harbor`, pinned `harbor==0.28.0`) exporting `ashe_agent_harbor:AsheAgent`, `ashe-harbor-bridge`, and `ashe-harbor-run` |
| [`packages/eval/harbor/compose/no-network.yaml`](../packages/eval/harbor/compose/no-network.yaml) | Docker Compose overlay setting `services.main.network_mode: none` for offline trials |

## Binaries under test

By default, `AsheAgent` uploads the unified `ashe-agent` executable from
`~/.local/share/ashe-agent/current/bin/` (and installs a thin `/usr/local/bin/aa`
wrapper inside the container forwarding `exec /installed-agent/bin/ashe-agent __cli "$@"`).
To evaluate a checked-out commit without installing it, build its standalone
Linux x64 binary and pass `--ak bin_dir=<repo>/dist/bundle/bin`:

```sh
bun install --frozen-lockfile
bun run build:binary
```

## Running Harbor trials

### Bridge-backed trials with `ashe-harbor-run` or `ashe-harbor-bridge`

`ashe-harbor-bridge` keeps upstream API keys strictly in host memory and lets
Docker task containers reach host Responses endpoints over a mounted Unix
socket without network exposure of host listeners or credentials. Containers
authenticate to the bridge with an ephemeral per-run bearer token delivered as
an owner-only `0600` file (`/installed-agent/ashe-agent-home/api-key`) and can
call only `POST /v1/responses`. Add `--agent-offline` to enforce Harbor's phase-scoped egress policy
(`[agent] network_mode = "no-network"`, `[verifier] network_mode = "public"`)
so the agent has no internet access while verifiers that fetch test runners
still work, or `--offline` (or
`--extra-docker-compose packages/eval/harbor/compose/no-network.yaml`) to force
`network_mode: none` for both agent and verifier on airgapped tasks.

Use `ashe-harbor-run` to manage the bridge, temporary socket/token lifecycle,
`harbor run`, and post-run scorecard automatically:

```sh
uv run --frozen --project packages/eval/harbor ashe-harbor-run \
  -p <task-or-dataset-dir> \
  -i <task-name-glob> \
  -m openai/<model-id> \
  --upstream http://127.0.0.1:8080/v1 \
  --api-key-file /path/to/upstream.key \
  -o ~/.local/share/ashe-agent-evals/jobs \
  --job-name baseline \
  --agent-offline \
  --max-window 260000 \
  --effort max \
  --efforts low,high,max \
  --bin-dir <optional-repo>/dist/bundle/bin
```

Or run `ashe-harbor-bridge` and `harbor run` manually:

1. Start the host bridge (pointing `--api-key-file` at an owner-only `0600`
   file holding the upstream API key):

```sh
mkdir -m 0755 -p /tmp/ashe-harbor-llm
uv run --frozen --project packages/eval/harbor ashe-harbor-bridge \
  --socket /tmp/ashe-harbor-llm/llm.sock \
  --upstream http://127.0.0.1:8080/v1 \
  --api-key-file /path/to/upstream.key \
  --token-file /tmp/ashe-harbor-bridge.token
```

2. Run Harbor against a local task directory (`-p`) or dataset (`-d`):

```sh
uv run --frozen --project packages/eval/harbor harbor run \
  -p <task-or-dataset-dir> \
  --agent ashe_agent_harbor:AsheAgent \
  -m openai/<model-id> \
  --extra-docker-compose packages/eval/harbor/compose/no-network.yaml \
  --mounts '[{"type":"bind","source":"/tmp/ashe-harbor-llm","target":"/run/ashe-llm"}]' \
  --ak llm_socket=/run/ashe-llm/llm.sock \
  --ak llm_token_file=/tmp/ashe-harbor-bridge.token \
  --ak max_checkpoint_window_size=260000 \
  --ak bin_dir=<optional-repo>/dist/bundle/bin
```

`llm_socket` mode requires `llm_token_file` and either `python3` or `perl`
inside the task container (for the loopback TCP-to-Unix relay), and never reads
host `OPENAI_API_KEY` or `OPENAI_BASE_URL`.

### Direct HTTP endpoints

When the task container can reach the upstream Responses endpoint directly over
HTTP(S), omit `--extra-docker-compose`, `--mounts`, `llm_socket`, and
`llm_token_file`, and supply `--base-url` with `OPENAI_API_KEY` (or
`--api-key-name`). `AsheAgent` strips model API keys and base URLs from
container process environments in both modes and writes credentials only into
the `0600` `apiKeyFile`.

### Agent options (`--ak`)

| Option | Default | Effect |
| --- | --- | --- |
| `bin_dir` | `~/.local/share/ashe-agent/current/bin` | Host directory holding the compiled unified `ashe-agent` binary |
| `bun_bin` | `bun` on `PATH` | Bun executable invoked for `@ashe-agent/eval` helpers |
| `context_limit` | `400000` | Model context window limit written to `config.json` |
| `max_checkpoint_window_size` | unset | Checkpoint rollover cap written to `config.json` and passed to `aa exec --max-window` (must satisfy the binary's working margin) |
| `reasoning_effort` | unset | Reasoning effort written to `config.json` and passed to `aa exec --effort` (also via `--effort`) |
| `reasoning_efforts` | unset | Supported reasoning efforts list (or comma-separated string) written to `capabilities.reasoning.efforts` |
| `temperature` | unset | Sampling temperature written to `config.json` and passed to `aa exec --temperature` |
| `auxiliary_models` | unset | JSON map of auxiliary task (`handoff`, `compaction`, `research`, `title`) to model ID |
| `llm_socket` | unset | Container path to a mounted `ashe-harbor-bridge` Unix socket |
| `llm_token_file` | unset | Host `0600` file holding the bridge bearer token (required with `llm_socket`) |
| `timeout_sec` | `7200` | Wall-clock timeout passed to `aa exec --timeout` and `aa acp --timeout` |
| `max_retries` | `4` | Automatic retries passed to `aa exec --max-retries` and `aa acp --max-retries` |
| `user_time_zone` | `UTC` | IANA time zone written to `config.json` |

### Multi-turn ACP simulated-user trials and multi-step `resume`

`AsheAgent` implements Harbor's `ACPAgentMixin` (`BridgeKind.ACP`) and `resume`
capability (`aa exec --local --session <sid>`):

- **Simulated-user ACP trials (`--bridge acp --user-agent ...`):** Harbor's
  `ACPBridge` installs `acpx`, launches `aa acp --local --auto-approve always --on-question surface --out /logs/agent/ashe-agent`
  over stdio NDJSON, and gives the simulated user agent `acpx prompt "<message>"`.
  `AsheAgent` isolates its container home directory by log role
  (`/installed-agent/ashe-agent-home` vs `/installed-agent/ashe-agent-home-user-agent`),
  so `ashe_agent_harbor:AsheAgent` can serve as both target and simulated user in
  one container over the same `UnixLlmBridge`. Use `--agent-offline` (not
  `--offline`) when `acpx` is installed during Harbor's setup phase.

```sh
uv run --frozen --project packages/eval/harbor ashe-harbor-run \
  -p <task-or-dataset-dir> \
  -m openai/<target-model> \
  --upstream http://127.0.0.1:8080/v1 \
  --api-key-file /path/to/upstream.key \
  --agent-offline \
  --bridge acp \
  --user-agent ashe_agent_harbor:AsheAgent \
  --user-model openai/<user-model> \
  --user-persona-path <optional-persona.md> \
  --max-window 256000 \
  --bin-dir <optional-repo>/dist/bundle/bin
```

- **Harbor `MultiStepTrial` (`[[steps]]`):** Each step records its session ID
  from `meta.json` and resumes the same SQLite session on subsequent steps via
  `aa exec --local --session <sid>`. On Harbor task timeout (`CancelledError`),
  `AsheAgent` sends `SIGTERM` to `aa` under a bounded wait so `meta.json`,
  `usage.json`, `observe.json`, and `timelines.json` flush cleanly before the
  container stops.

## Scripted multi-window ACP probes (`acp-run`)

Use `acp-run` to drive deterministic multi-turn sessions directly against
`aa acp --local` over stdio NDJSON (without LLM simulator variance), verify
workspace commands and artifact trails, and run isolated post-rollover
`aa fork` recall probes:

```sh
bun packages/eval/src/cli.ts acp-run \
  --scenario /path/to/scenario.json \
  --out-dir /tmp/acp-eval-out \
  --home /tmp/ashe-eval-home \
  --harness-bin dist/bundle/bin/ashe-agent \
  --max-window 256000
```

## Scorecards and A/B comparison

Single-step trials save raw `aa exec --out` artifacts in
`<trial>/agent/ashe-agent/`, a validated ATIF-v1.8 trajectory at
`<trial>/agent/trajectory.json`, and a scorecard at
`<trial>/agent/ashe-agent/scorecard.json` (summarized in Harbor's `result.json`
under `agent_result.metadata.ashe_agent_scorecard`). Harbor `MultiStepTrial`
(`[[steps]]`) trials move per-step agent artifacts under
`<trial>/steps/<step>/agent/ashe-agent/`, which `scorecard --dir`, `--job`, and
`--compare` resolve automatically. In `ACPBridge` simulated-user trials,
`aa acp --out` writes target-agent raw artifacts to `<trial>/agent/ashe-agent/`
(inspectable with `scorecard --dir <trial>`), while Harbor invokes
`populate_context_post_run` on `user_agent` (writing `<trial>/user-agent/trajectory.json`
and `user-agent/ashe-agent/scorecard.json` when `user_agent` is `AsheAgent`).
Scorecards report per-window token/cache stats, post-rollover re-read thrash
(`file_read` and repeated `shell_command` calls in the first 5 main tool calls
after rollover), timeline open/problem resolution and decision counts, and
multi-turn clarification counts.

Inspect a single trial, summarize a Harbor job, or compare two jobs (aggregating
multi-attempt tasks cleanly):

```sh
bun packages/eval/src/cli.ts scorecard --dir <trial-or-aa-exec-out-dir> [--write] [--json]
bun packages/eval/src/cli.ts scorecard --job <harbor-job-dir> [--json]
bun packages/eval/src/cli.ts scorecard --compare <baseline-job-dir> <candidate-job-dir>
```

## Tests

The fast gate (`bun run gate`) typechecks `packages/eval` and runs its unit,
component, and Harbor-pin conformance tests. To run the Python Harbor adapter
and Unix-socket bridge suite hermetically with `--frozen` and an explicit
environment allowlist:

```sh
bun run test:eval-harbor
```
