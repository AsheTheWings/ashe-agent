import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ArrowDownIcon } from "lucide-react"
import { Toaster, toast } from "sonner"
import type { CheckpointWindowSnapshot, SemanticPageEntry } from "@ashe-agent/protocol"
import type { SessionWindowTarget } from "@ashe-agent/web-shared/artifacts"
import { useClient, useClientState } from "../app/client-context.tsx"
import { SIGN_IN_RETURN_PATH_KEY, SignIn } from "../app/sign-in.tsx"
import { useTheme } from "../app/theme/useTheme.ts"
import { parseSessionPath, sessionPath } from "@ashe-agent/web-shared/routes"
import { cn } from "cn"
import { Button } from "@/components/ui/button.tsx"
import { Sheet, SheetContent } from "@/components/ui/sheet.tsx"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip.tsx"
import type { AgentTurnItem, ErrorItem, PendingInput, SessionProjection, UserItem } from "../session/projection.ts"
import { emptyProjection } from "../session/projection.ts"
import {
  applyPendingRewindOverlay,
  buildChatProjection,
  buildSessionEntries,
  createPendingRewindOverlay,
  type PendingRewindOverlay,
} from "../session/live-views.ts"
import {
  selectFocusedChatAnchor,
  useSessionScroll,
  type PinTarget,
} from "../hooks/use-session-scroll.ts"
import { AgentQuestion, setDraftFailureReporter, setRenderFailureReporter } from "./blocks.tsx"
import {
  ArtifactPreviewModal,
  ArtifactViewerHeader,
  artifactItemFromSummary,
  builtinArtifactItemFromTarget,
  useArtifactViewerState,
  windowTargetFromArtifact,
  type ArtifactItem,
} from "./ArtifactsPanel.tsx"
import { BuiltinAppHostContextProvider } from "./artifacts/builtin-registry.tsx"
import "./artifacts/chess-builtin.tsx"
import { useSyncedSessionWindow } from "./artifacts/window-sync.ts"
import { ChatView, type ParentSessionNavigation, type PendingUploadMessage } from "./ChatView.tsx"
import { WindowSnapshotsView } from "./WindowSnapshotsView.tsx"
import { isPdfAttachment, retainedPdfThumbnailCacheKey } from "./pdf-preview.ts"
import { DraftStore, type Draft } from "./drafts.ts"
import {
  CheckpointWindowSizeRing,
  NotificationBar,
  SessionInsightsPanel,
  WindowSnapshotsInsightsPanel,
  WorkspaceHeader,
  type NotificationEntry,
} from "./Header.tsx"
import { SecondaryWindowIcon, SidebarPaneIcon } from "./icons.tsx"
import {
  InputComposer,
  InputComposerBanner,
  PendingInputQueue,
  isActionableSubmissionState,
  type InputComposerNotificationReport,
} from "./InputComposer.tsx"
import { VerticalResizeHandle } from "./ResizeHandle.tsx"
import {
  SessionInspectorBody,
  SessionInspectorHeaderTabs,
  type InspectorTab,
} from "./SessionInspectorPanel.tsx"
import { FORK_POINT_ANCHOR, SessionView, type ForkProvenance } from "./SessionView.tsx"
import { SettingsDialog, type SettingsTab } from "./SettingsDialog.tsx"
import { Sidebar } from "./Sidebar.tsx"
import {
  DEFAULT_SECONDARY_WINDOW_RATIO,
  DEFAULT_SESSION_DISPLAY_PREFERENCES,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SECONDARY_WINDOW_RATIO,
  MAX_SIDEBAR_WIDTH,
  MIN_SECONDARY_WINDOW_RATIO,
  MIN_SIDEBAR_WIDTH,
  VIEWS,
  clampSecondaryWindowRatio,
  clampSidebarWidth,
  formatAltShortcut,
  formatRelativeTime,
  isPrimaryModifierClick,
  loadSecondaryWindowRatio,
  loadSessionDisplayPreferences,
  loadShortcutPreferences,
  loadSidebarPinned,
  loadSidebarWidth,
  randomId,
  saveSecondaryWindowRatio,
  saveSessionDisplayPreferences,
  saveShortcutPreferences,
  saveSidebarPinned,
  saveSidebarWidth,
  saveView,
  savedViews,
  sessionDisplayTitle,
  type SessionDisplayPreferences,
  type ShortcutPreferences,
  type ViewName,
} from "./types.ts"
import { isDegradedWebState, UncertainOperation, useWebState, WebStateClient } from "./web-state-client.ts"

export {
  AgentQuestion,
  ChatView,
  CheckpointWindowSizeRing,
  InputComposer,
  InputComposerBanner,
  NotificationBar,
  PendingInputQueue,
  SessionInsightsPanel,
  SessionInspectorBody,
  SessionInspectorHeaderTabs,
  SessionView,
  WindowSnapshotsInsightsPanel,
  WindowSnapshotsView,
  setDraftFailureReporter,
  setRenderFailureReporter,
}

export const matchesSentMessagePayload = (payload: unknown, targetSessionId: string, inputId: string): boolean => {
  let value: unknown = payload
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed.startsWith("{")) return false
    try {
      value = JSON.parse(trimmed)
    } catch {
      return false
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.sessionId === targetSessionId && record.inputId === inputId
}

export const findParentMessageSemanticEntry = (
  entries: ReadonlyArray<SemanticPageEntry>,
  targetSessionId: string,
  inputId: string,
): SemanticPageEntry | null => {
  for (const item of entries) {
    if (item.entry.kind !== "agent-tool") continue
    const result = item.entry.tool.result
    if (result === null) continue
    if (result.structured !== null && matchesSentMessagePayload(result.structured.value, targetSessionId, inputId)) {
      return item
    }
    const text = result.content
      .filter((part): part is Extract<(typeof result.content)[number], { kind: "text" }> => part.kind === "text")
      .map((part) => part.text)
      .join("\n")
    if (matchesSentMessagePayload(text, targetSessionId, inputId)) return item
  }
  return null
}

export const findParentMessageChatAnchor = (
  projection: SessionProjection | undefined,
  targetSessionId: string,
  inputId: string,
  semanticEntries?: ReadonlyArray<SemanticPageEntry>,
): string | null => {
  if (projection !== undefined) {
    for (let i = 0; i < projection.items.length; i++) {
      const item = projection.items[i]
      if (item === undefined || item.kind !== "agent") continue
      const matchedTool = item.parts.some(
        (part) =>
          part.type === "tool" &&
          part.result !== null &&
          matchesSentMessagePayload(part.result.content, targetSessionId, inputId),
      )
      if (!matchedTool) continue
      for (let j = i - 1; j >= 0; j--) {
        const candidate = projection.items[j]
        if (candidate !== undefined && candidate.kind === "user") {
          return candidate.runId ?? candidate.messages[0]?.id ?? candidate.id
        }
      }
      return null
    }
  }
  if (semanticEntries !== undefined) {
    const matched = findParentMessageSemanticEntry(semanticEntries, targetSessionId, inputId)
    if (matched !== null) {
      const idx = semanticEntries.indexOf(matched)
      for (let j = idx - 1; j >= 0; j--) {
        const candidate = semanticEntries[j]?.entry
        if (candidate !== undefined && candidate.kind === "user-message") {
          return candidate.turnId ?? candidate.id
        }
      }
    }
  }
  return null
}

/** Returns true when shared web state knows a session id not yet in the harness session list. */
export const hasUnknownWebSession = (
  sessions: ReadonlyArray<{ readonly id: string }>,
  webSessions: Readonly<Record<string, unknown>>,
): boolean => {
  const known = new Set(sessions.map((session) => session.id))
  for (const sessionId of Object.keys(webSessions)) {
    if (!known.has(sessionId)) return true
  }
  return false
}

const escapeAttr = (value: string): string =>
  typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&")

const isNonEmptyDraft = (draft: Draft): boolean =>
  draft.text.trim() !== "" || draft.attachments.length > 0 || Object.keys(draft.selection).length > 0

/** Returns true only when an active chat session is genuinely empty and not awaiting its initial home submission. */
export const isEmptyChatStage = ({
  activeSessionId,
  currentView,
  viewCaughtUp,
  projection,
  observation,
  pendingFirstMessageSessionId,
}: {
  readonly activeSessionId: string | null
  readonly currentView: ViewName
  readonly viewCaughtUp: boolean
  readonly projection: SessionProjection | undefined
  readonly observation: { readonly execution: { readonly activeTurnId: string | null } } | undefined
  readonly pendingFirstMessageSessionId: string | null
}): boolean =>
  activeSessionId !== null &&
  activeSessionId !== pendingFirstMessageSessionId &&
  currentView === "chat" &&
  viewCaughtUp &&
  (projection?.items.length ?? 0) === 0 &&
  (projection?.pending.length ?? 0) === 0 &&
  (projection?.permissions.length ?? 0) === 0 &&
  observation?.execution.activeTurnId == null

export type AutoReadCursor = {
  readonly sessionId: string
  readonly generation: number
  readonly suppressed: boolean
}

/**
 * Decides whether the active session should auto-clear `unread`, tracking `readGeneration`
 * so explicit `Mark unread` from the local tab or another tab/device is never overwritten.
 */
export const evaluateAutoClearRead = ({
  activeSessionId,
  currentView,
  webLive,
  pageVisible,
  sessionState,
  cursor,
}: {
  readonly activeSessionId: string | null
  readonly currentView: ViewName
  readonly webLive: boolean
  readonly pageVisible: boolean
  readonly sessionState: { readonly unread: boolean; readonly readGeneration: number } | undefined
  readonly cursor: AutoReadCursor | null
}): {
  readonly nextCursor: AutoReadCursor | null
  readonly shouldClearRead: boolean
} => {
  if (activeSessionId === null) {
    return { nextCursor: null, shouldClearRead: false }
  }
  if (sessionState === undefined) {
    const kept = cursor !== null && cursor.sessionId === activeSessionId ? cursor : null
    return { nextCursor: kept, shouldClearRead: false }
  }
  const current =
    cursor !== null && cursor.sessionId === activeSessionId
      ? cursor
      : { sessionId: activeSessionId, generation: sessionState.readGeneration, suppressed: false }
  let nextCursor = current
  if (sessionState.readGeneration > current.generation) {
    nextCursor = {
      sessionId: activeSessionId,
      generation: sessionState.readGeneration,
      suppressed: sessionState.unread,
    }
  } else if (!sessionState.unread && current.suppressed) {
    nextCursor = {
      sessionId: activeSessionId,
      generation: sessionState.readGeneration,
      suppressed: false,
    }
  }
  const shouldClearRead =
    webLive &&
    pageVisible &&
    currentView !== "window-snapshots" &&
    sessionState.unread &&
    !nextCursor.suppressed
  return { nextCursor, shouldClearRead }
}

/** Stable dedup key for an in-flight auto-clear `read.set` request; excludes `revision` so streaming updates do not duplicate it. */
export const autoClearReadKey = (sessionId: string, readGeneration: number): string => `${sessionId}:${readGeneration}`

/** Updates the active session's auto-read cursor for a local `read.set` command without disturbing other sessions. */
export const applyLocalReadCommand = (
  cursor: AutoReadCursor | null,
  activeSessionId: string | null,
  command: { readonly sessionId: string; readonly unread: boolean; readonly generation?: number },
  knownGeneration: number,
): AutoReadCursor | null => {
  if (activeSessionId === null || command.sessionId !== activeSessionId) return cursor
  if (command.unread) {
    return {
      sessionId: command.sessionId,
      generation: command.generation ?? knownGeneration,
      suppressed: true,
    }
  }
  return null
}

const EMPTY_PENDING: ReadonlyArray<PendingInput> = []

const createStarterDraft = (): Draft => ({
  version: 1,
  id: randomId(),
  authority: "new",
  sessionId: "new",
  writerId: "new",
  text: "",
  mode: "steer",
  selection: {},
  attachments: [],
  updatedAt: Date.now(),
  source: null,
})

