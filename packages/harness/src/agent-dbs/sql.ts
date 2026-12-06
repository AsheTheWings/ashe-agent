/**
 * Pure name validation and comment/literal-aware SQL containment rules
 * for owner-scoped agent SQLite databases.
 */

export type AgentDbErrorCode =
  | "agent_db_invalid_name"
  | "agent_db_not_found"
  | "agent_db_forbidden_sql"
  | "agent_db_limit_exceeded"
  | "agent_db_sql_failed"

export class AgentDbError extends Error {
  constructor(
    readonly code: AgentDbErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options)
    this.name = "AgentDbError"
  }
}

/** 1 to 64 lowercase ASCII letters, digits, or internal hyphens starting and ending with a letter or digit. */
export const AGENT_DB_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

export const isValidAgentDbName = (name: string): boolean => AGENT_DB_NAME_PATTERN.test(name)

export const validateAgentDbName = (name: string): string => {
  if (!isValidAgentDbName(name)) {
    throw new AgentDbError(
      "agent_db_invalid_name",
      "database name must be 1 to 64 lowercase ASCII letters, digits, or internal hyphens starting and ending with a letter or digit",
    )
  }
  return name
}

export const FORBIDDEN_LEADING_SQL_KEYWORDS: ReadonlySet<string> = new Set([
  "ATTACH",
  "DETACH",
  "VACUUM",
  "PRAGMA",
  "BEGIN",
  "COMMIT",
  "END",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "EXPLAIN",
])

export const ALLOWED_QUERY_LEADING_KEYWORDS: ReadonlySet<string> = new Set([
  "SELECT",
  "WITH",
  "VALUES",
])

interface SqlToken {
  readonly kind: "word" | "quoted_ident" | "string" | "semicolon" | "other"
  readonly value: string
}

const isWordStart = (ch: string): boolean => (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_"
const isWordPart = (ch: string): boolean =>
  isWordStart(ch) || (ch >= "0" && ch <= "9") || ch === "$"

/**
 * Tokenizes SQL while accurately skipping line/block comments and string literals
 * so containment checks are immune to comment smuggling and do not false-positive
 * on text inside string literals.
 */
const tokenizeSql = (sql: string): ReadonlyArray<SqlToken> => {
  const tokens: Array<SqlToken> = []
  let i = 0
  const n = sql.length

  while (i < n) {
    const ch = sql[i]!
    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1
      continue
    }
    // Line comment: -- ... \n
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2
      while (i < n && sql[i] !== "\n") i += 1
      continue
    }
    // Block comment: /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2
      let closed = false
      while (i < n) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2
          closed = true
          break
        }
        i += 1
      }
      if (!closed) {
        throw new AgentDbError("agent_db_forbidden_sql", "SQL contains an unterminated block comment")
      }
      continue
    }
    // Blob literal: X'...' or x'...'
    if ((ch === "x" || ch === "X") && sql[i + 1] === "'") {
      i += 2
      let closed = false
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        i += 1
      }
      if (!closed) {
        throw new AgentDbError("agent_db_forbidden_sql", "SQL contains an unterminated blob literal")
      }
      tokens.push({ kind: "string", value: "" })
      continue
    }
    // Single-quoted string literal: '...' with '' escaping
    if (ch === "'") {
      i += 1
      let closed = false
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        i += 1
      }
      if (!closed) {
        throw new AgentDbError("agent_db_forbidden_sql", "SQL contains an unterminated string literal")
      }
      tokens.push({ kind: "string", value: "" })
      continue
    }
    // Double-quoted identifier: "..." with "" escaping
    if (ch === '"') {
      i += 1
      let ident = ""
      let closed = false
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            ident += '"'
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        ident += sql[i]!
        i += 1
      }
      if (!closed) {
        throw new AgentDbError("agent_db_forbidden_sql", "SQL contains an unterminated quoted identifier")
      }
      tokens.push({ kind: "quoted_ident", value: ident })
      continue
    }
    // Backtick-quoted identifier: `...` with `` escaping
    if (ch === "`") {
      i += 1
      let ident = ""
      let closed = false
      while (i < n) {
        if (sql[i] === "`") {
          if (sql[i + 1] === "`") {
            ident += "`"
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        ident += sql[i]!
        i += 1
      }
      if (!closed) {
        throw new AgentDbError("agent_db_forbidden_sql", "SQL contains an unterminated backtick identifier")
      }
      tokens.push({ kind: "quoted_ident", value: ident })
      continue
    }
    // Bracket-quoted identifier: [...]
    if (ch === "[") {
      i += 1
      let ident = ""
      let closed = false
      while (i < n) {
        if (sql[i] === "]") {
          i += 1
          closed = true
          break
        }
        ident += sql[i]!
        i += 1
      }
      if (!closed) {
        throw new AgentDbError("agent_db_forbidden_sql", "SQL contains an unterminated bracket identifier")
      }
      tokens.push({ kind: "quoted_ident", value: ident })
      continue
    }
    // Semicolon
    if (ch === ";") {
      tokens.push({ kind: "semicolon", value: ";" })
      i += 1
      continue
    }
    // Bare word / keyword / identifier
    if (isWordStart(ch)) {
      const start = i
      i += 1
      while (i < n && isWordPart(sql[i]!)) i += 1
      tokens.push({ kind: "word", value: sql.slice(start, i) })
      continue
    }
    // Other punctuation / numbers / operators
    tokens.push({ kind: "other", value: ch })
    i += 1
  }

  return tokens
}

