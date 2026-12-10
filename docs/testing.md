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
| component | `.component.test.ts` | `bun run test:component` | the session hub and turn loop in the test's process, with a fake model port and fake tools, on a SQLite file in the test's own temporary directory; code mode programs in the interpreter, in the test's process; Chat, Session, and Window snapshots rendering through fake client ports |
| integration | `.integration.test.ts` | `bun run test:integration` | real SQLite files, `ashe-agent`, `aa`, web backend, shared-state synchronization, bash processes, WebSocket connections, and fake upstream APIs on loopback ports the test creates, with files in its own temporary directory |
| conformance | `.conformance.test.ts` | `bun run test:conformance` | read-only checks that generated files, pins, and versions match their sources |
| qualification | `.qualification.test.ts` | `bun run test:qualification [<bundle>]` | the harness binary, `aa` CLI binary, web backend, and browser build of a built bundle, extracted into the test's own directory; the binaries run against run-owned state and fake loopback services |

CI runs the integration tests after the fast gate. The GitHub sign-in
suite uses a run-owned fake GitHub to exercise the owner, rejection,
expiration, upstream failures, and callback telemetry without real
credentials. Development web integration checks use real Vite on dynamic
loopback ports and synthetic configuration.

Process-spawning conversion and worker tests use the integration class. The
content component tests cover multi-part observation bounds, compatible
historical media, actual rendered measurement provenance, retention fallback,
and final file reclamation. Integration coverage proves bounded native PDF
reads via the worker, historical result images and PDF windows, page
continuation and provenance, projected native and raster media estimates,
provider `input_image` and `input_file` shapes, current and historical result
media measurement, and final fork reclamation. Semantic integration tests
cover request-boundary selection through successful, failed, canceled,
restarted, forked, and rewound history.
ContextManagement component tests match committed calls with the snapshots produced
through clearing and inclusion changes, while context integration repeats that
selection through real-persistence clearings, forks, and rewinds. Worker
integration tests prove queued loads wait for an active slot, a deferred load's
cancellation releases the slot, and an unbounded invocation rejects before
stdin is read.

## Acceptance scenarios

