import { inspect } from "node:util"
import { Win32JobObject } from "@ashe-agent/platform/win32"
import { endSpan, recordDuration, startSpan, type ErrorClass } from "../telemetry/signals.ts"
import { softLimit, verifyWorkerLimits as verifyRawWorkerLimits, type WorkerCommand } from "../worker/limits.ts"

export { softLimit, type WorkerCommand }

export type PdfConversionMode = "images" | "pdf"

export interface PdfGeometry {
  readonly dpi: number
  readonly maxLongEdge: number
  readonly maxPixelsPerPage: number
}

export interface PdfPageWindow {
  readonly offset: number
  readonly limit: number
}

export interface ConvertedPdfPage {
  readonly page: number
  readonly total: number
  readonly bytes: Uint8Array
  readonly mediaType: string
  readonly width: number
  readonly height: number
}

export interface ConvertedPdf {
  readonly total: number
  readonly firstPage: number
  readonly lastPage: number
  readonly pages: ReadonlyArray<ConvertedPdfPage>
  readonly pdf?: Uint8Array
}

export interface PdfConversionJob {
  /** Loads retained original bytes only when the job reaches an active slot. */
  readonly load: () => Promise<Uint8Array>
  readonly mode: PdfConversionMode
  readonly window: PdfPageWindow
  readonly geometry?: PdfGeometry
  readonly imagePolicy?: ImagePolicy
  readonly signal: AbortSignal
}

export interface ImagePolicy {
  readonly maxLongEdge: number
  readonly maxPixels: number
  readonly maxBytes: number
}

export interface ImageOptimizationJob {
  /** Loads retained original bytes only when the job reaches an active slot. */
  readonly load: () => Promise<Uint8Array>
  readonly mediaType: string
  readonly policy: ImagePolicy
  readonly signal: AbortSignal
}

export interface OptimizedImage {
  readonly bytes: Uint8Array
  readonly mediaType: string
  readonly width: number
  readonly height: number
  readonly originalWidth: number
  readonly originalHeight: number
  readonly quality: number | null
  readonly transformed: boolean
}

export interface ConversionPort {
  convert(job: PdfConversionJob): Promise<ConvertedPdf>
  optimizeImage(job: ImageOptimizationJob): Promise<OptimizedImage>
}

export type ConversionFailureKind = "invalid" | "queue" | "timeout" | "output" | "unsupported" | "failed" | "canceled"

export class ConversionError extends Error {
  constructor(readonly kind: ConversionFailureKind, message: string) {
    super(message)
  }
}

export interface WorkerLimits {
  readonly prlimitPath: string | null
  readonly dataBytes: number
  readonly stackBytes: number
  readonly cpuSeconds: number
  readonly wallMs: number
  readonly outputBytes: number
  readonly activeWorkers: number
  readonly queuedJobs: number
  readonly inputBytes: number
}

interface WorkerPage {
  readonly page: number
  readonly total: number
  readonly data: string
  readonly mediaType: string
  readonly width: number
  readonly height: number
}

interface PdfWorkerResult {
  readonly total: number
  readonly firstPage: number
  readonly lastPage: number
  readonly pages?: ReadonlyArray<WorkerPage>
  readonly pdf?: string
  readonly unchanged?: boolean
}

interface ImageWorkerResult {
  readonly mediaType: string
  readonly width: number
  readonly height: number
  readonly originalWidth: number
  readonly originalHeight: number
  readonly quality: number | null
  readonly image?: string
  readonly unchanged?: boolean
}

interface WorkerChild {
  readonly stdin: { write: (text: string) => void; end: () => void }
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly exited: Promise<number>
  readonly kill: (signal?: string) => void
}

type QueuedConversion =
  | {
      readonly kind: "pdf"
      readonly job: PdfConversionJob
      readonly resolve: (value: ConvertedPdf) => void
      readonly reject: (reason: unknown) => void
      readonly onAbort: () => void
    }
  | {
      readonly kind: "image"
      readonly job: ImageOptimizationJob
      readonly resolve: (value: OptimizedImage) => void
      readonly reject: (reason: unknown) => void
      readonly onAbort: () => void
    }

