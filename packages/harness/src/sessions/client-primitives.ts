import type { Database } from "bun:sqlite"

/** Durable snapshot of a client-registered title applied to a session. */
export interface SessionTitleSnapshot {
  readonly sessionId: string
  readonly titleKey: string
  readonly displayTitle: string
  readonly description: string | null
  readonly providerId: string
  readonly toolsets: ReadonlyArray<string>
  readonly contentSha256: string
  readonly updatedAt: number
}

/** Durable record of one `session.notify` delivery for idempotent deduplication. */
export interface SessionNotificationRecord {
  readonly sessionId: string
  readonly notificationId: string
  readonly inputId: string
  readonly source: string | null
  readonly createdAt: number
}

/** Durable record of one session-scoped raster image stored via `content.store`. */
export interface SessionStoredContent {
  readonly sessionId: string
  readonly storedContentId: string
  readonly contentSha256: string
  readonly mediaType: string
  readonly name: string
  readonly byteLength: number
  readonly metadata: Readonly<Record<string, unknown>> | null
  readonly createdAt: number
}

export const MAX_STORED_CONTENTS_PER_SESSION = 256
export const MAX_STORED_CONTENT_METADATA_BYTES = 4 * 1024
export const MAX_NOTIFY_HEADING_CHARS = 128
export const MAX_NOTIFY_BODY_BYTES = 16 * 1024
export const MAX_NOTIFY_SOURCE_CHARS = 128

export interface RateLimiterOptions {
  readonly minIntervalMs: number
  readonly windowMs: number
  readonly maxInWindow: number
  readonly now?: () => number
}

/** Per-key sliding-window + minimum-interval rate limiter. */
export class SlidingWindowRateLimiter {
  private readonly timestamps = new Map<string, Array<number>>()
  private readonly now: () => number

  constructor(private readonly options: RateLimiterOptions) {
    this.now = options.now ?? Date.now
  }

  check(key: string): { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number } {
    const now = this.now()
    const cutoff = now - this.options.windowMs
    const recent = (this.timestamps.get(key) ?? []).filter((ts) => ts > cutoff)
    const last = recent.at(-1)
    if (last !== undefined && now - last < this.options.minIntervalMs) {
      this.timestamps.set(key, recent)
      return { allowed: false, retryAfterMs: Math.max(1, this.options.minIntervalMs - (now - last)) }
    }
    if (recent.length >= this.options.maxInWindow) {
      const oldest = recent[0]!
      this.timestamps.set(key, recent)
      return { allowed: false, retryAfterMs: Math.max(1, oldest + this.options.windowMs - now) }
    }
    recent.push(now)
    this.timestamps.set(key, recent)
    return { allowed: true }
  }
}

/** Durable SQLite accessors for Harness-Client title snapshots, notifications, and stored contents. */
export class ClientPrimitiveStore {
  constructor(private readonly db: Database) {}

  upsertTitleSnapshot(snapshot: SessionTitleSnapshot) {
    this.db
      .query(
        `INSERT INTO session_title_snapshots
          (session_id, title_key, display_title, description, provider_id, toolsets_json, content_sha256, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (session_id, title_key) DO UPDATE SET
            display_title = excluded.display_title,
            description = excluded.description,
            provider_id = excluded.provider_id,
            toolsets_json = excluded.toolsets_json,
            content_sha256 = excluded.content_sha256,
            updated_at = excluded.updated_at`,
      )
      .run(
        snapshot.sessionId,
        snapshot.titleKey,
        snapshot.displayTitle,
        snapshot.description,
        snapshot.providerId,
        JSON.stringify([...snapshot.toolsets]),
        snapshot.contentSha256,
        snapshot.updatedAt,
      )
  }

