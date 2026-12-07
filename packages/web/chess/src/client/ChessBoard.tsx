import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  ChessArrow,
  ChessBoardTheme,
  ChessColor,
  ChessGlyph,
  ChessHighlight,
  ChessOverlayColor,
  ChessPieceCode,
  ChessSide,
} from "../shared/types.ts"
import {
  FILES,
  PIECE_UNICODE,
  RANKS,
  getLegalTargetsFrom,
  type PlyPositionState,
} from "./board-logic.ts"

export type ChessBoardProps = {
  readonly position: PlyPositionState
  readonly orientation: ChessSide
  readonly interactive: boolean
  readonly interactiveColor: ChessColor | "both" | null
  readonly boardTheme: ChessBoardTheme
  readonly boardImageUrl: string | null
  readonly pieceUrls: Readonly<Partial<Record<ChessPieceCode, string>>>
  readonly showCoords: boolean
  readonly arrows?: ReadonlyArray<ChessArrow>
  readonly highlights?: ReadonlyArray<ChessHighlight>
  readonly badge?: { readonly square: string; readonly glyph: ChessGlyph } | null
  readonly onMove: (uci: string) => void
}

const ARROW_STROKE: Readonly<Record<ChessOverlayColor, string>> = {
  green: "rgba(38, 166, 91, 0.82)",
  amber: "rgba(235, 168, 36, 0.86)",
  blue: "rgba(49, 130, 206, 0.84)",
  red: "rgba(220, 56, 56, 0.84)",
}

const HIGHLIGHT_FILL: Readonly<Record<ChessOverlayColor, string>> = {
  green: "rgba(46, 184, 92, 0.42)",
  amber: "rgba(245, 178, 36, 0.45)",
  blue: "rgba(59, 130, 246, 0.42)",
  red: "rgba(229, 62, 62, 0.45)",
}

const BADGE_BG: Readonly<Record<ChessGlyph, string>> = {
  "!!": "#1baca6",
  "!": "#5c8bb0",
  "!?": "#81b64c",
  "?!": "#f0c15c",
  "?": "#e6912c",
  "??": "#ca3431",
}

const PROMOTION_PIECES = [
  { code: "q", label: "Queen" },
  { code: "r", label: "Rook" },
  { code: "b", label: "Bishop" },
  { code: "n", label: "Knight" },
] as const

const squareToGridIndex = (square: string, orientation: ChessSide): { readonly col: number; readonly row: number } | null => {
  if (square.length !== 2) return null
  const fileIdx = FILES.indexOf(square[0] as (typeof FILES)[number])
  const rankIdx = RANKS.indexOf(square[1] as (typeof RANKS)[number])
  if (fileIdx < 0 || rankIdx < 0) return null
  return orientation === "white"
    ? { col: fileIdx, row: rankIdx }
    : { col: 7 - fileIdx, row: 7 - rankIdx }
}

const gridIndexToSquare = (col: number, row: number, orientation: ChessSide): string | null => {
  if (col < 0 || col > 7 || row < 0 || row > 7) return null
  const fileIdx = orientation === "white" ? col : 7 - col
  const rankIdx = orientation === "white" ? row : 7 - row
  return `${FILES[fileIdx]}${RANKS[rankIdx]}`
}

const overlayColorForModifiers = (event: { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }): ChessOverlayColor => {
  if (event.shiftKey) return "red"
  if (event.altKey) return "blue"
  if (event.ctrlKey || event.metaKey) return "amber"
  return "green"
}

const PieceSprite = ({
  code,
  pieceUrls,
  className,
}: {
  readonly code: ChessPieceCode
  readonly pieceUrls: Readonly<Partial<Record<ChessPieceCode, string>>>
  readonly className?: string
}) => {
  const url = pieceUrls[code]
  if (url !== undefined) {
    return (
      <img
        src={url}
        alt=""
        draggable={false}
        className={className ?? "pointer-events-none size-[88%] select-none object-contain drop-shadow-[0_1px_1px_rgba(0,0,0,0.22)]"}
      />
    )
  }
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none select-none text-[clamp(1.3rem,5cqi,2.8rem)] leading-none"
      style={{ color: code[0] === "w" ? "#ffffff" : "#1a1a1a", textShadow: code[0] === "w" ? "0 1px 2px rgba(0,0,0,0.85)" : "0 1px 1px rgba(255,255,255,0.45)" }}
    >
      {PIECE_UNICODE[code]}
    </span>
  )
}

