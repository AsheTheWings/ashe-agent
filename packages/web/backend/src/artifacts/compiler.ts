import { inspect } from "node:util"
import type { WorkerCommand } from "@ashe-agent/platform/worker"
import { endSpan, recordDuration, startSpan, type WebErrorClass as ErrorClass } from "../telemetry/signals.ts"

/** The only modules custom TSX artifacts may import; provided at runtime by `packages/web/client`. */
export const CURATED_ARTIFACT_MODULES = [
  "react",
  "react/jsx-runtime",
  "react-dom/client",
  "lucide-react",
  "@ashe-agent/artifact-sdk",
] as const

export type CuratedArtifactModule = (typeof CURATED_ARTIFACT_MODULES)[number]

export interface ArtifactCompileDiagnostic {
  readonly line: number | null
  readonly column: number | null
  readonly message: string
}

export type ArtifactCompileFailureKind =
  | "invalid"
  | "compile"
  | "limit"
  | "queue"
  | "timeout"
  | "output"
  | "unsupported"
  | "failed"
  | "canceled"

export class ArtifactCompileError extends Error {
  constructor(
    readonly kind: ArtifactCompileFailureKind,
    message: string,
    readonly diagnostics: ReadonlyArray<ArtifactCompileDiagnostic> = [],
  ) {
    super(message)
    this.name = "ArtifactCompileError"
  }
}

export interface ArtifactCompileJob {
  readonly sourceCode: string
  readonly signal: AbortSignal
}

export interface CompiledArtifactBundle {
  readonly bytes: Uint8Array
  readonly byteLength: number
}

export interface ArtifactCompilerPort {
  compile(job: ArtifactCompileJob): Promise<CompiledArtifactBundle>
}

export interface ArtifactCompilerLimits {
  readonly prlimitPath: string
  readonly dataBytes: number
  readonly stackBytes: number
  readonly cpuSeconds: number
  readonly wallMs: number
  readonly activeWorkers: number
  readonly queuedJobs: number
  readonly maxSourceBytes: number
  readonly maxBundleBytes: number
}

interface WorkerChild {
  readonly stdin: { write: (text: string) => void; end: () => void }
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly exited: Promise<number>
  readonly kill: (signal?: string) => void
}

type WorkerResponse =
  | { readonly ok: true; readonly bundleBase64: string; readonly byteLength: number }
  | {
      readonly ok: false
      readonly kind: "compile" | "limit" | "invalid"
      readonly message: string
      readonly diagnostics?: ReadonlyArray<ArtifactCompileDiagnostic>
    }

interface QueuedCompile {
  readonly job: ArtifactCompileJob
  readonly resolve: (value: CompiledArtifactBundle) => void
  readonly reject: (reason: unknown) => void
  readonly onAbort: () => void
}

/** Envelope overhead reserved above base64-encoded compiled bundle bytes on worker stdout. */
export const WORKER_STDOUT_ENVELOPE_BYTES = 65_536

const stdoutLimitForBundle = (maxBundleBytes: number): number =>
  Math.ceil((maxBundleBytes * 4) / 3) + WORKER_STDOUT_ENVELOPE_BYTES

/** Bounded JSON request envelope ceiling aligned with `maxSourceBytes` plus escaping margin. */
const stdinLimitForSource = (maxSourceBytes: number): number =>
  Math.max(16 * 1024 * 1024, maxSourceBytes * 6 + WORKER_STDOUT_ENVELOPE_BYTES)

const parseWorkerResponse = (output: string): WorkerResponse | null => {
  let raw: unknown
  try {
    raw = JSON.parse(output)
  } catch {
    return null
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.ok === true) {
    if (
      typeof record.bundleBase64 !== "string" ||
      typeof record.byteLength !== "number" ||
      !Number.isInteger(record.byteLength) ||
      record.byteLength < 0
    ) {
      return null
    }
    return { ok: true, bundleBase64: record.bundleBase64, byteLength: record.byteLength }
  }
  if (record.ok === false) {
    const kind = record.kind
    if (kind !== "compile" && kind !== "limit" && kind !== "invalid") return null
    if (typeof record.message !== "string") return null
    const rawDiags = record.diagnostics
    const diagnostics: Array<ArtifactCompileDiagnostic> = []
    if (rawDiags !== undefined) {
      if (!Array.isArray(rawDiags)) return null
      for (const item of rawDiags) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return null
        const entry = item as Record<string, unknown>
        if (typeof entry.message !== "string") return null
        diagnostics.push({
          line: typeof entry.line === "number" ? entry.line : null,
          column: typeof entry.column === "number" ? entry.column : null,
          message: entry.message,
        })
      }
    }
    return { ok: false, kind, message: record.message, diagnostics }
  }
  return null
}

