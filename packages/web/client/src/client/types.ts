import type { SemanticEntry, SessionSummary, Title } from "@ashe-agent/protocol"
import {
  DEVELOPER_COMPONENT_KINDS,
  developerEntryComponentKind,
  normalizeDeveloperComponentKind,
  type DeveloperComponentKind,
} from "../session/live-views.ts"
import type { SessionProjection } from "../session/projection.ts"

export type ViewName = "chat" | "session" | "window-snapshots"

export const VIEWS: ReadonlyArray<{ readonly value: ViewName; readonly label: string; readonly description: string }> = [
  { value: "chat", label: "Chat", description: "Conversation with composer-docked questions and approvals" },
  { value: "session", label: "Session", description: "Canonical timeline with tools, thoughts, and provenance" },
  { value: "window-snapshots", label: "Window snapshots", description: "Checkpoint window snapshot, token breakdown, and usage" },
]

export const DROPDOWN_VIEWS: ReadonlyArray<{ readonly value: "chat" | "session"; readonly label: string; readonly description: string }> = [
  { value: "chat", label: "Chat", description: "Conversation with composer-docked questions and approvals" },
  { value: "session", label: "Session", description: "Canonical timeline with tools, thoughts, and provenance" },
]

export const isApplePlatform = (): boolean => {
  if (typeof navigator === "undefined") return false
  const platform =
    (navigator as Navigator & { readonly userAgentData?: { readonly platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent
  return /mac|iphone|ipad|ipod/i.test(platform)
}

export const formatAltShortcut = (key: string): string => (isApplePlatform() ? `⌥${key}` : `Alt+${key}`)

export const formatPrimaryShortcut = (key: string): string => (isApplePlatform() ? `⌘${key}` : `Ctrl+${key}`)

export const formatPrimaryClickModifier = (): string => (isApplePlatform() ? "Cmd" : "Ctrl")

export const isPrimaryModifierClick = (event: {
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
}): boolean => {
  if (event.altKey || event.shiftKey) return false
  return isApplePlatform() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

export const isPrimaryModifierKey = (event: {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
}): boolean => (isApplePlatform() ? event.key === "Meta" || event.metaKey : event.key === "Control" || event.ctrlKey)

const VIEW_KEY = "ashe-agent.web.views.v1"
const SHORTCUTS_KEY = "ashe-agent.web.shortcuts.v1"
const SESSION_DISPLAY_KEY = "ashe-agent.web.session-display.v1"
const SIDEBAR_PINNED_KEY = "ashe-agent.web.sidebar-pinned.v1"
const SIDEBAR_WIDTH_KEY = "ashe-agent.web.sidebar-width.v1"
const SECONDARY_WINDOW_RATIO_KEY = "ashe-agent.web.secondary-window-ratio.v1"

export const DEFAULT_SIDEBAR_WIDTH = 264
export const MIN_SIDEBAR_WIDTH = 220
export const MAX_SIDEBAR_WIDTH = 420

export const clampSidebarWidth = (width: number): number =>
  Math.round(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, width)))

export const loadSidebarWidth = (): number => {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_KEY)
    if (raw === null) return DEFAULT_SIDEBAR_WIDTH
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : DEFAULT_SIDEBAR_WIDTH
  } catch {
    return DEFAULT_SIDEBAR_WIDTH
  }
}

export const saveSidebarWidth = (width: number): void => {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)))
  } catch {
    // Preference still applies for this tab when storage is blocked.
  }
}

export const DEFAULT_SECONDARY_WINDOW_RATIO = 0.36
export const MIN_SECONDARY_WINDOW_RATIO = 0.24
export const MAX_SECONDARY_WINDOW_RATIO = 0.6

export const clampSecondaryWindowRatio = (ratio: number): number =>
  Math.min(MAX_SECONDARY_WINDOW_RATIO, Math.max(MIN_SECONDARY_WINDOW_RATIO, ratio))

