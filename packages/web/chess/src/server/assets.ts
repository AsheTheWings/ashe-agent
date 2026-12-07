import { lstatSync, readFileSync } from "node:fs"
import { extname, join, resolve } from "node:path"
import {
  CHESS_PIECE_CODES,
  type ChessAssetCatalog,
  type ChessBoardTheme,
  type ChessPieceCode,
  type ChessPieceTheme,
  type ChessSoundPack,
  type ChessSvgPieces,
} from "../shared/types.ts"

const ALLOWED_EXTENSIONS: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
}

export class ChessAssetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ChessAssetError"
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** Normalizes and validates a relative asset path from `catalog.json` (no traversal, leading slash, or backslashes). */
export const normalizeRelativeAssetPath = (raw: string): string | null => {
  if (typeof raw !== "string" || raw === "" || raw.includes("\0") || raw.includes("\\")) return null
  if (raw.startsWith("/")) return null
  const segments = raw.split("/")
  if (segments.length === 0) return null
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return null
  }
  return segments.join("/")
}

/** Verifies every path segment from `root` to `relativePath` is non-symlink, with directories above and a regular file at leaf. */
export const resolveSafeAssetFile = (root: string, relativePath: string): string | null => {
  const normalized = normalizeRelativeAssetPath(relativePath)
  if (normalized === null) return null
  const absRoot = resolve(root)
  try {
    const rootStat = lstatSync(absRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null
  } catch {
    return null
  }
  const segments = normalized.split("/")
  let current = absRoot
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!)
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink()) return null
      if (i < segments.length - 1) {
        if (!stat.isDirectory()) return null
      } else {
        if (!stat.isFile()) return null
      }
    } catch {
      return null
    }
  }
  return current
}

const registerAllowlistedFile = (
  root: string,
  relativePath: string,
  allowlist: Map<string, { readonly absPath: string; readonly contentType: string }>,
): string | null => {
  const normalized = normalizeRelativeAssetPath(relativePath)
  if (normalized === null) return null
  const ext = extname(normalized).toLowerCase()
  const contentType = ALLOWED_EXTENSIONS[ext]
  if (contentType === undefined) return null
  const absPath = resolveSafeAssetFile(root, normalized)
  if (absPath === null) return null
  allowlist.set(normalized, { absPath, contentType })
  return normalized
}

export type LoadedChessAssets = {
  readonly root: string
  readonly catalog: ChessAssetCatalog
  readonly allowlist: ReadonlyMap<string, { readonly absPath: string; readonly contentType: string }>
}

/**
 * Loads and validates a Chess `catalog.json` directory, collecting strictly allowlisted
 * relative paths verified non-symlink with allowed extensions (`.png`, `.jpg`, `.jpeg`, `.svg`, `.mp3`).
 */
export class ChessAssetCatalogLoader {
  private readonly loaded: LoadedChessAssets

  constructor(rootDir: string) {
    this.loaded = ChessAssetCatalogLoader.load(rootDir)
  }