const withDeadline = async <A>(promise: Promise<A>, wallMs: number, onTimeout: () => void): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout()
          reject(new ArtifactCompileError("timeout", `artifact compilation timed out after ${wallMs} ms`))
        }, wallMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const errorClassFor = (kind: ArtifactCompileFailureKind): ErrorClass => {
  switch (kind) {
    case "timeout":
      return "artifact_bundle_timeout"
    case "limit":
    case "output":
      return "artifact_bundle_limit"
    case "canceled":
      return "canceled"
    default:
      return "artifact_bundle_failed"
  }
}

/**
 * Compiles custom React/TSX artifact source inside a short-lived `prlimit`-bounded
 * worker process, enforcing source and bundle ceilings, concurrency, and queue bounds
 * with no in-process fallback.
 */
export class BoundedArtifactCompiler implements ArtifactCompilerPort {
  private active = 0
  private readonly queued: Array<QueuedCompile> = []
  private readonly children = new Set<WorkerChild>()
  private stopped = false

  constructor(
    private readonly limits: ArtifactCompilerLimits,
    private readonly command: WorkerCommand,
  ) {}

  stop() {
    this.stopped = true
    for (const child of this.children) {
      try {
        child.kill("SIGKILL")
      } catch {}
    }
    this.children.clear()
    for (const entry of this.queued.splice(0)) {
      entry.job.signal.removeEventListener("abort", entry.onAbort)
      entry.reject(new ArtifactCompileError("canceled", "artifact compiler is stopped"))
    }
  }

  compile(job: ArtifactCompileJob): Promise<CompiledArtifactBundle> {
    const span = startSpan("ashe_agent.artifact.bundle", {})
    const started = performance.now()
    const finalize = (promise: Promise<CompiledArtifactBundle>): Promise<CompiledArtifactBundle> =>
      promise.then(
        (result) => {
          endSpan(span, { "ashe_agent.artifact.bundle.outcome": "success" })
          recordDuration("ashe_agent.artifact.bundle.duration", (performance.now() - started) / 1000, {
            "ashe_agent.artifact.bundle.outcome": "success",
          })
          return result
        },
        (error: unknown) => {
          const outcome: ArtifactCompileFailureKind = error instanceof ArtifactCompileError ? error.kind : "failed"
          endSpan(span, { "ashe_agent.artifact.bundle.outcome": outcome }, errorClassFor(outcome))
          recordDuration("ashe_agent.artifact.bundle.duration", (performance.now() - started) / 1000, {
            "ashe_agent.artifact.bundle.outcome": outcome,
          })
          throw error
        },
      )

    try {
      if (this.stopped) throw new ArtifactCompileError("canceled", "artifact compiler is stopped")
      if (typeof job.sourceCode !== "string" || job.sourceCode.trim() === "") {
        throw new ArtifactCompileError("invalid", "artifact source code must not be empty")
      }
      const sourceBytes = Buffer.byteLength(job.sourceCode, "utf8")
      if (sourceBytes > this.limits.maxSourceBytes) {
        throw new ArtifactCompileError(
          "limit",
          `artifact source is ${sourceBytes} bytes, over the limit of ${this.limits.maxSourceBytes} bytes`,
        )
      }
      if (this.limits.activeWorkers < 1 || this.limits.queuedJobs < 0) {
        throw new ArtifactCompileError("invalid", "artifact compiler worker limits are invalid")
      }
      if (job.signal.aborted) {
        throw job.signal.reason instanceof ArtifactCompileError
          ? job.signal.reason
          : new ArtifactCompileError("canceled", "artifact compilation was canceled")
      }
    } catch (error) {
      return finalize(Promise.reject(error))
    }

    const pending = new Promise<CompiledArtifactBundle>((resolve, reject) => {
      let entry!: QueuedCompile
      const onAbort = () => {
        const idx = this.queued.indexOf(entry)
        if (idx >= 0) {
          this.queued.splice(idx, 1)
          reject(
            job.signal.reason instanceof ArtifactCompileError
              ? job.signal.reason
              : new ArtifactCompileError("canceled", "artifact compilation was canceled"),
          )
        }
      }
      entry = { job, resolve, reject, onAbort }
      if (this.active < this.limits.activeWorkers) {
        void this.start(entry)
        return
      }
      if (this.queued.length >= this.limits.queuedJobs) {
        reject(new ArtifactCompileError("queue", `artifact compiler queue is full at ${this.limits.queuedJobs} jobs`))
        return
      }
      job.signal.addEventListener("abort", onAbort, { once: true })
      this.queued.push(entry)
    })

    return finalize(pending)
  }

