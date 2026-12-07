import { Schema } from "effect"
import { NullablePath, PositiveInt, both, configuration } from "@ashe-agent/platform/inputs"

/** Web-owned Chess and bounded native Stockfish UCI inputs for `webServe`. */
export const chessInputs = <P extends string>(processes: ReadonlyArray<P>) =>
  ({
    webStockfishPath: configuration({
      description: "Optional absolute path to the native Stockfish UCI executable; unset searches PATH for stockfish.",
      env: "ASHE_AGENT_WEB_STOCKFISH_PATH",
      codec: "string",
      schema: NullablePath,
      processes,
      defaults: both(() => null),
    }),
    webStockfishThreads: configuration({
      description: "UCI Threads option configured on each spawned Stockfish process.",
      env: "ASHE_AGENT_WEB_STOCKFISH_THREADS",
      codec: "json",
      schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
      processes,
      defaults: both(() => 2),
    }),
    webStockfishHashMb: configuration({
      description: "UCI Hash table size in MiB configured on each spawned Stockfish process.",
      env: "ASHE_AGENT_WEB_STOCKFISH_HASH_MB",
      codec: "json",
      schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2048 })),
      processes,
      defaults: both(() => 64),
    }),
    webStockfishMaxMoveTimeMs: configuration({
      description: "Maximum milliseconds a single Stockfish search or analysis may run.",
      env: "ASHE_AGENT_WEB_STOCKFISH_MAX_MOVE_TIME_MS",
      codec: "json",
      schema: PositiveInt,
      processes,
      defaults: both(() => 5_000),
    }),
    webStockfishMaxDepth: configuration({
      description: "Maximum search depth allowed for a single Stockfish search or analysis.",
      env: "ASHE_AGENT_WEB_STOCKFISH_MAX_DEPTH",
      codec: "json",
      schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
      processes,
      defaults: both(() => 22),
    }),
    webStockfishMaxProcesses: configuration({
      description: "Maximum concurrent native Stockfish UCI child processes the web backend runs.",
      env: "ASHE_AGENT_WEB_STOCKFISH_MAX_PROCESSES",
      codec: "json",
      schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })),
      processes,
      defaults: both(() => 2),
    }),
    webStockfishMultiPvMax: configuration({
      description: "Maximum MultiPV principal variations returned by a Stockfish analysis request.",
      env: "ASHE_AGENT_WEB_STOCKFISH_MULTIPV_MAX",
      codec: "json",
      schema: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
      processes,
      defaults: both(() => 3),
    }),
    webChessAssetsDir: configuration({
      description: "Optional absolute path to an operator-supplied read-only Chess asset catalog directory.",
      env: "ASHE_AGENT_WEB_CHESS_ASSETS_DIR",
      codec: "string",
      schema: NullablePath,
      processes,
      defaults: both(() => null),
    }),
  }) as const