export const loadSecondaryWindowRatio = (): number => {
  try {
    const raw = window.localStorage.getItem(SECONDARY_WINDOW_RATIO_KEY)
    if (raw === null) return DEFAULT_SECONDARY_WINDOW_RATIO
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? clampSecondaryWindowRatio(parsed) : DEFAULT_SECONDARY_WINDOW_RATIO
  } catch {
    return DEFAULT_SECONDARY_WINDOW_RATIO
  }
}

export const saveSecondaryWindowRatio = (ratio: number): void => {
  try {
    window.localStorage.setItem(SECONDARY_WINDOW_RATIO_KEY, clampSecondaryWindowRatio(ratio).toFixed(4))
  } catch {
    // Preference still applies for this tab when storage is blocked.
  }
}

export const loadSidebarPinned = (): boolean => {
  try {
    return window.localStorage.getItem(SIDEBAR_PINNED_KEY) !== "false"
  } catch {
    return true
  }
}

export const saveSidebarPinned = (pinned: boolean): void => {
  try {
    window.localStorage.setItem(SIDEBAR_PINNED_KEY, pinned ? "true" : "false")
  } catch {
    // Preference still applies for this tab when storage is blocked.
  }
}

export type SendWhileRunningMode = "steer-on-enter" | "queue-on-enter"

export type ShortcutPreferences = {
  readonly typeToFocus: boolean
  readonly sendWhileRunning: SendWhileRunningMode
}

export const loadShortcutPreferences = (): ShortcutPreferences => {
  try {
    const value = JSON.parse(window.localStorage.getItem(SHORTCUTS_KEY) ?? "null") as Partial<ShortcutPreferences> | null
    return {
      typeToFocus: value?.typeToFocus !== false,
      sendWhileRunning: value?.sendWhileRunning === "queue-on-enter" ? "queue-on-enter" : "steer-on-enter",
    }
  } catch {
    return { typeToFocus: true, sendWhileRunning: "steer-on-enter" }
  }
}

export const saveShortcutPreferences = (prefs: ShortcutPreferences): void => {
  try {
    window.localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(prefs))
  } catch {
    // Preferences still apply for this tab when storage is blocked.
  }
}

export {
  DEVELOPER_COMPONENT_KINDS,
  developerEntryComponentKind,
  normalizeDeveloperComponentKind,
  type DeveloperComponentKind,
}

export type SessionBlockKind =
  | "system-message"
  | "developer-message"
  | "user-message"
  | "agent-thought"
  | "agent-tool"
  | "agent-message"

export type NonDeveloperSessionBlockKind = Exclude<SessionBlockKind, "developer-message">

export type SessionBlockDisplayMode = "show" | "collapse" | "hide"

export type SessionDisplayPreferences = {
  readonly blocks: Readonly<Record<NonDeveloperSessionBlockKind, SessionBlockDisplayMode>>
  readonly developerComponents: Readonly<Record<DeveloperComponentKind, SessionBlockDisplayMode>>
}

export const SESSION_BLOCK_KINDS: ReadonlyArray<SessionBlockKind> = [
  "system-message",
  "developer-message",
  "user-message",
  "agent-thought",
  "agent-tool",
  "agent-message",
]

export const NON_DEVELOPER_SESSION_BLOCK_KINDS: ReadonlyArray<NonDeveloperSessionBlockKind> = [
  "system-message",
  "user-message",
  "agent-thought",
  "agent-tool",
  "agent-message",
]

export const DEVELOPER_COMPONENT_LABEL: Readonly<Record<DeveloperComponentKind, string>> = {
  seed: "Seed",
  notification: "Notification",
  state: "State",
}

export const DEFAULT_SESSION_DISPLAY_PREFERENCES: SessionDisplayPreferences = {
  blocks: {
    "system-message": "collapse",
    "user-message": "show",
    "agent-thought": "show",
    "agent-tool": "show",
    "agent-message": "show",
  },
  developerComponents: {
    seed: "collapse",
    notification: "show",
    state: "show",
  },
}

