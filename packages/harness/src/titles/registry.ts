import { ErrorCode, UNTITLED_TITLE, type ClientTitleRegistration } from "@ashe-agent/protocol"
import { TITLE_DESCRIPTION_MAX_LENGTH } from "../context/constants.ts"
import { isTitle, type Permission, type PreferredSettings, type Titles } from "../inputs/shapes.ts"
import { ProtocolError } from "../server/websocket.ts"
import { endSpan, startSpan } from "../telemetry/signals.ts"
import { displayTitle, readTitleFile, type FileMetadata, type TitleFile } from "./titles.ts"

/** A resolved title template: its key (null for untitled), optional preferredSettings, permission rules, and optional client-registered metadata. */
export interface SessionTitle {
  /** The title's key, or null for the synthetic untitled title. */
  readonly key: string | null
  /** Display title override from a live client registration or durable snapshot, if any. */
  readonly displayTitle?: string | null
  /** Description from a live client registration or durable snapshot, if any. */
  readonly description?: string | null
  /** Owning Harness Client provider id when client-registered, else null. */
  readonly providerId?: string | null
  /** Client-registered instructions text (overridden by `<titlesDir>/<key>.md` when present). */
  readonly instructions?: string | null
  /** Toolsets enabled when this title is active. */
  readonly toolsets?: ReadonlyArray<string>
  /** Optional preferred model and checkpoint window settings (server-owned). */
  readonly preferredSettings: PreferredSettings | null
  /** The title's permission rules, layered after the global rules (server-owned). */
  readonly permission: Permission | null
}

/** The synthetic untitled title: no title file, no preferred settings, and only the global rules. */
export const untitledTitle: SessionTitle = {
  key: null,
  displayTitle: null,
  description: null,
  providerId: null,
  instructions: null,
  toolsets: [],
  preferredSettings: null,
  permission: null,
}

/** A title file's state as `titles.list` reports it. */
export type TitleFileState =
  | { readonly state: "present" }
  | { readonly state: "absent" }
  | { readonly state: "refused"; readonly reason: string }

/** A title as `titles.list` reports it. */
export interface TitleListing {
  readonly key: string
  readonly title: string
  readonly description: string | null
  readonly preferredSettings: PreferredSettings | null
  readonly titleFile: TitleFileState
  readonly builtin: boolean
  readonly providerId: string | null
  readonly toolsets: ReadonlyArray<string>
}

interface LiveClientTitle {
  readonly key: string
  readonly title: string
  readonly description: string
  readonly instructions: string
  readonly toolsets: ReadonlyArray<string>
  readonly providerId: string
  readonly connectionId: string
}

/** The configured and dynamically registered titles, the default title, and their title files in `titlesDir`. */
export class TitleRegistry {
  /** Live client-registered titles keyed by title key. */
  private readonly clientTitles = new Map<string, LiveClientTitle>()
  /** Active connection id currently owning each providerId's titles. */
  private readonly providerConnection = new Map<string, string>()

  constructor(
    private readonly titles: Titles,
    readonly defaultTitle: string | null,
    readonly titlesDir: string,
  ) {}

  /** Whether `key` is a configured or live client-registered title. */
  has(key: string) {
    return key !== UNTITLED_TITLE && (Object.hasOwn(this.titles, key) || this.clientTitles.has(key))
  }

