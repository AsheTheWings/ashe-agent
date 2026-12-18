import {
  UNTITLED_TITLE,
  type SessionItem,
  type SessionTitleView,
  type Title,
  type TitleInstructions,
  type Turn,
} from "@ashe-agent/protocol"
import type { SessionTitle } from "../titles/registry.ts"
import { InstructionsUnreadable } from "../titles/setup.ts"
import { displayTitle } from "../titles/titles.ts"
import type { ContentReferences } from "../content/retention.ts"
import type { Permission } from "../inputs/shapes.ts"
import { compileRules, resolveEffectiveRules } from "../permissions/rules.ts"
import type { Conversation } from "./conversation.ts"
import { conflict, effectiveSelection, invalid, notFound, turnOutcome } from "./hub-helpers.ts"
import type { SessionRecord, SessionStore } from "./store.ts"

export interface SessionQueryDeps {
  readonly store: SessionStore
  readonly conversation: Conversation
  readonly contentReferences: ContentReferences
  readonly session: (sessionId: string) => SessionRecord
  readonly titles: () => { readonly titles: ReadonlyArray<Title>; readonly defaultTitle: string | null }
  readonly configuredTitle: (key: string, sessionId?: string) => SessionTitle | null
  readonly titleFileDescription?: (key: string) => string | null
  readonly readUserInstructions: (title: SessionTitle) => { readonly source: "title" | "global"; readonly text: string } | "unchanged" | null
  readonly explicitAskPermissions?: () => ReadonlyArray<string>
  readonly basePermission: Permission | undefined
  readonly home: string
}

/** Read-only projections and inspection queries over persisted session state. */
export class SessionQueries {
  constructor(private readonly deps: SessionQueryDeps) {}

  /** One bounded, revision-bound page of canonical committed conversation items. */
  itemsList(
    sessionId: string,
    options: {
      readonly revision?: string | undefined
      readonly cursor?: string | undefined
      readonly direction?: "forward" | "backward" | undefined
      readonly limit?: number | undefined
      readonly includeContext?: boolean | undefined
    } = {},
  ): { readonly revision: string; readonly items: ReadonlyArray<SessionItem>; readonly nextCursor: string | null } {
    this.deps.session(sessionId)
    const revision = this.deps.conversation.historyRevision(sessionId)
    if (options.cursor !== undefined && options.revision === undefined) {
      throw invalid("an items page cursor requires its revision")
    }
    if (options.revision !== undefined && options.revision !== revision) {
      throw conflict("the items page revision is stale; restart from the current revision")
    }
    const cursorNumber = (() => {
      if (options.cursor === undefined) return null
      const match = /^items:(\d+)$/.exec(options.cursor)
      if (match === null) throw invalid("the items page cursor is malformed")
      return Number(match[1])
    })()
    const direction = options.direction ?? "forward"
    const limit = options.limit ?? 50
    const { items, hasMore } = this.deps.store.conversation.sessionItemsPage(sessionId, {
      direction,
      cursorPosition: cursorNumber,
      limit,
      includeContext: options.includeContext ?? false,
    })
    const boundary = direction === "backward" ? items[0]?.position : items.at(-1)?.position
    return {
      revision,
      items: [...items],
      nextCursor: hasMore && boundary !== undefined ? `items:${boundary}` : null,
    }
  }

  /** One canonical committed conversation item by identity. */
  itemGet(sessionId: string, itemId: string): { readonly item: SessionItem } {
    this.deps.session(sessionId)
    const item = this.deps.store.conversation.sessionItem(sessionId, itemId)
    if (item === null) throw notFound(`retained item ${itemId}`)
    return { item }
  }