  private async start(entry: QueuedCompile) {
    this.active += 1
    entry.job.signal.removeEventListener("abort", entry.onAbort)
    try {
      if (this.stopped || entry.job.signal.aborted) {
        throw new ArtifactCompileError("canceled", "artifact compilation was canceled")
      }
      entry.resolve(await this.runWorker(entry.job))
    } catch (error) {
      if ((this.stopped || entry.job.signal.aborted) && !(error instanceof ArtifactCompileError)) {
        entry.reject(new ArtifactCompileError("canceled", "artifact compilation was canceled"))
      } else {
        entry.reject(error)
      }
    } finally {
      this.active -= 1
      const next = this.queued.shift()
      if (next !== undefined) void this.start(next)
    }
  }

  private async runWorker(job: ArtifactCompileJob): Promise<CompiledArtifactBundle> {
    const request = JSON.stringify({
      sourceCode: job.sourceCode,
      maxBundleBytes: this.limits.maxBundleBytes,
      maxSourceBytes: this.limits.maxSourceBytes,
    })
    const maxRequestBytes = stdinLimitForSource(this.limits.maxSourceBytes)
    if (Buffer.byteLength(request, "utf8") > maxRequestBytes) {
      throw new ArtifactCompileError("limit", `artifact compiler request exceeded ${maxRequestBytes} bytes`)
    }
    const command = [
      this.limits.prlimitPath,
      `--data=${this.limits.dataBytes}`,
      `--stack=${this.limits.stackBytes}`,
      `--cpu=${this.limits.cpuSeconds}`,
      "--core=0",
      "--",
      this.command.executable,
      ...this.command.args,
      JSON.stringify({
        dataBytes: this.limits.dataBytes,
        stackBytes: this.limits.stackBytes,
        cpuSeconds: this.limits.cpuSeconds,
        maxRequestBytes,
      }),
    ]
    let child: WorkerChild
    try {
      child = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: {} }) as unknown as WorkerChild
    } catch (error) {
      throw new ArtifactCompileError("unsupported", `the artifact compiler worker could not start: ${inspect(error)}`)
    }
    const kill = () => {
      try {
        child.kill("SIGKILL")
      } catch {}
    }
    this.children.add(child)
    const onAbort = () => kill()
    job.signal.addEventListener("abort", onAbort, { once: true })
    try {
      child.stdin.write(request)
      child.stdin.end()
      const stdoutLimit = stdoutLimitForBundle(this.limits.maxBundleBytes)
      const [output, code, stderr] = await withDeadline(
        Promise.all([
          this.collect(child, stdoutLimit),
          child.exited,
          this.readAtMost(child.stderr, 4_096),
        ]),
        this.limits.wallMs,
        kill,
      )
      if (this.stopped || job.signal.aborted) {
        throw new ArtifactCompileError("canceled", "artifact compilation was canceled")
      }
      if (code !== 0) {
        throw new ArtifactCompileError(
          "failed",
          `artifact compiler worker exited ${code}${stderr === "" ? "" : `: ${stderr.trim()}`}`,
        )
      }
      const parsed = parseWorkerResponse(output)
      if (parsed === null) {
        throw new ArtifactCompileError("failed", "artifact compiler worker returned malformed JSON")
      }
      if (!parsed.ok) {
        throw new ArtifactCompileError(parsed.kind, parsed.message, parsed.diagnostics ?? [])
      }
      const bytes = new Uint8Array(Buffer.from(parsed.bundleBase64, "base64"))
      if (bytes.byteLength > this.limits.maxBundleBytes) {
        throw new ArtifactCompileError(
          "limit",
          `compiled artifact bundle is ${bytes.byteLength} bytes, over the limit of ${this.limits.maxBundleBytes} bytes`,
        )
      }
      return { bytes, byteLength: bytes.byteLength }
    } finally {
      this.children.delete(child)
      job.signal.removeEventListener("abort", onAbort)
      kill()
      await child.exited.catch(() => undefined)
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

  private async collect(child: WorkerChild, limit: number): Promise<string> {
    const reader = child.stdout.getReader()
    const chunks: Array<Uint8Array> = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        try {
          child.kill("SIGKILL")
        } catch {}
        throw new ArtifactCompileError("output", `artifact compiler output exceeded ${limit} bytes`)
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString("utf8")
  }
}
