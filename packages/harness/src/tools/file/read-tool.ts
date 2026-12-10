import { open, readFile, stat } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { Glob } from "bun"
import { Schema } from "effect"
import { builtinTool, type Tool, type ToolResult } from "../../agent/tools.ts"
import type { ToolContentPart } from "../../agent/window.ts"
import type { ConversionPort, ImagePolicy, PdfGeometry } from "../../content/conversion.ts"
import { loadPdfWindow, safePdfName } from "../../content/media.ts"
import { classifyMemoryPath, type SharedMemorySessionAccess } from "../../memory/index.ts"
import { permissionPath } from "../../permissions/paths.ts"
import type { PermissionCheck } from "../../permissions/rules.ts"
import { convertDocument, documentFormat, MAX_DOCUMENT_BYTES } from "./documents.ts"
import {
  decodeText,
  looksBinary,
  MAX_TOTAL_MEDIA_BYTES,
  MAX_WINDOW_BYTES,
  readMany,
  readWindow,
  streamRefusal,
  type FileRead,
  type PathKind,
} from "./read-window.ts"

/** The largest image `file_read` returns. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
/** The largest text file `file_read` reads. */
export const MAX_TEXT_BYTES = 32 * 1024 * 1024
/** The most files one glob pattern names. */
export const MAX_GLOB_MATCHES = 1_000

const Args = Schema.Struct({
  path: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]).annotate({
    description:
      "A file path or list of paths and glob patterns; relative paths use the session directory.",
  })),
  attachmentId: Schema.optionalKey(Schema.NonEmptyString.annotate({
    description: "A retained attachment id from an input or continuation note in this session.",
  })),
  offset: Schema.optionalKey(
    Schema.Int.annotate({ description: "The 1-based line to start from; a negative offset counts from the end." }),
  ),
  column: Schema.optionalKey(
    Schema.Int.annotate({ description: "The 1-based character of the starting line, continuing a cut line." }),
  ),
  limit: Schema.optionalKey(Schema.Int.annotate({ description: "The most lines to read per file, at most 2000." })),
  pageOffset: Schema.optionalKey(
    Schema.Int.annotate({ description: "The first PDF page to render locally, 1-based; separate from text-line offset." }),
  ),
  pageLimit: Schema.optionalKey(
    Schema.Int.annotate({ description: "The most PDF pages to render locally; separate from text-line limit." }),
  ),
})

const description = `Reads files with line numbers; cuts name their continuation. Documents become Markdown. PDF pageOffset/pageLimit select a bounded page window; native-PDF models get PDF pages, vision models get bounded page images, and text-only models do not accept PDFs. Images return as images. Read a retained attachment with attachmentId and no path.`

const isGlob = (path: string) => /[*?[{]/.test(path)

const IMAGE_SIGNATURES: ReadonlyArray<{ readonly mimeType: string; readonly matches: (bytes: Uint8Array) => boolean }> = [
  { mimeType: "image/png", matches: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mimeType: "image/jpeg", matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mimeType: "image/gif", matches: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    mimeType: "image/webp",
    matches: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  },
]

const imageType = (bytes: Uint8Array) => IMAGE_SIGNATURES.find((signature) => signature.matches(bytes))?.mimeType ?? null

const looksPdf = (bytes: Uint8Array) => {
  const prefix = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 1_024)))
  return prefix.includes("%PDF-")
}

const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

const kindOf = async (path: string): Promise<{ kind: PathKind; size: number }> => {
  try {
    const info = await stat(path)
    const kind: PathKind = info.isFile()
      ? "file"
      : info.isDirectory()
        ? "directory"
        : info.isCharacterDevice()
          ? "character"
          : info.isBlockDevice()
            ? "block"
            : info.isFIFO()
              ? "fifo"
              : "socket"
    return { kind, size: info.size }
  } catch {
    return { kind: "absent", size: 0 }
  }
}