export const ChessBoard = ({
  position,
  orientation,
  interactive,
  interactiveColor,
  boardTheme,
  boardImageUrl,
  pieceUrls,
  showCoords,
  arrows = [],
  highlights = [],
  badge = null,
  onMove,
}: ChessBoardProps) => {
  const boardRef = useRef<HTMLDivElement | null>(null)
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null)
  const [pendingPromotion, setPendingPromotion] = useState<{
    readonly from: string
    readonly to: string
    readonly color: ChessColor
  } | null>(null)
  const [userArrows, setUserArrows] = useState<ReadonlyArray<ChessArrow>>([])
  const [userHighlights, setUserHighlights] = useState<ReadonlyArray<ChessHighlight>>([])
  const [dragState, setDragState] = useState<{
    readonly from: string
    readonly code: ChessPieceCode
    readonly x: number
    readonly y: number
    readonly moved: boolean
  } | null>(null)
  const rightDragStartRef = useRef<string | null>(null)

  useEffect(() => {
    setSelectedSquare(null)
    setPendingPromotion(null)
    setDragState(null)
    setUserArrows([])
    setUserHighlights([])
    rightDragStartRef.current = null
  }, [position.fen])

  useEffect(() => {
    if (!interactive) {
      setSelectedSquare(null)
      setPendingPromotion(null)
      setDragState(null)
    }
  }, [interactive])

  const canMoveColor = useCallback(
    (color: ChessColor): boolean => {
      if (!interactive || interactiveColor === null) return false
      if (color !== position.turn) return false
      return interactiveColor === "both" || interactiveColor === color
    },
    [interactive, interactiveColor, position.turn],
  )

  const legal = useMemo(() => {
    if (selectedSquare === null) {
      return { targets: new Set<string>(), captures: new Set<string>(), promotions: new Set<string>() }
    }
    const piece = position.pieces.get(selectedSquare)
    if (piece === undefined || !canMoveColor(piece.color)) {
      return { targets: new Set<string>(), captures: new Set<string>(), promotions: new Set<string>() }
    }
    return getLegalTargetsFrom(position.chess, selectedSquare)
  }, [canMoveColor, position.chess, position.pieces, selectedSquare])

  const squareFromClientPoint = useCallback(
    (clientX: number, clientY: number): string | null => {
      const el = boardRef.current
      if (el === null) return null
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return null
      const col = Math.floor(((clientX - rect.left) / rect.width) * 8)
      const row = Math.floor(((clientY - rect.top) / rect.height) * 8)
      return gridIndexToSquare(col, row, orientation)
    },
    [orientation],
  )

  const attemptMove = useCallback(
    (from: string, to: string): boolean => {
      const piece = position.pieces.get(from)
      if (piece === undefined || !canMoveColor(piece.color)) return false
      const targets = getLegalTargetsFrom(position.chess, from)
      if (!targets.targets.has(to)) return false
      if (targets.promotions.has(to)) {
        setPendingPromotion({ from, to, color: piece.color })
        setSelectedSquare(null)
        return true
      }
      setSelectedSquare(null)
      setUserArrows([])
      setUserHighlights([])
      onMove(`${from}${to}`)
      return true
    },
    [canMoveColor, onMove, position.chess, position.pieces],
  )

  const handleSquarePointerDown = (square: string, event: React.PointerEvent<HTMLDivElement>) => {
    if (pendingPromotion !== null) return

    // Right-click starts an arrow or square highlight
    if (event.button === 2) {
      event.preventDefault()
      rightDragStartRef.current = square
      return
    }
    if (event.button !== 0) return

    // Clear user-drawn arrows/highlights on left interaction
    if (userArrows.length > 0 || userHighlights.length > 0) {
      setUserArrows([])
      setUserHighlights([])
    }

    // If a source square is selected and this is a legal destination, complete click-to-move immediately
    if (selectedSquare !== null && selectedSquare !== square && legal.targets.has(square)) {
      attemptMove(selectedSquare, square)
      return
    }

    const piece = position.pieces.get(square)
    if (piece !== undefined && canMoveColor(piece.color)) {
      setSelectedSquare(square)
      const rect = boardRef.current?.getBoundingClientRect()
      if (rect !== undefined) {
        event.currentTarget.setPointerCapture?.(event.pointerId)
        setDragState({
          from: square,
          code: piece.code,
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
          moved: false,
        })
      }
      return
    }

    setSelectedSquare(null)
  }

  const handleBoardPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragState === null) return
    const rect = boardRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    const x = event.clientX - rect.left
    const y = event.clientY - rect.top
    const moved = dragState.moved || Math.hypot(x - dragState.x, y - dragState.y) > 4
    setDragState({ ...dragState, x, y, moved })
  }

  const handleBoardPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button === 2 && rightDragStartRef.current !== null) {
      const start = rightDragStartRef.current
      rightDragStartRef.current = null
      const end = squareFromClientPoint(event.clientX, event.clientY)
      if (end === null) return
      const color = overlayColorForModifiers(event)
      if (start === end) {
        setUserHighlights((prev) => {
          const exists = prev.some((h) => h.square === start && h.color === color)
          return exists ? prev.filter((h) => !(h.square === start && h.color === color)) : [...prev, { square: start, color }]
        })
      } else {
        setUserArrows((prev) => {
          const exists = prev.some((a) => a.from === start && a.to === end && a.color === color)
          return exists
            ? prev.filter((a) => !(a.from === start && a.to === end && a.color === color))
            : [...prev, { from: start, to: end, color }]
        })
      }
      return
    }

    if (dragState !== null) {
      const currentDrag = dragState
      setDragState(null)
      if (currentDrag.moved) {
        const dropSquare = squareFromClientPoint(event.clientX, event.clientY)
        if (dropSquare !== null && dropSquare !== currentDrag.from) {
          attemptMove(currentDrag.from, dropSquare)
        }
      }
    }
  }

  const mergedHighlights = useMemo(() => {
    const map = new Map<string, ChessOverlayColor>()
    for (const h of highlights) map.set(h.square, h.color ?? "amber")
    for (const h of userHighlights) map.set(h.square, h.color ?? "green")
    return map
  }, [highlights, userHighlights])

  const mergedArrows = useMemo(() => [...arrows, ...userArrows], [arrows, userArrows])

  const squares = useMemo(() => {
    const out: Array<{ readonly square: string; readonly col: number; readonly row: number; readonly isLight: boolean }> = []
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const sq = gridIndexToSquare(col, row, orientation)!
        const fileIdx = FILES.indexOf(sq[0] as (typeof FILES)[number])
        const rankIdx = RANKS.indexOf(sq[1] as (typeof RANKS)[number])
        const isLight = (fileIdx + rankIdx) % 2 === 0
        out.push({ square: sq, col, row, isLight })
      }
    }
    return out
  }, [orientation])

  const promotionCol =
    pendingPromotion !== null ? (squareToGridIndex(pendingPromotion.to, orientation)?.col ?? 0) : 0

  return (
    <div
      ref={boardRef}
      data-slot="chess-board"
      data-orientation={orientation}
      onContextMenu={(event) => event.preventDefault()}
      onPointerMove={handleBoardPointerMove}
      onPointerUp={handleBoardPointerUp}
      onPointerCancel={() => setDragState(null)}
      className="border-border relative aspect-square w-full select-none overflow-hidden rounded-[8px] border shadow-xs touch-none"
      style={
        boardImageUrl !== null
          ? {
              backgroundImage: `url(${boardImageUrl})`,
              backgroundSize: "100% 100%",
            }
          : undefined
      }
    >
      <div className="grid size-full grid-cols-8 grid-rows-8">
        {squares.map(({ square, col, row, isLight }) => {
          const piece = position.pieces.get(square)
          const isSelected = selectedSquare === square
          const isLastMove =
            position.lastMove !== null && (position.lastMove.from === square || position.lastMove.to === square)
          const isCheck = position.checkSquare === square
          const isLegalTarget = legal.targets.has(square)
          const isCaptureTarget = legal.captures.has(square)
          const overlayColor = mergedHighlights.get(square)
          const isBeingDragged = dragState !== null && dragState.moved && dragState.from === square
          const squareBg =
            boardImageUrl !== null
              ? "transparent"
              : isLight
                ? (boardTheme.light ?? "#ebecd0")
                : (boardTheme.dark ?? "#739552")
          const coordColor = isLight
            ? (boardTheme.coordLight ?? boardTheme.dark ?? "#739552")
            : (boardTheme.coordDark ?? boardTheme.light ?? "#ebecd0")

          return (
            <div
              key={square}
              role="button"
              tabIndex={interactive && (piece !== undefined || isLegalTarget) ? 0 : -1}
              data-slot="chess-square"
              data-square={square}
              data-piece={piece?.code ?? ""}
              aria-label={piece !== undefined ? `${square} ${piece.code}` : square}
              onPointerDown={(event) => handleSquarePointerDown(square, event)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault()
                  if (selectedSquare !== null && selectedSquare !== square && legal.targets.has(square)) {
                    attemptMove(selectedSquare, square)
                  } else if (piece !== undefined && canMoveColor(piece.color)) {
                    setSelectedSquare(square === selectedSquare ? null : square)
                  } else {
                    setSelectedSquare(null)
                  }
                }
              }}
              className="focus-visible:ring-ring relative flex items-center justify-center outline-none focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-inset"
              style={{ backgroundColor: squareBg }}
            >
              {isLastMove && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0"
                  style={{ backgroundColor: "rgba(246, 246, 105, 0.44)" }}
                />
              )}
              {isSelected && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0"
                  style={{ backgroundColor: "rgba(20, 148, 122, 0.44)" }}
                />
              )}
              {overlayColor !== undefined && (
                <span
                  aria-hidden="true"
                  data-slot="chess-highlight"
                  data-highlight-color={overlayColor}
                  className="pointer-events-none absolute inset-0"
                  style={{ backgroundColor: HIGHLIGHT_FILL[overlayColor] }}
                />
              )}
              {isCheck && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0"
                  style={{
                    background: "radial-gradient(circle, rgba(235, 36, 36, 0.85) 0%, rgba(210, 20, 20, 0.52) 56%, rgba(180, 0, 0, 0) 80%)",
                  }}
                />
              )}

              {piece !== undefined && !isBeingDragged && (
                <PieceSprite code={piece.code} pieceUrls={pieceUrls} />
              )}

              {isLegalTarget && !isCaptureTarget && (
                <span
                  aria-hidden="true"
                  data-slot="chess-legal-dot"
                  className="pointer-events-none absolute z-10 size-[28%] rounded-full"
                  style={{ backgroundColor: "rgba(20, 20, 20, 0.24)" }}
                />
              )}
              {isLegalTarget && isCaptureTarget && (
                <span
                  aria-hidden="true"
                  data-slot="chess-capture-ring"
                  className="pointer-events-none absolute inset-[5%] z-10 rounded-full border-[5px]"
                  style={{ borderColor: "rgba(20, 20, 20, 0.26)" }}
                />
              )}

              {showCoords && col === 0 && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-[2px] left-[3px] text-[10px] font-bold leading-none"
                  style={{ color: coordColor }}
                >
                  {square[1]}
                </span>
              )}
              {showCoords && row === 7 && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute right-[3px] bottom-[2px] text-[10px] font-bold leading-none"
                  style={{ color: coordColor }}
                >
                  {square[0]}
                </span>
              )}

              {badge !== null && badge.square === square && (
                <span
                  data-slot="chess-move-badge"
                  className="pointer-events-none absolute -top-1 -right-1 z-20 inline-flex size-5 items-center justify-center rounded-full text-[10px] font-bold text-white shadow-sm ring-1 ring-black/20"
                  style={{ backgroundColor: BADGE_BG[badge.glyph] }}
                >
                  {badge.glyph}
                </span>
              )}
            </div>
          )
        })}
      </div>

      {/* SVG Arrow Layer */}
      {mergedArrows.length > 0 && (
        <svg
          data-slot="chess-arrows-layer"
          viewBox="0 0 800 800"
          className="pointer-events-none absolute inset-0 z-15 size-full"
        >
          {mergedArrows.map((arrow, idx) => {
            const start = squareToGridIndex(arrow.from, orientation)
            const end = squareToGridIndex(arrow.to, orientation)
            if (start === null || end === null || (start.col === end.col && start.row === end.row)) return null
            const x1 = start.col * 100 + 50
            const y1 = start.row * 100 + 50
            const x2 = end.col * 100 + 50
            const y2 = end.row * 100 + 50
            const dx = x2 - x1
            const dy = y2 - y1
            const len = Math.hypot(dx, dy)
            if (len < 1) return null
            const ux = dx / len
            const uy = dy / len
            const headLen = 30
            const headHalf = 22
            const sx = x1 + ux * 16
            const sy = y1 + uy * 16
            const bx = x2 - ux * headLen
            const by = y2 - uy * headLen
            const px = -uy
            const py = ux
            const color = ARROW_STROKE[arrow.color ?? "green"]
            return (
              <g key={`${arrow.from}-${arrow.to}-${arrow.color ?? "green"}-${idx}`} data-slot="chess-arrow">
                <line
                  x1={sx}
                  y1={sy}
                  x2={bx}
                  y2={by}
                  stroke={color}
                  strokeWidth={15}
                  strokeLinecap="round"
                />
                <polygon
                  points={`${x2},${y2} ${bx + px * headHalf},${by + py * headHalf} ${bx - px * headHalf},${by - py * headHalf}`}
                  fill={color}
                />
              </g>
            )
          })}
        </svg>
      )}

      {/* Dragging Ghost Piece */}
      {dragState !== null && dragState.moved && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute z-30 flex size-[12.5%] -translate-x-1/2 -translate-y-1/2 items-center justify-center"
          style={{ left: `${dragState.x}px`, top: `${dragState.y}px` }}
        >
          <PieceSprite code={dragState.code} pieceUrls={pieceUrls} className="size-full object-contain drop-shadow-md" />
        </div>
      )}

      {/* Promotion Chooser Overlay */}
      {pendingPromotion !== null && (
        <div
          data-slot="chess-promotion-dialog"
          className="absolute inset-0 z-40 flex items-start bg-black/35"
          onClick={() => setPendingPromotion(null)}
        >
          <div
            className="bg-card border-border absolute flex w-[12.5%] flex-col overflow-hidden rounded-md border shadow-lg"
            style={{ left: `${promotionCol * 12.5}%`, top: pendingPromotion.color === "w" ? (orientation === "white" ? "0%" : "50%") : orientation === "white" ? "50%" : "0%" }}
            onClick={(event) => event.stopPropagation()}
          >
            {PROMOTION_PIECES.map((choice) => {
              const code = `${pendingPromotion.color}${choice.code}` as ChessPieceCode
              return (
                <button
                  key={choice.code}
                  type="button"
                  aria-label={`Promote to ${choice.label}`}
                  onClick={() => {
                    const uci = `${pendingPromotion.from}${pendingPromotion.to}${choice.code}`
                    setPendingPromotion(null)
                    onMove(uci)
                  }}
                  className="hover:bg-accent focus-visible:ring-ring flex aspect-square w-full items-center justify-center transition-colors focus-visible:ring-2"
                >
                  <PieceSprite code={code} pieceUrls={pieceUrls} />
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
