import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ActivityIcon,
  ArrowLeftRightIcon,
  BarChart3Icon,
  BookOpenIcon,
  CheckIcon,
  ChevronFirstIcon,
  ChevronLastIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FlagIcon,
  HandshakeIcon,
  LightbulbIcon,
  ListIcon,
  MessageSquareIcon,
  PaletteIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  SkipForwardIcon,
  SparklesIcon,
  Undo2Icon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react"
import {
  WEB_CHESS_PATH,
  formatEvalScore,
  glyphForClassification,
  type ChessAnalysisResult,
  type ChessArrow,
  type ChessEvalScore,
  type ChessGameDetail,
  type ChessGameMode,
  type ChessGameSummary,
  type ChessGlyph,
  type ChessHighlight,
  type ChessSeat,
  type ChessSeats,
  type ChessSide,
} from "../shared/types.ts"
import { useChessVisualAssets } from "./assets-client.ts"
import { ChessSoundEngine } from "./audio.ts"
import {
  PIECE_UNICODE,
  buildMovePairs,
  formatEvalBar,
  getPositionAtPly,
  soundForMove,
  type PieceTypeLetter,
} from "./board-logic.ts"
import { ChessBoard } from "./ChessBoard.tsx"
import { loadChessPrefs, saveChessPrefs, type ChessPreferences } from "./prefs.ts"

export type ChessUpdateEvent = {
  readonly gameId: string
  readonly sessionId: string | null
  readonly revision: number
  readonly updatedAt: number
  readonly reason: string
}

export type ChessBuiltinTarget = {
  readonly kind: "builtin"
  readonly app: "chess"
  readonly ref: string
  readonly title: string
  readonly focus?: Readonly<Record<string, unknown>> | undefined
}

export type ChessHostAdapter = {
  readonly fetchAuthed: (path: string, init?: RequestInit) => Promise<Response>
  readonly subscribeChessUpdates: (listener: (event: ChessUpdateEvent) => void) => () => void
  readonly onOpenTarget?: (target: ChessBuiltinTarget) => void
}

export type ChessAppProps = {
  readonly sessionId: string
  readonly target: ChessBuiltinTarget
  readonly host: ChessHostAdapter
}

const MODE_LABELS: Readonly<Record<ChessGameMode, string>> = {
  human_vs_engine: "vs. Engine",
  human_vs_agent: "vs. Agent",
  human_vs_human: "Analysis / Pass & Play",
  agent_vs_engine: "Agent vs. Engine",
  agent_vs_agent: "Agent vs. Agent",
}

const seatLabel = (seat: ChessSeat, fallback: string): string => {
  if (seat.label !== undefined && seat.label.trim() !== "") return seat.label
  if (seat.kind === "human") return fallback
  if (seat.kind === "engine") {
    return seat.engine?.elo !== undefined ? `Stockfish (${seat.engine.elo})` : "Stockfish"
  }
  return "Chess Mentor"
}

const parseFocusPly = (focus: Readonly<Record<string, unknown>> | undefined): number | null => {
  if (focus === undefined) return null
  const raw = focus.ply
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null
}

const parseApiError = async (res: Response): Promise<{ readonly code: string; readonly message: string }> => {
  try {
    const body = (await res.json()) as { code?: unknown; message?: unknown }
    return {
      code: typeof body.code === "string" ? body.code : `http_${res.status}`,
      message: typeof body.message === "string" ? body.message : `Request failed (${res.status})`,
    }
  } catch {
    return { code: `http_${res.status}`, message: `Request failed (${res.status})` }
  }
}

const CapturedStrip = ({
  pieces,
  color,
  advantage,
}: {
  readonly pieces: ReadonlyArray<PieceTypeLetter>
  readonly color: "w" | "b"
  readonly advantage: number
}) => (
  <span className="text-muted-foreground inline-flex items-center gap-0.5 text-xs leading-none">
    {pieces.map((p, idx) => (
      <span key={`${p}-${idx}`} aria-hidden="true">
        {PIECE_UNICODE[`${color}${p}`]}
      </span>
    ))}
    {advantage > 0 && (
      <span className="text-foreground/80 ms-1 font-mono text-[11px] font-semibold tabular-nums">
        +{advantage}
      </span>
    )}
  </span>
)

type NewGamePreset = "human_vs_engine" | "human_vs_agent" | "human_vs_human" | "agent_vs_engine"