  /**
   * Registers or replaces all live titles owned by `providerId` on `connectionId`.
   * Supersedes any stale connection for `providerId`, refuses `untitled`, invalid keys/descriptions,
   * and collisions with another active `providerId`.
   */
  registerClientTitles(
    providerId: string,
    connectionId: string,
    registrations: ReadonlyArray<ClientTitleRegistration>,
  ): ReadonlyArray<string> {
    const span = startSpan("ashe_agent.client.operation", { "ashe_agent.client.operation": "register_titles" })
    let spanEnded = false
    try {
      const cleanProvider = providerId.trim()
      if (cleanProvider === "") {
        throw new ProtocolError({ code: ErrorCode.invalidInput, message: "providerId must be non-empty" })
      }
      const seen = new Set<string>()
      const validated: Array<LiveClientTitle> = []
      for (const entry of registrations) {
        if (entry.key === UNTITLED_TITLE || !isTitle(entry.key)) {
          throw new ProtocolError({
            code: ErrorCode.invalidInput,
            message: `invalid title key ${JSON.stringify(entry.key)}`,
          })
        }
        if (seen.has(entry.key)) {
          throw new ProtocolError({
            code: ErrorCode.invalidInput,
            message: `duplicate title key ${JSON.stringify(entry.key)}`,
          })
        }
        seen.add(entry.key)
        const title = entry.title.trim()
        if (title === "") {
          throw new ProtocolError({
            code: ErrorCode.invalidInput,
            message: `title display label for ${JSON.stringify(entry.key)} must be non-empty`,
          })
        }
        if ([...entry.description].length > TITLE_DESCRIPTION_MAX_LENGTH) {
          throw new ProtocolError({
            code: ErrorCode.invalidInput,
            message: `description for title ${JSON.stringify(entry.key)} exceeds ${TITLE_DESCRIPTION_MAX_LENGTH} characters`,
          })
        }
        const toolsets: Array<string> = []
        const seenToolsets = new Set<string>()
        for (const ts of entry.toolsets) {
          const cleanTs = ts.trim()
          if (cleanTs === "") {
            throw new ProtocolError({
              code: ErrorCode.invalidInput,
              message: `toolset name on title ${JSON.stringify(entry.key)} must be non-empty`,
            })
          }
          if (!seenToolsets.has(cleanTs)) {
            seenToolsets.add(cleanTs)
            toolsets.push(cleanTs)
          }
        }
        const existing = this.clientTitles.get(entry.key)
        if (existing !== undefined && existing.providerId !== cleanProvider) {
          endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "client_provider_conflict")
          spanEnded = true
          throw new ProtocolError({
            code: ErrorCode.conflict,
            message: `title ${JSON.stringify(entry.key)} is already registered by provider ${existing.providerId}`,
          })
        }
        validated.push({
          key: entry.key,
          title,
          description: entry.description,
          instructions: entry.instructions,
          toolsets,
          providerId: cleanProvider,
          connectionId,
        })
      }

      // Replace all titles previously owned by cleanProvider (superseding any stale socket immediately).
      for (const [key, current] of [...this.clientTitles.entries()]) {
        if (current.providerId === cleanProvider) this.clientTitles.delete(key)
      }
      if (validated.length === 0) {
        this.providerConnection.delete(cleanProvider)
      } else {
        this.providerConnection.set(cleanProvider, connectionId)
        for (const item of validated) {
          this.clientTitles.set(item.key, item)
        }
      }
      endSpan(span, { "ashe_agent.client.outcome": "ok" })
      spanEnded = true
      return validated.map((item) => item.key)
    } catch (error) {
      if (!spanEnded) {
        if (error instanceof ProtocolError && error.error.code === ErrorCode.invalidInput) {
          endSpan(span, { "ashe_agent.client.outcome": "invalid" }, "invalid_input")
        } else if (error instanceof ProtocolError && error.error.code === ErrorCode.conflict) {
          endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "conflict")
        } else {
          endSpan(span, { "ashe_agent.client.outcome": "failed" }, "internal")
        }
      }
      throw error
    }
  }

  /** Removes live titles owned by `connectionId` without affecting newer connections that superseded it. */
  unregisterConnection(connectionId: string) {
    for (const [key, entry] of [...this.clientTitles.entries()]) {
      if (entry.connectionId === connectionId) this.clientTitles.delete(key)
    }
    for (const [providerId, ownerConnectionId] of [...this.providerConnection.entries()]) {
      if (ownerConnectionId === connectionId) this.providerConnection.delete(providerId)
    }
  }

  /** Returns the server-owned `inputs.titles[key]` entry when present, else null. */
  serverEntry(key: string) {
    return key !== UNTITLED_TITLE && Object.hasOwn(this.titles, key) ? this.titles[key]! : null
  }

  /**
   * The title a new session runs with: `key`, else the default title, else
   * untitled; null for a key that is neither configured nor live client-registered.
   * Server `inputs.titles[key]` merges `permission` and `preferredSettings` onto a
   * client-registered title while keeping client `title`/`description`/`instructions`/`toolsets`.
   */
  resolve(key: string | null): SessionTitle | null {
    const chosen = key ?? this.defaultTitle
    if (chosen === null) return untitledTitle
    if (!this.has(chosen)) return null
    const server = this.serverEntry(chosen)
    const client = this.clientTitles.get(chosen)
    return {
      key: chosen,
      displayTitle: client?.title ?? displayTitle(chosen),
      description: client?.description ?? null,
      providerId: client?.providerId ?? null,
      instructions: client?.instructions ?? null,
      toolsets: client ? [...client.toolsets] : [],
      preferredSettings: server?.preferredSettings ?? null,
      permission: server?.permission ?? null,
    }
  }

  /** The title file of `key`, read now, or unchanged when its metadata equals `unchangedFrom`. */
  titleFile(key: string, unchangedFrom?: FileMetadata): TitleFile {
    return readTitleFile(this.titlesDir, key, unchangedFrom)
  }

  /** Every configured and live client-registered title with merged server settings and `<titlesDir>/<key>.md` description overrides. */
  list(): ReadonlyArray<TitleListing> {
    const keys: Array<string> = []
    const seen = new Set<string>()
    for (const key of Object.keys(this.titles)) {
      if (key !== UNTITLED_TITLE && !seen.has(key)) {
        seen.add(key)
        keys.push(key)
      }
    }
    for (const key of this.clientTitles.keys()) {
      if (key !== UNTITLED_TITLE && !seen.has(key)) {
        seen.add(key)
        keys.push(key)
      }
    }
    return keys.map((key) => {
      const server = this.serverEntry(key)
      const client = this.clientTitles.get(key)
      const file = this.titleFile(key)
      return {
        key,
        title: client?.title ?? displayTitle(key),
        description: file.state === "present" ? (file.description ?? client?.description ?? null) : (client?.description ?? null),
        preferredSettings: server?.preferredSettings ?? null,
        titleFile:
          file.state === "refused"
            ? { state: "refused", reason: file.reason }
            : { state: file.state === "absent" ? "absent" : "present" },
        builtin: client === undefined,
        providerId: client?.providerId ?? null,
        toolsets: client ? [...client.toolsets] : [],
      }
    })
  }
}
