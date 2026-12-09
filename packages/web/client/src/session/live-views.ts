import type {
  AgentToolOutcome,
  MessageSender,
  SemanticDeveloperComponent,
  SemanticEntry,
  SemanticPageEntry,
} from "@ashe-agent/protocol"
import type {
  AgentPart,
  AgentTurnItem,
  EmbeddedImageRef,
  Item,
  ReasoningPart,
  SessionProjection,
  TextPart,
  ToolPart,
  UserAttachmentRef,
  UserItem,
} from "./projection.ts"

export type DeveloperComponentKind = "seed" | "notification" | "state"

export const DEVELOPER_COMPONENT_KINDS: ReadonlyArray<DeveloperComponentKind> = [
  "seed",
  "notification",
  "state",
]

export const normalizeDeveloperComponentKind = (
  type: SemanticDeveloperComponent["type"] | undefined,
): DeveloperComponentKind => {
  if (type === "seed" || type === "notification" || type === "state") return type
  return "state"
}

export const developerEntryComponentKind = (
  entry: Extract<SemanticEntry, { kind: "developer-message" }>,
): DeveloperComponentKind => normalizeDeveloperComponentKind(entry.components[0]?.type)

export type SessionViewEntry = {
  readonly item: SemanticPageEntry
  /** Constituent entries when adjoining developer components merge into one `<developer>` block. */
  readonly mergedItems?: ReadonlyArray<SemanticPageEntry>
  /** True when synthesized from live streaming projection events before semantic commitment. */
  readonly live: boolean
  /**
   * Stable anchor id for pin-at-top on user-role components (developer, human user, external agent)
   * that stays consistent as a live turn transitions to committed semantic entries.
   */
  readonly pinAnchor: string | null
}