  /** One bounded, revision-bound page of immutable session turns. */
  turnsList(
    sessionId: string,
    options: {
      readonly revision?: string | undefined
      readonly cursor?: string | undefined
      readonly direction?: "forward" | "backward" | undefined
      readonly limit?: number | undefined
    } = {},
  ): { readonly revision: string; readonly turns: ReadonlyArray<Turn>; readonly nextCursor: string | null } {
    this.deps.session(sessionId)
    const revision = this.deps.conversation.historyRevision(sessionId)
    if (options.cursor !== undefined && options.revision === undefined) {
      throw invalid("a turns page cursor requires its revision")
    }
    if (options.revision !== undefined && options.revision !== revision) {
      throw conflict("the turns page revision is stale; restart from the current revision")
    }
    const cursorNumber = (() => {
      if (options.cursor === undefined) return null
      const match = /^turns:(\d+)$/.exec(options.cursor)
      if (match === null) throw invalid("the turns page cursor is malformed")
      return Number(match[1])
    })()
    const direction = options.direction ?? "forward"
    const limit = options.limit ?? 50
    const { items: page, hasMore } = this.deps.store.turnsPage(sessionId, {
      direction,
      cursorPosition: cursorNumber,
      limit,
    })
    const boundary = direction === "backward" ? page[0]?.position : page.at(-1)?.position
    return {
      revision,
      turns: page.map((turn) => ({
        id: turn.runId,
        position: turn.position,
        admittedAt: turn.startedAt,
        inputEntryIds: turn.membership.map((input) => input.inputId),
        userMessageIds: [...turn.userMessageIds],
        selection: effectiveSelection(
          turn.title,
          turn.model,
          turn.temperature,
          turn.reasoningEffort,
          turn.maxCheckpointWindowSize,
        ),
        selectionRevision: turn.selectionRevision,
        outcome: turnOutcome(turn.status),
        workflow: turn.contextWorkflowId !== null ? "context_management" : null,
      })),
      nextCursor: hasMore && boundary !== undefined ? `turns:${boundary}` : null,
    }
  }

  /** Lists all checkpoint windows of a session with snapshot counts and latest snapshot ids. */
  checkpointWindowsList(sessionId: string) {
    this.deps.session(sessionId)
    return {
      checkpointWindows: [...this.deps.store.conversation.checkpointWindowsList(sessionId)],
      latestSnapshotId: this.deps.conversation.latestSnapshotId(sessionId),
    }
  }

  /** One bounded page of checkpoint window snapshot summaries, optionally filtered to one checkpoint window. */
  checkpointWindowSnapshots(
    sessionId: string,
    options: {
      readonly checkpointWindowPosition?: number | undefined
      readonly cursor?: string | undefined
      readonly direction?: "forward" | "backward" | undefined
      readonly limit?: number | undefined
    },
  ) {
    this.deps.session(sessionId)
    const cursorNumber = (() => {
      if (options.cursor === undefined) return null
      const match = /^snapshots:(\d+)$/.exec(options.cursor)
      if (match === null) throw invalid("the checkpoint window snapshot cursor is malformed")
      return Number(match[1])
    })()
    const { items, nextOffset } = this.deps.store.conversation.checkpointWindowSnapshotsPage(sessionId, {
      checkpointWindowPosition: options.checkpointWindowPosition,
      direction: options.direction ?? "backward",
      cursorOffset: cursorNumber,
      limit: options.limit ?? 50,
    })
    return {
      items: [...items],
      nextCursor: nextOffset !== null ? `snapshots:${nextOffset}` : null,
      latestSnapshotId: this.deps.conversation.latestSnapshotId(sessionId),
    }
  }

  /** One full successful checkpoint window snapshot by snapshot identity or generating model call identity. */
  checkpointWindowSnapshot(sessionId: string, selector: { readonly snapshotId: string } | { readonly modelCallId: string }) {
    const snapshot =
      "snapshotId" in selector
        ? this.deps.store.conversation.checkpointWindowSnapshot(sessionId, selector.snapshotId)
        : this.deps.store.conversation.checkpointWindowSnapshotForCall(sessionId, selector.modelCallId)
    if (snapshot === null) {
      throw notFound(
        "snapshotId" in selector
          ? `retained checkpoint window snapshot ${selector.snapshotId}`
          : `retained checkpoint window snapshot for call ${selector.modelCallId}`,
      )
    }
    return { snapshot }
  }

