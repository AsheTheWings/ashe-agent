import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { MAX_IMAGE_BYTES } from "./backend.ts"

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/webp"

/** Detects raster image MIME type from magic bytes (`png`, `jpeg`, `webp`). `gif` is intentionally excluded. */
export const detectImageMime = (bytes: Uint8Array): SupportedImageMime | null => {
  if (bytes.byteLength >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return "image/png"
    }
  }
  if (bytes.byteLength >= 3) {
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg"
    }
  }
  if (bytes.byteLength >= 12) {
    // WebP: RIFF....WEBP
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp"
    }
  }
  return null
}

export const extensionForMime = (mimeType: SupportedImageMime): "png" | "jpg" | "webp" => {
  switch (mimeType) {
    case "image/png":
      return "png"
    case "image/jpeg":
      return "jpg"
    case "image/webp":
      return "webp"
  }
}

/** Sanitizes a session or tool-call identifier into a safe single filename component. */
export const sanitizePathSegment = (raw: string, fallback: string): string => {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "")
  if (cleaned === "" || cleaned === "." || cleaned === "..") return fallback
  return cleaned.slice(0, 128)
}

const ensureRegularDirectory = async (dirPath: string): Promise<void> => {
  await mkdir(dirPath, { recursive: true })
  const stat = await lstat(dirPath)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`refusing to write generated image into non-directory or symlink: ${dirPath}`)
  }
}

const assertNoExistingLinkOrFile = async (filePath: string): Promise<void> => {
  try {
    const stat = await lstat(filePath)
    if (stat.isSymbolicLink()) {
      throw new Error(`refusing to overwrite symlink at ${filePath}`)
    }
    if (stat.nlink > 1) {
      throw new Error(`refusing to overwrite hardlinked file at ${filePath}`)
    }
    throw new Error(`refusing to overwrite existing file at ${filePath}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return
    throw error
  }
}

export interface SaveGeneratedImageInput {
  readonly bytes: Uint8Array
  readonly saveRoot: string | null
  readonly cwd: string
  readonly sessionId: string
  readonly callId: string
}

export interface SavedGeneratedImage {
  readonly path: string
  readonly mimeType: SupportedImageMime
  readonly bytesLength: number
  readonly contentId: string
}

/**
 * Validates magic bytes and size cap (`MAX_IMAGE_BYTES`), guards against symlinks,
 * hardlinks, and overwrites, saves the image atomically with `O_CREAT|O_EXCL|O_NOFOLLOW`,
 * and returns its path, detected MIME type, byte length, and SHA-256 `contentId`.
 */
export const saveGeneratedImage = async (input: SaveGeneratedImageInput): Promise<SavedGeneratedImage> => {
  if (input.bytes.byteLength === 0) {
    throw new Error("cannot save empty image")
  }
  if (input.bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`image (${input.bytes.byteLength} bytes) exceeds the ${MAX_IMAGE_BYTES} byte limit`)
  }
  const mimeType = detectImageMime(input.bytes)
  if (mimeType === null) {
    throw new Error("unsupported image format (expected PNG, JPEG, or WebP magic bytes)")
  }

  const ext = extensionForMime(mimeType)
  const safeCallId = sanitizePathSegment(input.callId, "image")
  let baseDir: string
  if (input.saveRoot !== null && input.saveRoot.trim() !== "") {
    const imagesRoot = join(resolve(input.saveRoot), "generated_images")
    await ensureRegularDirectory(imagesRoot)
    baseDir = join(imagesRoot, sanitizePathSegment(input.sessionId, "session"))
    await ensureRegularDirectory(baseDir)
  } else {
    baseDir = join(resolve(input.cwd), "generated_images")
    await ensureRegularDirectory(baseDir)
  }
  const targetPath = join(baseDir, `${safeCallId}.${ext}`)
  await assertNoExistingLinkOrFile(targetPath)

  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0)

  const handle = await open(targetPath, flags, 0o600)
  try {
    await handle.writeFile(input.bytes)
  } finally {
    await handle.close()
  }

  const contentId = createHash("sha256").update(input.bytes).digest("hex")
  return {
    path: targetPath,
    mimeType,
    bytesLength: input.bytes.byteLength,
    contentId,
  }
}

/** Reads and validates a local reference image (rejects symlinks, hardlinks, non-regular files, >`MAX_IMAGE_BYTES`, or unsupported magic bytes). */
export const readReferenceImage = async (
  filePath: string,
  cwd: string,
): Promise<{ readonly resolvedPath: string; readonly mimeType: SupportedImageMime; readonly data: string }> => {
  const resolvedPath = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath)
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(resolvedPath, flags)
  let bytes: Uint8Array
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) {
      throw new Error(`reference image ${filePath} must be a regular file (symlinks are refused)`)
    }
    if (stat.nlink !== 1) {
      throw new Error(`reference image ${filePath} must not be hardlinked`)
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(`reference image ${filePath} (${stat.size} bytes) exceeds the ${MAX_IMAGE_BYTES} byte limit`)
    }
    bytes = new Uint8Array(await handle.readFile())
  } finally {
    await handle.close()
  }
  const mimeType = detectImageMime(bytes)
  if (mimeType === null) {
    throw new Error(`reference image ${filePath} is not a supported PNG, JPEG, or WebP image`)
  }
  return {
    resolvedPath,
    mimeType,
    data: Buffer.from(bytes).toString("base64"),
  }
}