const Workspace = ({ webClient }: { readonly webClient: WebStateClient }) => {
  const client = useClient()
  const web = useWebState(webClient)
  const theme = useTheme()
  const clientError = useClientState((state) => state.error)
  const status = useClientState((state) => state.status)
  const sessions = useClientState((state) => state.sessions)
  const sessionsLoaded = useClientState((state) => state.sessionsLoaded)
  const models = useClientState((state) => state.models)
  const active = useClientState((state) => state.activeSessionId)
  const allProjections = useClientState((state) => state.projections)
  const projection = useClientState((state) => (state.activeSessionId === null ? undefined : state.projections[state.activeSessionId]))
  const observation = useClientState((state) => (state.activeSessionId === null ? undefined : state.observations[state.activeSessionId]))
  const observations = useClientState((state) => state.observations)
  const semantic = useClientState((state) => (state.activeSessionId === null ? undefined : state.semantic[state.activeSessionId]))
  const artifactsBySession = useClientState((state) => state.artifactsBySession)
  const artifactsById = useClientState((state) => state.artifactsById)
  const windowStates = useClientState((state) => state.windowStates)

  const lastFinishedSeq =
    projection === undefined
      ? 0
      : projection.items.reduce(
          (max, item) => (item.kind === "agent" && item.status === "finished" ? Math.max(max, item.seq) : max),
          0,
        )
  const activeFailure =
    projection === undefined
      ? undefined
      : [...projection.items]
          .reverse()
          .find(
            (item): item is AgentTurnItem =>
              item.kind === "agent" &&
              item.seq > lastFinishedSeq &&
              (item.error !== null || item.status === "failed" || item.status === "cancelled" || item.status === "interrupted"),
          )
  const activeSessionErrors = useMemo<ReadonlyArray<ErrorItem>>(
    () =>
      projection === undefined
        ? []
        : projection.items.filter((item): item is ErrorItem => item.kind === "error" && item.seq > lastFinishedSeq),
    [lastFinishedSeq, projection],
  )
  const [dismissedNotificationIds, setDismissedNotificationIds] = useState<ReadonlyArray<string>>([])
  const [retryingSessionId, setRetryingSessionId] = useState<string | null>(null)

  const [views, setViews] = useState<Record<string, ViewName>>(savedViews)
  const currentView = active === null ? "chat" : (views[active] ?? "chat")
  const [drafts, setDrafts] = useState<Record<string, Draft | null>>({})
  const [starterDraft, setStarterDraft] = useState<Draft>(createStarterDraft)
  const [pendingFirstMessage, setPendingFirstMessage] = useState<{
    readonly sessionId: string
    readonly text: string
  } | null>(null)
  const pendingFirstMessageSessionId = pendingFirstMessage?.sessionId ?? null
  const pendingFirstMessageText = pendingFirstMessage?.text ?? null
  const [unsupportedDrafts, setUnsupportedDrafts] = useState<ReadonlyArray<{ readonly key: string; readonly raw: string }>>([])
  const [recoverables, setRecoverables] = useState<ReadonlyArray<Draft>>([])
  const [recoveryTick, setRecoveryTick] = useState(0)
  const [composerNotifications, setComposerNotifications] = useState<InputComposerNotificationReport | null>(null)
  const notificationFirstSeen = useRef<Map<string, number>>(new Map())
  const [sidebarPinned, setSidebarPinned] = useState<boolean>(loadSidebarPinned)
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSidebarWidth)
  const [secondaryWindowOpen, setSecondaryWindowOpen] = useState(false)
  const [secondaryWindowRatio, setSecondaryWindowRatio] = useState<number>(loadSecondaryWindowRatio)
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 767px)").matches
      : false,
  )
  const workspaceSplitRef = useRef<HTMLDivElement>(null)
  const [sidebarHoverOpen, setSidebarHoverOpen] = useState(false)
  const [sidebarMenuOpen, setSidebarMenuOpen] = useState(false)
  const sidebarMenuOpenRef = useRef(false)
  const sidebarHoverTimer = useRef<number | null>(null)
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("appearance")
  const [shortcuts, setShortcuts] = useState<ShortcutPreferences>(loadShortcutPreferences)
  const [sessionDisplayPreferences, setSessionDisplayPreferences] = useState<SessionDisplayPreferences>(
    loadSessionDisplayPreferences,
  )
  const autoReadCursorRef = useRef<AutoReadCursor | null>(null)
  const [autoReadResetTick, setAutoReadResetTick] = useState(0)
  const inFlightReadRef = useRef<string | null>(null)
  const [pageVisible, setPageVisible] = useState<boolean>(() =>
    typeof document === "undefined" ? true : document.visibilityState === "visible",
  )

  const clearAutoReadSuppression = useCallback((sessionId?: string) => {
    if (sessionId === undefined || autoReadCursorRef.current?.sessionId === sessionId) {
      autoReadCursorRef.current = null
      inFlightReadRef.current = null
      setAutoReadResetTick((tick) => tick + 1)
    }
  }, [])
  const [checkpointWindowSnapshotState, setCheckpointWindowSnapshotState] = useState<{
    snapshot: CheckpointWindowSnapshot
    usage: ReadonlyArray<{ modelCallId: string; providerUsage: unknown }>
  } | null>(null)
  const [selectedCheckpointWindowSnapshot, setSelectedCheckpointWindowSnapshot] = useState<
    | { readonly sessionId: string; readonly snapshotId: string }
    | { readonly sessionId: string; readonly modelCallId: string }
    | null
  >(null)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("title")
  const [activeArtifactBySession, setActiveArtifactBySession] = useState<Readonly<Record<string, ArtifactItem | null>>>({})
  const [expandedArtifact, setExpandedArtifact] = useState<ArtifactItem | null>(null)
  const [artifactReloadSeq, setArtifactReloadSeq] = useState(0)
  const secondaryWindowOpenRef = useRef(secondaryWindowOpen)
  secondaryWindowOpenRef.current = secondaryWindowOpen
  const [pendingUploads, setPendingUploads] = useState<ReadonlyArray<PendingUploadMessage>>([])
  const pendingUploadUrlsRef = useRef<Map<string, ReadonlyArray<string>>>(new Map())
  const scroller = useRef<HTMLDivElement>(null)
  const scrollContentRef = useRef<HTMLDivElement>(null)
  const composerDockRef = useRef<HTMLDivElement>(null)
  const preservedPinIdRef = useRef<string | null>(null)
  const [ensureAnchorVisible, setEnsureAnchorVisible] = useState<string | null>(null)
  const pendingParentNavigationRef = useRef<ParentSessionNavigation | null>(null)
  const [pendingParentNavigation, setPendingParentNavigation] = useState<ParentSessionNavigation | null>(null)
  const [pendingForkPointNavigation, setPendingForkPointNavigation] = useState<{
    readonly sessionId: string
    readonly requestId: number
  } | null>(null)
  const lastForkPointCursorRef = useRef<string | null>(null)
  const [pendingForkParentNavigation, setPendingForkParentNavigation] = useState<{
    readonly sessionId: string
    readonly runId: string
    readonly requestId: number
  } | null>(null)
  const lastForkParentCursorRef = useRef<string | null>(null)
  const pendingPinRef = useRef(false)
  const [pinTarget, setPinTarget] = useState<PinTarget | null>(null)
  const lastSeenPinKeyRef = useRef<string | null>(null)
  const seenPinKeysRef = useRef<Set<string>>(new Set())
  const [pendingRewind, setPendingRewind] = useState<PendingRewindOverlay | null>(null)
  const [optimisticWorkingSessionId, setOptimisticWorkingSessionId] = useState<string | null>(null)
  const optimisticWorkingTimerRef = useRef<number | null>(null)

  const markOptimisticWorking = useCallback((sessionId: string) => {
    setOptimisticWorkingSessionId(sessionId)
    if (optimisticWorkingTimerRef.current !== null) {
      window.clearTimeout(optimisticWorkingTimerRef.current)
    }
    optimisticWorkingTimerRef.current = window.setTimeout(() => {
      optimisticWorkingTimerRef.current = null
      setOptimisticWorkingSessionId((current) => (current === sessionId ? null : current))
    }, 3000)
  }, [])

  const clearOptimisticWorking = useCallback((sessionId?: string) => {
    if (optimisticWorkingTimerRef.current !== null && (sessionId === undefined || optimisticWorkingSessionId === sessionId)) {
      window.clearTimeout(optimisticWorkingTimerRef.current)
      optimisticWorkingTimerRef.current = null
    }
    setOptimisticWorkingSessionId((current) => (sessionId === undefined || current === sessionId ? null : current))
  }, [optimisticWorkingSessionId])

  useEffect(
    () => () => {
      for (const urls of pendingUploadUrlsRef.current.values()) {
        for (const url of urls) URL.revokeObjectURL(url)
      }
      pendingUploadUrlsRef.current.clear()
    },
    [],
  )

  const handlePendingUploadStart = useCallback(
    (message: PendingUploadMessage, ownedObjectUrls: ReadonlyArray<string>) => {
      if (ownedObjectUrls.length > 0) pendingUploadUrlsRef.current.set(message.id, ownedObjectUrls)
      setPendingUploads((current) => [...current, message])
    },
    [],
  )

  const handlePendingUploadAttachmentSettled = useCallback((submissionId: string, attachmentId: string) => {
    setPendingUploads((current) =>
      current.map((entry) =>
        entry.id !== submissionId
          ? entry
          : {
              ...entry,
              attachments: entry.attachments.map((att) =>
                att.id === attachmentId ? { ...att, pending: false } : att,
              ),
            },
      ),
    )
  }, [])

  const handlePendingUploadEnd = useCallback((submissionId: string) => {
    setPendingUploads((current) => current.filter((entry) => entry.id !== submissionId))
    const urls = pendingUploadUrlsRef.current.get(submissionId)
    if (urls !== undefined) {
      pendingUploadUrlsRef.current.delete(submissionId)
      window.setTimeout(() => {
        for (const url of urls) URL.revokeObjectURL(url)
      }, 1500)
    }
  }, [])

  const persistSessionWindow = useCallback(
    (sessionId: string, isOpen: boolean, artifact: ArtifactItem | null) => {
      const target = windowTargetFromArtifact(artifact)
      if (artifact !== null && target === null) return
      void client.setSessionWindow(sessionId, isOpen, target).catch(() => {})
    },
    [client],
  )

  const setSecondaryWindowOpenSynced = useCallback(
    (next: boolean | ((current: boolean) => boolean)) => {
      const current = secondaryWindowOpenRef.current
      const nextOpen = typeof next === "function" ? next(current) : next
      if (nextOpen !== current) {
        secondaryWindowOpenRef.current = nextOpen
        setSecondaryWindowOpen(nextOpen)
        if (active !== null) {
          const currentArt = activeArtifactBySession[active] ?? null
          persistSessionWindow(active, nextOpen, currentArt)
        }
      }
    },
    [active, activeArtifactBySession, persistSessionWindow],
  )

  const openArtifact = useCallback(
    (artifact: ArtifactItem) => {
      if (active === null) {
        setExpandedArtifact(artifact)
        return
      }
      setActiveArtifactBySession((current) => ({ ...current, [active]: artifact }))
      setInspectorTab("artifacts")
      secondaryWindowOpenRef.current = true
      setSecondaryWindowOpen(true)
      persistSessionWindow(active, true, artifact)
    },
    [active, persistSessionWindow],
  )

  const openWindowTarget = useCallback(
    (target: SessionWindowTarget) => {
      if (active === null) return
      if (target.kind === "builtin") {
        const nextBuiltin = builtinArtifactItemFromTarget(target)
        openArtifact(nextBuiltin)
        setExpandedArtifact((current) => (current !== null ? nextBuiltin : null))
        return
      }
      if (target.kind === "document") {
        openArtifact({
          id: retainedPdfThumbnailCacheKey(active, target.contentId, target.referenceId),
          kind: "document",
          title: target.title,
          mediaType: target.mediaType,
          source: {
            kind: "retained",
            sessionId: active,
            contentId: target.contentId,
            referenceId: target.referenceId,
          },
        })
        return
      }
      const summary = artifactsById[target.artifactId]
      if (summary !== undefined) {
        openArtifact(artifactItemFromSummary(summary))
        return
      }
      setInspectorTab("artifacts")
      secondaryWindowOpenRef.current = true
      setSecondaryWindowOpen(true)
      void client
        .setSessionWindow(active, true, target)
        .then(() => client.getArtifactDetail(target.artifactId))
        .catch(() => {})
    },
    [active, artifactsById, client, openArtifact],
  )

  const syncedWindow = active === null ? undefined : windowStates[active]
  useSyncedSessionWindow({
    activeSessionId: active,
    syncedWindow,
    artifactsById,
    client,
    onSetWindowOpen: (open) => {
      secondaryWindowOpenRef.current = open
      setSecondaryWindowOpen(open)
    },
    onOpenArtifactsTab: () => setInspectorTab("artifacts"),
    onSetActiveArtifact: (sessionId, artifact) => {
      setActiveArtifactBySession((current) => (current[sessionId] === artifact ? current : { ...current, [sessionId]: artifact }))
    },
  })

  useEffect(() => {
    if (optimisticWorkingSessionId === null) return
    const obs = observations[optimisticWorkingSessionId]
    if (obs?.execution.activity === "working") {
      clearOptimisticWorking(optimisticWorkingSessionId)
    }
  }, [clearOptimisticWorking, observations, optimisticWorkingSessionId])

  useEffect(() => () => {
    if (optimisticWorkingTimerRef.current !== null) {
      window.clearTimeout(optimisticWorkingTimerRef.current)
    }
  }, [])
  const initialUrlHandledRef = useRef(false)
  const [initialUrlPending, setInitialUrlPending] = useState<boolean>(() => {
    if (typeof window === "undefined") return false
    if (parseSessionPath(window.location.pathname) !== null) return true
    try {
      const saved = window.sessionStorage.getItem(SIGN_IN_RETURN_PATH_KEY)
      return saved !== null && parseSessionPath(saved) !== null
    } catch {
      return false
    }
  })
  const suppressPushRef = useRef(false)
  const sessionRefreshKeyRef = useRef<string | null>(null)

  const clearSidebarTimer = useCallback(() => {
    if (sidebarHoverTimer.current !== null) {
      window.clearTimeout(sidebarHoverTimer.current)
      sidebarHoverTimer.current = null
    }
  }, [])

  const openSidebarPeek = useCallback(() => {
    clearSidebarTimer()
    setSidebarHoverOpen(true)
  }, [clearSidebarTimer])

  const scheduleSidebarPeekClose = useCallback(() => {
    clearSidebarTimer()
    sidebarHoverTimer.current = window.setTimeout(() => {
      if (!sidebarMenuOpenRef.current) setSidebarHoverOpen(false)
    }, 180)
  }, [clearSidebarTimer])

  const handleSidebarMenuOpenChange = useCallback((open: boolean) => {
    sidebarMenuOpenRef.current = open
    setSidebarMenuOpen(open)
    if (open) clearSidebarTimer()
  }, [clearSidebarTimer])

  useEffect(() => clearSidebarTimer, [clearSidebarTimer])

  useEffect(() => {
    saveSidebarPinned(sidebarPinned)
    if (sidebarPinned) {
      clearSidebarTimer()
      setSidebarHoverOpen(false)
    }
  }, [clearSidebarTimer, sidebarPinned])

  useEffect(() => {
    saveSidebarWidth(sidebarWidth)
  }, [sidebarWidth])

  useEffect(() => {
    saveSecondaryWindowRatio(secondaryWindowRatio)
  }, [secondaryWindowRatio])

  useEffect(() => {
    saveSessionDisplayPreferences(sessionDisplayPreferences)
  }, [sessionDisplayPreferences])

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const media = window.matchMedia("(max-width: 767px)")
    const onChange = () => setIsMobileViewport(media.matches)
    onChange()
    media.addEventListener("change", onChange)
    return () => media.removeEventListener("change", onChange)
  }, [])

  const draftsStore = useMemo(() => {
    try {
      return new DraftStore(window.localStorage, window.localStorage)
    } catch {
      return null
    }
  }, [])
  const authority = web.harnessId !== null && web.principal !== null ? `${web.harnessId}:${web.principal}` : null
  const draft = active === null ? null : (drafts[active] ?? null)

  const setSessionView = useCallback((sessionId: string, next: ViewName) => {
    setViews((current) => ({ ...current, [sessionId]: next }))
    saveView(sessionId, next)
  }, [])

  const session = active === null ? undefined : sessions.find((candidate) => candidate.id === active)
  const activeForkedFrom: ForkProvenance | null = session?.forkedFrom ?? projection?.forkedFrom ?? null
  const baseChatProjection = useMemo(
    () => (active === null ? undefined : buildChatProjection(semantic?.entries, projection ?? emptyProjection(active))),
    [active, projection, semantic?.entries],
  )
  const {
    projection: chatProjection,
    placeholderActive: rewindPlaceholderActive,
    completed: rewindCompleted,
  } = useMemo(() => {
    if (baseChatProjection === undefined) {
      return { projection: undefined, placeholderActive: false, completed: false }
    }
    return applyPendingRewindOverlay(baseChatProjection, pendingRewind)
  }, [baseChatProjection, pendingRewind])
  const sessionViewEntries = useMemo(
    () => (active === null ? [] : buildSessionEntries(semantic?.entries ?? [], projection)),
    [active, projection, semantic?.entries],
  )
  const projectionCaughtUp = session !== undefined ? (projection?.lastSeq ?? 0) >= session.lastSeq : projection !== undefined
  const semanticLoaded = semantic !== undefined
  const viewCaughtUp =
    projectionCaughtUp && (semanticLoaded || (session?.lastSeq ?? 0) <= 1 || (projection?.items.length ?? 0) > 0)

  const contentReady =
    active !== null &&
    (currentView === "chat"
      ? viewCaughtUp
      : currentView === "session"
        ? semanticLoaded || sessionViewEntries.length > 0
        : checkpointWindowSnapshotState !== null)

  const scrollMemoryKey = active === null ? null : `${active}:${currentView}`
  const contentVersion =
    currentView === "chat"
      ? `${active ?? ""}:chat:${chatProjection?.items.length ?? 0}:${projection?.lastSeq ?? 0}`
      : currentView === "session"
        ? `${active ?? ""}:session:${sessionViewEntries.length}:${semantic?.revision ?? ""}:${projection?.lastSeq ?? 0}`
        : `${active ?? ""}:window-snapshots:${checkpointWindowSnapshotState?.snapshot.id ?? ""}`

  const clearPinTarget = useCallback(() => {
    setPinTarget(null)
  }, [])

  const scrollController = useSessionScroll({
    scrollerRef: scroller,
    contentRef: scrollContentRef,
    composerDockRef,
    memoryKey: scrollMemoryKey,
    enabled: active !== null && currentView !== "window-snapshots",
    contentReady,
    pinTarget,
    onPinSettled: clearPinTarget,
    externalNavigationPending:
      (pendingParentNavigation !== null && pendingParentNavigation.sessionId === active) ||
      (pendingForkPointNavigation !== null && pendingForkPointNavigation.sessionId === active) ||
      (pendingForkParentNavigation !== null && pendingForkParentNavigation.sessionId === active),
    contentVersion,
  })

  const switchView = useCallback(
    (sessionId: string, next: ViewName) => {
      if (sessionId === active && currentView === next) return
      const scrollerEl = scroller.current
      if (sessionId === active && scrollerEl !== null) {
        scrollController.saveCurrentPosition(`${sessionId}:${currentView}`)
        if (currentView === "chat" && next === "session") {
          const scrollerRect = scrollerEl.getBoundingClientRect()
          const headerHeight =
            scrollerEl.parentElement?.querySelector<HTMLElement>("[data-slot='workspace-header']")?.getBoundingClientRect().height ?? 44
          const headerBottom = scrollerRect.top + headerHeight
          const viewportBottom = scrollerRect.bottom
          const anchors = [...scrollerEl.querySelectorAll<HTMLElement>("[data-user-anchor]")].flatMap((node) => {
            const anchor = node.dataset.userAnchor
            if (!anchor) return []
            const rect = node.getBoundingClientRect()
            return [{ anchor, top: rect.top, bottom: rect.bottom }]
          })
          const nextAnchor = selectFocusedChatAnchor({
            metrics: {
              scrollTop: scrollerEl.scrollTop,
              scrollHeight: scrollerEl.scrollHeight,
              clientHeight: scrollerEl.clientHeight,
            },
            headerBottom,
            viewportBottom,
            anchors,
          })
          if (nextAnchor !== null) {
            const nextPinId = `transition:${sessionId}:${nextAnchor}:${Date.now()}`
            preservedPinIdRef.current = nextPinId
            setPinTarget({
              id: nextPinId,
              memoryKey: `${sessionId}:session`,
              selector: `[data-user-anchor="${escapeAttr(nextAnchor)}"]`,
              spacerSelector: "[data-slot='session-extra-space']",
              transcriptSelector: "[data-slot='session-transcript']",
              mode: "anchor",
              allowElasticSpace: false,
              topGap: 12,
            })
          } else {
            preservedPinIdRef.current = null
            setPinTarget(null)
          }
          setEnsureAnchorVisible(nextAnchor)
        } else {
          preservedPinIdRef.current = null
          setPinTarget(null)
          setEnsureAnchorVisible(null)
        }
      }
      setSessionView(sessionId, next)
    },
    [active, currentView, scrollController, setSessionView],
  )

  const inspectModelCall = useCallback(
    (modelCallId: string) => {
      if (active === null) return
      setSelectedCheckpointWindowSnapshot({ sessionId: active, modelCallId })
      switchView(active, "window-snapshots")
    },
    [active, switchView],
  )

  useEffect(() => {
    if (active === null || authority === null || draftsStore === null) return
    const record = draftsStore.load(authority, active)
    setDrafts((current) => (current[active] === undefined ? { ...current, [active]: record.active } : current))
    for (const attachment of record.active?.attachments ?? []) {
      if (attachment.state !== "ready" || attachment.stagingUploadId === undefined) {
        if (attachment.state === "ready" && attachment.stagingUploadId === undefined) {
          draftsStore.expireAttachment(authority, active, attachment.uploadId)
          setDrafts((current) => ({ ...current, [active]: draftsStore.load(authority, active).active }))
        }
        continue
      }
      void client
        .uploadStatus(attachment.stagingUploadId)
        .then((uploadState) => {
          if (uploadState.attachmentId === undefined) {
            draftsStore.expireAttachment(authority, active, attachment.stagingUploadId!)
            const refreshed = draftsStore.load(authority, active)
            setDrafts((current) => ({ ...current, [active]: refreshed.active }))
          }
        })
        .catch(() => {
          draftsStore.expireAttachment(authority, active, attachment.stagingUploadId!)
          setDrafts((current) => ({ ...current, [active]: draftsStore.load(authority, active).active }))
        })
    }
  }, [active, authority, client, draftsStore])

  useEffect(() => {
    setRenderFailureReporter(() => webClient.reportDiagnostic("web.render_failure", { "web.error_type": "component_error" }))
    setDraftFailureReporter(() =>
      webClient.reportDiagnostic("web.draft", { "web.operation": "save", "web.outcome": "unavailable" }),
    )
    return () => {
      setRenderFailureReporter(null)
      setDraftFailureReporter(null)
    }
  }, [webClient])

  useEffect(() => {
    if (active === null || authority === null || draftsStore === null) return
    const unsupported = draftsStore.unsupported(authority, active)
    setUnsupportedDrafts(unsupported)
    setRecoverables(draftsStore.candidates(authority, active).filter(isNonEmptyDraft))
    if (unsupported.length > 0) toast(`${unsupported.length} saved draft record(s) use an unsupported format.`)
  }, [active, authority, draftsStore])

  useEffect(() => {
    if (status !== "connected" || !sessionsLoaded) return
    const known = new Set(sessions.map((candidate) => candidate.id))
    const missing = Object.keys(web.sessions)
      .filter((sessionId) => !known.has(sessionId))
      .sort()
    if (missing.length === 0) {
      sessionRefreshKeyRef.current = null
      return
    }
    const missingKey = missing.join(",")
    if (sessionRefreshKeyRef.current === missingKey) return
    sessionRefreshKeyRef.current = missingKey
    void client.refreshSessions().catch(() => {
      if (sessionRefreshKeyRef.current === missingKey) sessionRefreshKeyRef.current = null
    })
  }, [client, sessions, sessionsLoaded, status, web.sessions])

  useEffect(() => {
    if (active === null) return
    if (semantic === undefined) void client.reloadSemantic(active).catch(() => {})
  }, [active, client, semantic])

  useEffect(() => {
    if (active === null || semantic === undefined) return
    const refs: Array<{ readonly contentId: string; readonly referenceId: string; readonly mediaType: string }> = []
    for (const pageItem of semantic.entries) {
      const entry = pageItem.entry
      if (entry.kind === "user-message") {
        for (const part of entry.parts) {
          if (part.kind === "attachment") {
            refs.push({
              contentId: part.content.contentId,
              referenceId: part.attachmentId,
              mediaType: part.content.mediaType,
            })
          }
        }
      } else if (entry.kind === "agent-message") {
        for (const part of entry.parts) {
          if (part.kind !== "text") {
            refs.push({
              contentId: part.content.contentId,
              referenceId: part.referenceId ?? entry.id,
              mediaType: part.content.mediaType,
            })
          }
        }
      } else if (entry.kind === "agent-tool") {
        for (const part of entry.tool.result?.content ?? []) {
          if (part.kind === "media") {
            refs.push({
              contentId: part.content.contentId,
              referenceId: entry.id,
              mediaType: part.content.mediaType,
            })
          }
        }
      }
    }
    if (refs.length > 0) client.preloadImageMedia(active, refs)
  }, [active, client, semantic])

  useEffect(() => {
    if (typeof document === "undefined") return
    const onVisibility = () => setPageVisible(document.visibilityState === "visible")
    document.addEventListener("visibilitychange", onVisibility)
    return () => document.removeEventListener("visibilitychange", onVisibility)
  }, [])

  useEffect(() => {
    inFlightReadRef.current = null
  }, [active])

  useEffect(() => {
    const state = active === null ? undefined : web.sessions[active]
    const { nextCursor, shouldClearRead } = evaluateAutoClearRead({
      activeSessionId: active,
      currentView,
      webLive: web.status === "live",
      pageVisible,
      sessionState: state,
      cursor: autoReadCursorRef.current,
    })
    autoReadCursorRef.current = nextCursor
    if (!shouldClearRead || active === null || state === undefined) {
      if (state === undefined || !state.unread) inFlightReadRef.current = null
      return
    }
    const readKey = autoClearReadKey(active, state.readGeneration)
    if (inFlightReadRef.current === readKey) return
    inFlightReadRef.current = readKey
    void webClient
      .command({
        kind: "read.set",
        operationId: randomId(),
        sessionId: active,
        unread: false,
        generation: state.readGeneration,
      })
      .then((receipt) => {
        if (inFlightReadRef.current === readKey) {
          inFlightReadRef.current = null
          if (receipt.outcome === "confirmed" && webClient.snapshot().sessions[active]?.unread === true) {
            setAutoReadResetTick((tick) => tick + 1)
          }
        }
      })
      .catch(() => {
        if (inFlightReadRef.current === readKey) inFlightReadRef.current = null
      })
  }, [active, autoReadResetTick, currentView, pageVisible, web.sessions, web.status, webClient])

  useEffect(() => {
    if (pendingRewind === null) return
    if (
      pendingRewind.sessionId !== active ||
      rewindCompleted ||
      projection?.items.some((item) => item.kind === "error" && item.seq > pendingRewind.baseLastSeq) === true
    ) {
      setPendingRewind(null)
    }
  }, [active, pendingRewind, projection?.items, rewindCompleted])

  // Reset pin-at-top tracking whenever the active session or view changes,
  // preserving an anchor pin intentionally scheduled for this transition (fork or Chat -> Session).
  useLayoutEffect(() => {
    pendingPinRef.current = false
    lastSeenPinKeyRef.current = null
    seenPinKeysRef.current.clear()
    const preservedId = preservedPinIdRef.current
    preservedPinIdRef.current = null
    setPinTarget((current) => (preservedId !== null && current?.id === preservedId ? current : null))
  }, [active, currentView])

  // Detect newly arrived user-role blocks and trigger pin-at-top with elastic room before paint:
  // - In Chat view: human user and external peer-agent bubbles.
  // - In Session view: developer messages, human user messages, and external peer-agent messages.
  useLayoutEffect(() => {
    if (active === null || !contentReady) return
    if (currentView === "chat") {
      if (chatProjection === undefined) return
      let latestUser: UserItem | undefined
      for (let i = chatProjection.items.length - 1; i >= 0; i--) {
        const candidate = chatProjection.items[i]
        if (candidate !== undefined && candidate.kind === "user") {
          latestUser = candidate
          break
        }
      }
      const stableId = latestUser === undefined ? "" : (latestUser.messages[0]?.id ?? latestUser.id)
      const latestKey = latestUser === undefined ? "" : `chat:${stableId}:${latestUser.messages.length}`
      if (lastSeenPinKeyRef.current === null) {
        for (const candidate of chatProjection.items) {
          if (candidate.kind !== "user") continue
          const id = candidate.messages[0]?.id ?? candidate.id
          seenPinKeysRef.current.add(`chat:${id}:${candidate.messages.length}`)
        }
        lastSeenPinKeyRef.current = latestKey
        return
      }
      if (rewindPlaceholderActive && latestUser !== undefined && pendingRewind !== null) {
        const selector = `[data-user-message-id="${escapeAttr(stableId)}"]`
        if (pendingPinRef.current) {
          setPinTarget((current) =>
            current !== null && current.selector === selector
              ? current
              : {
                  id: `${latestKey}:rewind:${pendingRewind.targetRunId}`,
                  memoryKey: `${active}:chat`,
                  selector,
                  spacerSelector: "[data-slot='chat-extra-space']",
                  transcriptSelector: "[data-slot='chat-transcript']",
                },
          )
        }
        return
      }
      if (latestUser !== undefined && latestKey !== lastSeenPinKeyRef.current) {
        lastSeenPinKeyRef.current = latestKey
        const alreadySeen = seenPinKeysRef.current.has(latestKey)
        seenPinKeysRef.current.add(latestKey)
        if (!alreadySeen && (pendingPinRef.current || scrollController.isStuckToBottom())) {
          pendingPinRef.current = false
          setPinTarget({
            id: latestKey,
            memoryKey: `${active}:chat`,
            selector: `[data-user-message-id="${escapeAttr(stableId)}"]`,
            spacerSelector: "[data-slot='chat-extra-space']",
            transcriptSelector: "[data-slot='chat-transcript']",
          })
        }
      }
      return
    }

    if (currentView === "session") {
      let latestRoleAnchor: string | null = null
      for (let i = sessionViewEntries.length - 1; i >= 0; i--) {
        const candidate = sessionViewEntries[i]
        if (candidate !== undefined && candidate.pinAnchor !== null) {
          latestRoleAnchor = candidate.pinAnchor
          break
        }
      }
      const latestKey = latestRoleAnchor === null ? "" : `session:${latestRoleAnchor}`
      if (lastSeenPinKeyRef.current === null) {
        for (const candidate of sessionViewEntries) {
          if (candidate.pinAnchor !== null) seenPinKeysRef.current.add(`session:${candidate.pinAnchor}`)
        }
        lastSeenPinKeyRef.current = latestKey
        return
      }
      if (latestRoleAnchor !== null && latestKey !== lastSeenPinKeyRef.current) {
        lastSeenPinKeyRef.current = latestKey
        const alreadySeen = seenPinKeysRef.current.has(latestKey)
        seenPinKeysRef.current.add(latestKey)
        if (!alreadySeen && (pendingPinRef.current || scrollController.isStuckToBottom())) {
          pendingPinRef.current = false
          setPinTarget({
            id: latestKey,
            memoryKey: `${active}:session`,
            selector: `[data-pin-anchor="${escapeAttr(latestRoleAnchor)}"]`,
            spacerSelector: "[data-slot='session-extra-space']",
            transcriptSelector: "[data-slot='session-transcript']",
            topGap: 12,
          })
        }
      }
    }
  }, [active, chatProjection, contentReady, currentView, pendingRewind, rewindPlaceholderActive, scrollController, sessionViewEntries])

  const latestCheckpointWindowSnapshotId =
    semantic?.latestCheckpointWindowSnapshotId ?? observation?.checkpointWindow.latestSnapshotId ?? null

  useEffect(() => {
    if (currentView !== "window-snapshots" || checkpointWindowSnapshotState === null) return
    if (pendingParentNavigationRef.current !== null && pendingParentNavigationRef.current.sessionId === active) return
    requestAnimationFrame(() => {
      const el = scroller.current
      if (el !== null) el.scrollTop = el.scrollHeight
    })
  }, [active, checkpointWindowSnapshotState, currentView])

  useEffect(() => {
    setSelectedCheckpointWindowSnapshot(null)
  }, [active])

  useEffect(() => {
    if (active === null) {
      setCheckpointWindowSnapshotState(null)
      return
    }
    const pinned =
      selectedCheckpointWindowSnapshot !== null && selectedCheckpointWindowSnapshot.sessionId === active
        ? selectedCheckpointWindowSnapshot
        : null
    const latestId = latestCheckpointWindowSnapshotId
    if (pinned === null && latestId === null) {
      setCheckpointWindowSnapshotState(null)
      return
    }
    let cancelled = false
    const request =
      pinned !== null
        ? "snapshotId" in pinned
          ? client.checkpointWindowSnapshot(active, pinned.snapshotId)
          : client.checkpointWindowSnapshotForCall(active, pinned.modelCallId)
        : client.checkpointWindowSnapshot(active, latestId!)
    void request
      .then(async (snapshot) => {
        if (cancelled) return
        const replayedOpaqueCallIds = snapshot.items.flatMap((item) =>
          item.kind === "agent-thought" && item.opaque && item.modelCallId !== null ? [item.modelCallId] : [],
        )
        const callIds = [...new Set([snapshot.modelCallId, ...replayedOpaqueCallIds])].slice(0, 100)
        const usage = await client.modelUsage(active, callIds).catch(() => [])
        if (!cancelled) setCheckpointWindowSnapshotState({ snapshot, usage })
      })
      .catch(() => {
        if (!cancelled) {
          if (pinned !== null) {
            setSelectedCheckpointWindowSnapshot(null)
            toast.error("That window snapshot is no longer retained.")
          } else {
            setCheckpointWindowSnapshotState(null)
          }
        }
      })
    return () => {
      cancelled = true
    }
  }, [active, client, latestCheckpointWindowSnapshotId, selectedCheckpointWindowSnapshot])

  const lastNonSnapshotViewRef = useRef<"chat" | "session">("chat")

  useEffect(() => {
    if (currentView !== "window-snapshots") {
      lastNonSnapshotViewRef.current = currentView
    }
  }, [currentView])

  const onNewRef = useRef<() => void>(() => {})

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (isPrimaryModifierClick(event) && (event.code === "Comma" || event.key === ",")) {
        event.preventDefault()
        setSettingsOpen((open) => !open)
        return
      }
      const altOnly = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      if (altOnly && (event.code === "KeyI" || event.key.toLowerCase() === "i")) {
        event.preventDefault()
        if (active === null) return
        const nextView =
          currentView === "window-snapshots"
            ? lastNonSnapshotViewRef.current
            : currentView === "chat"
              ? "session"
              : "chat"
        switchView(active, nextView)
        return
      }
      if (altOnly && (event.code === "KeyN" || event.key.toLowerCase() === "n")) {
        event.preventDefault()
        onNewRef.current()
        return
      }
      if (altOnly && (event.code === "KeyS" || event.key.toLowerCase() === "s")) {
        const hasSecondary =
          active !== null &&
          (currentView === "chat" ||
            currentView === "session" ||
            (currentView === "window-snapshots" && checkpointWindowSnapshotState !== null))
        if (hasSecondary) {
          event.preventDefault()
          setSecondaryWindowOpenSynced((open) => !open)
        }
        return
      }
      if (event.key === "Escape" && !event.defaultPrevented) {
        const target = event.target as HTMLElement | null
        if (target?.closest("select, [role='dialog'], [role='alertdialog'], [role='listbox'], [role='menu'], details[open]")) return
        if (
          secondaryWindowOpen &&
          active !== null &&
          (currentView === "chat" ||
            currentView === "session" ||
            (currentView === "window-snapshots" && checkpointWindowSnapshotState !== null))
        ) {
          event.preventDefault()
          setSecondaryWindowOpenSynced(false)
          return
        }
        if (active !== null) switchView(active, "chat")
        return
      }
      const target = event.target as HTMLElement | null
      if (!shortcuts.typeToFocus || event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1) return
      if (settingsOpen) return
      if (target?.closest("input, textarea, select, button, a, [contenteditable='true'], [role='dialog'], [role='alertdialog']")) return
      const composer = document.querySelector<HTMLTextAreaElement>("[aria-label='Message']")
      if (composer === null) return
      composer.focus()
      const start = composer.selectionStart
      const end = composer.selectionEnd
      const next = composer.value.slice(0, start) + event.key + composer.value.slice(end)
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
      if (setter !== undefined) setter.call(composer, next)
      else composer.value = next
      composer.dispatchEvent(new Event("input", { bubbles: true }))
      composer.selectionStart = composer.selectionEnd = start + 1
      event.preventDefault()
    }
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  }, [
    active,
    checkpointWindowSnapshotState,
    currentView,
    secondaryWindowOpen,
    setSessionView,
    settingsOpen,
    shortcuts,
    switchView,
  ])

  useEffect(() => {
    saveShortcutPreferences(shortcuts)
  }, [shortcuts])

  const openParentSession = (target: ParentSessionNavigation) => {
    pendingParentNavigationRef.current = target
    setPendingParentNavigation(target)
    openSession(target.sessionId, false)
  }

  const forkAlignRafRef = useRef<number | null>(null)
  const scheduleForkAlign = useCallback((align: () => void) => {
    if (forkAlignRafRef.current !== null) {
      cancelAnimationFrame(forkAlignRafRef.current)
    }
    forkAlignRafRef.current = requestAnimationFrame(() => {
      forkAlignRafRef.current = null
      align()
    })
  }, [])
  useEffect(
    () => () => {
      if (forkAlignRafRef.current !== null) {
        cancelAnimationFrame(forkAlignRafRef.current)
        forkAlignRafRef.current = null
      }
    },
    [],
  )

  const navigateToForkPoint = () => {
    if (active === null || activeForkedFrom === null) return
    scrollController.saveCurrentPosition(`${active}:${currentView}`)
    preservedPinIdRef.current = null
    setPinTarget(null)
    setEnsureAnchorVisible(FORK_POINT_ANCHOR)
    lastForkPointCursorRef.current = null
    setPendingForkPointNavigation({ sessionId: active, requestId: Date.now() })
    setSessionView(active, "session")
  }

  const openForkParent = (target: ForkProvenance) => {
    lastForkParentCursorRef.current = null
    preservedPinIdRef.current = null
    setPinTarget(null)
    if (target.runId !== null) {
      setPendingForkParentNavigation({
        sessionId: target.sessionId,
        runId: target.runId,
        requestId: Date.now(),
      })
    } else {
      setPendingForkParentNavigation(null)
    }
    openSession(target.sessionId, false)
    setSessionView(target.sessionId, "session")
  }

  const openSession = (sessionId: string, attention: boolean, options?: { readonly forceChat?: boolean }) => {
    setMobileSidebarOpen(false)
    if (!sidebarPinned) setSidebarHoverOpen(false)
    setPendingForkParentNavigation((current) => (current !== null && current.sessionId !== sessionId ? null : current))
    if (active !== null && active !== sessionId) {
      scrollController.saveCurrentPosition(`${active}:${currentView}`)
    }
    clearAutoReadSuppression(sessionId)
    void client.open(sessionId).catch(() => {
      setPendingForkParentNavigation((current) => (current?.sessionId === sessionId ? null : current))
    })
    if (attention || options?.forceChat === true) {
      setSessionView(sessionId, "chat")
      if (attention) {
        requestAnimationFrame(() => document.querySelector("[data-attention]")?.scrollIntoView({ block: "center" }))
      }
    } else {
      const next = views[sessionId] ?? savedViews()[sessionId] ?? "chat"
      setViews((current) => ({ ...current, [sessionId]: next }))
    }
  }

  const openSessionFromUrl = useCallback(
    async (sessionId: string) => {
      setMobileSidebarOpen(false)
      if (!sidebarPinned) setSidebarHoverOpen(false)
      setPendingForkParentNavigation((current) => (current !== null && current.sessionId !== sessionId ? null : current))
      clearAutoReadSuppression(sessionId)
      try {
        await client.open(sessionId)
        const next = savedViews()[sessionId] ?? "chat"
        setViews((current) => (current[sessionId] === undefined ? { ...current, [sessionId]: next } : current))
      } catch (failure) {
        setPendingForkParentNavigation((current) => (current?.sessionId === sessionId ? null : current))
        suppressPushRef.current = true
        client.close()
        if (window.location.pathname !== "/") {
          window.history.replaceState(null, "", "/")
        }
        toast.error(failure instanceof Error ? failure.message : "Session not found")
      }
    },
    [clearAutoReadSuppression, client, sidebarPinned],
  )

  // Hydrate direct `/sessions/<id>` URL navigation once the harness session list is ready.
  useEffect(() => {
    if (status !== "connected" || !sessionsLoaded || initialUrlHandledRef.current) return
    initialUrlHandledRef.current = true
    let returnPath: string | null = null
    try {
      returnPath = window.sessionStorage.getItem(SIGN_IN_RETURN_PATH_KEY)
      if (returnPath !== null) window.sessionStorage.removeItem(SIGN_IN_RETURN_PATH_KEY)
    } catch {}
    if (active !== null) {
      setInitialUrlPending(false)
      return
    }
    const directId = parseSessionPath(window.location.pathname)
    const savedId = directId === null && returnPath !== null ? parseSessionPath(returnPath) : null
    const targetId = directId ?? savedId
    if (targetId === null) {
      setInitialUrlPending(false)
      return
    }
    if (savedId !== null) {
      window.history.replaceState({ sessionId: targetId }, "", sessionPath(targetId))
    }
    suppressPushRef.current = true
    void openSessionFromUrl(targetId)
    setInitialUrlPending(false)
  }, [active, openSessionFromUrl, sessionsLoaded, status])

  // Follow browser Back / Forward navigation between sessions and the home screen.
  useEffect(() => {
    const onPopState = () => {
      const targetId = parseSessionPath(window.location.pathname)
      suppressPushRef.current = true
      if (targetId === null) {
        client.close()
      } else {
        void openSessionFromUrl(targetId)
      }
    }
    window.addEventListener("popstate", onPopState)
    return () => window.removeEventListener("popstate", onPopState)
  }, [client, openSessionFromUrl])

  // Keep the browser URL synchronized with the active session id.
  useEffect(() => {
    if (!initialUrlHandledRef.current) return
    const currentUrlId = parseSessionPath(window.location.pathname)
    if (suppressPushRef.current) {
      suppressPushRef.current = false
      if (active !== null && currentUrlId !== active) {
        window.history.replaceState({ sessionId: active }, "", sessionPath(active))
      }
      return
    }
    if (active !== null && currentUrlId !== active) {
      window.history.pushState({ sessionId: active }, "", sessionPath(active))
    } else if (active === null && currentUrlId !== null) {
      window.history.pushState(null, "", "/")
    }
  }, [active])

  const onCommand = (command: Parameters<WebStateClient["command"]>[0]) => {
    if (command.kind === "read.set") {
      if (command.sessionId === active) {
        if (command.unread) {
          autoReadCursorRef.current = applyLocalReadCommand(
            autoReadCursorRef.current,
            active,
            command,
            web.sessions[command.sessionId]?.readGeneration ?? 0,
          )
          inFlightReadRef.current = null
        } else {
          clearAutoReadSuppression(command.sessionId)
        }
      }
    }
    void webClient
      .command(command)
      .then((receipt) => {
        if (receipt.outcome !== "confirmed") {
          toast.error(receipt.message ?? `Operation ${receipt.outcome}`)
        } else if (command.kind === "organization.set" || command.kind === "file.manual") {
          const opId = command.operationId
          toast("Session updated", {
            action: {
              label: "Undo",
              onClick: () => {
                void webClient
                  .command({ kind: "undo", operationId: randomId(), undoOf: opId })
                  .then((undoReceipt) => {
                    if (undoReceipt.outcome !== "confirmed") toast.error(undoReceipt.message ?? "Undo refused")
                  })
                  .catch(() => {})
              },
            },
          })
        }
      })
      .catch((failure: unknown) =>
        toast.error(
          failure instanceof UncertainOperation
            ? `Uncertain: ${failure.operationId}`
            : failure instanceof Error
              ? failure.message
              : "Organization update failed",
        ),
      )
  }

  const onNew = () => {
    setMobileSidebarOpen(false)
    if (!sidebarPinned) setSidebarHoverOpen(false)
    setPendingForkParentNavigation(null)
    setStarterDraft(createStarterDraft())
    if (active !== null) {
      client.close()
    } else if (window.location.pathname !== "/") {
      window.history.pushState(null, "", "/")
    }
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>("[aria-label='Message']")?.focus()
    })
  }
  onNewRef.current = onNew

  const reveal = (target: string) => {
    if (active === null) return
    scrollController.saveCurrentPosition(`${active}:${currentView}`)
    const separator = target.indexOf(":")
    const id = separator > 0 ? target.slice(separator + 1) : ""
    if (id !== "") setEnsureAnchorVisible(id)
    setSessionView(active, "session")
    requestAnimationFrame(() => {
      if (separator <= 0) return
      const kind = target.slice(0, separator)
      if (kind === "session" || id === "") return
      const selector = kind === "tool" ? `[data-tool-id="${escapeAttr(id)}"]` : `[data-thought-id="${escapeAttr(id)}"]`
      scrollController.runProgrammaticScroll(() => {
        document.querySelector(selector)?.scrollIntoView({ block: "center" })
      })
    })
  }

  const handleToggleSidebar = () => {
    if (window.matchMedia("(max-width: 767px)").matches) {
      setMobileSidebarOpen((open) => !open)
    } else {
      setSidebarPinned((pinned) => !pinned)
    }
  }

  const openSettings = (tab: SettingsTab = "appearance") => {
    setSettingsTab(tab)
    setSettingsOpen(true)
  }

  const attentionCount = sessions.filter(
    (candidate) => web.sessions[candidate.id]?.needsHuman === true || (observations[candidate.id]?.attention.length ?? 0) > 0,
  ).length
  const activeTitle =
    active === null
      ? ""
      : sessionDisplayTitle(
          session,
          chatProjection ?? projection,
          models,
          active,
          active === pendingFirstMessageSessionId ? pendingFirstMessageText : null,
        )
  const activePendingUploads = useMemo(
    () => (active === null ? [] : pendingUploads.filter((entry) => entry.sessionId === active)),
    [active, pendingUploads],
  )

  const isEmptyChat =
    activePendingUploads.length === 0 &&
    isEmptyChatStage({
      activeSessionId: active,
      currentView,
      viewCaughtUp,
      projection: chatProjection ?? projection,
      observation,
      pendingFirstMessageSessionId,
    })

  const sessionHasConfiguredModel = useCallback(
    (targetSessionId: string) => {
      const targetDraft = targetSessionId === active ? draft : (drafts[targetSessionId] ?? null)
      const targetProjection = targetSessionId === active ? (chatProjection ?? projection) : allProjections[targetSessionId]
      const targetSummary = sessions.find((candidate) => candidate.id === targetSessionId)
      const targetModelId =
        targetDraft?.selection.model?.id ??
        targetProjection?.model ??
        targetSummary?.selection.model.id ??
        targetSummary?.agent.model.id ??
        null
      return targetModelId !== null && models.some((candidate) => candidate.id === targetModelId)
    },
    [active, allProjections, chatProjection, draft, drafts, models, projection, sessions],
  )

  const handleRetrySession = useCallback(
    async (targetSessionId: string) => {
      if (!sessionHasConfiguredModel(targetSessionId)) return
      setRetryingSessionId(targetSessionId)
      const targetDraft = targetSessionId === active ? draft : null
      const selection =
        targetDraft !== null && Object.keys(targetDraft.selection).length > 0 ? targetDraft.selection : undefined
      try {
        await client.retrySession(targetSessionId, selection)
        if (targetDraft !== null && selection !== undefined) {
          const cleared = { ...targetDraft, selection: {}, updatedAt: Date.now() }
          setDrafts((current) => ({ ...current, [targetSessionId]: cleared }))
          if (authority !== null && draftsStore !== null) {
            draftsStore.save(authority, targetSessionId, {
              text: cleared.text,
              mode: cleared.mode,
              selection: {},
              attachments: cleared.attachments,
            })
          }
        }
      } catch (failure) {
        toast.error(failure instanceof Error ? failure.message : "Retry failed")
      } finally {
        setRetryingSessionId((current) => (current === targetSessionId ? null : current))
      }
    },
    [active, authority, client, draft, draftsStore, sessionHasConfiguredModel],
  )

  useEffect(() => {
    if (pendingParentNavigation === null) return
    if (active !== pendingParentNavigation.sessionId) return
    const el = scroller.current
    if (el === null) return

    const clearPending = () => {
      pendingParentNavigationRef.current = null
      setPendingParentNavigation(null)
      scrollController.settleExternalNavigation()
    }

    const alignSelector = (selector: string): (() => void) | null => {
      const align = () => {
        const node = el.querySelector<HTMLElement>(selector)
        if (node === null) return false
        const scrollerRect = el.getBoundingClientRect()
        const nodeRect = node.getBoundingClientRect()
        const headerHeight =
          el.parentElement?.querySelector<HTMLElement>("[data-slot='workspace-header']")?.getBoundingClientRect().height ?? 44
        const topInContent = nodeRect.top - scrollerRect.top + el.scrollTop
        el.scrollTop = Math.max(0, topInContent - headerHeight - 16)
        scrollController.settleExternalNavigation()
        return true
      }
      if (!align()) return null
      const raf = requestAnimationFrame(() => {
        align()
      })
      return () => cancelAnimationFrame(raf)
    }

    if (currentView === "chat") {
      if (projection === undefined || !viewCaughtUp) return
      const anchor = findParentMessageChatAnchor(
        projection,
        pendingParentNavigation.targetSessionId,
        pendingParentNavigation.inputId,
        semantic?.entries,
      )
      if (anchor !== null) setEnsureAnchorVisible(anchor)
      const cleanup = anchor !== null ? alignSelector(`[data-user-anchor="${escapeAttr(anchor)}"]`) : null
      clearPending()
      return cleanup ?? undefined
    }

    if (currentView === "session") {
      if (semantic === undefined) return
      const matched = findParentMessageSemanticEntry(
        semantic.entries,
        pendingParentNavigation.targetSessionId,
        pendingParentNavigation.inputId,
      )
      if (matched !== null) setEnsureAnchorVisible(matched.entry.id)
      const cleanup = matched !== null ? alignSelector(`[data-entry-id="${escapeAttr(matched.entry.id)}"]`) : null
      clearPending()
      return cleanup ?? undefined
    }

    if (currentView === "window-snapshots") {
      if (semantic === undefined) return
      if (semantic.latestCheckpointWindowSnapshotId === null) {
        clearPending()
        return
      }
      if (
        checkpointWindowSnapshotState === null ||
        checkpointWindowSnapshotState.snapshot.id !== semantic.latestCheckpointWindowSnapshotId
      ) {
        return
      }
      const matched = findParentMessageSemanticEntry(
        semantic.entries,
        pendingParentNavigation.targetSessionId,
        pendingParentNavigation.inputId,
      )
      const cleanup = matched !== null ? alignSelector(`[data-source-entry-id="${escapeAttr(matched.entry.id)}"]`) : null
      clearPending()
      return cleanup ?? undefined
    }
  }, [active, checkpointWindowSnapshotState, currentView, pendingParentNavigation, projection, semantic, viewCaughtUp])

  useEffect(() => {
    if (pendingForkPointNavigation === null) return
    if (active !== pendingForkPointNavigation.sessionId) {
      setPendingForkPointNavigation(null)
      return
    }
    if (currentView !== "session" || semantic === undefined) return
    const el = scroller.current
    if (el === null) return

    const alignForkPoint = () => {
      const node = el.querySelector<HTMLElement>("[data-slot='fork-point-block']")
      if (node === null) return false
      const scrollerRect = el.getBoundingClientRect()
      const nodeRect = node.getBoundingClientRect()
      const headerHeight =
        el.parentElement?.querySelector<HTMLElement>("[data-slot='workspace-header']")?.getBoundingClientRect().height ?? 44
      const topInContent = nodeRect.top - scrollerRect.top + el.scrollTop
      scrollController.runProgrammaticScroll((target) => {
        target.scrollTop = Math.max(0, topInContent - headerHeight - 16)
      })
      scrollController.settleExternalNavigation()
      return true
    }

    if (alignForkPoint()) {
      scheduleForkAlign(() => {
        alignForkPoint()
      })
      setPendingForkPointNavigation(null)
      return
    }

    if (semantic.olderEntriesCursor !== null) {
      if (!semantic.loadingOlderEntries && lastForkPointCursorRef.current !== semantic.olderEntriesCursor) {
        lastForkPointCursorRef.current = semantic.olderEntriesCursor
        void client.loadOlderSemanticEntries(active).catch(() => {
          setPendingForkPointNavigation(null)
          scrollController.settleExternalNavigation()
        })
      }
      return
    }

    setPendingForkPointNavigation(null)
    scrollController.settleExternalNavigation()
  }, [active, client, currentView, ensureAnchorVisible, pendingForkPointNavigation, scheduleForkAlign, scrollController, semantic])

  useEffect(() => {
    if (pendingForkParentNavigation === null) return
    if (active !== pendingForkParentNavigation.sessionId) return
    if (currentView !== "session" || semantic === undefined) return
    const el = scroller.current
    if (el === null) return

    const matched =
      semantic.entries.find(
        (item) => item.entry.kind === "user-message" && item.entry.turnId === pendingForkParentNavigation.runId,
      ) ?? semantic.entries.find((item) => item.entry.turnId === pendingForkParentNavigation.runId)

    if (matched !== undefined) {
      const alreadyEnsured = ensureAnchorVisible === matched.entry.id
      if (!alreadyEnsured) {
        setEnsureAnchorVisible(matched.entry.id)
      }
      const alignMatched = () => {
        const node = el.querySelector<HTMLElement>(`[data-entry-id="${escapeAttr(matched.entry.id)}"]`)
        if (node === null) return false
        const scrollerRect = el.getBoundingClientRect()
        const nodeRect = node.getBoundingClientRect()
        const headerHeight =
          el.parentElement?.querySelector<HTMLElement>("[data-slot='workspace-header']")?.getBoundingClientRect().height ?? 44
        const topInContent = nodeRect.top - scrollerRect.top + el.scrollTop
        scrollController.runProgrammaticScroll((target) => {
          target.scrollTop = Math.max(0, topInContent - headerHeight - 16)
        })
        scrollController.settleExternalNavigation()
        return true
      }
      if (alignMatched()) {
        scheduleForkAlign(() => {
          alignMatched()
        })
        setPendingForkParentNavigation(null)
        return
      }
      if (alreadyEnsured) {
        setPendingForkParentNavigation(null)
        scrollController.settleExternalNavigation()
      }
      return
    }

    if (semantic.olderEntriesCursor !== null) {
      if (!semantic.loadingOlderEntries && lastForkParentCursorRef.current !== semantic.olderEntriesCursor) {
        lastForkParentCursorRef.current = semantic.olderEntriesCursor
        void client.loadOlderSemanticEntries(active).catch(() => {
          setPendingForkParentNavigation(null)
          scrollController.settleExternalNavigation()
        })
      }
      return
    }

    setPendingForkParentNavigation(null)
    scrollController.settleExternalNavigation()
  }, [active, client, currentView, ensureAnchorVisible, pendingForkParentNavigation, scheduleForkAlign, scrollController, semantic])

  useEffect(() => {
    if (pendingFirstMessageSessionId === null) return
    if (active !== pendingFirstMessageSessionId || (projection?.items.length ?? 0) > 0) {
      setPendingFirstMessage(null)
    }
  }, [active, pendingFirstMessageSessionId, projection?.items.length])

  const floatingVisible = !sidebarPinned && (sidebarHoverOpen || sidebarMenuOpen)

  useEffect(() => {
    setComposerNotifications(null)
    notificationFirstSeen.current.clear()
  }, [active])

  useEffect(() => {
    if (clientError !== null) return
    setDismissedNotificationIds((current) => {
      const next = current.filter((id) => !id.startsWith("client-error:"))
      return next.length === current.length ? current : next
    })
  }, [clientError])

  useEffect(() => {
    if (web.status !== "live") return
    setDismissedNotificationIds((current) => {
      const next = current.filter((id) => !id.startsWith("web-stale:"))
      return next.length === current.length ? current : next
    })
  }, [web.status])

  const notifications = useMemo<ReadonlyArray<NotificationEntry>>(() => {
    const seen = notificationFirstSeen.current
    const stamp = (id: string, explicit?: number): number => {
      if (explicit !== undefined && explicit > 0) return explicit
      const existing = seen.get(id)
      if (existing !== undefined) return existing
      const now = Date.now()
      seen.set(id, now)
      return now
    }

    const list: NotificationEntry[] = []

    if (clientError !== null) {
      const id = `client-error:${clientError}`
      list.push({
        id,
        kind: "notice",
        tone: "destructive",
        timestamp: stamp(id),
        message: clientError,
        actionLabel: "Sign in again",
        onAction: () => client.signOut(),
      })
    }

    const activeCanRetry =
      active !== null && observation?.execution.canRetry === true && sessionHasConfiguredModel(active)
    const activeRetryReason = observation?.execution.retryReason ?? null
    const activeRetryLabel = activeRetryReason === "failed" ? "Retry" : "Resume"

    if (active !== null && activeFailure !== undefined) {
      const id = `run-error:${active}:${activeFailure.id}:${activeFailure.seq}`
      const isFailure = activeFailure.status === "failed" || activeFailure.error !== null
      list.push({
        id,
        kind: "notice",
        tone: isFailure ? "destructive" : "warning",
        timestamp: stamp(id, activeFailure.timestamp),
        message:
          activeFailure.error ??
          (activeFailure.status === "cancelled" ? "Execution cancelled" : `Execution ${activeFailure.status}`),
        ...(activeCanRetry
          ? {
              actionLabel: isFailure ? "Retry" : activeRetryLabel,
              onAction: () => void handleRetrySession(active),
            }
          : {}),
      })
    } else if (activeCanRetry && active !== null && activeRetryReason !== null) {
      const id = `retry-turn:${active}:${projection?.lastSeq ?? 0}:${activeRetryReason}`
      list.push({
        id,
        kind: "notice",
        tone: activeRetryReason === "failed" ? "destructive" : "warning",
        timestamp: stamp(id),
        message:
          activeRetryReason === "failed"
            ? "Last turn failed."
            : activeRetryReason === "cancelled"
              ? "Last turn was cancelled."
              : "Last turn was interrupted.",
        actionLabel: activeRetryLabel,
        onAction: () => void handleRetrySession(active),
      })
    }

    if (active !== null) {
      for (const sessionError of activeSessionErrors) {
        const id = `session-error:${active}:${sessionError.id}`
        list.push({
          id,
          kind: "notice",
          tone: "destructive",
          timestamp: stamp(id),
          message: sessionError.text,
        })
      }
    }

    const pendingInputs = active !== null ? (projection?.pending ?? []) : []
    const peerPending = pendingInputs.filter((input) => input.sender.kind === "session")
    if (active !== null && peerPending.length > 0) {
      const id = `pending-peers:${active}:${peerPending.map((input) => input.inputId).join(",")}`
      list.push({
        id,
        kind: "notice",
        tone: "info",
        timestamp: stamp(id),
        message: `${peerPending.length} developer notification(s) waiting`,
        actionLabel: "Reveal",
        onAction: () => switchView(active, "session"),
      })
    }

    if (active !== null) {
      for (const candidate of recoverables) {
        const id = `recoverable-tab:${candidate.id}`
        const preview = candidate.text.trim()
        list.push({
          id,
          kind: "notice",
          tone: "warning",
          timestamp: stamp(id),
          message: "Recoverable draft from another tab",
          detail: preview !== "" ? `${preview.slice(0, 48)}${preview.length > 48 ? "…" : ""} · ${formatRelativeTime(candidate.updatedAt)}` : formatRelativeTime(candidate.updatedAt),
          actionLabel: "Recover",
          onAction: () => {
            if (authority === null || draftsStore === null) return
            draftsStore.recover(authority, active, candidate)
            const record = draftsStore.load(authority, active)
            setDrafts((current) => ({ ...current, [active]: record.active }))
            setRecoverables((current) => current.filter((entry) => entry.id !== candidate.id))
            setRecoveryTick((tick) => tick + 1)
            toast(
              record.active?.source === candidate.id
                ? "Recovered draft into this tab."
                : "Saved as a selectable recovery draft.",
            )
          },
          onDismiss: () => setRecoverables((current) => current.filter((entry) => entry.id !== candidate.id)),
        })
      }
    }

    if (unsupportedDrafts.length > 0) {
      const id = `unsupported-drafts:${active ?? "none"}:${unsupportedDrafts.length}`
      list.push({
        id,
        kind: "notice",
        tone: "warning",
        timestamp: stamp(id),
        message: "Unsupported saved drafts are preserved locally.",
        actionLabel: "Export JSON",
        onAction: () => {
          const blob = new Blob([JSON.stringify(unsupportedDrafts, null, 2)], { type: "application/json" })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement("a")
          anchor.href = url
          anchor.download = `ashe-agent-drafts-${Date.now()}.json`
          anchor.click()
          URL.revokeObjectURL(url)
        },
      })
    }

    if (composerNotifications !== null) {
      if (composerNotifications.storageError !== null) {
        const id = `composer-storage-error:${composerNotifications.storageErrorTimestamp}`
        list.push({
          id,
          kind: "notice",
          tone: "destructive",
          timestamp: stamp(id, composerNotifications.storageErrorTimestamp),
          message: composerNotifications.storageError,
          actionLabel: "Copy draft",
          onAction: composerNotifications.onCopyDraft,
        })
      }

      if (composerNotifications.statusText !== null) {
        const id = `composer-status:${composerNotifications.statusTimestamp}:${composerNotifications.statusText}`
        list.push({
          id,
          kind: "notice",
          tone: composerNotifications.statusText.toLowerCase().includes("rejected") || composerNotifications.statusText.toLowerCase().includes("failed")
            ? "destructive"
            : "info",
          timestamp: stamp(id, composerNotifications.statusTimestamp),
          message: composerNotifications.statusText,
        })
      }

      for (const item of composerNotifications.unacceptedSubmissions) {
        const { submission, onRestore } = item
        if (!isActionableSubmissionState(submission.state)) continue
        const id = `submission:${submission.submissionId}:${submission.state}`
        const label = submission.state === "unknown" ? "Acceptance unknown" : "Submission rejected"
        list.push({
          id,
          kind: "notice",
          tone: submission.state === "rejected" ? "destructive" : "warning",
          timestamp: stamp(id, submission.createdAt),
          message: label,
          detail: submission.text.trim().slice(0, 60),
          ...(submission.state === "rejected" ? { actionLabel: "Restore", onAction: onRestore } : {}),
        })
      }

      for (const item of composerNotifications.inTabRecoverables) {
        const id = `recoverable-in-tab:${item.draft.id}`
        list.push({
          id,
          kind: "notice",
          tone: "info",
          timestamp: stamp(id, item.draft.updatedAt),
          message: "Saved recovery draft",
          detail: item.draft.text.trim().slice(0, 48),
          actionLabel: "Use draft",
          onAction: item.onUse,
        })
      }
    }

    if (isDegradedWebState(web.status)) {
      const id = `web-stale:${web.status}:${web.error ?? ""}`
      list.push({
        id,
        kind: "notice",
        tone: web.status === "incompatible" ? "destructive" : "warning",
        timestamp: stamp(id),
        message: web.error ?? "Shared organization is stale",
        ...(web.status === "incompatible"
          ? { actionLabel: "Reload", onAction: () => window.location.reload() }
          : {}),
      })
    }

    for (const candidate of sessions) {
      if (candidate.id === active) continue
      const candidateObs = observations[candidate.id]
      const candidateNeedsHuman =
        web.sessions[candidate.id]?.needsHuman === true || (candidateObs?.attention.length ?? 0) > 0
      const candidateCanRetry = candidateObs?.execution.canRetry === true
      const candidateRetryEnabled = candidateCanRetry && sessionHasConfiguredModel(candidate.id)
      const candidateRetryReason = candidateObs?.execution.retryReason ?? null
      if (!candidateNeedsHuman && !candidateCanRetry) continue
      const candidateTitle = sessionDisplayTitle(candidate, allProjections[candidate.id], models, candidate.id)
      if (candidateNeedsHuman) {
        const id = `cross-session:${candidate.id}:attention`
        list.push({
          id,
          kind: "notice",
          tone: "warning",
          timestamp: stamp(id),
          sessionId: candidate.id,
          sessionTitle: candidateTitle,
          isOtherSession: true,
          message: "Waiting for your input",
          actionLabel: "Open",
          onAction: () => openSession(candidate.id, true),
        })
      } else if (candidateCanRetry && candidateRetryReason !== null) {
        const id = `cross-session:${candidate.id}:retry:${candidateRetryReason}:${candidateObs.revision}`
        list.push({
          id,
          kind: "notice",
          tone: candidateRetryReason === "failed" ? "destructive" : "warning",
          timestamp: stamp(id),
          sessionId: candidate.id,
          sessionTitle: candidateTitle,
          isOtherSession: true,
          message:
            candidateRetryReason === "failed"
              ? "Last turn failed"
              : candidateRetryReason === "cancelled"
                ? "Last turn cancelled"
                : "Last turn interrupted",
          secondaryActionLabel: "Open",
          onSecondaryAction: () => openSession(candidate.id, false),
          ...(candidateRetryEnabled
            ? {
                actionLabel: candidateRetryReason === "failed" ? "Retry" : "Resume",
                onAction: () => void handleRetrySession(candidate.id),
              }
            : {}),
        })
      }
    }

    const dismissedSet = new Set(dismissedNotificationIds)
    return list
      .filter((entry) => !dismissedSet.has(entry.id))
      .sort((a, b) => b.timestamp - a.timestamp)
      .map((entry) => {
        const originalDismiss = entry.onDismiss
        return {
          ...entry,
          onDismiss: () => {
            originalDismiss?.()
            setDismissedNotificationIds((current) => (current.includes(entry.id) ? current : [...current, entry.id]))
          },
        }
      })
  }, [
    active,
    activeFailure,
    activeSessionErrors,
    allProjections,
    authority,
    client,
    clientError,
    composerNotifications,
    dismissedNotificationIds,
    draftsStore,
    handleRetrySession,
    models,
    observation?.execution.canRetry,
    observation?.execution.retryReason,
    observations,
    openSession,
    projection,
    recoverables,
    sessionHasConfiguredModel,
    sessions,
    switchView,
    unsupportedDrafts,
    web.error,
    web.sessions,
    web.status,
  ])

  const isHistoricalSnapshot =
    selectedCheckpointWindowSnapshot !== null &&
    selectedCheckpointWindowSnapshot.sessionId === active &&
    checkpointWindowSnapshotState !== null &&
    checkpointWindowSnapshotState.snapshot.id !== latestCheckpointWindowSnapshotId

  const handleSelectSnapshot = useCallback(
    (snapshotId: string | null) => {
      if (active === null) return
      if (snapshotId === null || snapshotId === latestCheckpointWindowSnapshotId) {
        setSelectedCheckpointWindowSnapshot(null)
      } else {
        setSelectedCheckpointWindowSnapshot({ sessionId: active, snapshotId })
      }
    },
    [active, latestCheckpointWindowSnapshotId],
  )

  const handleSelectCheckpointWindow = useCallback(
    (checkpointWindowPosition: number) => {
      if (active === null) return
      const knownSummary = semantic?.checkpointWindows.find((win) => win.position === checkpointWindowPosition)
      if (knownSummary?.latestSnapshotId !== null && knownSummary?.latestSnapshotId !== undefined) {
        handleSelectSnapshot(knownSummary.latestSnapshotId)
      }
      void client
        .checkpointWindowSnapshots(active, checkpointWindowPosition)
        .then((items) => {
          const latestInWindow = items.at(-1)
          if (latestInWindow !== undefined && (knownSummary?.latestSnapshotId ?? null) === null) {
            handleSelectSnapshot(latestInWindow.id)
          }
        })
        .catch(() => {})
    },
    [active, client, handleSelectSnapshot, semantic?.checkpointWindows],
  )

  const sessionArtifacts = useMemo<ReadonlyArray<ArtifactItem>>(() => {
    if (active === null) return []
    const appItems: Array<ArtifactItem> = (artifactsBySession[active] ?? []).map(artifactItemFromSummary)
    const docById = new Map<string, ArtifactItem>()
    for (const pageItem of semantic?.entries ?? []) {
      const entry = pageItem.entry
      if (entry.kind === "user-message") {
        for (const part of entry.parts) {
          if (part.kind !== "attachment") continue
          if (!isPdfAttachment(part.content.mediaType, part.name)) continue
          const id = retainedPdfThumbnailCacheKey(active, part.content.contentId, part.attachmentId)
          docById.set(id, {
            id,
            kind: "document",
            title: part.name,
            mediaType: part.content.mediaType,
            source: {
              kind: "retained",
              sessionId: active,
              contentId: part.content.contentId,
              referenceId: part.attachmentId,
            },
          })
        }
      } else if (entry.kind === "agent-message") {
        for (const part of entry.parts) {
          if (part.kind === "text") continue
          if (!isPdfAttachment(part.content.mediaType, part.name)) continue
          const id = retainedPdfThumbnailCacheKey(active, part.content.contentId, entry.id)
          docById.set(id, {
            id,
            kind: "document",
            title: part.name,
            mediaType: part.content.mediaType,
            source: {
              kind: "retained",
              sessionId: active,
              contentId: part.content.contentId,
              referenceId: entry.id,
            },
          })
        }
      } else if (entry.kind === "agent-tool") {
        for (const part of entry.tool.result?.content ?? []) {
          if (part.kind !== "media") continue
          if (!isPdfAttachment(part.content.mediaType, part.name)) continue
          const id = retainedPdfThumbnailCacheKey(active, part.content.contentId, entry.id)
          docById.set(id, {
            id,
            kind: "document",
            title: part.name,
            mediaType: part.content.mediaType,
            source: {
              kind: "retained",
              sessionId: active,
              contentId: part.content.contentId,
              referenceId: entry.id,
            },
          })
        }
      }
    }
    for (const item of chatProjection?.items ?? []) {
      if (item.kind !== "user") continue
      for (const message of item.messages) {
        for (const attachment of message.attachments ?? []) {
          if (!isPdfAttachment(attachment.mediaType, attachment.name)) continue
          const id = retainedPdfThumbnailCacheKey(active, attachment.contentId, attachment.attachmentId)
          if (!docById.has(id)) {
            docById.set(id, {
              id,
              kind: "document",
              title: attachment.name,
              mediaType: attachment.mediaType,
              source: {
                kind: "retained",
                sessionId: active,
                contentId: attachment.contentId,
                referenceId: attachment.attachmentId,
              },
            })
          }
        }
      }
    }
    return [...appItems, ...Array.from(docById.values()).reverse()]
  }, [active, artifactsBySession, chatProjection?.items, semantic?.entries])

  const rawActiveArtifact = active === null ? null : (activeArtifactBySession[active] ?? null)
  const activeArtifact = useMemo<ArtifactItem | null>(() => {
    if (rawActiveArtifact === null) return null
    if (rawActiveArtifact.kind !== "app") return rawActiveArtifact
    const live = artifactsById[rawActiveArtifact.id]
    if (live !== undefined) return artifactItemFromSummary(live)
    return rawActiveArtifact
  }, [artifactsById, rawActiveArtifact])

  const resolvedExpandedArtifact = useMemo<ArtifactItem | null>(() => {
    if (expandedArtifact === null) return null
    if (expandedArtifact.kind !== "app") return expandedArtifact
    const live = artifactsById[expandedArtifact.id]
    if (live !== undefined) return artifactItemFromSummary(live)
    return null
  }, [artifactsById, expandedArtifact])

  useEffect(() => {
    if (expandedArtifact !== null && expandedArtifact.kind === "app" && artifactsById[expandedArtifact.id] === undefined) {
      setExpandedArtifact(null)
    }
  }, [artifactsById, expandedArtifact])

  const handleCloseActiveArtifact = useCallback(() => {
    if (active === null) return
    setActiveArtifactBySession((current) => ({ ...current, [active]: null }))
    persistSessionWindow(active, true, null)
  }, [active, persistSessionWindow])

  const handleUnlinkArtifact = useCallback(
    (artifactId: string) => {
      if (active === null) return
      void client.unlinkArtifact(active, artifactId).catch((error) => {
        toast.error(error instanceof Error ? error.message : "Could not unlink artifact.")
      })
    },
    [active, client],
  )

  const handleDeleteArtifact = useCallback(
    (artifactId: string) => {
      void client.deleteArtifact(artifactId).catch((error) => {
        toast.error(error instanceof Error ? error.message : "Could not delete artifact.")
      })
    },
    [client],
  )

  const handleReloadArtifact = useCallback(() => {
    setArtifactReloadSeq((n) => n + 1)
  }, [])

  const effectiveInspectorTab: InspectorTab =
    currentView === "chat" && (inspectorTab === "insights" || inspectorTab === "display") ? "title" : inspectorTab

  const viewingActiveArtifact =
    (currentView === "chat" || currentView === "session") &&
    effectiveInspectorTab === "artifacts" &&
    activeArtifact !== null
  const artifactViewer = useArtifactViewerState(viewingActiveArtifact ? activeArtifact : null)

  const secondaryWindow = useMemo<{
    readonly title: string
    readonly header?: React.ReactNode
    readonly content: React.ReactNode
    readonly fullBleed?: boolean
    readonly compactToggle?: boolean
  } | null>(() => {
    if (active === null) return null
    if (currentView === "chat" || currentView === "session") {
      const showingArtifactHeader = effectiveInspectorTab === "artifacts" && activeArtifact !== null
      return {
        title: showingArtifactHeader ? activeArtifact.title : "Session inspector",
        fullBleed: effectiveInspectorTab === "artifacts",
        compactToggle: showingArtifactHeader,
        header: showingArtifactHeader ? (
          <ArtifactViewerHeader
            artifact={activeArtifact}
            zoomMode={artifactViewer.zoomMode}
            effectiveScale={artifactViewer.effectiveScale}
            onSelectZoom={artifactViewer.setZoomMode}
            downloading={artifactViewer.downloading}
            onDownload={() => void artifactViewer.download()}
            onReloadArtifact={handleReloadArtifact}
            onCloseArtifact={handleCloseActiveArtifact}
            onExpandArtifact={(artifact) => setExpandedArtifact(artifact)}
          />
        ) : (
          <SessionInspectorHeaderTabs
            mode={currentView}
            tab={effectiveInspectorTab}
            onTabChange={setInspectorTab}
            pendingPermissions={projection?.permissions.length ?? 0}
            artifactCount={sessionArtifacts.length}
          />
        ),
        content: (
          <SessionInspectorBody
            sessionId={active}
            mode={currentView}
            tab={effectiveInspectorTab}
            projection={projection}
            selectedTitle={draft?.selection.title ?? projection?.title}
            semanticEntries={semantic?.entries ?? []}
            providerUsage={observation?.providerUsage}
            displayPreferences={sessionDisplayPreferences}
            onDisplayPreferencesChange={setSessionDisplayPreferences}
            activeArtifact={activeArtifact}
            sessionArtifacts={sessionArtifacts}
            artifactZoomMode={artifactViewer.zoomMode}
            artifactReloadSeq={artifactReloadSeq}
            onReloadArtifact={handleReloadArtifact}
            onArtifactFitScaleChange={artifactViewer.setFitScale}
            onArtifactMetaChange={artifactViewer.onMetaChange}
            onSelectArtifact={(artifact) => {
              setActiveArtifactBySession((current) => ({ ...current, [active]: artifact }))
              persistSessionWindow(active, true, artifact)
            }}
            onUnlinkArtifact={handleUnlinkArtifact}
            onDeleteArtifact={handleDeleteArtifact}
          />
        ),
      }
    }
    if (currentView === "window-snapshots" && checkpointWindowSnapshotState !== null) {
      return {
        title: "Window snapshots",
        content: (
          <WindowSnapshotsInsightsPanel
            snapshot={checkpointWindowSnapshotState.snapshot}
            checkpointWindows={semantic?.checkpointWindows ?? []}
            snapshots={semantic?.checkpointWindowSnapshots ?? []}
            latestSnapshotId={latestCheckpointWindowSnapshotId}
            isHistorical={isHistoricalSnapshot}
            onSelectCheckpointWindow={handleSelectCheckpointWindow}
            onSelectSnapshot={handleSelectSnapshot}
            entries={semantic?.entries ?? []}
            usage={checkpointWindowSnapshotState.usage}
          />
        ),
      }
    }
    return null
  }, [
    active,
    activeArtifact,
    artifactReloadSeq,
    artifactViewer.download,
    artifactViewer.downloading,
    artifactViewer.effectiveScale,
    artifactViewer.onMetaChange,
    artifactViewer.setFitScale,
    artifactViewer.setZoomMode,
    artifactViewer.zoomMode,
    checkpointWindowSnapshotState,
    currentView,
    draft?.selection.title,
    effectiveInspectorTab,
    handleCloseActiveArtifact,
    handleDeleteArtifact,
    handleReloadArtifact,
    handleSelectCheckpointWindow,
    handleSelectSnapshot,
    handleUnlinkArtifact,
    isHistoricalSnapshot,
    latestCheckpointWindowSnapshotId,
    observation?.providerUsage,
    persistSessionWindow,
    projection,
    semantic?.checkpointWindowSnapshots,
    semantic?.checkpointWindows,
    semantic?.entries,
    sessionArtifacts,
    sessionDisplayPreferences,
  ])

  const hasSecondaryContent = secondaryWindow !== null
  const showSecondaryWindow = secondaryWindowOpen && hasSecondaryContent

  return (
    <TooltipProvider delay={300}>
      <BuiltinAppHostContextProvider webClient={webClient} onOpenTarget={openWindowTarget}>
      <div className="bg-background text-foreground relative flex h-svh min-h-0 overflow-hidden">
        {sidebarPinned ? (
          <>
            <div className="hidden h-full md:flex">
              <Sidebar
                web={web}
                active={active}
                startingSessionId={pendingFirstMessageSessionId}
                startingSessionTitleText={pendingFirstMessageText}
                optimisticWorkingSessionId={optimisticWorkingSessionId ?? pendingRewind?.sessionId ?? null}
                onOpen={(sessionId, attention) => openSession(sessionId, attention, { forceChat: true })}
                onCommand={onCommand}
                onNew={onNew}
                onOpenSettings={() => openSettings("appearance")}
                pinned
                width={sidebarWidth}
                onTogglePin={() => setSidebarPinned(false)}
              />
            </div>
            <VerticalResizeHandle
              label="Resize sidebar"
              valueNow={sidebarWidth}
              valueMin={MIN_SIDEBAR_WIDTH}
              valueMax={MAX_SIDEBAR_WIDTH}
              onDragDelta={(deltaX) => setSidebarWidth((current) => clampSidebarWidth(current + deltaX))}
              onStep={(direction) => setSidebarWidth((current) => clampSidebarWidth(current + direction * 16))}
              onReset={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
            />
          </>
        ) : (
          <>
            <div
              data-slot="sidebar-hover-edge"
              aria-hidden="true"
              className={cn(
                "fixed bottom-0 left-0 z-30 hidden w-8 md:block lg:w-11 xl:w-14",
                active !== null && notifications.length > 0 ? "top-20" : "top-11",
              )}
              onMouseEnter={openSidebarPeek}
            />
            <div
              aria-hidden="true"
              className={cn(
                "fixed top-0 left-0 z-30 hidden w-3 md:block",
                active !== null && notifications.length > 0 ? "h-20" : "h-11",
              )}
              onMouseEnter={openSidebarPeek}
            />
            {floatingVisible && (
              <div
                data-slot="sidebar-overlay"
                className="fixed inset-y-0 left-0 z-40 hidden shadow-xl md:flex"
                onMouseEnter={openSidebarPeek}
                onMouseLeave={scheduleSidebarPeekClose}
              >
                <Sidebar
                  web={web}
                  active={active}
                  startingSessionId={pendingFirstMessageSessionId}
                  startingSessionTitleText={pendingFirstMessageText}
                  optimisticWorkingSessionId={optimisticWorkingSessionId ?? pendingRewind?.sessionId ?? null}
                  onOpen={(sessionId, attention) => openSession(sessionId, attention, { forceChat: true })}
                  onCommand={onCommand}
                  onNew={onNew}
                  onOpenSettings={() => {
                    setSidebarHoverOpen(false)
                    openSettings("appearance")
                  }}
                  pinned={false}
                  width={sidebarWidth}
                  onTogglePin={() => {
                    setSidebarPinned(true)
                    setSidebarHoverOpen(false)
                  }}
                  onMenuOpenChange={handleSidebarMenuOpenChange}
                />
              </div>
            )}
          </>
        )}

        <Sheet open={mobileSidebarOpen} onOpenChange={setMobileSidebarOpen}>
          <SheetContent side="left" showCloseButton={false} className="w-[264px] p-0 sm:max-w-[264px]">
            <Sidebar
              web={web}
              active={active}
              startingSessionId={pendingFirstMessageSessionId}
              startingSessionTitleText={pendingFirstMessageText}
              optimisticWorkingSessionId={optimisticWorkingSessionId ?? pendingRewind?.sessionId ?? null}
              onOpen={(sessionId, attention) => openSession(sessionId, attention, { forceChat: true })}
              onCommand={onCommand}
              onNew={onNew}
              onOpenSettings={() => {
                setMobileSidebarOpen(false)
                openSettings("appearance")
              }}
              showPinControl={false}
              className="w-full border-e-0"
            />
          </SheetContent>
        </Sheet>

        {active === null ? (
          initialUrlPending ? (
            <section
              data-slot="session-loading"
              aria-busy="true"
              className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
            />
          ) : (
          <section className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
            {notifications.length > 0 ? (
              <header className="bg-background z-20 flex h-11 shrink-0 items-stretch border-b">
                <div className={cn("flex shrink-0 items-center gap-2 ps-3", sidebarPinned && "md:hidden")}>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={sidebarPinned ? "Toggle sidebar" : "Dock sidebar"}
                          onClick={handleToggleSidebar}
                          onMouseEnter={() => {
                            if (!sidebarPinned) openSidebarPeek()
                          }}
                          onMouseLeave={() => {
                            if (!sidebarPinned) scheduleSidebarPeekClose()
                          }}
                        />
                      }
                    >
                      <SidebarPaneIcon className="size-4" />
                    </TooltipTrigger>
                    <TooltipContent>{sidebarPinned ? "Toggle sidebar" : "Dock sidebar (hover to preview)"}</TooltipContent>
                  </Tooltip>
                  {!sidebarPinned && (
                    <span
                      className="text-brand text-[20px] leading-none tracking-tight select-none"
                      style={{ fontFamily: "var(--font-brand)" }}
                      aria-label="AsheAgent"
                    >
                      AA
                    </span>
                  )}
                </div>
                <NotificationBar
                  entries={notifications}
                  className="h-full min-w-0 flex-1 border-b-0"
                />
              </header>
            ) : (
              <div className={cn("absolute start-3 top-2.5 z-20 flex items-center gap-2", sidebarPinned && "md:hidden")}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={sidebarPinned ? "Toggle sidebar" : "Dock sidebar"}
                        onClick={handleToggleSidebar}
                        onMouseEnter={() => {
                          if (!sidebarPinned) openSidebarPeek()
                        }}
                        onMouseLeave={() => {
                          if (!sidebarPinned) scheduleSidebarPeekClose()
                        }}
                      />
                    }
                  >
                    <SidebarPaneIcon className="size-4" />
                  </TooltipTrigger>
                  <TooltipContent>{sidebarPinned ? "Toggle sidebar" : "Dock sidebar (hover to preview)"}</TooltipContent>
                </Tooltip>
                {!sidebarPinned && (
                  <span
                    className="text-brand text-[20px] leading-none tracking-tight select-none"
                    style={{ fontFamily: "var(--font-brand)" }}
                    aria-label="AsheAgent"
                  >
                    AA
                  </span>
                )}
              </div>
            )}
            <main
              data-slot="empty-session-stage"
              className="flex flex-1 flex-col items-center justify-center gap-6 px-4 pb-16"
            >
              <div className="flex items-center justify-center gap-3 text-center">
                <span
                  className="text-brand text-[32px] leading-none tracking-tight select-none"
                  style={{ fontFamily: "var(--font-brand)" }}
                  aria-hidden="true"
                >
                  AA
                </span>
                <h2 className="text-[26px] font-normal tracking-tight text-foreground sm:text-[30px]">
                  Start a conversation
                </h2>
              </div>
              <InputComposer
                key="new-session"
                variant="centered"
                sessionId={null}
                draftStore={draftsStore}
                authority={authority}
                draft={starterDraft}
                onDraft={(next) => setStarterDraft(next ?? createStarterDraft())}
                projection={undefined}
                observation={undefined}
                pending={EMPTY_PENDING}
                shortcuts={shortcuts}
                onPendingUploadStart={handlePendingUploadStart}
                onPendingUploadAttachmentSettled={handlePendingUploadAttachmentSettled}
                onPendingUploadEnd={handlePendingUploadEnd}
                onCreateSession={async ({ initialText, ...selection }) => {
                  const created = await client.createSession(selection)
                  setPendingFirstMessage({ sessionId: created.id, text: initialText ?? "" })
                  if (authority !== null && draftsStore !== null) {
                    const loaded = draftsStore.load(authority, created.id).active
                    setDrafts((current) => (current[created.id] === undefined ? { ...current, [created.id]: loaded } : current))
                  }
                  setSessionView(created.id, "chat")
                  clearAutoReadSuppression()
                  pendingPinRef.current = true
                  return created.id
                }}
                onCreateSessionError={(failure) => {
                  toast.error(failure instanceof Error ? failure.message : "Could not create session")
                }}
              />
            </main>
          </section>
          )
        ) : (
          <div ref={workspaceSplitRef} className="flex min-w-0 flex-1 overflow-hidden">
            <section
              data-slot="primary-window"
              style={showSecondaryWindow && !isMobileViewport ? { flex: `${(1 - secondaryWindowRatio) * 100} 1 0%` } : undefined}
              className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
            >
              <WorkspaceHeader
                title={activeTitle}
                onRenameTitle={async (nextTitle) => {
                  try {
                    await client.setTitle(active, nextTitle)
                  } catch {
                    toast.error("Could not update session title")
                  }
                }}
                forkedFrom={activeForkedFrom}
                onNavigateForkPoint={navigateToForkPoint}
                currentView={currentView}
                onViewChange={(next) => switchView(active, next)}
                projection={projection}
                onReveal={reveal}
                notifications={notifications}
                semanticEntries={semantic?.entries ?? []}
                sessionProviderUsage={observation?.providerUsage}
                checkpointWindowSnapshot={checkpointWindowSnapshotState?.snapshot ?? null}
                checkpointWindows={semantic?.checkpointWindows ?? []}
                isHistoricalSnapshot={isHistoricalSnapshot}
                onSelectCheckpointWindow={handleSelectCheckpointWindow}
                onSelectSnapshot={handleSelectSnapshot}
                checkpointWindowUsage={checkpointWindowSnapshotState?.usage ?? []}
                sidebarPinned={sidebarPinned}
                onToggleSidebar={handleToggleSidebar}
                onSidebarPeekStart={openSidebarPeek}
                onSidebarPeekEnd={scheduleSidebarPeekClose}
                attentionCount={attentionCount}
                needsHuman={web.sessions[active]?.needsHuman === true}
                shortcuts={shortcuts}
                hasSecondaryContent={hasSecondaryContent}
                secondaryWindowOpen={showSecondaryWindow}
                onToggleSecondaryWindow={() => setSecondaryWindowOpenSynced((open) => !open)}
                sessionInsightsOpen={showSecondaryWindow && effectiveInspectorTab === "insights"}
                onToggleSessionInsights={() => {
                  if (showSecondaryWindow && effectiveInspectorTab === "insights") {
                    setSecondaryWindowOpenSynced(false)
                  } else {
                    setInspectorTab("insights")
                    setSecondaryWindowOpenSynced(true)
                  }
                }}
              />

            <div
              ref={scroller}
              className={cn(
                "scrollbar-main relative flex h-full min-h-0 flex-1 flex-col overflow-y-auto",
                notifications.length > 0
                  ? "pt-[116px] scroll-pt-[124px] md:pt-20 md:scroll-pt-24"
                  : "pt-20 scroll-pt-24 md:pt-11 md:scroll-pt-14",
              )}
              data-view={currentView}
            >
              {isEmptyChat ? (
                <div
                  data-slot="empty-session-stage"
                  className="flex flex-1 flex-col items-center justify-center gap-6 px-4 pb-16"
                >
                  <div className="flex items-center justify-center gap-3 text-center">
                    <span
                      className="text-brand text-[32px] leading-none tracking-tight select-none"
                      style={{ fontFamily: "var(--font-brand)" }}
                      aria-hidden="true"
                    >
                      AA
                    </span>
                    <h2 className="text-[26px] font-normal tracking-tight text-foreground sm:text-[30px]">
                      Start a conversation
                    </h2>
                  </div>

                  <InputComposer
                    key={`${active}:${recoveryTick}`}
                    variant="centered"
                    sessionId={active}
                    draftStore={draftsStore}
                    authority={authority}
                    draft={draft}
                    onDraft={(next) => setDrafts((current) => ({ ...current, [active]: next }))}
                    projection={projection}
                    observation={observation}
                    pending={projection?.pending ?? EMPTY_PENDING}
                    shortcuts={shortcuts}
                    onNotificationsChange={setComposerNotifications}
                    onRetry={() => void handleRetrySession(active)}
                    retrying={retryingSessionId === active}
                    onMessageSent={() => {
                      pendingPinRef.current = true
                    }}
                    onPendingUploadStart={handlePendingUploadStart}
                    onPendingUploadAttachmentSettled={handlePendingUploadAttachmentSettled}
                    onPendingUploadEnd={handlePendingUploadEnd}
                  />
                </div>
              ) : (
                <>
                  <div ref={scrollContentRef} className="flex-1 pb-2">
                    {currentView === "chat" && (
                      <ChatView
                        projection={chatProjection ?? emptyProjection(active)}
                        observation={observation}
                        pendingUploads={activePendingUploads}
                        scrollerRef={scroller}
                        runProgrammaticScroll={scrollController.runProgrammaticScroll}
                        hasOlderHistory={semantic?.olderEntriesCursor !== null && semantic?.olderEntriesCursor !== undefined}
                        loadingOlder={semantic?.loadingOlderEntries === true}
                        onLoadOlder={() => void client.loadOlderSemanticEntries(active)}
                        ensureAnchorVisible={ensureAnchorVisible}
                        onRewind={(item) => {
                          if (item.runId === null) return
                          const operationId = randomId()
                          const selection = draft === null ? {} : draft.selection
                          const nextPendingRewind = createPendingRewindOverlay(active, baseChatProjection, item)
                          const stableId = item.messages[0]?.id ?? item.id
                          const selector = `[data-user-message-id="${escapeAttr(stableId)}"]`
                          setPendingRewind(nextPendingRewind)
                          markOptimisticWorking(active)
                          pendingPinRef.current = true
                          setPinTarget((current) =>
                            current !== null && current.selector === selector
                              ? current
                              : {
                                  id: `chat:${stableId}:${item.messages.length}:rewind:${item.runId}`,
                                  memoryKey: `${active}:chat`,
                                  selector,
                                  spacerSelector: "[data-slot='chat-extra-space']",
                                  transcriptSelector: "[data-slot='chat-transcript']",
                                },
                          )
                          void client
                            .rewind(
                              item.runId,
                              undefined,
                              operationId,
                              Object.keys(selection).length === 0 ? undefined : selection,
                            )
                            .then(() => {
                              if (nextPendingRewind !== null) {
                                window.setTimeout(() => {
                                  setPendingRewind((current) => (current === nextPendingRewind ? null : current))
                                }, 1500)
                              }
                              if (draft !== null) {
                                const cleared = { ...draft, selection: {}, updatedAt: Date.now() }
                                setDrafts((current) => ({ ...current, [active]: cleared }))
                                if (authority !== null && draftsStore !== null) {
                                  draftsStore.save(authority, active, {
                                    text: cleared.text,
                                    mode: cleared.mode,
                                    selection: {},
                                    attachments: cleared.attachments,
                                  })
                                }
                              }
                            })
                            .catch(async (failure: unknown) => {
                              const result = await client.historyResult(active, operationId).catch(() => null)
                              if (result?.kind === "observed") return
                              setPendingRewind((current) => (current === nextPendingRewind ? null : current))
                              clearOptimisticWorking(active)
                              pendingPinRef.current = false
                              toast.error(failure instanceof Error ? failure.message : "Rewind failed")
                            })
                        }}
                        onEdit={async (item, text) => {
                          if (item.runId === null) return false
                          const operationId = randomId()
                          const selection = draft === null ? {} : draft.selection
                          const nextPendingRewind = createPendingRewindOverlay(active, baseChatProjection, item, text)
                          const stableId = item.messages[0]?.id ?? item.id
                          const selector = `[data-user-message-id="${escapeAttr(stableId)}"]`
                          setPendingRewind(nextPendingRewind)
                          markOptimisticWorking(active)
                          pendingPinRef.current = true
                          setPinTarget((current) =>
                            current !== null && current.selector === selector
                              ? current
                              : {
                                  id: `chat:${stableId}:${item.messages.length}:rewind:${item.runId}`,
                                  memoryKey: `${active}:chat`,
                                  selector,
                                  spacerSelector: "[data-slot='chat-extra-space']",
                                  transcriptSelector: "[data-slot='chat-transcript']",
                                },
                          )
                          try {
                            await client.rewind(
                              item.runId,
                              text,
                              operationId,
                              Object.keys(selection).length === 0 ? undefined : selection,
                            )
                            if (nextPendingRewind !== null) {
                              window.setTimeout(() => {
                                setPendingRewind((current) => (current === nextPendingRewind ? null : current))
                              }, 1500)
                            }
                            if (draft !== null) {
                              const cleared = { ...draft, selection: {}, updatedAt: Date.now() }
                              setDrafts((current) => ({ ...current, [active]: cleared }))
                              if (authority !== null && draftsStore !== null) {
                                draftsStore.save(authority, active, {
                                  text: cleared.text,
                                  mode: cleared.mode,
                                  selection: {},
                                  attachments: cleared.attachments,
                                })
                              }
                            }
                            return true
                          } catch (failure: unknown) {
                            const result = await client.historyResult(active, operationId).catch(() => null)
                            if (result?.kind === "observed") return true
                            setPendingRewind((current) => (current === nextPendingRewind ? null : current))
                            clearOptimisticWorking(active)
                            pendingPinRef.current = false
                            toast.error(failure instanceof Error ? failure.message : "Edit failed; your changes are kept")
                            return false
                          }
                        }}
                        onFork={(item) => {
                          if (item.runId === null) return
                          const anchor = item.runId ?? item.messages[0]?.id ?? item.id
                          const scrollerEl = scroller.current
                          let offsetFromScrollerTop: number | null = null
                          if (scrollerEl !== null) {
                            const targetEl = scrollerEl.querySelector<HTMLElement>(
                              `[data-user-anchor="${escapeAttr(anchor)}"]`,
                            )
                            if (targetEl !== null) {
                              offsetFromScrollerTop =
                                targetEl.getBoundingClientRect().top - scrollerEl.getBoundingClientRect().top
                            }
                          }
                          void client
                            .fork(item.runId, undefined, (fork) => {
                              if (authority !== null && draftsStore !== null) {
                                const loaded = draftsStore.load(authority, fork.id).active
                                setDrafts((current) =>
                                  current[fork.id] === undefined ? { ...current, [fork.id]: loaded } : current,
                                )
                              }
                              if (offsetFromScrollerTop !== null) {
                                const nextPinId = `fork:${fork.id}:${anchor}:${Date.now()}`
                                preservedPinIdRef.current = nextPinId
                                setPinTarget({
                                  id: nextPinId,
                                  memoryKey: `${fork.id}:chat`,
                                  selector: `[data-user-anchor="${escapeAttr(anchor)}"]`,
                                  spacerSelector: "[data-slot='chat-extra-space']",
                                  transcriptSelector: "[data-slot='chat-transcript']",
                                  mode: "anchor",
                                  topOffsetFromScroller: offsetFromScrollerTop,
                                })
                                setEnsureAnchorVisible(anchor)
                              }
                              setSessionView(fork.id, "chat")
                              clearAutoReadSuppression(fork.id)
                            })
                            .catch((failure: unknown) => {
                              preservedPinIdRef.current = null
                              toast.error(failure instanceof Error ? failure.message : "Fork failed")
                            })
                        }}
                        onInspectModelCall={inspectModelCall}
                        onOpenParentSession={openParentSession}
                        onOpenArtifact={openArtifact}
                        onOpenWindowTarget={openWindowTarget}
                      />
                    )}
                    {currentView === "session" && (
                      <SessionView
                        sessionId={active}
                        entries={semantic?.entries ?? []}
                        liveEntries={sessionViewEntries}
                        forkedFrom={activeForkedFrom}
                        forkCreatedAt={session?.createdAt}
                        displayPreferences={sessionDisplayPreferences}
                        onResetDisplayPreferences={() => setSessionDisplayPreferences(DEFAULT_SESSION_DISPLAY_PREFERENCES)}
                        scrollerRef={scroller}
                        runProgrammaticScroll={scrollController.runProgrammaticScroll}
                        hasOlderHistory={semantic?.olderEntriesCursor !== null && semantic?.olderEntriesCursor !== undefined}
                        loadingOlder={semantic?.loadingOlderEntries === true}
                        onLoadOlder={() => void client.loadOlderSemanticEntries(active)}
                        ensureAnchorVisible={ensureAnchorVisible}
                        onOpenSession={(sessionId) => openSession(sessionId, false)}
                        onOpenForkParent={openForkParent}
                        onOpenArtifact={openArtifact}
                        onInspectModelCall={inspectModelCall}
                      />
                    )}
                    {currentView === "window-snapshots" && (
                      <WindowSnapshotsView
                        snapshot={checkpointWindowSnapshotState?.snapshot ?? null}
                        entries={semantic?.entries ?? []}
                        onOpenSession={(sessionId) => openSession(sessionId, false)}
                      />
                    )}
                  </div>

                  <div ref={composerDockRef} className="pointer-events-none sticky bottom-0 z-10 mt-auto w-full">
                    {scrollController.showScrollBottom && currentView !== "window-snapshots" && (
                      <button
                        type="button"
                        aria-label="Scroll to latest"
                        className="bg-background/80 hover:bg-accent/80 border-border/80 text-foreground pointer-events-auto absolute -top-11 left-1/2 z-20 inline-flex size-9 -translate-x-1/2 items-center justify-center rounded-full border shadow-md backdrop-blur-sm transition-all hover:shadow-lg"
                        onClick={() => scrollController.scrollToBottom("smooth")}
                      >
                        <ArrowDownIcon className="size-4" />
                      </button>
                    )}

                    <InputComposer
                      key={`docked:${recoveryTick}`}
                      sessionId={active}
                      draftStore={draftsStore}
                      authority={authority}
                      draft={draft}
                      onDraft={(next) => setDrafts((current) => ({ ...current, [active]: next }))}
                      projection={projection}
                      observation={observation}
                      pending={projection?.pending ?? EMPTY_PENDING}
                      shortcuts={shortcuts}
                      onNotificationsChange={setComposerNotifications}
                      onRetry={() => void handleRetrySession(active)}
                      retrying={retryingSessionId === active}
                      checkpointWindowControl={
                        <CheckpointWindowSizeRing
                          checkpointWindow={observation?.checkpointWindow}
                          onClick={() => {
                            setSelectedCheckpointWindowSnapshot(null)
                            switchView(active, "window-snapshots")
                          }}
                        />
                      }
                      onMessageSent={() => {
                        clearAutoReadSuppression(active)
                        markOptimisticWorking(active)
                        pendingPinRef.current = true
                      }}
                      onPendingUploadStart={handlePendingUploadStart}
                      onPendingUploadAttachmentSettled={handlePendingUploadAttachmentSettled}
                      onPendingUploadEnd={handlePendingUploadEnd}
                    />
                  </div>
                </>
              )}
            </div>
            </section>

            {showSecondaryWindow && !isMobileViewport && (
              <>
                <VerticalResizeHandle
                  label="Resize secondary window"
                  valueNow={Math.round(secondaryWindowRatio * 100)}
                  valueMin={Math.round(MIN_SECONDARY_WINDOW_RATIO * 100)}
                  valueMax={Math.round(MAX_SECONDARY_WINDOW_RATIO * 100)}
                  onDragDelta={(deltaX) => {
                    const width = workspaceSplitRef.current?.getBoundingClientRect().width ?? 0
                    if (width <= 0) return
                    setSecondaryWindowRatio((current) => clampSecondaryWindowRatio(current - deltaX / width))
                  }}
                  onStep={(direction) =>
                    setSecondaryWindowRatio((current) => clampSecondaryWindowRatio(current - direction * 0.03))
                  }
                  onReset={() => setSecondaryWindowRatio(DEFAULT_SECONDARY_WINDOW_RATIO)}
                />
                <aside
                  data-slot="secondary-window"
                  aria-label={secondaryWindow.title}
                  style={{ flex: `${secondaryWindowRatio * 100} 1 0%` }}
                  className="@container/secondary bg-background border-border hidden min-w-[384px] flex-col overflow-hidden border-s md:flex"
                >
                  <div
                    className={cn(
                      "flex h-11 shrink-0 items-center justify-between border-b",
                      secondaryWindow.compactToggle ? "gap-0.5 px-2.5" : "gap-2 px-3",
                    )}
                  >
                    {secondaryWindow.header ?? (
                      <h3 className="truncate text-sm font-medium text-foreground">{secondaryWindow.title}</h3>
                    )}
                    <div
                      data-slot="secondary-window-toggle-slot"
                      className={cn(
                        "flex h-7 shrink-0 items-center justify-center",
                        secondaryWindow.compactToggle ? "w-7" : "w-12",
                      )}
                    >
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label="Close secondary window"
                              aria-expanded={true}
                              aria-keyshortcuts="Alt+S"
                              data-slot="secondary-window-toggle"
                              className="aria-expanded:bg-transparent hover:bg-muted dark:hover:bg-muted/50"
                              onClick={() => setSecondaryWindowOpenSynced(false)}
                            />
                          }
                        >
                          <SecondaryWindowIcon className="size-4" />
                        </TooltipTrigger>
                        <TooltipContent>Close secondary window ({formatAltShortcut("S")})</TooltipContent>
                      </Tooltip>
                    </div>
                  </div>
                  <div
                    className={cn(
                      "flex min-h-0 flex-1 flex-col",
                      secondaryWindow.fullBleed ? "overflow-hidden p-0" : "scrollbar-compact overflow-y-auto p-4",
                    )}
                  >
                    {secondaryWindow.content}
                  </div>
                </aside>
              </>
            )}

            {isMobileViewport && (
              <Sheet
                open={showSecondaryWindow}
                onOpenChange={(open) => setSecondaryWindowOpenSynced(open)}
              >
                <SheetContent
                  side="right"
                  showCloseButton={false}
                  className="@container/secondary flex w-[min(24rem,100vw)] flex-col gap-0 p-0 data-[side=right]:w-[min(24rem,100vw)] sm:max-w-[24rem]"
                >
                  {secondaryWindow !== null && (
                    <>
                      <div
                        className={cn(
                          "flex h-11 shrink-0 items-center justify-between border-b",
                          secondaryWindow.compactToggle ? "gap-0.5 px-2.5" : "gap-2 px-3",
                        )}
                      >
                        {secondaryWindow.header ?? (
                          <h3 className="truncate text-sm font-medium text-foreground">{secondaryWindow.title}</h3>
                        )}
                        <div
                          data-slot="secondary-window-toggle-slot"
                          className={cn(
                            "flex h-7 shrink-0 items-center justify-center",
                            secondaryWindow.compactToggle ? "w-7" : "w-8",
                          )}
                        >
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label="Close secondary window"
                            aria-expanded={true}
                            className="aria-expanded:bg-transparent hover:bg-muted dark:hover:bg-muted/50"
                            onClick={() => setSecondaryWindowOpenSynced(false)}
                          >
                            <SecondaryWindowIcon className="size-4" />
                          </Button>
                        </div>
                      </div>
                      <div
                        className={cn(
                          "flex min-h-0 flex-1 flex-col",
                          secondaryWindow.fullBleed ? "overflow-hidden p-0" : "scrollbar-compact overflow-y-auto p-4",
                        )}
                      >
                        {secondaryWindow.content}
                      </div>
                    </>
                  )}
                </SheetContent>
              </Sheet>
            )}
          </div>
        )}

        <SettingsDialog
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          initialTab={settingsTab}
          shortcuts={shortcuts}
          onShortcutsChange={setShortcuts}
          activeSessionId={active}
          session={session}
          projection={projection}
          onOpenForkParent={openForkParent}
        />

        {resolvedExpandedArtifact !== null && (
          <ArtifactPreviewModal
            artifact={resolvedExpandedArtifact}
            sessionId={active}
            onClose={() => setExpandedArtifact(null)}
          />
        )}

        <Toaster theme={theme.resolvedTheme} position="bottom-right" />
      </div>
      </BuiltinAppHostContextProvider>
    </TooltipProvider>
  )
}

