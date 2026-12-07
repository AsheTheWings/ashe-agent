import { createSignalEmitter, type SignalSlice } from "@ashe-agent/platform/telemetry/signals"

export const CHESS_ERROR_CLASSES = [
  "internal",
  "invalid_input",
  "canceled",
  "conflict",
  "client_tool_unavailable",
  "engine_unavailable",
  "engine_busy",
  "engine_timeout",
  "engine_failed",
  "chess_invalid_move",
  "chess_wrong_seat",
  "chess_not_found",
  "chess_invalid_state",
] as const

export type ChessErrorClass = (typeof CHESS_ERROR_CLASSES)[number]

export const CHESS_ENGINE_OPERATIONS = ["bestmove", "analyze"] as const
export const CHESS_ENGINE_OUTCOMES = ["ok", "unavailable", "busy", "timeout", "canceled", "failed"] as const

export const CHESS_OPERATIONS = [
  "create_game",
  "play_move",
  "resign",
  "draw",
  "takeback",
  "analyze",
  "hint",
  "annotate",
  "import_fen",
  "import_pgn",
  "render_snapshot",
  "history",
  "pause",
  "resume",
  "step",
  "ask_coach",
  "asset_read",
] as const

export type ChessOperationName = (typeof CHESS_OPERATIONS)[number]

export const CHESS_OUTCOMES = [
  "ok",
  "invalid",
  "not_found",
  "conflict",
  "unavailable",
  "rate_limited",
  "failed",
] as const

export const CHESS_ATTRIBUTES = {
  "error.type": {
    type: "string",
    values: CHESS_ERROR_CLASSES,
    description: "The error class of a failed operation.",
  },
  "ashe_agent.chess.engine.operation": {
    type: "string",
    values: CHESS_ENGINE_OPERATIONS,
    description: "The Stockfish UCI operation executed.",
  },
  "ashe_agent.chess.engine.outcome": {
    type: "string",
    values: CHESS_ENGINE_OUTCOMES,
    description: "How a bounded Stockfish UCI search or analysis ended.",
  },
  "ashe_agent.chess.operation": {
    type: "string",
    values: CHESS_OPERATIONS,
    description: "The web-owned Chess operation executed.",
  },
  "ashe_agent.chess.outcome": {
    type: "string",
    values: CHESS_OUTCOMES,
    description: "How a web-owned Chess operation ended.",
  },
} as const

export const CHESS_SPANS = {
  "ashe_agent.chess.engine": {
    description: "One bounded Stockfish UCI search or analysis operation.",
    attributes: ["ashe_agent.chess.engine.operation", "ashe_agent.chess.engine.outcome", "error.type"],
  },
  "ashe_agent.chess.operation": {
    description: "One web-owned Chess game, move, annotation, snapshot, history, or asset operation.",
    attributes: ["ashe_agent.chess.operation", "ashe_agent.chess.outcome", "error.type"],
  },
} as const

export const CHESS_METRICS = {
  "ashe_agent.chess.engine.duration": {
    kind: "histogram",
    unit: "s",
    description: "Duration of one bounded Stockfish UCI search or analysis operation.",
    attributes: ["ashe_agent.chess.engine.operation", "ashe_agent.chess.engine.outcome"],
  },
} as const

export const CHESS_LOGS = {} as const

export const chessSignalSlice = {
  errorClasses: CHESS_ERROR_CLASSES,
  attributes: CHESS_ATTRIBUTES,
  spans: CHESS_SPANS,
  metrics: CHESS_METRICS,
  logs: CHESS_LOGS,
} as const satisfies SignalSlice

const emitter = createSignalEmitter(chessSignalSlice)

export const startChessSpan = emitter.startSpan
export const endChessSpan = emitter.endSpan
export const recordChessDuration = emitter.recordDuration
