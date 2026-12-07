import type { ClientToolDeclaration, ClientToolOutcome } from "@ashe-agent/protocol"
import {
  CHESS_GLYPHS,
  CHESS_MOVE_CLASSIFICATIONS,
  CHESS_OVERLAY_COLORS,
  type ChessArrow,
  type ChessGameMode,
  type ChessGameStatus,
  type ChessGlyph,
  type ChessHighlight,
  type ChessMoveClassification,
  type ChessSeats,
  type ChessSide,
} from "../shared/types.ts"
import { ChessServiceError, type ChessService } from "./service.ts"
import { CHESS_TOOLSET } from "./title.ts"

export const CHESS_PROVIDER_ID = "ashe-agent-web" as const
export const CHESS_NAMESPACE = "chess" as const
export const CHESS_PERMISSION = "chess" as const

const seatSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { enum: ["human", "engine", "agent"] },
    label: { type: "string" },
    sessionId: { type: "string" },
    engine: {
      type: "object",
      additionalProperties: false,
      properties: {
        elo: { type: "integer" },
        skillLevel: { type: "integer" },
        depth: { type: "integer" },
        moveTimeMs: { type: "integer" },
      },
    },
  },
}

const arrowSchema = {
  type: "object",
  additionalProperties: false,
  required: ["from", "to"],
  properties: {
    from: { type: "string" },
    to: { type: "string" },
    color: { enum: [...CHESS_OVERLAY_COLORS] },
  },
}

const highlightSchema = {
  type: "object",
  additionalProperties: false,
  required: ["square"],
  properties: {
    square: { type: "string" },
    color: { enum: [...CHESS_OVERLAY_COLORS] },
  },
}

const badgeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["square", "glyph"],
  properties: {
    square: { type: "string" },
    glyph: { enum: [...CHESS_GLYPHS] },
  },
}

/** The 6 direct-only `chess_*` tools registered by `packages/web/backend` under toolset `chess`. */
export const CHESS_TOOL_DECLARATIONS: ReadonlyArray<ClientToolDeclaration> = [
  {
    name: "create_game",
    description:
      "Create a persistent Chess game with White and Black seats (human, engine, or agent), optional FEN/PGN, and open it in the Secondary Window.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["white", "black"],
      properties: {
        title: { type: "string" },
        white: seatSchema,
        black: seatSchema,
        fen: { type: "string" },
        pgn: { type: "string" },
        autoBudget: { type: "integer", description: "Auto plies before pausing (1-200, default 20)." },
        open: { type: "boolean", description: "Open in Secondary Window (default true)." },
      },
    },
  },
  {
    name: "play_move",
    description: "Play a legal SAN or UCI move for this agent session when seated on the active side.",
    subjectField: "gameId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["gameId", "move"],
      properties: {
        gameId: { type: "string" },
        move: { type: "string", description: "SAN (e.g. Nf3, O-O) or UCI (e.g. g1f3, e7e8q)." },
      },
    },
  },
  {
    name: "analyze",
    description: "Run Stockfish UCI MultiPV analysis on a game ply or standalone FEN.",
    subjectField: "gameId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        gameId: { type: "string" },
        ply: { type: "integer" },
        fen: { type: "string" },
        depth: { type: "integer" },
        moveTimeMs: { type: "integer" },
        multiPv: { type: "integer" },
        recordEval: { type: "boolean", description: "Persist top eval on the game ply (default true)." },
      },
    },
  },
  {
    name: "annotate",
    description: "Persist a coaching comment, glyph, arrows, highlights, and optional eval on a game ply.",
    subjectField: "gameId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["gameId", "ply", "comment"],
      properties: {
        gameId: { type: "string" },
        ply: { type: "integer" },
        comment: { type: "string" },
        glyph: { enum: [...CHESS_GLYPHS] },
        arrows: { type: "array", items: arrowSchema },
        highlights: { type: "array", items: highlightSchema },
        classification: { enum: [...CHESS_MOVE_CLASSIFICATIONS] },
        evalCp: { type: "integer" },
        evalMate: { type: "integer" },
        bestMoveUci: { type: "string" },
      },
    },
  },
  {
    name: "render_snapshot",
    description:
      "Render a PNG chess diagram with optional arrows, highlights, badge, and eval bar, returning a clickable Markdown image.",
    subjectField: "gameId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        gameId: { type: "string" },
        ply: { type: "integer" },
        fen: { type: "string" },
        orientation: { enum: ["white", "black"] },
        boardTheme: { type: "string" },
        pieceTheme: { type: "string" },
        arrows: { type: "array", items: arrowSchema },
        highlights: { type: "array", items: highlightSchema },
        badge: badgeSchema,
        showEvalBar: { type: "boolean" },
        showCoords: { type: "boolean" },
        alt: { type: "string" },
      },
    },
  },
  {
    name: "history",
    description: "Query past chess games, PGNs, openings, annotations, and player progress stats.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionOnly: { type: "boolean" },
        mode: { enum: ["human_vs_engine", "human_vs_agent", "human_vs_human", "agent_vs_engine", "agent_vs_agent"] },
        status: { enum: ["active", "completed"] },
        opening: { type: "string" },
        includePgn: { type: "boolean" },
        limit: { type: "integer" },
      },
    },
  },
]