const RESTORE_INDICATOR_DELAY_MS = 250

const RestoringSession = () => {
  const [showIndicator, setShowIndicator] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setShowIndicator(true), RESTORE_INDICATOR_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [])
  return (
    <main
      data-slot="session-restoring"
      aria-busy="true"
      className="bg-background text-foreground flex min-h-svh flex-col items-center justify-center gap-3 p-6"
    >
      {showIndicator && (
        <>
          <span
            className="text-brand text-[32px] leading-none tracking-tight select-none"
            style={{ fontFamily: "var(--font-brand)" }}
            aria-label="AsheAgent"
          >
            AA
          </span>
          <p className="text-muted-foreground text-sm">Connecting…</p>
        </>
      )}
    </main>
  )
}

export const App = () => {
  const signedIn = useClientState((state) => state.status !== "signedOut" && state.principal !== null)
  const restoring = useClientState((state) => state.restoring)
  const client = useClient()
  const [webClient] = useState(
    () =>
      new WebStateClient(
        new URL("/v1/web-state", typeof window === "undefined" ? "http://localhost" : window.location.origin).href,
        () => client.accessToken(),
        () => client.renewAccessToken(),
        10_000,
        {
          onArtifactOrWindowMessage: (message) => client.applyWebArtifactMessage(message),
        },
      ),
  )
  useEffect(() => {
    client.setMountedArtifactHostBridge((sessionId, artifactId, execute) =>
      webClient.registerMountedArtifactHost(sessionId, artifactId, execute),
    )
    return () => client.setMountedArtifactHostBridge(null)
  }, [client, webClient])
  useEffect(() => {
    if (!signedIn) {
      webClient.stop()
      return
    }
    webClient.start()
    return () => webClient.stop()
  }, [signedIn, webClient])
  if (signedIn) return <Workspace webClient={webClient} />
  if (restoring) return <RestoringSession />
  return <SignIn />
}

export default App
