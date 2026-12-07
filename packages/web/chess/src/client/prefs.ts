export type ChessPreferences = {
  readonly boardTheme: string
  readonly pieceTheme: string
  readonly soundTheme: string
  readonly muted: boolean
  readonly showCoords: boolean
}

export const CHESS_PREFS_STORAGE_KEY = "ashe-agent.chess.prefs.v1"

export const DEFAULT_CHESS_PREFS: ChessPreferences = {
  boardTheme: "green",
  pieceTheme: "burnett",
  soundTheme: "synth",
  muted: false,
  showCoords: true,
}

export const loadChessPrefs = (): ChessPreferences => {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return DEFAULT_CHESS_PREFS
  }
  try {
    const raw = window.localStorage.getItem(CHESS_PREFS_STORAGE_KEY)
    if (raw === null) return DEFAULT_CHESS_PREFS
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      boardTheme: typeof parsed.boardTheme === "string" && parsed.boardTheme !== "" ? parsed.boardTheme : DEFAULT_CHESS_PREFS.boardTheme,
      pieceTheme: typeof parsed.pieceTheme === "string" && parsed.pieceTheme !== "" ? parsed.pieceTheme : DEFAULT_CHESS_PREFS.pieceTheme,
      soundTheme: typeof parsed.soundTheme === "string" && parsed.soundTheme !== "" ? parsed.soundTheme : DEFAULT_CHESS_PREFS.soundTheme,
      muted: typeof parsed.muted === "boolean" ? parsed.muted : DEFAULT_CHESS_PREFS.muted,
      showCoords: typeof parsed.showCoords === "boolean" ? parsed.showCoords : DEFAULT_CHESS_PREFS.showCoords,
    }
  } catch {
    return DEFAULT_CHESS_PREFS
  }
}

export const saveChessPrefs = (prefs: ChessPreferences): void => {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return
  try {
    window.localStorage.setItem(CHESS_PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota or private-mode errors
  }
}