const isSessionBlockDisplayMode = (value: unknown): value is SessionBlockDisplayMode =>
  value === "show" || value === "collapse" || value === "hide"

export const resolveDeveloperSummaryDisplayMode = (
  prefs: SessionDisplayPreferences,
): SessionBlockDisplayMode | null => {
  const first = prefs.developerComponents[DEVELOPER_COMPONENT_KINDS[0]!]
  return DEVELOPER_COMPONENT_KINDS.every((kind) => prefs.developerComponents[kind] === first) ? first : null
}

export const resolveSessionBlockDisplayMode = (
  entry: SemanticEntry,
  prefs: SessionDisplayPreferences,
): SessionBlockDisplayMode => {
  if (entry.kind === "developer-message") {
    return prefs.developerComponents[developerEntryComponentKind(entry)]
  }
  const kind: NonDeveloperSessionBlockKind =
    entry.kind === "user-message" && entry.sender?.kind === "session" ? "agent-message" : entry.kind
  return prefs.blocks[kind]
}

export const countActiveSessionDisplayRules = (prefs: SessionDisplayPreferences): number =>
  NON_DEVELOPER_SESSION_BLOCK_KINDS.reduce(
    (count, kind) => count + (prefs.blocks[kind] === DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks[kind] ? 0 : 1),
    0,
  ) +
  DEVELOPER_COMPONENT_KINDS.reduce(
    (count, kind) =>
      count + (prefs.developerComponents[kind] === DEFAULT_SESSION_DISPLAY_PREFERENCES.developerComponents[kind] ? 0 : 1),
    0,
  )

export const loadSessionDisplayPreferences = (): SessionDisplayPreferences => {
  try {
    const raw = JSON.parse(window.localStorage.getItem(SESSION_DISPLAY_KEY) ?? "null") as {
      readonly blocks?: Partial<Record<NonDeveloperSessionBlockKind, unknown>>
      readonly developerComponents?: Partial<Record<DeveloperComponentKind, unknown>>
    } | null
    const blocks = { ...DEFAULT_SESSION_DISPLAY_PREFERENCES.blocks }
    const developerComponents = { ...DEFAULT_SESSION_DISPLAY_PREFERENCES.developerComponents }
    if (raw !== null && typeof raw === "object") {
      if (raw.blocks !== undefined && raw.blocks !== null && typeof raw.blocks === "object") {
        for (const kind of NON_DEVELOPER_SESSION_BLOCK_KINDS) {
          const candidate = raw.blocks[kind]
          if (isSessionBlockDisplayMode(candidate)) blocks[kind] = candidate
        }
      }
      if (
        raw.developerComponents !== undefined &&
        raw.developerComponents !== null &&
        typeof raw.developerComponents === "object"
      ) {
        for (const kind of DEVELOPER_COMPONENT_KINDS) {
          const candidate = raw.developerComponents[kind]
          if (isSessionBlockDisplayMode(candidate)) developerComponents[kind] = candidate
        }
      }
    }
    return { blocks, developerComponents }
  } catch {
    return DEFAULT_SESSION_DISPLAY_PREFERENCES
  }
}

export const saveSessionDisplayPreferences = (prefs: SessionDisplayPreferences): void => {
  try {
    window.localStorage.setItem(SESSION_DISPLAY_KEY, JSON.stringify(prefs))
  } catch {
    // Preferences still apply for this tab when storage is blocked.
  }
}

export const savedViews = (): Record<string, ViewName> => {
  try {
    const raw = JSON.parse(window.localStorage.getItem(VIEW_KEY) ?? "{}") as Record<string, string>
    const result: Record<string, ViewName> = {}
    for (const [id, value] of Object.entries(raw)) {
      if (value === "chat" || value === "session" || value === "window-snapshots") result[id] = value
    }
    return result
  } catch {
    return {}
  }
}

