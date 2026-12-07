CREATE TABLE chess_games (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  session_id TEXT,
  mode TEXT NOT NULL,
  white_seat_json TEXT NOT NULL,
  black_seat_json TEXT NOT NULL,
  initial_fen TEXT NOT NULL,
  current_fen TEXT NOT NULL,
  pgn TEXT NOT NULL,
  turn TEXT NOT NULL,
  ply INTEGER NOT NULL,
  in_check INTEGER NOT NULL,
  status TEXT NOT NULL,
  result TEXT NOT NULL,
  termination TEXT,
  opening TEXT,
  eco TEXT,
  auto_budget INTEGER NOT NULL,
  auto_plies_used INTEGER NOT NULL,
  auto_paused INTEGER NOT NULL,
  auto_paused_reason TEXT,
  step_seq INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE chess_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL REFERENCES chess_games(id) ON DELETE CASCADE,
  ply INTEGER NOT NULL,
  san TEXT NOT NULL,
  uci TEXT NOT NULL,
  from_square TEXT NOT NULL,
  to_square TEXT NOT NULL,
  promotion TEXT,
  fen_after TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_session_id TEXT,
  eval_cp INTEGER,
  eval_mate INTEGER,
  classification TEXT,
  best_move_uci TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (game_id, ply)
) STRICT;

CREATE TABLE chess_annotations (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES chess_games(id) ON DELETE CASCADE,
  ply INTEGER NOT NULL,
  author_kind TEXT NOT NULL,
  author_session_id TEXT,
  comment TEXT NOT NULL,
  glyph TEXT,
  arrows_json TEXT NOT NULL,
  highlights_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_chess_games_updated ON chess_games (updated_at DESC);
CREATE INDEX idx_chess_games_session ON chess_games (session_id, updated_at DESC);
CREATE INDEX idx_chess_moves_game_ply ON chess_moves (game_id, ply ASC);
CREATE INDEX idx_chess_moves_classification ON chess_moves (classification, created_at DESC);
CREATE INDEX idx_chess_annotations_game_ply ON chess_annotations (game_id, ply ASC, created_at ASC);