export type ChessToolResponse = {
  readonly outcome: ClientToolOutcome
  readonly content: string
}

const okJson = (value: unknown): ChessToolResponse => ({
  outcome: "success",
  content: JSON.stringify(value, null, 2),
})

const failError = (error: unknown): ChessToolResponse => {
  if (error instanceof ChessServiceError) {
    return { outcome: "failed", content: `Chess operation failed (${error.code}): ${error.message}` }
  }
  return { outcome: "failed", content: error instanceof Error ? error.message : String(error) }
}

const hydrateAgentSeat = (raw: unknown, defaultSessionId: string): unknown => {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (obj.kind === "agent" && (obj.sessionId === undefined || obj.sessionId === "")) {
      return { ...obj, sessionId: defaultSessionId }
    }
  }
  return raw
}

/** Creates the Web Backend Harness Client tool handler for all 6 scoped `chess_*` tools. */
export const createChessToolHandler = (service: ChessService) => ({
  providerId: CHESS_PROVIDER_ID,
  namespace: CHESS_NAMESPACE,
  permission: CHESS_PERMISSION,
  toolset: CHESS_TOOLSET as string | null,
  declarations: CHESS_TOOL_DECLARATIONS,
  execute: async (
    toolName: string,
    sessionId: string,
    rawArgs: unknown,
    signal: AbortSignal,
  ): Promise<ChessToolResponse> => {
    const args = (rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<
      string,
      unknown
    >
    try {
      switch (toolName) {
        case "chess_create_game": {
          const seats = {
            white: hydrateAgentSeat(args.white, sessionId),
            black: hydrateAgentSeat(args.black, sessionId),
          } as ChessSeats
          const created = await service.createGame({
            sessionId,
            seats,
            ...(typeof args.title === "string" ? { title: args.title } : {}),
            ...(typeof args.fen === "string" ? { fen: args.fen } : {}),
            ...(typeof args.pgn === "string" ? { pgn: args.pgn } : {}),
            ...(typeof args.autoBudget === "number" ? { autoBudget: args.autoBudget } : {}),
            ...(typeof args.open === "boolean" ? { open: args.open } : {}),
          })
          return okJson({ game: created })
        }
        case "chess_play_move": {
          const played = await service.playMove({
            gameId: String(args.gameId ?? ""),
            move: String(args.move ?? ""),
            actorKind: "agent",
            actorSessionId: sessionId,
          })
          return okJson(played)
        }
        case "chess_analyze": {
          const analysis = await service.analyze({
            ...(typeof args.gameId === "string" ? { gameId: args.gameId } : {}),
            ...(typeof args.ply === "number" ? { ply: args.ply } : {}),
            ...(typeof args.fen === "string" ? { fen: args.fen } : {}),
            ...(typeof args.depth === "number" ? { depth: args.depth } : {}),
            ...(typeof args.moveTimeMs === "number" ? { moveTimeMs: args.moveTimeMs } : {}),
            ...(typeof args.multiPv === "number" ? { multiPv: args.multiPv } : {}),
            ...(typeof args.recordEval === "boolean" ? { recordEval: args.recordEval } : {}),
            signal,
          })
          return okJson({ analysis })
        }
        case "chess_annotate": {
          const annotation = await service.annotate({
            gameId: String(args.gameId ?? ""),
            ply: Number(args.ply),
            authorKind: "agent",
            authorSessionId: sessionId,
            comment: String(args.comment ?? ""),
            ...(typeof args.glyph === "string" ? { glyph: args.glyph as ChessGlyph } : {}),
            ...(Array.isArray(args.arrows) ? { arrows: args.arrows as ReadonlyArray<ChessArrow> } : {}),
            ...(Array.isArray(args.highlights) ? { highlights: args.highlights as ReadonlyArray<ChessHighlight> } : {}),
            ...(typeof args.classification === "string"
              ? { classification: args.classification as ChessMoveClassification }
              : {}),
            ...(typeof args.evalCp === "number" ? { evalCp: args.evalCp } : {}),
            ...(typeof args.evalMate === "number" ? { evalMate: args.evalMate } : {}),
            ...(typeof args.bestMoveUci === "string" ? { bestMoveUci: args.bestMoveUci } : {}),
          })
          return okJson({ annotation })
        }
        case "chess_render_snapshot": {
          const snapshot = await service.renderSnapshot(sessionId, {
            ...(typeof args.gameId === "string" ? { gameId: args.gameId } : {}),
            ...(typeof args.ply === "number" ? { ply: args.ply } : {}),
            ...(typeof args.fen === "string" ? { fen: args.fen } : {}),
            ...(args.orientation === "white" || args.orientation === "black"
              ? { orientation: args.orientation as ChessSide }
              : {}),
            ...(typeof args.boardTheme === "string" ? { boardTheme: args.boardTheme } : {}),
            ...(typeof args.pieceTheme === "string" ? { pieceTheme: args.pieceTheme } : {}),
            ...(Array.isArray(args.arrows) ? { arrows: args.arrows as ReadonlyArray<ChessArrow> } : {}),
            ...(Array.isArray(args.highlights) ? { highlights: args.highlights as ReadonlyArray<ChessHighlight> } : {}),
            ...(args.badge !== undefined && args.badge !== null
              ? { badge: args.badge as { readonly square: string; readonly glyph: ChessGlyph } }
              : {}),
            ...(typeof args.showEvalBar === "boolean" ? { showEvalBar: args.showEvalBar } : {}),
            ...(typeof args.showCoords === "boolean" ? { showCoords: args.showCoords } : {}),
            ...(typeof args.alt === "string" ? { alt: args.alt } : {}),
            signal,
          })
          return okJson(snapshot)
        }
        case "chess_history": {
          const history = await service.history({
            ...(args.sessionOnly === true ? { sessionId } : {}),
            ...(typeof args.mode === "string" ? { mode: args.mode as ChessGameMode } : {}),
            ...(typeof args.status === "string" ? { status: args.status as ChessGameStatus } : {}),
            ...(typeof args.opening === "string" ? { opening: args.opening } : {}),
            ...(typeof args.includePgn === "boolean" ? { includePgn: args.includePgn } : {}),
            ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          })
          return okJson(history)
        }
        default:
          return { outcome: "failed", content: `unknown chess tool ${toolName}` }
      }
    } catch (error) {
      return failError(error)
    }
  },
})
