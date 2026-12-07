import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import { open, readFile, stat } from "node:fs/promises"
import { basename, isAbsolute, resolve } from "node:path"
import type { RepresentationRef } from "@ashe-agent/protocol"
import { formatFromBytes, type Format } from "@firecrawl/anydoc"
import { permissionPath } from "../permissions/paths.ts"
import { streamRefusal, type PathKind } from "../tools/file/read-window.ts"

const IMAGE_SIGNATURES: ReadonlyArray<{ readonly mimeType: string; readonly matches: (bytes: Uint8Array) => boolean }> = [
  { mimeType: "image/png", matches: (b) => b.byteLength >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mimeType: "image/jpeg", matches: (b) => b.byteLength >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mimeType: "image/gif", matches: (b) => b.byteLength >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    mimeType: "image/webp",
    matches: (b) =>
      b.byteLength >= 12 &&
      b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  },
]

/** Magic-byte raster image MIME type (`image/png`, `image/jpeg`, `image/gif`, `image/webp`), or null. */
export const sniffImageMediaType = (bytes: Uint8Array): string | null =>
  IMAGE_SIGNATURES.find((signature) => signature.matches(bytes))?.mimeType ?? null

/** Whether the bytes start with a PDF magic header (`%PDF-x.y`). */
export const looksPdfBytes = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < 8) return false
  const prefix = new TextDecoder("latin1").decode(bytes.subarray(0, 8))
  return /^%PDF-\d\.\d/.test(prefix)
}

const DOCUMENT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  docm: "application/vnd.ms-word.document.macroEnabled.12",
  odt: "application/vnd.oasis.opendocument.text",
  rtf: "application/rtf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  xlsb: "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  pptm: "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
  ppsx: "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  ppsm: "application/vnd.ms-powerpoint.slideshow.macroEnabled.12",
  pps: "application/vnd.ms-powerpoint",
  pot: "application/vnd.ms-powerpoint",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
}

export type NonTextClassification =
  | { readonly kind: "image"; readonly mediaType: string }
  | { readonly kind: "pdf"; readonly mediaType: "application/pdf" }
  | { readonly kind: "document"; readonly format: Format; readonly mediaType: string }

/**
 * Classifies a file's bytes as a supported non-text attachment input:
 * raster image, PDF, or non-text document recognized by `@firecrawl/anydoc`.
 * Plain text, source files, CSV, and unsupported binaries return null.
 */
export const classifyNonTextBytes = (bytes: Uint8Array): NonTextClassification | null => {
  const image = sniffImageMediaType(bytes)
  if (image !== null) return { kind: "image", mediaType: image }
  if (looksPdfBytes(bytes)) return { kind: "pdf", mediaType: "application/pdf" }
  const format = formatFromBytes(bytes)
  if (format === null) return null
  const key = String(format).toLowerCase()
  // PDFs must start with a `%PDF-x.y` header at byte 0 (handled above); ignore substring matches inside text/source files.
  if (key === "pdf") return null
  return {
    kind: "document",
    format,
    mediaType: DOCUMENT_MEDIA_TYPES[key] ?? "application/octet-stream",
  }
}

export type ResolvedHostPath =
  | { readonly ok: true; readonly given: string; readonly resolved: string; readonly displayPath: string }
  | { readonly ok: false; readonly reason: "no_session_workspace" | "refused" }

/**
 * Expands a host or workspace path (`file://`, `~/`, absolute `/`, or relative against `sessionDir`)
 * and resolves symlinks through `permissionPath`.
 */
export const resolveHostPath = (rawPath: string, sessionDir: string | null, home: string): ResolvedHostPath => {
  const trimmed = rawPath.trim()
  if (trimmed === "" || trimmed.includes("\0")) return { ok: false, reason: "refused" }
  let candidate = trimmed
  if (/^file:\/\//i.test(candidate)) {
    const parsed = URL.parse(candidate)
    if (parsed === null || parsed.protocol !== "file:") return { ok: false, reason: "refused" }
    if (parsed.hostname !== "" && parsed.hostname.toLowerCase() !== "localhost") {
      return { ok: false, reason: "refused" }
    }
    try {
      candidate = decodeURIComponent(parsed.pathname)
    } catch {
      return { ok: false, reason: "refused" }
    }
    if (candidate === "" || candidate.includes("\0")) return { ok: false, reason: "refused" }
  }
  if (candidate === "~" || candidate.startsWith("~/")) {
    const cleanHome = home.replace(/\/+$/, "") || "/"
    candidate = candidate === "~" ? cleanHome : `${cleanHome}/${candidate.slice(2)}`
  }
  if (isAbsolute(candidate)) {
    const given = resolve("/", candidate)
    const resolved = permissionPath(candidate, "/")
    return { ok: true, given, resolved, displayPath: trimmed }
  }
  if (sessionDir === null) return { ok: false, reason: "no_session_workspace" }
  const given = resolve(sessionDir, candidate)
  const resolved = permissionPath(candidate, sessionDir)
  return { ok: true, given, resolved, displayPath: trimmed }
}

