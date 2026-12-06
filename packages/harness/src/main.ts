#!/usr/bin/env bun
/**
 * The `ashe-agent` command line entry point.
 * Dispatches bounded worker subprocesses and `--version` before importing
 * server and operator modules so workers start cleanly within tight limits.
 */
declare const ASHE_AGENT_REVISION: string | undefined

/** The commit the binary was built from, stamped at build time. */
const revision = typeof ASHE_AGENT_REVISION === "undefined" ? "unknown" : ASHE_AGENT_REVISION

const [name, ...args] = process.argv.slice(2)
if (name === "conversion-worker") {
  const { runConversionWorker } = await import("./content/worker.ts")
  try {
    await runConversionWorker()
  } catch (error) {
    process.stderr.write(`ashe-agent: conversion worker failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
} else if (name === "artifact-bundle-worker") {
  const { runArtifactBundleWorker } = await import("./artifacts/worker.ts")
  try {
    await runArtifactBundleWorker()
  } catch (error) {
    process.stderr.write(`ashe-agent: artifact compiler worker failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
} else if (name === "--version" || name === "version") {
  process.stdout.write(`AsheAgent ${revision}\n`)
} else {
  const { runCli } = await import("./cli.ts")
  await runCli(revision, name, args)
}

export {}