  /** Configured instructions, effective permission rules, and grants for one title on a session. */
  titleView(sessionId: string, requestedTitle?: string): SessionTitleView {
    const session = this.deps.session(sessionId)
    const titleKey = requestedTitle ?? session.titleKey
    const listing = this.deps.titles().titles.find((candidate) => candidate.key === titleKey)
    const configured = this.deps.configuredTitle(titleKey, sessionId)
    const titlePermission = titleKey === session.titleKey ? session.permission : (configured?.permission ?? null)
    const titleRecord: SessionTitle =
      configured ?? {
        key: titleKey === UNTITLED_TITLE ? null : titleKey,
        preferredSettings: null,
        permission: titlePermission,
      }
    let instructions: TitleInstructions
    try {
      const read = this.deps.readUserInstructions(titleRecord)
      if (read === null || read === "unchanged") {
        instructions = { source: "none", text: null }
      } else {
        instructions = { source: read.source, text: read.text }
      }
    } catch (error) {
      if (error instanceof InstructionsUnreadable) {
        instructions = { source: "refused", text: null, reason: error.reason }
      } else {
        throw error
      }
    }
    const baseRules = [
      ...compileRules(this.deps.basePermission ?? {}, this.deps.home),
      ...(titlePermission === null ? [] : compileRules(titlePermission, this.deps.home)),
    ]
    const grants = this.deps.store.grantsForTitle(sessionId, titleKey)
    const fileDescription = titleKey === UNTITLED_TITLE ? null : (this.deps.titleFileDescription?.(titleKey) ?? null)
    const providerId = configured?.providerId ?? listing?.providerId ?? null
    const builtin = providerId === null
    const toolsets =
      configured?.providerId !== undefined && configured.providerId !== null
        ? (configured.toolsets ?? [])
        : (listing?.toolsets ?? [])
    return {
      title: titleKey,
      displayTitle: configured?.displayTitle ?? listing?.title ?? displayTitle(titleKey),
      description: fileDescription ?? configured?.description ?? listing?.description ?? null,
      preferredSettings: configured?.preferredSettings ?? listing?.preferredSettings ?? null,
      builtin,
      providerId,
      toolsets: [...toolsets],
      instructions,
      rules: [...resolveEffectiveRules(baseRules, grants, this.deps.explicitAskPermissions?.() ?? [])],
      grants: [...grants],
      hasGrants: grants.length > 0,
    }
  }

  /** Stored provider counts for the requested calls, never reconstructed estimates. */
  modelCallUsage(sessionId: string, modelCallIds: ReadonlyArray<string>) {
    this.deps.session(sessionId)
    return { usage: this.deps.conversation.providerUsage(sessionId, modelCallIds) }
  }

  /** A bounded chunk of an entry-owned retained capture. */
  retainedCapture(sessionId: string, entryId: string, contentId: string, offset: number, length: number) {
    this.deps.session(sessionId)
    const capture = this.deps.contentReferences.read(sessionId, entryId, contentId, offset, length)
    if (capture === null) throw notFound(`retained capture ${contentId}`)
    return {
      capture: {
        sessionId: capture.sessionId,
        entryId: capture.entryId,
        contentId: capture.contentId,
        name: capture.name,
        mediaType: capture.mediaType,
        byteLength: capture.byteLength,
        captureLossBytes: capture.captureLossBytes,
        offset: capture.offset,
        data: Buffer.from(capture.bytes).toString("base64"),
      },
    }
  }

  /** The durable result of one accepted history operation. */
  historyResult(sessionId: string, operationId: string) {
    this.deps.session(sessionId)
    const operation = this.deps.store.historyOperation(sessionId, operationId)
    if (operation === null) return { kind: "not_observed" as const, operationId }
    return operation.status === "succeeded" && operation.result !== null
      ? {
          kind: "observed" as const,
          operationId,
          action: operation.action,
          status: "succeeded" as const,
          result: operation.result,
        }
      : { kind: "unresolved" as const, operationId, action: operation.action }
  }
}
