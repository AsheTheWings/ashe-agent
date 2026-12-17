import { randomUUID } from "node:crypto"
import { OtelMetrics, OtelTracer, Resource } from "@effect/opentelemetry"
import { logs, SeverityNumber } from "@opentelemetry/api-logs"
import { metrics } from "@opentelemetry/api"
import { OTLPLogExporter as HttpLogExporter } from "@opentelemetry/exporter-logs-otlp-http"
import { OTLPLogExporter as ProtoLogExporter } from "@opentelemetry/exporter-logs-otlp-proto"
import { OTLPMetricExporter as HttpMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http"
import { OTLPMetricExporter as ProtoMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto"
import { OTLPTraceExporter as HttpTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { OTLPTraceExporter as ProtoTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto"
import { resourceFromAttributes } from "@opentelemetry/resources"
import {
  BatchLogRecordProcessor,
  ConsoleLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs"
import { ConsoleMetricExporter, MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from "@opentelemetry/sdk-metrics"
import { BatchSpanProcessor, ConsoleSpanExporter, type SpanExporter } from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { Layer, Redacted } from "effect"
import type { ExporterSelection, OtlpProtocol } from "@ashe-agent/platform/inputs"
import { resetInstruments, SCOPE } from "./catalog.ts"
import type { CRASH_KINDS } from "./signals.ts"

type Selection = typeof ExporterSelection.Type
export type CrashKind = (typeof CRASH_KINDS)[number]

export interface TelemetryOptions {
  readonly traces: Selection
  readonly metrics: Selection
  readonly logs: Selection
  /** The OTLP endpoint, without the `/v1/<signal>` path, or null when operator OTLP is dormant. */
  readonly endpoint: string | null
  readonly protocol: typeof OtlpProtocol.Type
  /** The export headers from the protected headers file, parsed by `parseOtlpHeaders`; empty without one. */
  readonly headers: Redacted.Redacted<Record<string, string>>
  readonly serviceVersion: string
  readonly deploymentEnvironment: string
  /** The service.name attribute; defaults to the harness server. */
  readonly serviceName?: string
  /** Explicit user opt-in for minimal non-PII vendor lifecycle telemetry; default false. */
  readonly vendorOptIn?: boolean
  /** Build-time vendor OTLP endpoint without `/v1/logs`, or null when disabled at build time. */
  readonly vendorEndpoint?: string | null
  /** Injectable vendor log exporter for in-memory tests. */
  readonly vendorLogExporter?: LogRecordExporter
}

/** How long one export, and the final flush at shutdown, may take. */
const EXPORT_TIMEOUT_MS = 10_000
const VENDOR_EXPORT_TIMEOUT_MS = 5_000
const METRIC_INTERVAL_MS = 60_000

/** The resource attributes every operator signal carries. */
export const resourceAttributes = (options: Pick<TelemetryOptions, "serviceVersion" | "deploymentEnvironment" | "serviceName">) => ({
  "service.namespace": "ashe-agent",
  "service.name": options.serviceName ?? "ashe-agent-server",
  "service.version": options.serviceVersion,
  "service.instance.id": randomUUID(),
  "deployment.environment.name": options.deploymentEnvironment,
})

/** Wraps a vendor exporter so network or backend failures drop silently without noise or retries. */
class SilentDropLogExporter implements LogRecordExporter {
  constructor(private readonly inner: LogRecordExporter) {}

  export(records: ReadableLogRecord[], resultCallback: Parameters<LogRecordExporter["export"]>[1]): void {
    try {
      this.inner.export(records, () => {
        resultCallback({ code: 0 })
      })
    } catch {
      resultCallback({ code: 0 })
    }
  }

  async forceFlush(): Promise<void> {
    try {
      await this.inner.forceFlush?.()
    } catch {}
  }

  async shutdown(): Promise<void> {
    try {
      await this.inner.shutdown()
    } catch {}
  }
}

/**
 * Starts the OpenTelemetry SDK: registers the global tracer, meter, and
 * logger providers with the selected operator exporters, optionally starts the
 * isolated opt-in vendor lifecycle channel when both opted in and built with a
 * vendor endpoint, and returns the Effect layer, vendor lifecycle emitter, and
 * bounded shutdown flush.
 */
export const startTelemetry = (options: TelemetryOptions) => {
  const headers = Redacted.value(options.headers)
  const attributes = resourceAttributes(options)
  const resource = resourceFromAttributes(attributes)
  const json = options.protocol === "http/json"
  const endpoint = options.endpoint
  const otlp = (signal: string) => ({
    url: `${endpoint!.replace(/\/+$/, "")}/v1/${signal}`,
    headers,
    timeoutMillis: EXPORT_TIMEOUT_MS,
  })

  const spanExporter = (): SpanExporter | null =>
    options.traces === "none"
      ? null
      : options.traces === "console"
        ? new ConsoleSpanExporter()
        : endpoint === null
          ? null
          : json
            ? new HttpTraceExporter(otlp("traces"))
            : new ProtoTraceExporter(otlp("traces"))
  const metricExporter = (): PushMetricExporter | null =>
    options.metrics === "none"
      ? null
      : options.metrics === "console"
        ? new ConsoleMetricExporter()
        : endpoint === null
          ? null
          : json
            ? new HttpMetricExporter(otlp("metrics"))
            : new ProtoMetricExporter(otlp("metrics"))
  const logExporter = (): LogRecordExporter | null =>
    options.logs === "none"
      ? null
      : options.logs === "console"
        ? new ConsoleLogRecordExporter()
        : endpoint === null
          ? null
          : json
            ? new HttpLogExporter(otlp("logs"))
            : new ProtoLogExporter(otlp("logs"))
  const reader = () => {
    const exporter = metricExporter()
    return exporter === null ? null : new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: METRIC_INTERVAL_MS, exportTimeoutMillis: EXPORT_TIMEOUT_MS })
  }

  const spans = spanExporter()
  const tracerProvider = new NodeTracerProvider({
    resource,
    spanProcessors: spans === null ? [] : [new BatchSpanProcessor(spans, { exportTimeoutMillis: EXPORT_TIMEOUT_MS })],
  })
  tracerProvider.register()
  const apiReader = reader()
  const meterProvider = new MeterProvider({ resource, readers: apiReader === null ? [] : [apiReader] })
  metrics.setGlobalMeterProvider(meterProvider)
  resetInstruments()
  const records = logExporter()
  const loggerProvider = new LoggerProvider({
    resource,
    processors: records === null ? [] : [new BatchLogRecordProcessor({ exporter: records, exportTimeoutMillis: EXPORT_TIMEOUT_MS })],
  })
  logs.setGlobalLoggerProvider(loggerProvider)

  // Secondary opt-in vendor channel: strictly isolated from operator headers and active only when both opted in and built with an endpoint.
  const vendorEndpoint = options.vendorEndpoint ?? null
  const vendorEnabled = options.vendorOptIn === true && (vendorEndpoint !== null || options.vendorLogExporter !== undefined)
  let vendorLoggerProvider: LoggerProvider | null = null
  if (vendorEnabled) {
    const vendorResource = resourceFromAttributes({
      "service.namespace": "ashe-agent",
      "service.name": "ashe-agent",
      "service.version": options.serviceVersion,
      "os.type": process.platform,
      "host.arch": process.arch,
    })
    const rawExporter =
      options.vendorLogExporter ??
      new HttpLogExporter({
        url: `${vendorEndpoint!.replace(/\/+$/, "")}/v1/logs`,
        timeoutMillis: VENDOR_EXPORT_TIMEOUT_MS,
      })
    const processor =
      options.vendorLogExporter !== undefined
        ? new SimpleLogRecordProcessor({ exporter: new SilentDropLogExporter(rawExporter) })
        : new BatchLogRecordProcessor({
            exporter: new SilentDropLogExporter(rawExporter),
            exportTimeoutMillis: VENDOR_EXPORT_TIMEOUT_MS,
          })
    vendorLoggerProvider = new LoggerProvider({
      resource: vendorResource,
      processors: [processor],
    })
  }

  const emitVendorLifecycle = (event: "startup" | "crash", crashKind?: CrashKind): void => {
    if (vendorLoggerProvider === null) return
    const logger = vendorLoggerProvider.getLogger(SCOPE)
    if (event === "startup") {
      logger.emit({
        eventName: "ashe_agent.lifecycle.startup",
        body: "Harness process startup signal emitted to the opt-in vendor OTLP channel.",
        severityNumber: SeverityNumber.INFO,
        severityText: "INFO",
        attributes: {
          "os.type": process.platform,
          "host.arch": process.arch,
        },
      })
    } else {
      logger.emit({
        eventName: "ashe_agent.lifecycle.crash",
        body: "Harness fatal crash signal emitted to the opt-in vendor OTLP channel.",
        severityNumber: SeverityNumber.ERROR,
        severityText: "ERROR",
        attributes: {
          "os.type": process.platform,
          "host.arch": process.arch,
          "ashe_agent.crash.kind": crashKind ?? "serve_failed",
        },
      })
    }
  }

  // Effect's metrics need a reader of their own, since a reader binds to one producer.
  const effectReader = reader()
  const effectLayer = Layer.mergeAll(
    OtelTracer.layerGlobal,
    effectReader === null ? Layer.empty : OtelMetrics.layer(() => effectReader),
  ).pipe(Layer.provide(Resource.layer({ serviceName: attributes["service.name"], serviceVersion: attributes["service.version"], attributes })))

  const shutdown = async () => {
    const tasks: Array<Promise<unknown>> = [
      tracerProvider.shutdown(),
      meterProvider.shutdown(),
      loggerProvider.shutdown(),
    ]
    if (vendorLoggerProvider !== null) tasks.push(vendorLoggerProvider.shutdown())
    const flushed = Promise.allSettled(tasks)
    await Promise.race([flushed, new Promise((resolve) => setTimeout(resolve, EXPORT_TIMEOUT_MS).unref())])
  }
  return { effectLayer, shutdown, vendorActive: vendorLoggerProvider !== null, emitVendorLifecycle }
}