- Migration scenarios run against real SQLite databases: a clean schema, a
  representative earlier database, ledger drift and gaps, recoverable
  preserved facts, explicit unavailable historical boundaries, and a clean
  no-op rerun. [Storage](storage.md#migrations) owns the invariants.
- Crash scenarios interrupt committed and provisional model calls, turns,
  fork finalization, context workflows, restores, and retained content, then
  restart and prove that effects are not replayed and unfinished output is
  not promoted. [Sessions](sessions.md#restart) owns recovery behavior.
- Media scenarios exercise bounded native PDFs, rendered page windows,
  Responses `input_image` and `input_file` shapes, cleared and unsupported
  media measurement, bounded worker failure, and final reference
  reclamation. [Content](content.md) owns the routes and limits.
- Owner-access scenarios authenticate with synthetic access and API
  credentials, exercise expiry and revocation, verify nullable API-token
  expiry, and check origin, cache, ownership, missing-representation, and
  attachment response headers. [Authentication](authentication.md) and
  [protocol](protocol.md#methods) own the contracts.
- Minimal-client scenarios use the protocol client directly for session
  creation, selection submission, fork, rewind, subscription, and
  retained-content retrieval, independently of the web client's presentation.
- Exact-artifact qualification runs the built bundle and web image, including
  peer-session submission, subscription delivery, SQL discovery,
  conversion isolation, reaping, and main-server survival. The test class
  uses only the extracted artifact and a fake model service on a run-owned
  loopback port. The web backend qualification serves the built shell,
  validates credential authority, observes without a browser, registers the
  `artifact_*` tools, runs the `prlimit`-confined `artifact-bundle-worker` TSX
  compiler on `web/bin/ashe-agent-web`, commits shared organization, survives
  replacement, and publishes a consistent dump. The web artifact qualification
  also drives its served browser through a run-owned Caddy edge routing all
  traffic exclusively to `ashe-agent-web` in front of a fake harness: GitHub
  callback, session selection, Alt+I view cycling, Escape, and type-to-focus.
  It needs `caddy`, `prlimit`, and `google-chrome` on `PATH`. The web image
  qualification runs the exact container read-only with a `128m` `/tmp` tmpfs
  against a run-owned fake harness, verifying shell serving, `artifact_*` TSX
  compilation inside the container, `/usr/local/bin/stockfish` execution and
  Chess analysis, `/app/LICENSE-stockfish` notice presence, atomic dual
  `web.sqlite` + `chess.sqlite` dumping, web-state operations, and Full BFF
  HTTP and `/v1/ws` proxying.

`bun run typecheck` runs the TypeScript checker alone, checking the workspace
and the nested `packages/web/shared`, `packages/web/chess` (shared, server,
and client), `packages/web/backend`, and `packages/web/client` (browser and
test/script) configs in parallel.

`bun run test:eval-harbor` runs the Python Harbor `0.28.0` adapter and
Unix-socket bridge tests under `uv run --frozen --project packages/eval/harbor`
with the same explicit environment allowlist; see [evaluation](evaluation.md).

Each test command prints the seed of its randomized tests, which also
appears in their names. Supplying the reported seed through the explicit
test-input allowlist reruns them with the same values; the command gives
the seed to the tests as a build-time constant, not through their
environment.

## Bundle and release gate

`bun run bundle` builds, from a worktree without changes, the server, the
`aa` CLI client, and the web backend as `bun build --compile` executables
for linux-x64, the web client's production build and migrations (see
[web client](web-client.md)), all stamped with the commit, and packages
them as `bin/ashe-agent`, `bin/aa`, `web/`, and the content
worker's `NOTICE-content`, `PDFIUM_LICENSE`, `PDFIUM_THIRD_PARTY_NOTICES`,
`LICENSE-pngjs`, `LICENSE-pdfium-wrapper`, `NOTICE-shell`, `LICENSE-shell`,
and `LICENSE-codemode` into
`dist/ashe-agent-linux-x64.tar`. `bun run test:qualification` qualifies
that file, or the bundle it is given: it checks that `bin/aa --version` and
`web/revision.txt` match the revision `bin/ashe-agent --version` prints,
checks `bin/aa` `ASHE_AGENT_HOME` config scoping and `aa exec --local`
against the sibling `bin/ashe-agent` executable, then
migrates, creates an API token, authenticates over WebSocket, and exercises a
steering-created turn boundary, one session-owned permission action, a
shell timeout followed by model continuation, and a `file_read` of a docx. It
runs the bundled conversion worker on a real PDF, checks its PNG output and
geometry, proves that a direct unbounded launch and a constraining data limit
fail closed, and continues the server after a malformed attachment. It also
proves the exact artifact reports wall-deadline, output-cap, and full-queue
failures, reaps its conversion children, and keeps serving. A separate
qualification turn uses the built-in session tools through a fake model to
submit and subscribe to peer work and receive its publication. The bundled notice is
checked for the PDFium WebAssembly digest, and every PDFium inventory entry
must map to a bundled license section or its stated exclusion. It also runs
the documented
`sqlite3 -readonly` database queries against the binary's migrated state,
which needs the official `sqlite3` executable on `PATH`. The worker
qualification needs util-linux `prlimit`.

`bun run release-gate` is the release gate: the fast gate, integration
tests, then the bundle built and qualified, then the web image built with
`bun run web-image` and qualified. It needs Podman and `ORAS`; see
[web client](web-client.md#run-build-and-package).

`bun run test:web-image <layout> <revision>` qualifies the
[web image](web-client.md#run-build-and-package) in an OCI layout as the build
of a commit: it checks the manifest's annotations, then runs the image
read-only in a Podman store of its own run and checks that it serves
that commit's client with its cache headers and writes no console
output. It needs Podman.

## CI

CI runs on GitHub-hosted runners. Every non-draft pull request, every
default-branch push, and every manual dispatch runs the fast gate, the
integration tests, the bundle build, and qualification of that bundle.
Pull request runs receive no secrets and no OIDC token, and no workflow
uses `pull_request_target`; the repository requires approval before the
workflows of any outside contributor's pull request run.

On a default-branch push or a manual dispatch on a branch, the job that
qualified the bundle then publishes it to the host's artifact registry, the
host the `ARTIFACT_REGISTRY` repository variable names: one `oras push`, with
the job's OIDC token, of the bundle as the single layer of
`ashe-agent/<area>:<commit>-<run id>-<run attempt>`, where the area is
`default` on `main` and `branches` elsewhere. Only that job may request
an OIDC token. It checks that the pushed layer is the qualified bundle
and logs `SHA-256: <hex>` for the manifest digest. The `oras` it runs is
a pinned release whose archive and binary SHA-256 it checks first.

The `web-image` workflow runs the same way on the
same events, as its own run: the fast gate, the web build for the
web image, the image built and annotated into an OCI layout, and
qualification of that layout. On a default-branch push or a manual
dispatch on a branch, the job that qualified it pushes the same manifest,
checked against the qualified digest, to
`ashe-agent/<area>:<commit>-<run id>-<run attempt>` and logs
`SHA-256: <hex>` for it.