  static load(rootDir: string): LoadedChessAssets {
    const absRoot = resolve(rootDir)
    const catalogPath = resolveSafeAssetFile(absRoot, "catalog.json")
    if (catalogPath === null) {
      throw new ChessAssetError(`chess asset catalog.json is missing or unsafe under ${absRoot}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(catalogPath, "utf8"))
    } catch (error) {
      throw new ChessAssetError(
        `chess asset catalog.json is malformed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!isRecord(parsed)) {
      throw new ChessAssetError("chess asset catalog.json must be a JSON object")
    }

    const pieceCodes: ReadonlyArray<ChessPieceCode> = CHESS_PIECE_CODES
    const allowlist = new Map<string, { readonly absPath: string; readonly contentType: string }>()

    const boards: Array<ChessBoardTheme> = []
    if (Array.isArray(parsed.boards)) {
      for (const item of parsed.boards) {
        if (!isRecord(item) || typeof item.name !== "string" || typeof item.slug !== "string") continue
        const preview =
          typeof item.preview === "string" ? registerAllowlistedFile(absRoot, item.preview, allowlist) : null
        const texture =
          typeof item.texture === "string" ? registerAllowlistedFile(absRoot, item.texture, allowlist) : null
        boards.push({
          name: item.name,
          slug: item.slug,
          ...(typeof item.light === "string" ? { light: item.light } : {}),
          ...(typeof item.dark === "string" ? { dark: item.dark } : {}),
          ...(typeof item.coordLight === "string" ? { coordLight: item.coordLight } : {}),
          ...(typeof item.coordDark === "string" ? { coordDark: item.coordDark } : {}),
          preview,
          texture,
        })
      }
    }

    const pieces: Array<ChessPieceTheme> = []
    if (Array.isArray(parsed.pieces)) {
      for (const item of parsed.pieces) {
        if (
          !isRecord(item) ||
          typeof item.name !== "string" ||
          typeof item.slug !== "string" ||
          typeof item.dir150 !== "string"
        ) {
          continue
        }
        const dir150 = normalizeRelativeAssetPath(item.dir150)
        if (dir150 === null) continue
        const staged150 = new Map<string, { readonly absPath: string; readonly contentType: string }>()
        let all150Valid = true
        for (const code of pieceCodes) {
          if (registerAllowlistedFile(absRoot, `${dir150}/${code}.png`, staged150) === null) {
            all150Valid = false
            break
          }
        }
        if (!all150Valid) continue
        for (const [k, v] of staged150) allowlist.set(k, v)

        let dir300: string | null = null
        if (typeof item.dir300 === "string") {
          const normalized300 = normalizeRelativeAssetPath(item.dir300)
          if (normalized300 !== null) {
            const staged300 = new Map<string, { readonly absPath: string; readonly contentType: string }>()
            let all300Valid = true
            for (const code of pieceCodes) {
              if (registerAllowlistedFile(absRoot, `${normalized300}/${code}.png`, staged300) === null) {
                all300Valid = false
                break
              }
            }
            if (all300Valid) {
              dir300 = normalized300
              for (const [k, v] of staged300) allowlist.set(k, v)
            }
          }
        }
        pieces.push({ name: item.name, slug: item.slug, dir150, dir300 })
      }
    }

    let svgPieces: ChessSvgPieces | undefined
    if (isRecord(parsed.svgPieces) && isRecord(parsed.svgPieces.files)) {
      const stagedSvg = new Map<string, { readonly absPath: string; readonly contentType: string }>()
      const files: Partial<Record<ChessPieceCode, string>> = {}
      let allSvgValid = true
      for (const code of pieceCodes) {
        const rawPath = parsed.svgPieces.files[code]
        if (typeof rawPath !== "string") {
          allSvgValid = false
          break
        }
        const registered = registerAllowlistedFile(absRoot, rawPath, stagedSvg)
        if (registered === null) {
          allSvgValid = false
          break
        }
        files[code] = registered
      }
      if (allSvgValid) {
        for (const [k, v] of stagedSvg) allowlist.set(k, v)
        const lic = isRecord(parsed.svgPieces.license)
          && typeof parsed.svgPieces.license.name === "string"
          && typeof parsed.svgPieces.license.text === "string"
          ? { name: parsed.svgPieces.license.name, text: parsed.svgPieces.license.text }
          : undefined
        svgPieces = {
          files: files as Record<ChessPieceCode, string>,
          ...(lic === undefined ? {} : { license: lic }),
        }
      }
    }

    const sounds: Array<ChessSoundPack> = []
    if (Array.isArray(parsed.sounds)) {
      for (const item of parsed.sounds) {
        if (!isRecord(item) || typeof item.name !== "string" || typeof item.slug !== "string") continue
        if (item.dir === null || item.dir === undefined) {
          sounds.push({ name: item.name, slug: item.slug, dir: null, files: [] })
          continue
        }
        if (typeof item.dir !== "string" || !Array.isArray(item.files)) continue
        const dir = normalizeRelativeAssetPath(item.dir)
        if (dir === null) continue
        const validFiles: Array<string> = []
        for (const f of item.files) {
          if (typeof f !== "string" || f.includes("/") || f.includes("\\")) continue
          if (registerAllowlistedFile(absRoot, `${dir}/${f}`, allowlist) !== null) {
            validFiles.push(f)
          }
        }
        if (validFiles.length > 0) {
          sounds.push({ name: item.name, slug: item.slug, dir, files: validFiles })
        }
      }
    }

    if (!sounds.some((pack) => pack.slug === "synth")) {
      sounds.unshift({ name: "Synthesized", slug: "synth", dir: null, files: [] })
    }

    const catalog: ChessAssetCatalog = {
      pieceCodes,
      boards,
      pieces,
      ...(svgPieces === undefined ? {} : { svgPieces }),
      sounds,
    }

    return { root: absRoot, catalog, allowlist }
  }

  getCatalog(): ChessAssetCatalog {
    return this.loaded.catalog
  }

  isAllowlisted(relativePath: string): boolean {
    const normalized = normalizeRelativeAssetPath(relativePath)
    return normalized !== null && this.loaded.allowlist.has(normalized)
  }

  /** Reads one allowlisted asset file after re-verifying every path segment is a non-symlink regular file. */
  readAsset(relativePath: string): { readonly bytes: Buffer; readonly contentType: string } | null {
    const normalized = normalizeRelativeAssetPath(relativePath)
    if (normalized === null) return null
    const entry = this.loaded.allowlist.get(normalized)
    if (entry === undefined) return null
    const verified = resolveSafeAssetFile(this.loaded.root, normalized)
    if (verified === null) return null
    try {
      return { bytes: readFileSync(verified), contentType: entry.contentType }
    } catch {
      return null
    }
  }
}

export const defaultBundledChessAssetsDir = (): string => resolve(import.meta.dir, "../../assets")
