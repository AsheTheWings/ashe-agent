import { Schema } from "effect"
import {
  AbsolutePath,
  ExporterSelection,
  HttpUrl,
  NullablePath,
  OtlpProtocol,
  PositiveInt,
} from "./shapes.ts"
import { configuration, joinDir, scoped, type ProtectedInput } from "./types.ts"
import type { InputIssue } from "./resolve.ts"

const MiB = 1024 ** 2
const GiB = 1024 * MiB

export const homeInput = <P extends string>(processes: ReadonlyArray<P>) =>
  configuration<typeof NullablePath, P>({
    description:
      "Optional root directory overriding default config, state, cache, instructions, titles, and skill paths; unset uses XDG base directories.",
    env: "ASHE_AGENT_HOME",
    codec: "string",
    schema: NullablePath,
    configFile: false,
    processes,
    default: () => null,
  })

export const configFileInput = <P extends string>(options: {
  readonly env: string
  readonly description: string
  readonly defaultFileName: string
  readonly processes: ReadonlyArray<P>
}) =>
  configuration<typeof AbsolutePath, P>({
    description: options.description,
    env: options.env,
    codec: "string",
    schema: AbsolutePath,
    configFile: false,
    processes: options.processes,
    default: (dirs) =>
      scoped(dirs, options.defaultFileName, joinDir(dirs.configHome, options.defaultFileName)),
  })

/** Shared OpenTelemetry exporter and environment inputs for any instrumented process. */
export const telemetryInputs = <P extends string>(processes: ReadonlyArray<P>) => ({
  tracesExporter: configuration<typeof ExporterSelection, P>({
    description: "Trace exporter: otlp, console, or none.",
    env: "OTEL_TRACES_EXPORTER",
    codec: "string",
    schema: ExporterSelection,
    processes,
    default: () => "otlp" as const,
  }),
  metricsExporter: configuration<typeof ExporterSelection, P>({
    description: "Metric exporter: otlp, console, or none.",
    env: "OTEL_METRICS_EXPORTER",
    codec: "string",
    schema: ExporterSelection,
    processes,
    default: () => "otlp" as const,
  }),
  logsExporter: configuration<typeof ExporterSelection, P>({
    description: "Log exporter: otlp, console, or none.",
    env: "OTEL_LOGS_EXPORTER",
    codec: "string",
    schema: ExporterSelection,
    processes,
    default: () => "otlp" as const,
  }),
  otlpEndpoint: configuration({
    description: "OTLP endpoint the otlp exporters send to; null leaves operator OTLP dormant unless an OTLP exporter is explicitly enabled.",
    env: "OTEL_EXPORTER_OTLP_ENDPOINT",
    codec: "string",
    schema: Schema.NullOr(HttpUrl),
    processes,
    default: () => null,
  }),
  otlpProtocol: configuration<typeof OtlpProtocol, P>({
    description: "OTLP transport protocol.",
    env: "OTEL_EXPORTER_OTLP_PROTOCOL",
    codec: "string",
    schema: OtlpProtocol,
    processes,
    default: () => "http/protobuf" as const,
  }),
  otlpHeadersFile: configuration<typeof NullablePath, P>({
    description: "Optional path of the protected file holding OTLP export headers as key=value pairs.",
    env: "ASHE_AGENT_OTLP_HEADERS_FILE",
    codec: "string",
    schema: NullablePath,
    processes,
    default: () => null,
  }),
  otlpHeaders: {
    class: "protected",
    description: "OTLP export headers, which may carry credentials.",
    file: "otlpHeadersFile",
    schema: Schema.String,
    processes,
  } satisfies ProtectedInput<typeof Schema.String, P>,
  deploymentEnvironment: configuration<typeof Schema.NonEmptyString, P>({
    description: "Value of the deployment.environment.name telemetry attribute.",
    env: "ASHE_AGENT_DEPLOYMENT_ENVIRONMENT",
    codec: "string",
    schema: Schema.NonEmptyString,
    processes,
    default: () => "local",
  }),
})

/**
 * Fails closed whenever any `OTEL_*_EXPORTER` is explicitly set to `"otlp"` in
 * an env or config-file layer without `OTEL_EXPORTER_OTLP_ENDPOINT`.
 */
export const validateTelemetryInputs = (context: {
  readonly explicitKeys: ReadonlySet<string>
  readonly values: Readonly<Record<string, unknown>>
  readonly issues: Array<InputIssue>
}): void => {
  const exporterKeys = ["tracesExporter", "metricsExporter", "logsExporter"] as const
  const explicitOtlp = exporterKeys.some(
    (key) => context.explicitKeys.has(key) && context.values[key] === "otlp",
  )
  if (explicitOtlp && Object.hasOwn(context.values, "otlpEndpoint") && context.values.otlpEndpoint === null) {
    context.issues.push({
      input: "OTEL_EXPORTER_OTLP_ENDPOINT",
      problem: "is required when an OTEL_*_EXPORTER is explicitly set to otlp",
    })
  }
}

/** Shared bounded-worker resource ceiling inputs. */
export const workerLimitInputs = <P extends string>(processes: ReadonlyArray<P>) => ({
  conversionPrlimitPath: configuration<typeof NullablePath, P>({
    description: "util-linux prlimit executable that launches bounded conversion workers on Linux; null on other platforms.",
    env: "ASHE_AGENT_CONVERSION_PRLIMIT_PATH",
    codec: "string",
    schema: NullablePath,
    processes,
    default: () => (process.platform === "linux" ? "/usr/bin/prlimit" : null),
  }),
  conversionDataLimitBytes: configuration<typeof PositiveInt, P>({
    description: "RLIMIT_DATA virtual private-data ceiling for one bounded worker.",
    env: "ASHE_AGENT_CONVERSION_DATA_LIMIT_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes,
    default: () => 4 * GiB,
  }),
  conversionStackLimitBytes: configuration<typeof PositiveInt, P>({
    description: "RLIMIT_STACK ceiling for one bounded worker.",
    env: "ASHE_AGENT_CONVERSION_STACK_LIMIT_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes,
    default: () => 8 * MiB,
  }),
  conversionCpuSeconds: configuration<typeof PositiveInt, P>({
    description: "RLIMIT_CPU seconds for one bounded worker.",
    env: "ASHE_AGENT_CONVERSION_CPU_SECONDS",
    codec: "json",
    schema: PositiveInt,
    processes,
    default: () => 20,
  }),
  conversionActiveWorkers: configuration<typeof PositiveInt, P>({
    description: "Bounded workers the process runs concurrently.",
    env: "ASHE_AGENT_CONVERSION_ACTIVE_WORKERS",
    codec: "json",
    schema: PositiveInt,
    processes,
    default: () => 2,
  }),
  conversionQueuedJobs: configuration<typeof PositiveInt, P>({
    description: "Bounded worker jobs the process queues.",
    env: "ASHE_AGENT_CONVERSION_QUEUED_JOBS",
    codec: "json",
    schema: PositiveInt,
    processes,
    default: () => 16,
  }),
})
