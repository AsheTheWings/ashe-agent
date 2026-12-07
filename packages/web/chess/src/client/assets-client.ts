import { useEffect, useState } from "react"
import { PROCEDURAL_BOARD_PALETTES } from "../shared/boards.ts"
import {
  CHESS_PIECE_CODES,
  WEB_CHESS_ASSETS_PATH,
  type ChessAssetCatalog,
  type ChessBoardTheme,
  type ChessPieceCode,
} from "../shared/types.ts"

const FALLBACK_CATALOG: ChessAssetCatalog = {
  pieceCodes: CHESS_PIECE_CODES,
  boards: PROCEDURAL_BOARD_PALETTES.map((palette) => ({ ...palette, preview: null, texture: null })),
  pieces: [],
  sounds: [{ slug: "synth", name: "Built-in Synth", dir: null, files: [] }],
}

// Module-scoped cache of authenticated Blob URLs so remounts and theme switches avoid redundant fetches.
const blobUrlCache = new Map<string, string>()
const blobPending = new Map<string, Promise<string | null>>()

const fetchAssetBlobUrl = async (
  relPath: string,
  fetchAuthed: (path: string, init?: RequestInit) => Promise<Response>,
): Promise<string | null> => {
  const cached = blobUrlCache.get(relPath)
  if (cached !== undefined) return cached
  const inflight = blobPending.get(relPath)
  if (inflight !== undefined) return await inflight

  const task = (async (): Promise<string | null> => {
    try {
      const response = await fetchAuthed(`${WEB_CHESS_ASSETS_PATH}/${relPath}`)
      if (!response.ok) return null
      const blob = await response.blob()
      if (typeof URL.createObjectURL !== "function") return null
      const url = URL.createObjectURL(blob)
      blobUrlCache.set(relPath, url)
      return url
    } catch {
      return null
    } finally {
      blobPending.delete(relPath)
    }
  })()

  blobPending.set(relPath, task)
  return await task
}

export type LoadedChessVisualAssets = {
  readonly catalog: ChessAssetCatalog
  readonly boardTheme: ChessBoardTheme
  readonly boardImageUrl: string | null
  readonly pieceUrls: Readonly<Partial<Record<ChessPieceCode, string>>>
}

/**
 * Fetches `/v1/web/chess/assets/catalog.json` and loads the active piece theme sprites
 * and optional board texture via authenticated `fetch` -> `Blob` URLs.
 */
export const useChessVisualAssets = (
  fetchAuthed: (path: string, init?: RequestInit) => Promise<Response>,
  boardThemeSlug: string,
  pieceThemeSlug: string,
): LoadedChessVisualAssets => {
  const [catalog, setCatalog] = useState<ChessAssetCatalog>(FALLBACK_CATALOG)
  const [boardImageUrl, setBoardImageUrl] = useState<string | null>(null)
  const [pieceUrls, setPieceUrls] = useState<Readonly<Partial<Record<ChessPieceCode, string>>>>({})

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const res = await fetchAuthed(`${WEB_CHESS_ASSETS_PATH}/catalog.json`)
        if (!res.ok || cancelled) return
        const parsed = (await res.json()) as ChessAssetCatalog
        if (!cancelled && parsed !== null && typeof parsed === "object" && Array.isArray(parsed.boards)) {
          setCatalog(parsed)
        }
      } catch {
        // Keep fallback procedural palette catalog
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [fetchAuthed])

  const boardTheme =
    catalog.boards.find((t) => t.slug === boardThemeSlug) ??
    catalog.boards.find((t) => t.slug === "green") ??
    catalog.boards[0] ??
    FALLBACK_CATALOG.boards[0]!

  const pieceTheme =
    catalog.pieces.find((t) => t.slug === pieceThemeSlug) ??
    catalog.pieces.find((t) => t.slug === "burnett") ??
    catalog.pieces[0] ??
    null

  useEffect(() => {
    let cancelled = false
    if (boardTheme.texture === null || boardTheme.texture === "") {
      setBoardImageUrl(null)
      return
    }
    void fetchAssetBlobUrl(boardTheme.texture, fetchAuthed).then((url) => {
      if (!cancelled) setBoardImageUrl(url)
    })
    return () => {
      cancelled = true
    }
  }, [boardTheme.texture, fetchAuthed])

  useEffect(() => {
    let cancelled = false
    const useSvg = pieceTheme?.slug === "burnett" && catalog.svgPieces !== undefined
    if (pieceTheme === null && !useSvg) {
      setPieceUrls({})
      return
    }
    const loadAll = async () => {
      const entries = await Promise.all(
        CHESS_PIECE_CODES.map(async (code) => {
          const path = useSvg
            ? catalog.svgPieces!.files[code]
            : pieceTheme !== null
              ? `${pieceTheme.dir150.replace(/\/+$/, "")}/${code}.png`
              : undefined
          const url = typeof path === "string" ? await fetchAssetBlobUrl(path, fetchAuthed) : null
          return [code, url] as const
        }),
      )
      if (cancelled) return
      const next: Partial<Record<ChessPieceCode, string>> = {}
      for (const [code, url] of entries) {
        if (url !== null) next[code] = url
      }
      setPieceUrls(next)
    }
    void loadAll()
    return () => {
      cancelled = true
    }
  }, [catalog.svgPieces, fetchAuthed, pieceTheme])

  return { catalog, boardTheme, boardImageUrl, pieceUrls }
}