/** Joins one `<developer>` block's components into its unified body text without repeating existing `#` headings. */
export const formatDeveloperMessageText = (
  components: ReadonlyArray<{ readonly heading: string; readonly text: string }>,
): string =>
  components
    .map((component) => {
      const text = component.text.trim()
      const heading = component.heading.trim()
      if (text === "") return heading === "" ? "" : `# ${heading}`
      if (heading === "" || /^#\s/.test(text)) return text
      return `# ${heading}\n\n${text}`
    })
    .filter((part) => part !== "")
    .join("\n\n")

const DEFAULT_HUMAN_SENDER: MessageSender = { kind: "login", loginId: "owner" }

const parseToolArgs = (argsText: string): unknown => {
  const trimmed = argsText.trim()
  if (trimmed === "") return {}
  try {
    return JSON.parse(trimmed)
  } catch {
    return trimmed
  }
}

const userPartsFromEntry = (
  entry: Extract<SemanticEntry, { kind: "user-message" }>,
): {
  readonly text: string
  readonly attachmentNames: ReadonlyArray<string>
  readonly attachments: ReadonlyArray<UserAttachmentRef>
} => {
  const textParts: Array<string> = []
  const attachmentNames: Array<string> = []
  const attachments: Array<UserAttachmentRef> = []
  for (const part of entry.parts) {
    if (part.kind === "text" && part.text !== "") textParts.push(part.text)
    else if (part.kind === "attachment") {
      attachmentNames.push(part.name)
      attachments.push({
        attachmentId: part.attachmentId,
        contentId: part.content.contentId,
        representationId: part.content.representationId,
        name: part.name,
        mediaType: part.content.mediaType,
      })
    }
  }
  return { text: textParts.join("\n"), attachmentNames, attachments }
}

const agentTextFromEntry = (entry: Extract<SemanticEntry, { kind: "agent-message" }>): string =>
  entry.parts
    .filter((part): part is Extract<(typeof entry.parts)[number], { kind: "text" }> => part.kind === "text")
    .map((part) => part.text)
    .join("")

/**
 * Combines tail-loaded canonical semantic entries with live `SessionProjection` items
 * so ChatView renders both committed history (loaded O(1) from the tail) and actively
 * streaming turns, questions, and permissions without replaying the full event log.
 */
export const buildChatProjection = (
  semanticEntries: ReadonlyArray<SemanticPageEntry> | undefined,
  projection: SessionProjection,
): SessionProjection => {
  if (semanticEntries === undefined || semanticEntries.length === 0) return projection

  const items: Array<Item> = []
  const committedTurnIds = new Set<string>()
  const committedModelCallIds = new Set<string>()
  const committedUserEntryIds = new Set<string>()
  const committedUserTurnIds = new Set<string>()

  let pendingUserGroup: {
    readonly turnId: string | null
    readonly id: string
    readonly seq: number
    readonly timestamp: number
    readonly messages: Array<UserItem["messages"][number]>
  } | null = null

  const flushUserGroup = () => {
    if (pendingUserGroup === null) return
    items.push({
      kind: "user",
      id: pendingUserGroup.id,
      seq: pendingUserGroup.seq,
      timestamp: pendingUserGroup.timestamp,
      messages: pendingUserGroup.messages,
      runId: pendingUserGroup.turnId,
    })
    pendingUserGroup = null
  }

  for (const pageItem of semanticEntries) {
    const entry = pageItem.entry
    if (entry.turnId !== null) committedTurnIds.add(entry.turnId)

    if (entry.kind === "user-message") {
      committedUserEntryIds.add(entry.id)
      if (entry.turnId !== null) committedUserTurnIds.add(entry.turnId)
      const extracted = userPartsFromEntry(entry)
      const text = pageItem.body !== null && entry.parts.length === 0
        ? `[Large message (${Math.round(pageItem.body.byteLength / 1024)} KB) — open Session view for full content]`
        : extracted.text
      const msg: UserItem["messages"][number] = {
        id: entry.inputId ?? entry.id,
        text,
        mode: "steer",
        sender: entry.sender ?? DEFAULT_HUMAN_SENDER,
        timestamp: entry.createdAt,
        ...(extracted.attachmentNames.length === 0 ? {} : { attachmentNames: extracted.attachmentNames }),
        ...(extracted.attachments.length === 0 ? {} : { attachments: extracted.attachments }),
      }
      if (pendingUserGroup !== null && entry.turnId !== null && pendingUserGroup.turnId === entry.turnId) {
        pendingUserGroup.messages.push(msg)
      } else {
        flushUserGroup()
        pendingUserGroup = {
          turnId: entry.turnId,
          id: entry.turnId ?? entry.id,
          seq: entry.position,
          timestamp: entry.createdAt,
          messages: [msg],
        }
      }
      continue
    }

    flushUserGroup()

    if (entry.kind === "agent-message") {
      if (entry.modelCallId !== null) committedModelCallIds.add(entry.modelCallId)
      const text = agentTextFromEntry(entry)
      const embeddedImages: Array<EmbeddedImageRef> = []
      for (const mediaPart of entry.parts) {
        if (mediaPart.kind === "media" && mediaPart.source !== undefined) {
          embeddedImages.push({
            source: mediaPart.source,
            name: mediaPart.name,
            content: mediaPart.content,
            referenceId: mediaPart.referenceId ?? entry.id,
            ...(mediaPart.metadata === undefined ? {} : { metadata: mediaPart.metadata }),
          })
        }
      }
      if (text.trim() === "" && embeddedImages.length === 0 && pageItem.body === null) continue
      const part: TextPart = {
        type: "text",
        id: entry.id,
        modelCallId: entry.modelCallId ?? entry.id,
        text: pageItem.body !== null && text === ""
          ? `[Large response (${Math.round(pageItem.body.byteLength / 1024)} KB) — open Session view for full content]`
          : text,
        ...(embeddedImages.length === 0 ? {} : { embeddedImages }),
      }
      const turnId = entry.turnId ?? entry.id
      const prev = items.at(-1)
      if (prev !== undefined && prev.kind === "agent" && prev.runId === turnId) {
        items[items.length - 1] = { ...prev, parts: [...prev.parts, part] }
      } else {
        items.push({
          kind: "agent",
          id: `sem:${turnId}:${entry.position}`,
          seq: entry.position,
          timestamp: entry.createdAt,
          runId: turnId,
          parts: [part],
          status: projection.runId === turnId ? "running" : "finished",
          error: null,
        })
      }
    }
  }
  flushUserGroup()

  // Overlay any live projection items that are not yet reflected in committed semanticEntries.
  for (const item of projection.items) {
    if (item.kind === "user") {
      const covered =
        (item.runId !== null && committedUserTurnIds.has(item.runId)) ||
        item.messages.every((message) => committedUserEntryIds.has(message.id))
      if (!covered) items.push(item)
      continue
    }
    if (item.kind === "agent") {
      const uncommittedParts = item.parts.filter(
        (part) => part.type === "text" && !committedModelCallIds.has(part.modelCallId),
      )
      if (uncommittedParts.length === 0) continue
      const prev = items.at(-1)
      if (prev !== undefined && prev.kind === "agent" && prev.runId === item.runId) {
        items[items.length - 1] = {
          ...prev,
          parts: [...prev.parts, ...uncommittedParts],
          status: item.status,
          error: item.error ?? prev.error,
        }
      } else {
        items.push({ ...item, parts: uncommittedParts })
      }
      continue
    }
    if (item.kind === "questions" && item.open) {
      items.push(item)
    }
  }

  return { ...projection, items }
}

export type PendingRewindOverlay = {
  readonly sessionId: string
  readonly targetRunId: string
  readonly baseLastSeq: number
  /** Count of user items strictly preceding `targetRunId` when rewind began. */
  readonly keptUserCount: number
  /** Continuity user item rendered after `SESSION_REWOUND` removes `targetRunId` until rerun input arrives. */
  readonly placeholder: UserItem
}

/** Captures the rewound user item so ChatView keeps it mounted without a layout flash until the rerun arrives. */
export const createPendingRewindOverlay = (
  sessionId: string,
  projection: SessionProjection | undefined,
  item: UserItem,
  editedText?: string,
): PendingRewindOverlay | null => {
  if (item.runId === null) return null
  let keptUserCount = 0
  if (projection !== undefined) {
    for (const candidate of projection.items) {
      if (candidate.kind !== "user") continue
      if (candidate.runId === item.runId) break
      keptUserCount += 1
    }
  }
  const firstMessage = item.messages[0]
  const attachmentNames = item.messages.flatMap((message) => message.attachmentNames ?? [])
  const attachments = item.messages.flatMap((message) => message.attachments ?? [])
  const placeholder: UserItem =
    editedText === undefined
      ? { ...item, runId: null }
      : {
          ...item,
          runId: null,
          messages: [
            {
              id: firstMessage?.id ?? item.id,
              text: editedText,
              mode: firstMessage?.mode ?? "steer",
              sender: firstMessage?.sender ?? DEFAULT_HUMAN_SENDER,
              ...(firstMessage?.timestamp === undefined ? {} : { timestamp: firstMessage.timestamp }),
              ...(attachmentNames.length === 0 ? {} : { attachmentNames }),
              ...(attachments.length === 0 ? {} : { attachments }),
            },
          ],
        }
  return {
    sessionId,
    targetRunId: item.runId,
    baseLastSeq: projection?.lastSeq ?? 0,
    keptUserCount,
    placeholder,
  }
}

/**
 * Optimistically truncates from `targetRunId` onward as soon as a rewind/edit begins,
 * and keeps the rewound user item mounted between `SESSION_REWOUND` and rerun `INPUT_RECEIVED`.
 */
export const applyPendingRewindOverlay = (
  projection: SessionProjection,
  pendingRewind: PendingRewindOverlay | null,
): {
  readonly projection: SessionProjection
  readonly placeholderActive: boolean
  readonly completed: boolean
} => {
  if (pendingRewind === null || pendingRewind.sessionId !== projection.sessionId) {
    return { projection, placeholderActive: false, completed: false }
  }
  let userCount = 0
  let targetIndex = -1
  for (let i = 0; i < projection.items.length; i++) {
    const item = projection.items[i]
    if (item === undefined || item.kind !== "user") continue
    userCount += 1
    if (item.runId === pendingRewind.targetRunId) {
      targetIndex = i
      break
    }
  }
  if (targetIndex >= 0) {
    return {
      projection: {
        ...projection,
        items: [...projection.items.slice(0, targetIndex), pendingRewind.placeholder],
      },
      placeholderActive: true,
      completed: false,
    }
  }
  if (userCount > pendingRewind.keptUserCount) {
    return { projection, placeholderActive: false, completed: true }
  }
  return {
    projection: { ...projection, items: [...projection.items, pendingRewind.placeholder] },
    placeholderActive: true,
    completed: false,
  }
}

/**
 * Computes a stable pin-at-top anchor key for user-role semantic entries
 * (`developer-message` and `user-message`, both human and external peer agent).
 */
export const sessionPinAnchorForEntry = (entry: SemanticEntry): string | null => {
  if (entry.kind === "user-message") {
    return entry.turnId !== null ? `turn:${entry.turnId}:user` : `entry:${entry.id}`
  }
  if (entry.kind === "developer-message") {
    return entry.turnId !== null ? `turn:${entry.turnId}:developer` : `entry:${entry.id}`
  }
  return null
}

const splitSessionDeveloperEntry = (next: SessionViewEntry): ReadonlyArray<SessionViewEntry> => {
  const { entry } = next.item
  if (entry.kind !== "developer-message" || entry.components.length <= 1) return [next]
  const runs: Array<{
    readonly kind: DeveloperComponentKind
    readonly components: Array<SemanticDeveloperComponent>
  }> = []
  for (const component of entry.components) {
    const kind = normalizeDeveloperComponentKind(component.type)
    const prev = runs.at(-1)
    if (prev !== undefined && prev.kind === kind) {
      prev.components.push(component)
    } else {
      runs.push({ kind, components: [component] })
    }
  }
  if (runs.length <= 1) return [next]
  const sourceItems = next.mergedItems ?? [next.item]
  return runs.map((run, index) => ({
    item: {
      entry: {
        ...entry,
        id: index === 0 ? entry.id : `${entry.id}:${run.kind}:${index}`,
        components: run.components,
      },
      body: null,
    },
    mergedItems: sourceItems,
    live: next.live,
    pinAnchor: next.pinAnchor,
  }))
}

const pushSessionEntry = (list: Array<SessionViewEntry>, next: SessionViewEntry) => {
  for (const piece of splitSessionDeveloperEntry(next)) {
    const prev = list.at(-1)
    if (
      prev !== undefined &&
      prev.item.entry.kind === "developer-message" &&
      piece.item.entry.kind === "developer-message" &&
      prev.item.entry.ownership.kind === piece.item.entry.ownership.kind &&
      developerEntryComponentKind(prev.item.entry) === developerEntryComponentKind(piece.item.entry) &&
      (prev.item.entry.turnId === piece.item.entry.turnId || prev.item.entry.turnId === null)
    ) {
      const prevItems = prev.mergedItems ?? [prev.item]
      const nextItems = piece.mergedItems ?? [piece.item]
      const prevEntry = prev.item.entry
      const nextEntry = piece.item.entry
      const mergedEntry: SemanticEntry = {
        ...prevEntry,
        turnId: nextEntry.turnId ?? prevEntry.turnId,
        createdAt: prevEntry.createdAt > 0 ? prevEntry.createdAt : nextEntry.createdAt,
        components: [...prevEntry.components, ...nextEntry.components],
      }
      list[list.length - 1] = {
        item: { entry: mergedEntry, body: null },
        mergedItems: [...prevItems, ...nextItems],
        live: prev.live || piece.live,
        pinAnchor: nextEntry.turnId !== null ? piece.pinAnchor : (prev.pinAnchor ?? piece.pinAnchor),
      }
      continue
    }
    list.push(piece)
  }
}

/**
 * Merges canonical committed `semanticEntries` with live streaming events from `projection`
 * so SessionView streams developer messages, user/peer messages, thoughts, agent messages,
 * and tool calls in real time just like ChatView, then seamlessly hands off on commit.
 * Adjoining developer components sharing a component type (`seed`, `notification`, `state`)
 * merge into one entry, while mixed types split into separate per-type blocks.
 */
export const buildSessionEntries = (
  semanticEntries: ReadonlyArray<SemanticPageEntry>,
  projection: SessionProjection | undefined,
): ReadonlyArray<SessionViewEntry> => {
  const result: Array<SessionViewEntry> = []
  if (projection === undefined) {
    for (const item of semanticEntries) {
      pushSessionEntry(result, { item, live: false, pinAnchor: sessionPinAnchorForEntry(item.entry) })
    }
    return result
  }

  const liveToolsByKey = new Map<string, ToolPart>()
  for (const item of projection.items) {
    if (item.kind !== "agent") continue
    for (const part of item.parts) {
      if (part.type === "tool") {
        liveToolsByKey.set(`${part.modelCallId}:${part.id}`, part)
      }
    }
  }

  const committedUserTurns = new Set<string>()
  const committedDevTurns = new Set<string>()
  const committedThoughtCalls = new Set<string>()
  const committedMessageCalls = new Set<string>()
  const committedToolKeys = new Set<string>()

  for (const pageItem of semanticEntries) {
    let resolvedItem = pageItem
    const entry = pageItem.entry
    if (entry.kind === "user-message" && entry.turnId !== null) committedUserTurns.add(entry.turnId)
    else if (entry.kind === "developer-message" && entry.turnId !== null) committedDevTurns.add(entry.turnId)
    else if (entry.kind === "agent-thought" && entry.modelCallId !== null) committedThoughtCalls.add(entry.modelCallId)
    else if (entry.kind === "agent-message" && entry.modelCallId !== null) committedMessageCalls.add(entry.modelCallId)
    else if (entry.kind === "agent-tool") {
      const key = `${entry.tool.modelCallId ?? ""}:${entry.tool.providerCallId ?? entry.tool.id}`
      committedToolKeys.add(key)
      // If the committed tool entry has no settled result yet, overlay any live result immediately.
      if (entry.tool.outcome === null) {
        const liveTool = liveToolsByKey.get(key)
        if (liveTool !== undefined && liveTool.result !== null) {
          resolvedItem = {
            ...pageItem,
            entry: {
              ...entry,
              tool: {
                ...entry.tool,
                outcome: liveTool.result.outcome as AgentToolOutcome,
                result: {
                  content: [{ id: `${entry.id}:live-result`, kind: "text", text: liveTool.result.content }],
                  structured: null,
                },
              },
            },
          }
        }
      }
    }

    pushSessionEntry(result, {
      item: resolvedItem,
      live: false,
      pinAnchor: sessionPinAnchorForEntry(resolvedItem.entry),
    })
  }

  const activeTurnId = projection.runId
  const authorship = {
    sessionId: projection.sessionId,
    title: projection.activeSelection?.title ?? projection.title,
    model: {
      id: projection.activeSelection?.model.id ?? projection.model,
      temperature: projection.activeSelection?.model.temperature ?? projection.temperature,
      reasoningEffort: projection.activeSelection?.model.reasoningEffort ?? projection.reasoningEffort,
    },
  }
  let syntheticPos = (semanticEntries.at(-1)?.entry.position ?? 0) + 1

  const shouldShowLiveTurn = (turnId: string | null): boolean =>
    turnId === null || turnId === activeTurnId || (activeTurnId === null && semanticEntries.length === 0)

  for (const item of projection.items) {
    if (item.kind === "developer") {
      if (!shouldShowLiveTurn(item.runId) || committedDevTurns.has(item.runId)) continue
      const entry: SemanticEntry = {
        id: `live:${item.id}`,
        contentId: `live:${item.id}`,
        position: syntheticPos++,
        turnId: item.runId,
        authorship,
        ownership: { kind: "local" },
        createdAt: Date.now(),
        kind: "developer-message",
        components: item.components.map((component, index) => ({
          id: `live:${item.id}:${index}`,
          type: component.type,
          heading: component.heading,
          text: component.text,
        })),
      }
      pushSessionEntry(result, {
        item: { entry, body: null },
        live: true,
        pinAnchor: `turn:${item.runId}:developer`,
      })
      continue
    }

    if (item.kind === "user") {
      if (item.runId !== null && committedUserTurns.has(item.runId)) continue
      if (item.runId !== null && !shouldShowLiveTurn(item.runId)) continue
      for (const message of item.messages) {
        const entry: SemanticEntry = {
          id: `live:user:${message.id}`,
          contentId: `live:user:${message.id}`,
          position: syntheticPos++,
          turnId: item.runId,
          authorship,
          ownership: { kind: "local" },
          createdAt: message.timestamp ?? item.timestamp ?? 0,
          kind: "user-message",
          sender: message.sender,
          parts: [
            ...(message.text === "" ? [] : [{ kind: "text" as const, text: message.text }]),
            ...(message.attachments ?? []).map((attachment) => ({
              kind: "attachment" as const,
              attachmentId: attachment.attachmentId,
              name: attachment.name,
              content: {
                contentId: attachment.contentId,
                representationId: attachment.representationId,
                mediaType: attachment.mediaType,
                digest: attachment.contentId,
                transformation: null,
              },
            })),
          ],
        }
        result.push({
          item: { entry, body: null },
          live: true,
          pinAnchor: item.runId !== null ? `turn:${item.runId}:user` : `input:${message.id}`,
        })
      }
      continue
    }

    if (item.kind === "agent") {
      if (!shouldShowLiveTurn(item.runId) && !item.parts.some((part) => projection.streams[part.modelCallId] !== undefined)) {
        continue
      }
      for (const part of item.parts) {
        const isStreamingCall = projection.streams[part.modelCallId] !== undefined
        if (part.type === "reasoning") {
          if (committedThoughtCalls.has(part.modelCallId) || part.text.trim() === "") continue
          if (!isStreamingCall && item.runId !== activeTurnId) continue
          const entry: SemanticEntry = {
            id: `live:thought:${part.modelCallId}:${part.id}`,
            contentId: `live:thought:${part.modelCallId}:${part.id}`,
            position: syntheticPos++,
            turnId: item.runId,
            authorship,
            ownership: { kind: "local" },
            createdAt: item.timestamp ?? 0,
            kind: "agent-thought",
            modelCallId: part.modelCallId,
            text: part.text,
          }
          result.push({ item: { entry, body: null }, live: true, pinAnchor: null })
        } else if (part.type === "text") {
          if (committedMessageCalls.has(part.modelCallId) || part.text.trim() === "") continue
          if (!isStreamingCall && item.runId !== activeTurnId) continue
          const entry: SemanticEntry = {
            id: `live:text:${part.modelCallId}:${part.id}`,
            contentId: `live:text:${part.modelCallId}:${part.id}`,
            position: syntheticPos++,
            turnId: item.runId,
            authorship,
            ownership: { kind: "local" },
            createdAt: item.timestamp ?? 0,
            kind: "agent-message",
            modelCallId: part.modelCallId,
            parts: [{ kind: "text", text: part.text }],
          }
          result.push({ item: { entry, body: null }, live: true, pinAnchor: null })
        } else if (part.type === "tool") {
          const key = `${part.modelCallId}:${part.id}`
          if (committedToolKeys.has(key)) continue
          if (!isStreamingCall && item.runId !== activeTurnId) continue
          const entry: SemanticEntry = {
            id: `live:tool:${part.modelCallId}:${part.id}`,
            contentId: `live:tool:${part.modelCallId}:${part.id}`,
            position: syntheticPos++,
            turnId: item.runId,
            authorship,
            ownership: { kind: "local" },
            createdAt: item.timestamp ?? 0,
            kind: "agent-tool",
            tool: {
              id: `live:tool:${part.id}`,
              kind: "agent-tool",
              modelCallId: part.modelCallId,
              providerCallId: part.id,
              parentInvocationId: null,
              name: part.name,
              arguments: {
                id: `live:args:${part.id}`,
                kind: "structured",
                value: parseToolArgs(part.argsText),
              },
              startedAt: part.started ? (item.timestamp ?? 0) : null,
              settledAt: part.result !== null ? Date.now() : null,
              outcome: part.result === null ? null : (part.result.outcome as AgentToolOutcome),
              result:
                part.result === null
                  ? null
                  : {
                      content: [{ id: `live:res:${part.id}`, kind: "text", text: part.result.content }],
                      structured: null,
                    },
              captures: [],
            },
          }
          result.push({ item: { entry, body: null }, live: true, pinAnchor: null })
        }
      }
    }
  }

  return result
}

/**
 * Finds the latest thought and newer tool call across both live projection
 * and tail-loaded semantic entries (for idle tail-hydrated sessions).
 */
export const findLatestActivity = (
  projection: SessionProjection | undefined,
  semanticEntries?: ReadonlyArray<SemanticPageEntry>,
): { readonly thought: ReasoningPart | null; readonly tool: ToolPart | null } => {
  let thought: ReasoningPart | null = null
  let tool: ToolPart | null = null

  if (projection !== undefined) {
    for (let i = projection.items.length - 1; i >= 0; i--) {
      const item = projection.items[i]
      if (item === undefined || item.kind !== "agent") continue
      for (let j = item.parts.length - 1; j >= 0; j--) {
        const part: AgentPart | undefined = item.parts[j]
        if (part === undefined) continue
        if (part.type === "reasoning" && part.text.trim() !== "") {
          thought = part
          return { thought, tool }
        }
        if (tool === null && part.type === "tool") {
          tool = part
        }
      }
    }
  }

  if (semanticEntries !== undefined && semanticEntries.length > 0) {
    for (let i = semanticEntries.length - 1; i >= 0; i--) {
      const entry = semanticEntries[i]?.entry
      if (entry === undefined) continue
      if (entry.kind === "agent-thought" && entry.text.trim() !== "") {
        thought = {
          type: "reasoning",
          id: entry.id,
          modelCallId: entry.modelCallId ?? entry.id,
          text: entry.text,
        }
        return { thought, tool }
      }
      if (tool === null && entry.kind === "agent-tool") {
        tool = {
          type: "tool",
          id: entry.tool.providerCallId ?? entry.tool.id,
          modelCallId: entry.tool.modelCallId ?? entry.id,
          name: entry.tool.name,
          argsText:
            typeof entry.tool.arguments.value === "string"
              ? entry.tool.arguments.value
              : JSON.stringify(entry.tool.arguments.value ?? {}),
          started: entry.tool.startedAt !== null,
          result:
            entry.tool.outcome === null
              ? null
              : {
                  content:
                    entry.tool.result?.content
                      .filter((part): part is Extract<(typeof part), { kind: "text" }> => part.kind === "text")
                      .map((part) => part.text)
                      .join("\n") ?? "",
                  outcome: entry.tool.outcome,
                },
          programCalls: [],
        }
      }
    }
  }

  return { thought, tool }
}
