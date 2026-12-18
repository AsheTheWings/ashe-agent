import type { Database } from "bun:sqlite"
import type { Sender } from "@ashe-agent/protocol"
import { newToken, tokenHash, tokenKind } from "./tokens.ts"

export type AuthenticateResult =
  | { readonly ok: true; readonly principal: Sender; readonly credentialExpiresAt: number | null }
  | { readonly ok: false }

export interface ApiTokenInfo {
  readonly id: string
  readonly name: string
  readonly createdAt: number
  readonly lastUsedAt: number | null
}

export type CreateTokenResult =
  | { readonly ok: true; readonly token: string; readonly info: ApiTokenInfo }
  | { readonly ok: false; readonly reason: "empty-name" | "name-taken" }

/** Checks an API token, recording its last use. */
export const authenticate = (db: Database, token: string, now: number): AuthenticateResult => {
  if (tokenKind(token) !== "api") return { ok: false }
  const row = db
    .query<{ id: string; name: string }, [string]>(
      "SELECT id, name FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL",
    )
    .get(tokenHash(token))
  if (row === null) return { ok: false }
  db.query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now, row.id)
  return { ok: true, principal: { kind: "token", tokenId: row.id, name: row.name }, credentialExpiresAt: null }
}

export const createApiToken = (db: Database, name: string, now: number): CreateTokenResult => {
  if (name.trim().length === 0) return { ok: false, reason: "empty-name" }
  const token = newToken("api")
  const info: ApiTokenInfo = { id: crypto.randomUUID(), name, createdAt: now, lastUsedAt: null }
  try {
    db.query("INSERT INTO api_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)").run(
      info.id,
      name,
      tokenHash(token),
      now,
    )
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed: api_tokens.name")) {
      return { ok: false, reason: "name-taken" }
    }
    throw error
  }
  return { ok: true, token, info }
}

/** Active API tokens, oldest first. */
export const listApiTokens = (db: Database): ReadonlyArray<ApiTokenInfo> =>
  db
    .query<{ id: string; name: string; created_at: number; last_used_at: number | null }, []>(
      "SELECT id, name, created_at, last_used_at FROM api_tokens WHERE revoked_at IS NULL ORDER BY created_at, name",
    )
    .all()
    .map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at, lastUsedAt: row.last_used_at }))

/** Revokes the active API token with this name; false when there is none. */
export const revokeApiToken = (db: Database, name: string, now: number): boolean =>
  db.query("UPDATE api_tokens SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL").run(now, name).changes > 0

/**
 * Whether a connection's principal still holds: an API token is checked
 * against `api_tokens`; a remote principal stays active while its connection does.
 */
export const principalActive = (db: Database, principal: Sender): boolean => {
  switch (principal.kind) {
    case "token":
      return db.query("SELECT 1 FROM api_tokens WHERE id = ? AND revoked_at IS NULL").get(principal.tokenId) !== null
    case "remote":
      return true
  }
}