const NewGameForm = ({
  sessionId,
  busy,
  error,
  onCreate,
  onCancel,
}: {
  readonly sessionId: string
  readonly busy: boolean
  readonly error: string | null
  readonly onCreate: (payload: {
    readonly title?: string
    readonly seats: ChessSeats
    readonly fen?: string
    readonly pgn?: string
    readonly autoBudget?: number
  }) => Promise<void>
  readonly onCancel?: () => void
}) => {
  const [preset, setPreset] = useState<NewGamePreset>("human_vs_engine")
  const [humanSide, setHumanSide] = useState<ChessSide>("white")
  const [elo, setElo] = useState<string>("1600")
  const [autoBudget, setAutoBudget] = useState<string>("20")
  const [title, setTitle] = useState<string>("")
  const [initialInput, setInitialInput] = useState<string>("")
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false)

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    const parsedElo = Number.parseInt(elo, 10)
    const engineSeat: ChessSeat = {
      kind: "engine",
      label: Number.isFinite(parsedElo) ? `Stockfish ${parsedElo}` : "Stockfish",
      engine: Number.isFinite(parsedElo) ? { elo: parsedElo } : { depth: 14 },
    }
    const humanSeat: ChessSeat = { kind: "human", label: "You" }
    const agentSeat: ChessSeat = { kind: "agent", sessionId, label: "Chess Mentor" }

    let seats: ChessSeats
    if (preset === "human_vs_engine") {
      seats = humanSide === "white" ? { white: humanSeat, black: engineSeat } : { white: engineSeat, black: humanSeat }
    } else if (preset === "human_vs_agent") {
      seats = humanSide === "white" ? { white: humanSeat, black: agentSeat } : { white: agentSeat, black: humanSeat }
    } else if (preset === "agent_vs_engine") {
      seats = { white: agentSeat, black: engineSeat }
    } else {
      seats = { white: { kind: "human", label: "White" }, black: { kind: "human", label: "Black" } }
    }

    const trimmedInit = initialInput.trim()
    const looksLikeFen = trimmedInit !== "" && trimmedInit.split(/\s+/).length >= 4 && trimmedInit.includes("/") && !trimmedInit.includes("1.")
    const parsedBudget = Number.parseInt(autoBudget, 10)

    await onCreate({
      seats,
      ...(title.trim() !== "" ? { title: title.trim() } : {}),
      ...(trimmedInit !== "" ? (looksLikeFen ? { fen: trimmedInit } : { pgn: trimmedInit }) : {}),
      ...(preset === "agent_vs_engine" && Number.isFinite(parsedBudget) && parsedBudget >= 1
        ? { autoBudget: Math.min(200, parsedBudget) }
        : {}),
    })
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      data-slot="chess-new-game-form"
      className="bg-card border-border flex flex-col gap-3 rounded-xl border p-3.5 shadow-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-foreground text-xs font-semibold">New Chess Game</h3>
        {onCancel !== undefined && (
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close new game form"
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-md p-1 outline-none focus-visible:ring-2"
          >
            <XIcon className="size-3.5" />
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        {(
          [
            { id: "human_vs_engine", label: "Play vs. Engine" },
            { id: "human_vs_agent", label: "Play vs. Agent" },
            { id: "human_vs_human", label: "Analysis Board" },
            { id: "agent_vs_engine", label: "Agent vs. Engine" },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            data-preset={item.id}
            onClick={() => setPreset(item.id)}
            className={`focus-visible:ring-ring rounded-md border px-2.5 py-1.5 text-left text-xs font-medium outline-none transition-colors focus-visible:ring-2 ${
              preset === item.id
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {(preset === "human_vs_engine" || preset === "human_vs_agent") && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted-foreground">Play as:</span>
          {(["white", "black"] as const).map((side) => (
            <button
              key={side}
              type="button"
              onClick={() => setHumanSide(side)}
              className={`focus-visible:ring-ring rounded-md border px-2.5 py-1 text-xs font-medium capitalize outline-none focus-visible:ring-2 ${
                humanSide === side
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border text-muted-foreground hover:bg-accent"
              }`}
            >
              {side}
            </button>
          ))}
        </div>
      )}

      {(preset === "human_vs_engine" || preset === "agent_vs_engine") && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="flex items-center gap-1.5">
            <span className="text-muted-foreground">Engine ELO</span>
            <input
              type="number"
              min={1320}
              max={3190}
              step={10}
              value={elo}
              onChange={(e) => setElo(e.target.value)}
              className="border-input bg-background text-foreground focus-visible:ring-ring h-7 w-20 rounded-md border px-2 font-mono text-[13px] outline-none focus-visible:ring-2"
            />
          </label>
          {preset === "agent_vs_engine" && (
            <label className="flex items-center gap-1.5">
              <span className="text-muted-foreground">Auto plies</span>
              <input
                type="number"
                min={1}
                max={200}
                value={autoBudget}
                onChange={(e) => setAutoBudget(e.target.value)}
                className="border-input bg-background text-foreground focus-visible:ring-ring h-7 w-16 rounded-md border px-2 font-mono text-[13px] outline-none focus-visible:ring-2"
              />
            </label>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={() => setShowAdvanced((v) => !v)}
        className="text-muted-foreground hover:text-foreground self-start text-[11px] underline underline-offset-2"
      >
        {showAdvanced ? "Hide title & FEN/PGN options" : "Optional title or starting FEN/PGN"}
      </button>

      {showAdvanced && (
        <div className="flex flex-col gap-2">
          <input
            type="text"
            placeholder="Game title (optional)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="border-input bg-background text-foreground placeholder:text-muted-foreground focus-visible:ring-ring h-8 rounded-md border px-2.5 text-[13px] outline-none focus-visible:ring-2"
          />
          <textarea
            rows={2}
            placeholder="Starting FEN or PGN (optional)"
            value={initialInput}
            onChange={(e) => setInitialInput(e.target.value)}
            className="border-input bg-background text-foreground placeholder:text-muted-foreground focus-visible:ring-ring rounded-md border p-2 font-mono text-[13px] outline-none focus-visible:ring-2"
          />
        </div>
      )}

      {error !== null && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        {onCancel !== undefined && (
          <button
            type="button"
            onClick={onCancel}
            className="border-border text-muted-foreground hover:bg-accent hover:text-foreground h-7 rounded-md border px-2.5 text-xs font-medium"
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          disabled={busy}
          data-slot="chess-create-submit"
          className="bg-primary text-primary-foreground focus-visible:ring-ring inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs font-medium outline-none hover:opacity-90 disabled:opacity-50 focus-visible:ring-2"
        >
          <PlusIcon className="size-3.5" />
          {busy ? "Creating…" : "Start game"}
        </button>
      </div>
    </form>
  )
}

export const ChessApp = ({ sessionId, target, host }: ChessAppProps) => {
  const [prefs, setPrefs] = useState<ChessPreferences>(() => loadChessPrefs())
  const [games, setGames] = useState<ReadonlyArray<ChessGameSummary>>([])
  const [game, setGame] = useState<ChessGameDetail | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)
  const [viewPly, setViewPly] = useState<number>(0)
  const [pinnedToLive, setPinnedToLive] = useState<boolean>(true)
  const [orientation, setOrientation] = useState<ChessSide>("white")
  const [showEvalBar, setShowEvalBar] = useState<boolean>(false)
  const [showAnalysisDrawer, setShowAnalysisDrawer] = useState<boolean>(false)
  const [analysis, setAnalysis] = useState<ChessAnalysisResult | null>(null)
  const [analysisLoading, setAnalysisLoading] = useState<boolean>(false)
  const [analysisError, setAnalysisError] = useState<string | null>(null)
  const [selectedPvArrow, setSelectedPvArrow] = useState<ChessArrow | null>(null)
  const [hintResult, setHintResult] = useState<ChessAnalysisResult | null>(null)
  const [hintLoading, setHintLoading] = useState<boolean>(false)
  const [hintError, setHintError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmAction, setConfirmAction] = useState<"resign" | "draw" | null>(null)
  const [activePanel, setActivePanel] = useState<"none" | "new" | "games" | "themes" | "import" | "coach">("none")
  const [coachNote, setCoachNote] = useState<string>("")
  const [coachStatus, setCoachStatus] = useState<string | null>(null)
  const [importText, setImportText] = useState<string>("")
  const [copiedKey, setCopiedKey] = useState<"fen" | "pgn" | null>(null)

  const soundRef = useRef<ChessSoundEngine | null>(null)
  const lastSoundedPlyRef = useRef<{ readonly gameId: string; readonly ply: number } | null>(null)
  const lastGameIdRef = useRef<string | null>(null)
  const lastFocusRef = useRef<Readonly<Record<string, unknown>> | undefined>(undefined)
  const fetchSeqRef = useRef<number>(0)
  const pendingInitialLoadRef = useRef<{ readonly gameId: string; readonly focusPly: number | null } | null>(null)
  const pinnedToLiveRef = useRef<boolean>(pinnedToLive)
  pinnedToLiveRef.current = pinnedToLive
  const prefsRef = useRef<ChessPreferences>(prefs)
  prefsRef.current = prefs
  const currentGameRef = useRef<ChessGameDetail | null>(game)
  currentGameRef.current = game

  const isLobby = target.ref === "" || target.ref === "lobby"
  const activeGameId = isLobby ? null : target.ref
  const activeGameIdRef = useRef<string | null>(activeGameId)
  activeGameIdRef.current = activeGameId

  const { catalog, boardTheme, boardImageUrl, pieceUrls } = useChessVisualAssets(
    host.fetchAuthed,
    prefs.boardTheme,
    prefs.pieceTheme,
  )
  const catalogRef = useRef(catalog)
  catalogRef.current = catalog

  useEffect(() => {
    soundRef.current = new ChessSoundEngine()
    return () => {
      soundRef.current?.dispose()
      soundRef.current = null
    }
  }, [])

  const updatePrefs = useCallback((patch: Partial<ChessPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch }
      saveChessPrefs(next)
      return next
    })
  }, [])

  const loadGamesList = useCallback(async () => {
    try {
      const res = await host.fetchAuthed(`${WEB_CHESS_PATH}/games?limit=40`)
      if (!res.ok) return
      const data = (await res.json()) as { readonly games?: ReadonlyArray<ChessGameSummary> }
      if (Array.isArray(data.games)) setGames(data.games)
    } catch {
      // Non-fatal
    }
  }, [host])

  const applyLoadedGame = useCallback(
    (loaded: ChessGameDetail, opts: { readonly initialLoad?: boolean; readonly focusPly?: number | null } = {}) => {
      const pendingInit =
        pendingInitialLoadRef.current !== null && pendingInitialLoadRef.current.gameId === loaded.id
          ? pendingInitialLoadRef.current
          : null
      const effectiveInitialLoad = opts.initialLoad === true || pendingInit !== null
      const effectiveFocusPly = opts.focusPly !== undefined ? opts.focusPly : (pendingInit?.focusPly ?? null)
      if (pendingInit !== null) pendingInitialLoadRef.current = null

      const prevGame = currentGameRef.current
      if (!effectiveInitialLoad && prevGame !== null && prevGame.id === loaded.id && loaded.revision < prevGame.revision) {
        return
      }
      currentGameRef.current = loaded

      const prevSound = lastSoundedPlyRef.current
      if (
        prevSound !== null &&
        prevSound.gameId === loaded.id &&
        loaded.ply > prevSound.ply &&
        loaded.moves.length > 0
      ) {
        const latestMove = loaded.moves[loaded.moves.length - 1]!
        void soundRef.current?.play({
          key: soundForMove(latestMove, loaded),
          muted: prefsRef.current.muted,
          soundTheme: prefsRef.current.soundTheme,
          catalog: catalogRef.current,
          fetchAuthed: host.fetchAuthed,
        })
      }
      lastSoundedPlyRef.current = { gameId: loaded.id, ply: loaded.ply }

      setGame(loaded)
      setError(null)

      if (effectiveInitialLoad) {
        const isHumanBlackOnly =
          loaded.seats.black.kind === "human" && loaded.seats.white.kind !== "human"
        setOrientation(isHumanBlackOnly ? "black" : "white")
        const isAnalysisMode = loaded.mode === "human_vs_human"
        setShowEvalBar(isAnalysisMode)
        setShowAnalysisDrawer(isAnalysisMode)
        setAnalysis(null)
        setAnalysisError(null)
        setHintResult(null)
        setHintError(null)
        setSelectedPvArrow(null)
        setActionError(null)
        setConfirmAction(null)

        if (effectiveFocusPly !== null) {
          const clamped = Math.max(0, Math.min(effectiveFocusPly, loaded.ply))
          setViewPly(clamped)
          setPinnedToLive(clamped === loaded.ply)
        } else {
          setViewPly(loaded.ply)
          setPinnedToLive(true)
        }
      } else {
        setViewPly((prev) => {
          if (pinnedToLiveRef.current) return loaded.ply
          return Math.min(prev, loaded.ply)
        })
      }
    },
    [host.fetchAuthed],
  )

  const fetchGame = useCallback(
    async (gameId: string, opts: { readonly initialLoad?: boolean; readonly focusPly?: number | null } = {}) => {
      const seq = ++fetchSeqRef.current
      if (opts.initialLoad) {
        pendingInitialLoadRef.current = { gameId, focusPly: opts.focusPly ?? null }
        setLoading(true)
      }
      try {
        const res = await host.fetchAuthed(`${WEB_CHESS_PATH}/games/${encodeURIComponent(gameId)}`)
        if (seq !== fetchSeqRef.current || activeGameIdRef.current !== gameId) return
        if (!res.ok) {
          const parsed = await parseApiError(res)
          setError(parsed.message)
          if (opts.initialLoad || pendingInitialLoadRef.current?.gameId === gameId) {
            pendingInitialLoadRef.current = null
            setGame(null)
          }
          return
        }
        const data = (await res.json()) as { readonly game: ChessGameDetail }
        if (seq !== fetchSeqRef.current || activeGameIdRef.current !== gameId) return
        applyLoadedGame(data.game, opts)
      } catch (err) {
        if (seq !== fetchSeqRef.current || activeGameIdRef.current !== gameId) return
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === fetchSeqRef.current) setLoading(false)
      }
    },
    [applyLoadedGame, host],
  )

  // Initial load & target.ref switch
  const initialFocusRef = useRef<Readonly<Record<string, unknown>> | undefined>(target.focus)
  initialFocusRef.current = target.focus

  useEffect(() => {
    void loadGamesList()
    if (activeGameId === null) {
      lastGameIdRef.current = null
      pendingInitialLoadRef.current = null
      setGame(null)
      setLoading(false)
      setError(null)
      return
    }
    const switched = lastGameIdRef.current !== activeGameId
    lastGameIdRef.current = activeGameId
    lastFocusRef.current = initialFocusRef.current
    const focusPly = parseFocusPly(initialFocusRef.current)
    void fetchGame(activeGameId, { initialLoad: switched, focusPly })
  }, [activeGameId, fetchGame, loadGamesList])

  // Handle focus.ply jumps on the SAME active game (e.g., clicking a different Chat snapshot PNG)
  useEffect(() => {
    if (activeGameId === null || game === null || game.id !== activeGameId) return
    if (lastFocusRef.current === target.focus) return
    lastFocusRef.current = target.focus
    const focusPly = parseFocusPly(target.focus)
    if (focusPly !== null) {
      const clamped = Math.max(0, Math.min(focusPly, game.ply))
      setViewPly(clamped)
      setPinnedToLive(clamped === game.ply)
    }
  }, [activeGameId, game, target.focus])

  // Subscribe to live /v1/web-state v3 `web.chess.updated` broadcasts
  useEffect(() => {
    return host.subscribeChessUpdates((event) => {
      void loadGamesList()
      if (activeGameId !== null && event.gameId === activeGameId) {
        void fetchGame(activeGameId)
      }
    })
  }, [activeGameId, fetchGame, host, loadGamesList])

  // Container-scoped keyboard ply scrubbing & flip shortcut (never intercepts Chat or unfocused/modal-shadowed views)
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (game === null || event.defaultPrevented) return
      const el = event.target as HTMLElement | null
      if (
        el !== null &&
        (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)
      ) {
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === "ArrowLeft") {
        event.preventDefault()
        setViewPly((p) => {
          const next = Math.max(0, p - 1)
          setPinnedToLive(next === game.ply)
          return next
        })
      } else if (event.key === "ArrowRight") {
        event.preventDefault()
        setViewPly((p) => {
          const next = Math.min(game.ply, p + 1)
          setPinnedToLive(next === game.ply)
          return next
        })
      } else if (event.key === "Home") {
        event.preventDefault()
        setViewPly(0)
        setPinnedToLive(game.ply === 0)
      } else if (event.key === "End") {
        event.preventDefault()
        setViewPly(game.ply)
        setPinnedToLive(true)
      } else if (event.key === "f" || event.key === "F") {
        event.preventDefault()
        setOrientation((o) => (o === "white" ? "black" : "white"))
      }
    },
    [game],
  )

  const jumpToPly = useCallback(
    (ply: number) => {
      if (game === null) return
      const clamped = Math.max(0, Math.min(ply, game.ply))
      setViewPly(clamped)
      setPinnedToLive(clamped === game.ply)
      setSelectedPvArrow(null)
    },
    [game],
  )

  const handleCreateGame = useCallback(
    async (payload: {
      readonly title?: string
      readonly seats: ChessSeats
      readonly fen?: string
      readonly pgn?: string
      readonly autoBudget?: number
    }) => {
      setBusyAction("create")
      setActionError(null)
      try {
        const res = await host.fetchAuthed(`${WEB_CHESS_PATH}/games`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...payload, sessionId, open: false }),
        })
        if (!res.ok) {
          const parsed = await parseApiError(res)
          setActionError(parsed.message)
          return
        }
        const data = (await res.json()) as { readonly game: ChessGameDetail }
        setActivePanel("none")
        void loadGamesList()
        if (host.onOpenTarget !== undefined) {
          host.onOpenTarget({
            kind: "builtin",
            app: "chess",
            ref: data.game.id,
            title: data.game.title,
          })
        } else {
          applyLoadedGame(data.game, { initialLoad: true })
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyAction(null)
      }
    },
    [applyLoadedGame, host, loadGamesList, sessionId],
  )

  const handlePlayMove = useCallback(
    async (uci: string) => {
      if (game === null) return
      setBusyAction("move")
      setActionError(null)
      setHintResult(null)
      setHintError(null)
      setSelectedPvArrow(null)
      try {
        const res = await host.fetchAuthed(`${WEB_CHESS_PATH}/games/${encodeURIComponent(game.id)}/moves`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ move: uci }),
        })
        if (!res.ok) {
          const parsed = await parseApiError(res)
          setActionError(parsed.message)
          return
        }
        const data = (await res.json()) as { readonly game: ChessGameDetail; readonly notificationWarning?: string }
        setPinnedToLive(true)
        applyLoadedGame(data.game)
        setViewPly(data.game.ply)
        if (data.notificationWarning !== undefined) {
          setActionError(`Move played, but agent notify failed: ${data.notificationWarning}`)
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyAction(null)
      }
    },
    [applyLoadedGame, game, host],
  )

  const runGamePost = useCallback(
    async (action: string, body: Record<string, unknown> = {}): Promise<boolean> => {
      if (game === null) return false
      setBusyAction(action)
      setActionError(null)
      setConfirmAction(null)
      setHintResult(null)
      setSelectedPvArrow(null)
      try {
        const res = await host.fetchAuthed(
          `${WEB_CHESS_PATH}/games/${encodeURIComponent(game.id)}/${action}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        )
        if (!res.ok) {
          const parsed = await parseApiError(res)
          setActionError(parsed.message)
          return false
        }
        const data = (await res.json()) as { readonly game?: ChessGameDetail }
        if (data.game !== undefined) {
          setPinnedToLive(true)
          applyLoadedGame(data.game)
          setViewPly(data.game.ply)
        }
        return true
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err))
        return false
      } finally {
        setBusyAction(null)
      }
    },
    [applyLoadedGame, game, host],
  )

  const handleHint = useCallback(async () => {
    if (game === null) return
    setHintLoading(true)
    setHintError(null)
    setHintResult(null)
    try {
      const res = await host.fetchAuthed(`${WEB_CHESS_PATH}/games/${encodeURIComponent(game.id)}/hint`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })
      if (!res.ok) {
        const parsed = await parseApiError(res)
        if (parsed.code === "engine_unavailable") {
          setHintError("Stockfish is not installed on this host; hints and analysis are currently unavailable.")
        } else if (parsed.code === "engine_busy") {
          setHintError("Stockfish is busy with another search; try again in a moment.")
        } else {
          setHintError(parsed.message)
        }
        return
      }
      const data = (await res.json()) as { readonly analysis: ChessAnalysisResult }
      setHintResult(data.analysis)
    } catch (err) {
      setHintError(err instanceof Error ? err.message : String(err))
    } finally {
      setHintLoading(false)
    }
  }, [game, host])

  const handleAnalyze = useCallback(async () => {
    if (game === null) return
    setShowAnalysisDrawer(true)
    setShowEvalBar(true)
    setAnalysisLoading(true)
    setAnalysisError(null)
    try {
      const res = await host.fetchAuthed(`${WEB_CHESS_PATH}/games/${encodeURIComponent(game.id)}/analyze`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ply: viewPly, multiPv: 3 }),
      })
      if (!res.ok) {
        const parsed = await parseApiError(res)
        if (parsed.code === "engine_unavailable") {
          setAnalysisError("Stockfish is not installed on this host; engine analysis is unavailable.")
        } else {
          setAnalysisError(parsed.message)
        }
        return
      }
      const data = (await res.json()) as { readonly analysis: ChessAnalysisResult }
      setAnalysis(data.analysis)
    } catch (err) {
      setAnalysisError(err instanceof Error ? err.message : String(err))
    } finally {
      setAnalysisLoading(false)
    }
  }, [game, host, viewPly])

  const handleAskCoach = useCallback(async () => {
    if (game === null) return
    setBusyAction("ask-coach")
    setCoachStatus(null)
    setActionError(null)
    try {
      const res = await host.fetchAuthed(`${WEB_CHESS_PATH}/games/${encodeURIComponent(game.id)}/ask-coach`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          ply: viewPly,
          ...(coachNote.trim() !== "" ? { message: coachNote.trim() } : {}),
        }),
      })
      if (!res.ok) {
        const parsed = await parseApiError(res)
        setActionError(parsed.message)
        return
      }
      setCoachNote("")
      setCoachStatus("Sent position to Chess Mentor.")
      setActivePanel("none")
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }, [coachNote, game, host, sessionId, viewPly])

  const handleCopy = useCallback(async (kind: "fen" | "pgn", text: string) => {
    try {
      await navigator.clipboard?.writeText(text)
      setCopiedKey(kind)
      setTimeout(() => setCopiedKey((prev) => (prev === kind ? null : prev)), 1500)
    } catch {
      setActionError("Clipboard write was denied by the browser.")
    }
  }, [])

  const position = useMemo(
    () => (game !== null ? getPositionAtPly(game, viewPly) : null),
    [game, viewPly],
  )

  const movePairs = useMemo(
    () => (game !== null ? buildMovePairs(game.moves, game.initialFen) : []),
    [game],
  )

  const currentAnnotations = useMemo(
    () => (game !== null ? game.annotations.filter((a) => a.ply === viewPly) : []),
    [game, viewPly],
  )

  const currentMove = game !== null && viewPly > 0 ? (game.moves[viewPly - 1] ?? null) : null

  const activeEvalScore = useMemo<ChessEvalScore | null>(() => {
    if (analysis !== null && position !== null && analysis.fen === position.fen && analysis.lines[0] !== undefined) {
      return analysis.lines[0].score
    }
    if (currentMove !== null) {
      if (currentMove.evalMate !== null) return { type: "mate", value: currentMove.evalMate }
      if (currentMove.evalCp !== null) return { type: "cp", value: currentMove.evalCp }
    }
    return null
  }, [analysis, currentMove, position])

  const boardArrows = useMemo<ReadonlyArray<ChessArrow>>(() => {
    const list: Array<ChessArrow> = []
    for (const ann of currentAnnotations) {
      list.push(...ann.arrows)
    }
    if (hintResult !== null && hintResult.bestMoveUci !== null && hintResult.bestMoveUci.length >= 4 && position !== null && hintResult.fen === position.fen) {
      list.push({ from: hintResult.bestMoveUci.slice(0, 2), to: hintResult.bestMoveUci.slice(2, 4), color: "green" })
    }
    if (selectedPvArrow !== null) {
      list.push(selectedPvArrow)
    }
    return list
  }, [currentAnnotations, hintResult, position, selectedPvArrow])

  const boardHighlights = useMemo<ReadonlyArray<ChessHighlight>>(
    () => currentAnnotations.flatMap((a) => a.highlights),
    [currentAnnotations],
  )

  const boardBadge = useMemo<{ readonly square: string; readonly glyph: ChessGlyph } | null>(() => {
    if (currentMove === null) return null
    const annGlyph = [...currentAnnotations].reverse().find((a) => a.glyph !== null)?.glyph ?? null
    const glyph = annGlyph ?? glyphForClassification(currentMove.classification)
    return glyph !== null ? { square: currentMove.toSquare, glyph } : null
  }, [currentAnnotations, currentMove])

  const evalBar = useMemo(() => formatEvalBar(activeEvalScore), [activeEvalScore])

  const isViewingLive = game !== null && viewPly === game.ply
  const isAutonomous = game !== null && (game.mode === "agent_vs_engine" || game.mode === "agent_vs_agent")

  const interactiveColor = useMemo<"w" | "b" | "both" | null>(() => {
    if (game === null || game.status !== "active" || !isViewingLive) return null
    const wHuman = game.seats.white.kind === "human"
    const bHuman = game.seats.black.kind === "human"
    if (wHuman && bHuman) return "both"
    if (wHuman) return "w"
    if (bHuman) return "b"
    return null
  }, [game, isViewingLive])

  // Lobby view when opened without a specific gameId
  if (isLobby || (game === null && !loading)) {
    return (
      <div
        data-slot="chess-app"
        data-chess-view="lobby"
        className="scrollbar-compact bg-background text-foreground flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="bg-primary/10 text-primary inline-flex size-7 items-center justify-center rounded-lg text-sm">
              ♞
            </span>
            <div>
              <h2 className="text-sm font-semibold leading-tight">Chess</h2>
              <p className="text-muted-foreground text-[11px]">Play Stockfish, play your agent, or analyze positions</p>
            </div>
          </div>
        </div>

        {error !== null && (
          <div role="alert" className="border-destructive/40 bg-destructive/10 text-destructive rounded-lg border px-3 py-2 text-xs">
            {error}
          </div>
        )}

        <NewGameForm
          sessionId={sessionId}
          busy={busyAction === "create"}
          error={actionError}
          onCreate={handleCreateGame}
        />

        {games.length > 0 && (
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h3 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">Recent Games</h3>
              <span className="text-muted-foreground font-mono text-[11px] tabular-nums">{games.length}</span>
            </div>
            <ul className="flex flex-col gap-1.5">
              {games.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    data-slot="chess-game-list-item"
                    onClick={() => {
                      if (host.onOpenTarget !== undefined) {
                        host.onOpenTarget({
                          kind: "builtin",
                          app: "chess",
                          ref: item.id,
                          title: item.title,
                        })
                      } else {
                        void fetchGame(item.id, { initialLoad: true })
                      }
                    }}
                    className="bg-card border-border hover:border-ring/60 focus-visible:ring-ring flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left outline-none transition-colors focus-visible:ring-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-foreground">{item.title}</p>
                      <p className="text-muted-foreground text-[11px]">
                        {MODE_LABELS[item.mode]} · {item.ply} {item.ply === 1 ? "ply" : "plies"}
                        {item.opening !== null ? ` · ${item.opening}` : ""}
                      </p>
                    </div>
                    <span className="bg-muted text-muted-foreground shrink-0 rounded-full px-2 py-0.5 font-mono text-[11px] tabular-nums">
                      {item.status === "completed" ? item.result : item.turn === "w" ? "White" : "Black"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    )
  }

  if (loading || game === null || position === null) {
    return (
      <div
        data-slot="chess-app"
        data-chess-view="loading"
        className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center p-6 text-xs"
      >
        Loading chess board…
      </div>
    )
  }

  const topColor: "w" | "b" = orientation === "white" ? "b" : "w"
  const bottomColor: "w" | "b" = orientation === "white" ? "w" : "b"
  const topSeat = topColor === "w" ? game.seats.white : game.seats.black
  const bottomSeat = bottomColor === "w" ? game.seats.white : game.seats.black
  const topAdvantage = topColor === "w" ? Math.max(0, position.materialDiff) : Math.max(0, -position.materialDiff)
  const bottomAdvantage = bottomColor === "w" ? Math.max(0, position.materialDiff) : Math.max(0, -position.materialDiff)

  return (
    <div
      data-slot="chess-app"
      data-chess-view="game"
      data-game-id={game.id}
      data-view-ply={viewPly}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="@container/chess scrollbar-compact bg-background text-foreground flex min-h-0 flex-1 flex-col overflow-y-auto outline-none"
    >
      {/* Top Toolbar */}
      <div className="border-border bg-card/60 flex flex-wrap items-center justify-between gap-1.5 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={`size-2 shrink-0 rounded-full ${
              game.status === "completed"
                ? "bg-muted-foreground"
                : game.engineThinking
                  ? "animate-pulse bg-amber-500"
                  : "bg-emerald-500"
            }`}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-xs font-semibold text-foreground">{game.title}</span>
              <span className="bg-muted text-muted-foreground shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium">
                {MODE_LABELS[game.mode]}
              </span>
            </div>
            <p className="text-muted-foreground truncate text-[11px] tabular-nums">
              {game.status === "completed"
                ? `Finished · ${game.result}${game.termination !== null ? ` (${game.termination.replace(/_/g, " ")})` : ""}`
                : game.engineThinking
                  ? "Stockfish thinking…"
                  : `${game.turn === "w" ? "White" : "Black"} to move${game.inCheck ? " · Check" : ""}`}
              {game.opening !== null ? ` · ${game.opening}` : ""}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Switch game"
            aria-label="Switch game"
            onClick={() => setActivePanel((p) => (p === "games" ? "none" : "games"))}
            className={`focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs outline-none transition-colors focus-visible:ring-2 ${
              activePanel === "games"
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <ListIcon className="size-3.5" />
          </button>
          <button
            type="button"
            title="New game"
            aria-label="New game"
            onClick={() => setActivePanel((p) => (p === "new" ? "none" : "new"))}
            className={`focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs outline-none transition-colors focus-visible:ring-2 ${
              activePanel === "new"
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <PlusIcon className="size-3.5" />
          </button>
          <button
            type="button"
            title="Flip board (F)"
            aria-label="Flip board"
            onClick={() => setOrientation((o) => (o === "white" ? "black" : "white"))}
            className="border-border text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring inline-flex h-7 items-center rounded-md border px-2 text-xs outline-none focus-visible:ring-2"
          >
            <ArrowLeftRightIcon className="size-3.5" />
          </button>
          <button
            type="button"
            title="Toggle evaluation bar"
            aria-label="Toggle evaluation bar"
            aria-pressed={showEvalBar}
            onClick={() => setShowEvalBar((v) => !v)}
            className={`focus-visible:ring-ring inline-flex h-7 items-center rounded-md border px-2 text-xs outline-none transition-colors focus-visible:ring-2 ${
              showEvalBar
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <BarChart3Icon className="size-3.5" />
          </button>
          <button
            type="button"
            title={prefs.muted ? "Unmute chess sounds" : "Mute chess sounds"}
            aria-label={prefs.muted ? "Unmute chess sounds" : "Mute chess sounds"}
            aria-pressed={prefs.muted}
            onClick={() => updatePrefs({ muted: !prefs.muted })}
            className="border-border text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring inline-flex h-7 items-center rounded-md border px-2 text-xs outline-none focus-visible:ring-2"
          >
            {prefs.muted ? <VolumeXIcon className="size-3.5" /> : <Volume2Icon className="size-3.5" />}
          </button>
          <button
            type="button"
            title="Board, piece, and sound themes"
            aria-label="Theme settings"
            onClick={() => setActivePanel((p) => (p === "themes" ? "none" : "themes"))}
            className={`focus-visible:ring-ring inline-flex h-7 items-center rounded-md border px-2 text-xs outline-none transition-colors focus-visible:ring-2 ${
              activePanel === "themes"
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <PaletteIcon className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Expandable Inline Drawer Panels */}
      {activePanel === "new" && (
        <div className="border-border border-b p-3">
          <NewGameForm
            sessionId={sessionId}
            busy={busyAction === "create"}
            error={actionError}
            onCreate={handleCreateGame}
            onCancel={() => setActivePanel("none")}
          />
        </div>
      )}

      {activePanel === "games" && (
        <div data-slot="chess-games-drawer" className="border-border bg-card/50 flex flex-col gap-1.5 border-b p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold">Switch Game</span>
            <button
              type="button"
              onClick={() => setActivePanel("none")}
              aria-label="Close games drawer"
              className="text-muted-foreground hover:text-foreground p-0.5"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
          <div className="scrollbar-compact flex max-h-44 flex-col gap-1 overflow-y-auto">
            {games.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActivePanel("none")
                  if (host.onOpenTarget !== undefined) {
                    host.onOpenTarget({
                      kind: "builtin",
                      app: "chess",
                      ref: item.id,
                      title: item.title,
                    })
                  } else {
                    void fetchGame(item.id, { initialLoad: true })
                  }
                }}
                className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs ${
                  item.id === game.id
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
              >
                <span className="truncate font-medium">{item.title}</span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums">
                  {item.ply}p · {item.result}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {activePanel === "themes" && (
        <div data-slot="chess-themes-drawer" className="border-border bg-card/50 flex flex-col gap-2.5 border-b p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Appearance & Sound</span>
            <button
              type="button"
              onClick={() => setActivePanel("none")}
              aria-label="Close theme settings"
              className="text-muted-foreground hover:text-foreground p-0.5"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
          <div className="grid gap-2 @[480px]/chess:grid-cols-3">
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground text-[11px]">Board theme</span>
              <select
                aria-label="Board theme"
                value={prefs.boardTheme}
                onChange={(e) => updatePrefs({ boardTheme: e.target.value })}
                className="border-input bg-background text-foreground focus-visible:ring-ring h-8 rounded-md border px-2 text-[13px] outline-none focus-visible:ring-2"
              >
                {catalog.boards.map((t) => (
                  <option key={t.slug} value={t.slug}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground text-[11px]">Piece set</span>
              <select
                aria-label="Piece set"
                value={prefs.pieceTheme}
                onChange={(e) => updatePrefs({ pieceTheme: e.target.value })}
                className="border-input bg-background text-foreground focus-visible:ring-ring h-8 rounded-md border px-2 text-[13px] outline-none focus-visible:ring-2"
              >
                {catalog.pieces.length > 0 ? (
                  catalog.pieces.map((t) => (
                    <option key={t.slug} value={t.slug}>
                      {t.name}
                    </option>
                  ))
                ) : (
                  <option value="burnett">Burnett</option>
                )}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground text-[11px]">Sound pack</span>
              <select
                aria-label="Sound pack"
                value={prefs.soundTheme}
                onChange={(e) => updatePrefs({ soundTheme: e.target.value })}
                className="border-input bg-background text-foreground focus-visible:ring-ring h-8 rounded-md border px-2 text-[13px] outline-none focus-visible:ring-2"
              >
                {catalog.sounds.map((t) => (
                  <option key={t.slug} value={t.slug}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={prefs.showCoords}
                onChange={(e) => updatePrefs({ showCoords: e.target.checked })}
                className="accent-primary"
              />
              <span>Show coordinates</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={prefs.muted}
                onChange={(e) => updatePrefs({ muted: e.target.checked })}
                className="accent-primary"
              />
              <span>Mute sounds</span>
            </label>
          </div>
        </div>
      )}

      {/* Autonomous Play Control Bar */}
      {isAutonomous && (
        <div
          data-slot="chess-auto-controls"
          className="border-border bg-muted/40 flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs"
        >
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] tabular-nums">
              Auto plies: {game.autoPliesUsed}/{game.autoBudget}
            </span>
            {game.autoPaused && (
              <span className="bg-amber-500/15 text-amber-700 dark:text-amber-300 rounded-full px-2 py-0.5 text-[10px] font-medium">
                Paused{game.autoPausedReason !== null ? ` (${game.autoPausedReason.replace(/_/g, " ")})` : ""}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {game.autoPaused ? (
              <button
                type="button"
                disabled={busyAction !== null || game.status !== "active"}
                onClick={() => void runGamePost("resume", { resetBudget: game.autoPausedReason === "budget_exhausted" })}
                className="border-border bg-card hover:bg-accent inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium disabled:opacity-50"
              >
                <PlayIcon className="size-3" />
                Resume
              </button>
            ) : (
              <button
                type="button"
                disabled={busyAction !== null || game.status !== "active"}
                onClick={() => void runGamePost("pause")}
                className="border-border bg-card hover:bg-accent inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium disabled:opacity-50"
              >
                <PauseIcon className="size-3" />
                Pause
              </button>
            )}
            <button
              type="button"
              disabled={busyAction !== null || game.status !== "active"}
              onClick={() => void runGamePost("step")}
              className="border-border bg-card hover:bg-accent inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium disabled:opacity-50"
            >
              <SkipForwardIcon className="size-3" />
              Step
            </button>
          </div>
        </div>
      )}

      {/* Main Responsive Stage: Board Column + Side Controls/Moves Column */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 p-3 @[680px]/chess:grid-cols-[minmax(0,1fr)_17.5rem]">
        {/* Board + Eval Bar + Player Strips */}
        <div className="flex min-w-0 flex-col gap-2">
          {/* Top Player Bar */}
          <div className="flex items-center justify-between gap-2 px-0.5 text-xs">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`size-2.5 shrink-0 rounded-full border border-border ${topColor === "w" ? "bg-white" : "bg-neutral-900"}`}
              />
              <span className="truncate font-medium text-foreground">
                {seatLabel(topSeat, topColor === "w" ? "White" : "Black")}
              </span>
            </div>
            <CapturedStrip
              pieces={topColor === "w" ? position.capturedByWhite : position.capturedByBlack}
              color={topColor === "w" ? "b" : "w"}
              advantage={topAdvantage}
            />
          </div>

          {/* Eval Bar + Board */}
          <div className="mx-auto flex w-full max-w-[540px] items-stretch gap-2">
            {showEvalBar && (
              <div
                data-slot="chess-eval-bar"
                aria-label={`Position evaluation ${evalBar.label}`}
                className="border-border relative flex w-7 shrink-0 flex-col overflow-hidden rounded-[6px] border bg-neutral-900"
              >
                <div
                  className="w-full bg-neutral-100 transition-all duration-300"
                  style={{
                    height: `${orientation === "white" ? 100 - evalBar.whitePercent : evalBar.whitePercent}%`,
                    backgroundColor: orientation === "white" ? "#262522" : "#f5f4f0",
                  }}
                />
                <div
                  className="flex-1"
                  style={{
                    backgroundColor: orientation === "white" ? "#f5f4f0" : "#262522",
                  }}
                />
                <span
                  className="pointer-events-none absolute inset-x-0 px-0.5 text-center font-mono text-[9px] font-bold leading-none tabular-nums"
                  style={
                    evalBar.whitePercent >= 50
                      ? orientation === "white"
                        ? { bottom: 4, color: "#1c1917" }
                        : { top: 4, color: "#1c1917" }
                      : orientation === "white"
                        ? { top: 4, color: "#f5f5f4" }
                        : { bottom: 4, color: "#f5f5f4" }
                  }
                >
                  {evalBar.label}
                </span>
              </div>
            )}

            <div className="min-w-0 flex-1">
              <ChessBoard
                key={game.id}
                position={position}
                orientation={orientation}
                interactive={interactiveColor !== null && busyAction === null}
                interactiveColor={interactiveColor}
                boardTheme={boardTheme}
                boardImageUrl={boardImageUrl}
                pieceUrls={pieceUrls}
                showCoords={prefs.showCoords}
                arrows={boardArrows}
                highlights={boardHighlights}
                badge={boardBadge}
                onMove={(uci) => void handlePlayMove(uci)}
              />
            </div>
          </div>

          {/* Bottom Player Bar */}
          <div className="flex items-center justify-between gap-2 px-0.5 text-xs">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`size-2.5 shrink-0 rounded-full border border-border ${bottomColor === "w" ? "bg-white" : "bg-neutral-900"}`}
              />
              <span className="truncate font-medium text-foreground">
                {seatLabel(bottomSeat, bottomColor === "w" ? "White" : "Black")}
              </span>
            </div>
            <CapturedStrip
              pieces={bottomColor === "w" ? position.capturedByWhite : position.capturedByBlack}
              color={bottomColor === "w" ? "b" : "w"}
              advantage={bottomAdvantage}
            />
          </div>

          {/* Back to Live Banner when scrubbing historical plies */}
          {!isViewingLive && (
            <div
              data-slot="chess-history-banner"
              className="border-primary/40 bg-primary/10 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
            >
              <span className="font-mono text-[11px] tabular-nums">
                Inspecting ply {viewPly} of {game.ply}
              </span>
              <button
                type="button"
                onClick={() => jumpToPly(game.ply)}
                className="bg-primary text-primary-foreground rounded-md px-2 py-0.5 text-[11px] font-medium hover:opacity-90"
              >
                Back to live
              </button>
            </div>
          )}

          {/* Action Bar */}
          <div className="flex flex-wrap items-center gap-1.5">
            {game.status === "active" && (
              <>
                <button
                  type="button"
                  data-slot="chess-hint-btn"
                  disabled={hintLoading}
                  onClick={() => void handleHint()}
                  className="border-border bg-card hover:bg-accent focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium outline-none disabled:opacity-50 focus-visible:ring-2"
                >
                  <LightbulbIcon className="size-3.5" />
                  {hintLoading ? "Thinking…" : "Hint"}
                </button>
                <button
                  type="button"
                  data-slot="chess-takeback-btn"
                  disabled={busyAction !== null || game.ply === 0}
                  onClick={() => void runGamePost("takeback")}
                  className="border-border bg-card hover:bg-accent focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium outline-none disabled:opacity-50 focus-visible:ring-2"
                >
                  <Undo2Icon className="size-3.5" />
                  Takeback
                </button>
              </>
            )}

            <button
              type="button"
              data-slot="chess-analyze-btn"
              disabled={analysisLoading}
              onClick={() => void handleAnalyze()}
              className="border-border bg-card hover:bg-accent focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium outline-none disabled:opacity-50 focus-visible:ring-2"
            >
              <ActivityIcon className="size-3.5" />
              {analysisLoading ? "Analyzing…" : "Analyze"}
            </button>

            <button
              type="button"
              data-slot="chess-ask-coach-btn"
              onClick={() => setActivePanel((p) => (p === "coach" ? "none" : "coach"))}
              className={`focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium outline-none focus-visible:ring-2 ${
                activePanel === "coach"
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border bg-card hover:bg-accent"
              }`}
            >
              <MessageSquareIcon className="size-3.5" />
              Ask Coach
            </button>

            <button
              type="button"
              data-slot="chess-import-export-btn"
              onClick={() => setActivePanel((p) => (p === "import" ? "none" : "import"))}
              className={`focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium outline-none focus-visible:ring-2 ${
                activePanel === "import"
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border bg-card hover:bg-accent"
              }`}
            >
              <DownloadIcon className="size-3.5" />
              FEN / PGN
            </button>

            {game.status === "active" ? (
              confirmAction === null ? (
                <>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmAction("draw")}
                    className="border-border bg-card hover:bg-accent focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium outline-none disabled:opacity-50 focus-visible:ring-2"
                  >
                    <HandshakeIcon className="size-3.5" />
                    Draw
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmAction("resign")}
                    className="border-destructive/40 text-destructive hover:bg-destructive/10 focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium outline-none disabled:opacity-50 focus-visible:ring-2"
                  >
                    <FlagIcon className="size-3.5" />
                    Resign
                  </button>
                </>
              ) : (
                <div className="border-destructive/40 bg-destructive/10 flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs">
                  <span className="text-destructive font-medium">
                    Confirm {confirmAction}?
                  </span>
                  <button
                    type="button"
                    onClick={() => void runGamePost(confirmAction)}
                    className="bg-destructive text-white rounded px-1.5 py-0.5 text-[11px] font-medium"
                  >
                    Yes
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmAction(null)}
                    className="text-muted-foreground hover:text-foreground px-1 text-[11px]"
                  >
                    Cancel
                  </button>
                </div>
              )
            ) : (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleCreateGame({ seats: game.seats })}
                className="bg-primary text-primary-foreground focus-visible:ring-ring inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium outline-none hover:opacity-90 disabled:opacity-50 focus-visible:ring-2"
              >
                <RotateCcwIcon className="size-3.5" />
                Rematch
              </button>
            )}
          </div>

          {/* Inline Feedback Banners */}
          {hintResult !== null && (
            <div
              data-slot="chess-hint-banner"
              className="border-emerald-500/40 bg-emerald-500/10 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
            >
              <span>
                <strong className="font-semibold">Hint:</strong>{" "}
                <span className="font-mono">{hintResult.bestMoveSan ?? hintResult.bestMoveUci ?? "none"}</span>
                {hintResult.lines[0] !== undefined && (
                  <span className="text-muted-foreground ms-1.5 font-mono text-[11px] tabular-nums">
                    ({formatEvalScore(hintResult.lines[0].score)}, depth {hintResult.depth})
                  </span>
                )}
              </span>
              <button
                type="button"
                aria-label="Dismiss hint"
                onClick={() => setHintResult(null)}
                className="text-muted-foreground hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          )}

          {hintError !== null && (
            <div
              role="status"
              data-slot="chess-hint-error"
              className="border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
            >
              <span>{hintError}</span>
              <button
                type="button"
                aria-label="Dismiss notice"
                onClick={() => setHintError(null)}
                className="opacity-70 hover:opacity-100"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          )}

          {coachStatus !== null && (
            <div
              role="status"
              data-slot="chess-coach-status"
              className="border-primary/40 bg-primary/10 text-foreground flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
            >
              <span className="inline-flex items-center gap-1.5">
                <SparklesIcon className="text-primary size-3.5" />
                {coachStatus}
              </span>
              <button type="button" onClick={() => setCoachStatus(null)} aria-label="Dismiss">
                <XIcon className="size-3.5" />
              </button>
            </div>
          )}

          {actionError !== null && (
            <div
              role="alert"
              data-slot="chess-action-error"
              className="border-destructive/40 bg-destructive/10 text-destructive flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
            >
              <span>{actionError}</span>
              <button type="button" onClick={() => setActionError(null)} aria-label="Dismiss error">
                <XIcon className="size-3.5" />
              </button>
            </div>
          )}

          {/* Ask Coach Drawer */}
          {activePanel === "coach" && (
            <div data-slot="chess-coach-drawer" className="bg-card border-border flex flex-col gap-2 rounded-lg border p-2.5 text-xs">
              <label className="text-muted-foreground text-[11px] font-medium">
                Ask Chess Mentor about ply {viewPly}
              </label>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  placeholder="Optional question (e.g. What is the best plan here?)"
                  value={coachNote}
                  onChange={(e) => setCoachNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleAskCoach()
                  }}
                  className="border-input bg-background text-foreground placeholder:text-muted-foreground focus-visible:ring-ring h-8 min-w-0 flex-1 rounded-md border px-2.5 text-[13px] outline-none focus-visible:ring-2"
                />
                <button
                  type="button"
                  disabled={busyAction === "ask-coach"}
                  data-slot="chess-ask-coach-submit"
                  onClick={() => void handleAskCoach()}
                  className="bg-primary text-primary-foreground shrink-0 rounded-md px-3 text-xs font-medium hover:opacity-90 disabled:opacity-50"
                >
                  {busyAction === "ask-coach" ? "Sending…" : "Send"}
                </button>
              </div>
            </div>
          )}

          {/* Import / Export FEN & PGN Drawer */}
          {activePanel === "import" && (
            <div data-slot="chess-import-drawer" className="bg-card border-border flex flex-col gap-2 rounded-lg border p-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopy("fen", position.fen)}
                  className="border-border hover:bg-accent inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs"
                >
                  {copiedKey === "fen" ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                  {copiedKey === "fen" ? "Copied FEN" : "Copy FEN"}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy("pgn", game.pgn)}
                  className="border-border hover:bg-accent inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs"
                >
                  {copiedKey === "pgn" ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                  {copiedKey === "pgn" ? "Copied PGN" : "Copy PGN"}
                </button>
              </div>
              <textarea
                rows={2}
                placeholder="Paste FEN or PGN to load into this game…"
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                className="border-input bg-background text-foreground placeholder:text-muted-foreground focus-visible:ring-ring rounded-md border p-2 font-mono text-[13px] outline-none focus-visible:ring-2"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  disabled={busyAction !== null || importText.trim() === ""}
                  onClick={() => {
                    void runGamePost("import-fen", { fen: importText.trim() }).then((ok) => {
                      if (ok) {
                        setImportText("")
                        setActivePanel("none")
                      }
                    })
                  }}
                  className="border-border hover:bg-accent h-7 rounded-md border px-2.5 text-xs font-medium disabled:opacity-50"
                >
                  Import FEN
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null || importText.trim() === ""}
                  onClick={() => {
                    void runGamePost("import-pgn", { pgn: importText.trim() }).then((ok) => {
                      if (ok) {
                        setImportText("")
                        setActivePanel("none")
                      }
                    })
                  }}
                  className="bg-primary text-primary-foreground h-7 rounded-md px-2.5 text-xs font-medium hover:opacity-90 disabled:opacity-50"
                >
                  Import PGN
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Right / Bottom Column: MultiPV Analysis Drawer + Move List + Annotations */}
        <div className="flex min-w-0 flex-col gap-2.5">
          {/* MultiPV Analysis Drawer */}
          {showAnalysisDrawer && (
            <section
              data-slot="chess-analysis-drawer"
              className="bg-card border-border flex flex-col gap-2 rounded-xl border p-2.5 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <ActivityIcon className="size-3.5" />
                  Engine Lines
                </h3>
                <button
                  type="button"
                  onClick={() => setShowAnalysisDrawer(false)}
                  aria-label="Hide analysis drawer"
                  className="text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
              {analysisLoading ? (
                <p className="text-muted-foreground text-[11px]">Running Stockfish analysis…</p>
              ) : analysisError !== null ? (
                <p className="text-amber-700 dark:text-amber-300 text-[11px]">{analysisError}</p>
              ) : position !== null && analysis !== null && analysis.fen === position.fen && analysis.lines.length > 0 ? (
                <ul className="flex flex-col gap-1">
                  {analysis.lines.map((line) => {
                    const firstUci = line.pvUci[0]
                    return (
                      <li key={line.multipv}>
                        <button
                          type="button"
                          onClick={() => {
                            if (firstUci !== undefined && firstUci.length >= 4) {
                              setSelectedPvArrow({
                                from: firstUci.slice(0, 2),
                                to: firstUci.slice(2, 4),
                                color: "blue",
                              })
                            }
                          }}
                          className="hover:bg-accent flex w-full items-baseline gap-2 rounded-md px-1.5 py-1 text-left transition-colors"
                        >
                          <span className="bg-muted text-foreground shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums">
                            {formatEvalScore(line.score)}
                          </span>
                          <span className="text-muted-foreground truncate font-mono text-[11px]">
                            {line.pvSan.slice(0, 8).join(" ")}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <p className="text-muted-foreground text-[11px]">
                  Click <strong>Analyze</strong> to run MultiPV Stockfish analysis on ply {viewPly}.
                </p>
              )}
            </section>
          )}

          {/* Move List + Ply Scrubbing */}
          <section
            data-slot="chess-move-list"
            className="bg-card border-border flex min-h-[10rem] flex-1 flex-col overflow-hidden rounded-xl border"
          >
            <div className="border-border flex items-center justify-between gap-2 border-b px-2.5 py-1.5">
              <span className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
                Moves
              </span>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  aria-label="First ply"
                  disabled={viewPly === 0}
                  onClick={() => jumpToPly(0)}
                  className="hover:bg-accent text-muted-foreground hover:text-foreground inline-flex size-6 items-center justify-center rounded disabled:opacity-35"
                >
                  <ChevronFirstIcon className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Previous ply"
                  disabled={viewPly === 0}
                  onClick={() => jumpToPly(viewPly - 1)}
                  className="hover:bg-accent text-muted-foreground hover:text-foreground inline-flex size-6 items-center justify-center rounded disabled:opacity-35"
                >
                  <ChevronLeftIcon className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Next ply"
                  disabled={viewPly >= game.ply}
                  onClick={() => jumpToPly(viewPly + 1)}
                  className="hover:bg-accent text-muted-foreground hover:text-foreground inline-flex size-6 items-center justify-center rounded disabled:opacity-35"
                >
                  <ChevronRightIcon className="size-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Latest ply"
                  disabled={viewPly >= game.ply}
                  onClick={() => jumpToPly(game.ply)}
                  className="hover:bg-accent text-muted-foreground hover:text-foreground inline-flex size-6 items-center justify-center rounded disabled:opacity-35"
                >
                  <ChevronLastIcon className="size-3.5" />
                </button>
              </div>
            </div>

            <div className="scrollbar-compact max-h-64 flex-1 overflow-y-auto p-1.5">
              {movePairs.length === 0 ? (
                <p className="text-muted-foreground py-6 text-center text-xs">
                  No moves yet. Make a move on the board to begin.
                </p>
              ) : (
                <div className="flex flex-col gap-0.5 font-mono text-xs">
                  {movePairs.map((pair) => (
                    <div
                      key={pair.moveNumber}
                      className="grid grid-cols-[2rem_minmax(0,1fr)_minmax(0,1fr)] items-center gap-1"
                    >
                      <span className="text-muted-foreground pe-1 text-right text-[11px] tabular-nums">
                        {pair.moveNumber}.
                      </span>
                      {pair.white !== null ? (
                        <button
                          type="button"
                          data-slot="chess-move-cell"
                          data-ply={pair.white.ply}
                          onClick={() => jumpToPly(pair.white!.ply)}
                          className={`flex items-center justify-between gap-1 rounded px-1.5 py-0.5 text-left transition-colors ${
                            viewPly === pair.white.ply
                              ? "bg-primary text-primary-foreground font-semibold"
                              : "hover:bg-accent text-foreground"
                          }`}
                        >
                          <span className="truncate">{pair.white.san}</span>
                          {pair.white.classification !== null && (
                            <span className="text-[10px] opacity-80">
                              {glyphForClassification(pair.white.classification) ?? ""}
                            </span>
                          )}
                        </button>
                      ) : (
                        <span className="text-muted-foreground px-1.5">…</span>
                      )}
                      {pair.black !== null ? (
                        <button
                          type="button"
                          data-slot="chess-move-cell"
                          data-ply={pair.black.ply}
                          onClick={() => jumpToPly(pair.black!.ply)}
                          className={`flex items-center justify-between gap-1 rounded px-1.5 py-0.5 text-left transition-colors ${
                            viewPly === pair.black.ply
                              ? "bg-primary text-primary-foreground font-semibold"
                              : "hover:bg-accent text-foreground"
                          }`}
                        >
                          <span className="truncate">{pair.black.san}</span>
                          {pair.black.classification !== null && (
                            <span className="text-[10px] opacity-80">
                              {glyphForClassification(pair.black.classification) ?? ""}
                            </span>
                          )}
                        </button>
                      ) : (
                        <span />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Coaching Annotations for Viewed Ply */}
          {currentAnnotations.length > 0 && (
            <section
              data-slot="chess-annotations"
              className="bg-card border-border flex flex-col gap-1.5 rounded-xl border p-2.5 text-xs"
            >
              <h3 className="text-muted-foreground flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide">
                <BookOpenIcon className="size-3.5" />
                Notes (ply {viewPly})
              </h3>
              {currentAnnotations.map((ann) => (
                <div key={ann.id} className="border-border/70 border-t pt-1.5 first:border-t-0 first:pt-0">
                  <div className="mb-0.5 flex items-center gap-1.5 text-[11px]">
                    <span className="font-medium capitalize text-foreground">{ann.authorKind}</span>
                    {ann.glyph !== null && (
                      <span className="bg-muted rounded px-1 font-mono font-semibold">{ann.glyph}</span>
                    )}
                  </div>
                  <p className="text-muted-foreground whitespace-pre-wrap leading-snug">{ann.comment}</p>
                </div>
              ))}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
