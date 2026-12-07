import { useEffect, useRef } from "react"
import type { ArtifactSummary, SessionWindowState } from "@ashe-agent/web-shared/artifacts"
import type { SessionClient } from "@/session/client.ts"
import { artifactItemFromSummary, builtinArtifactItemFromTarget, type ArtifactItem } from "../ArtifactsPanel.tsx"
import { retainedPdfThumbnailCacheKey } from "../pdf-preview.ts"

export type SyncedSessionWindowOptions = {
  readonly activeSessionId: string | null
  readonly syncedWindow: SessionWindowState | undefined
  readonly artifactsById: Readonly<Record<string, ArtifactSummary>>
  readonly client: Pick<SessionClient, "getArtifactDetail" | "store">
  readonly onSetWindowOpen: (open: boolean) => void
  readonly onOpenArtifactsTab: () => void
  readonly onSetActiveArtifact: (sessionId: string, artifact: ArtifactItem | null) => void
}

/**
 * Applies authoritative `session_window_state` updates for the active session
 * without dropping an `app` target when `/v1/web/sessions/:id/window` resolves
 * before `/v1/web/artifacts` hydrates `artifactsById`.
 */
export const useSyncedSessionWindow = ({
  activeSessionId,
  syncedWindow,
  artifactsById,
  client,
  onSetWindowOpen,
  onOpenArtifactsTab,
  onSetActiveArtifact,
}: SyncedSessionWindowOptions) => {
  const appliedRevisionRef = useRef<Record<string, number>>({})
  const lastSessionRef = useRef<string | null>(null)
  const pendingAppTargetRef = useRef<{
    readonly sessionId: string
    readonly artifactId: string
    readonly revision: number
  } | null>(null)

  const callbacksRef = useRef({ onSetWindowOpen, onOpenArtifactsTab, onSetActiveArtifact })
  callbacksRef.current = { onSetWindowOpen, onOpenArtifactsTab, onSetActiveArtifact }

  // Effect 1: apply window open/close and target intent strictly on session switch or newer revision.
  useEffect(() => {
    if (activeSessionId === null) {
      lastSessionRef.current = null
      pendingAppTargetRef.current = null
      return
    }
    const switchedSession = lastSessionRef.current !== activeSessionId
    lastSessionRef.current = activeSessionId
    if (switchedSession) {
      pendingAppTargetRef.current = null
    }
    if (syncedWindow === undefined) {
      if (switchedSession) callbacksRef.current.onSetWindowOpen(false)
      return
    }
    const appliedRev = appliedRevisionRef.current[activeSessionId]
    if (!switchedSession && appliedRev !== undefined && syncedWindow.revision <= appliedRev) return
    appliedRevisionRef.current[activeSessionId] = syncedWindow.revision

    callbacksRef.current.onSetWindowOpen(syncedWindow.isOpen)
    if (syncedWindow.isOpen && syncedWindow.activeTarget !== null) {
      callbacksRef.current.onOpenArtifactsTab()
    }
    const target = syncedWindow.activeTarget
    if (target === null) {
      pendingAppTargetRef.current = null
      callbacksRef.current.onSetActiveArtifact(activeSessionId, null)
      return
    }
    if (target.kind === "app") {
      const summary = client.store.getState().artifactsById[target.artifactId]
      if (summary !== undefined) {
        pendingAppTargetRef.current = null
        callbacksRef.current.onSetActiveArtifact(activeSessionId, artifactItemFromSummary(summary))
      } else {
        pendingAppTargetRef.current = {
          sessionId: activeSessionId,
          artifactId: target.artifactId,
          revision: syncedWindow.revision,
        }
        void client.getArtifactDetail(target.artifactId).catch(() => {})
      }
      return
    }
    if (target.kind === "builtin") {
      pendingAppTargetRef.current = null
      callbacksRef.current.onSetActiveArtifact(activeSessionId, builtinArtifactItemFromTarget(target))
      return
    }
    pendingAppTargetRef.current = null
    const docId = retainedPdfThumbnailCacheKey(activeSessionId, target.contentId, target.referenceId)
    callbacksRef.current.onSetActiveArtifact(activeSessionId, {
      id: docId,
      kind: "document",
      title: target.title,
      mediaType: target.mediaType,
      source: {
        kind: "retained",
        sessionId: activeSessionId,
        contentId: target.contentId,
        referenceId: target.referenceId,
      },
    })
  }, [activeSessionId, client, syncedWindow])

  // Effect 2: complete a pending app target as soon as artifactsById hydrates from any source.
  useEffect(() => {
    const pending = pendingAppTargetRef.current
    if (pending === null || activeSessionId === null) return
    if (pending.sessionId !== activeSessionId) return
    if (syncedWindow === undefined || syncedWindow.revision !== pending.revision) {
      pendingAppTargetRef.current = null
      return
    }
    const summary = artifactsById[pending.artifactId]
    if (summary === undefined) return
    pendingAppTargetRef.current = null
    callbacksRef.current.onSetActiveArtifact(activeSessionId, artifactItemFromSummary(summary))
  }, [activeSessionId, artifactsById, syncedWindow])
}