const defaultGeometry = (): PdfGeometry => ({ dpi: 144, maxLongEdge: 2_048, maxPixelsPerPage: 4_194_304 })
const defaultPolicy = (): ImagePolicy => ({ maxLongEdge: 1_568, maxPixels: 4_194_304, maxBytes: 3 * 1024 * 1024 })

const positive = (value: number, what: string) => {
  if (!Number.isFinite(value) || value <= 0) throw new ConversionError("invalid", `${what} must be finite and positive`)
}

const validateWindow = (window: PdfPageWindow) => {
  if (!Number.isInteger(window.offset) || window.offset < 1) throw new ConversionError("invalid", "pageOffset must be an integer of at least 1")
  if (!Number.isInteger(window.limit) || window.limit < 1) throw new ConversionError("invalid", "pageLimit must be an integer of at least 1")
  positive(window.limit, "pageLimit")
}

const validateGeometry = (geometry: PdfGeometry) => {
  if (!Number.isInteger(geometry.dpi) || geometry.dpi < 1) throw new ConversionError("invalid", "PDF dpi must be an integer of at least 1")
  positive(geometry.maxLongEdge, "PDF maximum long edge")
  positive(geometry.maxPixelsPerPage, "PDF maximum pixels per page")
}

const validateImagePolicy = (policy: ImagePolicy) => {
  if (!Number.isInteger(policy.maxLongEdge) || policy.maxLongEdge < 1) {
    throw new ConversionError("invalid", "image maximum long edge must be an integer of at least 1")
  }
  if (!Number.isInteger(policy.maxPixels) || policy.maxPixels < 1) {
    throw new ConversionError("invalid", "image maximum pixels must be an integer of at least 1")
  }
  if (!Number.isInteger(policy.maxBytes) || policy.maxBytes < 1) {
    throw new ConversionError("invalid", "image maximum bytes must be an integer of at least 1")
  }
}

const withDeadline = async <A>(promise: Promise<A>, wallMs: number, kill: () => void, label: string): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      kill()
      reject(new ConversionError("timeout", `${label} exceeded its ${wallMs} ms wall deadline`))
    }, wallMs)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Runs PDF and image conversion workers through util-linux prlimit. The queue
 * keeps only loaders and request facts; original bytes are read after a worker
 * slot is acquired. Cancellation removes queued work or terminates and reaps
 * an active child.
 */
export class BoundedMediaConverter implements ConversionPort {
  private active = 0
  private readonly queued: Array<QueuedConversion> = []
  private readonly children = new Set<WorkerChild>()
  private stopped = false

  constructor(
    private readonly limits: WorkerLimits,
    private readonly command: WorkerCommand,
  ) {}

  stop(): void {
    this.stopped = true
    for (const entry of this.queued.splice(0)) {
      entry.job.signal.removeEventListener("abort", entry.onAbort)
      entry.reject(new ConversionError("canceled", "conversion was canceled"))
    }
    for (const child of this.children) {
      try {
        child.kill("SIGKILL")
      } catch {}
    }
    this.children.clear()
  }

  convert(job: PdfConversionJob): Promise<ConvertedPdf> {
    try {
      if (this.stopped) throw new ConversionError("canceled", "conversion worker is stopped")
      validateWindow(job.window)
      if (job.mode !== "images" && job.mode !== "pdf") throw new ConversionError("invalid", "PDF conversion mode must be images or pdf")
      if (job.mode === "images") {
        if (job.geometry === undefined) throw new ConversionError("invalid", "PDF image rendering requires geometry limits")
        validateGeometry(job.geometry)
        if (job.imagePolicy !== undefined) validateImagePolicy(job.imagePolicy)
      }
      if (this.limits.activeWorkers < 1 || this.limits.queuedJobs < 0) throw new ConversionError("invalid", "conversion worker limits are invalid")
      job.signal.throwIfAborted()
    } catch (error) {
      return Promise.reject(error)
    }
    return this.enqueue((resolve, reject, onAbort) => ({ kind: "pdf", job, resolve, reject, onAbort }), job.signal)
  }