export const saveView = (sessionId: string, view: ViewName): void => {
  try {
    window.localStorage.setItem(VIEW_KEY, JSON.stringify({ ...savedViews(), [sessionId]: view }))
  } catch {
    // The view still works for this page; only the next session's default is lost.
  }
}

export const formatFullTime = (value: number): string => new Date(value).toLocaleString()

/** Human-readable full date and time for Session block headers (e.g. `Nov 26, 2026, 9:20 PM`). */
export const formatHumanDateTime = (value: number): string =>
  new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })

/** Compact exact timestamp for inspection headers and snapshot labels (`3:51 PM` today, `Nov 24, 3:51 PM` earlier). */
export const formatCompactTime = (value: number, now = Date.now()): string => {
  const date = new Date(value)
  const current = new Date(now)
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  }
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

/** Display title for a title key, using the harness listing when provided and `Untitled` for the untitled fallback. */
export const formatTitleLabel = (
  title: string | null | undefined,
  titles?: ReadonlyArray<Title>,
): string => {
  if (!title || title === "untitled") return "Untitled"
  const listed = titles?.find((candidate) => candidate.key === title || candidate.title === title)
  return listed?.title ?? title
}

/** Friendly relative time awareness hint for Chat messages (e.g. `Just now`, `5 mins ago`, `2 hours ago`, `Yesterday`). */
export const formatFriendlyRelativeTime = (value: number, now = Date.now()): string => {
  const diff = Math.max(0, now - value)
  const seconds = Math.floor(diff / 1000)
  if (seconds < 60) return "Just now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes === 1 ? "1 min ago" : `${minutes} mins ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`
  const days = Math.floor(hours / 24)
  if (days === 1) return "Yesterday"
  if (days < 7) return `${days} days ago`
  return new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

export const formatRelativeTime = (value: number, now = Date.now()): string => {
  const diff = Math.max(0, now - value)
  const seconds = Math.floor(diff / 1000)
  if (seconds < 60) return "Just now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days === 1) return "Yesterday"
  if (days < 7) return `${days}d ago`
  return new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export const decodeBase64 = (value: string): string =>
  new TextDecoder().decode(Uint8Array.from(atob(value), (character) => character.charCodeAt(0)))

/** Generates an RFC 4122 v4 UUID using randomUUID when available, else getRandomValues. */
export const randomId = (): `${string}-${string}-${string}-${string}-${string}` => {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const firstLinePreview = (text: string): string | null => {
  const line = text.trim().split(/\r?\n/)[0]?.trim() ?? ""
  if (line === "") return null
  return line.length > 72 ? `${line.slice(0, 72)}…` : line
}

export const firstUserMessagePreview = (projection: SessionProjection | undefined): string | null => {
  if (projection === undefined) return null
  for (const item of projection.items) {
    if (item.kind !== "user") continue
    for (const message of item.messages) {
      const preview = firstLinePreview(message.text)
      if (preview !== null) return preview
    }
  }
  return null
}

export const sessionDisplayTitle = (
  session: SessionSummary | undefined,
  projection: SessionProjection | undefined,
  models: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  fallbackId: string,
  pendingMessageText?: string | null,
): string => {
  const storedTitle = session?.title?.trim() ?? ""
  if (storedTitle !== "") return storedTitle
  const firstMessage = firstUserMessagePreview(projection)
  if (firstMessage !== null) return firstMessage
  const pendingPreview = pendingMessageText == null ? null : firstLinePreview(pendingMessageText)
  if (pendingPreview !== null) return pendingPreview
  if (session !== undefined && session.agent.title !== "untitled") {
    return session.agent.title
  }
  const modelId = session?.selection.model.id ?? projection?.model ?? null
  if (modelId !== null) {
    const known = models.find((candidate) => candidate.id === modelId)
    if (known !== undefined) return known.name
    const leaf = modelId.split("/").at(-1)
    if (leaf !== undefined && leaf !== "") return leaf
    return modelId
  }
  return session?.id ?? fallbackId
}
