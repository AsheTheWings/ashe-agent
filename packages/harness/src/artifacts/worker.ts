import { verifyWorkerLimits } from "../content/conversion.ts"
import {
  CURATED_ARTIFACT_MODULES,
  type ArtifactCompileDiagnostic,
} from "./compiler.ts"

const ENTRY_PATH = "/virtual/artifact.tsx"
const ALLOWLIST = new Set<string>(CURATED_ARTIFACT_MODULES)
const DEFAULT_MAX_REQUEST_BYTES = 16 * 1024 * 1024

interface BundleRequest {
  readonly sourceCode: string
  readonly maxBundleBytes: number
  readonly maxSourceBytes: number
}

interface BuildMessageLike {
  readonly message?: unknown
  readonly level?: unknown
  readonly position?: {
    readonly line?: unknown
    readonly column?: unknown
  } | null
}

const isPositiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0

const readBoundedStdin = async (limitBytes: number): Promise<string> => {
  const chunks: Array<Uint8Array> = []
  let total = 0
  for await (const chunk of Bun.stdin.stream()) {
    total += chunk.byteLength
    if (total > limitBytes) {
      throw new Error(`artifact compiler request exceeded ${limitBytes} bytes`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

const formatDiagnostics = (logs: ReadonlyArray<BuildMessageLike>): ReadonlyArray<ArtifactCompileDiagnostic> =>
  logs
    .filter((entry) => entry.level === undefined || entry.level === "error")
    .map((entry) => ({
      line: typeof entry.position?.line === "number" ? entry.position.line : null,
      column: typeof entry.position?.column === "number" ? entry.position.column : null,
      message: typeof entry.message === "string" ? entry.message : String(entry.message ?? "compilation error"),
    }))

/**
 * Compiles one custom TSX artifact source file into an app-only ESM module keeping
 * only `CURATED_ARTIFACT_MODULES` as external imports and refusing all other imports
 * and compile-time macro attributes.
 */
export const compileArtifactSource = async (
  sourceCode: string,
  maxBundleBytes: number,
): Promise<
  | { readonly ok: true; readonly bundleBase64: string; readonly byteLength: number }
  | {
      readonly ok: false
      readonly kind: "compile" | "limit" | "invalid"
      readonly message: string
      readonly diagnostics: ReadonlyArray<ArtifactCompileDiagnostic>
    }
> => {
  if (typeof sourceCode !== "string" || sourceCode.trim() === "") {
    return { ok: false, kind: "invalid", message: "artifact source code must not be empty", diagnostics: [] }
  }

  // Static pre-scan and macro check via Bun's own TSX parser (`macro: false`),
  // immune to regex literals, JSX text, template literals, and comments.
  let scannedImports: ReadonlyArray<{ readonly path: string; readonly kind: string }>
  try {
    const transpiler = new Bun.Transpiler({
      loader: "tsx",
      target: "browser",
      // Bun's runtime accepts `macro: false` to reject compile-time macros in TSX; @types/bun types this as MacroMap.
      macro: false as unknown as NonNullable<Bun.TranspilerOptions["macro"]>,
      tsconfig: { compilerOptions: { jsx: "react-jsx" } },
    })
    scannedImports = transpiler.scanImports(sourceCode)
    transpiler.transformSync(sourceCode)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      kind: "compile",
      message,
      diagnostics: [{ line: null, column: null, message }],
    }
  }

  const disallowed: Array<ArtifactCompileDiagnostic> = []
  for (const entry of scannedImports) {
    if (!ALLOWLIST.has(entry.path)) {
      disallowed.push({
        line: null,
        column: null,
        message: `disallowed import ${JSON.stringify(entry.path)}; only ${CURATED_ARTIFACT_MODULES.join(", ")} may be imported`,
      })
    }
  }
  if (disallowed.length > 0) {
    return { ok: false, kind: "compile", message: disallowed[0]!.message, diagnostics: disallowed }
  }

  const rejectedImports: Array<ArtifactCompileDiagnostic> = []
  const allowlistPlugin: Bun.BunPlugin = {
    name: "ashe-artifact-import-allowlist",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.importer === "" && args.path === ENTRY_PATH) return { path: ENTRY_PATH }
        if (ALLOWLIST.has(args.path)) return { path: args.path, external: true }
        const message = `disallowed import ${JSON.stringify(args.path)}; only ${CURATED_ARTIFACT_MODULES.join(", ")} may be imported`
        rejectedImports.push({ line: null, column: null, message })
        throw new Error(message)
      })
    },
  }

  try {
    const result = await Bun.build({
      entrypoints: [ENTRY_PATH],
      files: { [ENTRY_PATH]: sourceCode },
      format: "esm",
      target: "browser",
      minify: false,
      jsx: { runtime: "automatic", development: false },
      external: [...CURATED_ARTIFACT_MODULES],
      plugins: [allowlistPlugin],
    })
    if (!result.success || result.outputs.length === 0) {
      const diagnostics =
        rejectedImports.length > 0
          ? rejectedImports
          : formatDiagnostics(result.logs as ReadonlyArray<BuildMessageLike>)
      const summary = diagnostics[0]?.message ?? "artifact TSX compilation failed"
      return { ok: false, kind: "compile", message: summary, diagnostics }
    }
    const bytes = new Uint8Array(await result.outputs[0]!.arrayBuffer())
    if (bytes.byteLength > maxBundleBytes) {
      return {
        ok: false,
        kind: "limit",
        message: `compiled artifact bundle is ${bytes.byteLength} bytes, over the limit of ${maxBundleBytes} bytes`,
        diagnostics: [],
      }
    }
    return {
      ok: true,
      bundleBase64: Buffer.from(bytes).toString("base64"),
      byteLength: bytes.byteLength,
    }
  } catch (error) {
    const agg = error as { readonly errors?: ReadonlyArray<BuildMessageLike>; readonly message?: string }
    const fromErrors = Array.isArray(agg?.errors) ? formatDiagnostics(agg.errors) : []
    const diagnostics =
      fromErrors.length > 0
        ? fromErrors
        : rejectedImports.length > 0
          ? rejectedImports
          : [{ line: null, column: null, message: error instanceof Error ? error.message : String(error) }]
    return {
      ok: false,
      kind: "compile",
      message: diagnostics[0]?.message ?? "artifact TSX compilation failed",
      diagnostics,
    }
  }
}