const head = async (path: string, length: number) => {
  const handle = await open(path, "r")
  try {
    const buffer = new Uint8Array(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

const readPdf = async (options: {
  readonly load: () => Promise<Uint8Array>
  readonly shown: string
  readonly filename: string
  readonly accessHandle: string | null
  readonly imageInput: boolean
  readonly pdfInput: boolean
  readonly pageOffset?: number
  readonly pageLimit?: number
  readonly conversion?: ConversionPort
  readonly pdfGeometry?: PdfGeometry
  readonly pdfPagesPerWindow?: number
  readonly imagePolicy?: ImagePolicy
  readonly mediaBytesLeft?: number
  readonly signal: AbortSignal
  readonly extraMetadata?: Readonly<Record<string, unknown>>
}): Promise<FileRead> => {
  const loaded = await loadPdfWindow({
    load: options.load,
    shown: options.shown,
    filename: options.filename,
    capabilities: { image: options.imageInput, pdf: options.pdfInput },
    conversion: options.conversion,
    ...(options.pageOffset === undefined ? {} : { pageOffset: options.pageOffset }),
    ...(options.pageLimit === undefined ? {} : { pageLimit: options.pageLimit }),
    pagesPerWindow: options.pdfPagesPerWindow ?? 8,
    geometry: options.pdfGeometry ?? { dpi: 144, maxLongEdge: 2_048, maxPixelsPerPage: 4_194_304 },
    ...(options.imagePolicy === undefined ? {} : { imagePolicy: options.imagePolicy }),
    signal: options.signal,
    accessHandle: options.accessHandle,
    ...(options.mediaBytesLeft === undefined ? {} : { mediaBytesLeft: options.mediaBytesLeft }),
    maxTotalMediaBytes: MAX_TOTAL_MEDIA_BYTES,
    ...(options.extraMetadata === undefined ? {} : { extraMetadata: options.extraMetadata }),
  })
  if (!loaded.ok) {
    if (loaded.kind === "media_limit") {
      return text(`${options.shown} was not read: ${loaded.reason}.`, true, true)
    }
    if (loaded.kind === "unsupported") {
      return text(`${options.shown} is a PDF, and the turn's model does not accept PDF input.`, true)
    }
    if (loaded.kind === "unavailable") {
      return text(`${options.shown} is a PDF, but local PDF conversion is unavailable.`, true)
    }
    return text(`${options.shown} could not be read as a PDF page window (${loaded.reason}).`, true)
  }
  const parts: Array<ToolContentPart> = loaded.parts.map((part) => {
    if (part.type === "text") return part
    if (part.type === "image") {
      return {
        ...part,
        path: `${options.shown}#page=${String(part.metadata?.page ?? 1)}`,
      }
    }
    return {
      ...part,
      path: options.shown,
    }
  })
  return { parts, failed: false }
}

const text = (value: string, failed = false, mediaLimitReached = false): FileRead => ({
  parts: [{ type: "text", text: value }],
  failed,
  ...(mediaLimitReached ? { mediaLimitReached: true } : {}),
})

/**
 * One file a read names: how it is shown, the path as written made
 * absolute by its text, which a device or stream path such as
 * `/proc/self/fd/0` is refused by too, and the resolved path authorized
 * and read, which `again` resolves anew.
 */
interface Named {
  readonly kind: "host"
  readonly shown: string
  readonly given: string
  readonly absolute: string
  readonly again: () => string
}

interface MemoryNamed {
  readonly kind: "memory"
  readonly shown: string
  readonly name: string
  readonly directory?: boolean
}

type ReadTarget = Named | MemoryNamed

interface RetainedRead {
  readonly name: string
  readonly mediaType: string
  readonly format: string
  readonly prefix: Uint8Array
  readonly load: () => Uint8Array
}

export interface FileReadOptions {
  readonly conversion?: ConversionPort
  readonly pdfGeometry?: PdfGeometry
  readonly pdfPagesPerWindow?: number
  readonly imagePolicy?: ImagePolicy
}

/**
 * Reads one file: refused, an image, a converted document, or text,
 * windowed. A file whose path resolves differently than when it was
 * authorized is not read.
 */
const readFileAt = async (
  file: Named,
  options: {
    offset?: number
    column?: number
    limit?: number
    pageOffset?: number
    pageLimit?: number
    maxBytes: number
    imageInput: boolean
    pdfInput?: boolean
    attachmentId?: string
    conversion?: ConversionPort
    pdfGeometry?: PdfGeometry
    pdfPagesPerWindow?: number
    imagePolicy?: ImagePolicy
    signal?: AbortSignal
    mediaBytesLeft?: number
  },
): Promise<FileRead> => {
  const { shown, given, absolute } = file
  const now = file.again()
  if (now !== absolute) return text(`${shown} was not read: it resolved to ${absolute} when authorized and resolves to ${now} now.`, true)
  const { kind, size } = await kindOf(absolute)
  const refusal = streamRefusal(given, kind) ?? streamRefusal(absolute, kind)
  if (refusal !== null) return text(refusal, true)
  if (kind === "absent") return text(`${shown} does not exist.`, true)
  if (kind === "directory") return text(`${shown} is a directory.`, true)
  const window = {
    maxBytes: options.maxBytes,
    ...(options.offset === undefined ? {} : { offset: options.offset }),
    ...(options.column === undefined ? {} : { column: options.column }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  }
  if (size > MAX_DOCUMENT_BYTES) {
    const image = imageType(await head(absolute, 16)) !== null
    return text(`${shown} is ${size} bytes, over the ${image ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES}-byte limit of file_read.`, true)
  }
  const prefix = await head(absolute, 1_024)
  const mimeType = imageType(prefix)
  if (mimeType !== null) {
    if (size > MAX_IMAGE_BYTES) return text(`${shown} is ${size} bytes, over the ${MAX_IMAGE_BYTES}-byte limit for images.`, true)
    if (!options.imageInput) return text(`${shown} is an image (${mimeType}), and the turn's model cannot view images.`, true)
    const mediaBytes = Math.ceil(size / 3) * 4
    if (mediaBytes > (options.mediaBytesLeft ?? Number.POSITIVE_INFINITY)) {
      return text(
        `${shown} was not read: it would exceed the ${MAX_TOTAL_MEDIA_BYTES} base64-byte media limit of this result.`,
        true,
        true,
      )
    }
    const bytes = new Uint8Array(await readFile(absolute))
    const content = digest(bytes)
    return {
      parts: [
        { type: "text", text: `${shown} is an image (${mimeType}, ${size} bytes).` },
        {
          type: "image",
          path: shown,
          mimeType,
          data: Buffer.from(bytes).toString("base64"),
          representation: {
            representationId: `image:${content}`,
            contentId: content,
            mediaType: mimeType,
            digest: content,
            transformation: "image-original",
          },
          metadata: { path: shown },
        },
      ],
      failed: false,
    }
  }
  const pdf = looksPdf(prefix)
  const format = pdf ? "pdf" : documentFormat(given, prefix) ?? documentFormat(absolute, prefix)
  if (format !== null) {
    if (String(format) === "pdf") {
      const load = async () => {
        if (file.again() !== absolute) throw new Error(`${shown} resolved differently before its PDF was loaded`)
        return new Uint8Array(await readFile(absolute))
      }
      const accessHandle = options.attachmentId !== undefined
        ? `attachmentId="${options.attachmentId}"`
        : `path="${shown.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
      return readPdf({
        load,
        shown,
        filename: safePdfName(shown.split("/").at(-1) ?? "file.pdf"),
        accessHandle,
        imageInput: options.imageInput,
        pdfInput: options.pdfInput === true,
        ...(options.pageOffset === undefined ? {} : { pageOffset: options.pageOffset }),
        ...(options.pageLimit === undefined ? {} : { pageLimit: options.pageLimit }),
        ...(options.conversion === undefined ? {} : { conversion: options.conversion }),
        ...(options.pdfGeometry === undefined ? {} : { pdfGeometry: options.pdfGeometry }),
        ...(options.pdfPagesPerWindow === undefined ? {} : { pdfPagesPerWindow: options.pdfPagesPerWindow }),
        ...(options.imagePolicy === undefined ? {} : { imagePolicy: options.imagePolicy }),
        ...(options.mediaBytesLeft === undefined ? {} : { mediaBytesLeft: options.mediaBytesLeft }),
        signal: options.signal ?? new AbortController().signal,
      })
    }
    const bytes = new Uint8Array(await readFile(absolute))
    const converted = await convertDocument(bytes, format as Exclude<typeof format, "pdf">)
    if (!converted.ok) return text(`${shown} could not be converted from ${format} to Markdown (${converted.reason})`, true)
    return text(readWindow(converted.markdown, window))
  }
  const bytes = new Uint8Array(await readFile(absolute))
  const detected = documentFormat(given, bytes) ?? documentFormat(absolute, bytes)
  if (detected !== null) {
    const converted = await convertDocument(bytes, detected)
    if (!converted.ok) return text(`${shown} could not be converted from ${detected} to Markdown (${converted.reason})`, true)
    return text(readWindow(converted.markdown, window))
  }
  if (looksBinary(bytes)) return text(`${shown} is a binary file, which file_read does not read.`, true)
  return text(readWindow(decodeText(bytes), window))
}

/**
 * The files a list of paths and glob patterns names, each with how it is
 * shown and its absolute path as the operating system resolves it, the
 * path both authorized and read.
 */
const expand = async (paths: ReadonlyArray<string>, cwd: string, sharedMemory?: SharedMemorySessionAccess) => {
  const files: Array<ReadTarget> = []
  const notes: Array<string> = []
  let refusal: string | null = null
  let sawMemory = false
  for (const path of paths) {
    if (sharedMemory !== undefined) {
      const classified = classifyMemoryPath(path, cwd, sharedMemory.viewsDir)
      if (classified.kind === "memory_view_direct") {
        refusal = "Read shared memory through `memory/<name>.md` rather than internal view paths."
        break
      }
      if (classified.kind === "memory_dir") {
        sawMemory = true
        files.push({ kind: "memory", shown: path, name: "", directory: true })
        continue
      }
      if (classified.kind === "memory_file") {
        sawMemory = true
        if (!isGlob(classified.rel)) {
          files.push({ kind: "memory", shown: path, name: classified.rel })
          continue
        }
        const glob = new Glob(classified.rel)
        const matches = sharedMemory.listNames().filter((name) => glob.match(name))
        if (matches.length === 0) notes.push(`[${path} matches no files.]`)
        for (const name of matches) {
          files.push({ kind: "memory", shown: `memory/${name}`, name })
        }
        continue
      }
    }
    if (!isGlob(path)) {
      files.push({ kind: "host", shown: path, given: resolve(cwd, path), absolute: permissionPath(path, cwd), again: () => permissionPath(path, cwd) })
      continue
    }
    // The pattern's literal leading directories resolve as the operating system walks them; the rest is matched below them.
    const parts = path.split("/")
    const literal = parts.findIndex((part) => isGlob(part))
    const prefix = parts.slice(0, literal).join("/")
    const base = prefix === "" && isAbsolute(path) ? "/" : prefix
    const root = base === "" ? permissionPath(".", cwd) : permissionPath(base, cwd)
    const pattern = parts.slice(literal).join("/")
    const matches: Array<string> = []
    let more = false
    for await (const match of new Glob(pattern).scan({ cwd: root, onlyFiles: true })) {
      if (matches.length === MAX_GLOB_MATCHES) {
        more = true
        break
      }
      matches.push(match)
    }
    if (matches.length === 0) notes.push(`[${path} matches no files.]`)
    if (more) notes.push(`[${path} matches more than ${MAX_GLOB_MATCHES} files; only the first ${MAX_GLOB_MATCHES} found are read.]`)
    for (const match of matches.sort()) {
      const shown = base === "" ? match : base === "/" ? `/${match}` : `${base}/${match}`
      if (sharedMemory !== undefined) {
        const classified = classifyMemoryPath(shown, cwd, sharedMemory.viewsDir)
        if (classified.kind === "memory_view_direct") {
          refusal = "Read shared memory through `memory/<name>.md` rather than internal view paths."
          break
        }
        if (classified.kind === "memory_file") {
          files.push({ kind: "memory", shown, name: classified.rel })
          continue
        }
      }
      files.push({ kind: "host", shown, given: resolve(cwd, shown), absolute: permissionPath(match, root), again: () => permissionPath(shown, cwd) })
    }
    if (refusal !== null) break
  }
  const seen = new Set<string>()
  const deduped = files.filter((file) => {
    const key = file.kind === "memory" ? `memory:${file.directory ? "" : file.name}` : `host:${file.absolute}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { files: deduped, notes, refusal, sawMemory }
}

/** Adjacent text parts joined, so a result is one text unless it carries images. */
const contentOf = (parts: ReadonlyArray<ToolContentPart>): ToolResult["content"] => {
  const merged: Array<ToolContentPart> = []
  for (const part of parts) {
    const last = merged.at(-1)
    if (part.type === "text" && last?.type === "text") merged[merged.length - 1] = { type: "text", text: `${last.text}\n${part.text}` }
    else merged.push(part)
  }
  return merged.length === 1 && merged[0]!.type === "text" ? merged[0]!.text : merged
}

const readAttachmentAt = async (
  attachmentId: string,
  attachment: RetainedRead,
  options: {
    readonly offset?: number
    readonly column?: number
    readonly limit?: number
    readonly pageOffset?: number
    readonly pageLimit?: number
    readonly imageInput: boolean
    readonly pdfInput: boolean
    readonly conversion?: ConversionPort
    readonly pdfGeometry?: PdfGeometry
    readonly pdfPagesPerWindow?: number
    readonly imagePolicy?: ImagePolicy
    readonly signal: AbortSignal
  },
): Promise<FileRead> => {
  const shown = `attachment:${attachmentId}`
  if (typeof attachment.mediaType !== "string") {
    return text(`${shown} has incomplete metadata (${Object.keys(attachment).join(", ")}).`, true)
  }
  const pdf = looksPdf(attachment.prefix)
  const format = pdf ? "pdf" : documentFormat(attachment.name, attachment.prefix)
  if (attachment.mediaType.startsWith("image/") || imageType(attachment.prefix) !== null) {
    if (!options.imageInput) return text(`${shown} is an image, and the turn's model cannot view images.`, true)
    const bytes = attachment.load()
    const content = digest(bytes)
    return {
      parts: [
        { type: "text", text: `${shown} is ${attachment.name} (${attachment.mediaType}, ${bytes.byteLength} bytes).` },
        {
          type: "image",
          path: shown,
          mimeType: imageType(bytes.subarray(0, 16)) ?? attachment.mediaType,
          data: Buffer.from(bytes).toString("base64"),
          representation: {
            representationId: `attachment:${attachmentId}`,
            contentId: content,
            mediaType: attachment.mediaType,
            digest: content,
            transformation: "attachment-original",
          },
          metadata: { attachmentId },
        },
      ],
      failed: false,
    }
  }
  if (format === "pdf") {
    return readPdf({
      load: async () => attachment.load(),
      shown: `${shown} (${attachment.name})`,
      filename: "attachment.pdf",
      accessHandle: `attachmentId="${attachmentId}"`,
      imageInput: options.imageInput,
      pdfInput: options.pdfInput,
      ...(options.pageOffset === undefined ? {} : { pageOffset: options.pageOffset }),
      ...(options.pageLimit === undefined ? {} : { pageLimit: options.pageLimit }),
      ...(options.conversion === undefined ? {} : { conversion: options.conversion }),
      ...(options.pdfGeometry === undefined ? {} : { pdfGeometry: options.pdfGeometry }),
      ...(options.pdfPagesPerWindow === undefined ? {} : { pdfPagesPerWindow: options.pdfPagesPerWindow }),
      ...(options.imagePolicy === undefined ? {} : { imagePolicy: options.imagePolicy }),
      mediaBytesLeft: MAX_TOTAL_MEDIA_BYTES,
      signal: options.signal,
      extraMetadata: { attachmentId },
    })
  }
  const bytes = attachment.load()
  if (format !== null) {
    const converted = await convertDocument(bytes, format)
    if (!converted.ok) return text(`${shown} could not be converted from ${format} to Markdown (${converted.reason})`, true)
    return text(readWindow(converted.markdown, {
      maxBytes: MAX_WINDOW_BYTES,
      ...(options.offset === undefined ? {} : { offset: options.offset }),
      ...(options.column === undefined ? {} : { column: options.column }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    }))
  }
  if (looksBinary(bytes)) return text(`${shown} is a binary attachment, which file_read does not read.`, true)
  return text(readWindow(decodeText(bytes), {
    maxBytes: MAX_WINDOW_BYTES,
    ...(options.offset === undefined ? {} : { offset: options.offset }),
    ...(options.column === undefined ? {} : { column: options.column }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  }))
}

/**
 * `file_read`: reads one path, or a list of paths and glob patterns, each
 * checked under the `read` permission; nothing about what was read is
 * recorded.
 */
export const fileReadTool = (options: FileReadOptions = {}): Tool =>
  builtinTool<typeof Args, Awaited<ReturnType<typeof expand>> | { readonly attachmentId: string }>({
    namespace: "file",
    name: "read",
    permission: "read",
    extraPermissions: ["memory"],
    description,
    args: Args,
    prepare: async ({ path, attachmentId }, run) => {
      if (attachmentId !== undefined) {
        if (path !== undefined) return { outcome: "failed", content: "attachmentId cannot be combined with path." }
        if (run.retainedAttachmentInfo?.(attachmentId) == null) {
          return { outcome: "failed", content: `The retained attachment ${attachmentId} is not available in this session.` }
        }
        return {
          check: { permission: "read", subjects: [`attachment:${attachmentId}`], patterns: [`attachment:${attachmentId}`] },
          plan: { attachmentId },
        }
      }
      if (path === undefined) return { outcome: "failed", content: "file_read needs a path or an attachmentId." }
      const expanded = await expand(typeof path === "string" ? [path] : path, run.cwd, run.sharedMemory)
      if (expanded.refusal !== null) return { outcome: "failed", content: expanded.refusal }
      const hostSubjects = [...new Set(expanded.files.flatMap((file) => (file.kind === "host" ? [file.absolute] : [])))]
      const memorySubjects = [
        ...new Set(expanded.files.flatMap((file) => (file.kind === "memory" && !file.directory ? [`read:${file.name}`] : []))),
      ]
      const checks: Array<PermissionCheck> = []
      if (hostSubjects.length > 0) checks.push({ permission: "read", subjects: hostSubjects, patterns: hostSubjects })
      if (memorySubjects.length > 0) {
        checks.push({ permission: "memory", subjects: memorySubjects, patterns: memorySubjects })
      } else if (expanded.sawMemory || expanded.files.some((file) => file.kind === "memory")) {
        // Check `memory` authorization even alongside host reads, without widening "always" into a wildcard `read:*` grant.
        checks.push({ permission: "memory", subjects: ["read:*"], patterns: [] })
      }
      const check: PermissionCheck = checks[0] ?? { permission: "read", subjects: [], patterns: [] }
      return {
        check,
        ...(checks.length > 1 ? { extraChecks: checks.slice(1) } : {}),
        plan: expanded,
      }
    },
    run: async ({ path, attachmentId, offset, column, limit, pageOffset, pageLimit }, run, plan) => {
      if ((pageOffset !== undefined || pageLimit !== undefined) && (offset !== undefined || column !== undefined || limit !== undefined)) {
        return {
          outcome: "failed",
          content: "pageOffset/pageLimit select a PDF page window and cannot be combined with text-line offset, column, or limit.",
        }
      }
      const common = {
        ...(offset === undefined ? {} : { offset }),
        ...(column === undefined ? {} : { column }),
        ...(limit === undefined ? {} : { limit }),
        ...(pageOffset === undefined ? {} : { pageOffset }),
        ...(pageLimit === undefined ? {} : { pageLimit }),
        imageInput: run.imageInput,
        pdfInput: run.pdfInput === true,
        signal: run.signal,
        ...(options.conversion === undefined ? {} : { conversion: options.conversion }),
        ...(options.pdfGeometry === undefined ? {} : { pdfGeometry: options.pdfGeometry }),
        ...(options.pdfPagesPerWindow === undefined ? {} : { pdfPagesPerWindow: options.pdfPagesPerWindow }),
        ...(options.imagePolicy === undefined ? {} : { imagePolicy: options.imagePolicy }),
      }
      if ("attachmentId" in plan) {
        const attachment = run.readRetainedAttachment?.(plan.attachmentId) ?? null
        if (attachment === null) {
          return { outcome: "failed", content: `The retained attachment ${plan.attachmentId} is not available in this session.` }
        }
        const read = await readAttachmentAt(plan.attachmentId, attachment, common)
        return { outcome: read.failed ? "failed" : "success", content: contentOf(read.parts), alreadyBounded: true }
      }
      const readTarget = async (target: ReadTarget, maxBytes: number, mediaBytesLeft: number): Promise<FileRead> => {
        if (target.kind === "host") return readFileAt(target, { ...common, maxBytes, mediaBytesLeft })
        if (target.directory === true) return text(`${target.shown} is a directory.`, true)
        const refreshed = run.sharedMemory!.readFile(target.name)
        if (!refreshed.exists || refreshed.content === null) return text(`${target.shown} does not exist.`, true)
        return text(
          readWindow(refreshed.content, {
            maxBytes,
            ...(offset === undefined ? {} : { offset }),
            ...(column === undefined ? {} : { column }),
            ...(limit === undefined ? {} : { limit }),
          }),
        )
      }
      const { files, notes } = plan
      if (typeof path === "string" && !isGlob(path)) {
        const read = await readTarget(files[0]!, MAX_WINDOW_BYTES, MAX_TOTAL_MEDIA_BYTES)
        return { outcome: read.failed ? "failed" : "success", content: contentOf(read.parts), alreadyBounded: true }
      }
      const byShown = new Map(files.map((file) => [file.shown, file]))
      const reads = await readMany(
        files.map((file) => file.shown),
        (shown, maxBytes, mediaBytesLeft) => readTarget(byShown.get(shown)!, maxBytes, mediaBytesLeft),
      )
      return {
        outcome: "success",
        content: contentOf([...notes.map((note) => ({ type: "text" as const, text: note })), ...reads]),
        alreadyBounded: true,
      }
    },
  })