/**
 * Validates one SQL statement string for `query` (read-only) or `execute` (read-write).
 * Enforces single-statement execution, leading keyword containment, and refusal of `load_extension`.
 */
export const validateAgentSql = (sql: string, mode: "query" | "execute"): string => {
  if (typeof sql !== "string" || sql.trim().length === 0) {
    throw new AgentDbError("agent_db_forbidden_sql", "SQL statement must be non-empty")
  }
  const tokens = tokenizeSql(sql)
  if (tokens.length === 0) {
    throw new AgentDbError("agent_db_forbidden_sql", "SQL statement must contain a statement, not only comments")
  }

  // Enforce single statement: at most one semicolon, and only as the final non-comment token.
  const firstSemi = tokens.findIndex((token) => token.kind === "semicolon")
  if (firstSemi === 0) {
    throw new AgentDbError("agent_db_forbidden_sql", "SQL statement must not start with a semicolon")
  }
  if (firstSemi !== -1 && firstSemi !== tokens.length - 1) {
    throw new AgentDbError(
      "agent_db_forbidden_sql",
      "only one SQL statement per string is allowed; pass multiple statements as an array to db_execute",
    )
  }

  const statementTokens = firstSemi === -1 ? tokens : tokens.slice(0, firstSemi)
  if (statementTokens.length === 0) {
    throw new AgentDbError("agent_db_forbidden_sql", "SQL statement must be non-empty")
  }

  const leading = statementTokens[0]!
  if (leading.kind !== "word") {
    throw new AgentDbError("agent_db_forbidden_sql", "SQL statement must start with a SQL keyword")
  }
  const keyword = leading.value.toUpperCase()
  if (FORBIDDEN_LEADING_SQL_KEYWORDS.has(keyword)) {
    throw new AgentDbError(
      "agent_db_forbidden_sql",
      `${keyword} statements are forbidden on agent databases`,
    )
  }

  if (mode === "query" && !ALLOWED_QUERY_LEADING_KEYWORDS.has(keyword)) {
    throw new AgentDbError(
      "agent_db_forbidden_sql",
      `db_query permits only SELECT, WITH, or VALUES statements (got ${keyword})`,
    )
  }

  // Refuse `load_extension` anywhere outside comments and string literals (including quoted identifiers).
  for (const token of statementTokens) {
    if ((token.kind === "word" || token.kind === "quoted_ident") && token.value.toLowerCase() === "load_extension") {
      throw new AgentDbError("agent_db_forbidden_sql", "load_extension is forbidden on agent databases")
    }
  }

  return sql
}

/** Formats the `"db"` permission subject for one operation. */
export const agentDbPermissionSubject = (
  operation: "list" | "read" | "write" | "delete",
  name?: string,
): string => (operation === "list" ? "list" : `${operation}:${validateAgentDbName(name ?? "")}`)
