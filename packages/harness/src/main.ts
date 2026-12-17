#!/usr/bin/env bun
/**
 * The `ashe-agent` command line entry point.
 * Dispatches bounded worker subprocesses and `--version` before importing
 * server and operator modules so workers start cleanly within tight limits.
 */
declare const ASHE_AGENT_REVISION: string | undefined
declare const ASHE_AGENT_VERSION: string | undefined
declare const ASHE_AGENT_VENDOR_TELEMETRY_ENDPOINT: string | null | undefined

/** The commit the binary was built from, stamped at build time. */
const revision = typeof ASHE_AGENT_REVISION === "undefined" ? "unknown" : ASHE_AGENT_REVISION
/** SemVer version stamped at build time on tag runs, or null for unreleased builds. */
const version = typeof ASHE_AGENT_VERSION === "undefined" ? null : ASHE_AGENT_VERSION
/** Optional build-time vendor OTLP endpoint for opt-in lifecycle telemetry; null by default. */
const vendorTelemetryEndpoint =
  typeof ASHE_AGENT_VENDOR_TELEMETRY_ENDPOINT === "undefined" ? null : ASHE_AGENT_VENDOR_TELEMETRY_ENDPOINT

const displayVersion = version !== null ? `${version}+${revision}` : revision

const [name, ...args] = process.argv.slice(2)
if (name === "conversion-worker") {
  const { runConversionWorker } = await import("./content/worker.ts")
  try {
    await runConversionWorker()
  } catch (error) {
    process.stderr.write(`ashe-agent: conversion worker failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
} else if (name === "--version" || name === "version") {
  process.stdout.write(`AsheAgent ${displayVersion}\n`)
} else {
  const { runCli } = await import("./cli.ts")
  await runCli(displayVersion, name, args, { vendorTelemetryEndpoint })
}

export {}