/** CLI entrypoint for `ashe-agent artifact-bundle-worker <limits-json>`. */
export const runArtifactBundleWorker = async (argv: ReadonlyArray<string> = process.argv.slice(3)) => {
  const rawLimits = argv[0]
  if (rawLimits === undefined) {
    throw new Error("artifact-bundle-worker requires its verified resource limits argument")
  }
  const parsedLimits: unknown = JSON.parse(rawLimits)
  if (
    typeof parsedLimits !== "object" ||
    parsedLimits === null ||
    Array.isArray(parsedLimits) ||
    !isPositiveInt((parsedLimits as Record<string, unknown>).dataBytes) ||
    !isPositiveInt((parsedLimits as Record<string, unknown>).stackBytes) ||
    !isPositiveInt((parsedLimits as Record<string, unknown>).cpuSeconds)
  ) {
    throw new Error("artifact-bundle-worker limits must specify positive integer dataBytes, stackBytes, and cpuSeconds")
  }
  const limits = parsedLimits as {
    readonly dataBytes: number
    readonly stackBytes: number
    readonly cpuSeconds: number
    readonly maxRequestBytes?: unknown
  }
  await verifyWorkerLimits({
    dataBytes: limits.dataBytes,
    stackBytes: limits.stackBytes,
    cpuSeconds: limits.cpuSeconds,
  })
  const stdinLimit = isPositiveInt(limits.maxRequestBytes) ? limits.maxRequestBytes : DEFAULT_MAX_REQUEST_BYTES
  const raw = await readBoundedStdin(stdinLimit)
  const request = JSON.parse(raw) as BundleRequest
  if (
    typeof request !== "object" ||
    request === null ||
    typeof request.sourceCode !== "string" ||
    !isPositiveInt(request.maxBundleBytes)
  ) {
    process.stdout.write(
      JSON.stringify({ ok: false, kind: "invalid", message: "malformed artifact compiler request", diagnostics: [] }),
    )
    return
  }
  if (
    isPositiveInt(request.maxSourceBytes) &&
    Buffer.byteLength(request.sourceCode, "utf8") > request.maxSourceBytes
  ) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        kind: "limit",
        message: `artifact source exceeded ${request.maxSourceBytes} bytes`,
        diagnostics: [],
      }),
    )
    return
  }
  const outcome = await compileArtifactSource(request.sourceCode, request.maxBundleBytes)
  process.stdout.write(JSON.stringify(outcome))
}