  titleSnapshot(sessionId: string, titleKey: string): SessionTitleSnapshot | null {
    const row = this.db
      .query<
        {
          session_id: string
          title_key: string
          display_title: string
          description: string | null
          provider_id: string
          toolsets_json: string
          content_sha256: string
          updated_at: number
        },
        [string, string]
      >(
        `SELECT session_id, title_key, display_title, description, provider_id, toolsets_json, content_sha256, updated_at
          FROM session_title_snapshots
          WHERE session_id = ? AND title_key = ?`,
      )
      .get(sessionId, titleKey)
    if (row === null) return null
    return {
      sessionId: row.session_id,
      titleKey: row.title_key,
      displayTitle: row.display_title,
      description: row.description,
      providerId: row.provider_id,
      toolsets: JSON.parse(row.toolsets_json) as ReadonlyArray<string>,
      contentSha256: row.content_sha256,
      updatedAt: row.updated_at,
    }
  }

  notification(sessionId: string, notificationId: string): SessionNotificationRecord | null {
    const row = this.db
      .query<
        {
          session_id: string
          notification_id: string
          input_id: string
          source: string | null
          created_at: number
        },
        [string, string]
      >(
        `SELECT session_id, notification_id, input_id, source, created_at
          FROM session_notifications
          WHERE session_id = ? AND notification_id = ?`,
      )
      .get(sessionId, notificationId)
    if (row === null) return null
    return {
      sessionId: row.session_id,
      notificationId: row.notification_id,
      inputId: row.input_id,
      source: row.source,
      createdAt: row.created_at,
    }
  }

  insertNotification(record: SessionNotificationRecord) {
    this.db
      .query(
        `INSERT INTO session_notifications (session_id, notification_id, input_id, source, created_at)
          VALUES (?, ?, ?, ?, ?)`,
      )
      .run(record.sessionId, record.notificationId, record.inputId, record.source, record.createdAt)
  }

  storedContentCount(sessionId: string): number {
    return (
      this.db
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM session_stored_contents WHERE session_id = ?",
        )
        .get(sessionId)?.count ?? 0
    )
  }

  insertStoredContent(record: SessionStoredContent) {
    this.db
      .query(
        `INSERT INTO session_stored_contents
          (session_id, stored_content_id, content_sha256, media_type, name, byte_length, metadata_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.sessionId,
        record.storedContentId,
        record.contentSha256,
        record.mediaType,
        record.name,
        record.byteLength,
        record.metadata === null ? null : JSON.stringify(record.metadata),
        record.createdAt,
      )
  }

  storedContent(sessionId: string, storedContentId: string): SessionStoredContent | null {
    const row = this.db
      .query<
        {
          session_id: string
          stored_content_id: string
          content_sha256: string
          media_type: string
          name: string
          byte_length: number
          metadata_json: string | null
          created_at: number
        },
        [string, string]
      >(
        `SELECT session_id, stored_content_id, content_sha256, media_type, name, byte_length, metadata_json, created_at
          FROM session_stored_contents
          WHERE session_id = ? AND stored_content_id = ?`,
      )
      .get(sessionId, storedContentId)
    if (row === null) return null
    return {
      sessionId: row.session_id,
      storedContentId: row.stored_content_id,
      contentSha256: row.content_sha256,
      mediaType: row.media_type,
      name: row.name,
      byteLength: row.byte_length,
      metadata: row.metadata_json === null ? null : (JSON.parse(row.metadata_json) as Record<string, unknown>),
      createdAt: row.created_at,
    }
  }

  copyForFork(sourceSessionId: string, targetSessionId: string) {
    this.db
      .query(
        `INSERT INTO session_title_snapshots
          (session_id, title_key, display_title, description, provider_id, toolsets_json, content_sha256, updated_at)
          SELECT ?, title_key, display_title, description, provider_id, toolsets_json, content_sha256, updated_at
          FROM session_title_snapshots WHERE session_id = ?`,
      )
      .run(targetSessionId, sourceSessionId)
    this.db
      .query(
        `INSERT INTO session_stored_contents
          (session_id, stored_content_id, content_sha256, media_type, name, byte_length, metadata_json, created_at)
          SELECT ?, stored_content_id, content_sha256, media_type, name, byte_length, metadata_json, created_at
          FROM session_stored_contents WHERE session_id = ?`,
      )
      .run(targetSessionId, sourceSessionId)
  }
}
