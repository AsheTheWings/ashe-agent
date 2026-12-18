# Testing

Tests run on `bun test` under the pinned Bun. Every test command runs the
tests with only `PATH`, a temporary `HOME`, `TMPDIR`, `LANG`, and `TZ` in
their environment, so no developer or production input reaches them;
`bun run test:qualification` adds only the path of the bundle it
qualifies.

## Fast gate

`bun run gate` typechecks the repository and runs the unit, component,
and conformance tests. CI runs it first; see [CI](#ci).

## Test classes

A test's class is the suffix of its file name.

| Class | File suffix | Command | Boundary |
| --- | --- | --- | --- |
| unit | `.unit.test.ts` | `bun run test:unit` | pure functions: no filesystem, sockets, processes, process configuration, or waits |
| component | `.component.test.ts` | `bun run test:component` | the session hub, remote client, and turn loop in the test's process, with fake project-owned ports (`ModelPort`, `RemoteSocket`, tools), on SQLite in the test's temporary directory; code mode programs in the interpreter |
| integration | `.integration.test.ts` | `bun run test:integration` | real SQLite files, `ashe-agent`, `aa`, bash processes, loopback WebSocket servers and remote client servers, and fake upstream APIs on dynamic loopback ports, with files in a run-owned temporary directory |
| conformance | `.conformance.test.ts` | `bun run test:conformance` | read-only checks that generated files, package boundaries, embedded migrations, pins, and versions match their sources |
| qualification | `.qualification.test.ts` | `bun run test:qualification [<bundle>]` | the compiled single multi-call `bin/ashe-agent` binary of a built bundle and/or packed npm `.tgz` tarballs (`--npm-dir <dir>`), extracted or installed with `npm install --ignore-scripts` into a run-owned directory and exercised against run-owned state and fake loopback services |

CI runs the integration tests after the fast gate. Remote integration tests
connect real `ProtocolServer` and `ConnectionManager` instances to run-owned
loopback WebSocket remote servers and exercise `ashe-agent connect` and
`disconnect`, multi-connection isolation, single-client JSON-RPC turns,
uploads and chunked retained content downloads over virtual HTTP, mid-stream
`remote.http.cancel`, reconnect after remote server restart, permanent
revocation, and HTTP `401` upgrade refusal. Daemon integration tests verify
single-instance `up`/`status`/`logs`/`down` lifecycle over the control socket.

Process-spawning conversion and worker tests use the integration class. The
content component tests cover multi-part observation bounds, compatible
historical media, actual rendered measurement provenance, retention fallback,
and final file reclamation. Integration coverage proves bounded native PDF
reads via the worker, historical result images and PDF windows, page
continuation and provenance, projected native and raster media estimates,
provider `input_image` and `input_file` shapes, current and historical result
media measurement, and final fork reclamation. Semantic integration tests
cover request-boundary selection through successful, failed, canceled,
restarted, forked, and rewound history. ContextManagement component tests match
committed calls with the snapshots produced through clearing and inclusion
changes, while context integration repeats that selection through
real-persistence clearings, forks, and rewinds. Worker integration tests prove
queued loads wait for an active slot, a deferred load's cancellation releases
the slot, and an unbounded invocation rejects before stdin is read.

## Acceptance scenarios

- Migration scenarios run against real SQLite databases: a clean schema, a
  representative earlier database, ledger drift and gaps, login-sender
  normalization and table drops, recoverable preserved facts, explicit
  unavailable historical boundaries, and a clean no-op rerun.
  [Storage](storage.md#migrations) owns the invariants.
- Crash scenarios interrupt committed and provisional model calls, turns,
  fork finalization, context workflows, restores, and retained content, then
  restart and prove that effects are not replayed and unfinished output is
  not promoted. [Sessions](sessions.md#restart) owns recovery behavior.
- Media scenarios exercise bounded native PDFs, rendered page windows,
  Responses `input_image` and `input_file` shapes, cleared and unsupported
  media measurement, bounded worker failure, and final reference
  reclamation. [Content](content.md) owns the routes and limits.
- Owner-access scenarios authenticate with synthetic API tokens, verify
  Protocol v3 capability negotiation, exercise token revocation, reject any
  request carrying an `Origin` header with `403`, and check cache, ownership,
  missing-representation, and attachment response headers.
  [Authentication](authentication.md) and [protocol](protocol.md#methods) own
  the contracts.
- Remote scenarios cover unit URL/TLS/backoff/chunk-size bounds, component
  single-client `remote.rpc` dispatch, `remote:<connectionName>:<harnessRecordId>`
  upload ownership isolation across connections, registration cleanup on
  disconnect, virtual HTTP allowlisting, concurrent HTTP cap `16`, connection
  outbound backpressure (`16 MiB`), heartbeats, and permanent rejection
  telemetry, plus real loopback remote server integration tests.
- Exact-artifact qualification runs the built single-binary bundle (and packed
  npm tarballs via `npm install --ignore-scripts`), including peer-session
  submission, subscription delivery, SQL discovery, conversion isolation,
  reaping, main-server survival, `aa exec --local` / `aa acp --local` via
  `bin/ashe-agent __cli` and npm-installed `aa`, and `ashe-agent connect` +
  `down` remote smoke checks.

`bun run typecheck` runs the TypeScript checker across the workspace.

`bun run test:eval-harbor` runs the Python Harbor `0.28.0` adapter and
Unix-socket bridge tests under `uv run --frozen --project packages/eval/harbor`
with the same explicit environment allowlist; see [evaluation](evaluation.md).

Each test command prints the seed of its randomized tests, which also
appears in their names. Supplying the reported seed through the explicit
test-input allowlist reruns them with the same values; the command gives
the seed to the tests as a build-time constant, not through their
environment.

## Bundle and release gate

`bun run bundle` builds, from a worktree without changes, the unified
multi-call executable (`bin/ashe-agent`, compiled from `scripts/bin-entry.ts`)
for the selected target (default `linux-x64`, supporting `linux-x64`,
`linux-arm64`, `darwin-arm64`, `darwin-x64`, and `windows-x64`, with optional
`--version <semver>` and `--vendor-telemetry-endpoint <url>`), stamped with the
commit (and SemVer on tag builds), and packages it with the content, shell, and
codemode license/notice files (`NOTICE-content`, `PDFIUM_LICENSE`,
`PDFIUM_THIRD_PARTY_NOTICES`, `LICENSE-pngjs`, `LICENSE-pdfium-wrapper`,
`NOTICE-shell`, `LICENSE-shell`, and `LICENSE-codemode`) into
`dist/ashe-agent-<target>.tar`. `bun run release-bundle -- --version <semver>`
builds all five targets and packs the five platform npm `.tgz` tarballs
(`ashe-agent-<target>-<semver>.tgz`), the wrapper npm `.tgz` tarball
(`ashe-agent-<semver>.tgz`), and `SHA256SUMS.txt` into `dist/release/` and
`dist/ashe-agent-release.tar`.

`bun run test:qualification` qualifies that bundle, packed npm tarballs
(`--npm-dir <dir>`), or both: it verifies that `bin/ashe-agent __cli --version`
matches `bin/ashe-agent --version` and that no `bin/aa` executable or `web/`
directory is present in the bundle, verifies `ASHE_AGENT_HOME` config scoping,
`__cli exec --local`, and `__cli acp --local`, migrates, creates an API token,
authenticates over Protocol v3 WebSocket, and exercises a steering-created turn
boundary, one session-owned permission action, a shell timeout followed by model
continuation, and a `file_read` of a docx. It runs the bundled conversion
worker on a real PDF, checks its PNG output and geometry, proves that a direct
unbounded launch and a constraining data limit fail closed, and verifies
wall-deadline, output-cap, and full-queue reaping. It exercises cross-session
submission and subscription, `db dump-agent-dbs`, the documented `sqlite3
-readonly` queries (requiring `sqlite3` on `PATH`), and an end-to-end
`ashe-agent connect` + `down` remote smoke check against a loopback remote
server. When `dist/release/SHA256SUMS.txt` is present (or `--npm-dir <dir>` is
passed), it also installs the exact packed `ashe-agent` and
`ashe-agent-linux-x64` `.tgz` tarballs into an isolated prefix with
`npm install --ignore-scripts` and verifies both `ashe-agent --version` and
`aa --version` report `<version>+<revision>` and run `aa check`. The worker
qualification needs util-linux `prlimit`.

`bun run release-gate` is the release gate: the fast gate, integration tests,
and building and qualifying `dist/ashe-agent-linux-x64.tar`.

## CI

CI runs on GitHub-hosted runners. Every non-draft pull request, every
default-branch push, every `v<version>` tag push, and every manual dispatch
runs the fast gate, the integration tests, the bundle build, and qualification
of that bundle. Pull request runs receive no secrets and no OIDC token, and no
workflow uses `pull_request_target`; the repository requires approval before
the workflows of any outside contributor's pull request run.

On a default-branch push, a manual dispatch on a branch, or a `v<version>` tag
push on `main`, the job that qualified the bundle publishes it to the artifact
registry named by the `ARTIFACT_REGISTRY` repository variable via one `oras
push` with the job's OIDC token to
`ashe-agent/<area>:<commit>-<run id>-<run attempt>`, where the area is
`default` on `main`, `branches` on other branches, and `releases` on valid
SemVer 2.0.0 `v<version>` tags on `main` (building `dist/ashe-agent-release.tar`
and qualifying the exact packed npm `.tgz` tarballs in `dist/release/` with
`npm install --ignore-scripts` before pushing). On `v<version>` tag runs, the
downstream `release` job runs on `ubuntu-24.04` with pinned Node `>= 22.14.0` /
npm `>= 11.5.1` and OIDC permissions (`id-token: write`, `contents: write`, zero
`NPM_TOKEN` secrets), pulls that exact artifact by digest from
`ashe-agent/releases`, verifies the manifest and layer digests plus
`SHA256SUMS.txt`, publishes all five `ashe-agent-<target>` packages to
`https://registry.npmjs.org` via npm OIDC Trusted Publishing (`--access public
--ignore-scripts`, using `--tag next` for prerelease versions and `--tag latest`
otherwise), waits for all five to resolve via `npm view --prefer-online`,
publishes `ashe-agent` last, and creates a notes-only GitHub Release from
commits since the previous `v*` tag with zero binary assets attached. The `oras`
it runs is a pinned release whose archive and binary SHA-256 it checks first.
