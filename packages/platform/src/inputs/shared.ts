import { Schema } from "effect"
import {
  AbsolutePath,
  ExporterSelection,
  HttpUrl,
  NullablePath,
  OtlpProtocol,
  PositiveInt,
  Profile,
} from "./shapes.ts"
import { both, configuration, scoped, type ProtectedInput } from "./types.ts"

const MiB = 1024 ** 2
const GiB = 1024 * MiB

export const profileInput = <P extends string>(processes: ReadonlyArray<P>) =>
  configuration<typeof Profile, P>({
    description: "Profile selecting the defaults: development or production. It has no default.",
    env: "ASHE_AGENT_PROFILE",
    codec: "string",
    schema: Profile,
    configFile: false,
    processes,
    defaults: {},
  })

export const homeInput = <P extends string>(processes: ReadonlyArray<P>) =>
  configuration<typeof NullablePath, P>({
    description:
      "Optional root directory overriding default config, state, cache, instructions, titles, and skill paths; unset uses XDG base directories.",
    env: "ASHE_AGENT_HOME",
    codec: "string",
    schema: NullablePath,
    configFile: false,
    processes,
    defaults: both(() => null),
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
    defaults: both((dirs) =>
      scoped(dirs, options.defaultFileName, `${dirs.configHome}/ashe-agent/${options.defaultFileName}`),
    ),
  })

/** Shared OpenTelemetry exporter and environment inputs for any instrumented process. */
export const telemetryInputs = <P extends string>(processes: ReadonlyArray<P>) => ({
  tracesExporter: configuration<typeof ExporterSelection, P>({
    description: "Trace exporter: otlp, console, or none.",
    env: "OTEL_TRACES_EXPORTER",
    codec: "string",
    schema: ExporterSelection,
    processes,
    defaults: both(() => "otlp" as const),
  }),
  metricsExporter: configuration<typeof ExporterSelection, P>({
    description: "Metric exporter: otlp, console, or none.",
    env: "OTEL_METRICS_EXPORTER",
    codec: "string",
    schema: ExporterSelection,
    processes,
    defaults: both(() => "otlp" as const),
  }),
  logsExporter: configuration<typeof ExporterSelection, P>({
    description: "Log exporter: otlp, console, or none.",
    env: "OTEL_LOGS_EXPORTER",
    codec: "string",
    schema: ExporterSelection,
    processes,
    defaults: both(() => "otlp" as const),
  }),
  otlpEndpoint: configuration<typeof HttpUrl, P>({
    description: "OTLP endpoint the otlp exporters send to.",
    env: "OTEL_EXPORTER_OTLP_ENDPOINT",
    codec: "string",
    schema: HttpUrl,
    processes,
    defaults: { development: () => "http://127.0.0.1:4318" },
  }),
  otlpProtocol: configuration<typeof OtlpProtocol, P>({
    description: "OTLP transport protocol.",
    env: "OTEL_EXPORTER_OTLP_PROTOCOL",
    codec: "string",
    schema: OtlpProtocol,
    processes,
    defaults: both(() => "http/protobuf" as const),
  }),
  otlpHeadersFile: configuration<typeof NullablePath, P>({
    description: "Optional path of the protected file holding OTLP export headers as key=value pairs.",
    env: "ASHE_AGENT_OTLP_HEADERS_FILE",
    codec: "string",
    schema: NullablePath,
    processes,
    defaults: both(() => null),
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
    defaults: { development: () => "development" },
  }),
})

/** Shared prlimit bounded-worker resource ceiling inputs. */
export const workerLimitInputs = <P extends string>(processes: ReadonlyArray<P>) => ({
  conversionPrlimitPath: configuration<typeof AbsolutePath, P>({
    description: "util-linux prlimit executable that launches bounded conversion and artifact compiler workers.",
    env: "ASHE_AGENT_CONVERSION_PRLIMIT_PATH",
    codec: "string",
    schema: AbsolutePath,
    processes,
    defaults: both(() => "/usr/bin/prlimit"),
  }),
  conversionDataLimitBytes: configuration<typeof PositiveInt, P>({
    description: "RLIMIT_DATA virtual private-data ceiling for one bounded worker.",
    env: "ASHE_AGENT_CONVERSION_DATA_LIMIT_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes,
    defaults: both(() => 4 * GiB),
  }),
  conversionStackLimitBytes: configuration<typeof PositiveInt, P>({
    description: "RLIMIT_STACK ceiling for one bounded worker.",
    env: "ASHE_AGENT_CONVERSION_STACK_LIMIT_BYTES",
    codec: "json",
    schema: PositiveInt,
    processes,
    defaults: both(() => 8 * MiB),
  }),
  conversionCpuSeconds: configuration<typeof PositiveInt, P>({
    description: "RLIMIT_CPU seconds for one bounded worker.",
    env: "ASHE_AGENT_CONVERSION_CPU_SECONDS",
    codec: "json",
    schema: PositiveInt,
    processes,
    defaults: both(() => 20),
  }),
  conversionActiveWorkers: configuration<typeof PositiveInt, P>({
    description: "Bounded workers the process runs concurrently.",
    env: "ASHE_AGENT_CONVERSION_ACTIVE_WORKERS",
    codec: "json",
    schema: PositiveInt,
    processes,
    defaults: both(() => 2),
  }),
  conversionQueuedJobs: configuration<typeof PositiveInt, P>({
    description: "Bounded worker jobs the process queues.",
    env: "ASHE_AGENT_CONVERSION_QUEUED_JOBS",
    codec: "json",
    schema: PositiveInt,
    processes,
    defaults: both(() => 16),
  }),
})