  optimizeImage(job: ImageOptimizationJob): Promise<OptimizedImage> {
    try {
      if (this.stopped) throw new ConversionError("canceled", "conversion worker is stopped")
      if (job.mediaType.trim() === "") throw new ConversionError("invalid", "image media type is required")
      validateImagePolicy(job.policy)
      if (this.limits.activeWorkers < 1 || this.limits.queuedJobs < 0) throw new ConversionError("invalid", "conversion worker limits are invalid")
      job.signal.throwIfAborted()
    } catch (error) {
      return Promise.reject(error)
    }
    return this.enqueue((resolve, reject, onAbort) => ({ kind: "image", job, resolve, reject, onAbort }), job.signal)
  }

  private enqueue<A>(
    build: (resolve: (value: A) => void, reject: (reason: unknown) => void, onAbort: () => void) => QueuedConversion,
    signal: AbortSignal,
  ): Promise<A> {
    const span = startSpan("ashe_agent.conversion", {})
    const started = performance.now()
    const pending = new Promise<A>((resolve, reject) => {
      let entry!: QueuedConversion
      const onAbort = () => {
        const index = this.queued.indexOf(entry)
        if (index >= 0) {
          this.queued.splice(index, 1)
          reject(signal.reason instanceof Error ? signal.reason : new ConversionError("canceled", "conversion was canceled"))
        }
      }
      entry = build(resolve, reject, onAbort)
      if (this.active < this.limits.activeWorkers) {
        void this.start(entry)
        return
      }
      if (this.queued.length >= this.limits.queuedJobs) {
        reject(new ConversionError("queue", `conversion queue is full at ${this.limits.queuedJobs} jobs`))
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
      this.queued.push(entry)
    })
    return pending.then(
      (result) => {
        endSpan(span, { "ashe_agent.conversion.outcome": "success" })
        recordDuration("ashe_agent.conversion.duration", (performance.now() - started) / 1000, {
          "ashe_agent.conversion.outcome": "success",
        })
        return result
      },
      (error: unknown) => {
        const outcome = error instanceof ConversionError ? error.kind : "failed"
        const failure: ErrorClass = error instanceof ConversionError
          ? error.kind === "timeout"
            ? "conversion_timeout"
            : error.kind === "output"
              ? "conversion_output"
              : error.kind === "canceled"
                ? "canceled"
                : "conversion_failed"
          : "internal"
        endSpan(span, { "ashe_agent.conversion.outcome": outcome }, failure)
        recordDuration("ashe_agent.conversion.duration", (performance.now() - started) / 1000, {
          "ashe_agent.conversion.outcome": outcome,
        })
        throw error
      },
    )
  }

  private async start(entry: QueuedConversion) {
    this.active += 1
    entry.job.signal.removeEventListener("abort", entry.onAbort)
    let activeAbort: (() => void) | undefined
    const canceled = () => entry.job.signal.reason instanceof Error
      ? entry.job.signal.reason
      : new ConversionError("canceled", "conversion was canceled")
    const cancellation = new Promise<never>((_, reject) => {
      activeAbort = () => reject(canceled())
      entry.job.signal.addEventListener("abort", activeAbort, { once: true })
    })
    try {
      entry.job.signal.throwIfAborted()
      const loading = Promise.resolve().then(() => entry.job.load())
      loading.catch(() => undefined)
      const bytes = await Promise.race([loading, cancellation])
      entry.job.signal.throwIfAborted()
      if (bytes.byteLength > this.limits.inputBytes) {
        throw new ConversionError(
          "invalid",
          `${entry.kind === "image" ? "image" : "PDF"} original is ${bytes.byteLength} bytes, over the worker input limit of ${this.limits.inputBytes}`,
        )
      }
      if (entry.kind === "pdf") {
        entry.resolve(await this.runPdf(entry.job, bytes))
      } else {
        entry.resolve(await this.runImage(entry.job, bytes))
      }
    } catch (error) {
      entry.reject(entry.job.signal.aborted ? canceled() : error)
    } finally {
      if (activeAbort !== undefined) entry.job.signal.removeEventListener("abort", activeAbort)
      entry.job.signal.removeEventListener("abort", entry.onAbort)
      this.active -= 1
      const next = this.queued.shift()
      if (next !== undefined) void this.start(next)
    }
  }

  private async spawnWorker(request: string, signal: AbortSignal, label: string): Promise<string> {
    if (Buffer.byteLength(request) > this.limits.inputBytes + 16 * 1024 * 1024) {
      throw new ConversionError("invalid", `${label} request is over the bounded input allowance`)
    }
    const limitSpec = JSON.stringify({
      dataBytes: this.limits.dataBytes,
      stackBytes: this.limits.stackBytes,
      cpuSeconds: this.limits.cpuSeconds,
    })
    const workerArgv = [
      this.command.executable,
      ...this.command.args,
      limitSpec,
    ]
    let command: Array<string>
    if (process.platform === "linux") {
      if (this.limits.prlimitPath === null) {
        throw new ConversionError("unsupported", "conversionPrlimitPath is required on Linux")
      }
      command = [
        this.limits.prlimitPath,
        `--data=${this.limits.dataBytes}`,
        `--stack=${this.limits.stackBytes}`,
        `--cpu=${this.limits.cpuSeconds}`,
        "--core=0",
        "--",
        ...workerArgv,
      ]
    } else if (process.platform === "darwin") {
      const dataKb = Math.max(1, Math.ceil(this.limits.dataBytes / 1024))
      const stackKb = Math.max(1, Math.ceil(this.limits.stackBytes / 1024))
      command = [
        "/bin/sh",
        "-c",
        `ulimit -d ${dataKb} 2>/dev/null || true; ulimit -s ${stackKb} 2>/dev/null || true; ulimit -t ${this.limits.cpuSeconds} 2>/dev/null || true; ulimit -c 0 2>/dev/null || true; exec "$@"`,
        "--",
        ...workerArgv,
      ]
    } else {
      command = workerArgv
    }
    let child: WorkerChild
    let winJob: Win32JobObject | null = null
    try {
      const spawned = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: {} })
      if (process.platform === "win32") {
        try {
          winJob = Win32JobObject.create({ memoryLimitBytes: this.limits.dataBytes })
          winJob.assignProcess(spawned.pid)
        } catch {
          winJob?.close()
          winJob = null
        }
      }
      child = spawned as unknown as WorkerChild
    } catch (error) {
      throw new ConversionError("unsupported", `the conversion worker could not start: ${inspect(error)}`)
    }
    const kill = () => {
      if (winJob !== null) {
        try {
          winJob.terminate()
        } catch {}
      }
      try {
        child.kill("SIGKILL")
      } catch {}
    }
    this.children.add(child)
    const aborted = () => kill()
    signal.addEventListener("abort", aborted, { once: true })
    try {
      child.stdin.write(request)
      child.stdin.end()
      const [output, code, stderr] = await withDeadline(
        Promise.all([
          this.collect(child, this.limits.outputBytes, label),
          child.exited,
          this.readAtMost(child.stderr, 4_096),
        ]),
        this.limits.wallMs,
        kill,
        label,
      )
      if (signal.aborted) throw new ConversionError("canceled", `${label} was canceled`)
      if (code !== 0) {
        throw new ConversionError("failed", `${label} worker exited ${code}${stderr === "" ? "" : `: ${stderr}`}`)
      }
      return output
    } finally {
      this.children.delete(child)
      signal.removeEventListener("abort", aborted)
      kill()
      winJob?.close()
      await child.exited.catch(() => undefined)
    }
  }

  private async runPdf(job: PdfConversionJob, bytes: Uint8Array): Promise<ConvertedPdf> {
    const request = JSON.stringify({
      kind: "pdf",
      pdf: Buffer.from(bytes).toString("base64"),
      mode: job.mode,
      window: job.window,
      ...(job.geometry === undefined ? {} : { geometry: job.geometry }),
      ...(job.imagePolicy === undefined ? {} : { imagePolicy: job.imagePolicy }),
    })
    const output = await this.spawnWorker(request, job.signal, "PDF conversion")
    let result: PdfWorkerResult
    try {
      result = JSON.parse(output) as PdfWorkerResult
    } catch {
      throw new ConversionError("failed", "PDF conversion worker returned malformed output")
    }
    if (job.mode === "pdf") {
      const sliced = result.unchanged === true
        ? bytes
        : typeof result.pdf === "string"
          ? new Uint8Array(Buffer.from(result.pdf, "base64"))
          : null
      if (sliced === null) throw new ConversionError("failed", "PDF conversion worker returned no PDF payload")
      return {
        total: result.total,
        firstPage: result.firstPage,
        lastPage: result.lastPage,
        pages: [],
        pdf: sliced,
      }
    }
    const pages = (result.pages ?? []).map((page) => {
      if (typeof page.data !== "string" || typeof page.mediaType !== "string" || page.mediaType === "") {
        throw new ConversionError("failed", "PDF conversion worker returned malformed page image payload")
      }
      return {
        page: page.page,
        total: page.total,
        bytes: new Uint8Array(Buffer.from(page.data, "base64")),
        mediaType: page.mediaType,
        width: page.width,
        height: page.height,
      }
    })
    return {
      total: result.total,
      firstPage: result.firstPage,
      lastPage: result.lastPage,
      pages,
    }
  }

  private async runImage(job: ImageOptimizationJob, bytes: Uint8Array): Promise<OptimizedImage> {
    const request = JSON.stringify({
      kind: "image",
      image: Buffer.from(bytes).toString("base64"),
      policy: job.policy,
    })
    const output = await this.spawnWorker(request, job.signal, "image conversion")
    let result: ImageWorkerResult
    try {
      result = JSON.parse(output) as ImageWorkerResult
    } catch {
      throw new ConversionError("failed", "image conversion worker returned malformed output")
    }
    const unchanged = result.unchanged === true
    const outBytes = unchanged
      ? bytes
      : typeof result.image === "string"
        ? new Uint8Array(Buffer.from(result.image, "base64"))
        : null
    const validDims =
      Number.isInteger(result.width) &&
      result.width >= 1 &&
      Number.isInteger(result.height) &&
      result.height >= 1 &&
      Number.isInteger(result.originalWidth) &&
      result.originalWidth >= 1 &&
      Number.isInteger(result.originalHeight) &&
      result.originalHeight >= 1
    if (outBytes === null || typeof result.mediaType !== "string" || result.mediaType === "" || !validDims) {
      throw new ConversionError("failed", "image conversion worker returned malformed image payload")
    }
    return {
      bytes: outBytes,
      mediaType: result.mediaType,
      width: result.width,
      height: result.height,
      originalWidth: result.originalWidth,
      originalHeight: result.originalHeight,
      quality: result.quality ?? null,
      transformed: !unchanged,
    }
  }

  private async readAtMost(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
    const reader = stream.getReader()
    const chunks: Array<Uint8Array> = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const take = value.subarray(0, limit - size)
      chunks.push(take)
      size += take.byteLength
      if (size >= limit) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
    return Buffer.concat(chunks).toString("utf8")
  }

  private async collect(child: WorkerChild, limit: number, label: string): Promise<string> {
    const reader = child.stdout.getReader()
    const chunks: Array<Uint8Array> = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        try { child.kill("SIGKILL") } catch {}
        throw new ConversionError("output", `${label} output exceeded ${limit} bytes`)
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString("utf8")
  }
}

/** Runs outside the harness's input and store bootstrap as a bounded child process. */
export const readWorkerRequest = async () => {
  const chunks: Array<Uint8Array> = []
  let size = 0
  for await (const chunk of Bun.stdin.stream()) {
    size += chunk.byteLength
    if (size > 64 * 1024 * 1024) throw new ConversionError("invalid", "conversion worker request exceeded 64 MiB")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/** Fails closed unless the process runs under limits no weaker than requested. */
export const verifyWorkerLimits = async (limits: { readonly dataBytes: number; readonly stackBytes: number; readonly cpuSeconds: number }) => {
  try {
    await verifyRawWorkerLimits(limits)
  } catch (error) {
    throw new ConversionError("unsupported", error instanceof Error ? error.message : String(error))
  }
}

export const defaultPdfGeometry = defaultGeometry
export const defaultImagePolicy = defaultPolicy
