#!/usr/bin/env bun
/**
 * Unified multi-call binary entry point for `ashe-agent` and `aa`.
 * Dispatches `conversion-worker`, `--version`/`version`, `__cli` (stripping
 * `"__cli"` and lazy-importing `@ashe-agent/cli`), or harness CLI commands
 * (lazy-importing `@ashe-agent/harness/cli`) without `argv[0]` sniffing.
 */
declare const ASHE_AGENT_REVISION: string | undefined
declare const ASHE_AGENT_VERSION: string | undefined
declare const ASHE_AGENT_VENDOR_TELEMETRY_ENDPOINT: string | null | undefined

const revision = typeof ASHE_AGENT_REVISION === "undefined" ? "unknown" : ASHE_AGENT_REVISION
const version = typeof ASHE_AGENT_VERSION === "undefined" ? null : ASHE_AGENT_VERSION
const vendorTelemetryEndpoint =
  typeof ASHE_AGENT_VENDOR_TELEMETRY_ENDPOINT === "undefined" ? null : ASHE_AGENT_VENDOR_TELEMETRY_ENDPOINT
const displayVersion = version !== null ? `${version}+${revision}` : revision

const [first, ...rest] = process.argv.slice(2)
if (first === "conversion-worker") {
  const { runConversionWorker } = await import("../packages/harness/src/content/worker.ts")
  try {
    await runConversionWorker()
  } catch (error) {
    process.stderr.write(`ashe-agent: conversion worker failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
} else if (first === "--version" || first === "version") {
  process.stdout.write(`AsheAgent ${displayVersion}\n`)
} else if (first === "__cli") {
  const { main } = await import("../packages/cli/src/main.ts")
  process.exit(await main(rest))
} else {
  const { runCli } = await import("../packages/harness/src/cli.ts")
  await runCli(displayVersion, first, rest, { vendorTelemetryEndpoint })
}

export {}