const pathKind = async (path: string): Promise<{ readonly kind: PathKind; readonly size: number }> => {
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

const readPrefix = async (path: string, length: number): Promise<Uint8Array> => {
  const handle = await open(path, "r")
  try {
    const buffer = new Uint8Array(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

export type HostNonTextFileRead =
  | {
      readonly ok: true
      readonly bytes: Uint8Array
      readonly name: string
      readonly mediaType: string
      readonly kind: NonTextClassification["kind"]
      readonly resolvedPath: string
    }
  | {
      readonly ok: false
      readonly kind: "not_attachable"
      readonly reason: "not_found" | "not_file" | "unsupported_type" | "no_session_workspace" | "refused"
    }
  | {
      readonly ok: false
      readonly kind: "rejected"
      readonly message: string
    }

/**
 * Validates and reads a supported non-text file from a host or session-workspace path.
 * Refuses devices/streams, directories, plain text, and unsupported binaries before loading full bytes.
 */
export const readHostNonTextFile = async (
  rawPath: string,
  options: {
    readonly sessionDir: string | null
    readonly home: string
    readonly maxImageBytes: number
    readonly maxFileBytes: number
  },
): Promise<HostNonTextFileRead> => {
  const target = resolveHostPath(rawPath, options.sessionDir, options.home)
  if (!target.ok) return { ok: false, kind: "not_attachable", reason: target.reason }
  const { kind, size } = await pathKind(target.resolved)
  if (streamRefusal(target.given, kind) !== null || streamRefusal(target.resolved, kind) !== null) {
    return { ok: false, kind: "not_attachable", reason: "refused" }
  }
  if (kind === "absent") return { ok: false, kind: "not_attachable", reason: "not_found" }
  if (kind !== "file") return { ok: false, kind: "not_attachable", reason: "not_file" }
  if (size === 0) return { ok: false, kind: "not_attachable", reason: "unsupported_type" }

  const hardMax = Math.max(options.maxImageBytes, options.maxFileBytes)
  let prefix: Uint8Array
  try {
    prefix = await readPrefix(target.resolved, Math.min(size, 4_096))
  } catch {
    return { ok: false, kind: "not_attachable", reason: "refused" }
  }

  const quick = classifyNonTextBytes(prefix)
  if (quick !== null) {
    const limit = quick.kind === "image" ? options.maxImageBytes : options.maxFileBytes
    if (size > limit) {
      return {
        ok: false,
        kind: "rejected",
        message: `${basename(target.resolved)} is ${size} bytes, over its limit of ${limit} bytes`,
      }
    }
    try {
      const bytes = new Uint8Array(await readFile(target.resolved))
      if (bytes.byteLength === 0) return { ok: false, kind: "not_attachable", reason: "unsupported_type" }
      const detected = classifyNonTextBytes(bytes)
      if (detected === null) return { ok: false, kind: "not_attachable", reason: "unsupported_type" }
      const finalLimit = detected.kind === "image" ? options.maxImageBytes : options.maxFileBytes
      if (bytes.byteLength > finalLimit) {
        return {
          ok: false,
          kind: "rejected",
          message: `${basename(target.resolved)} is ${bytes.byteLength} bytes, over its limit of ${finalLimit} bytes`,
        }
      }
      return {
        ok: true,
        bytes,
        name: basename(target.resolved) || "attachment",
        mediaType: detected.mediaType,
        kind: detected.kind,
        resolvedPath: target.resolved,
      }
    } catch {
      return { ok: false, kind: "not_attachable", reason: "refused" }
    }
  }

  // Some ZIP/OLE containers (DOCX/XLSX/PPTX/EPUB) need more than the first 4 KB for format detection.
  const looksContainer =
    (prefix.byteLength >= 4 && prefix[0] === 0x50 && prefix[1] === 0x4b && (prefix[2] === 0x03 || prefix[2] === 0x05)) ||
    (prefix.byteLength >= 8 && prefix[0] === 0xd0 && prefix[1] === 0xcf && prefix[2] === 0x11 && prefix[3] === 0xe0)
  if (!looksContainer) {
    return { ok: false, kind: "not_attachable", reason: "unsupported_type" }
  }
  if (size > hardMax || size > options.maxFileBytes) {
    return {
      ok: false,
      kind: "rejected",
      message: `${basename(target.resolved)} is ${size} bytes, over its limit of ${options.maxFileBytes} bytes`,
    }
  }
  try {
    const bytes = new Uint8Array(await readFile(target.resolved))
    const detected = classifyNonTextBytes(bytes)
    if (detected === null) return { ok: false, kind: "not_attachable", reason: "unsupported_type" }
    const limit = detected.kind === "image" ? options.maxImageBytes : options.maxFileBytes
    if (bytes.byteLength > limit) {
      return {
        ok: false,
        kind: "rejected",
        message: `${basename(target.resolved)} is ${bytes.byteLength} bytes, over its limit of ${limit} bytes`,
      }
    }
    return {
      ok: true,
      bytes,
      name: basename(target.resolved) || "attachment",
      mediaType: detected.mediaType,
      kind: detected.kind,
      resolvedPath: target.resolved,
    }
  } catch {
    return { ok: false, kind: "not_attachable", reason: "refused" }
  }
}

export interface MarkdownImageRef {
  readonly alt: string
  readonly source: string
}

const EXTERNAL_OR_NON_PATH_SCHEME = /^(?:https?:|data:|mailto:|tel:|javascript:|vbscript:|blob:)/i

const isLocalImageSource = (src: string): boolean => {
  const trimmed = src.trim()
  if (trimmed === "" || trimmed.startsWith("#")) return false
  if (/^file:\/\//i.test(trimmed)) return true
  if (EXTERNAL_OR_NON_PATH_SCHEME.test(trimmed)) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false
  return true
}

/**
 * Extracts inline Markdown image references `![alt](src)` while skipping
 * fenced code blocks (` ``` ` / `~~~`) and inline code spans (`` `...` ``).
 */
const parseMarkdownImageRefs = (markdown: string): ReadonlyArray<MarkdownImageRef> => {
  if (!markdown.includes("![")) return []
  const lines = markdown.split("\n")
  const nonCodeLines: Array<string> = []
  let fenceChar: string | null = null
  let fenceLen = 0

  for (const line of lines) {
    if (fenceChar !== null) {
      const trimmed = line.trimStart()
      if (
        line.length - trimmed.length <= 3 &&
        trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
        trimmed.replaceAll(fenceChar, "").trim() === ""
      ) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (open !== null) {
      const marker = open[1]!
      const char = marker[0]!
      const rest = line.slice(open.index + open[0].length)
      if (char === "~" || !rest.includes("`")) {
        fenceChar = char
        fenceLen = marker.length
        continue
      }
    }
    nonCodeLines.push(line)
  }

  const text = nonCodeLines.join("\n")
  const refs: Array<MarkdownImageRef> = []
  let i = 0
  const n = text.length

  while (i < n) {
    // Skip inline code spans (matching backtick run lengths).
    if (text[i] === "`") {
      let ticks = 0
      while (i + ticks < n && text[i + ticks] === "`") ticks += 1
      const closing = text.indexOf("`".repeat(ticks), i + ticks)
      if (closing !== -1) {
        i = closing + ticks
        continue
      }
      i += ticks
      continue
    }
    if (text[i] === "\\" && i + 1 < n) {
      i += 2
      continue
    }
    if (text[i] === "!" && text[i + 1] === "[") {
      // Parse alt text allowing escaped brackets and nested brackets.
      let j = i + 2
      let depth = 1
      while (j < n && depth > 0) {
        if (text[j] === "\\" && j + 1 < n) {
          j += 2
          continue
        }
        if (text[j] === "\n" && text[j + 1] === "\n") break
        if (text[j] === "[") depth += 1
        else if (text[j] === "]") depth -= 1
        j += 1
      }
      if (depth === 0 && text[j] === "(") {
        const alt = text.slice(i + 2, j - 1)
        let k = j + 1
        while (k < n && (text[k] === " " || text[k] === "\t")) k += 1
        let source = ""
        if (text[k] === "<") {
          const closeAngle = text.indexOf(">", k + 1)
          if (closeAngle !== -1 && !text.slice(k + 1, closeAngle).includes("\n")) {
            source = text.slice(k + 1, closeAngle).trim()
            const closeParen = text.indexOf(")", closeAngle + 1)
            if (closeParen !== -1) {
              if (source !== "") refs.push({ alt, source })
              i = closeParen + 1
              continue
            }
          }
        } else {
          let parenDepth = 0
          const startSrc = k
          let endSrc = k
          while (k < n) {
            const ch = text[k]!
            if (ch === "\\" && k + 1 < n) {
              k += 2
              endSrc = k
              continue
            }
            if (ch === "\n") break
            if (ch === "(") parenDepth += 1
            else if (ch === ")") {
              if (parenDepth === 0) break
              parenDepth -= 1
            } else if ((ch === " " || ch === "\t") && parenDepth === 0) {
              break
            }
            k += 1
            endSrc = k
          }
          source = text.slice(startSrc, endSrc).trim()
          // Skip optional title up to closing ')'.
          let closeParen = k
          while (closeParen < n && text[closeParen] !== ")" && text[closeParen] !== "\n") {
            if (text[closeParen] === "\\" && closeParen + 1 < n) closeParen += 2
            else closeParen += 1
          }
          if (text[closeParen] === ")") {
            if (source !== "") refs.push({ alt, source })
            i = closeParen + 1
            continue
          }
        }
      }
    }
    i += 1
  }

  return refs
}

/**
 * Extracts inline Markdown local image references `![alt](path)` while skipping
 * fenced code blocks (` ``` ` / `~~~`) and inline code spans (`` `...` ``).
 */
export const parseMarkdownLocalImages = (markdown: string): ReadonlyArray<MarkdownImageRef> =>
  parseMarkdownImageRefs(markdown).filter((ref) => isLocalImageSource(ref.source))

export interface MarkdownContentImageRef {
  readonly alt: string
  readonly source: string
  readonly storedContentId: string
}

const CONTENT_URI_PATTERN = /^content:\/\/([^\s?#]+)$/i

/**
 * Extracts inline Markdown `content://<storedContentId>` image references while skipping
 * fenced code blocks and inline code spans.
 */
export const parseMarkdownContentImages = (markdown: string): ReadonlyArray<MarkdownContentImageRef> => {
  const refs: Array<MarkdownContentImageRef> = []
  for (const ref of parseMarkdownImageRefs(markdown)) {
    const match = CONTENT_URI_PATTERN.exec(ref.source)
    if (match !== null) {
      refs.push({ alt: ref.alt, source: ref.source, storedContentId: match[1]! })
    }
  }
  return refs
}

export interface SnapshottedMarkdownImage {
  readonly source: string
  readonly name: string
  readonly bytes: Uint8Array
  readonly content: RepresentationRef
}

const MAX_EMBEDDED_IMAGES_PER_MESSAGE = 20

/**
 * Synchronously snapshots valid local raster images referenced by Markdown `![alt](path)`
 * in an assistant message, enforcing `/dev` / `/proc` refusals, static `read` deny checks,
 * raster magic bytes (`png`, `jpeg`, `gif`, `webp`), and `maxImageBytes`.
 */
export const snapshotMarkdownImagesSync = (
  markdown: string,
  options: {
    readonly sessionDir: string
    readonly home: string
    readonly maxImageBytes: number
    readonly isDenied?: (resolvedPath: string) => boolean
  },
): ReadonlyArray<SnapshottedMarkdownImage> => {
  const refs = parseMarkdownLocalImages(markdown)
  if (refs.length === 0) return []
  const seen = new Set<string>()
  const snapshots: Array<SnapshottedMarkdownImage> = []

  for (const ref of refs) {
    if (snapshots.length >= MAX_EMBEDDED_IMAGES_PER_MESSAGE) break
    if (seen.has(ref.source)) continue
    seen.add(ref.source)
    const target = resolveHostPath(ref.source, options.sessionDir, options.home)
    if (!target.ok) continue
    if (options.isDenied?.(target.resolved) === true) continue

    let info
    try {
      info = statSync(target.resolved)
    } catch {
      continue
    }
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
    if (streamRefusal(target.given, kind) !== null || streamRefusal(target.resolved, kind) !== null) continue
    if (kind !== "file" || info.size <= 0 || info.size > options.maxImageBytes) continue

    let mediaType: string | null = null
    let fd: number | null = null
    try {
      fd = openSync(target.resolved, "r")
      const prefix = new Uint8Array(16)
      const bytesRead = readSync(fd, prefix, 0, 16, 0)
      mediaType = sniffImageMediaType(prefix.subarray(0, bytesRead))
    } catch {
      continue
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {}
      }
    }
    if (mediaType === null) continue

    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(readFileSync(target.resolved))
    } catch {
      continue
    }
    if (bytes.byteLength === 0 || bytes.byteLength > options.maxImageBytes) continue
    const finalMediaType = sniffImageMediaType(bytes)
    if (finalMediaType === null) continue
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
    snapshots.push({
      source: ref.source,
      name: basename(target.resolved) || "image",
      bytes,
      content: {
        representationId: `embedded-image:${digest}`,
        contentId: digest,
        mediaType: finalMediaType,
        digest,
        transformation: "embedded-image",
      },
    })
  }
  return snapshots
}
