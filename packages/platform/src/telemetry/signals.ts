import {
  context,
  isSpanContextValid,
  metrics,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from "@opentelemetry/api"
import { logs, SeverityNumber } from "@opentelemetry/api-logs"

/** The instrumentation scope shared by every package's signals. */
export const SCOPE = "ashe-agent"

export type AttributeSpec = {
  readonly type: string
  readonly description: string
  readonly values?: ReadonlyArray<string>
}

export type SpanSpec<A extends string = string> = {
  readonly description: string
  readonly attributes: ReadonlyArray<A>
}

export type MetricSpec<A extends string = string> = {
  readonly kind: "histogram" | "counter"
  readonly unit: string
  readonly description: string
  readonly attributes: ReadonlyArray<A>
}

export type LogSpec<A extends string = string> = {
  readonly severity: "ERROR" | "WARN" | "INFO"
  readonly description: string
  readonly attributes: ReadonlyArray<A>
}

export type SignalSlice<
  E extends ReadonlyArray<string> = ReadonlyArray<string>,
  A extends Readonly<Record<string, AttributeSpec>> = Readonly<Record<string, AttributeSpec>>,
  S extends Readonly<Record<string, SpanSpec<keyof A & string>>> = Readonly<Record<string, SpanSpec<string>>>,
  M extends Readonly<Record<string, MetricSpec<keyof A & string>>> = Readonly<Record<string, MetricSpec<string>>>,
  L extends Readonly<Record<string, LogSpec<keyof A & string>>> = Readonly<Record<string, LogSpec<string>>>,
> = {
  readonly errorClasses: E
  readonly attributes: A
  readonly spans: S
  readonly metrics: M
  readonly logs: L
}

const instrumentResetters = new Set<() => void>()

/** Drops cached meter instruments across every registered package emitter. */
export const resetInstruments = () => {
  for (const reset of instrumentResetters) reset()
}

/** What a traced operation may add to its span before it ends. */
export interface SpanNotes<AttributeName extends string, ErrorClass extends string> {
  readonly set: (attributes: Partial<Record<AttributeName, string | boolean | number>>) => void
  /** Marks the span failed with `errorClass`, though the operation goes on. */
  readonly fail: (errorClass: ErrorClass) => void
}

/** The context with `span` active under `parent`. */
export const withSpan = (span: Span, parent: Context = context.active()) => trace.setSpan(parent, span)

const otelContextWith = <A>(span: Span, parent: Context, work: () => A): A =>
  context.with(trace.setSpan(parent, span), work)

const canceled = (error: unknown, signal: AbortSignal | undefined) =>
  signal?.aborted === true || (error instanceof DOMException && error.name === "AbortError")

/**
 * Creates a typed OpenTelemetry emitter strictly scoped to one package's
 * declared signal slice, registering its instrument caches with `resetInstruments`.
 */
export const createSignalEmitter = <
  const E extends ReadonlyArray<string>,
  const A extends Readonly<Record<string, AttributeSpec>>,
  const S extends Readonly<Record<string, SpanSpec<keyof A & string>>>,
  const M extends Readonly<Record<string, MetricSpec<keyof A & string>>>,
  const L extends Readonly<Record<string, LogSpec<keyof A & string>>>,
>(
  slice: SignalSlice<E, A, S, M, L>,
) => {
  type ErrorClass = E[number]
  type AttributeName = keyof A & string
  type AttributeValue = string | boolean | number
  type SignalAttributes = Partial<Record<AttributeName, AttributeValue>>
  type SpanName = keyof S & string
  type MetricName = keyof M & string
  type HistogramName = { [Name in MetricName]: M[Name]["kind"] extends "histogram" ? Name : never }[MetricName]
  type CounterName = { [Name in MetricName]: M[Name]["kind"] extends "counter" ? Name : never }[MetricName]
  type LogName = keyof L & string
  type Failure = ErrorClass | ((error: unknown) => ErrorClass)

  const tracer = () => trace.getTracer(SCOPE)

  const histograms = new Map<HistogramName, ReturnType<ReturnType<typeof metrics.getMeter>["createHistogram"]>>()
  const histogram = (name: HistogramName) => {
    let instrument = histograms.get(name)
    if (instrument === undefined) {
      const spec = slice.metrics[name]!
      instrument = metrics.getMeter(SCOPE).createHistogram(name, { unit: spec.unit, description: spec.description })
      histograms.set(name, instrument)
    }
    return instrument
  }

  const counters = new Map<CounterName, ReturnType<ReturnType<typeof metrics.getMeter>["createCounter"]>>()
  const counter = (name: CounterName) => {
    let instrument = counters.get(name)
    if (instrument === undefined) {
      const spec = slice.metrics[name]!
      instrument = metrics.getMeter(SCOPE).createCounter(name, { unit: spec.unit, description: spec.description })
      counters.set(name, instrument)
    }
    return instrument
  }

  instrumentResetters.add(() => {
    histograms.clear()
    counters.clear()
  })

  const isErrorClass = (code: string): code is ErrorClass =>
    (slice.errorClasses as ReadonlyArray<string>).includes(code)

  const recordDuration = (name: HistogramName, value: number, attributes: SignalAttributes) =>
    histogram(name).record(value, attributes as Attributes)

  const countOne = (name: CounterName, attributes: SignalAttributes) =>
    counter(name).add(1, attributes as Attributes)

  const startSpan = (name: SpanName, attributes: SignalAttributes, parent: Context = context.active()): Span =>
    tracer().startSpan(name, { attributes: attributes as Attributes }, parent)

  const startLinkedRootSpan = (
    name: SpanName,
    attributes: SignalAttributes,
    origin: Context = context.active(),
  ): Span => {
    const link = trace.getSpanContext(origin)
    return tracer().startSpan(
      name,
      {
        attributes: attributes as Attributes,
        ...(link !== undefined && isSpanContextValid(link) ? { links: [{ context: link }] } : {}),
      },
      ROOT_CONTEXT,
    )
  }

  const endSpan = (span: Span, attributes: SignalAttributes = {}, errorClass?: ErrorClass) => {
    span.setAttributes(attributes as Attributes)
    if (errorClass !== undefined) {
      span.setAttribute("error.type", errorClass)
      span.setStatus({ code: SpanStatusCode.ERROR })
    }
    span.end()
  }

  const notesOf = (span: Span) => {
    let failed: ErrorClass | undefined
    const notes: SpanNotes<AttributeName, ErrorClass> = {
      set: (attributes) => span.setAttributes(attributes as Attributes),
      fail: (errorClass) => (failed = errorClass),
    }
    return { notes, failed: () => failed }
  }

  const classOf = (failure: Failure, error: unknown) => (typeof failure === "function" ? failure(error) : failure)

  const traced = <R>(
    name: SpanName,
    attributes: SignalAttributes,
    parent: Context,
    failure: Failure,
    work: (notes: SpanNotes<AttributeName, ErrorClass>) => R,
    signal?: AbortSignal,
  ): R => {
    const span = startSpan(name, attributes, parent)
    const { notes, failed } = notesOf(span)
    try {
      const result = otelContextWith(span, parent, () => work(notes))
      endSpan(span, {}, failed())
      return result
    } catch (error) {
      const errClass = canceled(error, signal) && isErrorClass("canceled") ? ("canceled" as ErrorClass) : classOf(failure, error)
      endSpan(span, {}, errClass)
      throw error
    }
  }

  const tracedAsync = async <R>(
    name: SpanName,
    attributes: SignalAttributes,
    parent: Context,
    failure: Failure,
    work: (notes: SpanNotes<AttributeName, ErrorClass>) => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R> => {
    const span = startSpan(name, attributes, parent)
    const { notes, failed } = notesOf(span)
    try {
      const result = await otelContextWith(span, parent, () => work(notes))
      endSpan(span, {}, failed())
      return result
    } catch (error) {
      const errClass = canceled(error, signal) && isErrorClass("canceled") ? ("canceled" as ErrorClass) : classOf(failure, error)
      endSpan(span, {}, errClass)
      throw error
    }
  }

  const emitLog = (name: LogName, attributes: Partial<Record<AttributeName, string | Array<string>>>) => {
    const spec = slice.logs[name]!
    logs.getLogger(SCOPE).emit({
      eventName: name,
      body: spec.description,
      severityNumber:
        spec.severity === "ERROR"
          ? SeverityNumber.ERROR
          : spec.severity === "WARN"
            ? SeverityNumber.WARN
            : SeverityNumber.INFO,
      severityText: spec.severity,
      attributes,
    })
  }

  return {
    isErrorClass,
    recordDuration,
    countOne,
    startSpan,
    startLinkedRootSpan,
    endSpan,
    traced,
    tracedAsync,
    emitLog,
    withSpan,
    resetInstruments,
  }
}

/**
 * Composes package-owned signal catalog slices into one versioned repository
 * signal catalog, failing closed on conflicting attribute, span, metric, or
 * log definitions.
 */
export const composeSignalCatalogs = (
  version: number,
  slices: ReadonlyArray<SignalSlice>,
) => {
  const errorClasses: Array<string> = []
  const errorClassSet = new Set<string>()
  const attributes: Record<string, AttributeSpec> = {}
  const spans: Record<string, SpanSpec> = {}
  const metricsMap: Record<string, MetricSpec> = {}
  const logsMap: Record<string, LogSpec> = {}

  for (const slice of slices) {
    for (const ec of slice.errorClasses) {
      if (!errorClassSet.has(ec)) {
        errorClassSet.add(ec)
        errorClasses.push(ec)
      }
    }
  }

  for (const slice of slices) {
    for (const [name, spec] of Object.entries(slice.attributes)) {
      const normalizedSpec: AttributeSpec =
        name === "error.type" ? { ...spec, values: errorClasses } : spec
      const existing = attributes[name]
      if (existing !== undefined) {
        if (JSON.stringify(existing) !== JSON.stringify(normalizedSpec)) {
          throw new Error(`conflicting telemetry attribute definition for ${JSON.stringify(name)}`)
        }
        continue
      }
      attributes[name] = normalizedSpec
    }
    for (const [name, spec] of Object.entries(slice.spans)) {
      if (spans[name] !== undefined) {
        throw new Error(`duplicate telemetry span definition ${JSON.stringify(name)}`)
      }
      spans[name] = spec
    }
    for (const [name, spec] of Object.entries(slice.metrics)) {
      if (metricsMap[name] !== undefined) {
        throw new Error(`duplicate telemetry metric definition ${JSON.stringify(name)}`)
      }
      metricsMap[name] = spec
    }
    for (const [name, spec] of Object.entries(slice.logs)) {
      if (logsMap[name] !== undefined) {
        throw new Error(`duplicate telemetry log definition ${JSON.stringify(name)}`)
      }
      logsMap[name] = spec
    }
  }

  for (const [name, spec] of Object.entries(spans)) {
    for (const attr of spec.attributes) {
      if (attributes[attr] === undefined) throw new Error(`span ${name} references unknown attribute ${attr}`)
    }
  }
  for (const [name, spec] of Object.entries(metricsMap)) {
    for (const attr of spec.attributes) {
      if (attributes[attr] === undefined) throw new Error(`metric ${name} references unknown attribute ${attr}`)
    }
  }
  for (const [name, spec] of Object.entries(logsMap)) {
    for (const attr of spec.attributes) {
      if (attributes[attr] === undefined) throw new Error(`log ${name} references unknown attribute ${attr}`)
    }
  }

  return {
    version,
    scope: SCOPE,
    attributes,
    errorClasses,
    spans,
    metrics: metricsMap,
    logs: logsMap,
  }
}

export const renderSignalCatalog = (version: number, slices: ReadonlyArray<SignalSlice>): string =>
  `${JSON.stringify(composeSignalCatalogs(version, slices), null, 2)}\n`
