#!/usr/bin/env bun
/**
 * The `ashe-agent-web` command line entry point.
 * Dispatches the bounded `artifact-bundle-worker` subprocess and `--version`
 * before importing server, store, and telemetry modules.
 */
declare const ASHE_AGENT_REVISION: string | undefined

const revision = typeof ASHE_AGENT_REVISION === "undefined" ? "unknown" : ASHE_AGENT_REVISION

const [command, ...rest] = process.argv.slice(2)
if (command === "artifact-bundle-worker") {
  const { runArtifactBundleWorker } = await import("./artifacts/worker.ts")
  try {
    await runArtifactBundleWorker()
  } catch (error) {
    process.stderr.write(
      `ashe-agent-web: artifact bundle worker failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exit(1)
  }
} else if (command === "--version" || command === "version") {
  process.stdout.write(`${revision}\n`)
} else {
  const { runWebCli } = await import("./cli.ts")
  await runWebCli(revision, command, rest)
}

export {}
